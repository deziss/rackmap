import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  NetBoxItemsQuery,
  NetBoxSyncListQuery,
  NetBoxTargetCreateInput,
  NetBoxTargetUpdateInput,
  type NetBoxSyncRunDto,
  type NetBoxSyncItemDto,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { callerIdentity, rateLimit } from "../../middleware/rate-limit.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { conflict, notFound } from "../../lib/errors.js";
import { createTarget, deleteTarget, getTarget, listTargets, testTarget, toTargetDto, updateTarget } from "../../services/netbox/netbox.targets.js";
import { cancelSync, pruneRunHistory, runPreview, startSync } from "../../services/netbox/netbox.sync.js";
import type { NetBoxTarget } from "@prisma/client";

/**
 * Publish-to-NetBox — /api/v1/netbox, authenticated (T3-A).
 *
 * RBAC (netbox family, see packages/shared/src/permissions.ts):
 *  - `netbox:read`    — targets, runs, items, preview, test connection. A
 *    preview exposes hostnames and IPs (inventory read, which readers already
 *    have) and a test connection makes one guarded outbound call — both are
 *    audited, and both are rate-limited because they touch an external system.
 *  - `netbox:manage`  — target CRUD. An admin attaches a WRITE token for an
 *    external CMDB here; nobody can read it back afterwards.
 *  - `netbox:sync`    — start and cancel runs. Distinct from `manage` on
 *    purpose: "you may operate the sync" is delegable to a NOC, "you may point
 *    RackMap at a new CMDB with a new token" is not.
 *
 * Every response is a DTO built field by field; no Prisma target row leaves
 * this module, so `tokenEnc` cannot leak by a spread ever growing a new field.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });
const runIdParam = z.object({ runId: z.coerce.number().int().positive() });

/** Preview and test both reach out to the target. 10 per 5 min per user. */
const outboundRateLimit = rateLimit({
  windowMs: 5 * 60_000,
  max: 10,
  key: (c) => `${callerIdentity(c)}|netbox-outbound`,
  message: "Too many NetBox preview/test requests. Try again in a few minutes.",
});

/** A sync writes to an external CMDB; one start per minute per user. */
const syncRateLimit = rateLimit({
  windowMs: 60_000,
  max: 3,
  key: (c) => `${callerIdentity(c)}|netbox-sync`,
  message: "Too many NetBox syncs started. Wait a minute.",
});

function requireTarget(id: number): Promise<NetBoxTarget> {
  return getTarget(id);
}

function toRunDto(r: {
  id: number;
  targetId: number;
  status: string;
  total: number;
  created: number;
  updated: number;
  noops: number;
  skipped: number;
  failed: number;
  deleteCandidates: number;
  startedAt: Date;
  finishedAt: Date | null;
  error: string | null;
  cancelRequested: boolean;
  requestedByEmail: string | null;
}): NetBoxSyncRunDto {
  return { ...r, startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null };
}

function toItemDto(i: {
  id: number;
  objectType: string;
  localKey: string;
  localLabel: string;
  planned: string;
  status: string;
  remoteId: number | null;
  reason: string | null;
}): NetBoxSyncItemDto {
  return {
    id: i.id,
    objectType: i.objectType as NetBoxSyncItemDto["objectType"],
    localKey: i.localKey,
    localLabel: i.localLabel,
    planned: i.planned as NetBoxSyncItemDto["planned"],
    status: i.status as NetBoxSyncItemDto["status"],
    remoteId: i.remoteId,
    reason: i.reason,
  };
}

