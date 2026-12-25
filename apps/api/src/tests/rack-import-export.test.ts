import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as XLSX from "xlsx";
import { prisma } from "../db.js";
import { importServers, exportServers } from "../modules/import-export/import.service.js";
import { createRack } from "../modules/racks/rack.service.js";
import { setLicenseTier, restoreLicense } from "./alert-test-utils.js";

/**
 * Rack columns on the existing server import/export (T2-12). Only the new
 * behaviour is exercised: name resolution, dry-run collision detection, and
 * that the export carries the placement back out round-trip.
 */

let locationId = 0;
let rackId = 0;
const hostnames = ["import-rack-a.internal", "import-rack-b.internal", "import-rack-c.internal"];

function sheet(rows: Record<string, unknown>[]): Buffer {
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Servers");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

const MAPPING = {
  hostname: "HOSTNAME", ip: "IP", username: "USER",
  location: "LOCATION", rack: "RACK", rackUnitStart: "RACK_UNIT_START",
  rackSize: "RACK_SIZE_U", rackFace: "RACK_FACE",
};

beforeAll(async () => {
  // importServers enforces the licence server cap (it inserts directly, so the
  // check in createServer does not cover it); this suite imports rows.
  await setLicenseTier("pro");
  const loc = await prisma.location.create({ data: { name: "Import DC" }, select: { id: true } });
  locationId = loc.id;
  const rack = await createRack({ name: "Imp-1", locationId, heightU: 10 });
  rackId = rack.id;
});

afterAll(async () => {
  await restoreLicense();
  await prisma.server.deleteMany({ where: { hostname: { in: hostnames } } });
  await prisma.rack.deleteMany({ where: { id: rackId } });
  await prisma.location.deleteMany({ where: { id: locationId } });
});

describe("server import with rack columns", () => {
  it("imports a placement by rack name within the row's location", async () => {
    const buf = sheet([{
      HOSTNAME: "import-rack-a.internal", IP: "192.0.2.41", USER: "ops",
      LOCATION: "Import DC", RACK: "Imp-1", RACK_UNIT_START: 4, RACK_SIZE_U: 2, RACK_FACE: "back",
    }]);
    const res = await importServers(buf, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", MAPPING, false, {});
    expect(res.created).toBe(1);
    const s = await prisma.server.findFirst({ where: { hostname: "import-rack-a.internal" } });
    expect(s?.rackId).toBe(rackId);
    expect(s?.rackUnitStart).toBe(4);
    expect(s?.rackSize).toBe(2);
    expect(s?.rackFace).toBe("back");
  });

  it("reports a colliding placement as a row error in dry run", async () => {
    const buf = sheet([{
      HOSTNAME: "import-rack-b.internal", IP: "192.0.2.42", USER: "ops",
      LOCATION: "Import DC", RACK: "Imp-1", RACK_UNIT_START: 5, RACK_SIZE_U: 1, RACK_FACE: "back",
    }]);
    const res = await importServers(buf, "xlsx", MAPPING, true, {});
    expect(res.created).toBe(0);
    const err = res.errors.find((e) => e.status === "error");
    expect(err?.message).toMatch(/collides with import-rack-a\.internal/);
  });

  it("errors on an unknown rack name instead of inventing one", async () => {
    const buf = sheet([{
      HOSTNAME: "import-rack-c.internal", IP: "192.0.2.43", USER: "ops",
      LOCATION: "Import DC", RACK: "Nope-9", RACK_UNIT_START: 1,
    }]);
    const res = await importServers(buf, "xlsx", MAPPING, false, {});
    expect(res.created).toBe(0);
    expect(res.errors.find((e) => e.status === "error")?.message).toMatch(/not found/);
    expect(await prisma.rack.findFirst({ where: { name: "Nope-9" } })).toBeNull();
  });

  it("exports the placement columns", async () => {
    const wb = XLSX.read(await exportServers({}), { type: "buffer" });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws);
    const row = rows.find((r) => r.HOSTNAME === "import-rack-a.internal");
    expect(row?.RACK).toBe("Imp-1");
    expect(row?.RACK_UNIT_START).toBe(4);
    expect(row?.RACK_SIZE_U).toBe(2);
    expect(row?.RACK_FACE).toBe("back");
  });
});
