import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { getLicenseStatus } from "../license.service.js";
import type {
  IacKind,
  IacPlanCounts,
  IacPlanItem,
  IacPlanned,
  RackmapDocument,
} from "@inv/shared";

/**
 * The rackmap.yaml planner (T4-IaC) — the dry run, and therefore the product.
 *
 * A plan is a pure READ: nothing below writes a row (the route saves the IacRun
 * record afterwards, and only for the audit trail). The planner owns the three
 * decisions the applier must never re-litigate:
 *
 *  1. RECONCILIATION KEYS. Every object names itself the way a human does
 *     (hostname, `rack@location`, window name) — ids that survive a database
 *     restore, unlike serials.
 *  2. PROVENANCE AND PRUNE SAFETY. Only rows in `IacManaged` (created by this
 *     feature) are ever delete candidates, and only when the caller passed
 *     `prune: true` AND IAC_ALLOW_PRUNE is on. A hand-created row is not even
 *     loaded into the candidate set — `collectState()` does not query for it —
 *     so "the file deletes your hand-written server" is refused by the data
 *     structure, not by an if-statement. A managed row missing from the file
 *     with prune off is reported as `protected` with a reason.
 *  3. QUOTA. A file that creates servers hits the same licence wall the UI's
 *     POST hits. The planner counts the creates it WOULD do and skips the ones
 *     past the ceiling with a stated reason, so a plan can be read honestly
 *     instead of failing halfway through an apply.
 *
 * Ordering is dependency order (tags → locations → racks → servers → services
 * → windows). The applier walks the list in plan order, so parents exist before
 * the children that name them.
 *
 * `resolve` state (which lookup names exist, rack placement errors) is checked
 * HERE so the plan says "skip: rack web-01 does not exist in Berlin" instead of
 * the apply half-writing and then throwing.
 */

/** Plan order — also apply order. Parents strictly before children. */
export const KIND_ORDER: IacKind[] = ["tag", "location", "rack", "server", "service", "maintenanceWindow"];

export interface DiffField {
  from: unknown;
  to: unknown;
}

export interface PlanOp {
  kind: IacKind;
  /** Reconciliation key (hostname, `rack@location`, window name, …). */
  key: string;
  plan: IacPlanned;
  /** Changed fields for an update (never full payloads — a diff is a diff). */
  diff?: Record<string, DiffField> | null;
  /** Human sentence for skip / protected / delete reasons. */
  reason?: string | null;
  /** DB row the op will touch (update/restore/delete), resolved at plan time. */
  rowId?: number;
  /** File-declared object, normalised; carried so apply needs no re-parse. */
  wanted?: Record<string, unknown>;
}

export interface PlanResult {
  ops: PlanOp[];
  counts: IacPlanCounts;
  warnings: string[];
}

export function countOps(ops: PlanOp[]): IacPlanCounts {
  const c: IacPlanCounts = { create: 0, update: 0, noop: 0, restore: 0, delete: 0, protected: 0, skip: 0, total: ops.length };
  for (const op of ops) {
    switch (op.plan) {
      case "create": c.create++; break;
      case "update": c.update++; break;
      case "no-op": c.noop++; break;
      case "restore": c.restore++; break;
      case "delete": c.delete++; break;
      case "protected": c.protected++; break;
      case "skip": c.skip++; break;
    }
  }
  return c;
}

/** The stable key one object carries in the file. Must match apply + export. */
export const iacKeys = {
  location: (name: string) => name,
  rack: (name: string, location: string) => `${name}@${location}`,
  server: (hostname: string) => hostname.toLowerCase(),
  service: (serviceName: string) => serviceName,
  tag: (name: string) => name,
  window: (name: string) => name,
};

// ─── State snapshot ──────────────────────────────────────────────────────────

interface NameRow { id: number; name: string }

