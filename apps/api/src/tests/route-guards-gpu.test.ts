import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { setOutboundPolicyForTests } from "../lib/outbound-http.js";

/**
 * Authorization and audit guards for the GPU routes, plus the two behaviours
 * that only show up end-to-end: the price table really is operator-only (so an
 * unpriced fleet produces null dollars, never $0), and the SSH probe is reached
 * only by a caller allowed to trigger it.
 *
 * SSH is replaced with a spy that rejects, so a 403 also proves the host was
 * never touched.
 */

const mocks = vi.hoisted(() => ({ connectToServer: vi.fn() }));
vi.mock("../services/ssh.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ssh.service.js")>();
  return { ...actual, connectToServer: mocks.connectToServer };
});

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");

const app = await createApp();
const P = "gpu-guard";

let viewerCookie = "";
let editorCookie = "";
let adminCookie = "";
let serverId = 0;
let gpuTypeId = 0;
let endpointId = 0;
let priceId = 0;

type Case = { name: string; method: string; path: () => string; body?: unknown };

const WRITE_ROUTES: Case[] = [
  { name: "POST /gpu/collect/:serverId", method: "POST", path: () => `/api/v1/gpu/collect/${serverId}`, body: {} },
  {
    name: "POST /gpu/endpoints",
    method: "POST",
    path: () => "/api/v1/gpu/endpoints",
    body: { name: `${P}-ep`, url: "http://198.51.100.40:8000" },
  },
  { name: "PATCH /gpu/endpoints/:id", method: "PATCH", path: () => `/api/v1/gpu/endpoints/${endpointId}`, body: { enabled: false } },
  { name: "POST /gpu/endpoints/:id/probe", method: "POST", path: () => `/api/v1/gpu/endpoints/${endpointId}/probe`, body: {} },
  {
    name: "PUT /gpu/prices",
    method: "PUT",
    path: () => "/api/v1/gpu/prices",
    // Prefixed with P so afterAll's cleanup catches the row: spec files share one
    // database, and a leftover price breaks another file's price assertions.
    body: { gpuTypeName: `${P}-provisional`, currency: "USD", pricePerGpuHour: 1.25 },
  },
  { name: "DELETE /gpu/prices/:id", method: "DELETE", path: () => `/api/v1/gpu/prices/${priceId}`, body: undefined },
  { name: "DELETE /gpu/endpoints/:id", method: "DELETE", path: () => `/api/v1/gpu/endpoints/${endpointId}`, body: undefined },
];

const READ_ROUTES: Case[] = [
  { name: "GET /gpu/report", method: "GET", path: () => "/api/v1/gpu/report" },
  { name: "GET /gpu/idle", method: "GET", path: () => "/api/v1/gpu/idle" },
  { name: "GET /gpu/utilization.csv", method: "GET", path: () => "/api/v1/gpu/utilization.csv" },
  { name: "GET /gpu/endpoints", method: "GET", path: () => "/api/v1/gpu/endpoints" },
  { name: "GET /gpu/endpoints/:id", method: "GET", path: () => `/api/v1/gpu/endpoints/${endpointId}` },
  { name: "GET /gpu/prices", method: "GET", path: () => "/api/v1/gpu/prices" },
];

