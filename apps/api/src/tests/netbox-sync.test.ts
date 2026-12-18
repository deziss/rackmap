import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { prisma } from "../db.js";
import { encryptPasswordWithVault } from "../services/vault.service.js";
import { setOutboundPolicyForTests, type OutboundPolicy } from "../lib/outbound-http.js";
import { startFakeNetBox, type FakeNetBox } from "./netbox-fake-netbox.js";
import { applyRun, runPreview } from "../services/netbox/netbox.sync.js";
import { createNetBoxClient } from "../services/netbox/netbox.client.js";
import { plan } from "../services/netbox/netbox.source.js";
import type { NetBoxTarget } from "@prisma/client";

/**
 * The sync engine against an in-process fake NetBox (a real node:http listener
 * on 127.0.0.1, so the outbound guard is genuinely on the path: the test policy
 * allowlists 127.0.0.1 and permits http exactly the way NETBOX_ALLOW_HTTP would
 * for a lab instance).
 *
 * The behaviour this file exists to pin:
 *  1. First sync writes parents before children with the EXACT payloads.
 *  2. A second sync of the unchanged fleet is ALL no-ops, zero writes.
 *  3. A rename updates the mapped object under the same local key — no twin.
 *  4. One object failing does not stop the run; children of a failed create
 *     fail with a stated reason instead of pointing at a guessed id.
 *  5. The engine NEVER deletes: a disappeared local object yields a proposed
 *     delete-candidate item and no DELETE request, ever.
 *  6. A degraded plan is refused: no writes.
 */

const TOKEN = "0123456789abcdef:0123456789abcdef0123456789abcdef01234567";

const policy: OutboundPolicy = {
  allowPrivate: true,
  allowHttp: true,
  allowlist: ["127.0.0.1"],
  lookup: async () => [{ address: "127.0.0.1", family: 4 }],
};

let fb: FakeNetBox;
let target: NetBoxTarget;
let ids: { loc: number; rack: number; tag: number; srv: number; svc: number };
const auditCtx = { actorId: null, actorEmail: "admin@inventory.local", ip: null };

beforeAll(async () => {
  fb = await startFakeNetBox();
});

afterAll(async () => {
  await fb?.close();
  setOutboundPolicyForTests(null);
});

async function provisionFakeRemote() {
  // Pre-provision the two object kinds RackMap refuses to invent.
  fb.seed("/api/dcim/device-types/", [{ id: 11, name: "PowerEdge R750" }]);
  fb.seed("/api/dcim/device-roles/", [{ id: 3, name: "Server" }]);
}

beforeEach(async () => {
  setOutboundPolicyForTests(policy);
  fb.reset();
  await provisionFakeRemote();
  await prisma.netBoxSyncItem.deleteMany({});
  await prisma.netBoxSyncRun.deleteMany({});
  await prisma.netBoxObjectMap.deleteMany({});
  await prisma.netBoxTarget.deleteMany({});
  await prisma.serverTag.deleteMany({});
  await prisma.service.deleteMany({});
  await prisma.server.deleteMany({});
  await prisma.rack.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.location.deleteMany({});
  await prisma.serverType.deleteMany({});
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "netbox." } } });

  const loc = await prisma.location.create({ data: { name: "Mumbai DC" } });
  const rack = await prisma.rack.create({ data: { name: "R04", code: "R04x", heightU: 42, locationId: loc.id } });
  const type = await prisma.serverType.create({ data: { name: "PowerEdge R750" } });
  const tag = await prisma.tag.create({ data: { name: "gpu-node" } });
  const srv = await prisma.server.create({
    data: {
      hostname: "web01",
      ip: "10.0.0.5",
      username: "root",
      domain: "corp.local",
      locationId: loc.id,
      rackId: rack.id,
      rackUnitStart: 12,
      rackSize: 1,
      serverTypeId: type.id,
    },
  });
  await prisma.serverTag.create({ data: { serverId: srv.id, tagId: tag.id } });
  const svc = await prisma.service.create({ data: { serviceName: "postgres", serverIp: "10.0.0.5", port: "5432" } });
  ids = { loc: loc.id, rack: rack.id, tag: tag.id, srv: srv.id, svc: svc.id };

  target = await prisma.netBoxTarget.create({
    data: { name: "lab", baseUrl: fb.origin, tokenEnc: encryptPasswordWithVault(TOKEN), deviceRoleName: "Server" },
  });
});

afterEach(() => {
  setOutboundPolicyForTests(null);
});

function key(type: string, id: number) {
  return `${type}:${id}`;
}