export interface WorldState {
  locations: Map<string, number>;
  /** `rack@location` → row, for the racks whose location exists by name. */
  racks: Map<string, { id: number; heightU: number; locationId: number; code: string | null; depthMm: number | null; notes: string | null }>;
  tagNames: Map<string, { id: number; color: string | null }>;
  /** lowercased hostname → row, INCLUDING soft-deleted. */
  servers: Map<string, {
    id: number; deletedAt: Date | null; ip: string; username: string; sshPort: number;
    locationId: number | null; rackId: number | null; rackUnitStart: number | null; rackSize: number; rackFace: string;
    domain: string | null; environment: string | null; purpose: string | null; remark: string | null;
    osType: string | null; disk: string | null; cpu: string | null; ram: string | null; gpuCount: number | null;
    allocatedToId: number | null; serverTypeId: number | null; networkTypeId: number | null;
    cloudProviderId: number | null; gpuTypeId: number | null; hasPassword: boolean;
    tags: string[];
  }>;
  services: Map<string, {
    id: number; deletedAt: Date | null; serviceType: string | null; serverIp: string | null; port: string | null;
    domain: string | null; username: string | null; project: string | null; version: string | null;
    environment: string | null; dbName: string | null; managedBy: string | null; remark: string | null;
    healthUrl: string | null; role: string | null; status: string | null; tags: string[];
  }>;
  windows: Map<string, {
    id: number; description: string | null; kind: string; recurrence: string | null; timezone: string;
    durationMinutes: number; startsAt: Date; endsAt: Date | null; scope: string; suppressAlerts: boolean;
    suppressDependents: boolean; showOnStatusPages: boolean; enabled: boolean; targets: { kind: string; targetId: number }[];
  }>;
  /** kind → (file key → row id) for rows THIS feature created. Only these
   * rows are ever delete candidates. */
  managed: Record<IacKind, Map<string, number>>;
  /** live (not binned) servers per rack / per location + racks per location:
   * a prune that would orphan or hang a device is planned as `skip`. */
  rackLiveMounts: Map<number, number>;
  locationLiveServers: Map<number, number>;
  locationRacks: Map<number, number>;
  /** serverTag/serviceTag rows per tag, SOFT-deleted rows included on purpose:
   * the join rows exist, the database says the tag is used. */
  tagUsage: Map<string, number>;
  /** Number of servers the licence still allows creating. */
  serverHeadroom: number;
  allocatedTo: Map<string, number>;
  serverTypes: Map<string, number>;
  networkTypes: Map<string, number>;
  cloudProviders: Map<string, number>;
  gpuTypes: Map<string, number>;
}

/**
 * Reads every row a plan could possibly compare against, once. Only `managed`
 * rows enter the delete-candidate maps — hand-created rows are present for
 * MERGE purposes (so a file that names your server updates it) and are
 * structurally absent from the prune set.
 */
