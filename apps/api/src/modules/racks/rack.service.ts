import { prisma } from "../../db.js";
import { notFound, conflict, validationError } from "../../lib/errors.js";
import type { RackCreateInput, RackUpdateInput, RackListQuery, RackFace } from "@inv/shared";

/**
 * DCIM-lite rack logic (T2-12). Everything here answers "where is it mounted"
 * and nothing else: placement validation, collision detection and the
 * read-only elevation projection. Deliberately no power/weight/cabling/IPAM —
 * roadmap §7 rules out NetBox-style DCIM depth.
 */

export const RACK_FACE_VALUES = ["front", "back", "both"] as const;

function isFace(v: string | null | undefined): v is RackFace {
  return !!v && (RACK_FACE_VALUES as readonly string[]).includes(v);
}

/** Faces a new device on `face` collides with: the same face, or "both". */
function collidingFaces(face: RackFace): RackFace[] {
  if (face === "both") return ["front", "back", "both"];
  if (face === "front") return ["front", "both"];
  return ["back", "both"];
}

type PlacementRow = {
  hostname: string;
  rackUnitStart: number | null;
  rackSize: number;
  rackFace: string;
};

function describePlacement(r: PlacementRow): string {
  const start = r.rackUnitStart ?? 0;
  const end = start + (r.rackSize || 1) - 1;
  const span = r.rackSize > 1 ? `U${start}–U${end}` : `U${start}`;
  const face = isFace(r.rackFace) ? r.rackFace : "front";
  return `${r.hostname} (${span}, ${face})`;
}

/**
 * Validate a final (already merged) placement against its rack. `rackId` null
 * means "no placement" — always valid. A rack without a unit is allowed too
 * ("known rack, position not marked"), so collisions can only happen between
 * devices that both carry a unit.
 */
export async function validatePlacement(input: {
  serverId?: number;
  rackId: number | null;
  rackUnitStart: number | null;
  rackSize: number;
  rackFace: string;
  locationId: number | null;
}): Promise<void> {
  const { serverId, rackId, rackUnitStart, rackSize, rackFace, locationId } = input;
  if (rackId === null) return;

  const rack = await prisma.rack.findUnique({ where: { id: rackId } });
  if (!rack) throw validationError(`Rack ${rackId} does not exist`);

  if (locationId !== null && locationId !== rack.locationId) {
    throw validationError(
      `Rack "${rack.name}" is in a different location than the server — set the server's location first`,
    );
  }

  if (rackUnitStart === null) return;
  if (!isFace(rackFace)) throw validationError(`rackFace must be one of: ${RACK_FACE_VALUES.join(", ")}`);
  if (rackSize < 1) throw validationError("rackSize must be at least 1U");

  const unitEnd = rackUnitStart + rackSize - 1;
  if (unitEnd > rack.heightU) {
    throw validationError(
      `Placement U${rackUnitStart}–U${unitEnd} does not fit rack "${rack.name}" (${rack.heightU}U)`,
    );
  }

  // Small data set (a rack holds at most 2 × heightU mountings), so compare in
  // JS — clearer than expressing range+face overlap as a Prisma where clause.
  const others = await prisma.server.findMany({
    where: {
      rackId,
      id: serverId !== undefined ? { not: serverId } : undefined,
      deletedAt: null,
      rackUnitStart: { not: null },
    },
    select: { hostname: true, rackUnitStart: true, rackSize: true, rackFace: true },
  });
  const wants = new Set<string>(collidingFaces(rackFace));
  for (const o of others) {
    if (o.rackUnitStart === null) continue;
    if (!isFace(o.rackFace) || !wants.has(o.rackFace)) continue;
    const oEnd = o.rackUnitStart + o.rackSize - 1;
    if (o.rackUnitStart <= unitEnd && rackUnitStart <= oEnd) {
      const span = rackSize > 1 ? `U${rackUnitStart}–U${unitEnd}` : `U${rackUnitStart}`;
      throw validationError(`Cannot place at ${span} (${rackFace}) — collides with ${describePlacement(o)}`);
    }
  }
}

/** Free-U list + longest contiguous run for one face. Shared by capacity and elevation. */
export function freeRun(occupied: Set<number>, heightU: number): { free: number[]; longest: number } {
  const free: number[] = [];
  for (let u = 1; u <= heightU; u++) if (!occupied.has(u)) free.push(u);
  let longest = 0;
  let run = 0;
  let prev = 0;
  for (const u of free) {
    run = u === prev + 1 ? run + 1 : 1;
    prev = u;
    if (run > longest) longest = run;
  }
  return { free, longest };
}

function occupy(
  occupied: Set<number>,
  device: { rackUnitStart: number; rackSize: number } | { unitStart: number; size: number },
  heightU?: number,
) {
  const start = "rackUnitStart" in device ? device.rackUnitStart : device.unitStart;
  const size = "rackSize" in device ? device.rackSize : device.size;
  const last = start + size - 1;
  for (let u = start; u <= last; u++) {
    // Clamp: a row whose stored placement exceeds the rack (height lowered
    // directly in the DB) must still render, never blow up the elevation.
    if (u >= 1 && (heightU === undefined || u <= heightU)) occupied.add(u);
  }
}

