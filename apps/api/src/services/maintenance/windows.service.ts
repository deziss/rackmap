import type { MaintenanceWindowDto } from "@inv/shared";
import { validationError } from "../../lib/errors.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import {
  assertSpanAllowed,
  nextOccurrence,
  occurrenceHorizon,
  occurrencesInRange,
  type RecurrenceFields,
} from "./schedule.js";
import { downHostsWithWindows, invalidateCoverageCache, loadCoverage } from "./store.js";

/**
 * Maintenance windows: validation, occurrence materialisation, and the sweep that
 * keeps windows, banners and suppressed incidents coherent.
 *
 * ── Occurrence materialisation ─────────────────────────────────────────────
 * The probe path must never evaluate cron (see schedule.ts). So a sweep expands
 * each enabled recurring window into MaintenanceOccurrence rows up to
 * MAINTENANCE_OCCURRENCE_HORIZON_HOURS ahead, unique on (windowId, startsAt), and
 * the probe just asks "is there a row covering now?".
 *
 * Editing a recurring window drops occurrences that have not started so the new
 * definition owns them; a row already RUNNING is left alone, because a window
 * that started while you were fixing a typo must keep protecting you until it
 * ends. Deleting a window cascades its occurrences away.
 *
 * ── Re-arming at window close ──────────────────────────────────────────────
 * While a window is open the probe path leaves `notifiedDown` false, so nothing
 * is sent. If a host is still down when the window closes it MUST then alert —
 * otherwise a crash hidden by maintenance stays hidden forever. The sweep clears
 * `notifiedDown` on covered resources that are down once nothing covers them any
 * more, and the next probe re-runs the normal confirmation logic and alerts.
 * `renotifiedAt` makes that exactly once per window.
 */

export interface WindowWriteInput {
  name: string;
  description?: string | null;
  kind: "one_off" | "recurring";
  recurrence?: string | null;
  timezone: string;
  durationMinutes: number;
  startsAt: Date;
  endsAt?: Date | null;
  scope: "server" | "service" | "tag" | "all";
  targets: { kind: "server" | "service" | "tag"; targetId: number }[];
  suppressAlerts: boolean;
  suppressDependents: boolean;
  showOnStatusPages: boolean;
  enabled: boolean;
}

/**
 * Rejects a write the engine could not honour. The Zod input already checks the
 * shapes; this checks the things only the scheduling engine can answer — most
 * importantly "does this schedule actually fire inside these dates", which is
 * worth refusing at write time rather than storing a window that silently does
 * nothing.
 */
export function assertWindowInput(input: WindowWriteInput): void {
  if (input.kind === "one_off") {
    if (!input.endsAt) throw validationError("A one-off window needs an end time");
    assertSpanAllowed(input.startsAt, input.endsAt);
    return;
  }
  if (!input.recurrence) throw validationError("A recurring window needs a schedule");
  assertSpanAllowed(input.startsAt, input.endsAt ?? null);
  const probe = nextOccurrence(
    {
      recurrence: input.recurrence,
      timezone: input.timezone,
      durationMinutes: input.durationMinutes,
      startsAt: input.startsAt,
      endsAt: input.endsAt ?? null,
    },
    // Inclusive of the window's own first minute.
    new Date(input.startsAt.getTime() - 60_000),
  );
  if (!probe) throw validationError("That schedule never fires inside the window's dates");
}

/**
 * A window naming a host that no longer exists is a silent no-op, so refuse the
 * write. Checking at the boundary is the only place this can be caught: nothing
 * later complains, the window simply never covers anything, and the operator
 * believes they are protected.
 */
export async function assertTargetsResolve(input: WindowWriteInput): Promise<void> {
  if (input.scope === "all") return;
  if (input.targets.length === 0) throw validationError(`Choose at least one ${input.scope} for the window to cover`);

  const serverIds = [...new Set(input.targets.filter((t) => t.kind === "server").map((t) => t.targetId))];
  const serviceIds = [...new Set(input.targets.filter((t) => t.kind === "service").map((t) => t.targetId))];
  const tagIds = [...new Set(input.targets.filter((t) => t.kind === "tag").map((t) => t.targetId))];
  const [servers, services, tags] = await Promise.all([
    serverIds.length ? prisma.server.count({ where: { id: { in: serverIds }, deletedAt: null } }) : 0,
    serviceIds.length ? prisma.service.count({ where: { id: { in: serviceIds }, deletedAt: null } }) : 0,
    tagIds.length ? prisma.tag.count({ where: { id: { in: tagIds } } }) : 0,
  ]);
  if (servers !== serverIds.length) throw validationError("One or more selected servers no longer exist");
  if (services !== serviceIds.length) throw validationError("One or more selected services no longer exist");
  if (tags !== tagIds.length) throw validationError("One or more selected tags no longer exist");
}

