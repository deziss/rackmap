import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import net from "node:net";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { createApp } from "../app.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import {
  TokenBucket,
  localRunningCount,
  pLimit,
  probeAddress,
} from "../services/discovery/scan.service.js";

/**
 * The scan engine, against real sockets.
 *
 * Everything here is a TCP connection to loopback from this process: probe
 * classification (open / refused / silent / banner) is only worth testing against
 * a real stack, because the behaviour under test is the operating system's.
 * Loopback is deliberately usable — it is classified `private`, so the default
 * policy permits it, which is also what makes a scan of "the network this install
 * is plugged into" possible with zero configuration.
 *
 * The engine probes asynchronously and detached, so the assertions wait for the
 * scan row to leave `queued`/`running` rather than sleeping a fixed time.
 */

interface FakeHost {
  port: number;
  close(): Promise<void>;
}

/** Listen and immediately close: a normal refused port looks exactly like this. */
async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

const listen = (onConnection: (s: net.Socket) => void): Promise<FakeHost> =>
  new Promise((resolve) => {
    const srv = net.createServer((s) => {
      // The probe destroys the socket as soon as it has what it came for, so a
      // write after that is expected noise, not a test failure.
      s.on("error", () => undefined);
      onConnection(s);
    });
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () =>
          new Promise<void>((r) => {
            srv.removeAllListeners("connection");
            srv.close(() => r());
          }),
      });
    });
  });

let ssh: FakeHost;
let httpListener: FakeHost;
let silent: FakeHost;
let closed: number;
const extraSockets = new Set<net.Socket>();

/** A listener that never answers, to exercise the timeout path. */
const holdOpen = (s: net.Socket) => {
  extraSockets.add(s);
  s.on("error", () => undefined);
};

beforeAll(async () => {
  ssh = await listen((s) => {
    extraSockets.add(s);
    s.write("SSH-2.0-OpenSSH_8.9p1 Ubuntu-3\r\n");
    // Keep it open briefly: a real server waits for the client's version line.
    s.setTimeout(3000, () => s.destroy());
  });
  httpListener = await listen((s) => {
    extraSockets.add(s);
    s.end("<html><body>nope</body></html>");
  });
  silent = await listen(holdOpen);
  closed = await closedPort();
});

afterEach(async () => {
  for (const s of extraSockets) s.destroy();
  extraSockets.clear();
});

afterAll(async () => {
  for (const h of [ssh, httpListener, silent]) await h.close();
});

