import pLimit from "p-limit";
import type {
  BulkExecuteInput,
  BulkExecuteResponse,
  BulkHostResult,
  BulkOperation,
  BulkPreviewResponse,
  BulkSelection,
  BulkSelectionEcho,
  BulkWindowEcho,
  LicenseFeature,
} from "@inv/shared";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { writeAuditDirect, type AuditCtx } from "../lib/audit.js";
import { AppError, validationError } from "../lib/errors.js";
import { updateServer } from "../modules/servers/server.service.js";
import { patchErrorToHttp, scanServerPatches } from "./patch.service.js";
import { pauseHeartbeat, resumeHeartbeat } from "./heartbeat.service.js";
import { assertFeatureEnabled, getLicenseStatus } from "./license.service.js";
import { createMaintenanceWindow, type WindowWriteInput } from "./maintenance/windows.service.js";
import { runCheck } from "./status.service.js";

/**
 * T2-3 Bulk / fleet actions: run one existing single-host operation over a whole
 * selection of servers.
 *
 * The feature is deliberately a *fan-out*, not an engine. Every operation calls
 * the same function the single-server route calls, so a bulk action cannot
 * develop behaviour its single-server equivalent does not have — there is no
 * second implementation of tag replacement, heartbeat deadline arithmetic,
 * window booking or patch scanning free to drift out of date.
 *
 * Three rules hold for every operation:
 *
 * 1. **A host failing never stops the batch.** Each host runs in its own settled
 *    promise, so one unreachable host is one `failed` row and the other 199
 *    hosts still get their work done.
 * 2. **The response says exactly what happened per host.** `succeeded`, `failed`
 *    (with the error the single-host route would have returned) or `skipped`
 *    (with a machine-readable reason: "already_muted", "no_heartbeats").
 *    "Ran over 200 servers, some worked" is not an answer an operator can act
 *    on.
 * 3. **Nothing is silently truncated.** A selection larger than
 *    `BULK_MAX_TARGETS` is a 400 that names the count. Quietly skipping the tail
 *    of a fleet action would leave an operator believing hosts were tagged,
 *    muted or scanned when they never were.
 *
 * `maintenance_window` is the one operation that is a *single* mutation spread
 * over the selection rather than N mutations: one window row covering N hosts,
 * one audit row, and the per-host results all point at that window. One window
 * per host would make the schedule unreadable and cancelling it a 200-click job.
 */

export interface ResolvedBulkTargets {
  servers: { id: number; hostname: string }[];
  echo: BulkSelectionEcho;
  /** The selection matched more servers than the cap; `servers` holds the first `maxTargets`. */
  exceeded: boolean;
  maxTargets: number;
}

/** The one where-clause both the executing path and the preview path need. */
function selectionWhere(selection: BulkSelection, tenantId: number | null = null): Record<string, unknown> {
  const dims: Record<string, unknown>[] = [];
  if (selection.tagIds.length) dims.push({ tags: { some: { tagId: { in: selection.tagIds } } } });
  if (selection.environments.length) dims.push({ environment: { in: selection.environments } });
  if (selection.locationIds.length) dims.push({ locationId: { in: selection.locationIds } });
  if (selection.rackIds.length) dims.push({ rackId: { in: selection.rackIds } });

  const anyOf: Record<string, unknown>[] = [];
  if (selection.serverIds.length) anyOf.push({ id: { in: selection.serverIds } });
  if (dims.length) anyOf.push({ AND: dims });
  // BulkSelection's schema rejects an empty selection; this is the belt to that
  // brace, because an empty OR would match EVERY server.
  if (anyOf.length === 0) throw validationError("Select at least one server, tag, environment, location or rack.");

  return {
    // T4-MSP: a fleet action never reaches into another client's fleet.
    ...(tenantId !== null ? { tenantId } : {}),
    deletedAt: null,
    OR: anyOf,
    ...(selection.excludeServerIds.length ? { id: { notIn: selection.excludeServerIds } } : {}),
  };
}

