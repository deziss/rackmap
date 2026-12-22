import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * Authorization, validation and audit for /api/v1/forecasts (T2-7), plus the two
 * behaviours that only show up through the routes:
 *
 *  - The forecast permission really is a SPLIT permission. `forecast:read` is
 *    enough to see every projection; `forecast:manage` is required to make the
 *    platform open an SSH session on demand. A viewer reading a page must never be
 *    able to trigger fleet-wide SSH, which is why the read routes are asserted to
 *    leave connectToServer untouched and the manage route is asserted to reach it.
 *  - When SSH fails, the recalculate route must NOT answer 200. "Recalculated"
 *    while nothing was sampled is the kind of successful-looking lie that makes an
 *    operator trust a stale number.
 *
 * The metrics probe is replaced by a spy, so a 403 also proves no host was ever
 * contacted, and a 200 proves the authorised caller really did reach it.
 */

const mocks = vi.hoisted(() => ({ fetchMetrics: vi.fn() }));
vi.mock("../services/metrics.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/metrics.service.js")>();
  return { ...actual, fetchMetrics: mocks.fetchMetrics };
});

const { buildPermissionMap } = await import("../lib/permissions.js");
const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { SshError } = await import("../services/ssh.service.js");
const { resetForecastSampling } = await import("../services/forecast/sampler.service.js");

const app = await createApp();
const P = "fcg";
const DAY = 86_400_000;

let viewer = "";
let editor = "";
let admin = "";
let serverId = 0;
let otherHostId = 0;

const get = (path: string, cookie?: string) =>
  app.request(path, { headers: cookie ? { Cookie: cookie } : undefined });
const post = (path: string, cookie: string) =>
  app.request(path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: "{}" });

async function seedSeries(id: number, mount: string, pctPerDay: number, endPct: number, days = 20) {
  await prisma.diskMetricSample.createMany({
    data: Array.from({ length: days }, (_, i) => {
      const pct = endPct - pctPerDay * (days - 1 - i);
      return {
        serverId: id,
        mount,
        usedBytes: (1000n * BigInt(Math.round(pct * 100))) / 10000n,
        totalBytes: 1000n,
        pct: Math.round(pct),
        collectedAt: new Date(Date.now() - (days - 1 - i) * DAY),
      };
    }),
  });
}

beforeAll(async () => {
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
  admin = await loginAs(app, "admin");

  const a = await prisma.server.create({
    data: { hostname: `${P}-a.internal`, ip: "10.96.0.1", username: "ops", environment: "prod", lastStatus: "up" },
    select: { id: true },
  });
  const b = await prisma.server.create({
    data: { hostname: `${P}-b.internal`, ip: "10.96.0.2", username: "ops", lastStatus: "up" },
    select: { id: true },
  });
  serverId = a.id;
  otherHostId = b.id;
  resetRateLimits();
});

afterAll(async () => {
  await prisma.alertEvent.deleteMany({ where: { serverId: { in: [serverId, otherHostId] } } });
  await prisma.serverForecast.deleteMany({ where: { serverId: { in: [serverId, otherHostId] } } });
  await prisma.diskMetricSample.deleteMany({ where: { serverId: { in: [serverId, otherHostId] } } });
  await prisma.loadMetricSample.deleteMany({ where: { serverId: { in: [serverId, otherHostId] } } });
  await prisma.server.deleteMany({ where: { id: { in: [serverId, otherHostId] } } });
  await prisma.auditLog.deleteMany({ where: { action: "forecast.recalculate" } });
});

/** A parsed metrics DTO shaped like fetchMetrics() output. */
function dto(disks: { mount: string; usedBytes: number; totalBytes: number }[], cores = 4) {
  return {
    reachable: true,
    cpu: { loadAvg1: 3, loadAvg5: 2, loadAvg15: 1, cores },
    mem: { usedMb: 1000, totalMb: 4000 },
    topCpu: [],
    topMem: [],
    disks: disks.map((d) => ({ ...d, pct: Math.round((d.usedBytes / d.totalBytes) * 100) })),
    net: [],
    gpus: [],
    gpuProcs: [],
    hasGpu: false,
    collectedAt: new Date().toISOString(),
  };
}

beforeEach(() => {
  mocks.fetchMetrics.mockReset();
  resetForecastSampling();
});

