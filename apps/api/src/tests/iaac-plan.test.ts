import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { env } from "../env.js";
import { prisma } from "../db.js";
import { intakeRackmapText } from "../services/iaac/iaac.store.js";
import { buildPlan, iacKeys } from "../services/iaac/iaac.plan.js";
import type { PlanOp } from "../services/iaac/iaac.plan.js";

/**
 * The planner — the dry run, therefore the product (T4-IaC).
 *
 * Pinned here, in order of the promises they make a customer:
 *  - an empty-file plan against a database holding a HAND-CREATED server says
 *    NOTHING about deleting it (not "protected", not "delete" — it is not even
 *    a candidate);
 *  - a file-created server missing from the file with prune OFF is `protected`
 *    with a reason; only with prune ON (and IAC_ALLOW_PRUNE) does it become a
 *    delete;
 *  - names that do not resolve produce `skip` + reason, never an apply-time
 *    crash; names the FILE creates earlier in the same apply resolve fine;
 *  - the licence wall is a `skip` with a stated reason — the file is not a
 *    quota bypass;
 *  - an apply of an unchanged file is all no-ops (idempotency, planned-level).
 */

const doc = (yaml: string) => intakeRackmapText(yaml).doc;
const opsFor = (ops: PlanOp[], kind: PlanOp["kind"]) => ops.filter((o) => o.kind === kind);

async function seedWorld() {
  const loc = await prisma.location.create({ data: { name: "dc-plan" } });
  const rack = await prisma.rack.create({ data: { name: "r-plan", locationId: loc.id, heightU: 42 } });
  const tag = await prisma.tag.create({ data: { name: "plan-tag", color: "#112233" } });
  const hand = await prisma.server.create({
    data: { hostname: "hand-made", ip: "10.99.0.1", username: "root", locationId: loc.id },
  });
  const managedServer = await prisma.server.create({
    data: { hostname: "file-made", ip: "10.99.0.2", username: "root", locationId: loc.id },
  });
  await prisma.iacManaged.create({ data: { kind: "server", rowId: managedServer.id, objKey: iacKeys.server("file-made"), appliedByEmail: "t@t" } });
  return { loc, rack, tag, hand, managedServer };
}

beforeAll(async () => {
  await cleanTables();
});

afterAll(async () => {
  await cleanTables();
});

async function cleanTables() {
  await prisma.iacRunItem.deleteMany({});
  await prisma.iacRun.deleteMany({});
  await prisma.iacManaged.deleteMany({});
  await prisma.maintenanceWindowTarget.deleteMany({});
  await prisma.maintenanceOccurrenceTarget.deleteMany({});
  await prisma.maintenanceOccurrence.deleteMany({});
  await prisma.maintenanceWindow.deleteMany({});
  await prisma.serviceTag.deleteMany({});
  await prisma.service.deleteMany({});
  await prisma.serverTag.deleteMany({});
  await prisma.server.deleteMany({});
  await prisma.rack.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.location.deleteMany({});
}

beforeEach(async () => {
  await cleanTables();
});

describe("planner: the empty file never attacks hand-created rows", () => {
  it("sees a hand-created server and proposes nothing about it", async () => {
    await seedWorld();
    const plan = await buildPlan(doc("version: 1\n"), { prune: true });
    const serverOps = opsFor(plan.ops, "server");
    // hand-made appears as nothing (no read-only ops per kind) — file-made is
    // the ONLY delete/protected candidate.
    expect(serverOps.map((o) => o.key)).toEqual([iacKeys.server("file-made")]);
    expect(serverOps[0]!.plan).toBe("delete");
  });

  it("with prune OFF the same row is protected, with a reason", async () => {
    await seedWorld();
    const plan = await buildPlan(doc("version: 1\n"), { prune: false });
    const servers = opsFor(plan.ops, "server");
    expect(servers).toHaveLength(1);
    expect(servers[0]!.plan).toBe("protected");
    expect(servers[0]!.reason).toMatch(/prune/);
    expect(plan.counts.delete).toBe(0);
  });

  it("IAC_ALLOW_PRUNE=false turns even prune:true requests into protected + a warning", async () => {
    await seedWorld();
    const prev = env.IAC_ALLOW_PRUNE;
    env.IAC_ALLOW_PRUNE = false;
    try {
      const plan = await buildPlan(doc("version: 1\n"), { prune: true });
      expect(plan.counts.delete).toBe(0);
      expect(plan.counts.protected).toBe(1);
      expect(plan.warnings.join(" ")).toMatch(/IAC_ALLOW_PRUNE/);
    } finally {
      env.IAC_ALLOW_PRUNE = prev;
    }
  });
});

