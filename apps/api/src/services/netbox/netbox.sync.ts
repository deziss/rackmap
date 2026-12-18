import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import type { NetBoxTarget, Prisma } from "@prisma/client";
import type { NetBoxPreviewResponse, NetBoxSyncStartDto } from "@inv/shared";
import type { NetBoxClientConfig } from "./netbox.client.js";
import { clientForTarget } from "./netbox.targets.js";
import { ENDPOINT, plan, type PlanResult } from "./netbox.source.js";
import { isNewRef, type PlannedOp } from "./netbox.map.js";

/**
 * The sync engine (T3-A): plan (netbox.source/netbox.map), then apply the plan
 * to NetBox — one object at a time, parents first, failures recorded and
 * carried past.
 *
 * Guards that matter to a reviewer:
 *  - A plan with degraded truth can never be applied (the route refuses it and
 *    a run started elsewhere marks itself failed). No sync writes from a guess.
 *  - Writes happen in plan order (tag → site → rack → ip → device → service),
 *    sequentially: parents-then-children is the one invariant foreign keys need.
 *  - Same-run create markers ({"$rackmap_new": key}) are resolved from what
 *    THIS run actually created. If a parent failed, its children fail with a
 *    stated reason instead of pointing at a wrong id.
 *  - The plan is RECOMPUTED at apply time (the preview an operator saw is not
 *    stale truth); item rows record exactly what was sent.
 *  - delete-candidate ops are recorded as `proposed` and never executed.
 *    RackMap does not delete in NetBox. Ever.
 *  - Cancellation is cooperative: the DB flag is honoured at object boundaries.
 */

const REASON_MAX = 500;
const PREVIEW_ITEM_CAP = 500;

/** Preview only: the response shows at most this many items; counts stay true. */
export async function runPreview(target: NetBoxTarget, ctx: AuditCtx, policy?: NetBoxClientConfig["policy"]): Promise<NetBoxPreviewResponse> {
  const client = await clientForTarget(target, policy);
  const p = await plan(target, client);
  const items = p.ops.slice(0, PREVIEW_ITEM_CAP).map((op) => ({
    objectType: op.objectType,
    localKey: op.localKey,
    localLabel: op.localLabel,
    planned: op.planned,
    reason: op.reason,
    payload: op.payload,
    remoteId: op.remoteId,
  }));
  const warnings = [...p.warnings];
  if (p.ops.length > PREVIEW_ITEM_CAP) warnings.push(`Preview shows the first ${PREVIEW_ITEM_CAP} of ${p.ops.length} items; the counts cover all of them.`);
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "netbox.preview",
    entity: "netbox_target",
    entityId: String(target.id),
    before: null,
    after: { degraded: p.degraded, counts: p.counts },
  });
  return {
    targetId: target.id,
    degraded: p.degraded,
    reason: p.reason,
    version: p.version,
    warnings,
    counts: { create: p.counts.create, update: p.counts.update, noop: p.counts.noop, skip: p.counts.skip, deleteCandidate: p.counts.deleteCandidates, total: p.counts.total },
    items,
  };
}

/**
 * Start a run: the row is created synchronously (the route returns its id),
 * every remote interaction happens in the returned background promise.
 */
export async function startSync(target: NetBoxTarget, requestedByEmail: string | null, ctx: AuditCtx): Promise<NetBoxSyncStartDto> {
  const run = await prisma.netBoxSyncRun.create({
    data: { targetId: target.id, status: "running", requestedByEmail },
  });
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "netbox.sync_start",
    entity: "netbox_sync_run",
    entityId: String(run.id),
    before: null,
    after: { targetId: target.id, requestedByEmail },
  });
  // Fire and forget: applyRun never rejects (it records its own failure), and
  // the API request must not hold the token or the socket open for a 5000-object sync.
  void applyRun(run.id, target.id).catch(async (err: unknown) => {
    // Last-resort net: a crashed run must not stay "running" forever.
    const msg = err instanceof Error ? err.message : "Sync crashed.";
    await prisma.netBoxSyncRun
      .update({ where: { id: run.id }, data: { status: "failed", finishedAt: new Date(), error: msg.slice(0, REASON_MAX) } })
      .catch(() => undefined);
  });
  return { runId: run.id, status: "running", total: 0 };
}