async function syncNow() {
  const run = await prisma.netBoxSyncRun.create({ data: { targetId: target.id, requestedByEmail: auditCtx.actorEmail } });
  await applyRun(run.id, target.id, policy);
  return prisma.netBoxSyncRun.findUniqueOrThrow({ where: { id: run.id } });
}

describe("first sync", () => {
  it("previews exactly the mapped contract, parents before children", async () => {
    const p = await runPreview(target, auditCtx, policy);
    expect(p.degraded).toBe(false);
    expect(p.counts).toMatchObject({ create: 6, update: 0, noop: 0, skip: 0, deleteCandidate: 0 });
    expect(p.items.map((i) => i.objectType)).toEqual(["tag", "site", "rack", "ip_address", "device", "service"]);
    expect(p.version).toBe("4.0.6");
  });

  it("writes the exact sequence and payloads; same-run FKs resolve to created ids", async () => {
    const run = await syncNow();
    expect(run.status).toBe("completed");
    expect(run).toMatchObject({ created: 6, updated: 0, noops: 0, skipped: 0, failed: 0, deleteCandidates: 0 });
    const writes = fb.requests().filter((r) => r.method !== "GET");
    expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/extras/tags/",
      "POST /api/dcim/sites/",
      "POST /api/dcim/racks/",
      "POST /api/ipam/ip-addresses/",
      "POST /api/dcim/devices/",
      "POST /api/ipam/services/",
    ]);
    for (const w of writes) expect(w.hasAuthHeader).toBe(true);
    // The fake assigns ids in arrival order starting at 100 (the two seeded
    // fixtures carry explicit ids), so every same-run FK is predictable.
    const body = (i: number) => JSON.parse(writes[i]!.body) as Record<string, unknown>;
    expect(body(0)).toEqual({ name: "gpu-node" });
    expect(body(1)).toEqual({ name: "Mumbai DC" });
    expect(body(2)).toEqual({ name: "R04", facility_id: "R04x", u_height: 42, site: { id: 101 } });
    expect(body(3)).toEqual({ address: "10.0.0.5/32", dns_name: "web01.corp.local" });
    expect(body(4)).toEqual({
      name: "web01",
      device_type: { id: 11 },
      device_role: { id: 3 },
      site: { id: 101 },
      rack: { id: 102 },
      position: 12,
      face: "front",
      primary_ip4: { id: 103 },
      tags: ["gpu-node"],
    });
    expect(body(5)).toEqual({ name: "service-postgres", ip: { id: 103 }, ports: [5432] });
  });

  it("records every written payload, persists map rows, stamps the target", async () => {
    await syncNow();
    const maps = await prisma.netBoxObjectMap.findMany({ orderBy: { id: "asc" } });
    expect(maps.map((m) => m.localKey).sort()).toEqual(
      [key("tag", ids.tag), key("site", ids.loc), key("rack", ids.rack), key("ip_address", ids.srv), key("device", ids.srv), key("service", ids.svc)].sort(),
    );
    for (const m of maps) expect(m.remoteId).toBeGreaterThan(0);
    const items = await prisma.netBoxSyncItem.findMany({ orderBy: [{ order: "asc" }, { id: "asc" }] });
    expect(items.length).toBe(6);
    expect(items.every((i) => i.status === "created")).toBe(true);
    const deviceItem = items.find((i) => i.localKey === key("device", ids.srv))!;
    expect((deviceItem.payload as { tags: string[] }).tags).toEqual(["gpu-node"]);
    const tgt = await prisma.netBoxTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(tgt.lastSyncRunId).not.toBeNull();
    expect(tgt.netboxVersion).toBe("4.0.6");
  });
});

