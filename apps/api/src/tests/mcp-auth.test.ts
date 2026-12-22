import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * MCP token authentication (T4-MCP): what makes a bearer valid, what makes it
 * die, and — the part that matters to an attacker — the fact that every failure
 * is INDISTINGUISHABLE from outside.
 */

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");

const app = await createApp();
const P = "mcpauth";
const MCP = "/api/v1/mcp";
const PING = { jsonrpc: "2.0", id: 1, method: "ping" };

const { createHash, randomBytes } = await import("node:crypto");

let adminId = "";
let editorId = "";

async function mintFor(userId: string, name: string, extra: Record<string, unknown> = {}) {
  const raw = "mcp_" + randomBytes(32).toString("hex");
  const id = "mcpt_" + randomBytes(8).toString("hex");
  await prisma.mcpToken.create({
    data: {
      id,
      name,
      tokenHash: createHash("sha256").update(raw).digest("hex"),
      start: raw.slice(0, 9),
      userId,
      scopes: ["mcp:read"],
      ...extra,
    },
  });
  return { raw, id };
}

function post(token: string | null) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
  return app.request(MCP, { method: "POST", headers, body: JSON.stringify(PING) });
}

beforeAll(async () => {
  await loginAs(app, "admin"); // ensure fixtures exist
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@inventory.local" } });
  const editor = await prisma.user.findFirstOrThrow({ where: { email: "editor@inventory.local" } });
  adminId = admin.id;
  editorId = editor.id;
});

afterAll(async () => {
  await prisma.mcpToken.deleteMany({ where: { name: { startsWith: P } } });
  await prisma.user.update({ where: { id: editorId }, data: { banned: false, role: "editor" } });
});

beforeEach(() => resetRateLimits());

describe("the 401 wall", () => {
  it("refuses a request with no Authorization header", async () => {
    const res = await post(null);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("refuses a Bearer token that is not mcp_-prefixed — including an sk_ API key", async () => {
    // The sk_ cross-use check: MCP is mounted BEFORE apiKeyAuth precisely so an
    // API key can never satisfy an MCP request. This test is that decision.
    for (const header of ["Bearer sk_forgedkeythatlooksrealenough1234567890", "Basic dXNlcjpwYXNz", "Token abc", "mcp_nope"]) {
      const res = await app.request(MCP, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: header },
        body: JSON.stringify(PING),
      });
      expect(res.status).toBe(401);
    }
  });

  it("refuses a well-formed but unknown token", async () => {
    const res = await post("mcp_" + "ab".repeat(32));
    expect(res.status).toBe(401);
  });

  it("refuses a truncated / padded token (length gate)", async () => {
    const short = await post("mcp_abc");
    expect(short.status).toBe(401);
    const long = await post("mcp_" + "cd".repeat(80));
    expect(long.status).toBe(401);
  });

  it("every failure mode returns the SAME body, so guessing gains nothing", async () => {
    const gone = await mintFor(adminId, `${P}-gone`);
    await prisma.mcpToken.update({ where: { id: gone.id }, data: { revokedAt: new Date(), enabled: false } });
    const expired = await mintFor(adminId, `${P}-exp`, { expiresAt: new Date(Date.now() - 1000) });
    const disabled = await mintFor(adminId, `${P}-off`, { enabled: false });

    const bodies: string[] = [];
    for (const token of ["mcp_" + "ef".repeat(32), gone.raw, expired.raw, disabled.raw]) {
      const res = await post(token);
      expect(res.status).toBe(401);
      bodies.push(await res.text());
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it("a token whose owner got banned stops working immediately", async () => {
    const t = await mintFor(editorId, `${P}-banned`);
    expect((await post(t.raw)).status).toBe(200);
    await prisma.user.update({ where: { id: editorId }, data: { banned: true } });
    try {
      expect((await post(t.raw)).status).toBe(401);
    } finally {
      await prisma.user.update({ where: { id: editorId }, data: { banned: false } });
    }
  });

  it("revocation stops a previously-good token", async () => {
    const t = await mintFor(adminId, `${P}-revoke`);
    expect((await post(t.raw)).status).toBe(200);
    await prisma.mcpToken.update({ where: { id: t.id }, data: { revokedAt: new Date(), enabled: false } });
    expect((await post(t.raw)).status).toBe(401);
  });

  it("an expiry in the future still works; in the past it does not", async () => {
    const future = await mintFor(adminId, `${P}-fut`, { expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await post(future.raw)).status).toBe(200);
  });
});

describe("identity resolution", () => {
  it("a successful call bumps callCount and lastUsedAt", async () => {
    const t = await mintFor(adminId, `${P}-count`);
    await post(t.raw);
    // resolveIdentity bumps the counters with `void` — deliberately off the
    // response path, so the write lands some time after the 200. A single
    // read back was green or red on scheduler luck depending on what other
    // suites kept the event loop busy with. Poll instead.
    for (let i = 0; i < 50; i++) {
      const row = await prisma.mcpToken.findUniqueOrThrow({ where: { id: t.id } });
      if (row.callCount >= 1 && row.lastUsedAt) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    const row = await prisma.mcpToken.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.callCount).toBeGreaterThanOrEqual(1);
    expect(row.lastUsedAt).not.toBeNull();
  });

  it("the raw token never appears in any response body", async () => {
    const t = await mintFor(adminId, `${P}-leak`);
    const auth = await post(t.raw);
    expect(await auth.text()).not.toContain(t.raw);
    const list = await app.request(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.raw}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(await list.text()).not.toContain(t.raw);
  });

  it("a scopeRole above the owner's role can never elevate (ceiling = min)", async () => {
    // Minted via DB on purpose: the ADMIN API rejects scopeRole > owner, but the
    // auth layer must enforce the ceiling independently of how the row appeared.
    const t = await mintFor(editorId, `${P}-ceil`, { scopeRole: "admin" });
    const res = await app.request(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.raw}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = body.result.tools.map((x) => x.name);
    // Editor cannot manage alert channels, so an effective role of "admin"
    // would have surfaced list_alerts. If the ceiling held, it must not appear.
    expect(names).not.toContain("list_alerts");
  });

  it("demoting the owner demotes the token on the NEXT request, without rotation", async () => {
    const t = await mintFor(adminId, `${P}-demote`, { scopes: ["mcp:read", "mcp:operate", "mcp:runbook"] });
    const listTools = async () => {
      const res = await app.request(MCP, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.raw}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
      return body.result.tools.map((x) => x.name);
    };
    expect(await listTools()).toContain("add_server"); // admin owner: operate tools the role permits
    await prisma.user.update({ where: { id: adminId }, data: { role: "viewer" } });
    try {
      const after = await listTools();
      expect(after).not.toContain("add_server"); // viewer cannot create servers
      expect(after).toContain("list_servers"); // viewer can still read
    } finally {
      await prisma.user.update({ where: { id: adminId }, data: { role: "admin" } });
    }
  });
});