/**
 * Selection → concrete servers. The semantics are runbook targets'
 * (runbook-targets.ts) because operators already know them: the non-empty filter
 * dimensions (tags, environments, locations, racks) are ANDed, the values inside
 * one dimension are ORed, explicit `serverIds` are unioned on top, and
 * `excludeServerIds` is subtracted from the result. Deleted servers are never
 * included, and a host excluded is excluded even if a filter matches it.
 */
async function resolve(selection: BulkSelection, maxTargets: number, onExceeded: "error" | "truncate", tenantId: number | null = null): Promise<ResolvedBulkTargets> {
  const rows = await prisma.server.findMany({
    where: selectionWhere(selection, tenantId),
    select: { id: true, hostname: true },
    orderBy: { id: "asc" },
    // One more than the cap is enough to know it was exceeded.
    take: maxTargets + 1,
  });
  if (rows.length > maxTargets && onExceeded === "error") {
    throw new AppError(
      "VALIDATION_ERROR",
      `This selection matches ${rows.length} servers, more than the ${maxTargets} a bulk action will touch (BULK_MAX_TARGETS). Narrow the selection, or run it in parts.`,
      400,
    );
  }
  const servers = rows.slice(0, maxTargets).map((r) => ({ id: r.id, hostname: r.hostname }));
  return {
    servers,
    echo: { serverIds: servers.map((s) => s.id), hostnames: servers.map((s) => s.hostname), count: servers.length },
    exceeded: rows.length > maxTargets,
    maxTargets,
  };
}

/** Executing path: over the cap is an error, never a truncation. */
export function resolveBulkTargets(selection: BulkSelection, maxTargets: number = env.BULK_MAX_TARGETS, tenantId: number | null = null): Promise<ResolvedBulkTargets> {
  return resolve(selection, maxTargets, "error", tenantId);
}

/** Preview path: over the cap is reported in the body so the UI can warn first. */
export function previewBulkTargets(selection: BulkSelection, maxTargets: number = env.BULK_MAX_TARGETS, tenantId: number | null = null): Promise<BulkPreviewResponse> {
  return resolve(selection, maxTargets, "truncate", tenantId).then((r) => ({
    selection: r.echo,
    overCap: r.exceeded,
    maxTargets: r.maxTargets,
  }));
}

// ─── Result helpers ──────────────────────────────────────────────────────────

/**
 * What the single-host route would have answered, flattened into a result row.
 * `patchErrorToHttp` produces client-safe, whitelisted messages for SSH and
 * patch failures; anything unrecognised keeps only its `message` string.
 */
function hostFailure(err: unknown): { errorCode: string; message: string } {
  if (err instanceof AppError) return { errorCode: err.code, message: err.message };
  const mapped = patchErrorToHttp(err);
  return { errorCode: mapped.code, message: mapped.message };
}

function ok(server: Host, detail: string | null = null): BulkHostResult {
  return { serverId: server.id, hostname: server.hostname, status: "succeeded", errorCode: null, message: null, skippedReason: null, detail };
}
function skipped(server: Host, reason: NonNullable<BulkHostResult["skippedReason"]>, detail: string | null = null): BulkHostResult {
  return { serverId: server.id, hostname: server.hostname, status: "skipped", errorCode: null, message: null, skippedReason: reason, detail };
}
function failed(server: Host, err: unknown): BulkHostResult {
  const { errorCode, message } = hostFailure(err);
  return { serverId: server.id, hostname: server.hostname, status: "failed", errorCode, message, skippedReason: null, detail: null };
}

type Host = { id: number; hostname: string };

// ─── Fan-out ─────────────────────────────────────────────────────────────────

/**
 * Runs `run` per host with the shared concurrency limiter. Both the per-host
 * try/catch and allSettled are load-bearing: an SSH failure that rejects (the
 * common case) AND a programming error that escapes `run` must both cost one
 * `failed` row rather than the batch.
 */
