import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../db.js";
import {
  validatePlacement,
  getElevation,
  freeRun,
  createRack,
  updateRack,
  deleteRack,
} from "../modules/racks/rack.service.js";
import { createServer, updateServer } from "../modules/servers/server.service.js";
import { setLicenseTier, restoreLicense } from "./alert-test-utils.js";

/**
 * DCIM-lite placement rules and elevation projection (T2-12).
 *
 * The rules under test are the ones that make an elevation trustworthy:
 * a placement must fit the rack, a rack must live where the server does, and
 * two devices must never claim the same U on the same face. Front and back are
 * independent, so they must NOT collide — that asymmetry is the point.
 */

let locationId = 0;
let otherLocationId = 0;
let rackId = 0;
let smallRackId = 0;
let rack2Id = 0;
const serverIds: number[] = [];
const rackIds: number[] = [];

/** Servers created through the service need no SSH reachability: nothing probes here. */
async function makeServer(hostname: string, extra: Record<string, unknown> = {}) {
  const s = await prisma.server.create({
    data: {
      hostname,
      ip: "192.0.2.5",
      username: "ops",
      locationId,
      ...extra,
    },
    select: { id: true },
  });
  serverIds.push(s.id);
  return s.id;
}

async function errMsg(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err: any) {
    return err.message as string;
  }
  throw new Error("expected the call to throw, but it succeeded");
}

beforeAll(async () => {
  // createServer() enforces the licence server cap centrally; this suite creates through it.
  await setLicenseTier("pro");
  const loc = await prisma.location.create({ data: { name: "Rack Test DC" }, select: { id: true } });
  locationId = loc.id;
  const other = await prisma.location.create({ data: { name: "Rack Test DC 2" }, select: { id: true } });
  otherLocationId = other.id;

  const r1 = await createRack({ name: "R1", code: "R01", locationId, heightU: 42 });
  rackId = r1.id;
  const r2 = await createRack({ name: "R2-small", locationId, heightU: 6 });
  smallRackId = r2.id;
  const r3 = await createRack({ name: "R3", locationId, heightU: 12 });
  rack2Id = r3.id;
  rackIds.push(rackId, smallRackId, rack2Id);
});

afterAll(async () => {
  await restoreLicense();
  await prisma.server.deleteMany({ where: { id: { in: serverIds } } });
  await prisma.rack.deleteMany({ where: { id: { in: rackIds } } });
  await prisma.location.deleteMany({ where: { id: { in: [locationId, otherLocationId] } } });
});