export const netboxRoutes = new Hono()
  .use(requireSession)

  // ── Targets ────────────────────────────────────────────────────────────────

  // GET /netbox — masked target list (hasToken, never the token).
  .get("/", requirePermission({ netbox: ["read"] }), async (c) => {
    return c.json({ items: await listTargets() });
  })

  // POST /netbox — create a target. Audited (netbox.target_create) inside the
  // service with token-free before/after.
  .post("/", requirePermission({ netbox: ["manage"] }), zValidator("json", NetBoxTargetCreateInput), async (c) => {
    const dto = await createTarget(c.req.valid("json"), getAuditCtx(c));
    return c.json(dto, 201);
  })

  .get("/:id", requirePermission({ netbox: ["read"] }), zValidator("param", idParam), async (c) => {
    const row = await requireTarget(c.req.valid("param").id);
    return c.json(toTargetDto(row));
  })

  .patch(
    "/:id",
    requirePermission({ netbox: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", NetBoxTargetUpdateInput),
    async (c) => {
      const dto = await updateTarget(c.req.valid("param").id, c.req.valid("json"), getAuditCtx(c));
      return c.json(dto);
    },
  )

  .delete("/:id", requirePermission({ netbox: ["manage"] }), zValidator("param", idParam), async (c) => {
    await deleteTarget(c.req.valid("param").id, getAuditCtx(c));
    return c.json({ ok: true });
  })

  /**
   * POST /netbox/:id/test — one guarded GET /api/status/. Both outcomes audit
   * (netbox.target_test / netbox.target_blocked) and land on the target row,
   * because "the CMDB became unreachable" is an ops-relevant fact.
   */
  .post("/:id/test", requirePermission({ netbox: ["read"] }), outboundRateLimit, zValidator("param", idParam), async (c) => {
    const target = await requireTarget(c.req.valid("param").id);
    const result = await testTarget(target.id, getAuditCtx(c));
    return c.json(result);
  })

  // ── Preview (dry-run; the diff is never applied) ───────────────────────────

  /**
   * POST /netbox/:id/preview — compute the diff NOW. Nothing is written, in
   * RackMap or in NetBox, except one audit row and the target's lastCheck
   * fields. A degraded plan (unreachable/unknown remote truth) is REPORTED with
   * degraded:true — a sync started from it will refuse to run.
   */
  .post("/:id/preview", requirePermission({ netbox: ["read"] }), outboundRateLimit, zValidator("param", idParam), async (c) => {
    const target = await requireTarget(c.req.valid("param").id);
    const preview = await runPreview(target, getAuditCtx(c));
    return c.json(preview);
  })

  // ── Sync runs ──────────────────────────────────────────────────────────────

  /**
   * POST /netbox/:id/sync — start an applied run in the background. The route
   * answers with the run id immediately; progress is polled from the run row.
   * A disabled target is refused here (400) so a typo cannot fire a no-op run.
   */
  .post("/:id/sync", requirePermission({ netbox: ["sync"] }), syncRateLimit, zValidator("param", idParam), async (c) => {
    const target = await requireTarget(c.req.valid("param").id);
    if (!target.enabled) throw conflict("This target is disabled or has no API token. Enable it (netbox.manage) and set a token before syncing.");
    const run = await startSync(target, c.get("user")?.email ?? null, getAuditCtx(c));
    void pruneRunHistory(target.id).catch(() => undefined);
    return c.json(run, 202);
  })

  // GET /netbox/:id/syncs — run history (newest first).
  .get("/:id/syncs", requirePermission({ netbox: ["read"] }), zValidator("param", idParam), zValidator("query", NetBoxSyncListQuery), async (c) => {
    const { id } = c.req.valid("param");
    await requireTarget(id);
    const rows = await prisma.netBoxSyncRun.findMany({
      where: { targetId: id },
      orderBy: { startedAt: "desc" },
      take: c.req.valid("query").limit,
    });
    return c.json({ items: rows.map(toRunDto) });
  })

  .get("/syncs/:runId", requirePermission({ netbox: ["read"] }), zValidator("param", runIdParam), async (c) => {
    const run = await prisma.netBoxSyncRun.findUnique({ where: { id: c.req.valid("param").runId } });
    if (!run) throw notFound("Sync run");
    return c.json(toRunDto(run));
  })

  /**
   * GET /netbox/syncs/:runId/items — per-object results, in apply order. This
   * is the audit trail of exactly what was sent (payload column included for
   * create/update; NetBox tokens are never in a payload).
   */
  .get("/syncs/:runId/items", requirePermission({ netbox: ["read"] }), zValidator("param", runIdParam), zValidator("query", NetBoxItemsQuery), async (c) => {
    const { runId } = c.req.valid("param");
    const run = await prisma.netBoxSyncRun.findUnique({ where: { id: runId }, select: { id: true } });
    if (!run) throw notFound("Sync run");
    const rows = await prisma.netBoxSyncItem.findMany({
      where: { runId },
      orderBy: [{ order: "asc" }, { id: "asc" }],
      take: c.req.valid("query").limit,
    });
    return c.json({ items: rows.map(toItemDto) });
  })

  /**
   * POST /netbox/syncs/:runId/cancel — cooperative cancel: the flag is honoured
   * at the next object boundary. Anything already written to NetBox stays
   * (RackMap does not roll back remote writes — there is no undo in a CMDB).
   */
  .post("/syncs/:runId/cancel", requirePermission({ netbox: ["sync"] }), zValidator("param", runIdParam), async (c) => {
    const { runId } = c.req.valid("param");
    const run = await prisma.netBoxSyncRun.findUnique({ where: { id: runId }, select: { id: true } });
    if (!run) throw notFound("Sync run");
    const res = await cancelSync(runId, getAuditCtx(c));
    return c.json(res);
  });