async function fanOut(servers: Host[], run: (server: Host) => BulkHostResult | Promise<BulkHostResult>): Promise<BulkHostResult[]> {
  const limit = pLimit(env.BULK_CONCURRENCY);
  const settled = await Promise.allSettled(servers.map((s) => limit(() => run(s))));
  return settled.map((r, i) =>
    r.status === "fulfilled" ? r.value : failed(servers[i]!, r.reason instanceof Error ? r.reason : new Error("Bulk action failed")),
  );
}

// ─── Operations ──────────────────────────────────────────────────────────────

/**
 * Replaces one host's tag set through the single-host service, so the write and
 * its `server.update` audit row are exactly what `PATCH /servers/:id {tagIds}`
 * produces (`updateServer` replaces `ServerTag` rows wholesale).
 */
async function setTags(server: Host, tagIds: number[], ctx: AuditCtx): Promise<BulkHostResult> {
  await updateServer(server.id, { tagIds }, ctx);
  return ok(server, `${tagIds.length} tag${tagIds.length === 1 ? "" : "s"}`);
}

async function tagResults(servers: Host[], tagIds: number[], mode: "add" | "remove", ctx: AuditCtx): Promise<BulkHostResult[]> {
  const tags = await prisma.tag.findMany({ where: { id: { in: tagIds } }, select: { id: true } });
  if (tags.length !== tagIds.length) throw validationError("One or more of the selected tags no longer exist");

  const currentRows = await prisma.serverTag.findMany({
    where: { serverId: { in: servers.map((s) => s.id) } },
    select: { serverId: true, tagId: true },
  });
  const byServer = new Map<number, Set<number>>();
  for (const r of currentRows) {
    const set = byServer.get(r.serverId) ?? new Set<number>();
    set.add(r.tagId);
    byServer.set(r.serverId, set);
  }

  const wanted = new Set(tagIds);
  const plans = servers.map((server) => {
    const current = byServer.get(server.id) ?? new Set<number>();
    const next = mode === "add" ? [...new Set([...current, ...wanted])] : [...current].filter((t) => !wanted.has(t));
    // A host that already has exactly the requested tag state is `skipped`, not
    // `succeeded`: writing it would add a `server.update` audit row claiming an
    // edit that changed nothing, and a "succeeded" the operator cannot trust.
    return { server, changed: next.length !== current.size, next };
  });

  const planById = new Map(plans.map((p) => [p.server.id, p]));
  return fanOut(servers, (server) => {
    const p = planById.get(server.id)!;
    return p.changed
      ? setTags(server, p.next, ctx)
      : skipped(server, "no_change", mode === "add" ? "already tagged" : "tag not present");
  });
}

async function muteResults(servers: Host[], mode: "mute" | "unmute", ctx: AuditCtx): Promise<BulkHostResult[]> {
  // One query for the whole fleet: per-host work needs each host's heartbeat ids
  // and which are already in the requested state.
  const rows = await prisma.heartbeat.findMany({
    where: { serverId: { in: servers.map((s) => s.id) } },
    select: { id: true, serverId: true, status: true },
    orderBy: { id: "asc" },
  });
  const byServer = new Map<number, { id: number; status: string }[]>();
  for (const r of rows) {
    if (r.serverId === null) continue;
    const list = byServer.get(r.serverId) ?? [];
    list.push({ id: r.id, status: r.status });
    byServer.set(r.serverId, list);
  }

  return fanOut(servers, async (server) => {
    const list = byServer.get(server.id) ?? [];
    if (list.length === 0) return skipped(server, "no_heartbeats");
    const targets = list.filter((h) => (mode === "mute" ? h.status !== "paused" : h.status === "paused"));
    if (targets.length === 0) {
      return skipped(server, mode === "mute" ? "already_muted" : "already_monitoring", `${list.length} heartbeat${list.length === 1 ? "" : "s"}`);
    }
    // A host whose SECOND heartbeat fails is reported `failed` overall: saying
    // "succeeded" would hide a monitor still firing during the outage you are
    // planning, which is the one thing muting exists to prevent.
    for (const h of targets) {
      if (mode === "mute") await pauseHeartbeat(h.id, ctx);
      else await resumeHeartbeat(h.id, ctx);
    }
    return ok(server, `${targets.length}/${list.length} heartbeat${list.length === 1 ? "" : "s"} ${mode === "mute" ? "muted" : "resumed"}`);
  });
}

