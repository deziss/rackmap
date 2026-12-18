import { prisma } from "../../db.js";
import { env } from "../../env.js";
import type { NetBoxTarget } from "@prisma/client";
import pLimit from "p-limit";
import {
  NEW_REF,
  planDeleteCandidate,
  planDevice,
  planIpAddress,
  planRack,
  planService,
  planSite,
  planTag,
  siteNameOf,
  sortOps,
  type FkRef,
  type PlannedOp,
  type RemoteIndex,
  type RemoteRef,
  type SyncSourceRow,
} from "./netbox.map.js";
import type { NetBoxClient, NetBoxListEnvelope, NetBoxResult } from "./netbox.client.js";

/**
 * The source side of a plan (T3-A): read RackMap's rows, read NetBox's truth,
 * hand both to the pure planners in netbox.map.ts.
 *
 * Remote truth for a mapped object is the CURRENT document (GET by id), not a
 * cached copy — plan accuracy is worth O(n) small GETs, and the concurrency is
 * explicitly capped (NETBOX_SYNC_CONCURRENCY). One unreachable object makes the
 * whole plan `degraded` rather than silently wrong: proposing a create when the
 * read simply failed would duplicate objects in the CMDB.
 */

/** NetBox API list endpoints per object type (trailing slash: PATCH builds on it). */
export const ENDPOINT: Record<string, string> = {
  site: "dcim/sites/",
  tag: "extras/tags/",
  rack: "dcim/racks/",
  device: "dcim/devices/",
  ip_address: "ipam/ip-addresses/",
  service: "ipam/services/",
};

export interface PlanResult {
  ok: boolean;
  degraded: boolean;
  reason: string | null;
  version: string | null;
  warnings: string[];
  ops: PlannedOp[];
  counts: {
    create: number;
    update: number;
    noop: number;
    skip: number;
    deleteCandidates: number;
    total: number;
  };
}

function asJson(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function parseSiteMapping(v: unknown): Record<string, string> | null {
  const o = asJson(v);
  if (!o) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) if (typeof val === "string" && val.trim()) out[k] = val.trim();
  return Object.keys(out).length ? out : null;
}