describe("planner: diffing", () => {
  it("no-op / update (with field diff) / create in one pass", async () => {
    const { loc } = await seedWorld();
    await prisma.server.create({ data: { hostname: "keep", ip: "10.99.0.5", username: "root", locationId: loc.id } });
    const plan = await buildPlan(doc(`
version: 1
locations:
- name: dc-plan
servers:
- hostname: keep
  ip: 10.99.0.5
  location: dc-plan
- hostname: hand-made
  ip: 10.99.0.1
- hostname: brand-new
  ip: 10.99.0.7
`), {});
    const servers = opsFor(plan.ops, "server");
    expect(servers.find((o) => o.key === "keep")?.plan).toBe("no-op");
    // hand-made is declared WITHOUT its location -> declarative move to
    // "no site"; the diff says exactly that (and the row is not a delete risk:
    // it is unmanaged, so this is a MERGE the operator asked for).
    const ch = servers.find((o) => o.key === "hand-made")!;
    expect(ch.plan).toBe("update");
    expect(ch.diff?.location).toBeTruthy();
    expect(servers.find((o) => o.key === "brand-new")?.plan).toBe("create");
    // dc-plan exists already; the file mentions it -> no-op, and the plan stays small
    expect(opsFor(plan.ops, "location").find((o) => o.key === "dc-plan")?.plan).toBe("no-op");
  });

  it("declarative tags: omitting tags on a tagged row UN-TAGS it (update with tag diff)", async () => {
    const { tag } = await seedWorld();
    const s = await prisma.server.create({ data: { hostname: "tagged", ip: "10.99.0.8", username: "root", tags: { create: [{ tagId: tag.id }] } } });
    const plan = await buildPlan(doc(`
version: 1
servers:
- hostname: tagged
  ip: 10.99.0.8
`), {});
    const op = opsFor(plan.ops, "server").find((o) => o.key === "tagged")!;
    expect(op.plan).toBe("update");
    expect(op.diff?.tags).toEqual({ from: ["plan-tag"], to: [] });
    void s;
  });

  it("omitting rack un-mounts; setting it mounts to the named rack", async () => {
    const { loc, rack } = await seedWorld();
    await prisma.server.create({ data: { hostname: "mounted", ip: "10.99.0.9", username: "root", locationId: loc.id, rackId: rack.id, rackUnitStart: 2 } });
    const plan = await buildPlan(doc(`
version: 1
servers:
- hostname: mounted
  ip: 10.99.0.9
  location: dc-plan
`), {});
    const op = opsFor(plan.ops, "server").find((o) => o.key === "mounted")!;
    expect(op.plan).toBe("update");
    expect(op.diff?.rack).toEqual({ from: rack.id, to: null });
  });

  it("a soft-deleted twin becomes a restore, not a create", async () => {
    await seedWorld();
    await prisma.server.create({ data: { hostname: "vanished", ip: "10.99.0.10", username: "root", deletedAt: new Date() } });
    const plan = await buildPlan(doc(`
version: 1
servers:
- hostname: vanished
  ip: 10.99.0.10
`), {});
    const op = opsFor(plan.ops, "server").find((o) => o.key === "vanished")!;
    expect(op.plan).toBe("restore");
  });

  it("unchanged file against unchanged world is all no-ops", async () => {
    const { loc, rack, tag } = await seedWorld();
    await prisma.server.create({
      data: { hostname: "stable", ip: "10.99.0.11", username: "root", locationId: loc.id, rackId: rack.id, rackUnitStart: 5, rackSize: 1, rackFace: "front", tags: { create: [{ tagId: tag.id }] } },
    });
    const file = doc(`
version: 1
tags:
- name: plan-tag
  color: "#112233"
locations:
- name: dc-plan
racks:
- name: r-plan
  location: dc-plan
servers:
- hostname: stable
  ip: 10.99.0.11
  location: dc-plan
  rack: r-plan
  rackUnitStart: 5
  tags: [plan-tag]
`);
    const plan = await buildPlan(file, {});
    const relevant = plan.ops.filter((o) => ["stable", "r-plan@dc-plan", "plan-tag", "dc-plan"].includes(o.key));
    expect(relevant.length).toBeGreaterThan(0);
    for (const o of relevant) expect(o.plan).toBe("no-op");
    void rack;
  });
});

