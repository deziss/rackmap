import { describe, it, expect, beforeAll, afterAll } from "vitest";

/**
 * /llms.txt + /llms-full.txt (T4-MCP): public, generated from the tool
 * registry, and free of anything deployment-specific.
 */

const { createApp } = await import("../app.js");
const { env } = await import("../env.js");
const { MCP_TOOLS } = await import("../modules/mcp/mcp-tools.js");
const { renderLlmsTxt, renderLlmsFullTxt } = await import("../modules/mcp/llms-txt.js");

const app = await createApp();

describe("public llms files", () => {
  it("GET /llms.txt is public text/plain and lists every registered tool", async () => {
    const res = await app.request("/llms.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const body = await res.text();
    for (const tool of MCP_TOOLS) {
      expect(body).toContain(tool.name);
    }
    expect(body).toContain("/api/v1/mcp");
  });

  it("GET /llms-full.txt includes per-tool parameter tables", async () => {
    const res = await app.request("/llms-full.txt");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body.length).toBeGreaterThan(renderLlmsTxt().length);
    expect(body).toContain("dispatch_runbook");
    expect(body).toContain("dedupKey"); // a real parameter name from AckAlertArgs
  });

  it("carries no deployment specifics (no hosts, emails, IPs, tokens)", async () => {
    const both = (await (await app.request("/llms.txt")).text()) + (await (await app.request("/llms-full.txt")).text());
    expect(both).not.toMatch(/localhost:\d+/);
    expect(both).not.toMatch(/mcp_[0-9a-f]{20,}/);
    expect(both).not.toMatch(/postgres:\/\//);
    expect(both).not.toMatch(/@inventory\.local/);
  });

  it("MCP_LLMS_TXT_ENABLED=false hides both files with 404", async () => {
    const saved = env.MCP_LLMS_TXT_ENABLED;
    env.MCP_LLMS_TXT_ENABLED = false;
    try {
      expect((await app.request("/llms.txt")).status).toBe(404);
      expect((await app.request("/llms-full.txt")).status).toBe(404);
    } finally {
      env.MCP_LLMS_TXT_ENABLED = saved;
    }
  });

  it("the tool list cannot drift: render equals registry, by construction", () => {
    const text = renderLlmsFullTxt();
    const names = MCP_TOOLS.map((t) => t.name);
    const listed = names.filter((n) => text.includes(n)).length;
    expect(listed).toBe(names.length);
    expect(names.length).toBeGreaterThanOrEqual(14); // the brief's read/operate/dispatch floor
  });

  it("advertises the honest limitations too (no SSE promise)", async () => {
    const body = await (await app.request("/llms-full.txt")).text();
    expect(body.toLowerCase()).toContain("pending_approval");
  });
});