async function checkResults(servers: Host[]): Promise<BulkHostResult[]> {
  return fanOut(servers, async (server) => {
    // runCheck() returns null when the row is gone (deleted between the
    // selection and now) instead of throwing — that is a failure to report, not
    // a silent hole in the results.
    const r = await runCheck(server.id);
    if (!r) return failed(server, new AppError("NOT_FOUND", "Server not found", 404));
    return ok(server, r.status);
  });
}

async function patchScanResults(servers: Host[], refresh: boolean, ctx: AuditCtx): Promise<BulkHostResult[]> {
  return fanOut(servers, async (server) => {
    // scanServerPatches records the scan on the host's row; the audit row is the
    // single-host route's job, so the bulk path writes its own equivalent.
    const status = await scanServerPatches(server.id, { refresh });
    await writeAuditDirect({
      ctx,
      category: "data",
      action: "server.patch_scan",
      entity: "server",
      entityId: String(server.id),
      after: {
        refresh,
        bulk: true,
        status: status.status,
        upgradableCount: status.upgradableCount,
        securityCount: status.securityCount,
        rebootRequired: status.rebootRequired,
      },
    });
    return ok(server, `${status.upgradableCount} upgradable, ${status.securityCount} security`);
  });
}

/** One window over the whole selection — a single mutation, see the module note. */
async function windowResults(
  servers: Host[],
  body: Extract<BulkExecuteInput, { operation: "maintenance_window" }>,
  ctx: AuditCtx,
  force: boolean,
  tenantId: number | null = null,
): Promise<{ results: BulkHostResult[]; window: BulkWindowEcho }> {
  const targets: WindowWriteInput["targets"] = servers.map((s) => ({ kind: "server", targetId: s.id }));
  const window = await createMaintenanceWindow(
    {
      name: body.name,
      description: null,
      kind: "one_off",
      recurrence: null,
      timezone: body.timezone,
      // The engine takes either endsAt or durationMinutes; a one-off occurrence
      // is built from endsAt, so durationMinutes only has to be a value the
      // single-window API would also accept for this row — it caps the field
      // at 7 days, and the span itself is what gets checked and enforced
      // (assertSpanAllowed). Deriving a larger number here, because this
      // particular span is longer, would store a row PATCH /maintenance-windows
      // then rejects as invalid.
      durationMinutes: Math.min(
        7 * 24 * 60,
        Math.max(1, Math.round((new Date(body.endsAt).getTime() - new Date(body.startsAt).getTime()) / 60_000)),
      ),
      startsAt: new Date(body.startsAt),
      endsAt: new Date(body.endsAt),
      scope: "server",
      targets,
      suppressAlerts: body.suppressAlerts,
      suppressDependents: false,
      showOnStatusPages: body.showOnStatusPages,
      enabled: true,
    },
    ctx,
    { force, tenantId: tenantId ?? null },
  );
  return {
    results: servers.map((s) => ok(s, `window #${window.id}`)),
    window: {
      id: window.id,
      name: window.name,
      startsAt: window.startsAt.toISOString(),
      endsAt: window.endsAt?.toISOString() ?? null,
      suppressAlerts: window.suppressAlerts,
    },
  };
}

// ─── Execution ───────────────────────────────────────────────────────────────

