import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * The MCP tool set (T4-MCP): scope gating, RBAC gating at CALL time, each
 * tool's honest shape, and the audit trail an agent's actions must leave.
 *
 * fetchMetrics is replaced with a spy — the same pattern as
 * route-guards-forecasts.test.ts — so take_live_metrics can be tested for
 * success, SSH failure, and the METRICS_ENABLED kill switch without a host.
 */

const mocks = vi.hoisted(() => ({ fetchMetrics: vi.fn() }));
vi.mock("../services/metrics.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/metrics.service.js")>();
  return { ...actual, fetchMetrics: mocks.fetchMetrics };
});

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { env } = await import("../env.js");
const { setLicenseTier, restoreLicense } = await import("./alert-test-utils.js");

const app = await createApp();
const P = "mcptools";
const MCP = "/api/v1/mcp";

const { createHash, randomBytes } = await import("node:crypto");

let adminId = "";
let viewerId = "";
let serverId = 0;

type Call = { name: string; args?: Record<string, unknown> };

async function tokenFor(userId: string, scopes: string[], scopeRole?: string) {
  const raw = "mcp_" + randomBytes(32).toString("hex");
  const id = "mcpt_" + randomBytes(8).toString("hex");
  await prisma.mcpToken.create({
    data: {
      id,
      name: `${P}-${randomBytes(3).toString("hex")}`,
      tokenHash: createHash("sha256").update(raw).digest("hex"),
      start: raw.slice(0, 9),
      userId,
      scopes,
      ...(scopeRole ? { scopeRole } : {}),
    },
  });
  return { raw, id };
}

async function call<T = Record<string, any>>(raw: string, c: Call) {
  const res = await app.request(MCP, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${raw}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: c.name, arguments: c.args ?? {} } }),
  });
  const body = (await res.json()) as {
    result?: { content: Array<{ text: string }>; structuredContent: T; isError?: boolean };
    error?: { code: number; message: string };
  };
  return { status: res.status, ...body };
}

/** Structured payload of a successful tool result (throws on a JSON-RPC error). */
function payload<T = Record<string, any>>(r: { result?: { structuredContent: T }; error?: unknown }): T {
  if (!r.result) throw new Error(`expected tool result, got ${JSON.stringify(r.error)}`);
  return r.result.structuredContent;
}