const rackSelect = {
  id: true,
  name: true,
  code: true,
  locationId: true,
  heightU: true,
  depthMm: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  location: { select: { id: true, name: true } },
} as const;

type RackRow = {
  id: number; name: string; code: string | null; heightU: number; locationId: number;
  depthMm: number | null; notes: string | null; createdAt: Date; updatedAt: Date;
  location: { id: number; name: string };
};

type Capacity = { deviceCount: number; usedU: number; longestFreeRunU: number };

/**
 * Per-rack capacity: mounted device count, used U (union across both faces)
 * and the longest contiguous free run — the numbers behind "24/42U used".
 */
async function capacityFor(racks: RackRow[]): Promise<Map<number, Capacity>> {
  const out = new Map<number, Capacity>();
  if (racks.length === 0) return out;
  const heightById = new Map(racks.map((r) => [r.id, r.heightU]));
  const buckets = new Map<number, { deviceCount: number; occupied: Set<number> }>();
  for (const r of racks) buckets.set(r.id, { deviceCount: 0, occupied: new Set() });

  const devices = await prisma.server.findMany({
    where: { rackId: { in: racks.map((r) => r.id) }, deletedAt: null },
    select: { rackId: true, rackUnitStart: true, rackSize: true },
  });
  for (const d of devices) {
    if (!d.rackId) continue;
    const bucket = buckets.get(d.rackId);
    if (!bucket) continue;
    bucket.deviceCount += 1;
    if (d.rackUnitStart !== null) occupy(bucket.occupied, { rackUnitStart: d.rackUnitStart, rackSize: d.rackSize }, d.rackId ? heightById.get(d.rackId) : undefined);
  }
  for (const r of racks) {
    const bucket = buckets.get(r.id)!;
    out.set(r.id, {
      deviceCount: bucket.deviceCount,
      usedU: bucket.occupied.size,
      longestFreeRunU: freeRun(bucket.occupied, r.heightU).longest,
    });
  }
  return out;
}

function toDto(row: RackRow, cap: Capacity) {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...cap,
  };
}

export async function listRacks(query: RackListQuery, tenantId: number | null = null) {
  const { cursor, limit = 50, q, locationId } = query;
  const where = {
    ...(tenantId !== null ? { tenantId } : {}),
    ...(q ? { OR: [{ name: { contains: q } }, { code: { contains: q } }] } : {}),
    ...(locationId ? { locationId } : {}),
    ...(cursor ? { id: { lt: cursor } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.rack.findMany({ where, select: rackSelect, orderBy: { id: "desc" }, take: limit }),
    prisma.rack.count({ where }),
  ]);
  const caps = await capacityFor(rows);
  const items = rows.map((r) => toDto(r, caps.get(r.id) ?? { deviceCount: 0, usedU: 0, longestFreeRunU: 0 }));
  const nextCursor = rows.length === limit ? (rows[rows.length - 1]?.id ?? null) : null;
  return { items, nextCursor, total };
}

export async function getRack(id: number) {
  const row = await prisma.rack.findUnique({ where: { id }, select: rackSelect });
  if (!row) throw notFound("Rack");
  const caps = await capacityFor([row]);
  return toDto(row, caps.get(row.id)!);
}

export async function createRack(input: RackCreateInput, tenantId: number | null = null) {
  const location = await prisma.location.findUnique({ where: { id: input.locationId } });
  if (!location) throw validationError(`Location ${input.locationId} does not exist`);
  // A rack lives where its location lives: under tenancy the location must be
  // in the active tenant, and the rack inherits the location's tenantId (so
  // rack.tenantId === location.tenantId is an invariant, not a coincidence).
  if (tenantId !== null && location.tenantId !== tenantId) {
    throw validationError(`Location ${input.locationId} does not exist`);
  }
  const dup = await prisma.rack.findFirst({ where: { locationId: input.locationId, name: input.name } });
  if (dup) throw conflict(`Rack "${input.name}" already exists in ${location.name}`);
  const row: RackRow = await prisma.rack.create({
    data: {
      ...(tenantId !== null ? { tenantId } : {}),
      name: input.name,
      code: input.code ?? null,
      locationId: input.locationId,
      heightU: input.heightU ?? 42,
      depthMm: input.depthMm ?? null,
      notes: input.notes ?? null,
    },
    select: rackSelect,
  });
  const caps = await capacityFor([row]);
  return toDto(row, caps.get(row.id)!);
}

export async function updateRack(id: number, input: RackUpdateInput) {
  const existing = await prisma.rack.findUnique({ where: { id } });
  if (!existing) throw notFound("Rack");

  const locationId = input.locationId ?? existing.locationId;
  const name = input.name ?? existing.name;
  if (locationId !== existing.locationId || name !== existing.name) {
    const dup = await prisma.rack.findFirst({ where: { locationId, name, id: { not: id } } });
    if (dup) throw conflict(`Rack "${name}" already exists in this location`);
  }

  // A populated rack cannot move locations: its mounted servers keep their own
  // locationId, and a rack whose devices live elsewhere is a lie on the map.
  if (locationId !== existing.locationId) {
    const mounted = await prisma.server.count({ where: { rackId: id, deletedAt: null } });
    if (mounted > 0) throw conflict(`Cannot move rack: ${mounted} server(s) are mounted in it`);
  }

  // Shrinking below a mounted device would leave it hanging out of the rack.
  const heightU = input.heightU ?? existing.heightU;
  if (heightU < existing.heightU) {
    const devices = await prisma.server.findMany({
      where: { rackId: id, deletedAt: null, rackUnitStart: { not: null } },
      select: { hostname: true, rackUnitStart: true, rackSize: true, rackFace: true },
      orderBy: { rackUnitStart: "asc" },
    });
    const overflow = devices.filter(
      (d) => d.rackUnitStart !== null && d.rackUnitStart + (d.rackSize ?? 1) - 1 > heightU,
    );
    if (overflow.length > 0) {
      throw validationError(
        `Cannot shrink rack to ${heightU}U — mounted above it: ${overflow.map(describePlacement).join(", ")}`,
      );
    }
  }

  const row: RackRow = await prisma.rack.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.locationId !== undefined ? { locationId: input.locationId } : {}),
      ...(input.heightU !== undefined ? { heightU: input.heightU } : {}),
      ...(input.depthMm !== undefined ? { depthMm: input.depthMm } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
    select: rackSelect,
  });
  // Human edit ends rackmap.yaml ownership (T4-IaC): a hand-touched rack is
  // merged with but never pruned. The applier re-marks after writing here.
  await prisma.iacManaged.deleteMany({ where: { kind: "rack", rowId: id } });
  const caps = await capacityFor([row]);
  return toDto(row, caps.get(row.id)!);
}

