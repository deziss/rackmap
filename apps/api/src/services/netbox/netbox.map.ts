import { isIP } from "node:net";
import type { NetBoxObjectType, NetBoxPlanned } from "@inv/shared";

/**
 * The RackMap → NetBox mapping contract (T3-A). ONE module, one table.
 *
 * A reviewer should be able to read this file and know exactly what RackMap
 * sends where. Anything with no honest NetBox equivalent is `skip` with a
 * stated reason — never silently dropped — because a silently-missing server
 * in a CMDB is worse than a loudly-skipped one.
 *
 * ── The table ────────────────────────────────────────────────────────────────
 *  RackMap                  NetBox              key (NetBoxObjectMap.localKey)
 *  ───────────────────────  ──────────────────  ─────────────────────────────
 *  Location                 dcim/sites          site:<locationId>
 *  Tag                      extras/tags         tag:<tagId>
 *  Rack                     dcim/racks          rack:<rackId>
 *  Server                   dcim/devices        device:<serverId>
 *  Server.ip (an IP)        ipam.ip-addresses   ip_address:<serverId>
 *  Service                  ipam.services       service:<serviceId>
 *
 *  Fields deliberately NOT sent, because RackMap has no honest equivalent:
 *   - device.asset_tag — RackMap models no asset-tag field; deriving one from
 *     hostname/remark would put fiction in the plan of record.
 *   - rack rack_type / manufacturer / depth — NetBox rack_type references a
 *     manufacturer model object RackMap cannot resolve; same no-invention rule
 *     as device_type. facility_id (from Rack's short code) and u_height do map.
 *   - device tags on UPDATE — tags ride on CREATE only, so a sync never
 *     clobbers tags a human added in NetBox.
 *
 *  Unmappable → skip(reason):
 *   - a Server whose ServerType has no EXISTING remote device_type — RackMap
 *     does not invent device types: a device_type with wrong specs pollutes a
 *     production CMDB, and only a human knows the manufacturer/model/U-height.
 *   - a Server when the target's configured device_role does not exist remotely.
 *   - a Server.rackId whose rack could not be planned (its site skipped).
 *   - a Server.ip that is a hostname: ipam.ip-addresses takes addresses.
 *   - a Service with no numeric port or no host IP to attach to.
 *
 * ── Idempotency ──────────────────────────────────────────────────────────────
 * Every plan is computed from (local object, map row, REMOTE truth — the map
 * row's current document, read by GET). The local key is always
 * `"<type>:<numeric local id>"` — never a name — so a rename on either side
 * produces `update` of the SAME remote object, never a twin. `no-op` is a
 * computed state (the owned fields already match remotely), and it is what a
 * second sync of an unchanged fleet consists of.
 *
 * ── Same-run foreign keys ────────────────────────────────────────────────────
 * A write whose target references something this same run creates carries
 * NEW_REF (`{"$rackmap_new":"site:3"}`). The apply engine replaces the marker
 * with the real id immediately after the create; the preview shows the marker,
 * which is precisely what is knowable at plan time — inventing an id is worse.
 *
 * ── Deletion ─────────────────────────────────────────────────────────────────
 * A map row whose local object is gone is planned as `delete-candidate`:
 * proposed in the preview, recorded in the run, and NEVER executed. RackMap
 * does not delete in NetBox. Ever.
 */

export interface RemoteRef {
  id: number;
  url?: string | null;
  name?: string;
}

/** An outgoing foreign key: a resolved remote id, or a same-run create marker. */
export type FkRef = { id: number } | { $rackmap_new: string };

export const NEW_REF = (localKey: string): { $rackmap_new: string } => ({ $rackmap_new: localKey });

export function isNewRef(v: unknown): v is { $rackmap_new: string } {
  return typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as Record<string, unknown>)["$rackmap_new"] === "string";
}

/** Remote lookup tables the planners need, resolved before planning. */
export interface RemoteIndex {
  /** Existing remote device_type by name (never created by RackMap). */
  deviceTypes: Map<string, RemoteRef>;
  /** The target's configured device role, resolved or null. */
  deviceRole: RemoteRef | null;
  /** Existing remote tags by name. */
  tags: Map<string, RemoteRef>;
}