export async function collectState(doc: RackmapDocument): Promise<WorldState> {
  const [
    locationRows, rackRows, tagRows, serverRows, serviceRows, windowRows, managedRows,
    allocatedRows, serverTypeRows, networkTypeRows, cloudRows, gpuTypeRows, lic,
  ] = await Promise.all([
    prisma.location.findMany({ select: { id: true, name: true } }),
    prisma.rack.findMany({ select: { id: true, name: true, locationId: true, heightU: true, code: true, depthMm: true, notes: true } }),
    prisma.tag.findMany({ select: { id: true, name: true, color: true } }),
    prisma.server.findMany({
      select: {
        id: true, hostname: true, deletedAt: true, ip: true, username: true, sshPort: true,
        locationId: true, rackId: true, rackUnitStart: true, rackSize: true, rackFace: true,
        domain: true, environment: true, purpose: true, remark: true, osType: true, disk: true,
        cpu: true, ram: true, gpuCount: true, allocatedToId: true, serverTypeId: true,
        networkTypeId: true, cloudProviderId: true, gpuTypeId: true, passwordEnc: true,
        tags: { select: { tag: { select: { name: true } } } },
      },
    }),
    prisma.service.findMany({
      select: {
        id: true, serviceName: true, deletedAt: true, serviceType: true, serverIp: true, port: true,
        domain: true, username: true, project: true, version: true, environment: true, dbName: true,
        managedBy: true, remark: true, healthUrl: true, role: true, status: true,
        tags: { select: { tag: { select: { name: true } } } },
      },
    }),
    prisma.maintenanceWindow.findMany({
      select: {
        id: true, name: true, description: true, kind: true, recurrence: true, timezone: true,
        durationMinutes: true, startsAt: true, endsAt: true, scope: true, suppressAlerts: true,
        suppressDependents: true, showOnStatusPages: true, enabled: true,
        targets: { select: { kind: true, targetId: true } },
      },
    }),
    prisma.iacManaged.findMany({ select: { kind: true, rowId: true, objKey: true } }),
    prisma.allocatedTo.findMany({ select: { id: true, name: true } }),
    prisma.serverType.findMany({ select: { id: true, name: true } }),
    prisma.networkType.findMany({ select: { id: true, name: true } }),
    prisma.cloudProvider.findMany({ select: { id: true, name: true } }),
    prisma.gpuType.findMany({ select: { id: true, name: true } }),
    getLicenseStatus(),
  ]);

  const byName = (rows: NameRow[]) => new Map(rows.map((r) => [r.name, r.id]));

  const managed: Record<IacKind, Map<string, number>> = {
    location: new Map(), rack: new Map(), server: new Map(), service: new Map(), tag: new Map(), maintenanceWindow: new Map(),
  };
  for (const m of managedRows) {
    managed[m.kind as IacKind]?.set(m.objKey, m.rowId);
  }

  const locations = byName(locationRows);
  const racks = new Map<string, WorldState["racks"] extends Map<string, infer R> ? R : never>();
  for (const r of rackRows) {
    const loc = locationRows.find((l) => l.id === r.locationId);
    if (!loc) continue;
    racks.set(iacKeys.rack(r.name, loc.name), {
      id: r.id, heightU: r.heightU, locationId: r.locationId, code: r.code, depthMm: r.depthMm, notes: r.notes,
    });
  }

  const servers = new Map(
    serverRows.map((s) => [
      iacKeys.server(s.hostname),
      {
        id: s.id, deletedAt: s.deletedAt, ip: s.ip, username: s.username, sshPort: s.sshPort,
        locationId: s.locationId, rackId: s.rackId, rackUnitStart: s.rackUnitStart, rackSize: s.rackSize, rackFace: s.rackFace,
        domain: s.domain, environment: s.environment, purpose: s.purpose, remark: s.remark, osType: s.osType, disk: s.disk,
        cpu: s.cpu, ram: s.ram, gpuCount: s.gpuCount, allocatedToId: s.allocatedToId, serverTypeId: s.serverTypeId,
        networkTypeId: s.networkTypeId, cloudProviderId: s.cloudProviderId, gpuTypeId: s.gpuTypeId,
        hasPassword: s.passwordEnc !== null,
        tags: s.tags.map((t) => t.tag.name).sort(),
      },
    ]),
  );

  const services = new Map(
    serviceRows.map((s) => [
      iacKeys.service(s.serviceName),
      {
        id: s.id, deletedAt: s.deletedAt, serviceType: s.serviceType, serverIp: s.serverIp, port: s.port,
        domain: s.domain, username: s.username, project: s.project, version: s.version, environment: s.environment,
        dbName: s.dbName, managedBy: s.managedBy, remark: s.remark, healthUrl: s.healthUrl, role: s.role,
        status: s.status, tags: s.tags.map((t) => t.tag.name).sort(),
      },
    ]),
  );

  const windows = new Map(
    windowRows.map((w) => [
      iacKeys.window(w.name),
      {
        id: w.id, description: w.description, kind: w.kind, recurrence: w.recurrence, timezone: w.timezone,
        durationMinutes: w.durationMinutes, startsAt: w.startsAt, endsAt: w.endsAt, scope: w.scope,
        suppressAlerts: w.suppressAlerts, suppressDependents: w.suppressDependents,
        showOnStatusPages: w.showOnStatusPages, enabled: w.enabled, targets: w.targets,
      },
    ]),
  );

  const rackLiveMounts = new Map<number, number>();
  const locationLiveServers = new Map<number, number>();
  for (const r of serverRows) {
    if (r.deletedAt) continue;
    if (r.rackId !== null) rackLiveMounts.set(r.rackId, (rackLiveMounts.get(r.rackId) ?? 0) + 1);
    if (r.locationId !== null) locationLiveServers.set(r.locationId, (locationLiveServers.get(r.locationId) ?? 0) + 1);
  }
  const locationRacks = new Map<number, number>();
  for (const r of rackRows) locationRacks.set(r.locationId, (locationRacks.get(r.locationId) ?? 0) + 1);
  const tagUsage = new Map<string, number>();
  const bumpTag = (names: string[]) => { for (const n of names) tagUsage.set(n, (tagUsage.get(n) ?? 0) + 1); };
  for (const r of serverRows) bumpTag(r.tags.map((t) => t.tag.name));
  for (const r of serviceRows) bumpTag(r.tags.map((t) => t.tag.name));

  const serverHeadroom = lic.maxServers < 0 ? Number.MAX_SAFE_INTEGER : Math.max(0, lic.maxServers - lic.serverCount);

  return {
    locations, racks, tagNames: new Map(tagRows.map((t) => [t.name, { id: t.id, color: t.color }])),
    servers, services, windows,
    managed, serverHeadroom, rackLiveMounts, locationLiveServers, locationRacks, tagUsage,
    allocatedTo: byName(allocatedRows),
    serverTypes: byName(serverTypeRows),
    networkTypes: byName(networkTypeRows),
    cloudProviders: byName(cloudRows),
    gpuTypes: byName(gpuTypeRows),
  };
}

// ─── The plan ────────────────────────────────────────────────────────────────

export async function buildPlan(doc: RackmapDocument, opts: { prune?: boolean } = {}): Promise<PlanResult> {
  const pruneEnabled = opts.prune === true && env.IAC_ALLOW_PRUNE;
  const warnings: string[] = [];
  if (opts.prune === true && !env.IAC_ALLOW_PRUNE) {
    warnings.push("prune was requested but IAC_ALLOW_PRUNE=false on this install: nothing can be deleted, however the file reads");
  }
  const world = await collectState(doc);
  const planCtx: Ctx = {
    doc, world, pruneEnabled, warnings, serverBudget: world.serverHeadroom,
    virtualTagn: new Set(), virtualLocation: new Set(), virtualRack: new Set(), virtualServer: new Set(), virtualService: new Set(),
  };

  const ops: PlanOp[] = [];
  ops.push(...planTags(planCtx));
  ops.push(...planLocations(planCtx));
  ops.push(...planRacks(planCtx));
  ops.push(...planServers(planCtx));
  ops.push(...planServices(planCtx));
  ops.push(...planWindows(planCtx));

  return { ops, counts: countOps(ops), warnings };
}