/**
 * Runs one operation over the selection and returns the per-host report.
 *
 * RBAC and the license gate run in the route BEFORE this is called and run once,
 * not per host: a role that cannot perform the single-host action must not see a
 * partially applied batch, and a licence gap is an installation-wide fact that
 * does not vary by host.
 */
export async function executeBulk(
  parsed: BulkExecuteInput,
  ctx: AuditCtx,
  opts: { force?: boolean; tenantId?: number | null } = {},
): Promise<BulkExecuteResponse> {
  const { servers, echo } = await resolveBulkTargets(parsed.selection, env.BULK_MAX_TARGETS, opts.tenantId ?? null);

  let results: BulkHostResult[];
  let window: BulkWindowEcho | null = null;

  switch (parsed.operation) {
    case "tag_add":
      results = await tagResults(servers, parsed.tagIds, "add", ctx);
      break;
    case "tag_remove":
      results = await tagResults(servers, parsed.tagIds, "remove", ctx);
      break;
    case "check":
      results = await checkResults(servers);
      break;
    case "monitoring_mute":
      results = await muteResults(servers, "mute", ctx);
      break;
    case "monitoring_unmute":
      results = await muteResults(servers, "unmute", ctx);
      break;
    case "patch_scan":
      results = await patchScanResults(servers, parsed.refresh, ctx);
      break;
    case "maintenance_window": {
      // A window with no targets is refused by assertTargetsResolve(); saying so
      // before creating anything beats a 400 from deep inside the window engine.
      if (servers.length === 0) throw validationError("This selection matches no servers.");
      const r = await windowResults(servers, parsed, ctx, opts.force === true, opts.tenantId ?? null);
      results = r.results;
      window = r.window;
      break;
    }
  }

  const summary = {
    total: results.length,
    succeeded: results.filter((r) => r.status === "succeeded").length,
    failed: results.filter((r) => r.status === "failed").length,
    skipped: results.filter((r) => r.status === "skipped").length,
  };

  // The fleet-level row. The underlying mutations still audit themselves
  // (`server.update`, `heartbeat.pause`, `server.patch_scan`,
  // `maintenance_window.create`); this is the anchor that says who ran what over
  // which hosts and how each host ended up.
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "bulk.execute",
    entity: "server",
    after: {
      operation: parsed.operation,
      selection: { ...parsed.selection, serverIds: parsed.selection.serverIds.slice(0, 50) },
      resolved: echo.count,
      ...summary,
      ...(window ? { windowId: window.id } : {}),
      hostResults: results.map((r) => ({
        serverId: r.serverId,
        status: r.status,
        ...(r.errorCode ? { errorCode: r.errorCode } : {}),
        ...(r.skippedReason ? { skippedReason: r.skippedReason } : {}),
      })),
    },
  });

  return { operation: parsed.operation, selection: echo, summary, results, window };
}

// ─── Gates ───────────────────────────────────────────────────────────────────

/** License feature an operation needs, when it needs one at all. */
export const BULK_LICENSE_FEATURE: Partial<Record<BulkOperation, LicenseFeature>> = {
  patch_scan: "patch_management",
};

/**
 * Batch-level license gate: a licence that does not cover the operation refuses
 * the whole request, rather than returning N hosts skipped for a reason that has
 * nothing to do with any host. The per-host operations need no extra check —
 * they are the same service functions the licensed single-host routes call.
 */
export async function assertBulkOperationLicensed(operation: BulkOperation): Promise<void> {
  const feature = BULK_LICENSE_FEATURE[operation];
  if (feature) await assertFeatureEnabled(feature);
}

/** Which gated operations this installation may run — for the UI's action menu. */
export async function bulkOperationAvailability(): Promise<Partial<Record<BulkOperation, boolean>>> {
  const status = await getLicenseStatus();
  const gated = Object.entries(BULK_LICENSE_FEATURE) as [BulkOperation, LicenseFeature][];
  return Object.fromEntries(gated.map(([operation, feature]) => [operation, status.features[feature] === true]));
}