async function listTools(raw: string) {
  const res = await app.request(MCP, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${raw}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
  return body.result.tools.map((t) => t.name);
}

beforeAll(async () => {
  await loginAs(app, "admin");
  await setLicenseTier("pro"); // add_server is licence-capped (free tier ceiling)
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@inventory.local" } });
  const viewer = await prisma.user.findFirstOrThrow({ where: { email: "viewer@inventory.local" } });
  adminId = admin.id;
  viewerId = viewer.id;

  const loc = await prisma.location.create({ data: { name: `${P}-dc1` } });
  const rack = await prisma.rack.create({ data: { name: `${P}-rack1`, code: `${P}R1`, locationId: loc.id } });
  const server = await prisma.server.create({
    data: {
      hostname: `mw-web-01.${P}.test`,
      ip: "192.0.2.61",
      username: "ops",
      locationId: loc.id,
      rackId: rack.id,
      rackUnitStart: 3,
      lastStatus: "up",
      lastLatencyMs: 4,
    },
  });
  serverId = server.id;

  await Promise.all([
    prisma.loadMetricSample.create({
      data: { serverId, loadAvg1: 0.5, loadAvg5: 0.4, loadAvg15: 0.3, cores: 4, collectedAt: new Date() },
    }),
    prisma.diskMetricSample.createMany({
      data: [
        { serverId, mount: "/", pct: 41, usedBytes: 41n, totalBytes: 100n, collectedAt: new Date(Date.now() - 60_000) },
        { serverId, mount: "/", pct: 42, usedBytes: 42n, totalBytes: 100n, collectedAt: new Date() },
        { serverId, mount: "/var", pct: 70, usedBytes: 70n, totalBytes: 100n, collectedAt: new Date() },
      ],
    }),
    prisma.statusCheck.createMany({
      data: [
        { serverId, status: "up", latencyMs: 5, checkedAt: new Date(Date.now() - 120_000) },
        { serverId, status: "down", latencyMs: null, errorCode: "ECONNREFUSED", checkedAt: new Date(Date.now() - 60_000) },
        { serverId, status: "up", latencyMs: 4, checkedAt: new Date() },
      ],
    }),
    prisma.heartbeat.create({
      data: {
        name: `${P}-nightly-backup`,
        tokenHash: randomBytes(32).toString("hex"),
        tokenEnc: "stub",
        tokenPrefix: "hb_stub",
        kind: "cron",
        periodSeconds: 86_400,
        status: "late",
        serverId,
      },
    }),
    prisma.service.create({
      data: { serviceName: `${P}-api`, serverIp: "192.0.2.61", project: "core", lastStatus: "up" },
    }),
    prisma.alertEvent.create({
      data: {
        type: "server_down",
        severity: "critical",
        action: "trigger",
        dedupKey: `rackmap:server:${serverId}`,
        title: "mw-web-01 is down",
        summary: "3 consecutive failed probes",
        serverId,
      },
    }),
    prisma.escalationPolicy.create({
      data: { name: `${P}-policy`, eventTypes: ["server_down"] },
    }),
  ]);

  const policy = await prisma.escalationPolicy.findFirstOrThrow({ where: { name: `${P}-policy` } });
  await prisma.escalationRun.create({
    data: {
      policyId: policy.id,
      dedupKey: `rackmap:server:${serverId}`,
      title: "mw-web-01 is down",
      summary: "down",
      status: "open",
      serverId,
    },
  });
});

afterAll(async () => {
  await prisma.mcpToken.deleteMany({ where: { name: { startsWith: P } } });
  const loc = await prisma.location.findFirst({ where: { name: `${P}-dc1` } });
  await prisma.escalationRun.deleteMany({ where: { policy: { name: { startsWith: P } } } });
  await prisma.escalationPolicy.deleteMany({ where: { name: { startsWith: P } } });
  await prisma.maintenanceAck.deleteMany({ where: { dedupKey: `rackmap:server:${serverId}` } });
  await prisma.maintenanceWindow.deleteMany({ where: { name: { startsWith: `MCP: mw-web-01` } } });
  await prisma.statusCheck.deleteMany({ where: { serverId } });
  await prisma.loadMetricSample.deleteMany({ where: { serverId } });
  await prisma.diskMetricSample.deleteMany({ where: { serverId } });
  await prisma.serverForecast.deleteMany({ where: { server: { hostname: { endsWith: `.${P}.test` } } } });
  await prisma.heartbeat.deleteMany({ where: { name: { startsWith: P } } });
  await prisma.service.deleteMany({ where: { serviceName: { startsWith: P } } });
  await prisma.alertEvent.deleteMany({ where: { title: { startsWith: "mw-web-01" } } });
  // servers before racks before locations: the FK chain forbids any other order
  await prisma.server.deleteMany({ where: { hostname: { endsWith: `.${P}.test` } } });
  await prisma.rack.deleteMany({ where: { location: { name: `${P}-dc1` } } });
  if (loc) await prisma.location.delete({ where: { id: loc.id } }).catch(() => {});
  await restoreLicense();
});

beforeEach(() => {
  resetRateLimits();
  mocks.fetchMetrics.mockReset();
});

describe("scope gating", () => {
  it("a read-only token sees read tools but no operate/dispatch tools", async () => {
    const t = await tokenFor(adminId, ["mcp:read"]);
    const names = await listTools(t.raw);
    expect(names).toContain("list_servers");
    expect(names).not.toContain("add_server");
    expect(names).not.toContain("dispatch_runbook");
  });

  it("a hidden tool is answered as -32601 Unknown tool (no feature disclosure)", async () => {
    const t = await tokenFor(adminId, ["mcp:read"]);
    const r = await call(t.raw, { name: "add_server", args: { hostname: "x", ip: "1.2.3.4", username: "r" } });
    expect(r.error?.code).toBe(-32601);
    expect(r.error?.message).toMatch(/Unknown tool/);
  });

  it("an operate token gets operate tools as well", async () => {
    const t = await tokenFor(adminId, ["mcp:read", "mcp:operate"]);
    const names = await listTools(t.raw);
    expect(names).toContain("add_server");
    expect(names).not.toContain("dispatch_runbook");
  });

  it("tools/list with zero scopes is the empty set, not an error", async () => {
    const raw = "mcp_" + randomBytes(32).toString("hex");
    await prisma.mcpToken.create({
      data: {
        id: "mcpt_" + randomBytes(8).toString("hex"),
        name: `${P}-zero`,
        tokenHash: createHash("sha256").update(raw).digest("hex"),
        start: raw.slice(0, 9),
        userId: adminId,
        scopes: [],
      },
    });
    expect(await listTools(raw)).toEqual([]);
  });
});

describe("RBAC gating (the token acts as its owner)", () => {
  it("an operate token owned by a VIEWER is powerless to mutate but still reads", async () => {
    const t = await tokenFor(viewerId, ["mcp:read", "mcp:operate"]);
    const names = await listTools(t.raw);
    expect(names).toContain("list_servers");
    expect(names).not.toContain("add_server"); // viewer lacks server:create
    const r = await call(t.raw, {
      name: "set_server_maintenance",
      args: { serverId, durationMinutes: 30 },
    });
    // Scope passes but RBAC does not: the tool-level permission refusal is an
    // isError result the model can read (not a transport error, not -32601 -
    // the tool EXISTS, the owner simply may not run it).
    expect(r.result?.isError).toBe(true);
    expect((r.result as { structuredContent: { detail?: string } }).structuredContent.detail ?? JSON.stringify(r.result)).toMatch(/permission|lacks/u);
    // And no window was created.
    expect(await prisma.maintenanceWindow.count({ where: { name: { startsWith: `MCP: mw-web-01` } } })).toBe(0);
  });

  it("the RBAC check re-runs at CALL time for a tool from a cached list", async () => {
    const t = await tokenFor(adminId, ["mcp:operate"]);
    // Owner is admin now: the tool passes scope+env+perm.
    mocks.fetchMetrics.mockRejectedValueOnce(Object.assign(new Error("route down"), { kind: "unreachable" }));
    const before = await call(t.raw, { name: "take_live_metrics", args: { serverId } });
    expect(before.result).toBeDefined();
    // Flip the owner to viewer WITHOUT rotating the token, using a token whose
    // scope admits the tool but whose owner loses server:metrics.
    await prisma.user.update({ where: { id: viewerId }, data: { role: "editor" } });
    const tv = await tokenFor(viewerId, ["mcp:operate"]);
    await prisma.user.update({ where: { id: viewerId }, data: { role: "viewer" } });
    try {
      const after = await call(tv.raw, { name: "take_live_metrics", args: { serverId } });
      // viewer lacks server:metrics -> permission refusal, as isError result
      // (scope passes so -32601 is not the answer here; tool listing excluded
      // it, but call-time re-check must still refuse).
      expect(after.result?.isError === true || after.error?.code === -32601).toBe(true);
    } finally {
      await prisma.user.update({ where: { id: viewerId }, data: { role: "viewer" } });
    }
  });

  it("list_alerts only appears for owners with alertChannel:manage (admin)", async () => {
    const adminTok = await tokenFor(adminId, ["mcp:read"]);
    expect(await listTools(adminTok.raw)).toContain("list_alerts");
    // The same scope set held by an editor must NOT show it. (Editor fixture
    // holds alertChannel:read only.)
    await prisma.user.update({ where: { id: viewerId }, data: { role: "editor" } });
    try {
      const editorTok = await tokenFor(viewerId, ["mcp:read"], "editor");
      const names = await listTools(editorTok.raw);
      expect(names).not.toContain("list_alerts");
      expect(names).toContain("list_incidents"); // editors CAN read incidents
    } finally {
      await prisma.user.update({ where: { id: viewerId }, data: { role: "viewer" } });
    }
  });
});

describe("read tools", () => {
  let tok: { raw: string };

  beforeAll(async () => {
    tok = await tokenFor(adminId, ["mcp:read"]);
  });

  it("list_servers returns inventory rows with status and rack", async () => {
    const r = payload(await call(tok.raw, { name: "list_servers", args: { q: `.${P}.test` } }));
    expect(r.total).toBeGreaterThanOrEqual(1);
    const row = r.items.find((s: { id: number }) => s.id === serverId);
    expect(row.hostname).toBe(`mw-web-01.${P}.test`);
    expect(row.status).toBe("up");
    expect(row.rack).toContain(`${P}R1`);
  });

  it("list_servers rejects a limit out of range with isError invalid_arguments", async () => {
    const res = await call(tok.raw, { name: "list_servers", args: { limit: 9999 } });
    expect(res.result?.isError).toBe(true);
    expect(payload(res).error).toBe("invalid_arguments");
  });

  it("get_server carries the DTO plus a metrics summary (load, deduped disks, probes)", async () => {
    const r = payload(await call(tok.raw, { name: "get_server", args: { serverId } }));
    expect(r.server.hostname).toBe(`mw-web-01.${P}.test`);
    expect(r.metricsSummary.lastLoad.loadAvg1).toBe(0.5);
    // newest sample per mount, not three rows for "/"
    const root = r.metricsSummary.disks.filter((d: { mount: string }) => d.mount === "/");
    expect(root).toHaveLength(1);
    expect(root[0].pct).toBe(42);
    expect(r.metricsSummary.recentProbes).toHaveLength(3);
    expect(r.metricsSummary.recentProbes[0].status).toBe("up");
  });

  it("get_server on a missing id is an isError not_found", async () => {
    const res = await call(tok.raw, { name: "get_server", args: { serverId: 999999 } });
    expect(res.result?.isError).toBe(true);
  });

  it("get_live_metrics returns STORED samples without touching the host", async () => {
    const r = payload(await call(tok.raw, { name: "get_live_metrics", args: { serverId } }));
    expect(r.hostname).toBe(`mw-web-01.${P}.test`);
    expect(r.load.cores).toBe(4);
    expect(r.disks.find((d: { mount: string }) => d.mount === "/var").pct).toBe(70);
    expect(mocks.fetchMetrics).not.toHaveBeenCalled(); // read tool = no SSH
  });

  it("search finds the server by hostname fragment and the rack by code", async () => {
    const r = payload(await call(tok.raw, { name: "search", args: { q: P } }));
    expect(r.servers.some((s: { id: number }) => s.id === serverId)).toBe(true);
    expect(r.racks.some((x: { code: string }) => x.code === `${P}R1`)).toBe(true);
    expect(r.services.some((s: { serviceName: string }) => s.serviceName === `${P}-api`)).toBe(true);
  });

  it("list_alerts returns the outbox with dedupKeys ready for ack_alert", async () => {
    const r = payload(await call(tok.raw, { name: "list_alerts", args: { limit: 100 } }));
    const ev = r.items.find((e: { dedupKey: string | null }) => e.dedupKey === `rackmap:server:${serverId}`);
    expect(ev).toBeDefined();
    expect(ev.title).toBe("mw-web-01 is down");
  });

  it("list_incidents shows the open escalation run with its age", async () => {
    const r = payload(await call(tok.raw, { name: "list_incidents", args: {} }));
    const inc = r.items.find((i: { dedupKey: string }) => i.dedupKey === `rackmap:server:${serverId}`);
    expect(inc.status).toBe("open");
    expect(inc.openForMinutes).toBeGreaterThanOrEqual(0);
  });

  it("list_heartbeats surfaces the late cron", async () => {
    const r = payload(await call(tok.raw, { name: "list_heartbeats", args: { status: "late" } }));
    expect(r.items.some((h: { name: string }) => h.name === `${P}-nightly-backup`)).toBe(true);
  });

  it("list_services returns the seeded service", async () => {
    const r = payload(await call(tok.raw, { name: "list_services", args: { q: P } }));
    expect(r.items.some((s: { serviceName: string }) => s.serviceName === `${P}-api`)).toBe(true);
  });

  it("list_racks returns the rack with utilisation fields", async () => {
    const r = payload(await call(tok.raw, { name: "list_racks", args: { q: P } }));
    const rack = r.items.find((x: { code: string }) => x.code === `${P}R1`);
    expect(rack.heightU).toBe(42);
    expect(typeof rack.usedU).toBe("number");
  });

  it("get_compliance_score answers without policies (score exists, may be null-ish)", async () => {
    const res = await call(tok.raw, { name: "get_compliance_score", args: {} });
    expect(res.result?.isError !== true).toBe(true);
  });

  it("list_runbooks and list_runbook_runs work on an empty library", async () => {
    const r = payload(await call(tok.raw, { name: "list_runbooks", args: {} }));
    expect(Array.isArray(r.items)).toBe(true);
    const runs = payload(await call(tok.raw, { name: "list_runbook_runs", args: { limit: 5 } }));
    expect(Array.isArray(runs.items)).toBe(true);
  });

  it("get_runbook_run on a missing run is an error result, not a crash", async () => {
    const res = await call(tok.raw, { name: "get_runbook_run", args: { runId: 999999 } });
    expect(res.result?.isError === true || res.error).toBeTruthy();
  });
});

describe("operate tools", () => {
  let tok: { raw: string; id: string };

  beforeAll(async () => {
    tok = await tokenFor(adminId, ["mcp:operate", "mcp:read"]);
  });

  it("take_live_metrics returns the fresh sample and audits the view", async () => {
    // Exact ServerMetricsDto shapes: numbers (not BigInt), mem in MB.
    const sample = {
      reachable: true as const,
      cpu: { loadAvg1: 1, loadAvg5: 1, loadAvg15: 1, cores: 8 },
      mem: { usedMb: 8000, totalMb: 16000 },
      topCpu: [{ pid: 1, command: "systemd", cpuPct: 0.1, memPct: 0.2 }],
      topMem: [],
      disks: [{ mount: "/", pct: 55, usedBytes: 55, totalBytes: 100 }],
      net: [],
      gpus: [],
      gpuProcs: [],
      hasGpu: false,
      collectedAt: new Date().toISOString(),
    };
    mocks.fetchMetrics.mockResolvedValueOnce(sample);
    const r = payload(await call(tok.raw, { name: "take_live_metrics", args: { serverId } }));
    expect(mocks.fetchMetrics).toHaveBeenCalledWith(serverId);
    expect(r.cpu.cores).toBe(8);
    expect(r.disks[0].mount).toBe("/");
    const audit = await prisma.auditLog.findFirst({
      where: { action: "server.metrics_view", entityId: String(serverId), category: "data" },
      orderBy: { id: "desc" },
    });
    expect(audit).not.toBeNull();
  });

  it("take_live_metrics maps SSH failure to isError ssh_error with kind", async () => {
    mocks.fetchMetrics.mockRejectedValueOnce(Object.assign(new Error("No route to host"), { kind: "unreachable" }));
    const res = await call(tok.raw, { name: "take_live_metrics", args: { serverId } });
    expect(res.result?.isError).toBe(true);
    const p = payload(res as never);
    expect(p.error).toBe("ssh_error");
    expect(p.kind).toBe("unreachable");
  });

  it("take_live_metrics disappears when METRICS_ENABLED=false", async () => {
    const saved = env.METRICS_ENABLED;
    env.METRICS_ENABLED = false;
    try {
      const names = await listTools(tok.raw);
      expect(names).not.toContain("take_live_metrics");
      const r = await call(tok.raw, { name: "take_live_metrics", args: { serverId } });
      expect(r.error?.code).toBe(-32601);
      expect(mocks.fetchMetrics).not.toHaveBeenCalled();
    } finally {
      env.METRICS_ENABLED = saved;
    }
  });

  it("add_server creates an SSH-key-only row, has no password parameter, and audits", async () => {
    const res = await call(tok.raw, {
      name: "add_server",
      args: { hostname: `mcp-add.${P}.test`, ip: "192.0.2.77", username: "deploy", environment: "cloud" },
    });
    expect(res.result?.isError).toBeFalsy();
    const p = payload(res as never);
    expect(p.credentialAttached).toBe(false);
    const row = await prisma.server.findFirst({ where: { hostname: `mcp-add.${P}.test` } });
    expect(row).not.toBeNull();
    expect(row!.passwordEnc).toBeNull(); // no credential was (or could be) stored
    // The audit contract: mcp.tool_call row BEFORE the mutation ran.
    const audit = await prisma.auditLog.findFirst({
      where: { action: "mcp.tool_call", entityId: tok.id, category: "security" },
      orderBy: { id: "desc" },
    });
    expect(audit).not.toBeNull();
    const after = JSON.parse(audit!.afterJson!) as { tool: string; argumentNames: string[]; outcome: string };
    expect(after.tool).toBe("add_server");
    expect(after.argumentNames).toEqual(["environment", "hostname", "ip", "username"]); // NAMES only, no values
    expect(after.outcome).toBe("requested");
  });

  it("add_server can never store a password, whatever the client sends", async () => {
    // The schema has NO password field. Either zod strips it (row without a
    // secret) or validation refuses the call; neither may write passwordEnc.
    const res = await call(tok.raw, {
      name: "add_server",
      args: { hostname: `evil.${P}.test`, ip: "192.0.2.78", username: "root", password: "hunter2" },
    });
    if (res.result?.isError === true) {
      expect(payload(res as never).error).toBe("invalid_arguments");
    } else {
      const row = await prisma.server.findFirst({ where: { hostname: `evil.${P}.test` } });
      expect(row!.passwordEnc).toBeNull();
    }
  });

  it("set_server_maintenance books a real one-off window that suppresses alerts", async () => {
    const res = await call(tok.raw, {
      name: "set_server_maintenance",
      args: { serverId, durationMinutes: 90, reason: "kernel patch" },
    });
    expect(res.result?.isError).toBeFalsy();
    const p = payload(res as never);
    expect(p.alertsSuppressed).toBe(true);
    const win = await prisma.maintenanceWindow.findUniqueOrThrow({
      where: { id: p.windowId },
      include: { targets: true },
    });
    expect(win.kind).toBe("one_off");
    expect(win.suppressAlerts).toBe(true);
    expect(win.targets.some((t) => t.targetId === serverId)).toBe(true);
    const minutes = (win.endsAt!.getTime() - win.startsAt.getTime()) / 60_000;
    expect(minutes).toBeCloseTo(90, 0);
  });

  it("set_server_maintenance rejects a nonexistent server and >24h durations", async () => {
    const miss = payload(await call(tok.raw, { name: "set_server_maintenance", args: { serverId: 888888 } }));
    expect(miss.error).toBe("not_found");
    const long = payload(await call(tok.raw, { name: "set_server_maintenance", args: { serverId, durationMinutes: 9999 } }));
    expect(long.error).toBe("invalid_arguments");
  });

  it("ack_alert acknowledges the open run by dedupKey and stops the chain", async () => {
    const res = await call(tok.raw, {
      name: "ack_alert",
      args: { dedupKey: `rackmap:server:${serverId}`, note: "agent investigating" },
    });
    expect(res.result?.isError).toBeFalsy();
    const p = payload(res as never);
    expect(p.acknowledged).toBe(true);
    expect(p.alreadyAcknowledged).toBe(false);
    const run = await prisma.escalationRun.findFirstOrThrow({ where: { dedupKey: `rackmap:server:${serverId}` } });
    expect(run.status).toBe("acknowledged");
    expect(run.acknowledgedBy).toMatch(/^mcp:/);
    expect(run.nextAt).toBeNull();
    const ack = await prisma.maintenanceAck.findFirst({ where: { dedupKey: `rackmap:server:${serverId}` } });
    expect(ack?.acknowledgedBy).toMatch(/^mcp:mcptools/);
  });

  it("ack_alert is idempotent: a second ack reports alreadyAcknowledged, first responder stays", async () => {
    await call(tok.raw, { name: "ack_alert", args: { dedupKey: `rackmap:server:${serverId}` } });
    const res = await call(tok.raw, { name: "ack_alert", args: { dedupKey: `rackmap:server:${serverId}` } });
    const p = payload(res as never);
    expect(p.acknowledged).toBe(true);
    expect(p.alreadyAcknowledged).toBe(true);
    const ackCount = await prisma.maintenanceAck.count({ where: { dedupKey: `rackmap:server:${serverId}` } });
    expect(ackCount).toBe(1);
  });

  it("ack_alert on an unknown dedupKey is an honest isError 'no open run'", async () => {
    const res = await call(tok.raw, { name: "ack_alert", args: { dedupKey: "rackmap:server:424242" } });
    expect(res.result?.isError).toBe(true);
    expect(payload(res as never).acknowledged).toBe(false);
  });

  it("every operate call leaves exactly one mcp.tool_call audit row naming the token", async () => {
    const before = await prisma.auditLog.count({ where: { action: "mcp.tool_call", entityId: tok.id } });
    mocks.fetchMetrics.mockResolvedValueOnce({
      reachable: true,
      cpu: { loadAvg1: 0, loadAvg5: 0, loadAvg15: 0, cores: 1 },
      mem: { usedMb: 1, totalMb: 1 },
      topCpu: [],
      topMem: [],
      disks: [],
      net: [],
      gpus: [],
      gpuProcs: [],
      hasGpu: false,
      collectedAt: new Date().toISOString(),
    });
    await call(tok.raw, { name: "take_live_metrics", args: { serverId } });
    const after = await prisma.auditLog.count({ where: { action: "mcp.tool_call", entityId: tok.id } });
    expect(after - before).toBe(1);
  });

  it("read tools write NO mcp.tool_call row (audit is for mutations, not polling)", async () => {
    const before = await prisma.auditLog.count({ where: { action: "mcp.tool_call", entityId: tok.id } });
    await call(tok.raw, { name: "list_servers", args: {} });
    await call(tok.raw, { name: "get_server", args: { serverId } });
    const after = await prisma.auditLog.count({ where: { action: "mcp.tool_call", entityId: tok.id } });
    expect(after).toBe(before);
  });
});

describe("tools/call protocol edge cases", () => {
  it("arguments must be an object (-32602 for arrays)", async () => {
    const t = await tokenFor(adminId, ["mcp:read"]);
    const res = await app.request(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.raw}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_servers", arguments: [1, 2] } }),
    });
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32602);
  });

  it("a missing name is Unknown tool, not a crash", async () => {
    const t = await tokenFor(adminId, ["mcp:read"]);
    const res = await app.request(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.raw}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
    });
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32601);
  });

  it("structuredContent mirrors the text block exactly", async () => {
    const t = await tokenFor(adminId, ["mcp:read"]);
    const res = await call(t.raw, { name: "list_servers", args: { limit: 1 } });
    const text = JSON.parse(res.result!.content[0]?.text ?? "null");
    expect(res.result!.structuredContent).toEqual(text);
  });
});