describe("probeAddress", () => {
  it("reports an open port with a latency", async () => {
    const r = await probeAddress("127.0.0.1", ssh.port, { timeoutMs: 1000 });
    expect(r.reachable).toBe(true);
    expect(r.errorCode).toBeNull();
    expect(r.latencyMs).not.toBeNull();
    expect(r.sshBanner).toBeNull(); // no banner requested
  });

  it("reads the SSH banner only from a port that speaks SSH", async () => {
    const withBanner = await probeAddress("127.0.0.1", ssh.port, { timeoutMs: 1500, readBannerFor: true });
    expect(withBanner.reachable).toBe(true);
    expect(withBanner.sshBanner).toBe("SSH-2.0-OpenSSH_8.9p1 Ubuntu-3");

    // A non-SSH first line is NOT stored, and must not cost the timeout either.
    const started = Date.now();
    const junk = await probeAddress("127.0.0.1", httpListener.port, { timeoutMs: 5000, readBannerFor: true });
    expect(junk.reachable).toBe(true);
    expect(junk.sshBanner).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reports a refused port as unreachable with the code", async () => {
    const r = await probeAddress("127.0.0.1", closed, { timeoutMs: 1000 });
    expect(r.reachable).toBe(false);
    expect(r.errorCode).toBe("ECONNREFUSED");
    expect(r.latencyMs).toBeNull();
  });

  it("a listener that says nothing is still OPEN (reachability is TCP-level)", async () => {
    // Worth pinning down, because it is the property that makes a connect scan
    // honest: a port that accepts and stays silent is REACHABLE. Whether the
    // service behind it speaks is a different question, answered by the banner.
    const r = await probeAddress("127.0.0.1", silent.port, { timeoutMs: 500 });
    expect(r.reachable).toBe(true);
    expect(r.errorCode).toBeNull();
  });

  it("gives up on an address that never answers the SYN", async () => {
    // 10/8 is private and (on this machine) unrouted, so the handshake stalls —
    // the same path a firewalled host produces.
    const started = Date.now();
    const r = await probeAddress("10.255.255.1", 9, { timeoutMs: 400 });
    expect(r.reachable).toBe(false);
    expect(["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EACCES", "EPROBE_FAILED"]).toContain(r.errorCode);
    if (r.errorCode === "ETIMEDOUT") expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  });

  it("never rejects, even for a nonsense target", async () => {
    const r = await probeAddress("240.0.0.1", 9, { timeoutMs: 200 });
    expect(r.reachable).toBe(false);
    expect(typeof r.errorCode).toBe("string");
  });

  it("truncates a banner to the configured cap", async () => {
    const long = await listen((s) => {
      extraSockets.add(s);
      s.write(`SSH-2.0-${"A".repeat(500)}\r\n`);
    });
    try {
      const r = await probeAddress("127.0.0.1", long.port, { timeoutMs: 1500, readBannerFor: true, bannerMaxBytes: 64 });
      expect(r.sshBanner).not.toBeNull();
      expect((r.sshBanner ?? "").length).toBeLessThanOrEqual(64);
    } finally {
      await long.close();
    }
  });
});

describe("TokenBucket", () => {
  it("paces takes to the configured rate", async () => {
    const bucket = new TokenBucket(20);
    const started = Date.now();
    // Burst of 10 is granted immediately; the next 10 need ~500ms at 20/s.
    for (let i = 0; i < 20; i += 1) await bucket.take();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(3000);
  });

  it("an unlimited bucket never blocks", async () => {
    const bucket = new TokenBucket(0);
    const started = Date.now();
    for (let i = 0; i < 50; i += 1) await bucket.take();
    expect(Date.now() - started).toBeLessThan(100);
  });
});

describe("pLimit", () => {
  it("runs at most N tasks at once and never loses one", async () => {
    const limit = pLimit(3);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        limit(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return i;
        }),
      ),
    );
    expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it("a failing task does not wedge the limiter", async () => {
    const limit = pLimit(1);
    await expect(limit(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await limit(async () => "ok")).toBe("ok");
  });
});

// ── end-to-end: start a scan through the API and read the rows it wrote ──────

const shipped = {
  rate: env.DISCOVERY_MAX_PROBES_PER_SECOND,
  reverse: env.DISCOVERY_REVERSE_DNS,
  enabled: env.DISCOVERY_ENABLED,
  ceiling: env.DISCOVERY_MAX_SCAN_ADDRESSES,
  probeTimeout: env.DISCOVERY_PROBE_TIMEOUT_MS,
};

beforeEach(() => {
  resetRateLimits();
  env.DISCOVERY_MAX_SCAN_ADDRESSES = shipped.ceiling;
  env.DISCOVERY_ENABLED = true;
  env.DISCOVERY_REVERSE_DNS = false; // no resolver dependency in CI
  env.DISCOVERY_MAX_PROBES_PER_SECOND = 200;
  env.DISCOVERY_PROBE_TIMEOUT_MS = 1000;
});

afterEach(() => {
  env.DISCOVERY_MAX_PROBES_PER_SECOND = shipped.rate;
  env.DISCOVERY_REVERSE_DNS = shipped.reverse;
  env.DISCOVERY_ENABLED = shipped.enabled;
  env.DISCOVERY_MAX_SCAN_ADDRESSES = shipped.ceiling;
  env.DISCOVERY_PROBE_TIMEOUT_MS = shipped.probeTimeout;
});