/** A local (RackMap) row to plan, already filtered to live rows in stable order. */
export interface SyncSourceRow {
  kind: "location" | "tag" | "rack" | "server" | "service";
  id: number;
  label: string;
  data: Record<string, unknown>;
}

export interface PlannedOp {
  objectType: NetBoxObjectType;
  localKey: string;
  localLabel: string;
  planned: NetBoxPlanned;
  reason: string | null;
  /** The exact payload that would be sent (create/update). null for no-op/skip/delete-candidate. */
  payload: Record<string, unknown> | null;
  /** For updates & no-ops: the remote object that would be written. */
  remoteId: number | null;
  /** Apply order: parents strictly before children — see ORDER. */
  order: number;
}

/**
 * Apply order. ip_address precedes device because a device's primary_ip4 refers
 * to it, and service follows both because it attaches to an ip-address.
 */
const ORDER: Record<NetBoxObjectType, number> = { tag: 0, site: 1, rack: 2, ip_address: 3, device: 4, service: 5 };

export function sortOps(ops: PlannedOp[]): PlannedOp[] {
  return ops.sort((a, b) => a.order - b.order || a.localKey.localeCompare(b.localKey, "en", { numeric: true }));
}

// ─── Small shared helpers ────────────────────────────────────────────────────

/** Local → remote site name for a Location, honouring the target's site mapping. */
export function siteNameOf(locationName: string, locationId: number, siteMapping: Record<string, string> | null): string {
  return siteMapping?.[String(locationId)]?.trim() || locationName;
}

/** NetBox device `face` from RackMap's rackFace ("both" has no NetBox equivalent → front). */
export function netboxFace(rackFace: string | null | undefined): "front" | "rear" {
  return rackFace === "back" ? "rear" : "front";
}

/** NetBox writes-only tag form: list of slugs. */
export function tagSlug(name: string): string | null {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.length ? s : null;
}

/** Classify a server address for ipam.ip-addresses. */
export function serverAddressKind(ip: string): "v4" | "v6" | null {
  const fam = isIP(ip.trim());
  return fam === 4 ? "v4" : fam === 6 ? "v6" : null;
}

/** Deep structural equality for JSON payloads; key order-insensitive. */
export function payloadEquals(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
}

/** Reduce a remote document to `{id}` for an FK field, matching payload shape. */
function fkOf(remote: Record<string, unknown>, key: string): { id: number } | null {
  const v = remote[key];
  if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { id?: unknown }).id === "number") return { id: (v as { id: number }).id };
  return null;
}

/**
 * Remote truth: `null` = the object is known NOT to exist remotely (HTTP 404);
 * a document = its current content. Unknown truth (a failed read) never reaches
 * a planner — `plan()` aborts the whole plan as degraded instead.
 */
type RemoteDoc = Record<string, unknown> | null;

/** NetBox serialises an absent FK as null, an absent position/face as null/"". */
function normFace(v: unknown): string | null {
  return v === "" || v === undefined ? null : (v as string | null);
}

// ─── Per-type planners (the table, one pure function per row) ────────────────

/** Location → dcim/sites. Only `name` is ever written: NetBox derives the slug. */
export function planSite(desiredName: string, localKey: string, localLabel: string, mapped: RemoteRef | null, remote: RemoteDoc): PlannedOp {
  const base = { objectType: "site" as const, localKey, localLabel, order: ORDER.site };
  if (!mapped) return { ...base, planned: "create", reason: null, payload: { name: desiredName }, remoteId: null };
  if (remote === null) return { ...base, planned: "create", reason: "Mapped site no longer exists in NetBox (HTTP 404); RackMap re-creates it under the same local key.", payload: { name: desiredName }, remoteId: null };
  if (remote.name !== desiredName) return { ...base, planned: "update", reason: null, payload: { name: desiredName }, remoteId: mapped.id };
  return { ...base, planned: "no-op", reason: null, payload: null, remoteId: mapped.id };
}

