import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import net from "node:net";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { createApp } from "../app.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * Triage: turning a scan observation into an inventory row, and making a host
 * stop coming back.
 *
 * The two properties that matter most here are the negative ones:
 *   - a promoted server has NO credential (a scan proves an open port, not
 *     that a login works, and an inventory row that implies otherwise is a
 *     lie), and
 *   - an ignored (address, port) never resurfaces as "new" in a LATER scan,
 *     which is the difference between an ignore set and a filter on one page.
 */

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

let sshPort: number;
let openPorts: number[] = [];

async function openListener(): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = net.createServer((s) => {
    s.on("error", () => undefined);
    s.write("SSH-2.0-OpenSSH_9.6\r\n");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

let listeners: { close: () => Promise<void> }[] = [];

beforeAll(async () => {
  listeners = [];
  const a = await openListener();
  const b = await openListener();
  listeners.push(a, b);
  openPorts = [a.port, b.port];
  sshPort = a.port;
});

afterAll(async () => {
  for (const l of listeners) await l.close();
});

const shipped = {
  rate: env.DISCOVERY_MAX_PROBES_PER_SECOND,
  reverse: env.DISCOVERY_REVERSE_DNS,
  enabled: env.DISCOVERY_ENABLED,
};

beforeEach(async () => {
  resetRateLimits();
  // Every scan here targets loopback, so the address is the same in each test.
  // Promotion refuses to create a second row for an address already in
  // inventory, so the fixture has to start clean or the tests order-depend.
  await prisma.server.deleteMany({ where: { ip: "127.0.0.1" } });
  await prisma.discoveryIgnored.deleteMany({});
  env.DISCOVERY_ENABLED = true;
  env.DISCOVERY_REVERSE_DNS = false;
  env.DISCOVERY_MAX_PROBES_PER_SECOND = 500;
});

afterEach(() => {
  env.DISCOVERY_MAX_PROBES_PER_SECOND = shipped.rate;
  env.DISCOVERY_REVERSE_DNS = shipped.reverse;
  env.DISCOVERY_ENABLED = shipped.enabled;
});

async function runScan(cidr: string, ports: number[], extra: Record<string, unknown> = {}) {
  const res = await app.request("/api/v1/discovery/scans", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await auth("admin")) },
    body: JSON.stringify({ cidr, ports, ...extra }),
  });
  if (res.status !== 202) throw new Error(`scan start failed: ${res.status} ${await res.text()}`);
  const { scanId } = (await res.json()) as { scanId: number };
  const deadline = Date.now() + 25_000;
  for (;;) {
    const row = await prisma.discoveryScan.findUnique({ where: { id: scanId } });
    if (row && row.status !== "queued" && row.status !== "running") return { scanId, row };
    if (Date.now() > deadline) throw new Error(`scan ${scanId} did not finish`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function results(scanId: number) {
  const res = await app.request(`/api/v1/discovery/scans/${scanId}/results`, { headers: await auth("admin") });
  return (await res.json()) as {
    items: {
      id: number;
      address: string;
      port: number;
      reachable: boolean;
      promotionState: string;
      sshBanner: string | null;
    }[];
  };
}

describe("promotion", () => {
  it("creates an UNAUTHENTICATED server and links the result to it", async () => {
    const { scanId } = await runScan("127.0.0.1/32", [sshPort], { sshBannerPorts: [sshPort] });
    const { items } = await results(scanId);
    expect(items).toHaveLength(1);
    expect(items[0]?.sshBanner).toBe("SSH-2.0-OpenSSH_9.6");

    const res = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [items[0]!.id], purpose: "unknown, found by scan" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { created: { serverId: number; hostname: string }[]; skipped: unknown[] };
    expect(body.created).toHaveLength(1);
    expect(body.skipped).toEqual([]);
    expect(body.created[0]?.hostname).toBe("detected-127-0-0-1");

    const server = await prisma.server.findUnique({ where: { id: body.created[0]!.serverId } });
    expect(server?.ip).toBe("127.0.0.1");
    expect(server?.sshPort).toBe(sshPort);
    expect(server?.passwordEnc).toBeNull(); // the whole point
    expect(server?.username).toBe("root"); // default, no credential attached
    expect(server?.remark).toContain(`discovery scan #${scanId}`);
    expect(server?.remark).toContain("SSH-2.0-OpenSSH_9.6");
    expect(server?.purpose).toBe("unknown, found by scan");
    expect(server?.cloudSyncManaged).toBe(false);

    const [row] = await prisma.discoveryResult.findMany({ where: { scanId } });
    expect(row?.promotionState).toBe("promoted");
    expect(row?.promotedServerId).toBe(body.created[0]!.serverId);

    const audit = await prisma.auditLog.findFirst({ where: { action: "discovery.promote" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.afterJson ?? "{}")).toMatchObject({ hasPassword: false });
  });

  it("honours an explicit hostname and username, and keeps them unique", async () => {
    const { scanId } = await runScan("127.0.0.1/32", [openPorts[1]!]);
    const { items } = await results(scanId);
    const res = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [items[0]!.id], hostname: "mystery-box", username: "admin" }),
    });
    const body = (await res.json()) as { created: { serverId: number; hostname: string }[] };
    const server = await prisma.server.findUnique({ where: { id: body.created[0]!.serverId } });
    expect(server?.hostname).toBe("mystery-box");
    expect(server?.username).toBe("admin");
  });

  it("skips unreachable and already-promoted results instead of failing the batch", async () => {
    // One reachable port and one closed port: the closed one must be refused.
    const deadSrv = net.createServer();
    await new Promise<void>((r) => deadSrv.listen(0, "127.0.0.1", r));
    const deadPort = (deadSrv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => deadSrv.close(() => r()));

    const { scanId } = await runScan("127.0.0.1/32", [sshPort, deadPort]);
    const { items } = await results(scanId);
    const live = items.find((i) => i.reachable)!;
    const dead = items.find((i) => !i.reachable)!;

    const first = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [dead.id, live.id] }),
    });
    const body = (await first.json()) as { created: unknown[]; skipped: { reason: string }[] };
    expect(body.created).toHaveLength(1);
    expect(body.skipped).toHaveLength(1);
    expect(body.skipped[0]?.reason).toMatch(/not reachable/i);

    // Second call: same result, now already promoted.
    const again = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [live.id] }),
    });
    const againBody = (await again.json()) as { created: unknown[]; skipped: { reason: string }[] };
    expect(againBody.created).toEqual([]);
    expect(againBody.skipped[0]?.reason).toMatch(/already/i);
    // ...and no second inventory row was created for the same address.
    expect(await prisma.server.count({ where: { ip: "127.0.0.1", deletedAt: null } })).toBe(1);
  });

  it("links rather than duplicates when the address is already in inventory", async () => {
    const existing = await prisma.server.create({
      data: { hostname: "hand-added", ip: "127.0.0.1", username: "root" },
      select: { id: true },
    });
    // A scan result from a fresh scan of the same address.
    const { scanId } = await runScan("127.0.0.1/32", [sshPort]);
    const res = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: (await results(scanId)).items.map((i) => i.id) }),
    });
    const body = (await res.json()) as { created: unknown[]; skipped: { reason: string }[] };
    expect(body.created).toEqual([]);
    expect(body.skipped[0]?.reason).toContain(`#${existing!.id}`);

    const rows = await prisma.discoveryResult.findMany({ where: { scanId, promotedServerId: existing!.id } });
    expect(rows.length).toBeGreaterThan(0);
    expect(await prisma.server.count({ where: { ip: "127.0.0.1", deletedAt: null } })).toBe(1);
  });

  it("rejects a location that does not exist", async () => {
    const { scanId } = await runScan("127.0.0.1/32", [sshPort]);
    const { items } = await results(scanId);
    const res = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [items[0]!.id], locationId: 999_999 }),
    });
    expect(res.status).toBe(400);
  });

  it("ignores results, and the ignore survives into the NEXT scan", async () => {
    const { scanId } = await runScan("127.0.0.1/32", [sshPort]);
    const { items } = await results(scanId);
    const target = items.find((i) => i.port === sshPort)!;

    const ign = await app.request("/api/v1/discovery/results/ignore", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [target.id], reason: "bastion, expected" }),
    });
    expect(ign.status).toBe(200);
    expect(((await ign.json()) as { ignored: number }).ignored).toBe(1);

    const listed = await app.request("/api/v1/discovery/ignored", { headers: await auth("admin") });
    const listBody = (await listed.json()) as {
      items: { address: string; port: number; reason: string | null }[];
    };
    expect(listBody.items.some((i) => i.address === "127.0.0.1" && i.port === sshPort && i.reason === "bastion, expected")).toBe(true);

    // The durability claim: a NEW scan writes its row as already-ignored.
    const next = await runScan("127.0.0.1/32", [sshPort]);
    const nextResults = await results(next.scanId);
    const againRow = nextResults.items.find((i) => i.port === sshPort)!;
    expect(againRow.reachable).toBe(true);
    expect(againRow.promotionState).toBe("ignored");

    // Removing the entry un-sticks those rows.
    const del = await app.request(`/api/v1/discovery/ignored/127.0.0.1/${sshPort}`, {
      method: "DELETE",
      headers: await auth("admin"),
    });
    expect(del.status).toBe(200);
    const after = await results(next.scanId);
    expect(after.items.find((i) => i.port === sshPort)?.promotionState).toBe("new");
    expect((await prisma.discoveryIgnored.count({ where: { port: sshPort } }))).toBe(0);
  });

  it("reports unknown results as skipped, not as a created server", async () => {
    const res = await app.request("/api/v1/discovery/results/promote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ resultIds: [999_999] }),
    });
    // 200, not 201: nothing was created. The reason is per-result, because a
    // batch of 40 must not fail wholesale over one stale row.
    expect(res.status).toBe(200);
    const body = (await res.json()) as { created: unknown[]; skipped: { reason: string }[] };
    expect(body.created).toEqual([]);
    expect(body.skipped[0]?.reason).toMatch(/not found/i);
    const del = await app.request("/api/v1/discovery/ignored/10.9.9.9/22", {
      method: "DELETE",
      headers: await auth("admin"),
    });
    expect([404, 200]).toContain(del.status);
  });
});

