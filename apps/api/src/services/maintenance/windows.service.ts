import type { MaintenanceWindowDto } from "@inv/shared";
import { conflict, validationError } from "../../lib/errors.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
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
 * definition owns them, and the row RUNNING right now is RECONCILED against the
 * window rather than frozen: shortening a live window has to shorten the badge,
 * the banner and the suppression, and un-listing a host has to stop suppressing
 * it. Nothing is deleted while it is protecting you unless the edit removed it,
 * so a window that started while you were fixing a typo keeps protecting you.
 * Finished occurrences stay exactly as they were, which is what makes last week's
 * history trustworthy. Deleting a window cascades its occurrences away.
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

/**
 * The duplicate-window guard. An overlapping second window for the same target
 * is almost always an accident (two people booking the same host), and a
 * `?force=true` retry is a cheap price for catching it.
 */
export async function assertNoWindowOverlap(input: WindowWriteInput, exceptWindowId?: number): Promise<void> {
  if (input.scope === "all") return;
  const startsAt = input.startsAt;
  const endsAt = input.endsAt ?? new Date(startsAt.getTime() + input.durationMinutes * 60_000);
  const others = await prisma.maintenanceWindow.findMany({
    where: {
      enabled: true,
      id: exceptWindowId !== undefined ? { not: exceptWindowId } : undefined,
      OR: [
        { startsAt: { lt: endsAt }, endsAt: null },
        { startsAt: { lt: endsAt }, endsAt: { gt: startsAt } },
      ],
      targets: { some: { OR: input.targets.map((t) => ({ kind: t.kind, targetId: t.targetId })) } },
    },
    select: { id: true, name: true },
  });
  if (others.length > 0) {
    throw conflict(`Overlaps the existing window "${others[0]!.name}" (#${others[0]!.id}) on the same target`);
  }
}

/**
 * Create a window, end to end: validate, refuse a duplicate, insert with its * target rows, materialise occurrences, drop the coverage cache, audit.
 *
 * The single-window route and the bulk "book a window for this whole selection"
 * action both go through here. Booking a window has six steps whose omission is
 * silent (forget `refreshOccurrences()` and the window protects nothing until
 * the next sweep; forget the cache invalidation and the UI says nothing for its
 * whole TTL), so there is exactly one implementation of the sequence.
 *
 * `force` skips only the overlap guard — the same meaning it has on
 * `POST /maintenance-windows?force=true`.
 */
/**
 * T4-MSP: server/service window targets must belong to the window's tenant,
 * so one client cannot silence another client's alerting. Tags stay global
 * (instance labelling), and the coverage layer filters tag expansion by the
 * window's tenant anyway — a tag that catches foreign hosts simply covers
 * nothing foreign (see services/maintenance/store.ts).
 */
export async function assertTenantTargets(input: WindowWriteInput, tenantId: number): Promise<void> {
  if (input.scope === "all" || input.targets.length === 0) return;
  const serverIds = [...new Set(input.targets.filter((t) => t.kind === "server").map((t) => t.targetId))];
  const serviceIds = [...new Set(input.targets.filter((t) => t.kind === "service").map((t) => t.targetId))];
  if (serverIds.length === 0 && serviceIds.length === 0) return;
  const [srv, svc] = await Promise.all([
    // A soft-deleted host must not stay bindable: without `deletedAt: null` the
    // count matched and a window could be aimed at a decommissioned server,
    // which then silences alerts for an address that no longer exists.
    serverIds.length ? prisma.server.count({ where: { id: { in: serverIds }, tenantId, deletedAt: null } }) : 0,
    serviceIds.length ? prisma.service.count({ where: { id: { in: serviceIds }, tenantId, deletedAt: null } }) : 0,
  ]);
  if (srv !== serverIds.length || svc !== serviceIds.length) {
    throw validationError("One or more selected servers/services no longer exist");
  }
}

export async function createMaintenanceWindow(
  input: WindowWriteInput,
  ctx: AuditCtx = {},
  opts: { force?: boolean; tenantId?: number | null } = {},
): Promise<WindowRow> {
  assertWindowInput(input);
  await assertTargetsResolve(input);
  if (opts.tenantId != null) await assertTenantTargets(input, opts.tenantId);
  if (!opts.force) await assertNoWindowOverlap(input);

  const window = await prisma.maintenanceWindow.create({
    data: {
      ...(opts.tenantId != null ? { tenantId: opts.tenantId } : {}),
      name: input.name,
      description: input.description,
      kind: input.kind,
      recurrence: input.recurrence,
      timezone: input.timezone,
      durationMinutes: input.durationMinutes,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      scope: input.scope,
      suppressAlerts: input.suppressAlerts,
      suppressDependents: input.suppressDependents,
      showOnStatusPages: input.showOnStatusPages,
      enabled: input.enabled,
      createdById: ctx.actorId ?? null,
      targets: {
        createMany: {
          // scope:"all" stores no rows: the DTO says `scope:"all"` and the
          // occurrence materialisation writes the "all" sentinel itself.
          // Nested createMany supplies windowId itself.
          data: input.scope === "all" ? [] : input.targets,
          skipDuplicates: true,
        },
      },
    },
    select: WINDOW_SELECT,
  });
  await refreshOccurrences(window.id);
  // Badges and banners read a short-lived coverage cache. Leaving it warm
  // would make a window you just created take up to its TTL to appear, which
  // reads as "my window did nothing".
  invalidateCoverageCache();
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "maintenance_window.create",
    entity: "MaintenanceWindow",
    entityId: String(window.id),
    after: { ...input, startsAt: input.startsAt.toISOString(), endsAt: input.endsAt?.toISOString() ?? null, forced: opts.force === true },
  });
  return window;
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
 * see MaintenanceOccurrenceTarget) up to the horizon. *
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
 * The occurrence span a window intends to be covering at `now`, or null if it
 * intends to cover nothing. `materializeOccurrences` only ever creates FUTURE
 * rows, so this answers the other half of an edit: what should the row that is
 * live right now look like?
 */
