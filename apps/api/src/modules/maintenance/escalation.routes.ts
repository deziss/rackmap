import { Hono, type Context } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  EscalationPolicyCreateInput,
  EscalationPolicyUpdateInput,
  EscalationRunListQuery,
  type EscalationPolicyDto,
  type EscalationPolicyListResponse,
  type EscalationRunDto,
  type EscalationRunListResponse,
} from "@inv/shared";
import { Prisma } from "@prisma/client";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { tenantWhere } from "../../lib/tenant.js";
import { validationError, conflict, notFound } from "../../lib/errors.js";
import { acknowledgeRun, stepTimeline } from "../../services/maintenance/escalation.js";

/**
 * Escalation policies and runs — mounted at /api/v1/escalation-policies plus
 * /api/v1/escalation-runs.
 *
 * A policy is an ordered chain: person → person → channel. Delivery is not
 * implemented here: a channel step goes through emitAlert and the existing
 * outbox, and a person step is one addressed email. These routes only manage the
 * chain, list the runs it produced, and let an operator acknowledge or cancel one.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });

const POLICY_SELECT = {
  id: true,
  name: true,
  description: true,
  enabled: true,
  initialDelayMinutes: true,
  stepTimeoutMinutes: true,
  maxCycles: true,
  respectMaintenance: true,
  eventTypes: true,
  filters: true,
  createdAt: true,
  updatedAt: true,
  steps: {
    orderBy: { position: "asc" as const },
    select: { id: true, position: true, targetKind: true, userId: true, channelId: true, afterMinutes: true },
  },
};

type PolicyRow = Awaited<ReturnType<typeof loadPolicy>>;

async function loadPolicy(id: number) {
  const p = await prisma.escalationPolicy.findUnique({ where: { id }, select: POLICY_SELECT });
  if (!p) throw notFound("Escalation policy");
  return p;
}

/** Names only. Never an email address and never a channel credential. */
async function stepLabels(steps: PolicyRow["steps"]): Promise<Map<string, string>> {
  const userIds = steps.map((s) => s.userId).filter((x): x is string => !!x);
  const channelIds = steps.map((s) => s.channelId).filter((x): x is number => x !== null);
  const [users, channels] = await Promise.all([
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    channelIds.length
      ? prisma.alertChannel.findMany({ where: { id: { in: channelIds } }, select: { id: true, name: true } })
      : [],
  ]);
  const out = new Map<string, string>();
  for (const u of users) out.set(`u:${u.id}`, u.name);
  for (const ch of channels) out.set(`c:${ch.id}`, ch.name);
  return out;
}