interface Ctx {
  doc: RackmapDocument;
  world: WorldState;
  pruneEnabled: boolean;
  warnings: string[];
  /** Remaining licence headroom for server creates in THIS plan. */
  serverBudget: number;
  /**
   * Objects THIS plan creates, by key. Kinds are planned in dependency order,
   * so by the time a rack is checked, its location — if the file creates it —
   * is already registered here. Without this, a valid first-time file would
   * skip everything that references anything it also creates ("create the
   * location first" when the file itself creates it two lines up).
   */
  virtualTagn: Set<string>;
  virtualLocation: Set<string>;
  virtualRack: Set<string>; // rack@location
  virtualServer: Set<string>; // lowercased hostname
  virtualService: Set<string>;
}

const hasOrWill = (world: Map<string, unknown>, virtual: Set<string>, key: string): boolean =>
  world.has(key) || virtual.has(key);

function norm(v: unknown): unknown {
  if (v === undefined || v === "") return null;
  if (v instanceof Date) return v.toISOString();
  return v ?? null;
}

/** Pushes a changed field, normalising empty-string/null/undefined to null. */
function changed(diff: Record<string, DiffField>, name: string, from: unknown, to: unknown): void {
  const a = norm(from);
  const b = norm(to);
  if (JSON.stringify(a) !== JSON.stringify(b)) diff[name] = { from: a, to: b };
}

function missingReason(kindName: string, name: string): string {
  return `${kindName} "${name}" is referenced by the file but does not exist; create it first (the file never invents ${kindName}s)`;
}

/** Managed-but-unseen rows become deletes (prune on) or protected (prune off).
 * `blocked(blocker)` lets a kind refuse its own delete for a WORLD reason
 * (a rack with a live server mounted would fail at apply time; the plan says
 * why instead of promising a failure). */
function leftovers(
  kind: IacKind,
  managed: Map<string, number>,
  seen: Set<string>,
  pruneEnabled: boolean,
  blocked?: (key: string, rowId: number) => string | null,
): PlanOp[] {
  const out: PlanOp[] = [];
  for (const [key, rowId] of [...managed.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (seen.has(key)) continue;
    if (pruneEnabled) {
      const why = blocked?.(key, rowId) ?? null;
      if (why) {
        out.push({ kind, key, plan: "skip", rowId, reason: why });
        continue;
      }
      out.push({ kind, key, plan: "delete", rowId, reason: "created by rackmap.yaml and absent from this file; prune was requested" });
    } else {
      out.push({
        kind,
        key,
        plan: "protected",
        reason: env.IAC_ALLOW_PRUNE
          ? "managed row is absent from the file; left in place because the request did not pass prune: true"
          : "managed row is absent from the file; left in place because IAC_ALLOW_PRUNE=false",
      });
    }
  }
  return out;
}

// ─── Tags ────────────────────────────────────────────────────────────────────

function planTags(ctx: Ctx): PlanOp[] {
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const t of ctx.doc.tags) {
    const key = iacKeys.tag(t.name);
    seen.add(key);
    const existing = ctx.world.tagNames.get(t.name);
    if (!existing) {
      ctx.virtualTagn.add(key);
      ops.push({ kind: "tag", key, plan: "create", wanted: { color: t.color ?? null } });
    } else if (t.color !== undefined && t.color !== null && t.color !== existing.color) {
      ops.push({ kind: "tag", key, plan: "update", rowId: existing.id, diff: { color: { from: existing.color, to: t.color } }, wanted: { color: t.color } });
    } else {
      ops.push({ kind: "tag", key, plan: "no-op", rowId: existing?.id });
    }
  }
  // A tag is only prunable when nothing references it; the applier double-checks
  // and reports `protected` if a row appeared in between.
  ops.push(...leftovers("tag", ctx.world.managed.tag, seen, ctx.pruneEnabled, (key) => {
    const used = ctx.world.tagUsage.get(key) ?? 0;
    return used > 0
      ? `tag is still referenced by ${used} server/service row(s) (binned rows included); remove the references first`
      : null;
  }));
  return ops;
}

// ─── Locations ───────────────────────────────────────────────────────────────