async function intendedLiveSpan(
  w: WindowForMaterialize,
  now: Date,
): Promise<{ startsAt: Date; endsAt: Date } | null> {
  if (w.kind === "one_off") {
    return w.endsAt && w.startsAt.getTime() <= now.getTime() && w.endsAt.getTime() > now.getTime()
      ? { startsAt: w.startsAt, endsAt: w.endsAt }
      : null;
  }
  const fields = fieldsOf(w);
  if (!fields) return null;
  // Seek back further than the longest possible duration plus a DST day, so an
  // occurrence that started before the range and still covers `now` is found.
  const seekFrom = new Date(now.getTime() - w.durationMinutes * 60_000 - 36 * 3_600_000);
  return (
    occurrencesInRange(fields, seekFrom, now).find((o) => o.startsAt <= now && now < o.endsAt) ?? null
  );
}

/**
 * Reconcile the occurrence that is LIVE right now with the window it belongs to.
 *
 * Freezing an occurrence's start, end and targets when it is created is right for
 * HISTORY — a report about last week's window must describe the window as it was
 * scheduled. Applying that freeze to the occurrence running at this instant is
 * wrong: shortening a live window left its badge, status-page banner and every
 * suppression decision pointing at the old, longer end time, and removing a host
 * from a live window could not stop it being suppressed. The window row is what
 * an operator edits, so while an occurrence is live it follows the window.
 *
 * A live row the window no longer intends is dropped: keeping it would keep
 * suppressing alerts for a window the operator has just disabled, moved or
 * rescheduled.
 */
async function syncLiveOccurrence(windowId: number, now: Date): Promise<void> {
  const live = await prisma.maintenanceOccurrence.findMany({
    where: { windowId, startsAt: { lte: now }, endsAt: { gt: now } },
    orderBy: { endsAt: "desc" },
    select: { id: true, startsAt: true, endsAt: true, _count: { select: { acks: true } } },
  });
  if (live.length === 0) return;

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
  // A disabled window is already invisible to loadCoverage (`window: { enabled:
  // true }`), so there is nothing stale to clean up while it is switched off.
  if (!w || !w.enabled) return;

  const intended = await intendedLiveSpan(w, now);
  const keeper = live[0]!;

  /*
   * A pathological schedule ("* * * * *" for 90 minutes) overlaps hundreds of
   * live occurrences, so only the one the window currently means is reconciled
   * and the rest stay put; the sweep ends them. Occurrences somebody has already
   * acknowledged are never dropped, whatever the edit did — an ack and the
   * history under it are facts about the past, not drafts.
   */
  const acked = (o: (typeof live)[number]) => o._count.acks > 0;
  const wanted = intended ? live.find((o) => o.startsAt.getTime() === intended.startsAt.getTime()) ?? null : null;
  const target = wanted ?? keeper;
  if (!intended && acked(target)) return;

  const stale = live.filter((o) => o.id !== target.id && !acked(o)).map((o) => o.id);

  if (!intended) {
    await prisma.maintenanceOccurrence.delete({ where: { id: target.id } });
    await prisma.maintenanceOccurrence.deleteMany({ where: { id: { in: stale } } });
    return;
  }

  const t =
    w.scope === "all" ? [{ kind: "all", targetId: 0 }] : w.targets.map((x) => ({ kind: x.kind, targetId: x.targetId }));
  await prisma.maintenanceOccurrence.deleteMany({ where: { id: { in: stale } } });
  await prisma.$transaction([
    prisma.maintenanceOccurrence.update({
      // startsAt follows as well: materializeOccurrences decides "already
      // materialised" by startsAt, so leaving it behind would insert a second
      // live row for the same window.
      where: { id: target.id },
      data: { startsAt: intended.startsAt, endsAt: intended.endsAt, scope: w.scope },
    }),
    // Targets are replaced rather than merged: this is what "this host is no
    // longer under maintenance" has to mean while the window is live.
    prisma.maintenanceOccurrenceTarget.deleteMany({ where: { occurrenceId: target.id } }),
    prisma.maintenanceOccurrenceTarget.createMany({
      data: t.map((x) => ({ ...x, occurrenceId: target.id })),
      skipDuplicates: true,
    }),
  ]);
}

/**
 * Rebuild a window's occurrences after an edit: FUTURE open rows are replaced
 * wholesale, the row that is LIVE right now is reconciled in place, and
 * `renotifiedAt` is cleared so a window that runs again gets its close-time
 * re-arm again.
 */
export async function refreshOccurrences(windowId: number, now: Date = new Date()): Promise<void> {
  await prisma.maintenanceOccurrence.deleteMany({ where: { windowId, startsAt: { gt: now }, state: "open" } });
  await syncLiveOccurrence(windowId, now);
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

/** Every column `WindowRow` describes, so create/get/PATCH return one shape. */
export const WINDOW_SELECT = {
  id: true,
  name: true,
  description: true,
  kind: true,
  recurrence: true,
  timezone: true,
  durationMinutes: true,
  startsAt: true,
  endsAt: true,
  scope: true,
  suppressAlerts: true,
  suppressDependents: true,
  showOnStatusPages: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
  targets: { select: { kind: true, targetId: true } },
} as const;

export type WindowRow = {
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