/** Tag → extras/tags, create-if-missing: an existing remote tag is ADOPTED. */
export function planTag(name: string, localKey: string, mapped: RemoteRef | null, remote: RemoteDoc, existingByName: RemoteRef | null): PlannedOp {
  const base = { objectType: "tag" as const, localKey, localLabel: name, order: ORDER.tag };
  if (existingByName && (!mapped || existingByName.id !== mapped.id)) {
    return {
      ...base,
      planned: "no-op",
      reason: mapped ? "The tag exists in NetBox under a different id than RackMap's map row; adopting the existing object." : "Tag already exists in NetBox; RackMap mapped to the existing object instead of creating a duplicate.",
      payload: null,
      // The apply engine maps to `existingByName.id` — the payload-less noop is
      // where adoption-of-existing is recorded, see netbox.sync.ts.
      remoteId: existingByName.id,
    };
  }
  if (!mapped) return { ...base, planned: "create", reason: null, payload: { name }, remoteId: null };
  if (remote === null) return { ...base, planned: "create", reason: "Mapped tag no longer exists in NetBox; re-created.", payload: { name }, remoteId: null };
  return { ...base, planned: "no-op", reason: null, payload: null, remoteId: mapped.id };
}

/** Rack → dcim/racks. name, facility_id (Rack.code), u_height (heightU), site. */
export function planRack(row: SyncSourceRow, mapped: RemoteRef | null, remote: RemoteDoc, site: FkRef | null): PlannedOp {
  const base = { objectType: "rack" as const, localKey: `rack:${row.id}`, localLabel: row.label, order: ORDER.rack };
  if (!site) return { ...base, planned: "skip", reason: "Rack's Location has no NetBox site yet (it is itself skipped, or its site could not be resolved).", payload: null, remoteId: mapped?.id ?? null };
  const payload = {
    name: String(row.data.name),
    facility_id: (row.data.code as string | null) ?? null,
    u_height: row.data.heightU as number,
    site,
  };
  if (!mapped) return { ...base, planned: "create", reason: null, payload, remoteId: null };
  if (remote === null) return { ...base, planned: "create", reason: "Mapped rack no longer exists in NetBox; RackMap re-creates it under the same local key.", payload, remoteId: null };
  const current = {
    name: remote.name ?? null,
    facility_id: remote.facility_id ?? null,
    u_height: remote.u_height ?? null,
  };
  const next = { name: payload.name, facility_id: payload.facility_id, u_height: payload.u_height };
  // A site change on an existing rack is deliberately not chased: comparing an
  // FkRef against the remote would fight markers, and moving racks between sites
  // is a human decision in the CMDB anyway.
  if (!payloadEquals(current, next)) return { ...base, planned: "update", reason: null, payload: next, remoteId: mapped.id };
  return { ...base, planned: "no-op", reason: null, payload: null, remoteId: mapped.id };
}

export interface DevicePlanInput {
  serverId: number;
  hostname: string;
  rackUnitStart: number | null;
  rackSize: number;
  rackFace: string;
  tagNames: string[];
  serverTypeName: string | null;
}

/**
 * Server → dcim/devices. device_type/device_role unresolved = skip, never a
 * create — RackMap does not invent device types or roles. RackMap's `role`
 * (ServerType + tags) maps onto one target-wide device_role: a role per
 * ServerType would be RackMap inventing the CMDB's taxonomy, which is the
 * behaviour the honesty rules forbid. `primary_ip4` rides along when the
 * server's IP has a (planned) NetBox ip-address; a hostname address simply
 * contributes nothing.
 */
