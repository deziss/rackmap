import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { generateId } from "better-auth";
import { createRequire } from "node:module";

// better-auth does not export its crypto from the package root; setup.ts
// reaches the same file this way.
const _req = createRequire(import.meta.url);
const baDir = _req.resolve("better-auth").replace(/\/[^/]+$/, "");
const { hashPassword } = (await import(`file://${baDir}/crypto/password.mjs`)) as {
  hashPassword: (pw: string) => Promise<string>;
};

/**
 * T4-MSP core: the tenant console, the flag gate, membership semantics and
 * the default-tenant invariants.
 *
 * The licence decision (feature "msp") is cached in the licence cache, so
 * this file uses ONE process-level licence: an enterprise license row (MSP
 * on) exists for the whole file, created before the first request, and every
 * test asserts within it. The flag-OFF shape is covered by msp-flag-off.test.ts,
 * which runs in its own fork without the enterprise row.
 */

const RHO = { id: 3001, slug: "rho-test" };
const SIGMA = { id: 3002, slug: "sigma-test" };

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { ensureDefaultTenant, invalidateMspFlagCache } = await import("../lib/tenant.js");
const envMod = await import("../env.js");

const app = await createApp();

// Enterprise licence BEFORE any request, so the first getLicenseStatus()
// computes (and caches) an MSP-on verdict.
async function seedEnterpriseLicense() {
  await prisma.systemLicense.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      key: "LIC-TEST-MSP-ENTERPRISE",
      tier: "enterprise",
      maxServers: -1,
      featuresJson: "{}",
      expiresAt: null,
    },
    update: { key: "LIC-TEST-MSP-ENTERPRISE", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
  });
  invalidateMspFlagCache();
}

const MSP_PW = "Msp-Test-123!";

/**
 * Ensure a global-role user exists (password via better-auth crypto, like
 * setup.ts) and return their session cookie. Sign-ins here (4) stay far below
 * the shared 10-per-60s limiter since helpers.ts caches the fixture logins.
 */