function planLocations(ctx: Ctx): PlanOp[] {
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const l of ctx.doc.locations) {
    const key = iacKeys.location(l.name);
    seen.add(key);
    const existing = ctx.world.locations.get(l.name);
    if (!existing) {
      ctx.virtualLocation.add(key);
      ops.push({ kind: "location", key, plan: "create" });
    } else {
      ops.push({ kind: "location", key, plan: "no-op", rowId: existing });
    }
  }
  ops.push(...leftovers("location", ctx.world.managed.location, seen, ctx.pruneEnabled, (_key, rowId) => {
    const live = ctx.world.locationLiveServers.get(rowId) ?? 0;
    const racks = ctx.world.locationRacks.get(rowId) ?? 0;
    return live + racks > 0
      ? `location still holds ${live} live server(s) and ${racks} rack(s); move or prune those first`
      : null;
  }));
  return ops;
}

// ─── Racks ───────────────────────────────────────────────────────────────────

function planRacks(ctx: Ctx): PlanOp[] {
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const r of ctx.doc.racks) {
    const key = iacKeys.rack(r.name, r.location);
    seen.add(key);
    const locationId = ctx.world.locations.get(r.location);
    if (locationId === undefined && !ctx.virtualLocation.has(r.location)) {
      ops.push({ kind: "rack", key, plan: "skip", reason: missingReason("location", r.location) });
      continue;
    }
    const existing = ctx.world.racks.get(key);
    if (!existing) {
      ctx.virtualRack.add(key);
      // locationId may name a location THIS plan creates; apply resolves names
      // at execution time, so a null here is fine and correct.
      ops.push({
        kind: "rack", key, plan: "create",
        wanted: { name: r.name, location: r.location, locationId: locationId ?? null, code: r.code ?? null, heightU: r.heightU, depthMm: r.depthMm ?? null, notes: r.notes ?? null },
      });
      continue;
    }
    const diff: Record<string, DiffField> = {};
    changed(diff, "code", existing.code, r.code ?? null);
    changed(diff, "heightU", existing.heightU, r.heightU);
    changed(diff, "depthMm", existing.depthMm, r.depthMm ?? null);
    changed(diff, "notes", existing.notes, r.notes ?? null);
    const n = Object.keys(diff).length;
    ops.push(n > 0
      ? { kind: "rack", key, plan: "update", rowId: existing.id, diff, wanted: { code: r.code ?? null, heightU: r.heightU, depthMm: r.depthMm ?? null, notes: r.notes ?? null } }
      : { kind: "rack", key, plan: "no-op", rowId: existing.id });
  }
  ops.push(...leftovers("rack", ctx.world.managed.rack, seen, ctx.pruneEnabled, (_key, rowId) => {
    const live = ctx.world.rackLiveMounts.get(rowId) ?? 0;
    return live > 0 ? `rack still has ${live} live server(s) mounted; unmount or prune them first` : null;
  }));
  return ops;
}

// ─── Servers ─────────────────────────────────────────────────────────────────

