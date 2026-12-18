import pLimit, { type LimitFunction } from "p-limit";
import type { Prisma } from "@prisma/client";
import {
  CONTAINER_RUNTIMES,
  type ContainerChangeDto,
  type ContainerChangeListResponse,
  type ContainerFleetRow,
  type ContainerListQuery,
  type ContainerListResponse,
  type ContainerNoDataReason,
  type ContainerRecordDto,
  type ContainerRuntime,
  type ContainerSummary,
  type ServerContainerInventoryDto,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { notFound } from "../../lib/errors.js";
import { connectToServer, SshError, sshErrorToHttp } from "../ssh.service.js";
import {
  describeRemoteFailure,
  execPreferRoot,
  RemoteFailureError,
  remoteFailureToHttp,
  type RemoteScriptResult,
} from "../remote-exec.service.js";
import { buildContainerProbeScript, CONTAINER_MAX_OUTPUT_BYTES } from "./probe-script.js";
import { CONTAINER_MAX_STORED_ROWS, parseContainerScan, type ParsedContainerRow, type ParsedContainerScan } from "./parse.js";

/**
 * Container/workload collection (T2-13).
 *
 * One SSH run of the fixed probe per server; the result is stored as the
 * CURRENT STATE of that server (one status row + a replaced set of container
 * rows), the same shape ServerPatchStatus uses. This is deliberately NOT a
 * time series: the product's position is that GPU owns the only stored
 * series, so the sole history kept here is the bounded *change* log — a
 * container added, removed, or its restart counter moving between two scans —
 * pruned to CONTAINER_CHANGE_MAX_ROWS rows globally.
 *
 * Like every other agentless collector here, a failed probe never overwrites
 * the last good inventory with a plausible zero: rows from the last scan stay,
 * and the status row records the reason.
 *
 * LICENSE GATE: none of the 12 license flags covers container discovery
 * (`hardware_discovery` is the server auto-discovery command, not generic
 * probing), and adding a flag belongs to licensing work, not here. Tier-1
 * reasoning: gating exists for scale/governance leverage, not for feature
 * depth — the fleet cap and audit log already provide those for this
 * feature — so container inventory ships ungated (same lane as patch/drift/
 * cron discovery, which are also ungated; only the 12 flagged features use
 * assertFeatureEnabled).
 */

const SCAN_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_TEXT = 512;
const MAX_REASON_DETAIL = 1000;
/** Global cap on the change log (rows older than this are pruned away). */
export const CONTAINER_CHANGE_MAX_ROWS = 5000;

type Conn = Awaited<ReturnType<typeof connectToServer>>;
interface ServerRef {
  id: number;
  hostname: string;
}

export class ContainerHostError extends Error {}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function failureMessage(err: unknown): string {
  if (err instanceof SshError) return sshErrorToHttp(err).message;
  if (err instanceof RemoteFailureError || err instanceof ContainerHostError) return err.message;
  return (err as { message?: string } | null)?.message || "Container scan failed";
}

// ---------------------------------------------------------------------------
// Row ↔ DTO mapping
// ---------------------------------------------------------------------------

function jsonStrings(v: Prisma.JsonValue): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function jsonMounts(v: Prisma.JsonValue): { type: string; source: string; destination: string }[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((m): m is Prisma.JsonObject => typeof m === "object" && m !== null && !Array.isArray(m))
    .map((m) => ({
      type: typeof m.type === "string" ? m.type : "",
      source: typeof m.source === "string" ? m.source : "",
      destination: typeof m.destination === "string" ? m.destination : "",
    }));
}

function isRuntime(v: string): v is ContainerRuntime {
  return (CONTAINER_RUNTIMES as readonly string[]).includes(v);
}

type ContainerRecordRow = {
  id: number;
  serverId: number;
  runtime: string;
  containerId: string;
  name: string;
  image: string;
  imageBase: string | null;
  imageTag: string | null;
  state: string;
  statusLine: string | null;
  health: string | null;
  restarts: number | null;
  startedAt: Date | null;
  createdAt: Date | null;
  ports: Prisma.JsonValue;
  mounts: Prisma.JsonValue;
  composeProject: string | null;
  composeDir: string | null;
  scannedAt: Date;
};

function toRecordDto(row: ContainerRecordRow): ContainerRecordDto {
  return {
    id: row.id,
    serverId: row.serverId,
    runtime: isRuntime(row.runtime) ? row.runtime : "docker",
    containerId: row.containerId,
    name: row.name,
    image: row.image,
    imageBase: row.imageBase,
    imageTag: row.imageTag,
    state: row.state,
    status: row.statusLine,
    health: row.health,
    restarts: row.restarts,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    ports: jsonStrings(row.ports),
    mounts: jsonMounts(row.mounts),
    composeProject: row.composeProject,
    composeDir: row.composeDir,
    scannedAt: row.scannedAt.toISOString(),
  };
}

type StatusRow = {
  serverId: number;
  runtimes: Prisma.JsonValue;
  containerCount: number;
  runningCount: number;
  storedTruncated: boolean;
  outputTruncated: boolean;
  ranAsRoot: boolean;
  reason: string | null;
  reasonDetail: string | null;
  notes: Prisma.JsonValue;
  scannedAt: Date;
};

function isReason(v: string | null): ContainerNoDataReason | null {
  return v === "no_runtime_found" || v === "daemon_unreachable" || v === "permission_denied" || v === "output_truncated" || v === "probe_failed"
    ? v
    : null;
}

function toInventoryDto(row: StatusRow, containers: ContainerRecordRow[]): ServerContainerInventoryDto {
  return {
    serverId: row.serverId,
    runtimes: jsonStrings(row.runtimes).filter(isRuntime),
    containerCount: row.containerCount,
    runningCount: row.runningCount,
    storedTruncated: row.storedTruncated,
    outputTruncated: row.outputTruncated,
    ranAsRoot: row.ranAsRoot,
    reason: isReason(row.reason),
    reasonDetail: row.reasonDetail,
    notes: jsonStrings(row.notes),
    scannedAt: row.scannedAt.toISOString(),
    containers: containers.map(toRecordDto),
  };
}

// ---------------------------------------------------------------------------
// Scan orchestration
// ---------------------------------------------------------------------------

async function loadServer(serverId: number): Promise<ServerRef> {
  const server = await prisma.server.findFirst({ where: { id: serverId, deletedAt: null }, select: { id: true, hostname: true } });
  if (!server) throw notFound("Server");
  return server;
}

/** A probe run that failed around the script (transport, timeout) → thrown. */
function throwIfRemoteFailure(res: RemoteScriptResult, conn: Conn): void {
  const failure = remoteFailureToHttp(res, { passwordUnavailable: conn.passwordUnavailable });
  if (failure) throw new RemoteFailureError(failure, `Container scan failed: ${failure.message}`);
  if (res.errorCode) throw new ContainerHostError(`Container scan failed: ${describeRemoteFailure(res)}`);
}

/**
 * Diffs two scans into change events (added / removed / restarted). Restarts
 * count ONLY when both scans saw a real number — a null on either side means
 * "the runtime did not answer", which is not a restart of zero, and never a
 * re-created container (different id) counts as restarts.
 */
export function diffContainerScans(
  prev: { containerId: string; runtime: string; name: string; image: string; restarts: number | null }[],
  next: ParsedContainerRow[],
): { kind: "added" | "removed" | "restarted"; runtime: ContainerRuntime; name: string; image: string; containerId: string; restartDelta: number | null }[] {
  const events: { kind: "added" | "removed" | "restarted"; runtime: ContainerRuntime; name: string; image: string; containerId: string; restartDelta: number | null }[] = [];
  const prevByKey = new Map(prev.map((p) => [`${p.runtime}:${p.containerId}`, p]));
  const nextByKey = new Map(next.map((n) => [`${n.runtime}:${n.containerId}`, n]));
  for (const [key, n] of nextByKey) {
    const p = prevByKey.get(key);
    if (!p) {
      events.push({ kind: "added", runtime: n.runtime, name: n.name, image: n.image, containerId: n.containerId, restartDelta: null });
      continue;
    }
    if (p.restarts !== null && n.restarts !== null && n.restarts > p.restarts) {
      events.push({ kind: "restarted", runtime: n.runtime, name: n.name, image: n.image, containerId: n.containerId, restartDelta: n.restarts - p.restarts });
    }
  }
  for (const [key, p] of prevByKey) {
    if (!nextByKey.has(key)) {
      events.push({ kind: "removed", runtime: isRuntime(p.runtime) ? p.runtime : "docker", name: p.name, image: p.image, containerId: p.containerId, restartDelta: null });
    }
  }
  return events;
}

/** Stores one parsed scan: snapshot swap + change diff + status row, one tx. */
async function storeScan(server: ServerRef, parsed: ParsedContainerScan, ranAsRoot: boolean): Promise<ServerContainerInventoryDto> {
  const now = new Date();
  const answered = parsed.outcomes.filter((o) => o.answered).map((o) => o.runtime);
  const data = {
    runtimes: answered as unknown as Prisma.InputJsonValue,
    containerCount: parsed.rows.length,
    runningCount: parsed.rows.filter((r) => r.state === "running").length,
    storedTruncated: parsed.storedTruncated,
    outputTruncated: parsed.outputTruncated,
    ranAsRoot,
    reason: parsed.reason,
    reasonDetail: parsed.reasonDetail ? clip(parsed.reasonDetail, MAX_REASON_DETAIL) : null,
    notes: parsed.notes.slice(0, 20) as unknown as Prisma.InputJsonValue,
    scannedAt: now,
  };

  const hasGoodData = parsed.rows.length > 0 || (!parsed.reason && parsed.outcomes.some((o) => o.answered));
  const changed = await prisma.$transaction(async (tx) => {
    // A run that learned nothing (reason set, zero rows) must NOT erase the
    // previous inventory — same rule as "a failed scan keeps the counts of
    // the last good one" in patch.service.ts.
    if (!hasGoodData) {
      const status = await tx.serverContainerStatus.upsert({ where: { serverId: server.id }, create: { serverId: server.id, ...data }, update: data });
      void status;
      return [] as { kind: "added" | "removed" | "restarted"; runtime: ContainerRuntime; name: string; image: string; containerId: string; restartDelta: number | null }[];
    }
    const prev = await tx.containerRecord.findMany({
      where: { serverId: server.id },
      select: { containerId: true, runtime: true, name: true, image: true, restarts: true },
    });
    const events = prev.length > 0 ? diffContainerScans(prev, parsed.rows) : [];
    await tx.containerRecord.deleteMany({ where: { serverId: server.id } });
    if (parsed.rows.length > 0) {
      await tx.containerRecord.createMany({
        data: parsed.rows.map((r) => ({
          serverId: server.id,
          runtime: r.runtime,
          containerId: r.containerId,
          name: clip(r.name, MAX_TEXT),
          image: clip(r.image, MAX_TEXT),
          imageBase: r.imageBase ? clip(r.imageBase, MAX_TEXT) : null,
          imageTag: r.imageTag ? clip(r.imageTag, 255) : null,
          state: clip(r.state, 32),
          statusLine: r.statusLine ? clip(r.statusLine, MAX_TEXT) : null,
          health: r.health ? clip(r.health, 32) : null,
          restarts: r.restarts,
          startedAt: r.startedAt,
          createdAt: r.createdAt,
          ports: r.ports as unknown as Prisma.InputJsonValue,
          mounts: r.mounts as unknown as unknown as Prisma.InputJsonValue,
          composeProject: r.composeProject ? clip(r.composeProject, 255) : null,
          composeDir: r.composeDir ? clip(r.composeDir, 500) : null,
          scannedAt: now,
        })),
      });
    }
    if (events.length > 0) {
      await tx.containerChange.createMany({
        data: events.map((e) => ({
          serverId: server.id,
          kind: e.kind,
          runtime: e.runtime,
          name: clip(e.name, MAX_TEXT),
          image: clip(e.image, MAX_TEXT),
          containerId: e.containerId,
          restartDelta: e.restartDelta,
          detectedAt: now,
        })),
      });
    }
    await tx.serverContainerStatus.upsert({ where: { serverId: server.id }, create: { serverId: server.id, ...data }, update: data });
    return events;
  });

  // Change-log prune after the tx: keep the newest CONTAINER_CHANGE_MAX_ROWS.
  if (changed.length > 0) {
    try {
      const keep = await prisma.containerChange.findMany({ orderBy: { id: "desc" }, skip: CONTAINER_CHANGE_MAX_ROWS, take: 1, select: { id: true } });
      if (keep[0]) await prisma.containerChange.deleteMany({ where: { id: { lte: keep[0].id } } });
    } catch (err) {
      console.error("[containers] change-log prune failed:", (err as Error).message);
    }
  }

  const dto = await getServerContainerInventory(server.id);
  if (!dto) throw new ContainerHostError("Container inventory vanished from the database mid-scan");
  return dto;
}

/** Record a scan that never got an answer from the host (SSH down, vault locked…). */
async function recordFailure(server: ServerRef, err: unknown): Promise<void> {
  if (err instanceof SshError && err.kind === "not_found") return;
  const detail = clip(failureMessage(err), MAX_REASON_DETAIL);
  try {
    await prisma.serverContainerStatus.upsert({
      where: { serverId: server.id },
      create: { serverId: server.id, reason: "probe_failed", reasonDetail: detail, scannedAt: new Date() },
      // Count fields intentionally NOT touched: the last good inventory stays.
      update: { reason: "probe_failed", reasonDetail: detail, scannedAt: new Date() },
    });
  } catch (dbErr) {
    console.error(`[containers] could not record scan failure for server ${server.id}:`, (dbErr as Error).message);
  }
}

async function doScan(serverId: number, overridePassword?: string): Promise<ServerContainerInventoryDto> {
  const server = await loadServer(serverId);
  let conn: Conn;
  try {
    conn = overridePassword ? await connectToServer(serverId, overridePassword) : await connectToServer(serverId);
  } catch (err) {
    await recordFailure(server, err);
    throw err;
  }
  try {
    let res: RemoteScriptResult & { ranAsRoot: boolean };
    try {
      res = await execPreferRoot(conn.client, buildContainerProbeScript(), conn.password, {
        timeoutMs: SCAN_TIMEOUT_MS,
        maxOutputBytes: CONTAINER_MAX_OUTPUT_BYTES,
      });
      throwIfRemoteFailure(res, conn);
    } catch (err) {
      await recordFailure(server, err);
      throw err;
    }
    const parsed = parseContainerScan(res.stdout, { transcriptTruncated: res.stdoutTruncated });
    return await storeScan(server, parsed, res.ranAsRoot);
  } finally {
    conn.client.end();
  }
}

interface ScanInFlight {
  promise: Promise<ServerContainerInventoryDto>;
  override: boolean;
}
const scansInFlight = new Map<number, Set<ScanInFlight>>();

/**
 * Container scan for one server, deduplicated per server (a second plain call
 * while one runs joins it; a call with an SSH-password override never joins).
 */
export function scanContainers(serverId: number, opts: { overridePassword?: string } = {}): Promise<ServerContainerInventoryDto> {
  const override = Boolean(opts.overridePassword);
  const scans = scansInFlight.get(serverId) ?? new Set<ScanInFlight>();
  if (!override) {
    for (const s of scans) if (!s.override) return s.promise;
  }
  const scan: ScanInFlight = {
    override,
    promise: doScan(serverId, opts.overridePassword).finally(() => {
      scans.delete(scan);
      if (scans.size === 0) scansInFlight.delete(serverId);
    }),
  };
  scans.add(scan);
  scansInFlight.set(serverId, scans);
  return scan.promise;
}

// ---------------------------------------------------------------------------
// Fleet sweep (scheduler + POST /containers/scan)
// ---------------------------------------------------------------------------

let fleetLimit: LimitFunction | undefined;
function limiter(): LimitFunction {
  return (fleetLimit ??= pLimit(env.CONTAINER_SCAN_CONCURRENCY));
}

/** Non-deleted servers (all when ids omitted). */
export async function resolveContainerScanTargets(ids?: number[]): Promise<number[]> {
  const rows = await prisma.server.findMany({ where: { deletedAt: null, ...(ids ? { id: { in: ids } } : {}) }, select: { id: true }, orderBy: { id: "asc" } });
  return rows.map((r) => r.id);
}

export async function scanContainersBatch(serverIds: number[]): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  await Promise.all(
    serverIds.map((id) =>
      limiter()(() => scanContainers(id)).then(
        () => void ok++,
        () => void failed++,
      ),
    ),
  );
  return { ok, failed };
}