function request(c: Case, cookie?: string, body = c.body) {
  return app.request(c.path(), {
    method: c.method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const get = (path: string, cookie: string) => app.request(path, { headers: { Cookie: cookie } });

/** Audit snapshots are stored as JSON text; parse them for assertions. */
const json = (v: string | null) => (v === null || v === undefined ? v : (JSON.parse(v) as Record<string, unknown>));

beforeAll(async () => {
  viewerCookie = await loginAs(app, "viewer");
  editorCookie = await loginAs(app, "editor");
  adminCookie = await loginAs(app, "admin");

  const gt = await prisma.gpuType.create({ data: { name: `${P}-A100` } });
  gpuTypeId = gt.id;
  const s = await prisma.server.create({
    data: { hostname: `${P}-host.example.com`, ip: "192.0.2.81", username: "ops", gpuCount: 1, gpuTypeId },
  });
  serverId = s.id;
  const ep = await prisma.inferenceEndpoint.create({
    data: { name: `${P}-target`, url: "http://198.51.100.41:8000", serverId, gpuTypeId },
  });
  endpointId = ep.id;
  const price = await prisma.gpuPrice.create({
    data: { gpuTypeName: `${P}-A100`, currency: "USD", pricePerGpuHour: 3, source: "test invoice" },
  });
  priceId = price.id;
});

afterAll(async () => {
  // InferenceSample has no relation field back to the endpoint, so clean by id.
  const epIds = (await prisma.inferenceEndpoint.findMany({ where: { name: { startsWith: `${P}-` } }, select: { id: true } })).map((e) => e.id);
  await prisma.inferenceSample.deleteMany({ where: { endpointId: { in: epIds } } });
  await prisma.inferenceEndpoint.deleteMany({ where: { name: { startsWith: `${P}-` } } });
  await prisma.gpuPrice.deleteMany({ where: { gpuTypeName: { startsWith: `${P}-` } } });
  await prisma.gpuMetricSample.deleteMany({ where: { serverId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
  await prisma.gpuType.deleteMany({ where: { id: gpuTypeId } });
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "gpu." } } });
});

beforeEach(() => {
  mocks.connectToServer.mockReset().mockRejectedValue(new Error("SSH must not be reached in this test"));
});

describe("GPU route guards", () => {
  it.each([...READ_ROUTES, ...WRITE_ROUTES])("rejects an unauthenticated caller: $name", async (c) => {
    const res = await request(c);
    expect(res.status).toBe(401);
  });

  it.each(WRITE_ROUTES)("rejects a viewer: $name", async (c) => {
    const res = await request(c, viewerCookie);
    expect(res.status).toBe(403);
    expect(mocks.connectToServer).not.toHaveBeenCalled();
  });

  it.each(READ_ROUTES)("lets a viewer read: $name", async (c) => {
    const res = await request(c, viewerCookie);
    expect(res.status).toBe(200);
  });

  it.each(WRITE_ROUTES.filter((c) => !c.name.startsWith("DELETE")))(
    "lets an editor (gpu:manage) through: $name",
    async (c) => {
      if (c.name.includes("collect")) {
        // The editor is authorised, so the request reaches SSH — which is mocked
        // to fail. Authorisation passing is the point; the 5xx proves it got there.
        const res = await request(c, editorCookie);
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(mocks.connectToServer).toHaveBeenCalled();
        mocks.connectToServer.mockClear();
        return;
      }
      if (c.name.includes("probe")) {
        // The probe is outbound HTTP, not SSH. Refusing it by policy keeps the
        // test off the network entirely; a policy refusal is still a 200 because
        // it is the expected, explainable answer, not a server error.
        setOutboundPolicyForTests({ allowPrivate: false, allowHttp: false, allowlist: [] });
        try {
          const res = await request(c, editorCookie);
          expect(res.status).toBe(200);
          const body = (await res.json()) as { status: string; policyMessage: string | null };
          expect(body.status).toBe("blocked");
          expect(body.policyMessage).toBeTruthy();
        } finally {
          setOutboundPolicyForTests(null);
        }
        return;
      }
      const res = await request(c, editorCookie);
      expect([200, 201]).toContain(res.status);
    },
  );

  it("keeps delete (gpu:delete) from an editor on both deleting routes", async () => {
    for (const c of WRITE_ROUTES.filter((r) => r.name.startsWith("DELETE"))) {
      const res = await request(c, editorCookie);
      expect(res.status, c.name).toBe(403);
      expect(mocks.connectToServer).not.toHaveBeenCalled();
    }
    // Still present, because the editor was refused before any write.
    expect(await prisma.inferenceEndpoint.count({ where: { id: endpointId, deletedAt: null } })).toBe(1);
    expect(await prisma.gpuPrice.count({ where: { id: priceId } })).toBe(1);
  });
});

describe("GPU routes write audit rows for every mutation", () => {
  it("audits a price upsert with before and after, and never any secret material", async () => {
    const res = await app.request("/api/v1/gpu/prices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ gpuTypeName: `${P}-A100`, currency: "USD", pricePerGpuHour: 4.5, source: "revised invoice" }),
    });
    expect(res.status).toBe(200);
    const row = await prisma.auditLog.findFirst({ where: { action: "gpu.price_set" }, orderBy: { id: "desc" } });
    expect(row).not.toBeNull();
    expect(row!.entity).toBe("GpuPrice");
    expect(json(row!.afterJson)).toMatchObject({ pricePerGpuHour: 4.5, gpuTypeName: `${P}-A100` });
    expect(json(row!.beforeJson)).toMatchObject({ pricePerGpuHour: 3 });
    expect(row!.actorEmail).toBe("editor@inventory.local");
  });

  it("audits endpoint create/update/delete and records only that a token exists", async () => {
    const create = await app.request("/api/v1/gpu/endpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ name: `${P}-audited`, url: "http://198.51.100.42:8000", authToken: "sup3r-secret-bearer" }),
    });
    expect(create.status).toBe(201);
    const created = (await create.json()) as { id: number; hasAuthToken: boolean };
    // The response DTO says a token exists and never carries it.
    expect(created.hasAuthToken).toBe(true);
    expect(JSON.stringify(create)).not.toContain("sup3r-secret-bearer");

    const patch = await app.request(`/api/v1/gpu/endpoints/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patch.status).toBe(200);

    const del = await app.request(`/api/v1/gpu/endpoints/${created.id}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
    expect(del.status).toBe(200);

    const actions = (
      await prisma.auditLog.findMany({ where: { entityId: String(created.id), action: { startsWith: "gpu.endpoint_" } }, orderBy: { id: "asc" } })
    ).map((a) => a.action);
    expect(actions).toEqual(["gpu.endpoint_create", "gpu.endpoint_update", "gpu.endpoint_delete"]);

    const audit = await prisma.auditLog.findFirst({ where: { action: "gpu.endpoint_create", entityId: String(created.id) } });
    expect(json(audit!.afterJson)).toMatchObject({ hasAuthToken: true });
    const serialised = audit!.afterJson ?? "";
    expect(serialised).not.toContain("sup3r-secret-bearer");
    expect(serialised).not.toMatch(/authToken(Enc)?["']?\s*:/);

    // Soft delete: the row survives, disabled, and disappears from the list.
    expect(await prisma.inferenceEndpoint.count({ where: { id: created.id, deletedAt: { not: null } } })).toBe(1);
    const list = (await (await get("/api/v1/gpu/endpoints", viewerCookie)).json()) as { items: { id: number }[] };
    expect(list.items.some((i) => i.id === created.id)).toBe(false);
  });

  it("audits a CSV export with the row count, not the rows", async () => {
    const res = await get("/api/v1/gpu/utilization.csv?hours=24", viewerCookie);
    expect(res.status).toBe(200);
    const row = await prisma.auditLog.findFirst({ where: { action: "gpu.report_export" }, orderBy: { id: "desc" } });
    expect(json(row!.afterJson)).toMatchObject({ windowHours: 24 });
    // Only the row COUNT is audited, never the exported rows themselves.
    expect(row!.afterJson).not.toContain("example.com");
  });

  it("audits a collect with the sources that answered", async () => {
    mocks.connectToServer.mockResolvedValue({
      client: {
        exec: (_c: string, cb: (e: Error | undefined, s: unknown) => void) => {
          const h: Record<string, (a?: unknown) => void> = {};
          const stream = { on: (e: string, f: (a?: unknown) => void) => ((h[e] = f), stream), stderr: { on: () => stream } };
          cb(undefined, stream);
          setImmediate(() => {
            h["data"]?.(
              Buffer.from(
                "===GPUCAP===\nNVML=1\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0\n" +
                  "===GPUNVML===\nLEVEL=3\n0, GPU-aaaa, S1, 00000000:3B:00.0, NVIDIA A100 80GB, 99, 40000, 81920, 60, N/A, 300, 400, N/A, P0, 1410, 2000, Enabled, 550.0, Disabled\n",
              ),
            );
            h["close"]?.();
          });
        },
        end: () => undefined,
      },
      password: null,
      target: {},
    });
    const res = await app.request(`/api/v1/gpu/collect/${serverId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { gpus: unknown[]; samplesWritten: number };
    expect(body.gpus).toHaveLength(1);
    expect(body.samplesWritten).toBe(1);

    const row = await prisma.auditLog.findFirst({ where: { action: "gpu.collect", entityId: String(serverId) }, orderBy: { id: "desc" } });
    expect(json(row!.afterJson)).toMatchObject({ gpus: 1, samplesWritten: 1, sources: ["nvidia-smi"] });
    // Vendor text is untrusted and can be huge; the audit log gets counts only.
    expect(row!.afterJson).not.toContain("NVIDIA A100");
  });
});

describe("GPU fleet report against stored history", () => {
  beforeAll(async () => {
    // The collect test above left a 99% reading on this GPU, which correctly
    // breaks any idle run. The report needs a host whose whole window is quiet.
    await prisma.gpuMetricSample.deleteMany({ where: { serverId } });
    await prisma.gpuPrice.upsert({
      where: { gpuTypeName: `${P}-A100` },
      create: { gpuTypeName: `${P}-A100`, currency: "USD", pricePerGpuHour: 2 },
      update: { pricePerGpuHour: 2 },
    });
    const now = Date.now();
    const rows = [];
    // 24h of 2%-utilization history at 15-minute cadence → sustained idle.
    for (let i = 0; i < 80; i++) {
      rows.push({
        serverId,
        gpuIndex: 0,
        gpuUuid: "GPU-guard",
        uuidSource: "uuid",
        gpuName: "NVIDIA A100 80GB",
        vendor: "nvidia",
        source: "nvidia-smi",
        utilPct: 2,
        memUsedMb: 1000,
        powerWatts: 60,
        procCount: 0,
        collectedAt: new Date(now - i * 15 * 60_000),
      });
    }
    await prisma.gpuMetricSample.createMany({ data: rows });
  });

  it("reports the priced GPU, its idle verdict and the monthly cost", async () => {
    const body = (await (await get("/api/v1/gpu/report?windowHours=24", viewerCookie)).json()) as {
      windowHours: number;
      fleet: { hostname: string; gpuCount: number; idle: boolean; pricePerGpuHour: number | null; estimatedMonthlyCost: number | null; avgUtilPct: number | null }[];
      totals: { gpuCount: number; idleGpuCount: number; unpricedGpuCount: number; estimatedMonthlyCost: number | null; idleMonthlyCost: number | null };
      rightSizing: { recommendedGpuCount: number | null; note: string };
      endpoints: unknown[];
    };
    const mine = body.fleet.find((f) => f.hostname === `${P}-host.example.com`);
    expect(mine).toBeDefined();
    expect(mine!.gpuCount).toBe(1);
    expect(mine!.idle).toBe(true);
    expect(mine!.avgUtilPct).toBe(2);
    expect(mine!.pricePerGpuHour).toBe(2);
    // 1 GPU × $2/h × 730 h/month.
    expect(mine!.estimatedMonthlyCost).toBeCloseTo(1460, 1);
    expect(body.totals.idleGpuCount).toBeGreaterThanOrEqual(1);
    // Report is about the fleet, so it carries the endpoint list for one screen.
    expect(Array.isArray(body.endpoints)).toBe(true);
    // A nearly-idle priced fleet should shrink to at most the GPUs it has.
    expect(body.rightSizing.recommendedGpuCount).toBeLessThanOrEqual(body.totals.gpuCount);
    expect(body.rightSizing.recommendedGpuCount).toBeGreaterThanOrEqual(1);
  });

  it("leaves dollar figures null for GPUs the operator has not priced", async () => {
    const other = await prisma.server.create({
      data: { hostname: `${P}-free.example.com`, ip: "192.0.2.82", username: "ops", gpuCount: 2 },
    });
    try {
      await prisma.gpuMetricSample.createMany({
        data: [
          { serverId: other.id, gpuIndex: 0, gpuName: "Mystery Card", vendor: "unknown", source: "amd-sysfs", utilPct: 80, procCount: 0 },
          { serverId: other.id, gpuIndex: 1, gpuName: "Mystery Card", vendor: "unknown", source: "amd-sysfs", utilPct: null, procCount: 0 },
        ],
      });
      const body = (await (await get("/api/v1/gpu/report", viewerCookie)).json()) as {
        fleet: { hostname: string; pricePerGpuHour: number | null; estimatedMonthlyCost: number | null }[];
        totals: { unpricedGpuCount: number };
      };
      const row = body.fleet.find((f) => f.hostname === `${P}-free.example.com`)!;
      expect(row.pricePerGpuHour).toBeNull();
      // Null, not 0: "we do not know the price" must not read as "it is free".
      expect(row.estimatedMonthlyCost).toBeNull();
      expect(body.totals.unpricedGpuCount).toBeGreaterThanOrEqual(2);
    } finally {
      await prisma.gpuMetricSample.deleteMany({ where: { serverId: other.id } });
      await prisma.server.deleteMany({ where: { id: other.id } });
    }
  });

  it("serves the utilization CSV with a header row even when empty", async () => {
    const res = await get("/api/v1/gpu/utilization.csv?hours=24", viewerCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain("attachment; filename=");
    const text = await res.text();
    expect(text.split("\n")[0]).toBe("server,server_id,gpu,at,util_pct,mem_used_mb,power_watts,gpu_type");
    expect(text).toContain(`${P}-host.example.com`);
    // The rows are the window, not the whole history.
    const rows = text.trim().split("\n").length - 1;
    const inWindow = await prisma.gpuMetricSample.count({ where: { collectedAt: { gte: new Date(Date.now() - 24 * 3600_000) } } });
    expect(rows).toBe(Math.min(inWindow, 50_000));
    // An empty window still produces a header, so a consumer always has columns.
    const { gpuUtilizationCsv } = await import("../services/gpu/fleet.service.js");
    expect(gpuUtilizationCsv([])).toBe("server,server_id,gpu,at,util_pct,mem_used_mb,power_watts,gpu_type\n");
  });

  it("answers the idle endpoint with the configured threshold", async () => {
    const body = (await (await get("/api/v1/gpu/idle", viewerCookie)).json()) as {
      thresholdPct: number;
      sustainedHours: number;
      items: { serverId: number; verdict: string }[];
    };
    expect(body.thresholdPct).toBe(5);
    expect(body.sustainedHours).toBe(6);
    const mine = body.items.find((i) => i.serverId === serverId);
    expect(mine?.verdict).toBe("idle");
  });
});

describe("GPU route validation", () => {
  it("404s for a server or endpoint that does not exist", async () => {
    expect((await app.request("/api/v1/gpu/collect/999999", { method: "POST", headers: { Cookie: editorCookie } })).status).toBe(404);
    expect((await get("/api/v1/gpu/endpoints/999999", viewerCookie)).status).toBe(404);
    expect((await app.request("/api/v1/gpu/endpoints/999999/probe", { method: "POST", headers: { Cookie: editorCookie } })).status).toBe(404);
    expect((await app.request("/api/v1/gpu/prices/999999", { method: "DELETE", headers: { Cookie: adminCookie } })).status).toBe(404);
  });

  it("rejects an endpoint URL that is not a URL, and a path that is not absolute", async () => {
    const cases: Record<string, unknown>[] = [
      { name: "x", url: "not a url" },
      { name: "x", url: "javascript:alert(1)" },
      { name: "x", url: "http://198.51.100.5:8000", metricsPath: "metrics" },
      { name: "x", url: "http://198.51.100.5:8000", metricsPath: "//169.254.169.254/metrics" },
      { name: "x", url: "http://198.51.100.5:8000", metricsPath: "/a b" },
      { name: "x", url: "http://198.51.100.5:8000", backend: "tensorflow" },
    ];
    for (const body of cases) {
      const res = await app.request("/api/v1/gpu/endpoints", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: editorCookie },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("rejects a price that is negative, absurd, or missing a currency", async () => {
    for (const body of [
      { gpuTypeName: "X", pricePerGpuHour: -1 },
      { gpuTypeName: "X", pricePerGpuHour: 1e9 },
      { gpuTypeName: "X", pricePerGpuHour: 1, currency: "DOLLARS" },
      { gpuTypeName: "   ", pricePerGpuHour: 1 },
    ]) {
      const res = await app.request("/api/v1/gpu/prices", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: editorCookie },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("rejects an unknown server or GPU type on an endpoint instead of dangling a foreign key", async () => {
    const res = await app.request("/api/v1/gpu/endpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ name: `${P}-dangling`, url: "http://198.51.100.43:8000", serverId: 999_999 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: { message: string } }).error.message).toMatch(/999999/);
  });

  it("binds an endpoint to a server and GPU type so $/token can be attributed", async () => {
    const res = await app.request("/api/v1/gpu/endpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ name: `${P}-bound`, url: "http://198.51.100.44:8000", serverId, gpuTypeId, backend: "vllm" }),
    });
    expect(res.status).toBe(201);
    const dto = (await res.json()) as { serverId: number; serverHostname: string; gpuTypeId: number; gpuTypeName: string; backend: string };
    expect(dto.serverId).toBe(serverId);
    expect(dto.serverHostname).toBe(`${P}-host.example.com`);
    expect(dto.gpuTypeName).toBe(`${P}-A100`);
    expect(dto.backend).toBe("vllm");
  });

  it("clears a stored token only when the operator sends an empty string", async () => {
    const create = (await (
      await app.request("/api/v1/gpu/endpoints", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: editorCookie },
        body: JSON.stringify({ name: `${P}-token`, url: "http://198.51.100.45:8000", authToken: "abc" }),
      })
    ).json()) as { id: number; hasAuthToken: boolean };
    expect(create.hasAuthToken).toBe(true);

    const untouched = await app.request(`/api/v1/gpu/endpoints/${create.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ name: `${P}-token2` }),
    });
    expect((await untouched.json() as { hasAuthToken: boolean }).hasAuthToken).toBe(true);

    const cleared = await app.request(`/api/v1/gpu/endpoints/${create.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ authToken: "" }),
    });
    expect((await cleared.json() as { hasAuthToken: boolean }).hasAuthToken).toBe(false);
  });

  it("resets the counter snapshot when the URL changes, so tokens/sec cannot jump", async () => {
    const created = await prisma.inferenceEndpoint.create({
      data: { name: `${P}-counter`, url: "http://198.51.100.46:8000", lastCounters: [{ name: "x", labels: "", value: 5 }] as never, lastProbeAt: new Date(), lastStatus: "up" },
    });
    const res = await app.request(`/api/v1/gpu/endpoints/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ url: "http://198.51.100.47:8000" }),
    });
    expect(res.status).toBe(200);
    const row = await prisma.inferenceEndpoint.findUnique({ where: { id: created.id } });
    expect(row!.lastCounters).toBeNull();
    expect(row!.lastProbeAt).toBeNull();
    expect(row!.lastStatus).toBe("unknown");
    await prisma.inferenceEndpoint.deleteMany({ where: { id: created.id } });
  });

  it("upserts a price case-insensitively so A100 and a100 cannot diverge", async () => {
    const first = await app.request("/api/v1/gpu/prices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ gpuTypeName: `${P}-Mixed`, pricePerGpuHour: 1 }),
    });
    expect(first.status).toBe(201);
    const second = await app.request("/api/v1/gpu/prices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ gpuTypeName: `${P}-mixed`, pricePerGpuHour: 2 }),
    });
    expect(second.status).toBe(200);
    const rows = await prisma.gpuPrice.findMany({ where: { gpuTypeName: { equals: `${P}-Mixed`, mode: "insensitive" } } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pricePerGpuHour).toBe(2);
    await prisma.gpuPrice.deleteMany({ where: { id: rows[0]!.id } });
  });

  it("filters the report by server", async () => {
    const res = await get(`/api/v1/gpu/report?serverId=${serverId}`, viewerCookie);
    const body = (await res.json()) as { fleet: { hostname: string }[] };
    expect(body.fleet.every((f) => f.hostname === `${P}-host.example.com`)).toBe(true);
    expect(body.fleet.length).toBe(1);
  });
});