export function planDevice(
  input: DevicePlanInput,
  rack: FkRef | null,
  deviceType: RemoteRef | null,
  deviceRole: RemoteRef | null,
  mapped: RemoteRef | null,
  remote: RemoteDoc,
  site: FkRef | null,
  ipRef: FkRef | null,
  hasRack: boolean,
): PlannedOp {
  const base = { objectType: "device" as const, localKey: `device:${input.serverId}`, localLabel: input.hostname, order: ORDER.device };
  const skip = (reason: string): PlannedOp => ({ ...base, planned: "skip", reason, payload: null, remoteId: mapped?.id ?? null });
  if (!deviceRole) {
    return skip("The target's device_role does not exist in NetBox. RackMap will not create device roles — create it in NetBox (or point the target at an existing one).");
  }
  if (!deviceType) {
    return skip(`Server Type "${input.serverTypeName ?? "(none)"}" has no matching device_type in NetBox. RackMap does not invent device types — create it in NetBox with its real specs first.`);
  }
  if (hasRack && !rack) {
    return skip("The server's rack could not be planned (see the rack's own status), so its position cannot be written. The device is skipped rather than created unplaced.");
  }
  const pos = input.rackUnitStart;
  // No u_height pre-check: the remote device_type's u_height is not part of the
  // index we fetch, and guessing it would be fiction. A position that overlaps
  // the real u_height is refused by NetBox and recorded as that object's failure.
  const payload: Record<string, unknown> = {
    name: input.hostname,
    device_type: { id: deviceType.id },
    device_role: { id: deviceRole.id },
    site: site ?? undefined,
    rack: rack ?? null,
    position: rack ? pos : null,
    face: rack && pos !== null ? netboxFace(input.rackFace) : null,
    primary_ip4: ipRef,
    // Tags ride on CREATE only (NetBox accepts a list of tag slugs there).
    // On UPDATE tags are deliberately NOT sent — a human's NetBox-side tags
    // belong to NetBox and re-sending ours would clobber them.
    tags: input.tagNames.map(tagSlug).filter((s): s is string => s !== null),
  };
  if (!mapped) return { ...base, planned: "create", reason: null, payload, remoteId: null };
  if (remote === null) return { ...base, planned: "create", reason: "Mapped device no longer exists in NetBox; RackMap re-creates it under the same local key.", payload, remoteId: null };
  const current: Record<string, unknown> = {
    name: remote.name ?? null,
    device_type: fkOf(remote, "device_type"),
    device_role: fkOf(remote, "device_role"),
    rack: fkOf(remote, "rack"),
    position: remote.position ?? null,
    face: normFace(remote.face),
  };
  // primary_ip4: an old/absent field on the remote answer is absence of
  // evidence, not drift — only compare when the remote actually carries it or
  // RackMap has something to write.
  if (typeof remote.primary_ip4 !== "undefined") current.primary_ip4 = fkOf(remote, "primary_ip4");
  const next: Record<string, unknown> = {
    name: payload.name,
    device_type: { id: deviceType.id },
    device_role: { id: deviceRole.id },
    rack: rack ?? null,
    position: payload.position,
    face: payload.face,
  };
  if (typeof remote.primary_ip4 !== "undefined" || ipRef) next.primary_ip4 = ipRef;
  else delete payload.primary_ip4; // field unknown on this NetBox: don't force it on create either
  const drift = !payloadEquals(current, next) || (rack !== null && isNewRef(rack)) || (ipRef !== null && isNewRef(ipRef));
  if (drift) return { ...base, planned: "update", reason: null, payload: next, remoteId: mapped.id };
  return { ...base, planned: "no-op", reason: null, payload: null, remoteId: mapped.id };
}

export interface IpPlanInput {
  serverId: number;
  hostname: string;
  ip: string;
  dnsName: string | null;
}

/**
 * Server.ip → ipam.ip-addresses (as a /32 or /128 single address). Addresses
 * are immutable in NetBox (a PATCH of `address` is refused), so a CHANGED ip on
 * an existing map row is a skip with a stated reason — not an update, and not a
 * second create. The alternative is either a stale address in the CMDB or the
 * same 400 on every sync.
 */
export function planIpAddress(input: IpPlanInput, mapped: RemoteRef | null, remote: RemoteDoc, mappedLabel: string | null): PlannedOp {
  const base = { objectType: "ip_address" as const, localKey: `ip_address:${input.serverId}`, localLabel: `${input.hostname} (${input.ip})`, order: ORDER.ip_address };
  const fam = serverAddressKind(input.ip);
  if (!fam) return { ...base, planned: "skip", reason: "Server address is a hostname, not an IP. NetBox ip-addresses holds addresses; guessing a name mapping would be fiction in the plan of record.", payload: null, remoteId: mapped?.id ?? null };
  const address = `${input.ip.trim()}/${fam === "v6" ? 128 : 32}`;
  // NetBox answers GETs with the /32 stripped; normalise both sides.
  const norm = (a: unknown) => (typeof a === "string" ? (a.includes("/") ? a : `${a}/${fam === "v6" ? 128 : 32}`) : null);
  const dnsName = (input.dnsName ?? "").slice(0, 253);
  const payload = { address, dns_name: dnsName };
  if (!mapped) return { ...base, planned: "create", reason: null, payload, remoteId: null };
  if (remote === null) return { ...base, planned: "create", reason: "Mapped IP address no longer exists in NetBox; RackMap re-creates it under the same local key.", payload, remoteId: null };
  if (mappedLabel && norm(mappedLabel) !== address) {
    return { ...base, planned: "skip", reason: `Server IP changed since the last sync (${mappedLabel} → ${address}). NetBox IP addresses are immutable; remove the old object in NetBox to re-create under the same local key.`, payload: null, remoteId: mapped.id };
  }
  const current = { address: norm(remote.address), dns_name: remote.dns_name ?? "" };
  const next = { address, dns_name: dnsName };
  if (!payloadEquals(current, next)) return { ...base, planned: "update", reason: null, payload: { dns_name: dnsName }, remoteId: mapped.id };
  return { ...base, planned: "no-op", reason: null, payload: null, remoteId: mapped.id };
}

