import * as XLSX from "xlsx";
import { assertCanAddServer, getLicenseStatus } from "../../services/license.service.js";
import { prisma } from "../../db.js";
import type { Prisma } from "@prisma/client";
import { encryptSecret } from "../../lib/crypto.js";
import { writeAudit, type AuditCtx } from "../../lib/audit.js";
import { validatePlacement } from "../racks/rack.service.js";

interface ColMapping {
  hostname?: string;
  ip?: string;
  username?: string;
  password?: string;
  sshPort?: string;
  cpu?: string;
  ram?: string;
  gpuCount?: string;
  remark?: string;
  domain?: string;
  environment?: string;
  cloudProvider?: string;
  gpuType?: string;
  allocatedTo?: string;
  location?: string;
  serverType?: string;
  rack?: string;
  rackUnitStart?: string;
  rackSize?: string;
  rackFace?: string;
}

interface ImportRowResult {
  row: number;
  hostname: string;
  status: "ok" | "error" | "skip";
  message?: string;
}

interface ImportResult {
  total: number;
  created: number;
  skipped: number;
  errors: ImportRowResult[];
}

// Auto-create lookup by name, return id (or null if name blank).
// MSP: with a tenant set, the lookup namespace is the tenant's own — an
// import never resolves (or extends) another client's location.
interface NameLookupModel<T> {
  findFirst: (q: { where: { name: string; tenantId?: number } }) => Promise<T | null>;
  create: (q: { data: { name: string; tenantId?: number }; select: { id: true } }) => Promise<{ id: number }>;
}

async function resolveOrCreate<T extends { id: number }>(
  model: NameLookupModel<T>,
  name: string | null | undefined,
  tenantId: number | null = null,
): Promise<number | null> {
  if (!name?.trim()) return null;
  const clean = name.trim();
  const tf = tenantId !== null ? { tenantId } : {};
  const existing = await model.findFirst({ where: { name: clean, ...tf } });
  if (existing) return existing.id;
  const created = await model.create({ data: { name: clean, ...tf }, select: { id: true } });
  return created.id;
}

