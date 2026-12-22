import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";
import { useOutboundPolicy } from "./alert-test-utils.js";
import { startFakeNetBox, type FakeNetBox } from "./netbox-fake-netbox.js";
import { decryptPasswordWithVault } from "../services/vault.service.js";

/**
 * Authorization guards, sealed-token secrecy and audit hygiene for
 * /api/v1/netbox (T3-A).
 *
 * Guards are per route, so every route is listed explicitly — a handler added
 * later without requirePermission fails here. Bodies are deliberately bogus for
 * the refused cases: the guard runs before validation, so a 403 proves the
 * guard fired and a 400 would prove nothing.
 *
 * The permission split being pinned (packages/shared/src/permissions.ts):
 *  - viewer:  nothing. A target list names internal CMDB hosts.
 *  - editor:  read only (which includes preview/test — both audited and
 *             rate-limited — but never a token in any response).
 *  - admin:   read + manage + sync.
 */

const app = await createApp();
let viewer = "";
let editor = "";
let admin = "";
let targetId = 0;
let fb: FakeNetBox;

const TOKEN = "aabbccddeeff00112233445566778899:0123456789abcdef0123456789abcdef01234567";

const routes: { name: string; method: string; path: string; body?: unknown }[] = [
  { name: "list targets", method: "GET", path: "/api/v1/netbox" },
  { name: "get target", method: "GET", path: "/api/v1/netbox/1" },
  { name: "create target", method: "POST", path: "/api/v1/netbox", body: { name: "x", baseUrl: "https://netbox.invalid.example" } },
  { name: "update target", method: "PATCH", path: "/api/v1/netbox/1", body: { enabled: false } },
  { name: "delete target", method: "DELETE", path: "/api/v1/netbox/1" },
  { name: "test target", method: "POST", path: "/api/v1/netbox/1/test" },
  { name: "preview target", method: "POST", path: "/api/v1/netbox/1/preview" },
  { name: "start sync", method: "POST", path: "/api/v1/netbox/1/sync" },
  { name: "list syncs", method: "GET", path: "/api/v1/netbox/1/syncs" },
  { name: "get run", method: "GET", path: "/api/v1/netbox/syncs/1" },
  { name: "list items", method: "GET", path: "/api/v1/netbox/syncs/1/items" },
  { name: "cancel run", method: "POST", path: "/api/v1/netbox/syncs/1/cancel" },
];

beforeAll(async () => {
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
  admin = await loginAs(app, "admin");
  fb = await startFakeNetBox();
});

afterAll(async () => {
  useOutboundPolicy(null);
  await fb?.close();
  await prisma.netBoxSyncItem.deleteMany({});
  await prisma.netBoxSyncRun.deleteMany({});
  await prisma.netBoxObjectMap.deleteMany({});
  await prisma.netBoxTarget.deleteMany({});
});

async function seedTarget() {
  const t = await prisma.netBoxTarget.create({
    data: { name: "guarded", baseUrl: fb.origin, tokenEnc: await encToken() },
  });
  targetId = t.id;
  // Route table references /1 placeholders; repoint them at the real target id.
  // Run-scoped paths use a non-existent run id on purpose: the guard fires
  // before the 404, which is all the guard tests assert.
  for (const r of routes) {
    r.path = r.path
      .replace(new RegExp("^(/api/v1/netbox/syncs)/1"), "$1/999")
      .replace(new RegExp("^(/api/v1/netbox)/1"), `$1/${t.id}`);
  }
}

async function encToken() {
  const { encryptPasswordWithVault } = await import("../services/vault.service.js");
  return encryptPasswordWithVault(TOKEN);
}