describe("validatePlacement", () => {
  it("accepts no placement at all — the normal, unchanged case", async () => {
    await validatePlacement({
      rackId: null, rackUnitStart: null, rackSize: 1, rackFace: "front", locationId: null,
    });
    // A rack with no marked U is also fine: "known rack, position not marked".
    await validatePlacement({
      rackId, rackUnitStart: null, rackSize: 1, rackFace: "front", locationId,
    });
  });

  it("rejects a range that runs past the top of the rack", async () => {
    const msg = await errMsg(() =>
      validatePlacement({ rackId: smallRackId, rackUnitStart: 5, rackSize: 4, rackFace: "front", locationId }),
    );
    expect(msg).toMatch(/does not fit/);
    expect(msg).toMatch(/6U/);
  });

  it("rejects a size below 1U", async () => {
    const msg = await errMsg(() =>
      validatePlacement({ rackId, rackUnitStart: 1, rackSize: 0, rackFace: "front", locationId }),
    );
    expect(msg).toMatch(/at least 1U/);
  });

  it("rejects an unknown rack", async () => {
    const msg = await errMsg(() =>
      validatePlacement({ rackId: 999_999, rackUnitStart: 1, rackSize: 1, rackFace: "front", locationId }),
    );
    expect(msg).toMatch(/does not exist/);
  });

  it("rejects a rack in a different location than the server", async () => {
    const msg = await errMsg(() =>
      validatePlacement({ rackId, rackUnitStart: 1, rackSize: 1, rackFace: "front", locationId: otherLocationId }),
    );
    expect(msg).toMatch(/different location/);
  });

  it("rejects an overlap on the same face and names the occupying host", async () => {
    await makeServer("occupant.internal", { rackId, rackUnitStart: 10, rackSize: 3, rackFace: "front" });
    const msg = await errMsg(() =>
      validatePlacement({ rackId, rackUnitStart: 12, rackSize: 1, rackFace: "front", locationId }),
    );
    expect(msg).toMatch(/collides with occupant\.internal/);
    expect(msg).toMatch(/U10–U12/);
  });

  it("treats a range as overlapping only where it actually overlaps", async () => {
    // U13 is free: the occupant holds U10–U12 (front).
    await validatePlacement({ rackId, rackUnitStart: 13, rackSize: 1, rackFace: "front", locationId });
  });

  it("lets front and back share the same U", async () => {
    await makeServer("back-row.internal", { rackId, rackUnitStart: 20, rackSize: 2, rackFace: "back" });
    await validatePlacement({ rackId, rackUnitStart: 20, rackSize: 1, rackFace: "front", locationId });
    // …but a "both" device does collide with either face.
    const msg = await errMsg(() =>
      validatePlacement({ rackId, rackUnitStart: 21, rackSize: 1, rackFace: "both", locationId }),
    );
    expect(msg).toMatch(/collides with back-row\.internal/);
  });

  it("lets two devices share a U when either one has no unit marked", async () => {
    await makeServer("no-unit.internal", { rackId, rackUnitStart: null });
    // Rack known but unpositioned must not block anyone.
    await validatePlacement({ rackId, rackUnitStart: 30, rackSize: 1, rackFace: "front", locationId });
  });

  it("ignores a soft-deleted server's U when checking collisions", async () => {
    await makeServer("ghost.internal", {
      rackId: rack2Id, rackUnitStart: 3, rackSize: 2, rackFace: "front", deletedAt: new Date(),
    });
    await validatePlacement({ rackId: rack2Id, rackUnitStart: 3, rackSize: 1, rackFace: "front", locationId });
  });

  it("ignores a placement in a different rack", async () => {
    await makeServer("elsewhere.internal", { rackId: rack2Id, rackUnitStart: 4, rackSize: 1, rackFace: "front" });
    await validatePlacement({ rackId, rackUnitStart: 4, rackSize: 1, rackFace: "front", locationId });
  });

  it("excludes the server being edited from its own collision check", async () => {
    const id = await makeServer("mover.internal", { rackId, rackUnitStart: 35, rackSize: 2, rackFace: "front" });
    await validatePlacement({
      serverId: id, rackId, rackUnitStart: 35, rackSize: 2, rackFace: "front", locationId,
    });
  });
});

describe("freeRun", () => {
  it("finds the longest contiguous run of free U, not the count of free U", () => {
    const occupied = new Set([1, 2, 3, 7, 8]);
    const { free, longest } = freeRun(occupied, 10);
    expect(free).toEqual([4, 5, 6, 9, 10]);
    expect(longest).toBe(3);
  });

  it("reports 0 when the rack is fully packed", () => {
    const { free, longest } = freeRun(new Set([1, 2, 3]), 3);
    expect(free).toEqual([]);
    expect(longest).toBe(0);
  });

  it("reports the full height for an empty rack", () => {
    expect(freeRun(new Set(), 4).longest).toBe(4);
  });
});

