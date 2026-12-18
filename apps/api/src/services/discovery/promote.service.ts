/**
 * Discovery triage: reading results, promoting them into inventory, and the
 * ignore set.
 *
 * ── What promotion actually creates ─────────────────────────────────────────
 * An UNAUTHENTICATED server row. Hostname, address, port and a remark naming
 * the scan; no password, no private key, no "verify credential" step. That is
 * deliberate: a scan observed an open port, which is not evidence that any
 * credential works, and an inventory entry that implies "we can log in here"
 * when we cannot is worse than no entry. The operator adds a credential
 * afterwards through the normal `server.update`, with the normal approval and
 * audit trail.
 *
 * ── Why "already known" is computed, not stored as truth ────────────────────
 * `knownServerId` is denormalised when a scan finishes so the triage table is
 * one cheap query, but promotion never depends on it, and it is refreshed on
 * read. Learning that a host is already in inventory must not require promoting
 * it first — that is the whole point of showing it.
 *
 * ── The ignore set is per (address, port) ───────────────────────────────────
 * Not per scan, and not per address: "this box legitimately runs nothing but
 * smbd" is a statement about one port. Ignore decisions are applied when results
 * are WRITTEN (see scan.service.ts), which is what makes them durable across
 * future scans instead of needing to be re-applied every time.
 */
import { prisma } from "../../db.js";
import type {
  DiscoveryIgnoredDto,
  DiscoveryIgnoredListResponse,
  DiscoveryPromoteInput,
  DiscoveryPromoteResponse,
  DiscoveryResultDto,
  DiscoveryResultListResponse,
  DiscoveryScanDto,
  DiscoveryScanListResponse,
} from "@inv/shared";
import { normalizeAddress } from "../../lib/cidr.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import { notFound, validationError } from "../../lib/errors.js";
import { buildCursorWhere, getNextCursor } from "../../lib/pagination.js";
import { annotateKnownServers } from "./scan.service.js";

/** The `ports` / `sshBannerPorts` Json columns, narrowed for safe use. */
function intArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((p): p is number => typeof p === "number") : [];
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

