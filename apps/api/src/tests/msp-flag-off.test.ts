import { describe, it, expect, beforeAll, afterAll } from "vitest";

/**
 * T4-MSP flag-OFF byte-identity: on a Free/Pro install (no `msp` licence
 * feature) the tenancy surface must not exist AT ALL — every tenant route is
 * 404, tenant headers/params are inert, no security-audit rows appear, and
 * existing endpoints answer exactly as they did before tenancy shipped.
 *
 * Own fork (vitest isolates per file), so licence juggling here cannot leak
 * into other spec files; each test sets its own licence state and the file
 * restores "free" at the end.
 */

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { invalidateMspFlagCache } = await import("../lib/tenant.js");
const { env } = await import("../env.js");

const app = await createApp();

async function setEnterprise(on: boolean) {
  if (on) {
    await prisma.systemLicense.upsert({
      where: { id: 1 },
      create: { id: 1, key: "LIC-TEST-MSP-OFF", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
      update: { key: "LIC-TEST-MSP-OFF", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
    });
  } else {
    await prisma.systemLicense.deleteMany({});
  }
  invalidateMspFlagCache();
}

let admin = ""; // assigned in beforeAll (fixture accounts seed in a hook)

const get = (path: string, headers: Record<string, string> = {}) =>
  app.request(path, { headers: { Cookie: admin, ...headers } });

beforeAll(async () => {
  admin = await loginAs(app, "admin");
  await setEnterprise(false);
  // One server so list/detail byte-comparisons have content.
  const existing = await prisma.server.findFirst({ where: { hostname: "flagoff-host" } });
  if (!existing) {
    await prisma.server.create({ data: { hostname: "flagoff-host", ip: "10.255.40.1", username: "root" } });
  }
});

afterAll(async () => {
  await prisma.server.deleteMany({ where: { hostname: "flagoff-host" } });
  await setEnterprise(false);
});

describe("flag off (no enterprise licence)", () => {
  it("tenant console 404 for admin; logo route 404; not even 403", async () => {
    expect((await get("/api/v1/tenants")).status).toBe(404);
    expect((await get("/api/v1/tenants/mine")).status).toBe(404);
    expect((await get("/api/v1/tenants/1")).status).toBe(404);
    const post = await app.request("/api/v1/tenants", {
      method: "POST",
      headers: { Cookie: admin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Ghost", slug: "ghost-tenant" }),
    });
    expect(post.status).toBe(404);
    expect(await prisma.tenant.findUnique({ where: { slug: "ghost-tenant" } })).toBeNull();
    const anon = await app.request("/api/v1/public/tenant-logo/1/logo.png");
    expect(anon.status).toBe(404);
  });

  it("tenant headers and query params are inert on existing routes", async () => {
    const base = await get("/api/v1/servers");
    expect(base.status).toBe(200);
    const baseBody = await base.text();

    const withHeader = await get("/api/v1/servers", { "x-rackmap-tenant": "default" });
    expect(withHeader.status).toBe(200);
    expect(await withHeader.text()).toBe(baseBody);

    const withBogus = await get("/api/v1/servers", { "x-rackmap-tenant": "tenant-that-does-not-exist" });
    expect(withBogus.status).toBe(200);
    expect(await withBogus.text()).toBe(baseBody);

    const withQuery = await get("/api/v1/servers?tenant=nope");
    expect(withQuery.status).toBe(200);
    expect(await withQuery.text()).toBe(baseBody);
  });

  it("no tenant.forbidden audit rows can exist while off", async () => {
    await get("/api/v1/servers", { "x-rackmap-tenant": "ghost" });
    const rows = await prisma.auditLog.findMany({ where: { action: "tenant.forbidden" } });
    expect(rows.length).toBe(0);
  });

  it("no DTO carries a tenantId key while off", async () => {
    const list = (await (await get("/api/v1/servers")).json()) as { items?: any[] };
    const items = Array.isArray(list) ? (list as any[]) : (list.items ?? []);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(JSON.stringify(item)).not.toMatch(/tenantId/);
  });
});

describe("flag flip (same app instance)", () => {
  it("enterprise licence turns the console on; removal turns it back off", async () => {
    expect((await get("/api/v1/tenants")).status).toBe(404);

    await setEnterprise(true);
    const on = await get("/api/v1/tenants");
    expect(on.status).toBe(200);
    const list = (await on.json()) as any[];
    expect(list.some((t) => t.slug === "default")).toBe(true);

    await setEnterprise(false);
    expect((await get("/api/v1/tenants")).status).toBe(404);

    // And the header is inert again immediately (resolution cached per
    // request only; no cross-request residue).
    const after = await get("/api/v1/servers", { "x-rackmap-tenant": "default" });
    expect(after.status).toBe(200);
  });

  it("MSP_ENABLED=false forces tenancy off even with a valid enterprise licence", async () => {
    await setEnterprise(true);
    expect((await get("/api/v1/tenants")).status).toBe(200);
    const original = env.MSP_ENABLED;
    try {
      (env as any).MSP_ENABLED = false;
      invalidateMspFlagCache();
      expect((await get("/api/v1/tenants")).status).toBe(404);
      // Header inert while forced off:
      const h = await get("/api/v1/servers", { "x-rackmap-tenant": "default" });
      expect(h.status).toBe(200);
    } finally {
      (env as any).MSP_ENABLED = original;
      invalidateMspFlagCache();
    }
    await setEnterprise(false);
  });
});