export async function deleteRack(id: number) {
  const existing = await prisma.rack.findUnique({ where: { id } });
  if (!existing) throw notFound("Rack");
  const mounted = await prisma.server.count({ where: { rackId: id, deletedAt: null } });
  if (mounted > 0) {
    throw conflict(`Cannot delete rack: ${mounted} server(s) are mounted in it`);
  }
  // Soft-deleted servers still hold the FK (onDelete: Restrict) — clear them so
  // deleting an emptied rack succeeds instead of throwing a raw FK error.
  await prisma.server.updateMany({ where: { rackId: id }, data: { rackId: null, rackUnitStart: null } });
  return prisma.rack.delete({ where: { id }, select: { id: true, name: true } });
}

export type ElevationDevice = {
  serverId: number;
  hostname: string;
  status: string;
  unitStart: number;
  size: number;
  face: RackFace;
};

/**
 * Read-only elevation (T2-12). Devices on each face are sorted TOP-DOWN
 * (highest U first) — the way an elevation is drawn. A "both"-face device
 * appears on both faces and consumes a free slot on each.
 */
export async function getElevation(id: number) {
  const rack = await prisma.rack.findUnique({
    where: { id },
    select: { id: true, name: true, code: true, heightU: true, location: { select: { id: true, name: true } } },
  });
  if (!rack) throw notFound("Rack");

  const devices = await prisma.server.findMany({
    where: { rackId: id, deletedAt: null, rackUnitStart: { not: null } },
    select: { id: true, hostname: true, lastStatus: true, rackUnitStart: true, rackSize: true, rackFace: true },
    orderBy: [{ rackUnitStart: "asc" }, { id: "asc" }],
  });

  const placed: ElevationDevice[] = devices.map((d) => ({
    serverId: d.id,
    hostname: d.hostname,
    status: d.lastStatus,
    unitStart: d.rackUnitStart as number,
    size: d.rackSize,
    face: (isFace(d.rackFace) ? d.rackFace : "front") as RackFace,
  }));

  const topDown = (a: ElevationDevice, b: ElevationDevice) => b.unitStart - a.unitStart || a.serverId - b.serverId;
  const front = placed.filter((d) => d.face === "front" || d.face === "both").sort(topDown);
  const back = placed.filter((d) => d.face === "back" || d.face === "both").sort(topDown);

  const frontOcc = new Set<number>();
  const backOcc = new Set<number>();
  for (const d of placed) {
    if (d.face === "front" || d.face === "both") occupy(frontOcc, d, rack.heightU);
    if (d.face === "back" || d.face === "both") occupy(backOcc, d, rack.heightU);
  }
  const f = freeRun(frontOcc, rack.heightU);
  const b = freeRun(backOcc, rack.heightU);

  return {
    rack,
    front,
    back,
    freeUnits: { front: f.free, back: b.free },
    longestFreeRunU: { front: f.longest, back: b.longest },
  };
}