/** Fire-and-forget queue for the fleet "discover" action. */
const queuedScans = new Set<number>();
export function queueContainerScans(serverIds: number[]): number {
  let queued = 0;
  for (const id of new Set(serverIds)) {
    if (queuedScans.has(id) || scansInFlight.has(id)) continue;
    queuedScans.add(id);
    queued++;
    void limiter()(() => scanContainers(id))
      .then(
        () => undefined,
        () => undefined, // recorded on the server's status row
      )
      .finally(() => queuedScans.delete(id));
  }
  return queued;
}

export function containerScansInProgress(): number {
  return new Set([...queuedScans, ...scansInFlight.keys()]).size;
}

/** HTTP answer for a scan that failed at/around the host (route error mapping). */
export function containerErrorToHttp(err: unknown): { status: 404 | 409 | 502 | 503 | 504; code: string; message: string } {
  if (err instanceof SshError) {
    const { status, message, code } = sshErrorToHttp(err);
    return { status, code: code ?? (status === 404 ? "NOT_FOUND" : "SSH_ERROR"), message };
  }
  if (err instanceof RemoteFailureError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof ContainerHostError) return { status: 502, code: "CONTAINER_HOST_ERROR", message: err.message };
  return { status: 502, code: "CONTAINER_HOST_ERROR", message: (err as { message?: string } | null)?.message || "Container operation failed" };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function getServerContainerInventory(serverId: number): Promise<ServerContainerInventoryDto | null> {
  await loadServer(serverId);
  const status = await prisma.serverContainerStatus.findUnique({ where: { serverId } });
  if (!status) return null;
  const containers = await prisma.containerRecord.findMany({ where: { serverId }, orderBy: { name: "asc" } });
  return toInventoryDto(status, containers);
}

export async function listContainersFleet(query: ContainerListQuery): Promise<ContainerListResponse> {
  const limit = query.limit ?? 50;
  const where: Prisma.ContainerRecordWhereInput = {
    server: { deletedAt: null },
    ...(query.q
      ? {
          OR: [
            { name: { contains: query.q, mode: "insensitive" } },
            { image: { contains: query.q, mode: "insensitive" } },
            { composeProject: { contains: query.q, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(query.serverId ? { serverId: query.serverId } : {}),
    ...(query.image ? { image: query.image } : {}),
    ...(query.state ? { state: query.state } : {}),
    ...(query.runtime ? { runtime: query.runtime } : {}),
    ...(query.restartedOnly ? { restarts: { gt: 0 } } : {}),
    ...(query.composeProject ? { composeProject: query.composeProject } : {}),
  };
  const sortBy = query.sortBy ?? "name";
  const order: Prisma.ContainerRecordOrderByWithRelationInput =
    sortBy === "restarts"
      ? { restarts: query.sortDir ?? "desc" }
      : sortBy === "image"
        ? { image: query.sortDir ?? "asc" }
        : sortBy === "state"
          ? { state: query.sortDir ?? "asc" }
          : { name: query.sortDir ?? "asc" };
  const [total, rows] = await Promise.all([
    prisma.containerRecord.count({ where }),
    prisma.containerRecord.findMany({
      where,
      orderBy: order,
      take: limit,
      ...(query.cursor ? { skip: 1, cursor: { id: query.cursor } } : {}),
      select: {
        ...recordSelect,
        server: { select: { id: true, hostname: true, ip: true, environment: true } },
      },
    }),
  ]);
  const items: ContainerFleetRow[] = rows.map((r) => ({ ...toRecordDto(r), server: r.server }));
  const page = query.page && query.page > 0 ? query.page : 1;
  return { items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

const recordSelect = {
  id: true,
  serverId: true,
  runtime: true,
  containerId: true,
  name: true,
  image: true,
  imageBase: true,
  imageTag: true,
  state: true,
  statusLine: true,
  health: true,
  restarts: true,
  startedAt: true,
  createdAt: true,
  ports: true,
  mounts: true,
  composeProject: true,
  composeDir: true,
  scannedAt: true,
} as const;

export async function getContainerSummary(): Promise<ContainerSummary> {
  const [serverAgg, statusAgg, totalContainers, runningContainers, unhealthyContainers, restartFlagged] = await Promise.all([
    prisma.server.count({ where: { deletedAt: null } }),
    prisma.serverContainerStatus.aggregate({
      where: { server: { deletedAt: null } },
      _count: true,
      _max: { scannedAt: true },
    }),
    prisma.containerRecord.count({ where: { server: { deletedAt: null } } }),
    prisma.containerRecord.count({ where: { server: { deletedAt: null }, state: "running" } }),
    prisma.containerRecord.count({ where: { server: { deletedAt: null }, health: "unhealthy" } }),
    prisma.containerRecord.count({ where: { server: { deletedAt: null }, restarts: { gt: 0 } } }),
  ]);
  const scannedServers = statusAgg._count ?? 0;
  return {
    totalServers: serverAgg,
    scannedServers,
    neverScanned: Math.max(0, serverAgg - scannedServers),
    totalContainers,
    runningContainers,
    unhealthyContainers,
    restartFlagged,
    lastScannedAt: statusAgg._max.scannedAt ? statusAgg._max.scannedAt.toISOString() : null,
  };
}

export async function listContainerChanges(serverId: number | undefined, limitRaw: number): Promise<ContainerChangeListResponse> {
  const where: Prisma.ContainerChangeWhereInput = { ...(serverId ? { serverId } : {}), ...(serverId ? {} : { server: { deletedAt: null } }) };
  const [total, rows] = await Promise.all([
    prisma.containerChange.count({ where }),
    prisma.containerChange.findMany({
      where,
      orderBy: { detectedAt: "desc" },
      take: Math.min(Math.max(limitRaw, 1), 500),
      select: { id: true, serverId: true, kind: true, runtime: true, name: true, image: true, containerId: true, restartDelta: true, detectedAt: true, server: { select: { hostname: true } } },
    }),
  ]);
  const items: ContainerChangeDto[] = rows.map((r) => ({
    id: r.id,
    serverId: r.serverId,
    hostname: r.server?.hostname ?? null,
    kind: r.kind === "added" || r.kind === "removed" || r.kind === "restarted" ? r.kind : "added",
    runtime: isRuntime(r.runtime) ? r.runtime : "docker",
    name: r.name,
    image: r.image,
    containerId: r.containerId,
    restartDelta: r.restartDelta,
    detectedAt: r.detectedAt.toISOString(),
  }));
  return { items, total };
}
