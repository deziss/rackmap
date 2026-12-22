import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * The per-token tool-call budget (T4-MCP). The budget exists so one runaway
 * agent cannot spend the whole deployment's SSH/approval capacity; it must
 * therefore fire ONLY on tools/call, answer 429 + -32003 + Retry-After, and
 * audit exactly once per window (a hammering token must not flood the log).
 */

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { env } = await import("../env.js");

const app = await createApp();
const P = "mcplimit";
const MCP = "/api/v1/mcp";

const { createHash, randomBytes } = await import("node:crypto");

let adminId = "";

async function mint() {
  const raw = "mcp_" + randomBytes(32).toString("hex");
  const id = "mcpt_" + randomBytes(8).toString("hex");
  await prisma.mcpToken.create({
    data: {
      id,
      name: `${P}-tok`,
      tokenHash: createHash("sha256").update(raw).digest("hex"),
      start: raw.slice(0, 9),
      userId: adminId,
      scopes: ["mcp:read"],
    },
  });
  return { raw, id };
}

function rpc(raw: string, message: unknown) {
  return app.request(MCP, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${raw}` },
    body: JSON.stringify(message),
  });
}

const call = (raw: string, id: number) =>
  rpc(raw, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_servers", arguments: { limit: 1 } } });

let savedLimit: number;

beforeAll(async () => {
  await loginAs(app, "admin");
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@inventory.local" } });
  adminId = admin.id;
  savedLimit = env.MCP_MAX_CALLS_PER_MINUTE;
  env.MCP_MAX_CALLS_PER_MINUTE = 3;
});

afterAll(async () => {
  env.MCP_MAX_CALLS_PER_MINUTE = savedLimit;
  await prisma.mcpToken.deleteMany({ where: { name: { startsWith: P } } });
});

beforeEach(() => resetRateLimits());

it("initialize, ping and tools/list do NOT spend the budget", async () => {
  const t = await mint();
  for (let i = 0; i < 5; i++) {
    expect((await rpc(t.raw, { jsonrpc: "2.0", id: 100 + i, method: "ping" })).status).toBe(200);
  }
  expect((await rpc(t.raw, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).status).toBe(200);
  const list = await rpc(t.raw, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  expect(list.status).toBe(200);
  // Budget untouched: 3 tool calls still fit.
  for (let i = 0; i < 3; i++) expect((await call(t.raw, i)).status).toBe(200);
});

it("the 4th tools/call in the window is 429 with JSON-RPC -32003 and Retry-After", async () => {
  const t = await mint();
  for (let i = 0; i < 3; i++) {
    const ok = await call(t.raw, i);
    expect(ok.status).toBe(200);
    expect(Number(ok.headers.get("X-RateLimit-Remaining"))).toBe(2 - i);
  }
  const limited = await call(t.raw, 9);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
  const body = (await limited.json()) as { id: number; error: { code: number; message: string } };
  expect(body.id).toBe(9);
  expect(body.error.code).toBe(-32003);
  expect(body.error.message).toMatch(/3\/minute/);
});

it("one rate-limit audit row per window, not per rejection", async () => {
  const t = await mint();
  for (let i = 0; i < 3; i++) await call(t.raw, i);
  await call(t.raw, 10);
  await call(t.raw, 11);
  await call(t.raw, 12);
  const rows = await prisma.auditLog.findMany({ where: { action: "mcp.rate_limited", entityId: t.id } });
  expect(rows).toHaveLength(1);
  const after = JSON.parse(rows[0]!.afterJson!) as { tokenName: string; limit: number };
  expect(after.tokenName).toBe(`${P}-tok`);
  expect(after.limit).toBe(3);
});

it("the budget is PER TOKEN: token A burning out leaves token B alone", async () => {
  const a = await mint();
  const b = await mint();
  for (let i = 0; i < 4; i++) await call(a.raw, i);
  expect((await call(a.raw, 5)).status).toBe(429);
  expect((await call(b.raw, 6)).status).toBe(200);
});

it("a refused (429) call still counts against nothing further and a reset window lets calls through", async () => {
  const t = await mint();
  for (let i = 0; i < 4; i++) await call(t.raw, i);
  resetRateLimits(); // stands in for the 60s window rolling over
  expect((await call(t.raw, 99)).status).toBe(200);
});

it("a 401 request spends nothing (auth happens before the limiter)", async () => {
  for (let i = 0; i < 5; i++) {
    const res = await app.request(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_servers" } }),
    });
    expect(res.status).toBe(401);
  }
  // A real token still owns its full budget.
  const t = await mint();
  expect((await call(t.raw, 1)).status).toBe(200);
});
