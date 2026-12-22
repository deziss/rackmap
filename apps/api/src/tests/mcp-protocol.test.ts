import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * Protocol conformance of the hand-rolled MCP server (T4-MCP).
 *
 * These tests pin the JSON-RPC 2.0 / Streamable-HTTP contract itself, not the
 * tools: framing, status codes, initialize negotiation, notifications, batch,
 * the error-code family, the kill switch and the byte cap. They are the reason
 * a future "just swap in the SDK" refactor has something to break against.
 */

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { env } = await import("../env.js");
const { __mcpIntrospection } = await import("../modules/mcp/mcp.routes.js");

const app = await createApp();
const P = "mcpprot";
const MCP = "/api/v1/mcp";

let adminCookie = "";
/** Raw token for a full-scope admin-owned token, minted straight into the DB. */
let raw = "";

async function mintToken(name = `${P}-tok`): Promise<{ raw: string; id: string }> {
  const { createHash, randomBytes } = await import("node:crypto");
  const value = "mcp_" + randomBytes(32).toString("hex");
  const id = "mcpt_" + randomBytes(8).toString("hex");
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@inventory.local" } });
  await prisma.mcpToken.create({
    data: {
      id,
      name,
      tokenHash: createHash("sha256").update(value).digest("hex"),
      start: value.slice(0, 9),
      userId: admin.id,
      scopes: ["mcp:read", "mcp:operate", "mcp:runbook"],
    },
  });
  return { raw: value, id };
}

/** POST one JSON-RPC message with the good token. */
async function rpc(message: unknown, token: string | null = raw) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(MCP, { method: "POST", headers, body: JSON.stringify(message) });
}

async function rpcResult(message: unknown) {
  const res = await rpc(message);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

beforeAll(async () => {
  adminCookie = await loginAs(app, "admin");
  raw = (await mintToken()).raw;
});

afterAll(async () => {
  await prisma.mcpToken.deleteMany({ where: { name: { startsWith: P } } });
});

beforeEach(() => resetRateLimits());

describe("HTTP surface", () => {
  it("answers GET with 405 + Allow: POST (no SSE stream offered)", async () => {
    const res = await app.request(MCP, { headers: { Authorization: `Bearer ${raw}` } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("answers DELETE with 405 (stateless: no session id was issued)", async () => {
    const res = await app.request(MCP, { method: "DELETE", headers: { Authorization: `Bearer ${raw}` } });
    expect(res.status).toBe(405);
  });

  it("404s the whole endpoint when MCP_ENABLED=false (indistinguishable from unbuilt)", async () => {
    const saved = env.MCP_ENABLED;
    env.MCP_ENABLED = false;
    try {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("DISABLED");
    } finally {
      env.MCP_ENABLED = saved;
    }
  });

  it("413s a body larger than MCP_MAX_JSON_BYTES, measured in bytes", async () => {
    const saved = env.MCP_MAX_JSON_BYTES;
    env.MCP_MAX_JSON_BYTES = 2048;
    try {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(4000) } });
      expect(res.status).toBe(413);
    } finally {
      env.MCP_MAX_JSON_BYTES = saved;
    }
  });

  it("counts BYTES not characters, so a CJK payload cannot smuggle 3x the cap", async () => {
    const saved = env.MCP_MAX_JSON_BYTES;
    env.MCP_MAX_JSON_BYTES = 2048;
    try {
      // 1000 CJK chars = 3000 UTF-8 bytes but only 1000 JS characters.
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "字".repeat(1000) } });
      expect(res.status).toBe(413);
    } finally {
      env.MCP_MAX_JSON_BYTES = saved;
    }
  });

  it("serves the endpoint over one honest allow-list of HTTP verbs", async () => {
    const put = await app.request(MCP, { method: "PUT", headers: { Authorization: `Bearer ${raw}` } });
    expect([404, 405]).toContain(put.status);
  });
});