export async function importServers(
  buffer: Buffer,
  mimeType: string,
  mapping: ColMapping,
  dryRun: boolean,
  ctx: AuditCtx,
  tenantId: number | null = null,
): Promise<ImportResult> {
  const wb = XLSX.read(buffer, { type: "buffer" });
  const ws = wb.Sheets[wb.SheetNames[0] ?? ""];
  if (!ws) throw new Error("No worksheet found in file");

  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: null });

  const result: ImportResult = { total: rows.length, created: 0, skipped: 0, errors: [] };

  // The licence cap normally lives inside `createServer` (server.service.ts),
  // which this loop cannot use: it inserts in its own transaction with its own
  // tenant and lookup resolution. Resolved once here because `getLicenseStatus`
  // costs two queries, and the unlimited case (-1) then needs no per-row check at
  // all on a 500-row sheet. Checked per row rather than up front because rows that
  // turn out to be duplicates are skipped and must not consume headroom.
  const licenceMaxServers = (await getLicenseStatus()).maxServers;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Record<string, unknown>;
    const rowNum = i + 2; // 1-indexed + header row

    const hostname = mapping.hostname ? String(row[mapping.hostname] ?? "").trim() : "";
    const ip = mapping.ip ? String(row[mapping.ip] ?? "").trim() : "";

    if (!hostname || !ip) {
      result.errors.push({ row: rowNum, hostname: hostname || "(blank)", status: "error", message: "hostname and ip are required" });
      continue;
    }

    // Check for duplicate hostname (per tenant when MSP is on)
    const existing = await prisma.server.findFirst({ where: { hostname, ...(tenantId !== null ? { tenantId } : {}) } });
    if (existing) {
      result.skipped++;
      result.errors.push({ row: rowNum, hostname, status: "skip", message: "hostname already exists" });
      continue;
    }

    try {
      const sshPortRaw = mapping.sshPort ? Number(row[mapping.sshPort]) : NaN;
      const sshPort = Number.isFinite(sshPortRaw) && sshPortRaw > 0 ? sshPortRaw : 22;

      const username = mapping.username ? String(row[mapping.username] ?? "").trim() : "";
      const password = mapping.password ? String(row[mapping.password] ?? "").trim() || null : null;
      const cpu = mapping.cpu ? String(row[mapping.cpu] ?? "").trim() || null : null;
      const ram = mapping.ram ? String(row[mapping.ram] ?? "").trim() || null : null;
      const gpuCountRaw = mapping.gpuCount ? Number(row[mapping.gpuCount]) : NaN;
      const gpuCount = Number.isFinite(gpuCountRaw) ? gpuCountRaw : null;
      const remark = mapping.remark ? String(row[mapping.remark] ?? "").trim() || null : null;

      const domain = mapping.domain ? String(row[mapping.domain] ?? "").trim() : null;
      const environmentRaw = mapping.environment ? String(row[mapping.environment] ?? "").trim().toLowerCase() : null;
      const environment = environmentRaw === "cloud" ? "cloud" : "on-premise";
      const cloudProviderName = mapping.cloudProvider ? String(row[mapping.cloudProvider] ?? "").trim() : null;
      const gpuTypeName = mapping.gpuType ? String(row[mapping.gpuType] ?? "").trim() : null;
      const allocatedToName = mapping.allocatedTo ? String(row[mapping.allocatedTo] ?? "").trim() : null;
      const locationName = mapping.location ? String(row[mapping.location] ?? "").trim() : null;
      const serverTypeName = mapping.serverType ? String(row[mapping.serverType] ?? "").trim() : null;

      // ── T2-12 rack placement columns (all optional) ──
      // Unlike lookups, a missing rack is an ERROR, not an auto-create: a rack
      // carries a height, and inventing one at the default 42U from a typo in a
      // spreadsheet would silently mis-shelving devices.
      const rackName = mapping.rack ? String(row[mapping.rack] ?? "").trim() : "";
      const rackUnitRaw = mapping.rackUnitStart ? String(row[mapping.rackUnitStart] ?? "").trim() : "";
      const rackSizeRaw = mapping.rackSize ? String(row[mapping.rackSize] ?? "").trim() : "";
      const rackFaceRaw = mapping.rackFace ? String(row[mapping.rackFace] ?? "").trim().toLowerCase() : "";
      let rackPlacement: { rackUnitStart: number | null; rackSize: number; rackFace: "front" | "back" | "both" } | null = null;
      if (rackName) {
        const unit = rackUnitRaw ? Number(rackUnitRaw) : null;
        if (unit !== null && (!Number.isInteger(unit) || unit < 1)) {
          throw new Error(`Rack Start U "${rackUnitRaw}" is not a positive integer`);
        }
        const size = rackSizeRaw ? Number(rackSizeRaw) : 1;
        if (!Number.isInteger(size) || size < 1) throw new Error(`Rack Size "${rackSizeRaw}" is not a positive integer`);
        const face = (rackFaceRaw || "front") as "front" | "back" | "both";
        if (!["front", "back", "both"].includes(face)) throw new Error(`Rack Face "${rackFaceRaw}" must be front, back or both`);
        rackPlacement = { rackUnitStart: unit, rackSize: size, rackFace: face };
      } else if (rackUnitRaw || rackSizeRaw || rackFaceRaw) {
        throw new Error("rack placement columns need a rack name");
      }

      let rackId: number | null = null;
      if (rackName && rackPlacement) {
        // Racks are unique per location. Resolve the row's location by NAME
        // (findFirst — never auto-create here) so the same lookup works in a
        // dry run, where the create path's resolveOrCreate has not run yet.
        const rowLocation = locationName
          ? await prisma.location.findFirst({ where: { name: locationName, ...(tenantId !== null ? { tenantId } : {}) } })
          : null;
        const rackTenant = tenantId !== null ? { tenantId } : {};
        const rack = rowLocation
          ? await prisma.rack.findFirst({ where: { name: rackName, locationId: rowLocation.id, ...rackTenant } })
          : await prisma.rack.findFirst({ where: { name: rackName, ...rackTenant } });
        if (!rack) throw new Error(`Rack "${rackName}" not found${rowLocation ? " in this location" : ""}`);
        await validatePlacement({ rackId: rack.id, ...rackPlacement, locationId: rack.locationId });
        rackId = rack.id;
      }

      if (!dryRun) {
        if (licenceMaxServers !== -1) await assertCanAddServer();

        const [cloudProviderId, gpuTypeId, allocatedToId, locationId, serverTypeId] = await Promise.all([
          resolveOrCreate(prisma.cloudProvider, cloudProviderName),
          resolveOrCreate(prisma.gpuType, gpuTypeName),
          resolveOrCreate(prisma.allocatedTo, allocatedToName),
          resolveOrCreate(prisma.location, locationName, tenantId),
          resolveOrCreate(prisma.serverType, serverTypeName),
        ]);

        await prisma.$transaction(async (tx) => {
          const s = await tx.server.create({
            data: {
              hostname,
              ip,
              username: username || "root",
              // No lazy re-encryption here, deliberately. This loop only ever inserts: a row
              // whose hostname already exists is skipped above, so there is no stored blob to
              // upgrade, and what is written is already the current envelope. Calling the
              // upgrade helper would add a second ~27ms scrypt derivation per row on top of
              // the one encryptSecret already pays, for a guaranteed null.
              passwordEnc: password ? encryptSecret(password) : null,
              sshPort,
              cpu,
              ram,
              gpuCount,
              remark,
              domain,
              environment,
              cloudProviderId,
              gpuTypeId,
              allocatedToId,
              locationId,
              serverTypeId,
              ...(tenantId !== null ? { tenantId } : {}),
              ...(rackId !== null && rackPlacement
                ? { rackId, rackUnitStart: rackPlacement.rackUnitStart, rackSize: rackPlacement.rackSize, rackFace: rackPlacement.rackFace }
                : {}),
            },
          });
          await tx.auditLog.create({
            data: {
              category: "data",
              action: "server.import",
              entity: "server",
              entityId: String(s.id),
              actorId: ctx.actorId ?? null,
              actorEmail: ctx.actorEmail ?? null,
              afterJson: JSON.stringify({ hostname, ip, sshPort }),
              ip: ctx.ip ?? null,
            },
          });
        });
      }

      result.created++;
      result.errors.push({ row: rowNum, hostname, status: "ok" });
    } catch (err: unknown) {
      result.errors.push({ row: rowNum, hostname, status: "error", message: (err as Error).message });
    }
  }

  return result;
}