describe("idempotency", () => {
  it("a second sync of the unchanged fleet is all no-ops and issues ZERO writes", async () => {
    await syncNow();
    const seenSoFar = fb.requests().length;
    const run2 = await syncNow();
    expect(run2.status).toBe("completed");
    expect(run2).toMatchObject({ created: 0, updated: 0, noops: 6, skipped: 0, failed: 0 });
    expect(fb.requests().slice(seenSoFar).filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("renaming the server updates THE mapped device (same remote id) — never a twin", async () => {
    await syncNow();
    const deviceMap = await prisma.netBoxObjectMap.findFirstOrThrow({ where: { localKey: key("device", ids.srv) } });
    await prisma.server.update({ where: { id: ids.srv }, data: { hostname: "web01-renamed" } });
    const run = await syncNow();
    // Two updates, both honest: the device's name and the ip-address's dns_name
    // (dns_name mirrors the FQDN, which embeds the hostname). Same local keys,
    // same remote ids — the rename never creates a twin.
    expect(run).toMatchObject({ updated: 2, created: 0, noops: 4, failed: 0 });
    const patch = fb.requests().find((r) => r.method === "PATCH" && r.path.startsWith("/api/dcim/devices/"))!;
    expect(patch.path).toBe(`/api/dcim/devices/${deviceMap.remoteId}/`);
    expect(JSON.parse(patch.body)).toMatchObject({ name: "web01-renamed" });
    const devices = fb.stored("/api/dcim/devices/");
    expect(devices.length).toBe(1);
    expect(devices[0]).toMatchObject({ id: deviceMap.remoteId, name: "web01-renamed" });
  });
});

describe("failures, skips and the deletion rule", () => {
  it("a failed rack create does not stop the run; its device fails with a stated reason", async () => {
    fb.failNext("/api/dcim/racks/", 400, { site: ["injected"] });
    const run = await syncNow();
    expect(run.status).toBe("completed_with_errors");
    expect(run).toMatchObject({ failed: 2, created: 4 });
    const items = await prisma.netBoxSyncItem.findMany({ orderBy: { id: "asc" } });
    const failedRack = items.find((i) => i.localKey === key("rack", ids.rack))!;
    expect(failedRack).toMatchObject({ status: "failed", planned: "create" });
    expect(failedRack.reason).toMatch(/injected/);
    const dev = items.find((i) => i.localKey === key("device", ids.srv))!;
    expect(dev.status).toBe("failed");
    expect(dev.reason).toMatch(/rack:/);
    expect(dev.reason).toMatch(/guessed id|not created in this run/i);
    // And the run carried on past the failures:
    expect(items.find((i) => i.localKey === key("service", ids.svc))!.status).toBe("created");
  });

  it("a server whose ServerType has no remote device_type is skipped with the stated reason", async () => {
    await prisma.server.update({ where: { id: ids.srv }, data: { serverTypeId: null } });
    const p = await runPreview(target, auditCtx, policy);
    const dev = p.items.find((i) => i.objectType === "device")!;
    expect(dev.planned).toBe("skip");
    expect(dev.reason).toMatch(/does not invent device types/);
    const run = await syncNow();
    expect(run).toMatchObject({ skipped: 1, created: 5, failed: 0 });
    expect(fb.requests().some((r) => r.method === "POST" && r.path === "/api/dcim/devices/")).toBe(false);
  });

  it("a local object that disappears yields a PROPOSAL, and no DELETE is ever sent", async () => {
    await syncNow();
    await prisma.serverTag.deleteMany({});
    await prisma.tag.deleteMany({});
    const p = await runPreview(target, auditCtx, policy);
    const cand = p.items.find((i) => i.planned === "delete-candidate")!;
    expect(cand.localKey).toBe(key("tag", ids.tag));
    expect(cand.reason).toMatch(/never deletes/i);
    const before = fb.requests().length;
    const run = await syncNow();
    expect(run.deleteCandidates).toBe(1);
    expect(fb.requests().slice(before).some((r) => r.method === "DELETE")).toBe(false);
    const item = await prisma.netBoxSyncItem.findFirstOrThrow({ where: { localKey: key("tag", ids.tag), planned: "delete-candidate" } });
    expect(item.status).toBe("proposed");
  });

  it("a degraded plan (target unreachable) is REFUSED: run fails, zero writes", async () => {
    // Kill the listener so the probe genuinely cannot connect. (A throwing DNS
    // answer would NOT do: the target is an IP literal, and IP hosts are never
    // resolved — which is itself the rebinding defence.)
    const run = await prisma.netBoxSyncRun.create({ data: { targetId: target.id } });
    await fb.close();
    const p = await plan(target, createNetBoxClient({ baseUrl: target.baseUrl, token: TOKEN, policy }));
    expect(p.degraded).toBe(true);
    expect(p.reason).toMatch(/reached|NETBOX|refused|reset/i);
    await applyRun(run.id, target.id, policy);
    const finished = await prisma.netBoxSyncRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(finished.status).toBe("failed");
    expect(finished.error).toMatch(/unreliable plan|could not be reached|unreachable/i);
    expect(await prisma.netBoxSyncItem.count({ where: { runId: run.id } })).toBe(0);
    fb = await startFakeNetBox(); // restore the listener for any later file
    fb.seed("/api/dcim/device-types/", [{ id: 11, name: "PowerEdge R750" }]);
    fb.seed("/api/dcim/device-roles/", [{ id: 3, name: "Server" }]);
  });
});
