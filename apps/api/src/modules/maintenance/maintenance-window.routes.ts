import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  MaintenanceAckInput,
  MaintenanceWindowCreateInput,
  MaintenanceWindowUpdateInput,
  type ActiveMaintenanceResponse,
  type MaintenanceAckDto,
  type MaintenanceOccurrenceDto,
  type MaintenanceStateDto,
  type MaintenanceWindowDto,
  type MaintenanceWindowListResponse,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { conflict, notFound } from "../../lib/errors.js";
import {
  assertTargetsResolve,
  assertWindowInput,
  refreshOccurrences,
  toWindowDto,
  type WindowWriteInput,
} from "../../services/maintenance/windows.service.js";
import { invalidateCoverageCache, loadCoverage, serverSpans, serviceSpans } from "../../services/maintenance/store.js";
import { acknowledgeRun } from "../../services/maintenance/escalation.js";

/**
 * Maintenance windows — mounted at /api/v1/maintenance-windows.
 *
 * Permission is `maintenanceWindow` (read/create/update/delete/acknowledge).
 * It is deliberately NOT the pre-existing `maintenance.manage`, which means
 * probe-history STORAGE maintenance (`/status-history/prune`); the two verbs
 * have nothing to do with each other and an operator granting one must not get
 * the other.
 *
 * Every mutating route audits. Reading is not audited: this is polled by the UI
 * for its "under maintenance" badges.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });
const paramWithId = idParam;

const ListQuery = z.object({
  enabled: z.enum(["true", "false"]).optional(),
  scope: z.enum(["server", "service", "tag", "all"]).optional(),
  /** Include past occurrences in the response's window list (default: all). */
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const OccurrenceQuery = z.object({
  /** Days ahead to list scheduled occurrences for a recurring window. */
  days: z.coerce.number().int().min(1).max(90).default(14),
});