/**
 * The WHERE clause behind every server extract (xlsx export, JSON export, and
 * since T2-5 the scheduled asset-inventory report). Extracted so a report cannot
 * drift from what the "Export" button produced: one list of supported filters,
 * one predicate, three consumers.
 */
export function serverExportWhere(filters: Record<string, string | undefined>): Prisma.ServerWhereInput {
  return {
    deletedAt: null,
    ...(filters.q ? {
      OR: [
        { hostname: { contains: filters.q, mode: "insensitive" as const } },
        { ip: { contains: filters.q, mode: "insensitive" as const } },
        { domain: { contains: filters.q, mode: "insensitive" as const } },
        { username: { contains: filters.q, mode: "insensitive" as const } },
        { remark: { contains: filters.q, mode: "insensitive" as const } },
        { networkType: { name: { contains: filters.q, mode: "insensitive" as const } } },
        { allocatedTo: { name: { contains: filters.q, mode: "insensitive" as const } } },
        { location: { name: { contains: filters.q, mode: "insensitive" as const } } },
      ],
    } : {}),
    ...(filters.cloudProviderId ? { cloudProviderId: Number(filters.cloudProviderId) } : {}),
    ...(filters.locationId ? { locationId: Number(filters.locationId) } : {}),
    ...(filters.gpuTypeId ? { gpuTypeId: Number(filters.gpuTypeId) } : {}),
    ...(filters.allocatedToId ? { allocatedToId: Number(filters.allocatedToId) } : {}),
    ...(filters.serverTypeId ? { serverTypeId: Number(filters.serverTypeId) } : {}),
    ...(filters.status ? { lastStatus: filters.status } : {}),
    // Added for the T2-5 asset-inventory report, which scopes by environment.
    // Additive: no existing caller passes it, so no existing export changes.
    ...(filters.environment ? { environment: filters.environment } : {}),
    // MSP: an export only ever ships the active tenant's inventory.
    ...(filters.tenantId ? { tenantId: Number(filters.tenantId) } : {}),
  };
}