/** File field → stored row field, plus how to resolve a name into an id. */
function serverDiff(
  want: RackmapDocument["servers"][number],
  have: WorldState["servers"] extends Map<string, infer S> ? S : never,
  ctx: Ctx,
): { diff: Record<string, DiffField>; unresolved: string[]; tagSet: string[] } {
  const world = ctx.world;
  const diff: Record<string, DiffField> = {};
  const unresolved: string[] = [];

  changed(diff, "ip", have.ip, want.ip);
  changed(diff, "username", have.username, want.username);
  changed(diff, "sshPort", have.sshPort, want.sshPort);
  changed(diff, "domain", have.domain, want.domain ?? null);
  changed(diff, "environment", have.environment, want.environment);
  changed(diff, "purpose", have.purpose, want.purpose ?? null);
  changed(diff, "remark", have.remark, want.remark ?? null);
  changed(diff, "osType", have.osType, want.osType ?? null);
  changed(diff, "disk", have.disk, want.disk ?? null);
  changed(diff, "cpu", have.cpu, want.cpu ?? null);
  changed(diff, "ram", have.ram, want.ram ?? null);
  changed(diff, "gpuCount", have.gpuCount, want.gpuCount ?? null);

  const resolve = (map: Map<string, number>, kindName: string, name: string | null | undefined, haveId: number | null, field?: string) => {
    if (name === undefined) return;
    if (name === null) {
      if (haveId !== null) diff[field ?? kindName] = { from: haveId, to: null };
      return;
    }
    const id = map.get(name);
    if (id === undefined) { unresolved.push(missingReason(kindName, name)); return; }
    if (haveId !== id) diff[field ?? kindName] = { from: haveId, to: id };
  };

  if (want.location !== undefined && want.location !== null && !world.locations.has(want.location)) {
    if (!ctx.virtualLocation.has(want.location)) unresolved.push(missingReason("location", want.location));
    // virtual location: an id diff is meaningless; apply resolves it by name
  } else {
    resolve(world.locations, "location", want.location ?? null, have.locationId);
  }
  resolve(world.allocatedTo, "allocatedTo", want.allocatedTo ?? null, have.allocatedToId);
  resolve(world.serverTypes, "serverType", want.serverType ?? null, have.serverTypeId);
  resolve(world.networkTypes, "networkType", want.networkType ?? null, have.networkTypeId);
  resolve(world.cloudProviders, "cloudProvider", want.cloudProvider ?? null, have.cloudProviderId);
  resolve(world.gpuTypes, "gpuType", want.gpuType ?? null, have.gpuTypeId);

  // Rack: named within the server's location (declarative: the file is the
  // truth, omitting `rack:` unmounts the server, exactly as omitting `tags:`
  // untags it; export always writes a set placement, so round-trips are safe).
  if (want.rack === null || want.rack === undefined) {
    if (have.rackId !== null) diff.rack = { from: have.rackId, to: null };
  } else {
    const locName = want.location;
    if (locName === null || locName === undefined) {
      unresolved.push(missingReason("location", "(a rack needs the server's location)"));
    } else {
      const rackKey = iacKeys.rack(want.rack, locName);
      const rack = world.racks.get(rackKey);
      if (!rack) {
        // A rack THIS plan creates is real by execution time (plan order).
        // An id diff is meaningless for a row that does not exist yet: the
        // apply re-resolves the pending placement from the file by name.
        if (ctx.virtualRack.has(rackKey)) {
          if (have.rackId !== null || have.rackUnitStart !== null) {
            diff.rack = { from: have.rackId, to: `pending:${rackKey}` };
          }
        } else {
          unresolved.push(missingReason("rack", rackKey));
        }
      } else if (have.rackId !== rack.id) diff.rack = { from: have.rackId, to: rack.id };
    }
  }

  const size = want.rackSize ?? 1;
  changed(diff, "rackUnitStart", have.rackUnitStart, want.rackUnitStart ?? null);
  changed(diff, "rackSize", have.rackSize, size);
  changed(diff, "rackFace", have.rackFace, want.rackFace ?? "front");

  const tagSet = [...(want.tags ?? [])].sort();
  for (const t of tagSet) {
    if (!hasOrWill(world.tagNames, ctx.virtualTagn, t)) unresolved.push(missingReason("tag", t));
  }
  if (JSON.stringify(have.tags) !== JSON.stringify(tagSet)) {
    diff.tags = { from: have.tags, to: tagSet };
  }
  return { diff, unresolved, tagSet };
}

function planServers(ctx: Ctx): PlanOp[] {
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const s of ctx.doc.servers) {
    const key = iacKeys.server(s.hostname);
    seen.add(key);
    const existing = ctx.world.servers.get(key);

    if (!existing) {
      // Names the file references must already exist — checked now so the plan
      // can say WHY nothing happened instead of the apply failing.
      const unresolved = referenceProblems(s, ctx);
      if (unresolved.length > 0) {
        ops.push({ kind: "server", key, plan: "skip", reason: unresolved.join("; ") });
        continue;
      }
      if (ctx.serverBudget <= 0) {
        ops.push({ kind: "server", key, plan: "skip", reason: "server limit reached for this licence (the UI enforces the same wall) — the file is not a quota bypass" });
        continue;
      }
      ctx.serverBudget--;
      ctx.virtualServer.add(key);
      ops.push({ kind: "server", key, plan: "create" });
      continue;
    }

    if (existing.deletedAt) {
      const unresolved = referenceProblems(s, ctx);
      if (unresolved.length > 0) {
        ops.push({ kind: "server", key, plan: "skip", reason: unresolved.join("; ") });
        continue;
      }
      ops.push({
        kind: "server", key, plan: "restore", rowId: existing.id,
        reason: "host is in the bin; apply restores it rather than creating a twin",
      });
      continue;
    }

    const { diff, unresolved } = serverDiff(s, existing, ctx);
    if (unresolved.length > 0) {
      ops.push({ kind: "server", key, plan: "skip", rowId: existing.id, reason: unresolved.join("; ") });
      continue;
    }
    const n = Object.keys(diff).length;
    ops.push(
      n > 0
        ? { kind: "server", key, plan: "update", rowId: existing.id, diff }
        : { kind: "server", key, plan: "no-op", rowId: existing.id },
    );
  }
  ops.push(...leftovers("server", ctx.world.managed.server, seen, ctx.pruneEnabled));
  return ops;
}

/**
 * Everything a create/restore references by name that does not resolve —
 * considering both existing rows AND objects this very plan creates (the
 * virtual registries; plan order guarantees they are filled by now).
 * Lookups the file cannot create (serverType etc.) exist or they do not.
 */