function trimmed(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** The address to mirror: the server's own IP, else its FQDN. */
function reqIp(row: SyncSourceRow): string {
  return trimmed(row.data.ip) || (trimmed(row.data.hostname) && trimmed(row.data.domain) ? `${row.data.hostname}.${row.data.domain}` : "");
}

function fqdnOf(row: SyncSourceRow): string {
  const host = trimmed(row.data.hostname);
  const dom = trimmed(row.data.domain);
  return dom && host ? `${host}.${dom}` : host;
}

/**
 * All live RackMap rows eligible for sync, in stable id order. Servers hold the
 * denormalised bits the planners need (serverType name, tag names, the in-scope
 * rack's locationId) so the planners stay pure.
 */
export async function collectSourceRows(): Promise<SyncSourceRow[]> {
  const [locations, tags, racks, servers, services] = await Promise.all([
    prisma.location.findMany({ orderBy: { id: "asc" } }),
    prisma.tag.findMany({ orderBy: { id: "asc" } }),
    prisma.rack.findMany({ orderBy: { id: "asc" } }),
    prisma.server.findMany({
      where: { deletedAt: null },
      orderBy: { id: "asc" },
      include: { serverType: true, tags: { include: { tag: true } } },
    }),
    prisma.service.findMany({ where: { deletedAt: null }, orderBy: { id: "asc" } }),
  ]);
  const rackLocation = new Map(racks.map((r) => [r.id, r.locationId]));
  return [
    ...locations.map((l): SyncSourceRow => ({ kind: "location", id: l.id, label: l.name, data: { name: l.name } })),
    ...tags.map((t): SyncSourceRow => ({ kind: "tag", id: t.id, label: t.name, data: { name: t.name } })),
    ...racks.map((r): SyncSourceRow => ({ kind: "rack", id: r.id, label: r.name, data: { name: r.name, code: r.code, heightU: r.heightU, locationId: r.locationId } })),
    ...servers.map((s): SyncSourceRow => ({
      kind: "server",
      id: s.id,
      label: s.domain ? `${s.hostname}.${s.domain}` : s.hostname,
      data: {
        hostname: s.hostname,
        ip: s.ip,
        domain: s.domain,
        rackId: s.rackId,
        locationId: s.locationId,
        rackUnitStart: s.rackUnitStart,
        rackSize: s.rackSize,
        rackFace: s.rackFace,
        serverTypeName: s.serverType?.name ?? null,
        tagNames: s.tags.map((t) => t.tag.name),
      },
    })),
    ...services.map((sv): SyncSourceRow => ({
      kind: "service",
      id: sv.id,
      label: sv.serviceName,
      data: { name: sv.serviceName, ip: sv.serverIp, port: sv.port },
    })),
  ];
}

/** Full name→object index for an endpoint, page by page. Bounded: >20 pages = error value. */
export async function fetchByNameIndex(
  client: NetBoxClient,
  path: string,
): Promise<{ ok: true; byName: Map<string, RemoteRef> } | { ok: false; reason: string }> {
  const byName = new Map<string, RemoteRef>();
  let url = `${path}?limit=100`; // client.get prepends /api/ exactly ONCE
  for (let page = 0; page < 20; page += 1) {
    const r: NetBoxResult<NetBoxListEnvelope<Record<string, unknown>>> = await client.get(url);
    if (!r.ok) return { ok: false, reason: r.reason ?? `Could not list ${path}.` };
    for (const row of r.json?.results ?? []) {
      const name = typeof row.name === "string" ? row.name : null;
      const id = typeof row.id === "number" ? row.id : null;
      if (name !== null && id !== null) byName.set(name, { id, name, url: (row.url as string | undefined) ?? null });
    }
    const next = r.json?.next;
    if (!next) return { ok: true, byName };
    // NetBox puts its BASE_URL into `next`; re-derive the cursor from the URL
    // itself rather than trusting the host RackMap is not talking to.
    const u = new URL(next, "http://invalid.local");
    url = `${u.pathname.replace(/^\/api\//, "")}?${u.searchParams.toString()}`;
    if (!url.startsWith(path)) return { ok: false, reason: `${path} pagination left the expected endpoint.` };
  }
  return { ok: false, reason: `${path} has too many pages (over 20 × 100 objects) for a v1 sync.` };
}

/**
 * Build the full plan for one target: probe → remote indexes → per-object
 * remote truth → pure planners. `ok:false` / `degraded:true` means no sync may
 * be applied on this plan.
 */
export async function plan(target: NetBoxTarget, client: NetBoxClient): Promise<PlanResult> {
  const warnings: string[] = [];
  const probes = await client.probe();
  if (!probes.ok) {
    return {
      ok: false,
      degraded: true,
      reason: probes.reason ?? "NetBox could not be reached.",
      version: null,
      warnings,
      ops: [],
      counts: { create: 0, update: 0, noop: 0, skip: 0, deleteCandidates: 0, total: 0 },
    };
  }
  warnings.push(...(probes.warnings ?? []));
  const version = probes.version;
  const major = parseInt(version?.split(".")[0] ?? "", 10);

  const typeIdx = await fetchByNameIndex(client, "dcim/device-types/");
  if (!typeIdx.ok) return finish({ degraded: true, reason: `Could not index device types: ${typeIdx.reason}`, warnings, version });
  const tagIdx = await fetchByNameIndex(client, "extras/tags/");
  if (!tagIdx.ok) return finish({ degraded: true, reason: `Could not index tags: ${tagIdx.reason}`, warnings, version });

  const roleName = target.deviceRoleName?.trim() || "Server";
  let deviceRole: RemoteRef | null = null;
  const roleRes = await client.findByName("dcim/device-roles/", roleName);
  if (!roleRes.ok) return finish({ degraded: true, reason: `Could not look up device role "${roleName}": ${roleRes.reason}`, warnings, version });
  if (roleRes.json) {
    const r = roleRes.json as { id?: unknown; url?: unknown; name?: unknown };
    if (typeof r.id === "number") deviceRole = { id: r.id, url: (r.url as string | undefined) ?? null, name: roleName };
  } else {
    warnings.push(`Device role "${roleName}" does not exist in NetBox; every device will be skipped (${roleName} is never created by RackMap).`);
  }
  const index: RemoteIndex = { deviceTypes: typeIdx.byName, deviceRole, tags: tagIdx.byName };

  const rows = await collectSourceRows();
  const serverRows = rows.filter((r) => r.kind === "server");
  if (serverRows.length > env.NETBOX_SYNC_MAX_OBJECTS) {
    return finish({
      degraded: true,
      reason: `${serverRows.length} servers exceed NETBOX_SYNC_MAX_OBJECTS (${env.NETBOX_SYNC_MAX_OBJECTS}). Raise the limit or sync a subset.`,
      warnings,
      version,
    });
  }

  const mapRows = await prisma.netBoxObjectMap.findMany({ where: { targetId: target.id } });
  const map = new Map<string, { remoteId: number; remoteUrl: string | null; remoteLabel: string | null }>();
  for (const m of mapRows) map.set(`${m.objectType}|${m.localKey}`, { remoteId: m.remoteId, remoteUrl: m.remoteUrl, remoteLabel: m.remoteLabel });
  const truth = new Map<string, Record<string, unknown> | null>();
  let readFailed = false;
  let readFailures = 0;
  const limit = pLimit(env.NETBOX_SYNC_CONCURRENCY);
  await Promise.all(
    [...map.entries()].map(([key, m]) =>
      limit(async () => {
        if (readFailed) return;
        const sep = key.indexOf("|");
        const type = key.slice(0, sep);
        const ep = ENDPOINT[type];
        if (!ep) return; // remote-driven lookup types (none in v1) — nothing to fetch
        const r = await client.get(ep + String(m.remoteId) + "/");
        if (r.status === 404) {
          truth.set(key, null);
          return;
        }
        if (!r.ok) {
          // No truth row is recorded on purpose: this plan is aborted as
          // degraded right below, and a planner must never see a guess.
          readFailures += 1;
          readFailed = true; // stop issuing more reads for a target that is not answering
          return;
        }
        truth.set(key, asJson(r.json));
      }),
    ),
  );
  if (readFailures > 0) {
    return finish({
      degraded: true,
      reason: `Could not read ${readFailures} mapped object(s) from NetBox. A plan whose remote truth is unknown could duplicate objects, so nothing is proposed.`,
      warnings,
      version,
    });
  }

  const siteMapping = parseSiteMapping(target.siteMappingJson);
  const ops: PlannedOp[] = [];
  const markerTargets = new Map<string, PlannedOp>(); // localKey → its planned op (for FK markers)

  const mappedRef = (type: string, localKey: string): { ref: FkRef | null; remoteId: number | null; label: string | null } => {
    const m = map.get(`${type}|${localKey}`);
    return { ref: m ? { id: m.remoteId } : null, remoteId: m?.remoteId ?? null, label: m?.remoteLabel ?? null };
  };
  const truthOf = (type: string, localKey: string): Record<string, unknown> | null => {
    const m = map.get(`${type}|${localKey}`);
    return m ? (truth.get(`${type}|${localKey}`) ?? null) : null;
  };
  /**
   * The outgoing FK for a local object: a resolved remote id when the mapped
   * object still exists, a same-run create marker when it is being (re-)created
   * by this plan, and null when it will not exist (its own op skipped) — the
   * child planner turns a null into its own stated skip.
   */
  const refFor = (type: string, localKey: string): FkRef | null => {
    const m = map.get(`${type}|${localKey}`);
    if (m && truth.get(`${type}|${localKey}`) !== null) return { id: m.remoteId };
    const op = markerTargets.get(localKey);
    return op && op.planned === "create" ? NEW_REF(localKey) : null;
  };

  const liveKeys = new Set<string>();

  // ── sites (Locations) ──
  for (const row of rows.filter((r) => r.kind === "location")) {
    const localKey = `site:${row.id}`;
    liveKeys.add(localKey);
    const desired = siteNameOf(String(row.data.name), row.id, siteMapping);
    const { ref, remoteId } = mappedRef("site", localKey);
    const op = planSite(desired, localKey, row.label, ref ? { id: remoteId! } : null, truthOf("site", localKey));
    ops.push(op);
    markerTargets.set(localKey, op);
  }

  // ── tags ──
  for (const row of rows.filter((r) => r.kind === "tag")) {
    const localKey = `tag:${row.id}`;
    liveKeys.add(localKey);
    const { ref, remoteId } = mappedRef("tag", localKey);
    const name = String(row.data.name);
    const existing = index.tags.get(name) ?? null;
    const op = planTag(name, localKey, ref ? { id: remoteId! } : null, truthOf("tag", localKey), existing);
    ops.push(op);
    markerTargets.set(localKey, op);
  }

  // ── racks ──
  for (const row of rows.filter((r) => r.kind === "rack")) {
    const localKey = `rack:${row.id}`;
    liveKeys.add(localKey);
    const locId = row.data.locationId;
    const siteRef = locId !== null && locId !== undefined ? refFor("site", `site:${locId}`) : null;
    const { ref, remoteId } = mappedRef("rack", localKey);
    const op = planRack(row, ref ? { id: remoteId! } : null, truthOf("rack", localKey), siteRef);
    ops.push(op);
    markerTargets.set(localKey, op);
  }

  // ── ip addresses (servers with an IP) ──
  for (const row of serverRows) {
    const ip = reqIp(row);
    if (!ip) continue;
    const localKey = `ip_address:${row.id}`;
    liveKeys.add(localKey);
    const { ref, remoteId, label } = mappedRef("ip_address", localKey);
    const op = planIpAddress(
      { serverId: row.id, hostname: String(row.data.hostname), ip, dnsName: trimmed(row.data.domain) ? fqdnOf(row) : null },
      ref ? { id: remoteId! } : null,
      truthOf("ip_address", localKey),
      label,
    );
    ops.push(op);
    markerTargets.set(localKey, op);
  }

  // ── devices ──
  for (const row of serverRows) {
    const localKey = `device:${row.id}`;
    liveKeys.add(localKey);
    const rackId = row.data.rackId;
    const hasRack = rackId !== null && rackId !== undefined;
    const rackRef = hasRack ? refFor("rack", `rack:${rackId}`) : null;
    const locId = hasRack ? rackLocationId(rows, rackId as number) : row.data.locationId;
    const siteRef = locId !== null && locId !== undefined ? refFor("site", `site:${locId}`) : null;
    const typeName = (row.data.serverTypeName as string | null) ?? null;
    const deviceType = typeName ? (index.deviceTypes.get(typeName) ?? null) : null;
    const ipKey = `ip_address:${row.id}`;
    const ipOp = markerTargets.get(ipKey);
    let ipRef: FkRef | null = null;
    if (ipOp && ipOp.planned !== "skip") ipRef = refFor("ip_address", ipKey);
    const { ref, remoteId } = mappedRef("device", localKey);
    ops.push(
      planDevice(
        {
          serverId: row.id,
          hostname: String(row.data.hostname),
          rackUnitStart: (row.data.rackUnitStart as number | null) ?? null,
          rackSize: (row.data.rackSize as number) || 1,
          rackFace: String(row.data.rackFace ?? "front"),
          tagNames: (row.data.tagNames as string[]) ?? [],
          serverTypeName: typeName,
        },
        rackRef,
        deviceType,
        index.deviceRole,
        ref ? { id: remoteId! } : null,
        truthOf("device", localKey),
        siteRef,
        ipRef,
        hasRack,
      ),
    );
  }

  // ── services ──
  const ipByReqAddress = new Map<string, { localKey: string; op: PlannedOp }>();
  for (const row of serverRows) {
    const ip = reqIp(row);
    if (ip && !ipByReqAddress.has(ip)) {
      const op = markerTargets.get(`ip_address:${row.id}`);
      if (op) ipByReqAddress.set(ip, { localKey: `ip_address:${row.id}`, op });
    }
  }
  for (const row of rows.filter((r) => r.kind === "service")) {
    const localKey = `service:${row.id}`;
    liveKeys.add(localKey);
    const svcIp = trimmed(row.data.ip);
    const entry = svcIp ? ipByReqAddress.get(svcIp) : undefined;
    let ipRef: FkRef | null = null;
    if (entry && entry.op.planned !== "skip") ipRef = refFor("ip_address", entry.localKey);
    const { ref, remoteId } = mappedRef("service", localKey);
    ops.push(
      planService(
        { serviceId: row.id, serviceName: String(row.data.name), serverIp: svcIp || null, port: trimmed(row.data.port) || null },
        ref ? { id: remoteId! } : null,
        truthOf("service", localKey),
        ipRef,
        Number.isFinite(major) ? major : null,
      ),
    );
  }

  // ── delete candidates: map rows whose local object is gone ──
  for (const [key, m] of map) {
    const sep = key.indexOf("|");
    const type = key.slice(0, sep);
    const localKey = key.slice(sep + 1);
    if (!ENDPOINT[type]) continue;
    if (liveKeys.has(localKey)) continue;
    ops.push(planDeleteCandidate(type as PlannedOp["objectType"], localKey, localKey, m.remoteId));
  }

  sortOps(ops);
  const counts = {
    create: ops.filter((o) => o.planned === "create").length,
    update: ops.filter((o) => o.planned === "update").length,
    noop: ops.filter((o) => o.planned === "no-op").length,
    skip: ops.filter((o) => o.planned === "skip").length,
    deleteCandidates: ops.filter((o) => o.planned === "delete-candidate").length,
    total: ops.length,
  };
  return { ok: true, degraded: false, reason: null, version, warnings, ops, counts };

  function finish(arg: { degraded: true; reason: string; warnings: string[]; version: string | null }): PlanResult {
    return { ok: false, degraded: true, reason: arg.reason, version: arg.version, warnings: [...warnings], ops: [], counts: { create: 0, update: 0, noop: 0, skip: 0, deleteCandidates: 0, total: 0 } };
  }
}

function rackLocationId(rows: SyncSourceRow[], rackId: number): number | null {
  const r = rows.find((x) => x.kind === "rack" && x.id === rackId);
  const v = r?.data.locationId;
  return typeof v === "number" ? v : null;
}