const WINDOW_SELECT = {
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

type WindowRow = Awaited<ReturnType<typeof loadWindow>>;

async function loadWindow(id: number) {
  const w = await prisma.maintenanceWindow.findUnique({ where: { id }, select: WINDOW_SELECT });
  if (!w) throw notFound("Maintenance window");
  return w;
}

/** Body + resolved row → the shape the service layer validates and stores. */
function toWriteInput(body: MaintenanceWindowCreateInput): WindowWriteInput {
  return {
    name: body.name,
    description: body.description ?? null,
    kind: body.kind,
    recurrence: body.recurrence ?? null,
    timezone: body.timezone,
    durationMinutes: body.durationMinutes,
    startsAt: new Date(body.startsAt),
    endsAt: body.endsAt ? new Date(body.endsAt) : null,
    scope: body.scope,
    targets: body.targets.map((t) => ({ kind: t.kind as "server" | "service" | "tag", targetId: t.targetId })),
    suppressAlerts: body.suppressAlerts,
    suppressDependents: body.suppressDependents,
    showOnStatusPages: body.showOnStatusPages,
    enabled: body.enabled,
  };
}

/**
 * The duplicate-window guard. An overlapping second window for the same target
 * is almost always an accident (two people booking the same host), and a
 * `?force=true` retry is a cheap price for catching it.
 */
async function assertNoOverlap(input: WindowWriteInput, exceptWindowId?: number): Promise<void> {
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

const AckDtoShape = (a: {
  id: number;
  windowId: number | null;
  occurrenceId: number | null;
  dedupKey: string | null;
  kind: string;
  note: string | null;
  acknowledgedBy: string;
  acknowledgedAt: Date;
  status: string;
}): MaintenanceAckDto => ({
  id: a.id,
  windowId: a.windowId,
  occurrenceId: a.occurrenceId,
  dedupKey: a.dedupKey,
  kind: a.kind,
  note: a.note,
  acknowledgedBy: a.acknowledgedBy,
  acknowledgedAt: a.acknowledgedAt.toISOString(),
  status: a.status,
});

export const maintenanceWindowRoutes = new Hono()
  .use(requireSession)

  // GET /maintenance-windows
  .get("/", requirePermission({ maintenanceWindow: ["read"] }), zValidator("query", ListQuery), async (c) => {
    const q = c.req.valid("query");
    const rows = await prisma.maintenanceWindow.findMany({
      where: {
        ...(q.enabled ? { enabled: q.enabled === "true" } : {}),
        ...(q.scope ? { scope: q.scope } : {}),
      },
      orderBy: [{ enabled: "desc" }, { startsAt: "desc" }],
      take: q.limit,
      select: WINDOW_SELECT,
    });
    const items: MaintenanceWindowDto[] = [];
    for (const w of rows) items.push(await toWindowDto(w));
    const body: MaintenanceWindowListResponse = { items, total: items.length };
    return c.json(body);
  })

  // GET /maintenance-windows/active — what is suppressed right now. Ordered
  // before /:id so "active" is never parsed as an id.
  .get("/active", requirePermission({ maintenanceWindow: ["read"] }), async (c) => {
    const coverage = await loadCoverage(new Date(), { force: true });
    const items: ActiveMaintenanceResponse["items"] = [];
    const serverIds = new Set<number>();
    const serviceIds = new Set<number>();
    for (const b of coverage.banners) {
      if (b.startsAt.getTime() > Date.now()) continue; // scheduled, not active
      items.push({
        occurrenceId: b.occurrenceId,
        windowId: b.windowId,
        name: b.name,
        description: b.description,
        startsAt: b.startsAt.toISOString(),
        endsAt: b.endsAt.toISOString(),
        // Every active window is listed here, including an internal-only one —
        // this is the operator's view of what is suppressed right now.
        showOnStatusPages: b.showOnStatusPages,
        serverIds: b.serverIds,
        serviceIds: b.serviceIds,
        coversEverything: b.coversEverything,
      });
      for (const id of b.serverIds) serverIds.add(id);
      for (const id of b.serviceIds) serviceIds.add(id);
    }
    const body: ActiveMaintenanceResponse = { items, serverCount: serverIds.size, serviceCount: serviceIds.size };
    return c.json(body);
  })

  // GET /maintenance-windows/:id
  .get("/:id", requirePermission({ maintenanceWindow: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await toWindowDto(await loadWindow(id)));
  })

  // GET /maintenance-windows/:id/occurrences — the schedule made concrete,
  // which is how an operator sanity-checks a cron + timezone combination.
  .get(
    "/:id/occurrences",
    requirePermission({ maintenanceWindow: ["read"] }),
    zValidator("param", idParam),
    zValidator("query", OccurrenceQuery),
    async (c) => {
      const { id } = c.req.valid("param");
      const { days } = c.req.valid("query");
      const window = await prisma.maintenanceWindow.findUnique({ where: { id }, select: { id: true, name: true } });
      if (!window) throw notFound("Maintenance window");
      const now = new Date();
      const rows = await prisma.maintenanceOccurrence.findMany({
        where: { windowId: id, endsAt: { gte: now }, startsAt: { lte: new Date(now.getTime() + days * 86_400_000) } },
        orderBy: { startsAt: "asc" },
        take: 200,
        select: { id: true, windowId: true, startsAt: true, endsAt: true, state: true },
      });
      const acked = await prisma.maintenanceAck.findMany({
        where: { occurrenceId: { in: rows.map((r) => r.id) }, status: "active" },
        select: { occurrenceId: true },
      });
      const ackedIds = new Set(acked.map((a) => a.occurrenceId));
      const items: MaintenanceOccurrenceDto[] = rows.map((r) => ({
        id: r.id,
        windowId: r.windowId,
        windowName: window.name,
        startsAt: r.startsAt.toISOString(),
        endsAt: r.endsAt.toISOString(),
        state: r.state,
        acknowledged: ackedIds.has(r.id),
      }));
      return c.json({ items, total: items.length });
    },
  )

  // POST /maintenance-windows
  .post(
    "/",
    requirePermission({ maintenanceWindow: ["create"] }),
    zValidator("json", MaintenanceWindowCreateInput),
    async (c) => {
      const body = c.req.valid("json");
      const force = c.req.query("force") === "true";
      const input = toWriteInput(body);
      assertWindowInput(input);
      await assertTargetsResolve(input);
      if (!force) await assertNoOverlap(input);

      const ctx = getAuditCtx(c);
      const email = (c.get("user") as { email?: string } | undefined)?.email ?? "system";
      const window = await prisma.maintenanceWindow.create({
        data: {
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
        after: { ...input, startsAt: input.startsAt.toISOString(), endsAt: input.endsAt?.toISOString() ?? null, forced: force },
      });
      // The actor is recorded on the row; the audit row carries the id.
      void email;
      return c.json(await toWindowDto(window), 201);
    },
  )

  // PATCH /maintenance-windows/:id
  .patch(
    "/:id",
    requirePermission({ maintenanceWindow: ["update"] }),
    zValidator("param", idParam),
    zValidator("json", MaintenanceWindowUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const before = await loadWindow(id);
      const merged = toWriteInput({
        name: body.name ?? before.name,
        description: body.description === undefined ? before.description : (body.description ?? null),
        kind: (body.kind ?? (before.kind === "recurring" ? "recurring" : "one_off")) as "one_off" | "recurring",
        recurrence: body.recurrence === undefined ? before.recurrence : (body.recurrence ?? null),
        timezone: body.timezone ?? before.timezone,
        durationMinutes: body.durationMinutes ?? before.durationMinutes,
        // toISOString(), not toString(): Date#toString() drops the milliseconds,
        // so patching any other field would silently shift the window's start.
        startsAt: body.startsAt ?? before.startsAt.toISOString(),
        endsAt: body.endsAt === undefined ? (before.endsAt?.toISOString() ?? null) : (body.endsAt ?? null),
        scope: body.scope ?? (before.scope as "server" | "service" | "tag" | "all"),
        targets:
          body.targets ??
          before.targets.map((t) => ({
            kind: t.kind as "server" | "service" | "tag" | "all",
            targetId: t.targetId,
          })),
        suppressAlerts: body.suppressAlerts ?? before.suppressAlerts,
        suppressDependents: body.suppressDependents ?? before.suppressDependents,
        showOnStatusPages: body.showOnStatusPages ?? before.showOnStatusPages,
        enabled: body.enabled ?? before.enabled,
      });
      assertWindowInput(merged);
      await assertTargetsResolve(merged);
      if (merged.scope !== "all" && (body.targets || body.startsAt || body.endsAt || body.kind)) {
        await assertNoOverlap(merged, id);
      }

      const ctx = getAuditCtx(c);
      const window = await prisma.$transaction(async (tx) => {
        const updated = await tx.maintenanceWindow.update({
          where: { id },
          data: {
            name: merged.name,
            description: merged.description,
            kind: merged.kind,
            recurrence: merged.kind === "recurring" ? merged.recurrence : null,
            timezone: merged.timezone,
            durationMinutes: merged.durationMinutes,
            startsAt: merged.startsAt,
            endsAt: merged.endsAt,
            scope: merged.scope,
            suppressAlerts: merged.suppressAlerts,
            suppressDependents: merged.suppressDependents,
            showOnStatusPages: merged.showOnStatusPages,
            enabled: merged.enabled,
          },
          select: WINDOW_SELECT,
        });
        // Replace the target rows wholesale: sending `targets: []` for a
        // non-"all" scope is rejected by the input, so this never empties a
        // targeted window by accident.
        await tx.maintenanceWindowTarget.deleteMany({ where: { windowId: id } });
        if (merged.scope !== "all" && merged.targets.length > 0) {
          await tx.maintenanceWindowTarget.createMany({
            data: merged.targets.map((t) => ({ windowId: id, kind: t.kind, targetId: t.targetId })),
            skipDuplicates: true,
          });
        }
        return updated;
      });

      await refreshOccurrences(id);
      await writeAuditDirect({
        ctx,
        category: "data",
        action: "maintenance_window.update",
        entity: "MaintenanceWindow",
        entityId: String(id),
        before: {
          name: before.name,
          kind: before.kind,
          recurrence: before.recurrence,
          timezone: before.timezone,
          durationMinutes: before.durationMinutes,
          startsAt: before.startsAt.toISOString(),
          endsAt: before.endsAt?.toISOString() ?? null,
          scope: before.scope,
          suppressAlerts: before.suppressAlerts,
          suppressDependents: before.suppressDependents,
          showOnStatusPages: before.showOnStatusPages,
          enabled: before.enabled,
          targets: before.targets.map((t) => `${t.kind}:${t.targetId}`),
        },
        after: {
          name: merged.name,
          kind: merged.kind,
          recurrence: merged.recurrence,
          timezone: merged.timezone,
          durationMinutes: merged.durationMinutes,
          startsAt: merged.startsAt.toISOString(),
          endsAt: merged.endsAt?.toISOString() ?? null,
          scope: merged.scope,
          suppressAlerts: merged.suppressAlerts,
          suppressDependents: merged.suppressDependents,
          showOnStatusPages: merged.showOnStatusPages,
          enabled: merged.enabled,
          targets: merged.targets.map((t) => `${t.kind}:${t.targetId}`),
        },
      });
      invalidateCoverageCache();
      return c.json(await toWindowDto(window));
    },
  )

  // DELETE /maintenance-windows/:id — cascades occurrences and acks.
  .delete("/:id", requirePermission({ maintenanceWindow: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadWindow(id);
    await prisma.maintenanceWindow.delete({ where: { id } });
    invalidateCoverageCache();
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "maintenance_window.delete",
      entity: "MaintenanceWindow",
      entityId: String(id),
      before: {
        name: before.name,
        kind: before.kind,
        scope: before.scope,
        startsAt: before.startsAt.toISOString(),
        endsAt: before.endsAt?.toISOString() ?? null,
        enabled: before.enabled,
      },
    });
    return c.json({ ok: true });
  })

  /**
   * POST /maintenance-windows/ack — "yes, we know".
   *
   * Acknowledging by dedupKey also stops a live escalation run, which is the
   * whole point of the acknowledge button on an alert. A window/occurrence ack
   * records who said they knew; it does not silence anything by itself, because
   * the window already silences by schedule — silence is a property of the
   * window, not of the ack.
   */
  .post("/ack", requirePermission({ maintenanceWindow: ["acknowledge"] }), zValidator("json", MaintenanceAckInput), async (c) => {
    const input = c.req.valid("json");
    const ctx = getAuditCtx(c);
    const by = (c.get("user") as { email?: string } | undefined)?.email ?? "system";
    const now = new Date();

    let occurrenceId: number | null = null;
    let windowId: number | null = null;

    if (input.occurrenceId) {
      const occ = await prisma.maintenanceOccurrence.findUnique({
        where: { id: input.occurrenceId },
        select: { id: true, windowId: true, window: { select: { name: true } } },
      });
      if (!occ) throw notFound("Maintenance occurrence");
      occurrenceId = occ.id;
      windowId = occ.windowId;
    } else if (input.windowId) {
      const w = await prisma.maintenanceWindow.findUnique({ where: { id: input.windowId }, select: { id: true, name: true } });
      if (!w) throw notFound("Maintenance window");
      windowId = w.id;
      const live = await prisma.maintenanceOccurrence.findFirst({
        where: { windowId: w.id, startsAt: { lte: now }, endsAt: { gt: now } },
        orderBy: { startsAt: "desc" },
        select: { id: true },
      });
      occurrenceId = live?.id ?? null;
    }

    let ack: MaintenanceAckDto | null = null;
    if (windowId !== null || occurrenceId !== null) {
      const row = await prisma.maintenanceAck.create({
        data: {
          windowId,
          occurrenceId,
          kind: occurrenceId ? "occurrence" : "window",
          note: input.note ?? null,
          acknowledgedBy: by,
          acknowledgedAt: now,
          status: "active",
        },
      });
      ack = AckDtoShape(row);
    }

    // An incident key stops the chain (and is itself recorded as an ack).
    let escalationRunId: number | null = null;
    if (input.dedupKey) {
      const run = await acknowledgeRun({ dedupKey: input.dedupKey, by, note: input.note ?? null, now });
      escalationRunId = run?.id ?? null;
    }

    await writeAuditDirect({
      ctx,
      category: "data",
      action: "maintenance_window.acknowledge",
      entity: windowId ? "MaintenanceWindow" : "AlertEvent",
      entityId: String(windowId ?? input.dedupKey),
      after: {
        windowId,
        occurrenceId,
        dedupKey: input.dedupKey ?? null,
        note: input.note ?? null,
        escalationRunId,
      },
    });
    return c.json({ ok: true, ack, escalationRunId });
  })

  // GET /maintenance-windows/acks — recent acknowledgement history.
  .get("/acks/list", requirePermission({ maintenanceWindow: ["read"] }), async (c) => {
    const rows = await prisma.maintenanceAck.findMany({
      orderBy: { acknowledgedAt: "desc" },
      take: 100,
      select: {
        id: true,
        windowId: true,
        occurrenceId: true,
        dedupKey: true,
        kind: true,
        note: true,
        acknowledgedBy: true,
        acknowledgedAt: true,
        status: true,
      },
    });
    return c.json({ items: rows.map(AckDtoShape), total: rows.length });
  });

/** Read-only maintenance state for one resource; used by both sub-resource groups. */
async function maintenanceState(kind: "server" | "service", id: number): Promise<MaintenanceStateDto> {
  const now = new Date();
  const coverage = await loadCoverage(now);
  const spans = kind === "server" ? serverSpans(coverage, id, now) : serviceSpans(coverage, id, now);
  const span = spans[0] ?? null;

  /*
   * The BADGE is deliberately wider than the SUPPRESSION. `serverSpans` only
   * holds windows that actually mute alerts, so a window created with
   * "suppress alerts" off — a pure calendar marker — would render nowhere, while
   * the public status page would still show its banner. Banners exist for every
   * live window, so the informational view reads them and stays consistent.
   */
  const declared = coverage.banners.find(
    (b) =>
      now >= b.startsAt &&
      now < b.endsAt &&
      (b.coversEverything || (kind === "server" ? b.serverIds : b.serviceIds).includes(id)),
  );

  let dependentOnDownHost = false;
  if (kind === "service" && !span) {
    const svc = await prisma.service.findUnique({ where: { id }, select: { serverIp: true } });
    const host = svc?.serverIp ? coverage.dependentHosts.get(svc.serverIp)?.find((s) => now >= s.startsAt && now < s.endsAt) : undefined;
    if (host) {
      // Only a host that is actually DOWN silences its services — a healthy host
      // sitting quietly inside a window must not hide a service that broke on its own.
      const down = await prisma.server.findFirst({
        where: { ip: svc!.serverIp!, deletedAt: null, lastStatus: "down" },
        select: { id: true },
      });
      dependentOnDownHost = !!down;
    }
  }

  const acknowledged = span
    ? (await prisma.maintenanceAck.count({ where: { windowId: span.windowId, status: "active" } })) > 0
    : false;

  return {
    underMaintenance: !!span || !!declared,
    dependentOnDownHost,
    windowId: span?.windowId ?? declared?.windowId ?? null,
    windowName: span?.windowName ?? declared?.name ?? null,
    endsAt: (span?.endsAt ?? declared?.endsAt ?? null)?.toISOString() ?? null,
    acknowledged,
  };
}

/**
 * Per-resource maintenance state, mounted inside the resource's own route group
 * so a badge comes from the same path as the resource:
 *
 *   GET /api/v1/servers/:id/maintenance
 *   GET /api/v1/services/:id/maintenance
 *
 * Gated on reading the resource, not on `maintenanceWindow.read`: the badge has
 * to render for anyone who can see the server, and it leaks only a window name
 * and an instant.
 */
export const serverMaintenanceRoutes = new Hono().get(
  "/:id/maintenance",
  requireSession,
  requirePermission({ server: ["read"] }),
  zValidator("param", paramWithId),
  async (c) => c.json(await maintenanceState("server", c.req.valid("param").id)),
);

export const serviceMaintenanceRoutes = new Hono().get(
  "/:id/maintenance",
  requireSession,
  // `server.read`, not `service.read`: there is no `service` resource in the
  // permission statement — services have always been gated by the server
  // permissions (see modules/services/service.routes.ts). Asking for a resource
  // that does not exist would deny everybody, including admins.
  requirePermission({ server: ["read"] }),
  zValidator("param", paramWithId),
  async (c) => c.json(await maintenanceState("service", c.req.valid("param").id)),
);