function referenceProblems(s: RackmapDocument["servers"][number], ctx: Ctx): string[] {
  const problems: string[] = [];
  const world = ctx.world;
  const needLookup = (map: Map<string, number>, kindName: string, name: string | null | undefined) => {
    if (name !== undefined && name !== null && !map.has(name)) problems.push(missingReason(kindName, name));
  };
  if (s.location !== undefined && s.location !== null && !world.locations.has(s.location) && !ctx.virtualLocation.has(s.location)) {
    problems.push(missingReason("location", s.location));
  }
  needLookup(world.allocatedTo, "allocatedTo", s.allocatedTo);
  needLookup(world.serverTypes, "serverType", s.serverType);
  needLookup(world.networkTypes, "networkType", s.networkType);
  needLookup(world.cloudProviders, "cloudProvider", s.cloudProvider);
  needLookup(world.gpuTypes, "gpuType", s.gpuType);
  for (const t of s.tags ?? []) {
    if (!hasOrWill(world.tagNames, ctx.virtualTagn, t)) problems.push(missingReason("tag", t));
  }
  if (s.rack) {
    if (!s.location) problems.push(missingReason("location", "(a rack needs the server's location)"));
    else if (!hasOrWill(world.racks, ctx.virtualRack, iacKeys.rack(s.rack, s.location))) {
      problems.push(missingReason("rack", iacKeys.rack(s.rack, s.location)));
    }
  }
  return [...new Set(problems)];
}

// ─── Services ────────────────────────────────────────────────────────────────

function planServices(ctx: Ctx): PlanOp[] {
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const s of ctx.doc.services) {
    const key = iacKeys.service(s.serviceName);
    seen.add(key);
    const existing = ctx.world.services.get(key);

    const unresolved: string[] = [];
    if (s.server) {
      const hostKey = iacKeys.server(s.server);
      const host = ctx.world.servers.get(hostKey);
      // virtual servers are created THIS plan and are alive by definition
      const virtual = ctx.virtualServer.has(hostKey);
      if (!virtual && (!host || host.deletedAt)) unresolved.push(missingReason("server", s.server));
    }
    for (const t of s.tags ?? []) {
      if (!hasOrWill(ctx.world.tagNames, ctx.virtualTagn, t)) unresolved.push(missingReason("tag", t));
    }

    if (!existing) {
      if (unresolved.length > 0) {
        ops.push({ kind: "service", key, plan: "skip", reason: [...new Set(unresolved)].join("; ") });
        continue;
      }
      ctx.virtualService.add(key);
      ops.push({ kind: "service", key, plan: "create" });
      continue;
    }
    if (existing.deletedAt) {
      if (unresolved.length > 0) {
        ops.push({ kind: "service", key, plan: "skip", reason: [...new Set(unresolved)].join("; ") });
        continue;
      }
      ops.push({ kind: "service", key, plan: "restore", rowId: existing.id, reason: "service is in the bin; apply restores it rather than creating a twin" });
      continue;
    }

    const have = existing;
    const diff: Record<string, DiffField> = {};
    changed(diff, "serviceType", have.serviceType, s.serviceType ?? null);
    changed(diff, "port", have.port, s.port ?? null);
    changed(diff, "domain", have.domain, s.domain ?? null);
    changed(diff, "username", have.username, s.username ?? null);
    changed(diff, "project", have.project, s.project ?? null);
    changed(diff, "version", have.version, s.version ?? null);
    changed(diff, "environment", have.environment, s.environment ?? null);
    changed(diff, "dbName", have.dbName, s.dbName ?? null);
    changed(diff, "owner", have.managedBy, s.owner ?? null);
    changed(diff, "remark", have.remark, s.remark ?? null);
    changed(diff, "healthUrl", have.healthUrl, s.healthUrl ?? null);
    changed(diff, "role", have.role, s.role ?? null);
    changed(diff, "status", have.status, s.status);
    if (s.server === null || s.server === undefined) {
      changed(diff, "server", have.serverIp, null);
    } else {
      const wantIp = ctx.world.servers.get(iacKeys.server(s.server))?.ip ?? null;
      changed(diff, "server", have.serverIp, wantIp);
    }
    const tagSet = [...(s.tags ?? [])].sort();
    if (JSON.stringify(have.tags) !== JSON.stringify(tagSet)) diff.tags = { from: have.tags, to: tagSet };

    if (unresolved.length > 0) {
      ops.push({ kind: "service", key, plan: "skip", rowId: existing.id, reason: [...new Set(unresolved)].join("; ") });
      continue;
    }
    const n = Object.keys(diff).length;
    ops.push(n > 0 ? { kind: "service", key, plan: "update", rowId: existing.id, diff } : { kind: "service", key, plan: "no-op", rowId: existing.id });
  }
  ops.push(...leftovers("service", ctx.world.managed.service, seen, ctx.pruneEnabled));
  return ops;
}

// ─── Maintenance windows ─────────────────────────────────────────────────────