export async function exportServers(filters: Record<string, string | undefined>): Promise<Buffer> {
  const where = serverExportWhere(filters);

  const servers = await prisma.server.findMany({
    where,
    orderBy: { id: "asc" },
    select: {
      id: true,
      hostname: true,
      ip: true,
      sshPort: true,
      username: true,
      cpu: true,
      ram: true,
      disk: true,
      osType: true,
      gpuCount: true,
      remark: true,
      lastStatus: true,
      lastCheckedAt: true,
      lastLatencyMs: true,
      domain: true,
      environment: true,
      cloudProvider: { select: { name: true } },
      gpuType: { select: { name: true } },
      allocatedTo: { select: { name: true } },
      location: { select: { name: true } },
      networkType: { select: { name: true } },
      serverType: { select: { name: true } },
      rack: { select: { name: true } },
      rackUnitStart: true,
      rackSize: true,
      rackFace: true,
      tags: { select: { tag: { select: { name: true } } } },
    },
  });

  const rows = servers.map((s) => ({
    "SR N": s.id,
    DOMAIN: s.domain ?? "",
    ENVIRONMENT: s.environment ?? "",
    "CLOUD PROVIDER": s.cloudProvider?.name ?? "",
    HOSTNAME: s.hostname,
    SERVER_IP: s.ip,
    SSH_PORT: s.sshPort,
    USER: s.username,
    CPU: s.cpu ?? "",
    RAM: s.ram ?? "",
    "GPU TYPE": s.gpuType?.name ?? "",
    "GPU COUNT": s.gpuCount ?? "",
    "ALLOCATED TO": s.allocatedTo?.name ?? "",
    NETWORK: s.networkType?.name ?? "",
    LOCATION: s.location?.name ?? "",
    "SERVER TYPE": s.serverType?.name ?? "",
    RACK: s.rack?.name ?? "",
    RACK_UNIT_START: s.rack?.name ? s.rackUnitStart ?? "" : "",
    RACK_SIZE_U: s.rack?.name ? s.rackSize : "",
    RACK_FACE: s.rack?.name ? s.rackFace : "",
    TAGS: s.tags.map((t) => t.tag.name).join(", "),
    STATUS: s.lastStatus ?? "",
    "LAST CHECKED": s.lastCheckedAt?.toISOString() ?? "",
    "LATENCY MS": s.lastLatencyMs ?? "",
    REMARK: s.remark ?? "",
  }));

  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Servers");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return buf;
}

export async function exportServersJson(filters: Record<string, string | undefined>): Promise<string> {
  const where = {
    deletedAt: null,
    ...(filters.q ? {
      OR: [
        { hostname: { contains: filters.q } },
        { ip: { contains: filters.q } },
        { domain: { contains: filters.q } },
        { username: { contains: filters.q } },
        { remark: { contains: filters.q } },
        { networkType: { name: { contains: filters.q } } },
        { allocatedTo: { name: { contains: filters.q } } },
        { location: { name: { contains: filters.q } } },
      ],
    } : {}),
    ...(filters.cloudProviderId ? { cloudProviderId: Number(filters.cloudProviderId) } : {}),
    ...(filters.locationId ? { locationId: Number(filters.locationId) } : {}),
    ...(filters.gpuTypeId ? { gpuTypeId: Number(filters.gpuTypeId) } : {}),
    ...(filters.allocatedToId ? { allocatedToId: Number(filters.allocatedToId) } : {}),
    ...(filters.serverTypeId ? { serverTypeId: Number(filters.serverTypeId) } : {}),
    ...(filters.status ? { lastStatus: filters.status } : {}),
    ...(filters.tenantId ? { tenantId: Number(filters.tenantId) } : {}),
  };

  const servers = await prisma.server.findMany({
    where,
    orderBy: { id: "asc" },
    select: {
      id: true, hostname: true, ip: true, sshPort: true, username: true,
      cpu: true, ram: true, disk: true, osType: true, gpuCount: true, remark: true,
      lastStatus: true, lastCheckedAt: true, lastLatencyMs: true,
      domain: true, environment: true,
      cloudProvider: { select: { name: true } },
      gpuType: { select: { name: true } },
      allocatedTo: { select: { name: true } },
      location: { select: { name: true } },
      networkType: { select: { name: true } },
      serverType: { select: { name: true } },
      rack: { select: { name: true } },
      rackUnitStart: true,
      rackSize: true,
      rackFace: true,
      tags: { select: { tag: { select: { name: true } } } },
    },
  });

  return JSON.stringify(servers.map((s) => ({
    id: s.id, hostname: s.hostname, ip: s.ip, sshPort: s.sshPort, username: s.username,
    domain: s.domain, environment: s.environment,
    cloudProvider: s.cloudProvider?.name ?? null,
    gpuType: s.gpuType?.name ?? null, gpuCount: s.gpuCount,
    allocatedTo: s.allocatedTo?.name ?? null,
    networkType: s.networkType?.name ?? null,
    location: s.location?.name ?? null,
    serverType: s.serverType?.name ?? null,
    rack: s.rack?.name ?? null, rackUnitStart: s.rackUnitStart, rackSize: s.rackSize, rackFace: s.rackFace,
    cpu: s.cpu, ram: s.ram,
    tags: s.tags.map((t) => t.tag.name),
    status: s.lastStatus,
    lastCheckedAt: s.lastCheckedAt?.toISOString() ?? null,
    latencyMs: s.lastLatencyMs,
    remark: s.remark,
  })), null, 2);
}