/** Replace every {"$rackmap_new": key} marker in a payload with the real id. */
function resolveMarkers(value: unknown, created: Map<string, number>): { value: unknown; unresolved: string[] } {
  const unresolved: string[] = [];
  const walk = (v: unknown): unknown => {
    if (isNewRef(v)) {
      const id = created.get(v.$rackmap_new);
      if (id === undefined) {
        unresolved.push(v.$rackmap_new);
        return v;
      }
      return { id };
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return { value: walk(value), unresolved };
}

async function upsertMap(targetId: number, op: PlannedOp, remoteId: number, remoteUrl: string | null, remoteLabel: string | null) {
  await prisma.netBoxObjectMap.upsert({
    where: { targetId_objectType_localKey: { targetId, objectType: op.objectType, localKey: op.localKey } },
    create: { targetId, objectType: op.objectType, localKey: op.localKey, remoteId, remoteUrl, remoteLabel },
    update: { remoteId, remoteUrl, remoteLabel: remoteLabel ?? undefined, lastSyncedAt: new Date() },
  });
}

/** Applies one run start to finish. Never throws: every failure is a run/item row. */
export async function applyRun(runId: number, targetId: number, policy?: NetBoxClientConfig["policy"]): Promise<void> {
  const target = await prisma.netBoxTarget.findUnique({ where: { id: targetId } });
  const run = await prisma.netBoxSyncRun.findUnique({ where: { id: runId } });
  if (!target || !run) return;
  if (!target.enabled) {
    await finish(runId, targetId, "failed", null, "Target is disabled. Enable it before syncing.");
    return;
  }

  let client: Awaited<ReturnType<typeof clientForTarget>>;
  try {
    client = await clientForTarget(target, policy);
  } catch (err) {
    await finish(runId, targetId, "failed", null, err instanceof Error ? err.message : "Could not build a client for this target.");
    return;
  }

  let p: PlanResult;
  try {
    p = await plan(target, client);
  } catch (err) {
    await finish(runId, targetId, "failed", null, err instanceof Error ? `Planning failed: ${err.message}` : "Planning failed.");
    return;
  }
  if (p.degraded) {
    await finish(runId, targetId, "failed", null, `Refused to sync from an unreliable plan: ${p.reason ?? "remote state unknown"}`.slice(0, REASON_MAX));
    return;
  }

  await prisma.netBoxSyncRun.update({ where: { id: runId }, data: { total: p.ops.length } });

  const counters = { created: 0, updated: 0, noops: 0, skipped: 0, failed: 0, deleteCandidates: 0 };
  const created = new Map<string, number>(); // localKey → remote id, this run only
  let cancelled = false;

  for (const op of p.ops) {
    // Cooperative cancel: re-read the flag at every object boundary.
    if ((await prisma.netBoxSyncRun.findUnique({ where: { id: runId }, select: { cancelRequested: true } }))?.cancelRequested) {
      cancelled = true;
      await recordItem(runId, op, "cancelled", null, "Cancelled by operator before this object.", null);
      continue;
    }

    // No remote call for these.
    if (op.planned === "no-op") {
      // Adoption: a tag (or anything) adopted-by-name has no map row yet.
      if (op.remoteId !== null) {
        const existing = await prisma.netBoxObjectMap.findUnique({
          where: { targetId_objectType_localKey: { targetId, objectType: op.objectType, localKey: op.localKey } },
        });
        if (!existing || existing.remoteId !== op.remoteId) await upsertMap(targetId, op, op.remoteId, null, existing?.remoteLabel ?? null);
      }
      counters.noops += 1;
      await recordItem(runId, op, "noop", op.remoteId, null, null);
      continue;
    }
    if (op.planned === "skip") {
      counters.skipped += 1;
      await recordItem(runId, op, "skipped", op.remoteId, op.reason, null);
      continue;
    }
    if (op.planned === "delete-candidate") {
      counters.deleteCandidates += 1;
      await recordItem(runId, op, "proposed", op.remoteId, op.reason, null);
      continue;
    }

    const endpoint = ENDPOINT[op.objectType];
    if (!endpoint) {
      counters.failed += 1;
      await recordItem(runId, op, "failed", op.remoteId, "No NetBox endpoint is defined for this object type.", null);
      continue;
    }

    const resolved = op.payload ? resolveMarkers(op.payload, created) : { value: null, unresolved: [] };
    if (resolved.unresolved.length > 0) {
      const why = `Skipped: its NetBox parent (${resolved.unresolved.join(", ")}) was not created in this run, and RackMap will not point at a guessed id.`;
      counters.failed += 1;
      await recordItem(runId, op, "failed", op.remoteId, why.slice(0, REASON_MAX), null);
      continue;
    }

    const res =
      op.planned === "create"
        ? await client.create(endpoint, resolved.value as Record<string, unknown>)
        : await client.update(endpoint, op.remoteId!, resolved.value as Record<string, unknown>);

    if (!res.ok) {
      counters.failed += 1;
      await recordItem(runId, op, "failed", op.remoteId, `NetBox: ${(res.reason ?? "request failed").slice(0, REASON_MAX - 8)}`, op.payload as Prisma.InputJsonValue ?? undefined);
      continue;
    }

    const body = (res.json ?? {}) as { id?: unknown; url?: unknown; display?: unknown };
    const remoteId = typeof body.id === "number" ? body.id : op.remoteId ?? null;
    if (remoteId === null) {
      counters.failed += 1;
      await recordItem(runId, op, "failed", null, "NetBox accepted the write but returned no id; RackMap refused to map the object without one.", op.payload as Prisma.InputJsonValue);
      continue;
    }
    created.set(op.localKey, remoteId);
    const remoteLabel = op.objectType === "ip_address" ? String((op.payload as { address?: string } | null)?.address ?? "") : null;
    await upsertMap(targetId, op, remoteId, typeof body.url === "string" ? body.url : null, remoteLabel);
    if (op.planned === "create") counters.created += 1;
    else counters.updated += 1;
    await recordItem(runId, op, op.planned === "create" ? "created" : "updated", remoteId, null, op.payload as Prisma.InputJsonValue);
  }

  const status = cancelled ? "cancelled" : counters.failed > 0 ? "completed_with_errors" : "completed";
  await prisma.netBoxSyncRun.update({
    where: { id: runId },
    data: {
      status,
      finishedAt: new Date(),
      total: p.ops.length,
      created: counters.created,
      updated: counters.updated,
      noops: counters.noops,
      skipped: counters.skipped,
      failed: counters.failed,
      deleteCandidates: counters.deleteCandidates,
      error: null,
    },
  });
  await prisma.netBoxTarget.update({ where: { id: targetId }, data: { lastSyncRunId: runId, lastCheckAt: new Date(), lastCheckOk: true, lastCheckNote: `Sync ${status}: ${counters.created}c/${counters.updated}u/${counters.noops}n/${counters.skipped}s/${counters.failed}f`, netboxVersion: p.version ?? undefined } });
  if (cancelled) {
    await prisma.netBoxSyncRun.update({ where: { id: runId }, data: { error: "Cancelled by operator; remaining objects were not written." } });
  }
  await writeAuditDirect({
    ctx: { actorId: null, actorEmail: run.requestedByEmail, ip: null },
    category: "data",
    action: "netbox.sync_finish",
    entity: "netbox_sync_run",
    entityId: String(runId),
    before: null,
    after: { targetId, status, ...counters },
  });

  async function finish(id: number, tId: number, st: string, counters: { created: number; updated: number; noops: number; skipped: number; failed: number; deleteCandidates: number } | null, error: string) {
    await prisma.netBoxSyncRun.update({
      where: { id },
      data: { status: st, finishedAt: new Date(), error: error.slice(0, REASON_MAX), ...(counters ?? {}) },
    });
    await writeAuditDirect({
      ctx: { actorId: null, actorEmail: run?.requestedByEmail ?? null, ip: null },
      category: "data",
      action: "netbox.sync_finish",
      entity: "netbox_sync_run",
      entityId: String(id),
      before: null,
      after: { targetId: tId, status: st, error: error.slice(0, 200) },
    });
  }

  async function recordItem(id: number, op: PlannedOp, status: string, remoteId: number | null, reason: string | null, payload: Prisma.InputJsonValue | null | undefined) {
    await prisma.netBoxSyncItem.create({
      data: {
        runId: id,
        objectType: op.objectType,
        localKey: op.localKey,
        localLabel: op.localLabel.slice(0, 200),
        planned: op.planned,
        status,
        remoteId,
        reason,
        payload: payload ?? undefined,
        order: op.order,
      },
    });
  }
}

/** Requests cancellation; honoured at the next object boundary. */
export async function cancelSync(runId: number, ctx: AuditCtx): Promise<{ runId: number; status: string }> {
  const run = await prisma.netBoxSyncRun.findUnique({ where: { id: runId } });
  if (!run) throw Object.assign(new Error("Sync run not found"), { code: "NOT_FOUND", status: 404 });
  if (run.status !== "running") return { runId, status: run.status };
  await prisma.netBoxSyncRun.update({ where: { id: runId }, data: { cancelRequested: true } });
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "netbox.sync_cancel",
    entity: "netbox_sync_run",
    entityId: String(runId),
    before: null,
    after: { targetId: run.targetId, cancelRequested: true },
  });
  return { runId, status: "running" };
}

/** Retention: keep only the newest NETBOX_RUN_HISTORY runs per target. */
export async function pruneRunHistory(targetId: number): Promise<number> {
  const old = await prisma.netBoxSyncRun.findMany({
    where: { targetId },
    orderBy: { startedAt: "desc" },
    skip: env.NETBOX_RUN_HISTORY,
    select: { id: true },
  });
  if (!old.length) return 0;
  await prisma.netBoxSyncItem.deleteMany({ where: { runId: { in: old.map((r) => r.id) } } });
  const del = await prisma.netBoxSyncRun.deleteMany({ where: { id: { in: old.map((r) => r.id) } } });
  return del.count;
}