async function toPolicyDto(row: PolicyRow, opts: { withTimeline?: boolean; startedAt?: Date } = {}): Promise<EscalationPolicyDto> {
  const labels = await stepLabels(row.steps);
  // A preview timeline relative to "now" is what makes a chain reviewable before
  // it has ever fired; it costs no writes.
  const plan =
    opts.withTimeline === false ? [] : await stepTimeline(row.id, opts.startedAt ?? new Date());
  const fires = new Map(plan.map((p) => [`${p.cycle}:${p.position}`, p.firesAt.toISOString()]));
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    initialDelayMinutes: row.initialDelayMinutes,
    stepTimeoutMinutes: row.stepTimeoutMinutes,
    maxCycles: row.maxCycles,
    respectMaintenance: row.respectMaintenance,
    eventTypes: row.eventTypes as EscalationPolicyDto["eventTypes"],
    filters: (row.filters as EscalationPolicyDto["filters"]) ?? null,
    openRuns: await prisma.escalationRun.count({ where: { policyId: row.id, status: { in: ["open", "acknowledged"] } } }),
    steps: row.steps.map((s) => ({
      id: s.id,
      position: s.position,
      targetKind: s.targetKind === "channel" ? ("channel" as const) : ("user" as const),
      userId: s.userId,
      label: s.targetKind === "channel" ? (labels.get(`c:${s.channelId}`) ?? null) : (labels.get(`u:${s.userId}`) ?? null),
      channelId: s.channelId,
      afterMinutes: s.afterMinutes,
      firesAt: fires.get(`1:${s.position}`) ?? null,
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Rejects targets that do not exist. A step pointing at a deleted account is
 * tolerated at run time (skipped, with the reason recorded) but a typo at create
 * time must fail loudly, or the chain silently never pages anyone.
 */
async function assertStepsResolve(
  c: Context,
  steps: { targetKind: "user" | "channel"; userId?: string; channelId?: number }[],
): Promise<void> {
  const userIds = steps.map((s) => s.userId).filter((x): x is string => !!x);
  const channelIds = steps.map((s) => s.channelId).filter((x): x is number => x !== undefined);
  // The channel filter is scoped: alert channels carry their own credentials, and
  // without this a policy could be bound to another tenant's Slack webhook.
  const [users, channels] = await Promise.all([
    userIds.length ? prisma.user.count({ where: { id: { in: userIds } } }) : 0,
    channelIds.length ? prisma.alertChannel.count({ where: { id: { in: channelIds }, ...(await tenantWhere(c)) } }) : 0,
  ]);
  if (users !== new Set(userIds).size) throw validationError("One or more escalation users no longer exist");
  if (channels !== new Set(channelIds).size) throw validationError("One or more escalation channels no longer exist");
}

/** Prisma distinguishes "no value" from SQL NULL for jsonb; a JS null is neither. */
function toJsonInput(v: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  return v === null || v === undefined ? Prisma.JsonNull : (v as Prisma.InputJsonValue);
}

function stepRows(steps: { targetKind: "user" | "channel"; userId?: string; channelId?: number; afterMinutes: number }[]) {
  // Positions are 1-based and follow the submitted order: the editor's list IS
  // the chain, and a gap in `position` would make the UI order disagree with the
  // engine's.
  return steps.map((s, i) => ({
    position: i + 1,
    targetKind: s.targetKind,
    userId: s.targetKind === "user" ? (s.userId ?? null) : null,
    channelId: s.targetKind === "channel" ? (s.channelId ?? null) : null,
    afterMinutes: s.afterMinutes,
  }));
}

export const escalationPolicyRoutes = new Hono()
  .use(requireSession)

  .get("/", requirePermission({ escalationPolicy: ["read"] }), async (c) => {
    const rows = await prisma.escalationPolicy.findMany({
      orderBy: [{ enabled: "desc" }, { name: "asc" }],
      select: POLICY_SELECT,
    });
    const items: EscalationPolicyDto[] = [];
    for (const r of rows) items.push(await toPolicyDto(r, { withTimeline: false }));
    const body: EscalationPolicyListResponse = { items, total: items.length };
    return c.json(body);
  })

  .get("/:id", requirePermission({ escalationPolicy: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await toPolicyDto(await loadPolicy(id)));
  })

  .post(
    "/",
    requirePermission({ escalationPolicy: ["create"] }),
    zValidator("json", EscalationPolicyCreateInput),
    async (c) => {
      const body = c.req.valid("json");
      await assertStepsResolve(c, body.steps);
      const ctx = getAuditCtx(c);
      const created = await prisma.escalationPolicy.create({
        data: {
          name: body.name,
          description: body.description ?? null,
          enabled: body.enabled,
          initialDelayMinutes: body.initialDelayMinutes,
          stepTimeoutMinutes: body.stepTimeoutMinutes,
          maxCycles: body.maxCycles,
          respectMaintenance: body.respectMaintenance,
          eventTypes: body.eventTypes,
          filters: toJsonInput(body.filters),
          createdById: ctx.actorId ?? null,
          steps: { createMany: { data: stepRows(body.steps) } },
        },
        select: POLICY_SELECT,
      });
      await writeAuditDirect({
        ctx,
        category: "data",
        action: "escalation_policy.create",
        entity: "EscalationPolicy",
        entityId: String(created.id),
        after: {
          name: created.name,
          enabled: created.enabled,
          eventTypes: created.eventTypes,
          stepCount: created.steps.length,
          respectMaintenance: created.respectMaintenance,
        },
      });
      return c.json(await toPolicyDto(created), 201);
    },
  )

  .patch(
    "/:id",
    requirePermission({ escalationPolicy: ["update"] }),
    zValidator("param", idParam),
    zValidator("json", EscalationPolicyUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const before = await loadPolicy(id);
      if (body.steps) await assertStepsResolve(c, body.steps);

      const steps = body.steps ?? before.steps.map((s) => ({
        targetKind: s.targetKind === "channel" ? ("channel" as const) : ("user" as const),
        userId: s.userId ?? undefined,
        channelId: s.channelId ?? undefined,
        afterMinutes: s.afterMinutes,
      }));

      const ctx = getAuditCtx(c);
      const row = await prisma.$transaction(async (tx) => {
        const updated = await tx.escalationPolicy.update({
          where: { id },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.description !== undefined ? { description: body.description ?? null } : {}),
            ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
            ...(body.initialDelayMinutes !== undefined ? { initialDelayMinutes: body.initialDelayMinutes } : {}),
            ...(body.stepTimeoutMinutes !== undefined ? { stepTimeoutMinutes: body.stepTimeoutMinutes } : {}),
            ...(body.maxCycles !== undefined ? { maxCycles: body.maxCycles } : {}),
            ...(body.respectMaintenance !== undefined ? { respectMaintenance: body.respectMaintenance } : {}),
            ...(body.eventTypes !== undefined ? { eventTypes: body.eventTypes } : {}),
            ...(body.filters !== undefined ? { filters: toJsonInput(body.filters) } : {}),
          },
          select: POLICY_SELECT,
        });
        if (body.steps) {
          await tx.escalationStep.deleteMany({ where: { policyId: id } });
          await tx.escalationStep.createMany({ data: stepRows(steps).map((r) => ({ ...r, policyId: id })) });
        }
        // Open runs keep their own stepIndex, and EscalationStepDelivery rows
        // point at the OLD step rows through a SetNull FK — history survives a
        // rewrite of the chain, which is what the `position` copy on each
        // delivery row is for.
        return tx.escalationPolicy.findUniqueOrThrow({ where: { id }, select: POLICY_SELECT });
      });

      await writeAuditDirect({
        ctx,
        category: "data",
        action: "escalation_policy.update",
        entity: "EscalationPolicy",
        entityId: String(id),
        before: {
          name: before.name,
          enabled: before.enabled,
          eventTypes: before.eventTypes,
          respectMaintenance: before.respectMaintenance,
          stepCount: before.steps.length,
        },
        after: {
          name: row.name,
          enabled: row.enabled,
          eventTypes: row.eventTypes,
          respectMaintenance: row.respectMaintenance,
          stepCount: row.steps.length,
        },
      });
      return c.json(await toPolicyDto(row));
    },
  )

  .delete("/:id", requirePermission({ escalationPolicy: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadPolicy(id);
    const open = await prisma.escalationRun.count({ where: { policyId: id, status: { in: ["open", "acknowledged"] } } });
    if (open > 0) throw conflict(`${open} escalation run(s) are still open. Cancel them first.`);
    await prisma.escalationPolicy.delete({ where: { id } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "escalation_policy.delete",
      entity: "EscalationPolicy",
      entityId: String(id),
      before: { name: before.name, stepCount: before.steps.length },
    });
    return c.json({ ok: true });
  });

const RUN_SELECT = {
  id: true,
  policyId: true,
  dedupKey: true,
  title: true,
  summary: true,
  status: true,
  stepIndex: true,
  cycle: true,
  startedAt: true,
  nextAt: true,
  acknowledgedAt: true,
  acknowledgedBy: true,
  resolvedAt: true,
  suppressedCount: true,
  serverId: true,
  serviceId: true,
  heartbeatId: true,
  policy: { select: { name: true } },
  steps: {
    orderBy: [{ cycle: "asc" as const }, { position: "asc" as const }],
    select: {
      position: true,
      cycle: true,
      targetKind: true,
      userId: true,
      channelId: true,
      status: true,
      reason: true,
      sentAt: true,
    },
  },
};

type RunRow = {
  id: number;
  policyId: number;
  dedupKey: string;
  title: string;
  summary: string;
  status: string;
  stepIndex: number;
  cycle: number;
  startedAt: Date;
  nextAt: Date | null;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  resolvedAt: Date | null;
  suppressedCount: number;
  serverId: number | null;
  serviceId: number | null;
  heartbeatId: number | null;
  policy: { name: string };
  steps: {
    position: number;
    cycle: number;
    targetKind: string;
    userId: string | null;
    channelId: number | null;
    status: string;
    reason: string | null;
    sentAt: Date | null;
  }[];
};

async function toRunDto(row: RunRow): Promise<EscalationRunDto> {
  const labels = await stepLabels(
    row.steps.map((s) => ({
      id: 0,
      position: s.position,
      targetKind: s.targetKind,
      userId: s.userId,
      channelId: s.channelId,
      afterMinutes: 0,
    })),
  );
  return {
    id: row.id,
    policyId: row.policyId,
    policyName: row.policy.name,
    dedupKey: row.dedupKey,
    title: row.title,
    summary: row.summary,
    status: row.status as EscalationRunDto["status"],
    stepIndex: row.stepIndex,
    cycle: row.cycle,
    startedAt: row.startedAt.toISOString(),
    nextAt: row.nextAt?.toISOString() ?? null,
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
    acknowledgedBy: row.acknowledgedBy,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    suppressedCount: row.suppressedCount,
    serverId: row.serverId,
    serviceId: row.serviceId,
    heartbeatId: row.heartbeatId,
    steps: row.steps.map((s) => ({
      position: s.position,
      cycle: s.cycle,
      targetKind: s.targetKind === "channel" ? "channel" : "user",
      label: s.targetKind === "channel" ? (labels.get(`c:${s.channelId}`) ?? null) : (labels.get(`u:${s.userId}`) ?? null),
      status: s.status,
      reason: s.reason,
      sentAt: s.sentAt?.toISOString() ?? null,
    })),
  };
}

export const escalationRunRoutes = new Hono()
  .use(requireSession)

  .get("/", requirePermission({ escalationPolicy: ["read"] }), zValidator("query", EscalationRunListQuery), async (c) => {
    const q = c.req.valid("query");
    const rows = await prisma.escalationRun.findMany({
      where: {
        ...(q.status ? { status: q.status } : {}),
        ...(q.policyId ? { policyId: q.policyId } : {}),
        ...(q.cursor ? { id: { lt: q.cursor } } : {}),
      },
      orderBy: { id: "desc" },
      take: q.limit + 1,
      select: RUN_SELECT,
    });
    const page = rows.slice(0, q.limit);
    const items: EscalationRunDto[] = [];
    for (const r of page) items.push(await toRunDto(r));
    const body: EscalationRunListResponse = {
      items,
      // Total would need a second count per filter; the UI paginates on cursor
      // alone, and `total` here is the size of this page's filter-free universe
      // approximation is NOT what a caller should read it as — so it is the count
      // of matching rows, taken once.
      total: await prisma.escalationRun.count({
        where: { ...(q.status ? { status: q.status } : {}), ...(q.policyId ? { policyId: q.policyId } : {}) },
      }),
      nextCursor: rows.length > q.limit ? (page[page.length - 1]?.id ?? null) : null,
    };
    return c.json(body);
  })

  .get("/:id", requirePermission({ escalationPolicy: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const row = await prisma.escalationRun.findUnique({ where: { id }, select: RUN_SELECT });
    if (!row) throw notFound("Escalation run");
    return c.json(await toRunDto(row));
  })

  /**
   * POST /escalation-runs/:id/ack — stops the chain.
   *
   * This is the endpoint an acknowledge link in a page/email should hit (through
   * a session today; a signed one-click token is the obvious next step and is
   * deliberately NOT faked here).
   */
  .post("/:id/ack", requirePermission({ maintenanceWindow: ["acknowledge"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const body = (await c.req.json<{ note?: string }>().catch(() => ({}))) as { note?: string };
    const by = (c.get("user") as { email?: string } | undefined)?.email ?? "system";
    const run = await acknowledgeRun({ runId: id, by, note: typeof body.note === "string" ? body.note.slice(0, 2000) : null });
    if (!run) throw notFound("Escalation run");
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "escalation.acknowledge",
      entity: "EscalationRun",
      entityId: String(id),
      after: { policy: run.policyName, dedupKey: run.dedupKey, by, alreadyAcknowledged: run.alreadyAcknowledged, note: body.note ?? null },
    });
    // 200 either way; the flag lets the UI say "already acknowledged by X"
    // instead of implying the click is what stopped the chain.
    return c.json({ ok: true, id: run.id, alreadyAcknowledged: run.alreadyAcknowledged });
  })

  /**
   * POST /escalation-runs/:id/cancel — stand down without an ack. For a drill, or
   * when the incident was resolved elsewhere and the resolve event never arrived.
   */
  .post("/:id/cancel", requirePermission({ escalationPolicy: ["update"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await prisma.escalationRun.findUnique({
      where: { id },
      select: { id: true, status: true, dedupKey: true, policy: { select: { name: true } } },
    });
    if (!before) throw notFound("Escalation run");
    await prisma.escalationRun.update({
      where: { id },
      data: { status: "cancelled", nextAt: null, resolvedAt: new Date() },
    });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "escalation.resolve",
      entity: "EscalationRun",
      entityId: String(id),
      before: { status: before.status },
      after: { status: "cancelled", dedupKey: before.dedupKey, policy: before.policy.name },
    });
    return c.json({ ok: true });
  });