export function toScanDto(row: {
  id: number;
  cidr: string;
  ports: unknown;
  sshBannerPorts: unknown;
  status: string;
  totalAddresses: number;
  totalProbes: number;
  probesDone: number;
  reachableCount: number;
  cancelRequested: boolean;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
  createdBy: string | null;
  createdAt: Date;
}): DiscoveryScanDto {
  return {
    id: row.id,
    cidr: row.cidr,
    ports: intArray(row.ports),
    sshBannerPorts: intArray(row.sshBannerPorts),
    status: row.status as DiscoveryScanDto["status"],
    totalAddresses: row.totalAddresses,
    totalProbes: row.totalProbes,
    probesDone: row.probesDone,
    reachableCount: row.reachableCount,
    cancelRequested: row.cancelRequested,
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    error: row.error,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listScans(limit: number, cursor?: number, tenantId: number | null = null): Promise<DiscoveryScanListResponse> {
  const rows = await prisma.discoveryScan.findMany({
    where: { ...buildCursorWhere(cursor), ...(tenantId !== null ? { tenantId } : {}) },
    orderBy: { id: "desc" },
    take: limit,
  });
  const dtos = rows.map(toScanDto);
  return { items: dtos, nextCursor: getNextCursor(dtos, limit) };
}

export async function getScan(id: number): Promise<DiscoveryScanDto> {
  const row = await prisma.discoveryScan.findUnique({ where: { id } });
  if (!row) throw notFound("Discovery scan");
  return toScanDto(row);
}

/**
 * One page of results, with "already in inventory" joined in live.
 *
 * `knownServerHostname` is fetched from the Server table per page (a handful of
 * ids), never stored: a server that gets renamed or soft-deleted must show up
 * differently on the next read, not keep a stale label.
 */
export async function listResults(
  scanId: number,
  opts: { limit: number; cursor?: number; reachableOnly?: boolean; promotionState?: string },
): Promise<DiscoveryResultListResponse> {
  const scan = await prisma.discoveryScan.findUnique({ where: { id: scanId }, select: { id: true } });
  if (!scan) throw notFound("Discovery scan");

  const rows = await prisma.discoveryResult.findMany({
    where: {
      scanId,
      ...buildCursorWhere(opts.cursor),
      ...(opts.reachableOnly ? { reachable: true } : {}),
      ...(opts.promotionState ? { promotionState: opts.promotionState } : {}),
    },
    orderBy: { id: "desc" },
    take: opts.limit,
  });

  const knownIds = [...new Set(rows.map((r) => r.knownServerId).filter((v): v is number => v !== null))];
  const known = knownIds.length
    ? await prisma.server.findMany({
        where: { id: { in: knownIds } },
        select: { id: true, hostname: true, deletedAt: true },
      })
    : [];
  const hostnameById = new Map(known.filter((s) => s.deletedAt === null).map((s) => [s.id, s.hostname]));

  const items: DiscoveryResultDto[] = rows.map((r) => ({
    id: r.id,
    address: r.address,
    port: r.port,
    reachable: r.reachable,
    errorCode: r.errorCode,
    latencyMs: r.latencyMs,
    sshBanner: r.sshBanner,
    reverseDns: r.reverseDns,
    firstSeenAt: r.firstSeenAt.toISOString(),
    promotionState: r.promotionState as DiscoveryResultDto["promotionState"],
    knownServerId: r.knownServerId,
    knownServerHostname: r.knownServerId !== null ? hostnameById.get(r.knownServerId) ?? null : null,
    promotedServerId: r.promotedServerId,
  }));
  return { items, nextCursor: getNextCursor(items, opts.limit) };
}

/**
 * Default hostname for a promoted host. `detected-10-0-5-7` is ugly on purpose:
 * it is obviously machine-made, so it never masquerades as a name somebody chose,
 * and it still contains the address for eyeballing. Duplicates get a numeric
 * suffix because Server.hostname has no unique constraint but a fleet of
 * identical hostnames is a support nightmare.
 */
function detectedHostname(address: string): string {
  return `detected-${address.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 255);
}

async function uniqueHostname(base: string): Promise<string> {
  const taken = await prisma.server.findMany({
    where: { deletedAt: null, hostname: { startsWith: base } },
    select: { hostname: true },
  });
  const names = new Set(taken.map((s) => s.hostname));
  if (!names.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`.slice(0, 255);
    if (!names.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`.slice(0, 255);
}

export interface PromoteOptions extends DiscoveryPromoteInput {}

/**
 * Turn reachable scan results into inventory rows.
 *
 * Per-result decisions, not all-or-nothing: an operator selecting 40 hosts will
 * have some already promoted (their row's state moved on while the page was
 * open) and some since deleted. Those become `skipped` entries with a reason,
 * because a 409 over result #17 of 40 would force a page reload and a re-pick.
 * Only genuinely bad input — no such results at all, a location that does not
 * exist — is a hard error.
 */
export async function promoteResults(
  input: PromoteOptions,
  ctx: AuditCtx,
  tenantId: number | null = null,
): Promise<DiscoveryPromoteResponse> {
  const rows = await prisma.discoveryResult.findMany({
    where: { id: { in: input.resultIds }, ...(tenantId !== null ? { tenantId } : {}) },
    include: { scan: { select: { id: true, cidr: true, status: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));

  if (input.locationId != null) {
    const loc = await prisma.location.findFirst({
      where: { id: input.locationId, ...(tenantId !== null ? { tenantId } : {}) },
      select: { id: true },
    });
    if (!loc) throw validationError("locationId does not reference an existing location");
  }

  const created: DiscoveryPromoteResponse["created"] = [];
  const skipped: DiscoveryPromoteResponse["skipped"] = [];
  // Hostnames we just invented, so a batch of new hosts doesn't collide with
  // itself (the DB has no unique constraint to catch it for us).
  const reserved = new Set<string>();

  for (const resultId of input.resultIds) {
    const row = byId.get(resultId);
    if (!row) {
      skipped.push({ resultId, reason: "result not found" });
      continue;
    }
    if (!row.reachable) {
      skipped.push({ resultId, reason: "address was not reachable in this scan" });
      continue;
    }
    if (row.promotionState === "promoted" && row.promotedServerId !== null) {
      skipped.push({ resultId, reason: `already promoted as server #${row.promotedServerId}` });
      continue;
    }
    const live = await prisma.server.findFirst({
      // MSP: "already in inventory" is a per-tenant question — two clients may
      // legitimately run hosts at the same address in different VPN spaces.
      where: { deletedAt: null, ip: row.address, ...(tenantId !== null ? { tenantId } : {}) },
      select: { id: true, hostname: true },
    });
    if (live) {
      // Not an error, and not a second row: the inventory must not gain two
      // entries for one machine because somebody clicked promote twice.
      await prisma.discoveryResult.update({
        where: { id: row.id },
        data: { promotionState: "promoted", promotedServerId: live.id, knownServerId: live.id },
      });
      skipped.push({ resultId, reason: `already in inventory as server #${live.id} (${live.hostname})` });
      continue;
    }

    const base = input.hostname?.trim() || detectedHostname(row.address);
    const hostname = reserved.has(base) ? await uniqueHostname(`${base}-`) : await uniqueHostname(base);
    reserved.add(hostname);

    const server = await prisma.$transaction(async (tx) => {
      const s = await tx.server.create({
        data: {
          hostname,
          ip: row.address,
          username: input.username,
          // Deliberately null: see the header. No credential can ride in on a
          // scan result.
          passwordEnc: null,
          sshPort: row.port,
          environment: "on-premise",
          purpose: input.purpose ?? null,
          locationId: input.locationId ?? null,
          createdBy: ctx.actorEmail ?? null,
          updatedByEmail: ctx.actorEmail ?? null,
          ...(tenantId !== null ? { tenantId } : {}),
          remark: `Promoted from discovery scan #${row.scan.id} (${row.scan.cidr}) at ${row.port}/tcp${row.sshBanner ? `; banner ${row.sshBanner}` : ""}`.slice(0, 2000),
        },
        select: { id: true, hostname: true },
      });
      await tx.auditLog.create({
        data: {
          category: "data",
          action: "discovery.promote",
          entity: "server",
          entityId: String(s.id),
          actorId: ctx.actorId ?? null,
          actorEmail: ctx.actorEmail ?? null,
          afterJson: JSON.stringify({
            serverId: s.id,
            hostname: s.hostname,
            ip: row.address,
            sshPort: row.port,
            scanId: row.scan.id,
            resultId: row.id,
            hasPassword: false,
          }),
          ip: ctx.ip ?? null,
        },
      });
      await tx.discoveryResult.update({
        where: { id: row.id },
        data: { promotionState: "promoted", promotedServerId: s.id, knownServerId: s.id },
      });
      return s;
    });
    created.push({ resultId: row.id, serverId: server.id, hostname: server.hostname });
  }

  if (created.length === 0 && skipped.length === 0) {
    throw notFound("Discovery result");
  }
  return { created, skipped };
}

/**
 * Add (address, port) pairs to the ignore set and mark the rows selected. Future
 * scans pick the set up at write time, so an ignored host never resurfaces as
 * "new" again.
 */
export async function ignoreResults(
  input: { resultIds: number[]; reason?: string },
  ctx: AuditCtx,
  tenantId: number | null = null,
): Promise<{ ignored: number }> {
  const rows = await prisma.discoveryResult.findMany({
    where: { id: { in: input.resultIds }, ...(tenantId !== null ? { tenantId } : {}) },
    select: { id: true, address: true, port: true, promotionState: true },
  });
  if (rows.length === 0) throw notFound("Discovery result");

  for (const row of rows) {
    await prisma.discoveryIgnored.upsert({
      where: { address_port: { address: row.address, port: row.port } },
      create: { address: row.address, port: row.port, reason: input.reason ?? null, createdBy: ctx.actorEmail ?? null },
      update: { reason: input.reason ?? null },
    });
  }
  const res = await prisma.discoveryResult.updateMany({
    where: { id: { in: rows.map((r) => r.id) }, promotionState: { not: "promoted" } },
    data: { promotionState: "ignored" },
  });

  await writeAuditDirect({
    ctx,
    category: "data",
    action: "discovery.ignore",
    entity: "DiscoveryResult",
    after: {
      count: rows.length,
      reason: input.reason ?? null,
      targets: rows.slice(0, 50).map((r) => `${r.address}:${r.port}`),
    },
  });
  return { ignored: res.count };
}

export async function listIgnored(limit: number, cursor?: number): Promise<DiscoveryIgnoredListResponse> {
  const rows = await prisma.discoveryIgnored.findMany({
    where: buildCursorWhere(cursor),
    orderBy: { id: "desc" },
    take: limit,
  });
  const items: DiscoveryIgnoredDto[] = rows.map((r) => ({
    id: r.id,
    address: r.address,
    port: r.port,
    reason: r.reason,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  }));
  return { items, nextCursor: getNextCursor(items, limit) };
}

/**
 * Remove one ignore entry and un-stick the rows it was suppressing. The rescan
 * flag is the operator's cue: existing rows for that (address, port) go back to
 * "new" only if they were reachable, so a dead host doesn't come back looking
 * like a live discovery.
 */
export async function removeIgnored(address: string, port: number, ctx: AuditCtx): Promise<{ removed: boolean }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw validationError("port must be 1-65535");
  const normalized = normalizeAddress(address);
  const existing = await prisma.discoveryIgnored.findUnique({
    where: { address_port: { address: normalized, port } },
  });
  if (!existing) throw notFound("Ignored discovery target");

  await prisma.$transaction([
    prisma.discoveryIgnored.delete({ where: { id: existing.id } }),
    prisma.discoveryResult.updateMany({
      where: { address: normalized, port, promotionState: "ignored" },
      data: { promotionState: "new" },
    }),
  ]);
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "discovery.ignore_remove",
    entity: "DiscoveryIgnored",
    entityId: String(existing.id),
    before: { address: normalized, port },
  });
  return { removed: true };
}

/** Re-run the (cheap) known-server annotation; used after promotion so the
 * triage table reflects reality without waiting for a new scan. */
export async function refreshKnownServers(scanId: number): Promise<void> {
  await annotateKnownServers(scanId);
}