async function sessionCookieFor(opts: { email: string; name: string; role: string }): Promise<string> {
  let user = await prisma.user.findUnique({ where: { email: opts.email } });
  const hpw = await hashPassword(MSP_PW);
  if (!user) {
    const uid = generateId();
    const now = new Date();
    await prisma.$transaction([
      prisma.user.create({ data: { id: uid, name: opts.name, email: opts.email, emailVerified: true, role: opts.role, createdAt: now, updatedAt: now } }),
      prisma.account.create({ data: { id: generateId(), userId: uid, accountId: uid, providerId: "credential", password: hpw, createdAt: now, updatedAt: now } }),
    ]);
  } else {
    if (user.role !== opts.role) user = await prisma.user.update({ where: { id: user.id }, data: { role: opts.role } });
    await prisma.account.updateMany({ where: { userId: user.id, providerId: "credential" }, data: { password: hpw } });
  }
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: opts.email, password: MSP_PW }),
  });
  if (!res.ok) throw new Error(`sessionCookieFor(${opts.email}) failed: ${res.status}`);
  return (res.headers.get("set-cookie") ?? "")
    .split(",")
    .map((p) => p.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

// Assigned in beforeAll: setup.ts seeds the fixture accounts in a beforeAll
// hook, which runs after this module's top level.
let adminCookie = "";
let editorCookie = "";
let rhoMemberCookie = "";
let sigmaMemberCookie = "";
let exMemberCookie = "";

const j = (res: Response) => res.json() as Promise<any>;

async function api(cookie: string, path: string, init: RequestInit = {}) {
  return app.request(path, {
    ...init,
    headers: { Cookie: cookie, ...(init.headers ?? {}) },
  });
}

async function cleanupTenants() {
  await prisma.$transaction([
    prisma.server.deleteMany({ where: { tenantId: { in: [RHO.id, SIGMA.id] } } }),
    prisma.userTenantRole.deleteMany({ where: { tenantId: { in: [RHO.id, SIGMA.id] } } }),
    prisma.tenant.deleteMany({ where: { id: { in: [RHO.id, SIGMA.id] } } }),
    prisma.auditLog.deleteMany({ where: { entity: "Tenant", entityId: { in: [String(RHO.id), String(SIGMA.id)] } } }),
    prisma.user.deleteMany({ where: { email: { in: ["rho-member@msp.local", "sigma-member@msp.local", "ex-member@msp.local", "msp-alice@msp.local"] } } }),
  ]);
}

beforeAll(async () => {
  adminCookie = await loginAs(app, "admin");
  editorCookie = await loginAs(app, "editor");
  await seedEnterpriseLicense();
  await ensureDefaultTenant();
  await cleanupTenants();
  // Non-member accounts (global roles) created directly in the DB.
  rhoMemberCookie = await sessionCookieFor({ email: "rho-member@msp.local", name: "Rho Person", role: "member" });
  sigmaMemberCookie = await sessionCookieFor({ email: "sigma-member@msp.local", name: "Sigma Person", role: "member" });
  exMemberCookie = await sessionCookieFor({ email: "ex-member@msp.local", name: "Ex Person", role: "member" });

  const rho = await prisma.tenant.create({ data: { id: RHO.id, name: "Rho Corp", slug: RHO.slug } });
  const sigma = await prisma.tenant.create({ data: { id: SIGMA.id, name: "Sigma Ltd", slug: SIGMA.slug } });
  const rhoUser = await prisma.user.findUniqueOrThrow({ where: { email: "rho-member@msp.local" } });
  const sigmaUser = await prisma.user.findUniqueOrThrow({ where: { email: "sigma-member@msp.local" } });
  const exUser = await prisma.user.findUniqueOrThrow({ where: { email: "ex-member@msp.local" } });
  await prisma.userTenantRole.create({ data: { userId: rhoUser.id, tenantId: rho.id, role: "admin" } });
  await prisma.userTenantRole.create({ data: { userId: sigmaUser.id, tenantId: sigma.id, role: "member" } });
  // ex-member briefly belongs to rho, then the row is revoked (membership-gone case).
  await prisma.userTenantRole.create({ data: { userId: exUser.id, tenantId: rho.id, role: "viewer" } });
  await prisma.userTenantRole.deleteMany({ where: { userId: exUser.id, tenantId: rho.id } });
});

afterAll(cleanupTenants);

describe("default tenant", () => {
  it("exists with reserved id 1 and slug default", async () => {
    const t = await prisma.tenant.findUnique({ where: { id: 1 } });
    expect(t?.slug).toBe("default");
    expect(t?.enabled).toBe(true);
  });

  it("POSTing the default slug is refused", async () => {
    const res = await api(adminCookie, "/api/v1/tenants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Dup Default", slug: "default" }),
    });
    expect(res.status).toBe(409);
  });
});

describe("tenant console gate", () => {
  it("requires a session (401 anonymous)", async () => {
    const res = await app.request("/api/v1/tenants");
    expect(res.status).toBe(401);
  });

  it("editor (no tenant.read) sees only the default tenant, never the list of customers", async () => {
    // GET /tenants doubles as the switcher payload, so it is not read-gated;
    // what a non-admin can see is hard-filtered to default + memberships.
    const res = await api(editorCookie, "/api/v1/tenants");
    expect(res.status).toBe(200);
    expect((await j(res)).map((t: any) => t.slug)).toEqual(["default"]);
    // Manage verbs stay admin-only:
    const create = await api(editorCookie, "/api/v1/tenants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Nope", slug: "editor-nope" }),
    });
    expect(create.status).toBe(403);
  });

  it("admin lists tenants including default, rho, sigma; dto has no tenantId key", async () => {
    const res = await api(adminCookie, "/api/v1/tenants");
    expect(res.status).toBe(200);
    const list = await j(res);
    const slugs = list.map((t: any) => t.slug);
    expect(slugs).toEqual(expect.arrayContaining(["default", RHO.slug, SIGMA.slug]));
    expect(list.find((t: any) => t.slug === RHO.slug).myRole).toBe("admin");
    for (const t of list) expect(t).not.toHaveProperty("tenantId");
  });

  it("member sees only default + their tenant in GET /tenants", async () => {
    const res = await api(rhoMemberCookie, "/api/v1/tenants");
    const list = await j(res);
    expect(list.map((t: any) => t.slug).sort()).toEqual(["default", RHO.slug]);
  });

  it("revoked membership disappears from /tenants", async () => {
    const res = await api(exMemberCookie, "/api/v1/tenants");
    expect((await j(res)).map((t: any) => t.slug)).toEqual(["default"]);
  });
});

