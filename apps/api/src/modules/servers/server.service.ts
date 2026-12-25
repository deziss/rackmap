import { runCheck } from "../../services/status.service.js";
import { prisma } from "../../db.js";
import { isMspEnabled } from "../../lib/tenant.js";
import { assertCanAddServer } from "../../services/license.service.js";
import { encryptSecret, decryptSecret } from "../../lib/crypto.js";
import {
  encryptPasswordWithVault,
  decryptPasswordWithVault,
  reencryptPasswordForStorage,
} from "../../services/vault.service.js";
import { notFound, conflict, validationError } from "../../lib/errors.js";
import { writeAudit, redact, type AuditCtx } from "../../lib/audit.js";
import { validatePlacement } from "../racks/rack.service.js";
import { closeFileSshPool } from "../../lib/files/ssh-pool.js";
import type { ServerCreateInput, ServerUpdateInput, ServerListQuery, ServerDto } from "@inv/shared";

// Single shared select — passwordEnc NEVER included
export const serverSelect = {
  id: true,
  hostname: true,
  ip: true,
  username: true,
  passwordEnc: true, // only to derive hasPassword; stripped before returning
  sshPort: true,
  cpu: true,
  ram: true,
  gpuCount: true,
  remark: true,
  domain: true,
  environment: true,
  cloudProvider: { select: { id: true, name: true } },
  gpuType: { select: { id: true, name: true } },
  allocatedTo: { select: { id: true, name: true } },
  location: { select: { id: true, name: true } },
  serverType: { select: { id: true, name: true } },
  networkType: { select: { id: true, name: true } },
  rack: { select: { id: true, name: true, code: true } },
  rackUnitStart: true,
  rackSize: true,
  rackFace: true,
  // T2-2: enough for the detail page to decide whether to show the
  // out-of-band card. The credential's username is deliberately NOT selected —
  // a server payload must not leak which login opens the chassis. The id and
  // password are only ever used by modules/bmc.
  bmcAddress: true,
  bmcCredential: { select: { id: true, name: true, provider: true } },
  tags: { select: { tag: { select: { id: true, name: true, color: true } } } },
  lastStatus: true,
  lastCheckedAt: true,
  lastLatencyMs: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
  updatedByEmail: true,
  osType: true,
  disk: true,
  isPrivateIp: true,
  purpose: true,
  createdBy: true,
  backupScript: true,
  backupDestination: true,
  backupSchedule: true,
  backupDurability: true,
  backupDataType: true,
} as const;

/** Strip passwordEnc and add hasPassword. */
function toDto(raw: { passwordEnc: string | null; tags: { tag: { id: number; name: string; color: string | null } }[]; [key: string]: unknown }): ServerDto & { hardwareInfo?: any } {
  const { passwordEnc, tags, ...rest } = raw;
  let hardwareInfo: any = null;
  if (raw.cpu || raw.ram || raw.osType || (raw as any).disk) {
    const cpuParts = String(raw.cpu || "").split(" - ");
    const coresMatch = cpuParts[0]?.match(/(\d+)\s*Cores?/i);
    const cores = coresMatch ? parseInt(coresMatch[1]!, 10) : 1;
    const diskStr = (raw as any).disk ? String((raw as any).disk) : null;
    const disks = diskStr ? [{ name: diskStr.toLowerCase().includes("nvme") ? "nvme0n1" : "/dev/sda", size: diskStr, type: "disk", model: "Storage" }] : [];
    hardwareInfo = {
      cpuModel: cpuParts[1] || String(raw.cpu || "Generic CPU"),
      cpuCores: cores,
      cpuThreads: cores,
      ramBytes: 0,
      ramFormatted: String(raw.ram || "—"),
      osName: String(raw.osType || "Linux"),
      kernel: "Linux",
      arch: "x86_64",
      hostname: String(raw.hostname || ""),
      gpuCount: Number(raw.gpuCount) || 0,
      gpuModel: null,
      disks,
      totalStorage: diskStr || undefined,
      uptime: "Active",
    };
  }
  return {
    ...rest,
    hasPassword: passwordEnc !== null,
    authType: passwordEnc !== null ? "Password & SSH Key" : "SSH Key Only",
    tags: tags.map((t) => t.tag),
    hardwareInfo,
  } as ServerDto & { hardwareInfo?: any };
}