describe("JSON-RPC framing", () => {
  it("400 + -32700 for a body that is not valid JSON", async () => {
    const res = await app.request(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${raw}` },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { id: unknown; error: { code: number } };
    expect(body.error.code).toBe(-32700);
    expect(body.id).toBeNull();
  });

  it("-32600 for a JSON value that is not a JSON-RPC object", async () => {
    const { status, body } = await rpcResult(42);
    expect(status).toBe(200);
    expect(body.error.code).toBe(-32600);
  });

  it("-32600 when jsonrpc is missing or not 2.0", async () => {
    const { body } = await rpcResult({ id: 3, method: "ping" });
    expect(body.error.code).toBe(-32600);
    const missing = await rpcResult({ jsonrpc: "1.0", id: 4, method: "ping" });
    expect(missing.body.error.code).toBe(-32600);
  });

  it("-32601 for an unsupported method", async () => {
    const { body } = await rpcResult({ jsonrpc: "2.0", id: 5, method: "resources/list" });
    expect(body.error.code).toBe(-32601);
    expect(body.error.message).toMatch(/resources\/list/);
  });

  it("answers a notification with 202 and no body", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("never answers a malformed notification (no id to answer to)", async () => {
    const res = await rpc({ method: "ping" });
    expect(res.status).toBe(202);
  });

  it("handles a batch array, dropping notifications from the answer", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: {} },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    const body = (await res.json()) as Array<{ id: number }>;
    expect(Array.isArray(body)).toBe(true);
    expect(body.map((r) => r.id).sort()).toEqual([1, 2]);
  });

  it("-32600 for an empty batch", async () => {
    const { body } = await rpcResult([]);
    expect(body.error.code).toBe(-32600);
  });

  it("a batch of only notifications is 202-with-no-body", async () => {
    const res = await rpc([{ jsonrpc: "2.0", method: "notifications/roots/list_changed" }]);
    expect(res.status).toBe(202);
  });
});

describe("initialize", () => {
  it("echoes a supported protocol version and advertises tools capability", async () => {
    const { body } = await rpcResult({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "claude-desktop", version: "1.2.3" },
        capabilities: {},
      },
    });
    expect(body.result.protocolVersion).toBe("2025-03-26");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.serverInfo.name).toBe("rackmap");
    expect(typeof body.result.instructions).toBe("string");
    expect(body.result.instructions).toContain("pending_approval");
    expect(body.result._meta.client.name).toBe("claude-desktop");
  });

  it("answers its own newest version when the client asks for one it does not speak", async () => {
    const { body } = await rpcResult({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01", capabilities: {} },
    });
    expect(body.result.protocolVersion).toBe(__mcpIntrospection.supportedProtocolVersions[0]);
  });

  it("initializes without any scope on the token (auth is enough)", async () => {
    // A token with zero scopes cannot be minted through the API (min 1 scope),
    // so it is forced here: initialize must still work, since it needs no tool.
    const noScope = await mintToken(`${P}-noscope`);
    await prisma.mcpToken.update({ where: { id: noScope.id }, data: { scopes: [] } });
    const res = await rpc({ jsonrpc: "2.0", id: 3, method: "initialize", params: {} }, noScope.raw);
    expect(res.status).toBe(200);
  });
});

describe("ping + tools/list", () => {
  it("ping answers an empty result", async () => {
    const { body } = await rpcResult({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(body.result).toEqual({});
  });

  it("tools/list returns every advertised tool with a JSON-Schema inputSchema and annotations", async () => {
    const { body } = await rpcResult({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = body.result.tools as Array<Record<string, any>>;
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(typeof t.name).toBe("string");
      expect(typeof t.description).toBe("string");
      expect(t.inputSchema.type).toBe("object");
      expect(t.annotations).toBeDefined();
      expect(typeof t.annotations.readOnlyHint).toBe("boolean");
    }
  });

  it("marks read tools readOnlyHint+idempotent and mutating tools not-read", async () => {
    const { body } = await rpcResult({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const byName = Object.fromEntries((body.result.tools as Array<Record<string, any>>).map((t) => [t.name, t]));
    expect(byName.list_servers.annotations.readOnlyHint).toBe(true);
    expect(byName.add_server?.annotations.readOnlyHint).toBe(false);
    for (const t of body.result.tools as Array<Record<string, any>>) {
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t.annotations.openWorldHint).toBe(false);
    }
  });
});
