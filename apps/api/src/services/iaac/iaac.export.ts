import { prisma } from "../../db.js";
import { stringifyRackmap, type YamlValue } from "../../lib/rackmap-file.js";
import type { IacExportQuery } from "@inv/shared";

/**
 * Deterministic `rackmap.yaml` export (T4-IaC).
 *
 * The guarantee this module exists for: `export → edit → plan → apply` is a
 * no-op, and `export → export` is BYTE-IDENTICAL. That is what makes the file
 * committable to Git and `git diff` the review UI for inventory changes.
 * Enforcing it:
 *
 *  - deterministic ORDER everywhere (name, then key) — never an accidental
 *    `findMany` without orderBy, which is Postgres mood;
 *  - fixed field order per object, written explicitly below (the serializer
 *    preserves insertion order);
 *  - secrets are structurally absent: password columns are never selected;
 *  - NULL/empty values are OMITTED (the schema treats omission only as
 *    "default" for fields that have one, and the plan diffs nullish==null,
 *    so omission round-trips); lists are written even when empty because an
 *    empty list is a DECLARATION (tags: [] means "no tags");
 *  - a placement (rack) is only written when the server actually has one, and
 *    the rack reference is `name@location` — but the SERVER's location name
 *    must be written alongside it or the reference cannot resolve.
 *
 * Filters: `location` narrows servers+racks; `tag` narrows servers+services.
 * Parents referenced by what survives a filter are pulled back in, so an
 * export is ALWAYS a self-consistent document: every name it refers to, it
 * also declares (this is why tags/locations appear even when filtered out —
 * a file naming a tag it never declares would fail its own plan).
 */

interface ServerRow {
  hostname: string;
  ip: string;
  username: string;
  sshPort: number;
  domain: string | null;
  environment: string | null;
  purpose: string | null;
  remark: string | null;
  osType: string | null;
  disk: string | null;
  cpu: string | null;
  ram: string | null;
  gpuCount: number | null;
  allocatedTo: { name: string } | null;
  serverType: { name: string } | null;
  networkType: { name: string } | null;
  cloudProvider: { name: string } | null;
  gpuType: { name: string } | null;
  location: { name: string } | null;
  rack: { name: string; location: { name: string } } | null;
  rackUnitStart: number | null;
  rackSize: number;
  rackFace: string;
  tags: { tag: { name: string } }[];
}

interface ServiceRow {
  serviceName: string;
  serviceType: string | null;
  serverIp: string | null;
  port: string | null;
  domain: string | null;
  username: string | null;
  project: string | null;
  version: string | null;
  environment: string | null;
  dbName: string | null;
  managedBy: string | null;
  remark: string | null;
  healthUrl: string | null;
  role: string | null;
  status: string | null;
  tags: { tag: { name: string } }[];
}

function put(o: Record<string, YamlValue>, k: string, v: YamlValue | undefined | null): void {
  if (v === undefined || v === null || v === "") return;
  o[k] = v;
}

/** Server field order matches packages/shared/schemas/iaac.ts IacServerSchema. */
function serverToYaml(s: ServerRow): Record<string, YamlValue> {
  const o: Record<string, YamlValue> = { hostname: s.hostname, ip: s.ip };
  put(o, "username", s.username);
  if (s.sshPort !== 22) o.sshPort = s.sshPort;
  put(o, "domain", s.domain);
  if (s.environment && s.environment !== "on-premise") o.environment = s.environment;
  put(o, "purpose", s.purpose);
  put(o, "remark", s.remark);
  put(o, "osType", s.osType);
  put(o, "disk", s.disk);
  put(o, "cpu", s.cpu);
  put(o, "ram", s.ram);
  if (s.gpuCount !== null) o.gpuCount = s.gpuCount;
  put(o, "location", s.location?.name ?? null);
  // Placement only exists WITH its location; write both or neither.
  if (s.rack && s.location && s.rack.location.name === s.location.name) {
    o.rack = s.rack.name;
    if (s.rackUnitStart !== null) o.rackUnitStart = s.rackUnitStart;
    if (s.rackSize !== 1) o.rackSize = s.rackSize;
    if (s.rackFace !== "front") o.rackFace = s.rackFace;
  }
  put(o, "allocatedTo", s.allocatedTo?.name ?? null);
  put(o, "serverType", s.serverType?.name ?? null);
  put(o, "networkType", s.networkType?.name ?? null);
  put(o, "cloudProvider", s.cloudProvider?.name ?? null);
  put(o, "gpuType", s.gpuType?.name ?? null);
  o.tags = [...new Set(s.tags.map((t) => t.tag.name))].sort();
  return o;
}