describe("createServer / updateServer placement plumbing", () => {
  it("stores the placement on create and returns it on the DTO", async () => {
    const dto = await createServer({
      hostname: "placed.internal", ip: "192.0.2.6", username: "ops",
      locationId, rackId, rackUnitStart: 40, rackSize: 2, rackFace: "front",
    } as any);
    serverIds.push(dto.id);
    expect(dto.rack?.id).toBe(rackId);
    expect(dto.rackUnitStart).toBe(40);
    expect(dto.rackSize).toBe(2);
    expect(dto.rackFace).toBe("front");
  });

  it("rejects a create whose placement collides, without creating the server", async () => {
    const before = await prisma.server.count({ where: { hostname: "clasher.internal" } });
    const msg = await errMsg(() =>
      createServer({
        hostname: "clasher.internal", ip: "192.0.2.7", username: "ops",
        locationId, rackId, rackUnitStart: 40, rackSize: 1, rackFace: "front",
      } as any),
    );
    expect(msg).toMatch(/collides with placed\.internal/);
    expect(await prisma.server.count({ where: { hostname: "clasher.internal" } })).toBe(before);
  });

  it("audits a placement change with old and new values", async () => {
    const id = await makeServer("audited.internal");
    await updateServer(id, { rackId, rackUnitStart: 1, rackSize: 1, rackFace: "front" } as any, {
      actorEmail: "actor@example.com",
    });
    const row = await prisma.auditLog.findFirst({
      where: { action: "server.placement_update", entityId: String(id) },
      orderBy: { id: "desc" },
    });
    expect(row).not.toBeNull();
    const after = JSON.parse(row!.afterJson!);
    expect(after.old).toBe("unmounted");
    expect(after.new).toContain("R1");
    expect(after.new).toContain("U1");
  });

  it("clears a stale unit when the server moves to a different rack", async () => {
    const id = await makeServer("re-racked.internal", { rackId, rackUnitStart: 2, rackSize: 1, rackFace: "front" });
    const dto = await updateServer(id, { rackId: rack2Id } as any);
    expect(dto.rack?.id).toBe(rack2Id);
    expect(dto.rackUnitStart).toBeNull();
  });

  it("clears the unit along with the rack", async () => {
    const id = await makeServer("unmounted.internal", { rackId, rackUnitStart: 6, rackSize: 1, rackFace: "front" });
    const dto = await updateServer(id, { rackId: null } as any);
    expect(dto.rack).toBeNull();
    expect(dto.rackUnitStart).toBeNull();
  });

  it("keeps an existing unit unchanged when the PATCH touches something else", async () => {
    const id = await makeServer("untouched.internal", { rackId, rackUnitStart: 8, rackSize: 1, rackFace: "front" });
    const dto = await updateServer(id, { remark: "just a note" } as any);
    expect(dto.rackUnitStart).toBe(8);
  });

  it("refuses to move a mounted server to a location its rack is not in", async () => {
    const id = await makeServer("site-drift.internal", { rackId, rackUnitStart: 9, rackSize: 1, rackFace: "front" });
    const msg = await errMsg(() => updateServer(id, { locationId: otherLocationId } as any));
    expect(msg).toMatch(/different location/);
  });

  it("defaults an unplaced server to front/1U with no rack", async () => {
    const id = await makeServer("plain.internal");
    const dto = await updateServer(id, {} as any);
    expect(dto.rack).toBeNull();
    expect(dto.rackUnitStart).toBeNull();
    expect(dto.rackSize).toBe(1);
    expect(dto.rackFace).toBe("front");
  });
});

describe("rack CRUD guards in the service", () => {
  it("refuses a duplicate rack name in the same location", async () => {
    await expect(createRack({ name: "R1", locationId } as any)).rejects.toThrow(/already exists/);
  });

  it("allows the same rack name in a different location", async () => {
    const r = await createRack({ name: "R1", locationId: otherLocationId, heightU: 42 } as any);
    rackIds.push(r.id);
    expect(r.id).not.toBe(rackId);
  });

  it("refuses to delete a rack that still has servers mounted", async () => {
    await makeServer("resident.internal", { rackId, rackUnitStart: 41, rackSize: 1, rackFace: "front" });
    await expect(deleteRack(rackId)).rejects.toThrow(/are mounted in it/);
  });

  it("refuses to shrink a rack below a mounted device and names it", async () => {
    await makeServer("tall.internal", { rackId: smallRackId, rackUnitStart: 3, rackSize: 2, rackFace: "front" });
    const msg = await errMsg(() => updateRack(smallRackId, { heightU: 2 } as any));
    expect(msg).toMatch(/Cannot shrink rack to 2U/);
    expect(msg).toMatch(/tall\.internal/);
  });

  it("refuses to move a populated rack between locations", async () => {
    await makeServer("inhabitant.internal", { rackId: rack2Id, rackUnitStart: 1, rackSize: 1, rackFace: "front" });
    await expect(updateRack(rack2Id, { locationId: otherLocationId } as any)).rejects.toThrow(/are mounted in it/);
  });
});