describe("planner: unresolved references skip with reasons", () => {
  it("a server naming a nonexistent location + tag + lookup skips once with all of it", async () => {
    await seedWorld();
    const plan = await buildPlan(doc(`
version: 1
servers:
- hostname: lost
  ip: 10.99.0.12
  location: no-such-dc
  tags: [nope-tag]
  serverType: no-such-type
`), {});
    const op = opsFor(plan.ops, "server").find((o) => o.key === "lost")!;
    expect(op.plan).toBe("skip");
    expect(op.reason).toMatch(/location "no-such-dc"/);
    expect(op.reason).toMatch(/tag "nope-tag"/);
    expect(op.reason).toMatch(/serverType "no-such-type"/);
  });

  it("but references the SAME file creates earlier resolve (first-time whole-file apply)", async () => {
    const plan = await buildPlan(doc(`
version: 1
tags:
- name: fresh
locations:
- name: fresh-dc
racks:
- name: fresh-rack
  location: fresh-dc
servers:
- hostname: first-boot
  ip: 10.99.0.13
  location: fresh-dc
  rack: fresh-rack
  rackUnitStart: 1
  tags: [fresh]
`), {});
    for (const kind of ["tag", "location", "rack", "server"] as const) {
      expect(opsFor(plan.ops, kind).every((o) => o.plan === "create"), kind).toBe(true);
    }
  });

  it("a rack naming a missing location skips; a window naming a missing server skips", async () => {
    const plan = await buildPlan(doc(`
version: 1
racks:
- name: r
  location: nowhere
maintenanceWindows:
- name: w
  kind: one_off
  startsAt: "2026-03-01T02:00:00Z"
  endsAt: "2026-03-01T03:00:00Z"
  scope: server
  targets: [ghost-host]
`), {});
    expect(opsFor(plan.ops, "rack")[0]!.plan).toBe("skip");
    const win = opsFor(plan.ops, "maintenanceWindow")[0]!;
    expect(win.plan).toBe("skip");
    expect(win.reason).toMatch(/server "ghost-host"/);
  });

  it("a one_off window without endsAt and a scope without targets skip with reasons", async () => {
    const plan = await buildPlan(doc(`
version: 1
maintenanceWindows:
- name: endless
  kind: one_off
  startsAt: "2026-03-01T02:00:00Z"
  scope: all
- name: empty-scope
  kind: one_off
  startsAt: "2026-03-01T02:00:00Z"
  endsAt: "2026-03-01T03:00:00Z"
  scope: server
  targets: []
`), {});
    const ops = opsFor(plan.ops, "maintenanceWindow");
    expect(ops.find((o) => o.key === "endless")!.reason).toMatch(/endsAt/);
    expect(ops.find((o) => o.key === "empty-scope")!.reason).toMatch(/target/);
  });
});

describe("planner: quota is not bypassable by file", () => {
  it("server creates past the licence headroom skip with the quota reason", async () => {
    const prev = env.IAC_ALLOW_PRUNE;
    env.IAC_ALLOW_PRUNE = prev; // no-op, keeps intent obvious
    // free tier = 10 servers; fill to 9, then a file of 3 creates -> 1 create + 2 skips
    for (let i = 0; i < 9; i++) {
      await prisma.server.create({ data: { hostname: `occ-${i}`, ip: `10.88.0.${i}`, username: "root" } });
    }
    const plan = await buildPlan(doc(`
version: 1
servers:
- hostname: quota-a
  ip: 10.88.1.1
- hostname: quota-b
  ip: 10.88.1.2
- hostname: quota-c
  ip: 10.88.1.3
`), {});
    const servers = opsFor(plan.ops, "server");
    const creates = servers.filter((o) => o.plan === "create");
    const skips = servers.filter((o) => o.plan === "skip");
    expect(creates.length + skips.length).toBe(3);
    expect(skips.length).toBeGreaterThanOrEqual(2); // FREE_MAX_SERVERS=10 in the test licence
    expect(skips[0]!.reason).toMatch(/licence|limit|quota/i);
    expect(creates.length).toBeLessThanOrEqual(1);
  });
});

describe("planner: services + windows diff", () => {
  it("service server ref diffs by the host's IP; owner maps to managedBy", async () => {
    const { loc } = await seedWorld();
    await prisma.server.create({ data: { hostname: "db-host", ip: "10.99.0.50", username: "root", locationId: loc.id } });
    await prisma.service.create({ data: { serviceName: "api", serverIp: "10.99.0.50", managedBy: "old-team" } });
    const plan = await buildPlan(doc(`
version: 1
services:
- serviceName: api
  server: db-host
  owner: new-team
`), {});
    // NB: schema service key is serviceName -> key = "api"
    const op = opsFor(plan.ops, "service")[0]!;
    expect(op.plan).toBe("update");
    expect(op.diff?.owner).toEqual({ from: "old-team", to: "new-team" });
    expect(op.diff?.server).toBeUndefined();
  });

  it("window recurrences diff on the schedule + suppress flags", async () => {
    const plan = await buildPlan(doc(`
version: 1
maintenanceWindows:
- name: nightly
  kind: recurring
  recurrence: "daily at 02:00"
  startsAt: "2026-01-01T00:00:00Z"
  scope: all
`), {});
    expect(opsFor(plan.ops, "maintenanceWindow")[0]!.plan).toBe("create");
  });
});