/** Service field order matches IacServiceSchema. */
function serviceToYaml(s: ServiceRow, serverNameByIp: Map<string, string>): Record<string, YamlValue> {
  const o: Record<string, YamlValue> = { serviceName: s.serviceName };
  put(o, "serviceType", s.serviceType);
  if (s.serverIp) {
    const host = serverNameByIp.get(s.serverIp);
    if (host) o.server = host; // an IP with no named host cannot be declared
  }
  put(o, "port", s.port);
  put(o, "domain", s.domain);
  put(o, "username", s.username);
  put(o, "project", s.project);
  put(o, "version", s.version);
  put(o, "environment", s.environment);
  put(o, "dbName", s.dbName);
  put(o, "owner", s.managedBy);
  put(o, "remark", s.remark);
  put(o, "healthUrl", s.healthUrl);
  put(o, "role", s.role);
  if (s.status && s.status !== "working") o.status = s.status;
  o.tags = [...new Set(s.tags.map((t) => t.tag.name))].sort();
  return o;
}

export async function exportRackmap(query: IacExportQuery): Promise<string> {
  const tagFilter = query.tag ?? null;
  const locationFilter = query.location ?? null;

  const serverWhere: Record<string, unknown> = { deletedAt: null };
  if (locationFilter) serverWhere.location = { name: locationFilter };
  if (tagFilter) serverWhere.tags = { some: { tag: { name: tagFilter } } };

  const serviceWhere: Record<string, unknown> = { deletedAt: null };
  if (tagFilter) serviceWhere.tags = { some: { tag: { name: tagFilter } } };

  const [servers, services, racks, windows] = await Promise.all([
    prisma.server.findMany({
      where: serverWhere as never,
      orderBy: { hostname: "asc" },
      select: {
        hostname: true, ip: true, username: true, sshPort: true, domain: true, environment: true,
        purpose: true, remark: true, osType: true, disk: true, cpu: true, ram: true, gpuCount: true,
        allocatedTo: { select: { name: true } },
        serverType: { select: { name: true } },
        networkType: { select: { name: true } },
        cloudProvider: { select: { name: true } },
        gpuType: { select: { name: true } },
        location: { select: { name: true } },
        rack: { select: { name: true, location: { select: { name: true } } } },
        rackUnitStart: true, rackSize: true, rackFace: true,
        tags: { select: { tag: { select: { name: true } } } },
      },
    }),
    prisma.service.findMany({
      where: serviceWhere as never,
      orderBy: { serviceName: "asc" },
      select: {
        serviceName: true, serviceType: true, serverIp: true, port: true, domain: true, username: true,
        project: true, version: true, environment: true, dbName: true, managedBy: true, remark: true,
        healthUrl: true, role: true, status: true,
        tags: { select: { tag: { select: { name: true } } } },
      },
    }),
    prisma.rack.findMany({
      where: locationFilter ? { location: { name: locationFilter } } : {},
      orderBy: [{ location: { name: "asc" } }, { name: "asc" }],
      select: {
        name: true, code: true, heightU: true, depthMm: true, notes: true,
        location: { select: { name: true } },
      },
    }),
    prisma.maintenanceWindow.findMany({
      orderBy: { name: "asc" },
      select: {
        name: true, description: true, kind: true, recurrence: true, timezone: true,
        durationMinutes: true, startsAt: true, endsAt: true, scope: true,
        suppressAlerts: true, suppressDependents: true, showOnStatusPages: true, enabled: true,
        targets: { select: { kind: true, targetId: true } },
      },
    }),
  ]);

  // ── servers/services by filter; racks by location filter ──────────────────
  const serverNameByIp = new Map<string, string>();
  for (const s of servers) if (!serverNameByIp.has(s.ip)) serverNameByIp.set(s.ip, s.hostname);

  // Referenced-parent closure: names the document SAYS must exist.
  const tagNames = new Set<string>();
  const locationNames = new Set<string>();
  const rackNames = new Set<string>(); // "name@location"
  const wantedNames = { tags: tagNames, locations: locationNames, racks: rackNames };

  const serverList = servers.map((s) => {
    for (const t of s.tags) tagNames.add(t.tag.name);
    if (s.location) locationNames.add(s.location.name);
    if (s.rack && s.location) rackNames.add(`${s.rack.name}@${s.location.name}`);
    return serverToYaml(s);
  });

  const serviceList = services.map((s) => {
    for (const t of s.tags) tagNames.add(t.tag.name);
    return serviceToYaml(s, serverNameByIp);
  });

  const rackList = racks
    .filter((r) => rackNames.has(`${r.name}@${r.location.name}`) || !tagFilter)
    .map((r) => {
      locationNames.add(r.location.name);
      const o: Record<string, YamlValue> = { name: r.name, location: r.location.name };
      put(o, "code", r.code);
      if (r.heightU !== 42) o.heightU = r.heightU;
      put(o, "depthMm", r.depthMm);
      put(o, "notes", r.notes);
      return o;
    });

  // Tags and locations are declared for everything the file references, even
  // if the filter excluded them from direct export — else the document cannot
  // resolve its own names.
  const allTags = await prisma.tag.findMany({ orderBy: { name: "asc" }, select: { name: true, color: true } });
  const tagList = allTags
    .filter((t) => !query.tag || tagNames.has(t.name) || t.name === query.tag)
    .map((t) => {
      tagNames.add(t.name);
      const o: Record<string, YamlValue> = { name: t.name };
      put(o, "color", t.color);
      return o;
    });

  const allLocations = await prisma.location.findMany({ orderBy: { name: "asc" }, select: { name: true } });
  // No filter → every location. With a filter → exactly the ones the surviving
  // rows reference, so the file never declares sites it says nothing about.
  const locationList = allLocations
    .filter((l) => (!locationFilter && !tagFilter) || locationNames.has(l.name))
    .map((l) => ({ name: l.name }));

  // Windows: exported whole (they are small); targets map back to names.
  //
  // `deletedAt: null` on servers and services: the loop below promises that
  // "a window pointing at a deleted row is exported without that target", but a
  // soft-deleted row is still a row, so without the filter its hostname was
  // resolved and written into the file anyway — and re-applying that plan would
  // re-point a maintenance window at a host the operator had decommissioned.
  const [targetServers, targetServices, targetTags] = await Promise.all([
    prisma.server.findMany({ where: { deletedAt: null }, select: { id: true, hostname: true } }),
    prisma.service.findMany({ where: { deletedAt: null }, select: { id: true, serviceName: true } }),
    prisma.tag.findMany({ select: { id: true, name: true } }),
  ]);
  const serverNameById = new Map(targetServers.map((s) => [s.id, s.hostname]));
  const serviceNameById = new Map(targetServices.map((s) => [s.id, s.serviceName]));
  const tagNameById = new Map(targetTags.map((t) => [t.id, t.name]));

  const windowList: Record<string, YamlValue>[] = [];
  for (const w of windows) {
    const o: Record<string, YamlValue> = { name: w.name };
    put(o, "description", w.description);
    if (w.kind !== "one_off") o.kind = w.kind;
    put(o, "recurrence", w.recurrence);
    if (w.timezone !== "UTC") o.timezone = w.timezone;
    if (w.durationMinutes !== 60) o.durationMinutes = w.durationMinutes;
    o.startsAt = w.startsAt.toISOString();
    if (w.endsAt) o.endsAt = w.endsAt.toISOString();
    if (w.scope !== "server") o.scope = w.scope;
    if (w.scope !== "all") {
      const names: string[] = [];
      for (const t of w.targets) {
        // unknown ids stay OUT of the file rather than inventing names. A
        // window pointing at a deleted row is exported without that target —
        // the operator notices because the plan says the scope needs a target.
        const n = t.kind === "server" ? serverNameById.get(t.targetId)
          : t.kind === "service" ? serviceNameById.get(t.targetId)
          : tagNameById.get(t.targetId);
        if (n) {
          names.push(n);
          if (t.kind === "tag") wantedNames.tags.add(n);
        }
      }
      o.targets = names.sort();
    }
    if (!w.suppressAlerts) o.suppressAlerts = w.suppressAlerts;
    if (!w.suppressDependents) o.suppressDependents = w.suppressDependents;
    if (!w.showOnStatusPages) o.showOnStatusPages = w.showOnStatusPages;
    if (!w.enabled) o.enabled = w.enabled;
    windowList.push(o);
  }

  const doc: Record<string, YamlValue> = {
    version: 1,
    tags: tagList,
    locations: locationList,
    racks: rackList,
    servers: serverList,
    services: serviceList,
    maintenanceWindows: windowList,
  };
  return stringifyRackmap(doc);
}