async function waitForScan(scanId: number, ms = 25_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const row = await prisma.discoveryScan.findUnique({ where: { id: scanId } });
    if (row && row.status !== "queued" && row.status !== "running") return row;
    if (Date.now() > deadline) throw new Error(`scan ${scanId} did not finish: ${row?.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

let app: Awaited<ReturnType<typeof createApp>>;
let cookie: string;
const bearer = () => authHeader(cookie);

beforeAll(async () => {
  app = await createApp();
  cookie = await loginAs(app, "admin");
});

async function startScan(body: unknown, role: Role = "admin") {
  if (role !== "admin") cookie = await loginAs(app, role);
  return app.request("/api/v1/discovery/scans", {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer() },
    body: JSON.stringify(body),
  });
}

describe("discovery scan end to end", () => {
  it("probes a loopback /32 and records one row per (address, port)", async () => {
    const res = await startScan({ cidr: "127.0.0.1/32", ports: [ssh.port, httpListener.port, closed] });
    const first = await res.text();
    expect(res.status, `body: ${first}`).toBe(202);
    const body = JSON.parse(first) as { scanId: number; totalAddresses: number; totalProbes: number };
    expect(body.totalAddresses).toBe(1);
    expect(body.totalProbes).toBe(3);

    const scan = await waitForScan(body.scanId);
    expect(scan.status).toBe("completed");
    expect(scan.probesDone).toBe(3);
    expect(scan.reachableCount).toBe(1); // one ADDRESS reachable, not three rows

    const results = await prisma.discoveryResult.findMany({ where: { scanId: body.scanId }, orderBy: { port: "asc" } });
    expect(results).toHaveLength(3);
    const byPort = new Map(results.map((r) => [r.port, r]));
    expect(byPort.get(ssh.port)?.reachable).toBe(true);
    expect(byPort.get(httpListener.port)?.reachable).toBe(true);
    expect(byPort.get(closed)?.reachable).toBe(false);
    expect(byPort.get(closed)?.errorCode).toBe("ECONNREFUSED");

    // Both listeners came from 127.0.0.1, so the same address appears 3 times.
    expect(new Set(results.map((r) => r.address))).toEqual(new Set(["127.0.0.1"]));
  });

  it("reads a banner only for ports in sshBannerPorts", async () => {
    const res = await startScan({
      cidr: "127.0.0.1/32",
      ports: [ssh.port],
      sshBannerPorts: [ssh.port],
    });
    const { scanId } = (await res.json()) as { scanId: number };
    await waitForScan(scanId);
    const [row] = await prisma.discoveryResult.findMany({ where: { scanId } });
    expect(row?.sshBanner).toBe("SSH-2.0-OpenSSH_8.9p1 Ubuntu-3");
    expect(row?.promotionState).toBe("new");
  });

  it("marks an address that is already in inventory as known, without promoting", async () => {
    await prisma.server.create({
      data: { hostname: "already-known", ip: "127.0.0.1", username: "root" },
    });
    const res = await startScan({ cidr: "127.0.0.1/32", ports: [ssh.port] });
    const { scanId } = (await res.json()) as { scanId: number };
    await waitForScan(scanId);
    const [row] = await prisma.discoveryResult.findMany({ where: { scanId } });
    expect(row?.knownServerId).not.toBeNull();

    const api = await app.request(`/api/v1/discovery/scans/${scanId}/results?reachableOnly=true`, {
      headers: bearer(),
    });
    expect(api.status).toBe(200);
    const list = (await api.json()) as { items: { knownServerId: number | null; knownServerHostname: string | null }[] };
    expect(list.items[0]?.knownServerHostname).toBe("already-known");
  });

  it("refuses a second live scan of the same range with 409", { timeout: 30_000 }, async () => {
    env.DISCOVERY_MAX_PROBES_PER_SECOND = 5; // long enough to still be running
    const first = await startScan({ cidr: "127.0.0.0/24", ports: [closed] });
    expect(first.status).toBe(202);
    const { scanId } = (await first.json()) as { scanId: number };

    // Same RANGE, spelled differently: normalisation makes 127.0.0.9/24 the same
    // range as 127.0.0.0/24, and the lock is keyed on the normalised form.
    const dup = await startScan({ cidr: "127.0.0.9/24", ports: [ssh.port] });
    expect(dup.status).toBe(409);
    const dupBody = (await dup.json()) as { error: { message: string } };
    expect(dupBody.error.message).toMatch(/already running/i);

    // Cancel, then confirm the lock is released for a later scan.
    const cancel = await app.request(`/api/v1/discovery/scans/${scanId}/cancel`, { method: "POST", headers: bearer() });
    expect(cancel.status).toBe(200);
    const cancelled = await waitForScan(scanId);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelRequested).toBe(true);
    expect(cancelled.probesDone).toBeGreaterThan(0);
    // A cancelled scan is a fraction of the range, which is the whole point.
    expect(cancelled.probesDone).toBeLessThan(cancelled.totalProbes);

    env.DISCOVERY_MAX_PROBES_PER_SECOND = 200;
    const after = await startScan({ cidr: "127.0.0.1/32", ports: [ssh.port] });
    expect(after.status).toBe(202);
    await waitForScan(((await after.json()) as { scanId: number }).scanId);
  });

  it("refuses an over-sized range with 413 and names a prefix that fits", async () => {
    env.DISCOVERY_MAX_SCAN_ADDRESSES = 64;
    expect(env.DISCOVERY_MAX_SCAN_ADDRESSES).toBe(64);
    const res = await startScan({ cidr: "127.0.0.0/16", ports: [22] });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("SCAN_TOO_LARGE");
    // 2^(32-26) = 64, so /26 is the largest range this install would accept.
    const fits = /\/(\d+) or smaller/.exec(body.error.message);
    expect(fits?.[1]).toBe("26");
    // Nothing was created: the refusal happened before the row.
    expect(await prisma.discoveryScan.count({ where: { cidr: "127.0.0.0/16" } })).toBe(0);
  });

  it("refuses metadata space with 403 and audits the attempt", async () => {
    const before = await prisma.auditLog.count({ where: { action: "discovery.target_blocked" } });
    const res = await startScan({ cidr: "169.254.169.0/24", ports: [22] });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("OUTBOUND_BLOCKED");
    const after = await prisma.auditLog.count({ where: { action: "discovery.target_blocked" } });
    expect(after).toBe(before + 1);
    expect(await prisma.discoveryScan.count({ where: { cidr: "169.254.169.0/24" } })).toBe(0);
  });

  it("400s a malformed range and a bad port list", async () => {
    expect((await startScan({ cidr: "10.0.5", ports: [22] })).status).toBe(400);
    expect((await startScan({ cidr: "10.0.5.0/24", ports: [0] })).status).toBe(400);
    expect((await startScan({ cidr: "10.0.5.0/24", ports: [70000] })).status).toBe(400);
  });

  it("exposes the limits the form needs", async () => {
    env.DISCOVERY_MAX_SCAN_ADDRESSES = 4096;
    const res = await app.request("/api/v1/discovery/limits", { headers: bearer() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["enabled"]).toBe(true);
    expect(body["maxScanAddresses"]).toBe(4096);
    expect(Array.isArray(body["allowedCidrs"])).toBe(true);
  });

  it("leaves no scan running and no lock HELD after the suite", async () => {
    // The lease row survives on purpose (releaseJobLock expires it in place), so
    // what must be zero is the number of leases with a future expiry.
    expect(localRunningCount()).toBe(0);
    expect(
      await prisma.schedulerLock.count({
        where: { name: { startsWith: "discovery:scan:" }, expiresAt: { gt: new Date() } },
      }),
    ).toBe(0);
  });
});