/**
 * Server columns the list endpoint may sort by: the scalars the servers table
 * and its API clients actually order on. Aliased columns (gpu, port, password,
 * project, network, location, tags) are mapped by the switch above, so this set
 * only needs the real column names. Relations are deliberately absent — they
 * need a nested object, and `{ [sortBy]: { name: … } }` for an arbitrary name is
 * exactly the shape this guard exists to prevent.
 */
const SORTABLE_SERVER_FIELDS = new Set([
  "id",
  "hostname",
  "ip",
  "username",
  "domain",
  "environment",
  "purpose",
  "osType",
  "disk",
  "sshPort",
  "cpu",
  "ram",
  "gpuCount",
  "rackUnitStart",
  "rackSize",
  "rackFace",
  "bmcAddress",
  "lastStatus",
  "lastCheckedAt",
  "lastLatencyMs",
  "downStreak",
  "cloudProviderKey",
  "cloudSyncManaged",
  "isPrivateIp",
  "createdAt",
  "updatedAt",
  "updatedByEmail",
  "deletedAt",
  "tenantId",
  "cloudProviderId",
  "gpuTypeId",
  "allocatedToId",
  "locationId",
  "serverTypeId",
  "networkTypeId",
]);

export async function listServers(query: ServerListQuery, isAdmin: boolean, tenantId: number | null = null) {
  const { cursor, limit = 50, sortBy, sortDir, q, cloudProviderId, gpuTypeId, allocatedToId, locationId, serverTypeId, tagId, status, includeDeleted } = query;

  const showDeleted = isAdmin && includeDeleted;

  const where = {
    // T4-MSP: `{}` when tenancy is off — the exact pre-MSP query.
    ...(tenantId !== null ? { tenantId } : {}),
    ...(showDeleted ? {} : { deletedAt: null }),
    ...(q ? {
      OR: [
        { hostname: { contains: q } },
        { ip: { contains: q } },
        { domain: { contains: q } },
        { username: { contains: q } },
        { remark: { contains: q } },
        { networkType: { name: { contains: q } } },
        { allocatedTo: { name: { contains: q } } },
        { location: { name: { contains: q } } },
      ],
    } : {}),
    ...(cloudProviderId ? { cloudProviderId } : {}),
    ...(gpuTypeId ? { gpuTypeId } : {}),
    ...(allocatedToId ? { allocatedToId } : {}),
    ...(locationId ? { locationId } : {}),
    ...(serverTypeId ? { serverTypeId } : {}),
    ...(tagId ? { tags: { some: { tagId } } } : {}),
    ...(status ? { lastStatus: status } : {}),
    ...(cursor && !sortBy ? { id: { lt: cursor } } : {}),
  };

  let finalOrderBy: any = { id: "desc" };
  if (sortBy) {
    switch (sortBy) {
      case "gpu":
        finalOrderBy = { gpuCount: sortDir || "asc" };
        break;
      case "tags":
        finalOrderBy = { id: sortDir || "desc" }; // Fallback since many-to-many sort is unsupported natively
        break;
      case "port":
        finalOrderBy = { sshPort: sortDir || "asc" };
        break;
      case "password":
        finalOrderBy = { passwordEnc: sortDir || "asc" }; // Non-null sorted first/last
        break;
      case "project":
        finalOrderBy = { allocatedTo: { name: sortDir || "asc" } };
        break;
      case "network":
        finalOrderBy = { networkType: { name: sortDir || "asc" } };
        break;
      case "location":
        finalOrderBy = { location: { name: sortDir || "asc" } };
        break;
      default:
        // `sortBy` arrives as an arbitrary string (`z.string().max(50)` in
        // CursorQuery) and was previously splatted straight into the orderBy
        // key, so `?sortBy=id), (SELECT` or any unknown column made Prisma
        // throw a validation error that surfaced as a 500 on the server list.
        // The column set is fixed by the schema, so name it here and treat
        // anything else as "no sort".
        finalOrderBy = SORTABLE_SERVER_FIELDS.has(sortBy)
          ? { [sortBy]: sortDir || "asc" }
          : { id: "desc" };
    }
  }

  const orderBy = finalOrderBy;
  const pageNum = query.page && query.page > 0 ? query.page : 1;
  const skip = query.page ? (pageNum - 1) * limit : (sortBy ? (cursor || 0) : undefined);

  const [items, total] = await Promise.all([
    prisma.server.findMany({
      where,
      select: serverSelect,
      orderBy: orderBy as any,
      take: limit,
      skip,
    }),
    prisma.server.count({ where }),
  ]);

  const dtos = items.map(toDto);
  const nextCursor = items.length === limit ? (sortBy ? (cursor || 0) + limit : (items[items.length - 1]?.id ?? null)) : null;

  return {
    items: dtos,
    nextCursor,
    total,
    page: pageNum,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

export async function getServer(id: number) {
  const server = await prisma.server.findUnique({ where: { id }, select: serverSelect });
  if (!server) throw notFound("Server");
  return toDto(server);
}

/** Tenant consistency check for placement references on create/update. */
async function assertPlacementBelongsToTenant(
  rackId: number | null,
  locationId: number | null,
  tenantId: number,
): Promise<void> {
  const { validationError } = await import("../../lib/errors.js");
  if (rackId !== null) {
    const rack = await prisma.rack.findUnique({ where: { id: rackId }, select: { tenantId: true } });
    if (!rack || rack.tenantId !== tenantId) throw validationError("Invalid rack assignment");
  }
  if (locationId !== null) {
    const loc = await prisma.location.findUnique({ where: { id: locationId }, select: { tenantId: true } });
    if (!loc || loc.tenantId !== tenantId) throw validationError("Invalid location assignment");
  }
}

export async function createServer(input: ServerCreateInput, ctx: AuditCtx = {}, sessionToken?: string, tenantId: number | null = null) {
  const { password, tagIds, ...data } = input;
  // Licence ceiling, enforced HERE rather than at the call sites: only
  // POST /servers and the MCP tool used to check it, so a CSV import, an IaC
  // apply (whose comment claimed otherwise) or a cloud sync each minted hosts
  // past the Free tier's cap. `assertCanAddServer` is itself a no-op once the
  // licence allows unlimited servers, so this costs one status read per create.
  await assertCanAddServer();
  // Racks are validated before the transaction: a bad placement is a 400 with
  // a human message, never a half-created server.
  await validatePlacement({
    rackId: data.rackId ?? null,
    rackUnitStart: data.rackUnitStart ?? null,
    rackSize: data.rackSize ?? 1,
    rackFace: data.rackFace ?? "front",
    locationId: data.locationId ?? null,
  });
  // T4-MSP: a cross-tenant rackId/locationId smuggled into the body must not
  // place a tenant-A host inside tenant-B's rack. 400 — same shape as an
  // unknown id, no information about which tenant owns it.
  if (tenantId !== null) {
    await assertPlacementBelongsToTenant(data.rackId ?? null, data.locationId ?? null, tenantId);
  }
  const server = await prisma.$transaction(async (tx) => {
    const hasGpu = (data.gpuCount !== null && data.gpuCount !== undefined && data.gpuCount > 0) || (data.gpuTypeId !== null && data.gpuTypeId !== undefined);
    const typeName = hasGpu ? "GPU Server" : "CPU Server";
    const serverType = await tx.serverType.findUnique({ where: { name: typeName } });
    
    const s = await tx.server.create({
      data: {
        ...data,
        // Stamp after the spread: the body can never pick its own tenant.
        ...(tenantId !== null ? { tenantId } : {}),
        // Nothing to upgrade on create: there is no stored row yet, and what we write here is
        // already the current envelope (vault v2 when unlocked, otherwise crypto.ts v3).
        passwordEnc: password ? encryptPasswordWithVault(password, sessionToken) : null,
        updatedByEmail: ctx.actorEmail ?? null,
        tags: tagIds?.length
          ? { create: tagIds.map((tagId) => ({ tag: { connect: { id: tagId } } })) }
          : undefined,
      },
      select: serverSelect,
    });
    await tx.auditLog.create({
      data: {
        category: "data",
        action: "server.create",
        entity: "server",
        entityId: String(s.id),
        actorId: ctx.actorId ?? null,
        actorEmail: ctx.actorEmail ?? null,
        afterJson: JSON.stringify(redact({ ...data, hasPassword: !!password })),
        ip: ctx.ip ?? null,
        // T4-MSP: stamp the resolved tenant when one is active; null flag-off.
        tenantId,
      },
    });
    return s;
  });
  const dto = toDto(server);
  void runCheck(server.id).catch(() => {});
  return dto;
}

export async function updateServer(id: number, input: ServerUpdateInput, ctx: AuditCtx = {}, sessionToken?: string) {
  const existing = await prisma.server.findUnique({ where: { id } });
  if (!existing || existing.deletedAt) throw notFound("Server");

  const { password, tagIds, ...data } = input;

  // ── Rack placement: merge with the stored row, then validate the result ──
  // A partial PATCH must be judged against the *final* placement, and moving a
  // server to a different rack clears a stale unit (the old U means nothing in
  // the new rack) unless the caller supplies a new one in the same request.
  const finalRackId = data.rackId !== undefined ? data.rackId : existing.rackId;
  const rackChanged = data.rackId !== undefined && data.rackId !== existing.rackId;
  const finalUnitStart =
    finalRackId === null ? null
    : rackChanged ? (data.rackUnitStart ?? null)
    : data.rackUnitStart !== undefined ? data.rackUnitStart
    : existing.rackUnitStart;
  const finalSize = data.rackSize ?? existing.rackSize;
  const finalFace = data.rackFace ?? existing.rackFace;
  const finalLocationId = data.locationId !== undefined ? data.locationId : existing.locationId;
  const placementTouched =
    data.rackId !== undefined || data.rackUnitStart !== undefined ||
    data.rackSize !== undefined || data.rackFace !== undefined ||
    // Any location change is a placement change: moving to another site must
    // not leave the server mounted in a rack of the old one, and (T4-MSP) the
    // tenant coherence check below must see every location the row claims —
    // including on an un-racked server, where validatePlacement exits early.
    data.locationId !== undefined;
  if (placementTouched) {
    // The row itself is already tenant-guarded by the seam's route guard, so
    // its own tenantId is the correct home for any rack/location it claims.
    if (await isMspEnabled()) {
      await assertPlacementBelongsToTenant(finalRackId ?? null, finalLocationId ?? null, existing.tenantId);
    }
    await validatePlacement({
      serverId: id,
      rackId: finalRackId,
      rackUnitStart: finalUnitStart,
      rackSize: finalSize,
      rackFace: finalFace,
      locationId: finalLocationId,
    });
  }
  // Keep the stored unit consistent with the rack column: no rack => no unit.
  if (finalRackId === null && existing.rackUnitStart !== null) {
    data.rackUnitStart = null;
  } else if (rackChanged || data.rackUnitStart !== undefined) {
    data.rackUnitStart = finalUnitStart;
  }

  // password: undefined = unchanged, null = clear, string = re-encrypt
  const passwordEnc =
    password === undefined ? undefined :
    password === null ? null :
    encryptPasswordWithVault(password, sessionToken);

  /**
   * Lazy envelope upgrade. The row is being written anyway, so a credential still sitting in
   * the legacy unsalted v1 envelope is moved onto the current one for free.
   *
   * Only considered when this request is not itself writing the column — a supplied password
   * (or an explicit clear) always wins, so a re-encrypted old value can never clobber a new
   * one. reencryptPasswordForStorage returns null for a vault-wrapped "v2." blob, for a value
   * already on the current envelope, and for anything that fails to decrypt; null means
   * "leave the column alone", so a failed upgrade never costs a stored credential.
   *
   * Deliberately silent: this is background housekeeping, not an event worth a log line.
   */
  const upgradedPasswordEnc =
    passwordEnc === undefined && existing.passwordEnc
      ? reencryptPasswordForStorage(existing.passwordEnc)
      : null;
  const passwordEncWrite = passwordEnc !== undefined ? passwordEnc : (upgradedPasswordEnc ?? undefined);

  const updated = await prisma.$transaction(async (tx) => {
    const newGpuCount = data.gpuCount !== undefined ? data.gpuCount : existing.gpuCount;
    const newGpuTypeId = data.gpuTypeId !== undefined ? data.gpuTypeId : existing.gpuTypeId;
    const hasGpu = (newGpuCount !== null && newGpuCount > 0) || (newGpuTypeId !== null && newGpuTypeId !== undefined);
    const typeName = hasGpu ? "GPU Server" : "CPU Server";
    const serverType = await tx.serverType.findUnique({ where: { name: typeName } });
    if (serverType) {
      data.serverTypeId = serverType.id;
    }

    // Replace tags if tagIds provided
    if (tagIds !== undefined) {
      await tx.serverTag.deleteMany({ where: { serverId: id } });
      if (tagIds.length > 0) {
        await tx.serverTag.createMany({
          data: tagIds.map((tagId) => ({ serverId: id, tagId })),
        });
      }
    }

    // A human edited this row, so cloud sync no longer owns it: from now on the
    // sync reports the instance as "skipped (manually edited)" instead of
    // overwriting the hostname, IP or tags someone chose by hand. Cleared here
    // and only here — the sync updates rows through its own path.
    const handOffSync = existing.cloudSyncManaged ? { cloudSyncManaged: false } : {};

    const s = await tx.server.update({
      where: { id },
      data: { ...data, ...handOffSync, ...(passwordEncWrite !== undefined ? { passwordEnc: passwordEncWrite } : {}), updatedByEmail: ctx.actorEmail ?? null },
      select: serverSelect,
    });

    // Same handoff for rackmap.yaml (T4-IaC): a human edit ends file ownership,
    // so this row stops being a prune candidate. Cleared here and only here —
    // the IaC applier writes through this function and re-marks afterwards.
    await tx.iacManaged.deleteMany({ where: { kind: "server", rowId: id } });

    if (data.networkTypeId !== undefined && data.networkTypeId !== existing.networkTypeId) {
      const oldNet = existing.networkTypeId ? await tx.networkType.findUnique({ where: { id: existing.networkTypeId } }) : null;
      const newNet = data.networkTypeId ? await tx.networkType.findUnique({ where: { id: data.networkTypeId } }) : null;
      await tx.auditLog.create({
        data: {
          category: "data",
          action: "server.update_network",
          entity: "server",
          entityId: String(id),
          actorId: ctx.actorId ?? null,
          actorEmail: ctx.actorEmail ?? null,
          afterJson: JSON.stringify({ old: oldNet?.name ?? "None", new: newNet?.name ?? "None" }),
          ip: ctx.ip ?? null,
        },
      });
    }

    if (data.allocatedToId !== undefined && data.allocatedToId !== existing.allocatedToId) {
      const oldProj = existing.allocatedToId ? await tx.allocatedTo.findUnique({ where: { id: existing.allocatedToId } }) : null;
      const newProj = data.allocatedToId ? await tx.allocatedTo.findUnique({ where: { id: data.allocatedToId } }) : null;
      await tx.auditLog.create({
        data: {
          category: "data",
          action: "server.reassign",
          entity: "server",
          entityId: String(id),
          actorId: ctx.actorId ?? null,
          actorEmail: ctx.actorEmail ?? null,
          afterJson: JSON.stringify({ old: oldProj?.name ?? "None", new: newProj?.name ?? "None" }),
          ip: ctx.ip ?? null,
        },
      });
    }

    // Rack placement gets its own audit row (old → new) like network/project
    // changes: "who moved what into which U" is the question asked after the fact.
    if (
      placementTouched &&
      (finalRackId !== existing.rackId || finalUnitStart !== existing.rackUnitStart ||
        finalSize !== existing.rackSize || finalFace !== existing.rackFace)
    ) {
      const oldRack = existing.rackId ? await tx.rack.findUnique({ where: { id: existing.rackId } }) : null;
      const newRack = finalRackId ? await tx.rack.findUnique({ where: { id: finalRackId } }) : null;
      const fmt = (rackName: string | null, u: number | null, size: number, face: string) =>
        rackName ? `${rackName} @ U${u ?? "?"}${size > 1 ? `+${size - 1}U` : ""} (${face})` : "unmounted";
      await tx.auditLog.create({
        data: {
          category: "data",
          action: "server.placement_update",
          entity: "server",
          entityId: String(id),
          actorId: ctx.actorId ?? null,
          actorEmail: ctx.actorEmail ?? null,
          afterJson: JSON.stringify({
            old: fmt(oldRack?.name ?? null, existing.rackUnitStart, existing.rackSize, existing.rackFace),
            new: fmt(newRack?.name ?? null, finalUnitStart, finalSize, finalFace),
          }),
          ip: ctx.ip ?? null,
        },
      });
    }

    await tx.auditLog.create({
      data: {
        category: "data",
        action: "server.update",
        entity: "server",
        entityId: String(id),
        actorId: ctx.actorId ?? null,
        actorEmail: ctx.actorEmail ?? null,
        diffJson: JSON.stringify(redact({ ...data, ...(password !== undefined ? { hasPassword: !!password } : {}) })),
        ip: ctx.ip ?? null,
      },
    });
    return s;
  });
  // Credential/host edits invalidate any pooled Files SSH connection
  // immediately (the pool also self-invalidates on updatedAt change).
  closeFileSshPool(id);
  const dto = toDto(updated);
  if (data.ip !== undefined || data.sshPort !== undefined) {
    void runCheck(id).catch(() => {});
  }
  return dto;
}

export async function softDeleteServer(id: number, ctx: AuditCtx = {}) {
  const existing = await prisma.server.findUnique({ where: { id } });
  if (!existing) throw notFound("Server");
  if (existing.deletedAt) throw conflict("Server already deleted");
  await prisma.$transaction([
    prisma.server.update({ where: { id }, data: { deletedAt: new Date() } }),
    writeAudit({ ctx, category: "data", action: "server.delete", entity: "server", entityId: String(id) }),
  ]);
  closeFileSshPool(id);
}

export async function restoreServer(id: number, ctx: AuditCtx = {}) {
  const existing = await prisma.server.findUnique({ where: { id } });
  if (!existing) throw notFound("Server");
  if (!existing.deletedAt) throw conflict("Server is not deleted");
  const server = await prisma.$transaction(async (tx) => {
    const s = await tx.server.update({ where: { id }, data: { deletedAt: null }, select: serverSelect });
    await tx.auditLog.create({
      data: { category: "data", action: "server.restore", entity: "server", entityId: String(id), actorId: ctx.actorId ?? null, actorEmail: ctx.actorEmail ?? null, ip: ctx.ip ?? null },
    });
    return s;
  });
  return toDto(server);
}

/** Returns plaintext password. Caller must audit this. */
export async function revealServerPassword(id: number, ctx: AuditCtx = {}, sessionToken?: string): Promise<string | null> {
  const server = await prisma.server.findUnique({ where: { id }, select: { passwordEnc: true, deletedAt: true } });
  if (!server || server.deletedAt) throw notFound("Server");
  await writeAudit({ ctx, category: "data", action: "server.password_reveal", entity: "server", entityId: String(id) });
  if (!server.passwordEnc) return null;
  return decryptPasswordWithVault(server.passwordEnc, sessionToken);
}

export async function getStatusHistory(id: number, limit = 50) {
  const exists = await prisma.server.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw notFound("Server");
  return prisma.statusCheck.findMany({
    where: { serverId: id },
    orderBy: { checkedAt: "desc" },
    take: limit,
    select: { id: true, status: true, latencyMs: true, errorCode: true, checkedAt: true },
  });
}
