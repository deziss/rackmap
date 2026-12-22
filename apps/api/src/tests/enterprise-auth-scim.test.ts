/**
 * T4-AUTH SCIM 2.0 server tests. Drives the real /scim/v2 routes over app
 * .request with a real bearer token minted through the admin API (reveal-once
 * included), so the bearer-hash lookup, policy/licence gating order, SCIM
 * error envelope, pagination, filters, derived-role groups and the soft
 * deprovision semantics are all exercised end to end. No outbound anything.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { loginAs, authHeader } from "./helpers.js";
import type { ScimToken } from "@inv/shared";

const app = await createApp();

let adminCookie = "";
let token = ""; // raw bearer
let tokenId = 0;

const EMAILS = ["scim-a@sync.test", "scim-b@sync.test", "scim-c@sync.test", "scim-ban@sync.test"];

async function setLicenseTier(tier: "free" | "pro" | "enterprise") {
  await prisma.systemLicense.upsert({
    where: { id: 1 },
    create: { id: 1, key: tier === "free" ? null : `test-${tier}`, tier, expiresAt: new Date(Date.now() + 86_400_000) },
    update: { tier, key: tier === "free" ? null : `test-${tier}`, expiresAt: new Date(Date.now() + 86_400_000) },
  });
}

async function resetPolicy() {
  await prisma.authPolicy.update({
    where: { id: 1 },
    data: { scimEnabled: true, ssoEnforced: false, ssoDomains: "", jitEnabled: false, mfaRequired: false },
  });
}

async function cleanup() {
  await prisma.user.deleteMany({ where: { email: { in: EMAILS } } });
  await prisma.scimToken.deleteMany({});
  await setLicenseTier("enterprise");
  await resetPolicy();
}

async function mintToken(): Promise<{ raw: string; id: number }> {
  const res = await app.request("/api/v1/auth-admin/scim/tokens", {
    method: "POST",
    headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
    body: JSON.stringify({ name: `okta-sync-${Math.random().toString(36).slice(2, 8)}` }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(201);
  const body = JSON.parse(text) as ScimToken & { token: string };
  return { raw: body.token, id: Number(body.id) };
}

function scim(path: string, init?: RequestInit) {
  return app.request(`/scim/v2${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
}

beforeAll(async () => {
  adminCookie = await loginAs(app, "admin");
  await prisma.authPolicy.upsert({ where: { id: 1 }, create: { id: 1, scimEnabled: true }, update: {} });
});

beforeEach(async () => {
  await cleanup();
  const minted = await mintToken();
  token = minted.raw;
  tokenId = minted.id;
});

afterAll(async () => {
  await cleanup();
});

// ── token lifecycle through the admin API ────────────────────────────────────

describe("SCIM token administration", () => {
  it("reveal-once: creation returns the raw token, listing never does", async () => {
    expect(token).toMatch(/^scim_[0-9a-f]{64}$/);
    const list = (await (await app.request("/api/v1/auth-admin/scim/tokens", { headers: authHeader(adminCookie) })).json()) as ScimToken[];
    const row = list.find((t) => Number(t.id) === tokenId)! as unknown as Record<string, unknown>;
    expect((row as Record<string, unknown>).token).toBeUndefined();
    expect(row["display"]).toBe(token.slice(0, 12));
    expect(JSON.stringify(list)).not.toContain(token);
    expect(await prisma.scimToken.findFirst({ where: { tokenHash: token } })).toBeNull(); // hash at rest, not raw
  });

  it("duplicate token names are refused with 409", async () => {
    const res = await app.request("/api/v1/auth-admin/scim/tokens", {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "dupe" }),
    });
    expect(res.status).toBe(201);
    const again = await app.request("/api/v1/auth-admin/scim/tokens", {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "dupe" }),
    });
    expect(again.status).toBe(409);
  });

  it("token names are validated (no control/quote characters)", async () => {
    const res = await app.request("/api/v1/auth-admin/scim/tokens", {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "bad \"name\"!" }),
    });
    expect(res.status).toBe(400);
  });

  it("revoking kills bearer access at once", async () => {
    expect((await scim("/Users")).status).toBe(200);
    const del = await app.request(`/api/v1/auth-admin/scim/tokens/${tokenId}`, { method: "DELETE", headers: authHeader(adminCookie) });
    expect(del.status).toBe(200);
    const after = await scim("/Users");
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("expired tokens are refused", async () => {
    await prisma.scimToken.update({ where: { id: tokenId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await scim("/Users")).status).toBe(401);
  });

  it("only admins manage tokens (editor 403, anonymous 401)", async () => {
    const editor = await loginAs(app, "editor");
    expect((await app.request("/api/v1/auth-admin/scim/tokens", { headers: authHeader(editor) })).status).toBe(403);
    expect((await app.request("/api/v1/auth-admin/scim/tokens")).status).toBe(401);
  });

  it("an unlicensed install cannot mint SCIM credentials (backdoor check)", async () => {
    await setLicenseTier("free");
    const res = await app.request("/api/v1/auth-admin/scim/tokens", {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "backdoor" }),
    });
    expect(res.status).toBe(403);
    await setLicenseTier("enterprise");
  });
});

// ── gate ordering ────────────────────────────────────────────────────────────

describe("SCIM gate ordering", () => {
  it("policy OFF refuses requests before credentials are consulted", async () => {
    await prisma.authPolicy.update({ where: { id: 1 }, data: { scimEnabled: false } });
    const good = await scim("/Users");
    expect(good.status).toBe(403); // policy refusal, not 401
    const bogus = await app.request("/scim/v2/Users", { headers: { Authorization: "Bearer garbage" } });
    expect(bogus.status).toBe(403); // no token oracle while disabled
    await prisma.authPolicy.update({ where: { id: 1 }, data: { scimEnabled: true } });
  });

  it("unlicensed (policy on) is a 403 upgrade refusal", async () => {
    await setLicenseTier("pro"); // scim is enterprise-only
    const res = await scim("/Users");
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    expect(String(body.detail)).toMatch(/Enterprise/i);
    await setLicenseTier("enterprise");
  });

  it("bad / missing bearer is SCIM-shaped 401 with WWW-Authenticate", async () => {
    for (const headers of [{ Authorization: "Bearer nope" }, {}, { Authorization: "Basic dXNlcjpwYXNz" }]) {
      const res = await app.request("/scim/v2/Users", { headers });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      expect(((await res.json()) as Record<string, unknown>).schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    }
  });
});

// ── discovery documents ──────────────────────────────────────────────────────

describe("SCIM discovery", () => {
  it("advertises patch + filter and no bulk", async () => {
    const cfg = (await (await scim("/ServiceProviderConfig")).json()) as Record<string, any>;
    expect(cfg.patch.supported).toBe(true);
    expect(cfg.bulk.supported).toBe(false);
    expect(cfg.authenticationSchemes[0].type).toBe("oauthbearertoken");
    const rt = (await (await scim("/ResourceTypes")).json()) as { Resources: Array<{ id: string }> };
    expect(rt.Resources.map((r) => r.id)).toEqual(["User", "Group"]);
  });
});

// ── users ────────────────────────────────────────────────────────────────────

async function createUser(userName: string, extra: Record<string, unknown> = {}) {
  return scim("/Users", { method: "POST", body: JSON.stringify({ userName, ...extra }) });
}

describe("SCIM Users", () => {
  it("create provisions a viewer with verified email and audited write", async () => {
    const res = await createUser(EMAILS[0]!, { displayName: "Sync Alpha", name: { formatted: "Alpha Beta" } });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Record<string, any>;
    expect(created.userName).toBe(EMAILS[0]);
    expect(created.active).toBe(true);
    const row = await prisma.user.findUnique({ where: { email: EMAILS[0]! } });
    expect(row!.role).toBe("viewer"); // SCIM never mints privileged accounts
    expect(row!.emailVerified).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.scim_write", entityId: row!.id } });
    expect(JSON.parse(audit!.afterJson as string)).toMatchObject({ via: "scim", verb: "create" });
  });

  it("create with active:false lands disabled (banned), never deleted", async () => {
    const res = await createUser(EMAILS[1]!, { active: false });
    expect(res.status).toBe(201);
    const row = await prisma.user.findUnique({ where: { email: EMAILS[1]! } });
    expect(row!.banned).toBe(true);
    expect(((await res.json()) as Record<string, any>).active).toBe(false);
  });

  it("duplicate userName is 409 uniqueness; malformed body is 400 invalidSyntax", async () => {
    expect((await createUser(EMAILS[2]!)).status).toBe(201);
    const dup = await createUser(EMAILS[2]!);
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as Record<string, any>).detail).toMatch(/exists/);
    const bad = await scim("/Users", { method: "POST", body: JSON.stringify({ userName: "not-an-email" }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as Record<string, any>).detail).toMatch(/userName/);
  });

  it("list paginates with SCIM envelopes and caps count", async () => {
    for (const e of EMAILS) await createUser(e);
    const page = (await (await scim("/Users?count=2")).json()) as Record<string, any>;
    expect(page.schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:ListResponse"]);
    expect(page.totalResults).toBeGreaterThanOrEqual(EMAILS.length);
    expect(page.Resources).toHaveLength(2);
    const second = (await (await scim("/Users?count=2&startIndex=3")).json()) as Record<string, any>;
    expect(second.startIndex).toBe(3);
    const overlap = page.Resources.map((r: { id: string }) => r.id);
    expect(second.Resources.map((r: { id: string }) => r.id).some((id: string) => overlap.includes(id))).toBe(false);
    const capped = (await (await scim("/Users?count=100000")).json()) as Record<string, any>;
    expect(capped.itemsPerPage).toBeLessThanOrEqual(200);
  });

  it("userName eq filter works (single and double quotes); unsupported filter is 400", async () => {
    await createUser(EMAILS[0]!);
    await createUser(EMAILS[1]!);
    const dq = (await (await scim(`/Users?filter=${encodeURIComponent(`userName eq "${EMAILS[0]}"`)}`)).json()) as Record<string, any>;
    expect(dq.totalResults).toBe(1);
    expect(dq.Resources[0].userName).toBe(EMAILS[0]);
    const sq = (await (await scim(`/Users?filter=${encodeURIComponent(`userName eq '${EMAILS[1]}'`)}`)).json()) as Record<string, any>;
    expect(sq.Resources).toHaveLength(1);
    const bogus = await scim(`/Users?filter=${encodeURIComponent('email co "x"')}`);
    expect(bogus.status).toBe(400);
    expect(((await bogus.json()) as Record<string, any>).detail).toMatch(/invalidFilter|filter/);
  });

  it("GET /Users/:id returns the resource; unknown id is SCIM 404", async () => {
    const created = (await (await createUser(EMAILS[3]!)).json()) as Record<string, any>;
    const got = (await (await scim(`/Users/${created.id}`)).json()) as Record<string, any>;
    expect(got.userName).toBe(EMAILS[3]);
    const missing = await scim(`/Users/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as Record<string, any>).status).toBe("404");
  });

  it("PUT replaces profile; Okta-style PUT without active preserves a SCIM ban; explicit active:true restores", async () => {
    const created = (await (await createUser(EMAILS[0]!, { displayName: "Old" })).json()) as Record<string, any>;
    // Deactivate via SCIM, then Okta-style PUT (no active field) must NOT resurrect.
    await scim(`/Users/${created.id}`, { method: "PATCH", body: JSON.stringify({ Operations: [{ op: "replace", path: "active", value: false }] }) });
    const putNoActive = await scim(`/Users/${created.id}`, { method: "PUT", body: JSON.stringify({ userName: EMAILS[0], displayName: "Renamed" }) });
    expect(putNoActive.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: created.id } }))!.banned).toBe(true);
    expect((await prisma.user.findUnique({ where: { id: created.id } }))!.name).toBe("Renamed");
    const putActive = await scim(`/Users/${created.id}`, { method: "PUT", body: JSON.stringify({ userName: EMAILS[0], displayName: "Renamed", active: true }) });
    expect(((await putActive.json()) as Record<string, any>).active).toBe(true);
    expect((await prisma.user.findUnique({ where: { id: created.id } }))!.banned).toBe(false);
  });

  it("PATCH userName rejects collisions but renames otherwise", async () => {
    const a = (await (await createUser(EMAILS[0]!)).json()) as Record<string, any>;
    await createUser(EMAILS[1]!);
    const clash = await scim(`/Users/${a.id}`, { method: "PATCH", body: JSON.stringify({ Operations: [{ op: "replace", path: "userName", value: EMAILS[1] }] }) });
    expect(clash.status).toBe(409);
    const ok = await scim(`/Users/${a.id}`, { method: "PATCH", body: JSON.stringify({ Operations: [{ op: "replace", path: "userName", value: "renamed@sync.test" }] }) });
    expect(ok.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: a.id } }))!.email).toBe("renamed@sync.test");
    await prisma.user.delete({ where: { id: a.id } });
  });

  it("PATCH unknown paths are ignored per RFC, not 400 (and noted in audit)", async () => {
    const created = (await (await createUser(EMAILS[2]!)).json()) as Record<string, any>;
    const res = await scim(`/Users/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ Operations: [{ op: "replace", path: "userType", value: "member" }] }),
    });
    expect(res.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.scim_write", entityId: created.id }, orderBy: { id: "desc" } });
    expect(JSON.parse(audit!.afterJson as string).ignored).toContain("userType");
  });

  it("PATCH members path on a User is rejected (members belong to Groups)", async () => {
    const created = (await (await createUser(EMAILS[3]!)).json()) as Record<string, any>;
    const res = await scim(`/Users/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ Operations: [{ op: "add", path: "members", value: [{ value: "x" }] }] }),
    });
    expect(res.status).toBe(400);
  });

  it("DELETE soft-deprovisions (banned) and is idempotent; audit records the mode", async () => {
    const created = (await (await createUser(EMAILS[0]!)).json()) as Record<string, any>;
    expect((await scim(`/Users/${created.id}`, { method: "DELETE" })).status).toBe(204);
    const row = await prisma.user.findUnique({ where: { id: created.id } });
    expect(row).not.toBeNull();
    expect(row!.banned).toBe(true);
    expect(row!.banReason).toBeTruthy();
    expect((await scim(`/Users/${created.id}`, { method: "DELETE" })).status).toBe(204); // retry-safe
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.scim_write", entityId: created.id }, orderBy: { id: "desc" } });
    expect(JSON.parse(audit!.afterJson as string)).toMatchObject({ verb: "delete", mode: "soft-deprovision" });
  });

  it("DELETE refuses the break-glass account and local admins", async () => {
    const admin = await prisma.user.findUnique({ where: { email: "admin@inventory.local" } });
    const adminDel = await scim(`/Users/${admin!.id}`, { method: "DELETE" });
    expect(adminDel.status).toBe(403);
    expect(((await adminDel.json()) as Record<string, any>).detail).toMatch(/admin/);

    const bg = "scim-ban@sync.test";
    const created = (await (await createUser(bg)).json()) as Record<string, any>;
    await prisma.authPolicy.update({ where: { id: 1 }, data: {} }); // policy row exists
    // break-glass email comes from env; simulate the guard by naming the user
    // in the same way the service reads process.env:
    process.env.AUTH_BREAK_GLASS_USER = bg;
    try {
      const res = await scim(`/Users/${created.id}`, { method: "DELETE" });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Record<string, any>).detail).toMatch(/break-glass/);
    } finally {
      delete process.env.AUTH_BREAK_GLASS_USER;
    }
  });
});

// ── groups ───────────────────────────────────────────────────────────────────

describe("SCIM Groups (derived from roles)", () => {
  it("lists exactly the three derived role groups", async () => {
    const list = (await (await scim("/Groups")).json()) as Record<string, any>;
    expect(list.totalResults).toBe(3);
    expect(list.Resources.map((g: { id: string }) => g.id).sort()).toEqual(["role:admin", "role:editor", "role:viewer"]);
  });

  it("unknown group is 404; groups cannot be created or deleted", async () => {
    expect((await scim("/Groups/role:auditors")).status).toBe(404);
    expect((await scim("/Groups", { method: "POST", body: JSON.stringify({ displayName: "x" }) })).status).toBe(400);
    expect((await scim("/Groups/role:editor", { method: "DELETE" })).status).toBe(400);
  });

  it("add members on role:editor promotes; members[value eq] remove demotes to viewer", async () => {
    const created = (await (await createUser(EMAILS[0]!)).json()) as Record<string, any>;
    const add = await scim("/Groups/role:editor", {
      method: "PATCH",
      body: JSON.stringify({ Operations: [{ op: "add", path: "members", value: [{ value: created.id }] }] }),
    });
    expect(add.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: created.id } }))!.role).toBe("editor");
    const remove = await scim("/Groups/role:editor", {
      method: "PATCH",
      body: JSON.stringify({ Operations: [{ op: "remove", path: `members[value eq "${created.id}"]` }] }),
    });
    expect(remove.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: created.id } }))!.role).toBe("viewer");
  });

  it("adding members to role:admin is refused 403 (auto channels never mint admins)", async () => {
    const created = (await (await createUser(EMAILS[1]!)).json()) as Record<string, any>;
    const res = await scim("/Groups/role:admin", {
      method: "PATCH",
      body: JSON.stringify({ Operations: [{ op: "add", path: "members", value: [{ value: created.id }] }] }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as Record<string, any>).detail).toMatch(/allowSuperAdmin|admin/);
    expect((await prisma.user.findUnique({ where: { id: created.id } }))!.role).toBe("viewer");
  });

  it("PATCH members with a nonexistent user id is 400 invalidValue", async () => {
    const res = await scim("/Groups/role:editor", {
      method: "PATCH",
      body: JSON.stringify({ Operations: [{ op: "add", path: "members", value: [{ value: randomUUID() }] }] }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT replaces whole membership (outsiders drop to viewer, list wins)", async () => {
    const a = (await (await createUser(EMAILS[0]!)).json()) as Record<string, any>;
    const b = (await (await createUser(EMAILS[1]!)).json()) as Record<string, any>;
    await scim("/Groups/role:editor", { method: "PATCH", body: JSON.stringify({ Operations: [{ op: "add", path: "members", value: [{ value: a.id }] }] }) });
    const put = await scim("/Groups/role:editor", { method: "PUT", body: JSON.stringify({ members: [{ value: b.id }] }) });
    expect(put.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: a.id } }))!.role).toBe("viewer");
    expect((await prisma.user.findUnique({ where: { id: b.id } }))!.role).toBe("editor");
  });
});

// ── audit identity ───────────────────────────────────────────────────────────

describe("SCIM audit identity", () => {
  it("writes are attributed to the token name, not a user id", async () => {
    const minted2 = await mintToken();
    const res = await app.request("/scim/v2/Users", {
      method: "POST",
      headers: { Authorization: `Bearer ${minted2.raw}`, "Content-Type": "application/json" },
      body: JSON.stringify({ userName: EMAILS[2] }),
    });
    expect(res.status).toBe(201);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.scim_write" }, orderBy: { id: "desc" } });
    expect(audit!.actorEmail).toBe(`scim:${(await prisma.scimToken.findUnique({ where: { id: minted2.id } }))!.name}`);
    expect(audit!.actorId).toBeNull();
  });
});