describe("discovery route RBAC", () => {
  const routes: { method: string; path: string; body?: unknown }[] = [
    { method: "GET", path: "/api/v1/discovery/limits" },
    { method: "GET", path: "/api/v1/discovery/scans" },
    { method: "POST", path: "/api/v1/discovery/scans", body: { cidr: "10.0.0.0/30" } },
    { method: "POST", path: "/api/v1/discovery/results/promote", body: { resultIds: [1] } },
    { method: "POST", path: "/api/v1/discovery/results/ignore", body: { resultIds: [1] } },
    { method: "GET", path: "/api/v1/discovery/ignored" },
    { method: "DELETE", path: "/api/v1/discovery/ignored/10.0.0.1/22" },
  ];

  it("gives every non-admin 403 on every discovery route", async () => {
    for (const role of ["editor", "viewer"] as Role[]) {
      for (const r of routes) {
        const res = await app.request(r.path, {
          method: r.method,
          headers: { ...(r.body ? { "content-type": "application/json" } : {}), ...(await auth(role)) },
          ...(r.body ? { body: JSON.stringify(r.body) } : {}),
        });
        expect(res.status, `${role} ${r.method} ${r.path}`).toBe(403);
      }
    }
  });

  it("requires a session", async () => {
    for (const r of routes) {
      const res = await app.request(r.path, { method: r.method });
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
    }
  });
});