describe("forecasts route guards", () => {
  it("rejects an unauthenticated caller on all three routes", async () => {
    expect((await get("/api/v1/forecasts")).status).toBe(401);
    expect((await get(`/api/v1/forecasts/${serverId}`)).status).toBe(401);
    expect((await post(`/api/v1/forecasts/${serverId}/recalculate`, "")).status).toBe(401);
    expect(mocks.fetchMetrics).not.toHaveBeenCalled();
  });

  it("lets a viewer read both list and detail, because a forecast derives from metrics they can already see", async () => {
    expect((await get("/api/v1/forecasts", viewer)).status).toBe(200);
    expect((await get(`/api/v1/forecasts/${serverId}`, viewer)).status).toBe(200);
    expect(mocks.fetchMetrics).not.toHaveBeenCalled();
  });

  it("refuses the recalculate action for a viewer and never opens an SSH session", async () => {
    const res = await post(`/api/v1/forecasts/${serverId}/recalculate`, viewer);
    expect(res.status).toBe(403);
    expect(mocks.fetchMetrics).not.toHaveBeenCalled();
    expect(await prisma.auditLog.count({ where: { action: "forecast.recalculate" } })).toBe(0);
  });

  it("lets an editor recalculate (forecast:manage) and proves it reached the probe", async () => {
    mocks.fetchMetrics.mockRejectedValue(new SshError("unreachable", "no route to host"));
    const res = await post(`/api/v1/forecasts/${serverId}/recalculate`, editor);
    // 503, and the point is 503 rather than 200: authorised AND honest about the
    // host being unreachable. "Recalculated" while nothing was sampled would be a
    // successful-looking lie that makes an operator trust a stale number.
    expect(res.status).toBe(503);
    expect(mocks.fetchMetrics).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("SSH_ERROR");
    expect(body.error.message).toMatch(/unreachable/i);
  });

  it("audits a successful recalculation with derived numbers only", async () => {
    mocks.fetchMetrics.mockResolvedValue(dto([{ mount: "/", usedBytes: 65e9, totalBytes: 100e9 }]) as any);
    const res = await post(`/api/v1/forecasts/${serverId}/recalculate`, admin);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { computed: number; forecasts: unknown[] };
    expect(body.computed).toBeGreaterThanOrEqual(1);
    expect(body.forecasts.length).toBe(body.computed);

    const row = await prisma.auditLog.findFirst({ where: { action: "forecast.recalculate" }, orderBy: { id: "desc" } });
    expect(row).not.toBeNull();
    expect(row!.entity).toBe("ServerForecast");
    expect(row!.entityId).toBe(String(serverId));
    expect(row!.category).toBe("data");
    const after = JSON.parse(row!.afterJson as string) as Record<string, any>;
    expect(after.computed).toBe(body.computed);
    expect(Array.isArray(after.outcomes)).toBe(true);
    expect(typeof after.sampled).toBe("boolean");
    // No credential material and no remote output in the audit trail.
    const text = JSON.stringify(row);
    for (const banned of ["password", "PRIVATE KEY", "BEGIN RSA", "sshPassword"]) {
      expect(text.toLowerCase()).not.toContain(banned.toLowerCase());
    }
  });
});

describe("the forecast permission exists on every surface that gates it", () => {
  /**
   * Route 403s come from `can()` reading @inv/shared roles, while the Web UI's
   * sidebar, page and buttons read the flat map served by /api/v1/me. They are two
   * lookups over the same policy and it is entirely possible to update one and miss
   * the other — which produces either a link that 403s or an invisible page whose
   * API is open. So both are pinned from one place, per role, in both directions:
   * asserting `false` matters as much as asserting `true`, since a viewer who can
   * manage forecasts is a viewer who can trigger SSH against the fleet.
   */
  it("grants read to every role and manage everywhere except viewer", () => {
    expect(buildPermissionMap("viewer")).toMatchObject({ "forecast.read": true, "forecast.manage": false });
    expect(buildPermissionMap("editor")).toMatchObject({ "forecast.read": true, "forecast.manage": true });
    expect(buildPermissionMap("admin")).toMatchObject({ "forecast.read": true, "forecast.manage": true });
  });

  it("agrees between the role statements and the /me permission map", async () => {
    // If these two ever disagree, the UI and the middleware disagree too; this is
    // the test that makes editing only one of the files impossible to miss.
    const { roles, statement } = await import("@inv/shared");
    expect(statement.forecast).toEqual(["read", "manage"]);
    for (const role of ["viewer", "editor", "admin"] as const) {
      for (const action of statement.forecast) {
        const fromRoles = (roles[role].statements as Record<string, readonly string[]>).forecast?.includes(action) ?? false;
        expect(fromRoles, `${role}.forecast:${action}`).toBe(buildPermissionMap(role)[`forecast.${action}`]);
      }
    }
  });
});