export interface ServicePlanInput {
  serviceId: number;
  serviceName: string;
  serverIp: string | null;
  port: string | null;
}

/**
 * Service → ipam.services. NetBox's service object attaches to a primary IP of
 * a device (or a VIP) and needs at least one port. RackMap only sends services
 * whose host IP also maps to a planned/created/updated NetBox ip-address.
 * Everything else is a stated skip: a service without a transport endpoint is
 * not what NetBox's model means.
 */
export function planService(
  input: ServicePlanInput,
  mapped: RemoteRef | null,
  remote: RemoteDoc,
  ipRef: FkRef | null,
  netboxMajor: number | null,
): PlannedOp {
  const base = { objectType: "service" as const, localKey: `service:${input.serviceId}`, localLabel: input.serviceName, order: ORDER.service };
  const portNum = Number(input.port);
  // NetBox <4 has no `ip` field on services (services attach to devices; the
  // IP-linked model is 4.x). We would have to invent a device/VIP indirection
  // here — so on <4 every service is a stated skip, not a guessed shape.
  if (netboxMajor !== null && netboxMajor < 4) {
    return { ...base, planned: "skip", reason: "NetBox 3.x: services there attach to devices, not IP addresses. RackMap syncs services to NetBox 4.x+ only.", payload: null, remoteId: mapped?.id ?? null };
  }
  if (!input.serverIp) return { ...base, planned: "skip", reason: "Service has no server address; NetBox services require a device IP to attach to.", payload: null, remoteId: mapped?.id ?? null };
  if (!input.port || !Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
    return { ...base, planned: "skip", reason: "Service has no single numeric port (NetBox services require at least one port; port lists like 80,443 are not split without inventing objects).", payload: null, remoteId: mapped?.id ?? null };
  }
  if (!ipRef) return { ...base, planned: "skip", reason: `No NetBox ip-address maps to host ${input.serverIp} (its server was skipped, or the address is a hostname). Sync the host's IP first.`, payload: null, remoteId: mapped?.id ?? null };
  const name = `service-${input.serviceName}`.slice(0, 100);
  const payload = { name, ip: ipRef, ports: [portNum] };
  if (!mapped) return { ...base, planned: "create", reason: null, payload, remoteId: null };
  if (remote === null) return { ...base, planned: "create", reason: "Mapped service no longer exists in NetBox; RackMap re-creates it under the same local key.", payload, remoteId: null };
  const current = { name: remote.name ?? null, ip: fkOf(remote, "ip"), ports: remote.ports ?? null };
  const next = { name, ip: ipRef, ports: [portNum] };
  // A marker ip is by definition a reference this run has to (re)point.
  if (isNewRef(ipRef) || !payloadEquals(current, next)) return { ...base, planned: "update", reason: null, payload: next, remoteId: mapped.id };
  return { ...base, planned: "no-op", reason: null, payload: null, remoteId: mapped.id };
}

/** A mapped object whose local row is gone: PROPOSED only, never executed. */
export function planDeleteCandidate(objectType: NetBoxObjectType, localKey: string, localLabel: string, remoteId: number): PlannedOp {
  return {
    objectType,
    localKey,
    localLabel,
    planned: "delete-candidate",
    reason: "Exists in NetBox via a previous RackMap sync but is gone from RackMap. RackMap never deletes in NetBox — remove it there yourself if that is right.",
    payload: null,
    remoteId,
    order: 90,
  };
}