function call(path: string, method: string, cookie: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("route guards", () => {
  beforeEach(async () => {
    resetRateLimits();
    await prisma.netBoxSyncItem.deleteMany({});
    await prisma.netBoxSyncRun.deleteMany({});
    await prisma.netBoxObjectMap.deleteMany({});
    await prisma.netBoxTarget.deleteMany({ where: { name: "guarded" } });
    await seedTarget();
  });

  it("viewer is refused on every route (403 before validation)", async () => {
    for (const r of routes) {
      const res = await call(r.path, r.method, viewer, r.body);
      expect(res.status, `${r.method} ${r.name}`).toBe(403);
    }
  });

  it("editor holds read+preview+test but never manage or sync", async () => {
    for (const r of routes) {
      const write = ["create target", "update target", "delete target", "start sync", "cancel run"].includes(r.name);
      const res = await call(r.path, r.method, editor, r.body);
      if (write) expect(res.status, r.name).toBe(403);
      else expect([200, 202, 400, 404, 409], r.name).toContain(res.status);
    }
  });

  it("admin passes every guard (bogus bodies may still fail validation)", async () => {
    for (const r of routes) {
      const res = await call(r.path, r.method, admin, r.body);
      expect(res.status, `${r.method} ${r.name}`).not.toBe(403);
      expect(res.status, r.name).not.toBe(401);
    }
  });

  it("anonymous callers get 401, not a guarded handler", async () => {
    for (const r of routes) {
      const res = await call(r.path, r.method, "", r.body);
      expect(res.status, r.name).toBe(401);
    }
  });
});

describe("sealed token secrecy", () => {
  beforeEach(async () => {
    resetRateLimits();
    // Allow loopback + http for the fake, exactly like NETBOX_ALLOWED_CIDRS with
    // NETBOX_ALLOW_HTTP for a lab box. Overridden per-test where needed.
    useOutboundPolicy({ allowPrivate: true, allowHttp: true, allowlist: ["127.0.0.1"], lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
    await prisma.netBoxTarget.deleteMany({ where: { name: { in: ["secret-probe", "guarded"] } } });
    await prisma.auditLog.deleteMany({ where: { action: { startsWith: "netbox." } } });
  });

  it("create stores the token sealed; no response or audit row ever carries it", async () => {
    const res = await call("/api/v1/netbox", "POST", admin, {
      name: "secret-probe",
      baseUrl: fb.origin,
      token: TOKEN,
      deviceRoleName: "Server",
    });
    expect(res.status).toBe(201);
    const dto = (await res.json()) as Record<string, unknown>;
    expect(dto.hasToken).toBe(true);
    expect(JSON.stringify(dto)).not.toContain(TOKEN);
    expect(dto).not.toHaveProperty("tokenEnc");
    expect(dto).not.toHaveProperty("token");

    const list = await (await call("/api/v1/netbox", "GET", admin)).json();
    expect(JSON.stringify(list)).not.toContain(TOKEN);

    const row = await prisma.netBoxTarget.findFirstOrThrow({ where: { name: "secret-probe" } });
    expect(row.tokenEnc).not.toContain(TOKEN);
    expect(row.tokenEnc).toMatch(/^v/); // a sealed envelope, not the plaintext
    expect(await decryptPasswordWithVault(row.tokenEnc!)).toBe(TOKEN);

    const audits = await prisma.auditLog.findMany({ where: { action: { startsWith: "netbox." } } });
    for (const a of audits) {
      for (const blob of [a.beforeJson, a.afterJson, a.diffJson]) {
        if (blob) expect(blob).not.toContain(TOKEN);
      }
    }
    const createAudit = audits.find((a) => a.action === "netbox.target_create");
    expect(createAudit).toBeTruthy();
    expect(createAudit!.afterJson).toContain("hasToken");
  });

  it("PATCH replaces or clears the token; the DTO never shows either", async () => {
    const created = await call("/api/v1/netbox", "POST", admin, { name: "secret-probe", baseUrl: fb.origin, token: TOKEN });
    const id = ((await created.json()) as { id: number }).id;
    const replaced = await call(`/api/v1/netbox/${id}`, "PATCH", admin, { token: "zzzz0123456789abcdef:0123456789abcdef0123456789abcdef0123456" });
    expect(replaced.status).toBe(200);
    const body = JSON.stringify(await replaced.json());
    expect(body).not.toContain("zzzz0123456789abcdef");
    expect(body).not.toContain(TOKEN);
    const cleared = await call(`/api/v1/netbox/${id}`, "PATCH", admin, { token: null });
    const dto = (await cleared.json()) as { hasToken: boolean };
    expect(dto.hasToken).toBe(false);
  });

  it("the URL is guard-checked on save: an unallowed host is 400 and never stored", async () => {
    useOutboundPolicy({ allowPrivate: false, allowHttp: false, allowlist: [], lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
    const res = await call("/api/v1/netbox", "POST", admin, { name: "sneaky", baseUrl: "http://127.0.0.1:9/api", token: TOKEN });
    expect(res.status).toBe(400);
    const msg = JSON.stringify(await res.json());
    expect(msg).toMatch(/NETBOX_ALLOWED_CIDRS|https/);
    expect(await prisma.netBoxTarget.count({ where: { name: "sneaky" } })).toBe(0);
    useOutboundPolicy(null);
  });

  it("test connection is audited (netbox.target_test) and lands on the target row", async () => {
    const created = await call("/api/v1/netbox", "POST", admin, { name: "secret-probe", baseUrl: fb.origin, token: TOKEN });
    const id = ((await created.json()) as { id: number }).id;
    useOutboundPolicy({ allowPrivate: true, allowHttp: true, allowlist: ["127.0.0.1"], lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
    const res = await call(`/api/v1/netbox/${id}/test`, "POST", admin);
    expect(res.status).toBe(200);
    const result = (await res.json()) as { ok: boolean; version: string | null };
    expect(result.ok).toBe(true);
    expect(result.version).toBe("4.0.6");
    const audit = await prisma.auditLog.findFirst({ where: { action: "netbox.target_test" } });
    expect(audit).toBeTruthy();
    const row = await prisma.netBoxTarget.findUniqueOrThrow({ where: { id } });
    expect(row.lastCheckOk).toBe(true);
    expect(row.netboxVersion).toBe("4.0.6");
    useOutboundPolicy(null);
  });
});