describe("forecasts list contract", () => {
  it("returns forecasts plus the retention report, sorted with unmeasurable rows last", async () => {
    await seedSeries(serverId, "/urgent", 8, 80);
    await seedSeries(serverId, "/calm", 0.001, 30);
    const { runForecastSweep } = await import("../services/forecast/compute.service.js");
    await runForecastSweep([serverId]);

    const res = await get("/api/v1/forecasts?kind=disk", viewer);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forecasts: { serverId: number; targetKey: string; daysRemaining: number | null; outcome: string; hostname: string }[];
      retention: { configured: Record<string, unknown>; disk: { rows: number } };
    };
    const mine = body.forecasts.filter((f) => f.serverId === serverId);
    expect(mine.length).toBeGreaterThanOrEqual(2);
    expect(mine[0]!.targetKey).toBe("/urgent");
    expect(mine[0]!.daysRemaining).not.toBeNull();
    expect(mine[0]!.hostname).toBe(`${P}-a.internal`);
    // A row without a number must never outrank one that has one: nulls sorting
    // first would put "we have no idea" at the top of an urgency-sorted page.
    const numbered = body.forecasts.filter((f) => f.daysRemaining !== null).map((f) => f.daysRemaining!);
    expect(numbered.length).toBeGreaterThan(0);
    expect([...numbered].sort((a, b) => a - b)).toEqual(numbered);
    const firstNullIdx = body.forecasts.findIndex((f) => f.daysRemaining === null);
    if (firstNullIdx >= 0) {
      expect(body.forecasts.slice(firstNullIdx).every((f) => f.daysRemaining === null)).toBe(true);
    }

    // The retention block is the honesty channel: measured rows alongside the
    // configured ceiling, so the UI can quote the truth about a young install.
    expect(body.retention.configured.retentionDays).toBe(14);
    expect(body.retention.disk.rows).toBeGreaterThan(0);
    expect(typeof body.retention.configured.sampleSourceActive).toBe("boolean");
  });

  it("filters by kind, outcome, server and horizon, and rejects nonsense filters", async () => {
    const byKind = (await (await get("/api/v1/forecasts?kind=cpu", viewer)).json()) as { forecasts: { kind: string }[] };
    expect(byKind.forecasts.every((f) => f.kind === "cpu")).toBe(true);

    const byServer = await get(`/api/v1/forecasts?serverId=${serverId}`, viewer);
    const sb = (await byServer.json()) as { forecasts: { serverId: number }[] };
    expect(sb.forecasts.every((f) => f.serverId === serverId)).toBe(true);
    expect(sb.forecasts.length).toBeGreaterThan(0);

    const byOutcome = await get(`/api/v1/forecasts?outcome=projection&serverId=${serverId}`, viewer);
    const ob = (await byOutcome.json()) as { forecasts: { outcome: string }[] };
    expect(ob.forecasts.every((f) => f.outcome === "projection")).toBe(true);

    const within = await get("/api/v1/forecasts?within=3", viewer);
    const wb = (await within.json()) as { forecasts: { daysRemaining: number | null }[] };
    expect(wb.forecasts.every((f) => f.daysRemaining !== null && f.daysRemaining <= 3)).toBe(true);

    // Validation is zod, not hand-rolled: a bad enum or an out-of-range limit is a
    // 400, not a silently-ignored filter that pretends to have filtered.
    expect((await get("/api/v1/forecasts?kind=bogus", viewer)).status).toBe(400);
    expect((await get("/api/v1/forecasts?limit=0", viewer)).status).toBe(400);
    expect((await get("/api/v1/forecasts?limit=100000", viewer)).status).toBe(400);
    expect((await get("/api/v1/forecasts?within=-5", viewer)).status).toBe(400);
  });

  it("404s a forecast for a host that does not exist, and for a soft-deleted one", async () => {
    expect((await get("/api/v1/forecasts/99999999", viewer)).status).toBe(404);

    await prisma.server.update({ where: { id: otherHostId }, data: { deletedAt: new Date() } });
    expect((await get(`/api/v1/forecasts/${otherHostId}`, viewer)).status).toBe(404);
    expect((await post(`/api/v1/forecasts/${otherHostId}/recalculate`, admin)).status).toBe(404);
    expect(mocks.fetchMetrics).not.toHaveBeenCalled();
    await prisma.server.update({ where: { id: otherHostId }, data: { deletedAt: null } });
  });

  it("answers 503 with an explanation when metrics are disabled, without touching SSH", async () => {
    const { env } = await import("../env.js");
    const saved = env.METRICS_ENABLED;
    env.METRICS_ENABLED = false;
    try {
      const res = await post(`/api/v1/forecasts/${serverId}/recalculate`, admin);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("DISABLED");
      expect(body.error.message).toContain("METRICS_ENABLED");
      expect(mocks.fetchMetrics).not.toHaveBeenCalled();
    } finally {
      env.METRICS_ENABLED = saved;
    }
  });

  it("keeps a malformed server id out of the database layer", async () => {
    expect((await get("/api/v1/forecasts/abc", viewer)).status).toBe(400);
    expect((await get("/api/v1/forecasts/-1", viewer)).status).toBe(400);
  });
});
