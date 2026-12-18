import { prisma } from "../../db.js";
import type { LookupType } from "@inv/shared";
import { notFound, conflict } from "../../lib/errors.js";

// Map URL segment to Prisma delegate
function delegate(type: LookupType) {
  const map = {
    "cloud-providers": prisma.cloudProvider,
    "gpu-types": prisma.gpuType,
    "allocated-to": prisma.allocatedTo,
    locations: prisma.location,
    "server-types": prisma.serverType,
    "network-types": prisma.networkType,
  } as const;
  return map[type] as {
    findMany: (args?: object) => Promise<{ id: number; name: string; createdAt: Date; updatedAt: Date }[]>;
    findUnique: (args: object) => Promise<{ id: number; name: string } | null>;
    findFirst: (args?: object) => Promise<{ id: number; name: string } | null>;
    create: (args: object) => Promise<{ id: number; name: string; createdAt: Date; updatedAt: Date }>;
    update: (args: object) => Promise<{ id: number; name: string; createdAt: Date; updatedAt: Date }>;
    delete: (args: object) => Promise<{ id: number; name: string }>;
    count: (args: object) => Promise<number>;
  };
}

// T4-MSP: Locations are the one tenant-scoped lookup type (their unique is
// (tenantId, name) now). `tenantId` is the active tenant from the seam — null
// whenever MSP is off, in which case every filter below collapses to exactly
// the pre-MSP query.
const tenantScoped = (type: LookupType, tenantId: number | null) =>
  type === "locations" && tenantId !== null ? { tenantId } : {};

export async function listLookups(type: LookupType, tenantId: number | null = null) {
  return delegate(type).findMany({ where: tenantScoped(type, tenantId), orderBy: { name: "asc" } });
}

export async function createLookup(type: LookupType, name: string, tenantId: number | null = null) {
  const existing = await delegate(type).findFirst({ where: { name, ...tenantScoped(type, tenantId) } });
  if (existing) throw conflict(`${name} already exists`);
  return delegate(type).create({ data: { name, ...tenantScoped(type, tenantId) } });
}

export async function updateLookup(type: LookupType, id: number, name: string, tenantId: number | null = null) {
  const existing = await delegate(type).findFirst({ where: { id, ...tenantScoped(type, tenantId) } });
  if (!existing) throw notFound("Lookup entry");
  const dup = await delegate(type).findFirst({ where: { name, ...tenantScoped(type, tenantId) } });
  if (dup && dup.id !== id) throw conflict(`${name} already exists`);
  return delegate(type).update({ where: { id }, data: { name } });
}

export async function deleteLookup(type: LookupType, id: number, tenantId: number | null = null) {
  const existing = await delegate(type).findFirst({ where: { id, ...tenantScoped(type, tenantId) } });
  if (!existing) throw notFound("Lookup entry");
  // Check for referencing servers using the Server table
  const fkCol = {
    "cloud-providers": "cloudProviderId",
    "gpu-types": "gpuTypeId",
    "allocated-to": "allocatedToId",
    locations: "locationId",
    "server-types": "serverTypeId",
    "network-types": "networkTypeId",
  }[type] as string;
  const serverCount = await prisma.server.count({ where: { [fkCol]: id } });
  if (serverCount > 0) {
    throw conflict(`Cannot delete: ${serverCount} server(s) reference this entry`);
  }
  // T2-12: racks restrict on Location too; report it the same way instead of
  // letting the FK violation surface as a 500.
  if (type === "locations") {
    const rackCount = await prisma.rack.count({ where: { locationId: id } });
    if (rackCount > 0) {
      throw conflict(`Cannot delete: ${rackCount} rack(s) reference this location`);
    }
  }
  return delegate(type).delete({ where: { id } });
}
