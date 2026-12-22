import { describe, it, expect, beforeAll, afterAll } from "vitest";

/**
 * Admin REST surface /api/v1/mcp-admin (T4-MCP): session + `mcp` permission
 * guards, the reveal-once contract, the ceiling rule, and audit rows.
 */

const { createApp } = await import("../app.js");
const { loginAs, authHeader } = await import("./helpers.js");
const { prisma } = await import("../db.js");

const app = await createApp();
const P = "mcpadm";

let admin = "";
let editor = "";
let viewer = "";

const get = (path: string, cookie: string) => app.request(path, { headers: authHeader(cookie) });
const del = (path: string, cookie: string) => app.request(path, { method: "DELETE", headers: authHeader(cookie) });
const postJson = (path: string, cookie: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader(cookie) },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  admin = await loginAs(app, "admin");
  editor = await loginAs(app, "editor");
  viewer = await loginAs(app, "viewer");
});

afterAll(async () => {
  await prisma.mcpToken.deleteMany({ where: { name: { startsWith: P } } });
});

describe("route guards", () => {
  it("unauthenticated requests are rejected on all four routes", async () => {
    expect((await get("/api/v1/mcp-admin", "")).status).toBeGreaterThanOrEqual(401);
    expect((await get("/api/v1/mcp-admin/tokens", "")).status).toBeGreaterThanOrEqual(401);
    expect((await postJson("/api/v1/mcp-admin/tokens", "", { name: "x", scopes: ["mcp:read"] })).status).toBeGreaterThanOrEqual(401);
    expect((await del("/api/v1/mcp-admin/tokens/whatever", "")).status).toBeGreaterThanOrEqual(401);
  });

  it("viewer and editor lack the mcp permission (admin-only family)", async () => {
    for (const cookie of [viewer, editor]) {
      expect((await get("/api/v1/mcp-admin", cookie)).status).toBe(403);
      expect((await get("/api/v1/mcp-admin/tokens", cookie)).status).toBe(403);
      expect((await postJson("/api/v1/mcp-admin/tokens", cookie, { name: `${P}-x`, scopes: ["mcp:read"] })).status).toBe(403);
      expect((await del("/api/v1/mcp-admin/tokens/x", cookie)).status).toBe(403);
    }
  });

  it("admin reads the settings DTO straight from env", async () => {
    const res = await get("/api/v1/mcp-admin", admin);
    expect(res.status).toBe(200);
    const dto = (await res.json()) as Record<string, unknown>;
    const { env } = await import("../env.js");
    expect(dto.enabled).toBe(env.MCP_ENABLED);
    expect(dto.runbookDispatchEnabled).toBe(env.MCP_RUNBOOK_DISPATCH_ENABLED);
    expect(dto.maxCallsPerMinute).toBe(env.MCP_MAX_CALLS_PER_MINUTE);
    expect(dto.endpoint).toBe("/api/v1/mcp");
    expect(typeof dto.tokenCount).toBe("number");
  });
});

describe("token lifecycle", () => {
  it("create requires scopes (no silent default)", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-noscope` });
    expect(res.status).toBe(400);
    const emptyScopes = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-e`, scopes: [] });
    expect(emptyScopes.status).toBe(400);
  });

  it("create 400s an unknown scope string", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-u`, scopes: ["mcp:god"] });
    expect(res.status).toBe(400);
  });

  it("admin may cap a token at any rank at or below their own", async () => {
    for (const role of ["viewer", "editor", "admin"] as const) {
      const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-r-${role}`, scopes: ["mcp:read"], scopeRole: role });
      expect(res.status).toBe(201);
    }
  });

  it("reveal-once: plaintext appears on create only, mcp_-prefixed, 68 chars", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-once`, scopes: ["mcp:read"], expiresInDays: 7 });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { token: { id: string; start: string }; plaintext: string };
    expect(created.plaintext.startsWith("mcp_")).toBe(true);
    expect(created.plaintext).toHaveLength(68); // "mcp_" + 64 hex

    // The list must never contain the plaintext, and carries display metadata.
    const list = (await (await get("/api/v1/mcp-admin/tokens", admin)).json()) as Array<Record<string, unknown>>;
    const row = list.find((t) => t.id === created.token.id)!;
    expect(JSON.stringify(row)).not.toContain(created.plaintext);
    expect(row.start).toBe(created.plaintext.slice(0, 9));
    expect(row.scopes).toEqual(["mcp:read"]);
    expect((row.createdBy as { email: string }).email).toBe("admin@inventory.local");
    expect(row.expiresAt).not.toBeNull();
  });

  it("the DB stores only a sha256 hash — never the token", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-hash`, scopes: ["mcp:read"] });
    const { plaintext, token } = (await res.json()) as { plaintext: string; token: { id: string } };
    const { createHash } = await import("node:crypto");
    const db = await prisma.mcpToken.findUniqueOrThrow({ where: { id: token.id } });
    expect(db.tokenHash).toBe(createHash("sha256").update(plaintext).digest("hex"));
    expect(JSON.stringify(db)).not.toContain(plaintext.slice(0, 12) + plaintext.slice(12, 24));
  });

  it("revoke is a soft delete; a second revoke is 404; the audit book names it", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-rev`, scopes: ["mcp:read", "mcp:operate"] });
    const { token } = (await res.json()) as { token: { id: string } };

    expect((await del(`/api/v1/mcp-admin/tokens/${token.id}`, admin)).status).toBe(200);
    expect((await del(`/api/v1/mcp-admin/tokens/${token.id}`, admin)).status).toBe(404);

    const db = await prisma.mcpToken.findUniqueOrThrow({ where: { id: token.id } });
    expect(db.revokedAt).not.toBeNull();
    expect(db.enabled).toBe(false); // defense in depth: two independent death switches

    const createAudit = await prisma.auditLog.findFirst({ where: { action: "mcp.token_create", entityId: token.id } });
    const revokeAudit = await prisma.auditLog.findFirst({ where: { action: "mcp.token_revoke", entityId: token.id } });
    expect(createAudit).not.toBeNull();
    expect(revokeAudit).not.toBeNull();
    // The API dedupes + sorts scopes on store; compare order-insensitively.
    expect((JSON.parse(createAudit!.afterJson!) as { scopes: string[] }).scopes.sort()).toEqual(["mcp:operate", "mcp:read"]);
  });

  it("revoking a token needs mcp:manage (editor gets 403)", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-other`, scopes: ["mcp:read"] });
    const { token } = (await res.json()) as { token: { id: string } };
    expect((await del(`/api/v1/mcp-admin/tokens/${token.id}`, editor)).status).toBe(403);
    expect((await del(`/api/v1/mcp-admin/tokens/${token.id}`, admin)).status).toBe(200);
  });

  it("token material never leaks through the token list route", async () => {
    const res = await postJson("/api/v1/mcp-admin/tokens", admin, { name: `${P}-nosecret`, scopes: ["mcp:read"] });
    const { plaintext } = (await res.json()) as { plaintext: string };
    const listRes = await get("/api/v1/mcp-admin/tokens", admin);
    expect(await listRes.text()).not.toContain(plaintext);
  });
});