function planWindows(ctx: Ctx): PlanOp[] {
  const ops: PlanOp[] = [];
  const seen = new Set<string>();
  for (const w of ctx.doc.maintenanceWindows) {
    const key = iacKeys.window(w.name);
    seen.add(key);
    const existing = ctx.world.windows.get(w.name);

    const unresolved = windowProblems(w, ctx);
    if (unresolved.length > 0) {
      ops.push({ kind: "maintenanceWindow", key, plan: "skip", rowId: existing?.id, reason: [...new Set(unresolved)].join("; ") });
      continue;
    }

    if (!existing) {
      ops.push({ kind: "maintenanceWindow", key, plan: "create" });
      continue;
    }

    const diff: Record<string, DiffField> = {};
    changed(diff, "description", existing.description, w.description ?? null);
    changed(diff, "kind", existing.kind, w.kind);
    changed(diff, "recurrence", existing.recurrence, w.recurrence ?? null);
    changed(diff, "timezone", existing.timezone, w.timezone);
    changed(diff, "durationMinutes", existing.durationMinutes, w.durationMinutes);
    changed(diff, "startsAt", existing.startsAt, safeDate(w.startsAt));
    changed(diff, "endsAt", existing.endsAt, w.endsAt ? safeDate(w.endsAt) : null);
    changed(diff, "scope", existing.scope, w.scope);
    changed(diff, "suppressAlerts", existing.suppressAlerts, w.suppressAlerts);
    changed(diff, "suppressDependents", existing.suppressDependents, w.suppressDependents);
    changed(diff, "showOnStatusPages", existing.showOnStatusPages, w.showOnStatusPages);
    changed(diff, "enabled", existing.enabled, w.enabled);
    const wantTargets = targetIds(w, ctx);
    const haveTargets = [...existing.targets].map((t) => `${t.kind}:${t.targetId}`).sort();
    if (JSON.stringify(haveTargets) !== JSON.stringify([...wantTargets].sort())) {
      diff.targets = { from: haveTargets, to: [...wantTargets].sort() };
    }
    const n = Object.keys(diff).length;
    ops.push(n > 0 ? { kind: "maintenanceWindow", key, plan: "update", rowId: existing.id, diff } : { kind: "maintenanceWindow", key, plan: "no-op", rowId: existing.id });
  }
  ops.push(...leftovers("maintenanceWindow", ctx.world.managed.maintenanceWindow, seen, ctx.pruneEnabled));
  return ops;
}

function safeDate(s: string): Date | null {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function windowProblems(w: RackmapDocument["maintenanceWindows"][number], ctx: Ctx): string[] {
  const problems: string[] = [];
  const targets = w.targets ?? [];
  if (w.scope !== "all" && targets.length === 0) problems.push(`scope "${w.scope}" needs at least one target`);
  if (w.scope !== "all") {
    for (const t of targets) {
      if (w.scope === "server") {
        if (!ctx.virtualServer.has(iacKeys.server(t))) {
          const row = ctx.world.servers.get(iacKeys.server(t));
          if (!row || row.deletedAt) problems.push(missingReason("server", t));
        }
      }
      if (w.scope === "service") {
        if (!ctx.virtualService.has(iacKeys.service(t))) {
          const row = ctx.world.services.get(iacKeys.service(t));
          if (!row || row.deletedAt) problems.push(missingReason("service", t));
        }
      }
      if (w.scope === "tag" && !hasOrWill(ctx.world.tagNames, ctx.virtualTagn, t)) problems.push(missingReason("tag", t));
    }
  }
  if (w.kind === "one_off" && !w.endsAt) problems.push("a one_off window needs an endsAt");
  if (w.kind === "recurring" && !w.recurrence) problems.push("a recurring window needs a recurrence schedule");
  if (!safeDate(w.startsAt)) problems.push(`startsAt "${w.startsAt}" is not a date RFC 3339 understands`);
  if (w.endsAt && !safeDate(w.endsAt)) problems.push(`endsAt "${w.endsAt}" is not a date RFC 3339 understands`);
  return problems;
}

/** `kind:id` strings for the window's targets, resolved through the world. */
function targetIds(w: RackmapDocument["maintenanceWindows"][number], ctx: Ctx): string[] {
  if (w.scope === "all") return [];
  return (w.targets ?? []).map((t) => {
    if (w.scope === "server") return `server:${ctx.world.servers.get(iacKeys.server(t))?.id ?? "?"}`;
    if (w.scope === "service") return `service:${ctx.world.services.get(iacKeys.service(t))?.id ?? "?"}`;
    return `tag:${ctx.world.tagNames.get(t)?.id ?? "?"}`;
  });
}

/** Compact DTO for the API response. */
export function toPlanItemDto(op: PlanOp): IacPlanItem {
  return { kind: op.kind, key: op.key, plan: op.plan, diff: op.diff ?? null, reason: op.reason ?? null };
}