function fieldsOf(w: {
  recurrence: string | null;
  timezone: string;
  durationMinutes: number;
  startsAt: Date;
  endsAt: Date | null;
}): RecurrenceFields | null {
  if (!w.recurrence) return null;
  return {
    recurrence: w.recurrence,
    timezone: w.timezone,
    durationMinutes: w.durationMinutes,
    startsAt: w.startsAt,
    endsAt: w.endsAt,
  };
}

type WindowForMaterialize = {
  kind: string;
  scope: string;
  recurrence: string | null;
  timezone: string;
  durationMinutes: number;
  startsAt: Date;
  endsAt: Date | null;
  enabled: boolean;
  targets: { kind: string; targetId: number }[];
};

/** Kind strings as stored, widened to the DTO's union without a cast per row. */
const TARGET_KINDS = new Set(["server", "service", "tag"]);

/**
 * Expand a window into occurrence rows (each with a frozen copy of its targets,
 * see MaintenanceOccurrenceTarget) up to the horizon.
 *
 * Idempotent and replica-safe: existing starts are looked up first, and a create
 * that loses a race to another replica hits the (windowId, startsAt) unique index
 * and is swallowed. The sweep can therefore run every 30 seconds from several
 * processes without producing twins.
 */
export async function materializeOccurrences(windowId: number, now: Date = new Date()): Promise<number> {
  const w = await prisma.maintenanceWindow.findUnique({
    where: { id: windowId },
    select: {
      kind: true,
      scope: true,
      recurrence: true,
      timezone: true,
      durationMinutes: true,
      startsAt: true,
      endsAt: true,
      enabled: true,
      targets: { select: { kind: true, targetId: true } },
    },
  });
  if (!w || !w.enabled) return 0;

  let spans: { startsAt: Date; endsAt: Date }[] = [];
  if (w.kind === "one_off") {
    // Already in the past: nothing left to protect, and no reason to store a row
    // the UI would only show as a stale occurrence.
    if (!w.endsAt || w.endsAt.getTime() <= now.getTime()) return 0;
    spans = [{ startsAt: w.startsAt, endsAt: w.endsAt }];
  } else {
    const fields = fieldsOf(w);
    if (!fields) return 0;
    spans = occurrencesInRange(fields, now, occurrenceHorizon(now));
  }
  if (spans.length === 0) return 0;

  const existing = await prisma.maintenanceOccurrence.findMany({
    where: { windowId, startsAt: { in: spans.map((s) => s.startsAt) } },
    select: { startsAt: true },
  });
  const seen = new Set(existing.map((e) => e.startsAt.getTime()));

  const targetRows = (w: WindowForMaterialize) =>
    w.scope === "all" ? [{ kind: "all", targetId: 0 }] : w.targets.map((t) => ({ kind: t.kind, targetId: t.targetId }));

  let created = 0;
  for (const span of spans) {
    if (seen.has(span.startsAt.getTime())) continue;
    try {
      await prisma.maintenanceOccurrence.create({
        data: {
          windowId,
          startsAt: span.startsAt,
          endsAt: span.endsAt,
          scope: w.scope,
          targets: { createMany: { data: targetRows(w), skipDuplicates: true } },
        },
      });
      created += 1;
    } catch (err) {
      // P2002: another replica materialised this occurrence between the lookup and
      // the insert. Its rows are equivalent, so nothing to do.
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  return created;
}

/**
 * Rebuild a window's FUTURE occurrences after an edit. Rows that have already
 * started are kept (see the file header), and `renotifiedAt` is cleared so a
 * window that runs again gets its close-time re-arm again.
 */
export async function refreshOccurrences(windowId: number, now: Date = new Date()): Promise<void> {
  await prisma.maintenanceOccurrence.deleteMany({ where: { windowId, startsAt: { gt: now }, state: "open" } });
  await materializeOccurrences(windowId, now);
  await prisma.maintenanceWindow.update({ where: { id: windowId }, data: { renotifiedAt: null } });
  invalidateCoverageCache();
}

export interface SweepResult {
  materialized: number;
  rearmed: number;
}

/**
 * One sweep: expand schedules, then re-arm anything a closing window was hiding.
 * Runs under a job lock — the re-arm is idempotent in itself, but doing it once
 * keeps the "window over" bookkeeping single-writer.
 */
export async function sweepMaintenance(now: Date = new Date()): Promise<SweepResult> {
  const result: SweepResult = { materialized: 0, rearmed: 0 };

  const windows = await prisma.maintenanceWindow.findMany({
    where: { enabled: true, kind: "recurring", OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
    select: { id: true },
  });
  for (const w of windows) {
    result.materialized += await materializeOccurrences(w.id, now);
  }

  result.rearmed = await rearmSuppressedIncidents(now);
  invalidateCoverageCache();
  return result;
}

/**
 * Clear `notifiedDown` on down resources whose window has finished, so the next
 * probe re-alerts. Exactly once per window (`renotifiedAt`), and only when no
 * later occurrence is still open — a nightly window that reopens tonight must not
 * page every morning at 03:01 for a host the operators already know about.
 */
export async function rearmSuppressedIncidents(now: Date = new Date()): Promise<number> {
  if (!env.MAINTENANCE_RENOTIFY_ON_CLOSE) return 0;

  const due = await prisma.maintenanceWindow.findMany({
    where: {
      suppressAlerts: true,
      // renotifiedAt IS null: never yet handled. Also covers a re-opened window,
      // because refreshOccurrences clears the stamp.
      renotifiedAt: null,
      occurrences: { some: { endsAt: { lte: now } } },
    },
    select: {
      id: true,
      scope: true,
      // The FROZEN copy: the occurrence says what was protected, the window may
      // since have been edited.
      occurrences: { select: { targets: { select: { kind: true, targetId: true } } }, where: { endsAt: { lte: now } } },
      targets: { select: { kind: true, targetId: true } },
    },
  });

  let rearmed = 0;
  for (const w of due) {
    if (await prisma.maintenanceOccurrence.count({ where: { windowId: w.id, endsAt: { gt: now } } })) continue;

    const closedTargets = w.occurrences.flatMap((o) => o.targets);
    const targetList = closedTargets.length > 0 ? closedTargets : w.targets;
    const serverIds = targetList.filter((t) => t.kind === "server").map((t) => t.targetId);
    const serviceIds = targetList.filter((t) => t.kind === "service").map((t) => t.targetId);
    const tagIds = targetList.filter((t) => t.kind === "tag").map((t) => t.targetId);
    const everything = w.scope === "all";

    const serverWhere: Record<string, unknown> = { deletedAt: null, lastStatus: "down", notifiedDown: true };
    if (!everything && serverIds.length > 0) serverWhere.id = { in: serverIds };
    else if (!everything && tagIds.length > 0) serverWhere.tags = { some: { tagId: { in: tagIds } } };

    const serviceWhere: Record<string, unknown> = { deletedAt: null, lastStatus: "down", notifiedDown: true };
    if (!everything && tagIds.length > 0) serviceWhere.tags = { some: { tagId: { in: tagIds } } };
    else if (!everything && serviceIds.length > 0) serviceWhere.id = { in: serviceIds };

    const [servers, services] = await Promise.all([
      // A servers-only window never suppressed services except as dependents, and
      // those are re-armed through the window that covers their host.
      everything || serverIds.length > 0 || tagIds.length > 0
        ? prisma.server.updateMany({ where: serverWhere, data: { notifiedDown: false } })
        : Promise.resolve({ count: 0 }),
      everything || serviceIds.length > 0 || tagIds.length > 0
        ? prisma.service.updateMany({ where: serviceWhere, data: { notifiedDown: false } })
        : Promise.resolve({ count: 0 }),
    ]);

    rearmed += servers.count + services.count;
    await prisma.maintenanceWindow.update({ where: { id: w.id }, data: { renotifiedAt: now } });
  }
  return rearmed;
}

/** Hosts whose services should be silenced right now: down AND covered. */
export async function liveDependentHosts(now: Date = new Date()): Promise<Map<string, number>> {
  const coverage = await loadCoverage(now);
  return downHostsWithWindows(now, coverage);
}

/** Loop, mirroring the heartbeat sweep and the alert dispatcher. */
let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

function schedule(ms: number): void {
  if (!started) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tick(), ms);
  timer.unref?.();
}

async function tick(): Promise<void> {
  if (!started) return;
  if (running) return schedule(env.MAINTENANCE_SWEEP_INTERVAL_MS);
  running = true;
  try {
    await withJobLock("maintenance:sweep", env.JOB_LOCK_TTL_MS, () => sweepMaintenance());
    // Escalation rides the same tick: it needs a per-minute clock, not a new loop.
    const { advanceEscalation } = await import("./escalation.js");
    await withJobLock("escalation:advance", env.JOB_LOCK_TTL_MS, () => advanceEscalation());
  } catch (err) {
    console.error("[maintenance] sweep failed:", (err as Error).message);
  } finally {
    running = false;
    schedule(env.MAINTENANCE_SWEEP_INTERVAL_MS);
  }
}

export function startMaintenanceSweeper(): void {
  if (!env.MAINTENANCE_SWEEP_ENABLED || started) return;
  started = true;
  console.log(`[maintenance] sweeper starting — interval ${env.MAINTENANCE_SWEEP_INTERVAL_MS}ms`);
  schedule(2_000);
}

export function stopMaintenanceSweeper(): void {
  started = false;
  if (timer) clearTimeout(timer);
  timer = null;
}

// ─── DTOs ────────────────────────────────────────────────────────────────────

type WindowRow = {
  id: number;
  name: string;
  description: string | null;
  kind: string;
  recurrence: string | null;
  timezone: string;
  durationMinutes: number;
  startsAt: Date;
  endsAt: Date | null;
  scope: string;
  suppressAlerts: boolean;
  suppressDependents: boolean;
  showOnStatusPages: boolean;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  targets: { kind: string; targetId: number }[];
};

/**
 * Live coverage comes from occurrence rows, never from the raw definition, so the
 * UI shows exactly what the probe path will honour — including a DST-shifted
 * occurrence the operator would not have predicted from the cron expression.
 */
export async function toWindowDto(w: WindowRow): Promise<MaintenanceWindowDto> {
  const now = new Date();
  const [live, upcoming, labels] = await Promise.all([
    prisma.maintenanceOccurrence.findFirst({
      where: { windowId: w.id, startsAt: { lte: now }, endsAt: { gt: now } },
      orderBy: { startsAt: "desc" },
    }),
    prisma.maintenanceOccurrence.findFirst({
      where: { windowId: w.id, startsAt: { gt: now } },
      orderBy: { startsAt: "asc" },
      select: { startsAt: true },
    }),
    targetLabels(w.targets),
  ]);
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    kind: w.kind === "recurring" ? "recurring" : "one_off",
    recurrence: w.recurrence,
    timezone: w.timezone,
    durationMinutes: w.durationMinutes,
    startsAt: w.startsAt.toISOString(),
    endsAt: w.endsAt?.toISOString() ?? null,
    scope: w.scope === "all" ? "all" : w.scope === "tag" ? "tag" : w.scope === "service" ? "service" : "server",
    targets: w.targets
      .filter((t) => TARGET_KINDS.has(t.kind))
      .map((t) => ({
        kind: t.kind as "server" | "service" | "tag",
        targetId: t.targetId,
        label: labels.get(`${t.kind}:${t.targetId}`) ?? null,
      })),
    suppressAlerts: w.suppressAlerts,
    suppressDependents: w.suppressDependents,
    showOnStatusPages: w.showOnStatusPages,
    enabled: w.enabled,
    currentlyActive: !!live,
    activeSince: live?.startsAt.toISOString() ?? null,
    activeUntil: live?.endsAt.toISOString() ?? null,
    nextStartsAt: upcoming?.startsAt.toISOString() ?? null,
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
  };
}

/** Names, so the editor shows "web-01" instead of "#7". */
async function targetLabels(targets: { kind: string; targetId: number }[]): Promise<Map<string, string>> {
  const serverIds = [...new Set(targets.filter((t) => t.kind === "server").map((t) => t.targetId))];
  const serviceIds = [...new Set(targets.filter((t) => t.kind === "service").map((t) => t.targetId))];
  const tagIds = [...new Set(targets.filter((t) => t.kind === "tag").map((t) => t.targetId))];
  const [servers, services, tags] = await Promise.all([
    serverIds.length
      ? prisma.server.findMany({ where: { id: { in: serverIds } }, select: { id: true, hostname: true, deletedAt: true } })
      : [],
    serviceIds.length
      ? prisma.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, serviceName: true, deletedAt: true } })
      : [],
    tagIds.length ? prisma.tag.findMany({ where: { id: { in: tagIds } }, select: { id: true, name: true } }) : [],
  ]);
  const out = new Map<string, string>();
  for (const s of servers) out.set(`server:${s.id}`, s.deletedAt ? `${s.hostname} (deleted)` : s.hostname);
  for (const s of services) out.set(`service:${s.id}`, s.deletedAt ? `${s.serviceName} (deleted)` : s.serviceName);
  for (const t of tags) out.set(`tag:${t.id}`, t.name);
  return out;
}