describe("getElevation", () => {
  let elRackId = 0;

  beforeAll(async () => {
    const r = await createRack({ name: "Elev-1", code: "E1", locationId, heightU: 8 });
    elRackId = r.id;
    rackIds.push(elRackId);
    await makeServer("el-top.internal", { rackId: elRackId, rackUnitStart: 7, rackSize: 2, rackFace: "front" });
    await makeServer("el-bottom.internal", { rackId: elRackId, rackUnitStart: 1, rackSize: 1, rackFace: "front" });
    await makeServer("el-rear.internal", { rackId: elRackId, rackUnitStart: 3, rackSize: 1, rackFace: "back" });
    await makeServer("el-both.internal", { rackId: elRackId, rackUnitStart: 5, rackSize: 1, rackFace: "both" });
    // In the rack but with no unit marked: must never appear in an elevation.
    const loose = await prisma.server.create({
      data: { hostname: "el-loose.internal", ip: "192.0.2.5", username: "ops", locationId, rackId: elRackId },
      select: { id: true },
    });
    serverIds.push(loose.id);
  });

  it("orders devices top-down (highest U first) per face", async () => {
    const el = await getElevation(elRackId);
    expect(el.front.map((d) => d.unitStart)).toEqual([7, 5, 1]);
    expect(el.back.map((d) => d.unitStart)).toEqual([5, 3]);
  });

  it("carries hostname, id, status and face on every slot", async () => {
    const el = await getElevation(elRackId);
    const slot = el.front.find((d) => d.hostname === "el-top.internal")!;
    expect(slot.serverId).toBeGreaterThan(0);
    expect(slot.size).toBe(2);
    expect(slot.face).toBe("front");
    expect(typeof slot.status).toBe("string");
  });

  it("counts a both-face device as free space on both faces", async () => {
    const el = await getElevation(elRackId);
    // front occupied: 7,8 (2U) + 5 (both) + 1 = {1,5,7,8}
    expect(el.freeUnits.front).toEqual([2, 3, 4, 6]);
    // back occupied: 5 (both) + 3 = {3,5}
    expect(el.freeUnits.back).toEqual([1, 2, 4, 6, 7, 8]);
    // front free 2,3,4,6 → longest run 3 (U2–U4)
    expect(el.longestFreeRunU.front).toBe(3);
    // back free 1,2,4,6,7,8 → longest run 3 (U6–U8)
    expect(el.longestFreeRunU.back).toBe(3);
  });

  it("omits devices in the rack whose unit is not marked", async () => {
    const el = await getElevation(elRackId);
    const all = [...el.front, ...el.back].map((d) => d.hostname);
    expect(all).not.toContain("el-loose.internal");
  });

  it("404s for an unknown rack", async () => {
    await expect(getElevation(999_999)).rejects.toThrow(/not found/);
  });

  it("never reports the same U as both free and occupied", async () => {
    const el = await getElevation(elRackId);
    const occupied = new Set<number>();
    for (const d of el.front) for (let u = d.unitStart; u < d.unitStart + d.size; u++) occupied.add(u);
    for (const u of el.freeUnits.front) expect(occupied.has(u)).toBe(false);
    expect(occupied.size + el.freeUnits.front.length).toBe(8);
  });
});