describe("tenant lifecycle", () => {
  it("create → 201 with dto; duplicate slug → 409; bad slug → 400", async () => {
    const created = await api(adminCookie, "/api/v1/tenants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Tmp Tenant", slug: "tmp-tenant-life" }),
    });
    expect(created.status).toBe(201);
    const dto = await j(created);
    expect(dto.myRole).toBe("admin");
    expect(dto.enabled).toBe(true);

    const dup = await api(adminCookie, "/api/v1/tenants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Other", slug: "tmp-tenant-life" }),
    });
    expect(dup.status).toBe(409);

    const bad = await api(adminCookie, "/api/v1/tenants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Bad", slug: "Bad_Slug!" }),
    });
    expect(bad.status).toBe(400);

    const row = await prisma.tenant.findUnique({ where: { slug: "tmp-tenant-life" } });
    expect(row).not.toBeNull();
    expect(await prisma.server.count({ where: { tenantId: row!.id } })).toBe(0);
    await prisma.tenant.delete({ where: { id: row!.id } });
  });

  it("deactivate hides from lists, blocks edits, reactivate restores", async () => {
    const off = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(off.status).toBe(200);
    expect((await j(off)).enabled).toBe(false);

    // Sigma member now only sees default.
    const mine = await api(sigmaMemberCookie, "/api/v1/tenants/mine");
    expect((await j(mine)).map((t: any) => t.slug)).toEqual(["default"]);

    // Editing a deactivated tenant is refused until reactivated.
    const edit = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Sigma Renamed" }),
    });
    expect(edit.status).toBe(403);

    // Member access to a disabled tenant is gone (404, same as unknown).
    const memberGet = await api(sigmaMemberCookie, `/api/v1/tenants/${SIGMA.id}`);
    expect(memberGet.status).toBe(404);
    // Admin still sees it (staff must be able to reactivate).
    const adminGet = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}`);
    expect(adminGet.status).toBe(200);

    const on = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(on.status).toBe(200);
    expect((await j(on)).enabled).toBe(true);
  });

  it("tenant limit uses MSP_MAX_TENANTS on enabled count", async () => {
    const original = envMod.env.MSP_MAX_TENANTS;
    try {
      (envMod.env as any).MSP_MAX_TENANTS = 1; // default is enabled → nothing fits
      const res = await api(adminCookie, "/api/v1/tenants", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Over Cap", slug: "over-cap-tenant" }),
      });
      expect(res.status).toBe(403);
      const body = await j(res);
      expect(JSON.stringify(body)).toMatch(/MSP_MAX_TENANTS/);
      expect(await prisma.tenant.findUnique({ where: { slug: "over-cap-tenant" } })).toBeNull();
    } finally {
      (envMod.env as any).MSP_MAX_TENANTS = original;
    }
  });
});

describe("branding", () => {
  it("PUT merges, empty string removes, bad accent → 400; lenient read", async () => {
    const put1 = await api(adminCookie, `/api/v1/tenants/${RHO.id}/branding`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accentColor: "#ff0055", statusPageBrand: "Rho Status" }),
    });
    expect(put1.status).toBe(200);
    expect((await j(put1)).branding.accentColor).toBe("#ff0055");

    const put2 = await api(adminCookie, `/api/v1/tenants/${RHO.id}/branding`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accentColor: "", emailFooter: "Rho Ops" }),
    });
    const b = (await j(put2)).branding;
    expect(b.accentColor).toBeUndefined();
    expect(b.emailFooter).toBe("Rho Ops");
    expect(b.statusPageBrand).toBe("Rho Status");

    const bad = await api(adminCookie, `/api/v1/tenants/${RHO.id}/branding`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accentColor: "crimson" }),
    });
    expect(bad.status).toBe(400);

    // Hand-edited junk brandingJson must not 500 the console — fields drop.
    await prisma.tenant.update({ where: { id: RHO.id }, data: { brandingJson: "{oops" } });
    const get = await api(adminCookie, `/api/v1/tenants/${RHO.id}`);
    expect(get.status).toBe(200);
    expect((await j(get)).branding).toEqual({});
  });

  it("logo: sniff accepts PNG, refuses exe/gif; anonymous serve; disabled 404", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const up = await api(adminCookie, `/api/v1/tenants/${RHO.id}/logo`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: png,
    });
    expect(up.status).toBe(200);
    const dto = await j(up);
    expect(dto.contentType).toBe("image/png");
    expect(dto.logoUrl).toBe(`/api/v1/public/tenant-logo/${RHO.id}/logo.png`);

    // Served anonymously with the sniffed type (no Cookie header at all).
    const anon = await app.request(`/api/v1/public/tenant-logo/${RHO.id}/logo.png`);
    expect(anon.status).toBe(200);
    expect(anon.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await anon.arrayBuffer()).equals(png)).toBe(true);

    const exe = await api(adminCookie, `/api/v1/tenants/${RHO.id}/logo`, {
      method: "POST",
      body: Buffer.from("MZ\x90\x00 fake exe"),
    });
    expect(exe.status).toBe(400);

    const gif = await api(adminCookie, `/api/v1/tenants/${RHO.id}/logo`, {
      method: "POST",
      body: Buffer.from("GIF89a rest"),
    });
    // GIF is NOT in the accepted set (closed: png/jpeg/webp). If the guard
    // regressed, `GIF89a` would be stored and served — this asserts refusal.
    expect(gif.status).toBe(400);

    const empty = await api(adminCookie, `/api/v1/tenants/${RHO.id}/logo`, { method: "POST" });
    expect([400, 404]).toContain(empty.status);

    // Disabled tenant → logo gone (public surface follows enabled state).
    await api(adminCookie, `/api/v1/tenants/${RHO.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    const gone = await app.request(`/api/v1/public/tenant-logo/${RHO.id}/logo.png`);
    expect(gone.status).toBe(404);
    await api(adminCookie, `/api/v1/tenants/${RHO.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
  });
});

describe("members", () => {
  it("grant by email → 201, re-grant changes role → 200, unknown user → 404", async () => {
    const aliceEmail = "msp-alice@msp.local";
    let res = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}/members`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: aliceEmail, role: "member" }),
    });
    expect(res.status).toBe(404); // no such user yet

    await sessionCookieFor({ email: aliceEmail, name: "Alice", role: "member" });
    res = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}/members`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: aliceEmail, role: "member" }),
    });
    expect(res.status).toBe(201);
    const grantBody = await j(res);
    expect(grantBody).toMatchObject({ role: "member" });

    res = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}/members`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: aliceEmail, role: "admin" }),
    });
    expect(res.status).toBe(200);

    const list = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}/members`);
    expect(list.status).toBe(200);
    expect((await j(list)).find((m: any) => m.email === aliceEmail)).toMatchObject({ role: "admin" });

    const alice = await prisma.user.findUniqueOrThrow({ where: { email: aliceEmail } });
    const del = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}/members/${alice.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    const again = await api(adminCookie, `/api/v1/tenants/${SIGMA.id}/members/${alice.id}`, { method: "DELETE" });
    expect(again.status).toBe(404);

    // Granting membership never changes the global role.
    const after = await prisma.user.findUniqueOrThrow({ where: { email: aliceEmail } });
    expect(after.role).toBe("member");
  });

  it("members list requires manage (global member gets 403)", async () => {
    const res = await api(rhoMemberCookie, `/api/v1/tenants/${RHO.id}/members`);
    // rhoMember holds the global "member" role (no tenant.manage), so RBAC
    // rejects before membership even matters.
    expect(res.status).toBe(403);
  });
});

describe("usage + counts", () => {
  it("usage counts only the tenant's rows; admin list carries hostCount", async () => {
    await prisma.server.create({
      data: { hostname: "msp-rho-host", ip: "10.255.31.1", tenantId: RHO.id, username: "root" },
    });
    const usage = await api(adminCookie, `/api/v1/tenants/${RHO.id}/usage`);
    expect(usage.status).toBe(200);
    const u = await j(usage);
    expect(u.hostCount).toBe(1);
    expect(u.tenantId).toBe(String(RHO.id));

    const list = await j(await api(adminCookie, "/api/v1/tenants"));
    expect(list.find((t: any) => t.slug === RHO.slug).hostCount).toBe(1);
    expect(list.find((t: any) => t.slug === "default").hostCount).toBeTypeOf("number");

    // Usage is an MSP-console surface: tenant.read (admin) — a customer-side
    // member cannot read per-tenant rollups for ANY tenant, own included.
    const asMember = await api(rhoMemberCookie, `/api/v1/tenants/${RHO.id}/usage`);
    expect(asMember.status).toBe(403);
    const foreign = await api(rhoMemberCookie, `/api/v1/tenants/${SIGMA.id}/usage`);
    expect(foreign.status).toBe(403);

    await prisma.server.deleteMany({ where: { hostname: "msp-rho-host" } });
  });
});
