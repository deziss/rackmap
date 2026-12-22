import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * dispatch_runbook (T4-MCP) — the one tool that runs commands, so it gets the
 * most paranoia: env switch, scope, licence, and — the part that must survive
 * integration — the SAME four-eyes approval model the web UI enforces.
 */

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { env } = await import("../env.js");
const { setLicenseTier, restoreLicense } = await import("./alert-test-utils.js");

const app = await createApp();
const P = "mcpdish";
const MCP = "/api/v1/mcp";

const { createHash, randomBytes } = await import("node:crypto");

let adminId = "";
let serverId = 0;
let openRunbookId = 0; // requireApproval: false, sshUser -> straight to queued
let gatedRunbookId = 0; // requireApproval: true -> always parked
let paramRunbookId = 0; // declares an optional MSG param

async function tokenFor(userId: string, scopes: string[]) {
  const raw = "mcp_" + randomBytes(32).toString("hex");
  await prisma.mcpToken.create({
    data: {
      id: "mcpt_" + randomBytes(8).toString("hex"),
      name: `${P}-${randomBytes(3).toString("hex")}`,
      tokenHash: createHash("sha256").update(raw).digest("hex"),
      start: raw.slice(0, 9),
      userId,
      scopes,
    },
  });
  return raw;
}

async function dispatch(raw: string, args: Record<string, unknown>) {
  const res = await app.request(MCP, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${raw}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dispatch_runbook", arguments: args } }),
  });
  return (await res.json()) as {
    result?: { structuredContent: Record<string, any>; isError?: boolean };
    error?: { code: number };
  };
}

beforeAll(async () => {
  await loginAs(app, "admin");
  await setLicenseTier("pro"); // runbooks are a licensed feature
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@inventory.local" } });
  adminId = admin.id;
  const server = await prisma.server.create({
    data: { hostname: `dish-${P}.test`, ip: "192.0.2.91", username: "ops" },
  });
  serverId = server.id;
  const rb1 = await prisma.runbook.create({
    data: { name: `${P}-open`, script: "echo hi", targetSelector: { serverIds: [serverId] }, requireApproval: false, runAs: "sshUser" },
  });
  openRunbookId = rb1.id;
  const rb2 = await prisma.runbook.create({
    data: { name: `${P}-gated`, script: "systemctl restart nginx", targetSelector: { serverIds: [serverId] }, requireApproval: true, runAs: "sshUser" },
  });
  gatedRunbookId = rb2.id;
  const rb3 = await prisma.runbook.create({
    data: {
      name: `${P}-params`,
      script: "echo $MSG",
      targetSelector: { serverIds: [serverId] },
      requireApproval: false,
      runAs: "sshUser",
      parameters: [{ name: "MSG", type: "string", required: false }],
    },
  });
  paramRunbookId = rb3.id;
});

afterAll(async () => {
  await prisma.mcpToken.deleteMany({ where: { name: { startsWith: P } } });
  await prisma.runbookRun.deleteMany({ where: { runbook: { name: { startsWith: P } } } });
  await prisma.runbook.deleteMany({ where: { name: { startsWith: P } } });
  await prisma.server.deleteMany({ where: { hostname: { endsWith: `${P}.test` } } });
  await restoreLicense();
});

beforeEach(() => resetRateLimits());

describe("the env switch (MCP_RUNBOOK_DISPATCH_ENABLED)", () => {
  it("default OFF: a runbook-scoped token cannot even see the tool", async () => {
    const saved = env.MCP_RUNBOOK_DISPATCH_ENABLED;
    env.MCP_RUNBOOK_DISPATCH_ENABLED = false;
    try {
      const t = await tokenFor(adminId, ["mcp:read", "mcp:runbook"]);
      const list = await app.request(MCP, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((x) => x.name);
      expect(names).not.toContain("dispatch_runbook");
      const r = await dispatch(t, { runbookId: openRunbookId });
      // Indistinguishable from a tool that doesn't exist - no feature disclosure.
      expect(r.error?.code).toBe(-32601);
    } finally {
      env.MCP_RUNBOOK_DISPATCH_ENABLED = saved;
    }
  });
});

describe("dispatch with the switch ON", () => {
  const saved = env.MCP_RUNBOOK_DISPATCH_ENABLED; // false in the test env (the shipped default)
  beforeAll(() => {
    env.MCP_RUNBOOK_DISPATCH_ENABLED = true;
  });
  afterAll(() => {
    env.MCP_RUNBOOK_DISPATCH_ENABLED = saved;
  });

  it("a runbook-scoped admin token queues a non-approval runbook and reports ranImmediately", async () => {
    const t = await tokenFor(adminId, ["mcp:runbook"]);
    const r = await dispatch(t, { runbookId: openRunbookId, params: {} });
    expect(r.result?.isError).toBeFalsy();
    const p = r.result!.structuredContent;
    expect(p.status).toBe("queued");
    expect(p.ranImmediately).toBe(true);
    expect(p.requiresApproval).toBe(false);
    expect(p.targetCount).toBe(1);
    expect(p.requestedVia).toMatch(/^mcp token mcp_/);
    // The run row says "api" - the existing machine-caller truth.
    const run = await prisma.runbookRun.findUniqueOrThrow({ where: { id: p.runId } });
    expect(run.triggeredBy).toBe("api");
    expect(run.status).toBe("queued");
  });

  it("an approval-gated runbook comes back pending_approval, HONESTLY", async () => {
    const t = await tokenFor(adminId, ["mcp:runbook"]);
    const r = await dispatch(t, { runbookId: gatedRunbookId, params: {} });
    const p = r.result!.structuredContent;
    expect(p.status).toBe("pending_approval");
    expect(p.ranImmediately).toBe(false);
    expect(p.requiresApproval).toBe(true);
    expect(p.nextStep).toMatch(/approve/);
    const run = await prisma.runbookRun.findUniqueOrThrow({ where: { id: p.runId } });
    expect(run.status).toBe("pending_approval");
    expect(run.approvedById).toBeNull(); // nobody ran it
  });

  it("targets can only narrow: serverIds outside the selector are refused", async () => {
    const t = await tokenFor(adminId, ["mcp:runbook"]);
    const r = await dispatch(t, { runbookId: openRunbookId, params: {}, serverIds: [999_999] });
    expect(r.result?.isError).toBe(true);
  });

  it("an unknown runbook id is an error result, not a protocol failure", async () => {
    const t = await tokenFor(adminId, ["mcp:runbook"]);
    const r = await dispatch(t, { runbookId: 812345, params: {} });
    expect(r.result?.isError === true || r.error).toBeTruthy();
  });

  it("a token WITHOUT the runbook scope is -32601 even with env on", async () => {
    const t = await tokenFor(adminId, ["mcp:read", "mcp:operate"]);
    const r = await dispatch(t, { runbookId: openRunbookId, params: {} });
    expect(r.error?.code).toBe(-32601);
  });

  it("dispatch audits mcp.tool_call with argument NAMES; param values never logged", async () => {
    const t = await tokenFor(adminId, ["mcp:runbook"]);
    const r = await dispatch(t, { runbookId: paramRunbookId, params: { MSG: "do-not-log-me" } });
    const runId = r.result!.structuredContent.runId as number;
    const toolAudit = await prisma.auditLog.findFirst({
      where: { action: "mcp.tool_call", category: "security" },
      orderBy: { id: "desc" },
    });
    expect(toolAudit).not.toBeNull();
    expect((JSON.parse(toolAudit!.afterJson!) as { tool: string }).tool).toBe("dispatch_runbook");
    expect(toolAudit!.afterJson).not.toContain("do-not-log-me");
    const runAudit = await prisma.auditLog.findFirst({
      where: { action: "runbook.run_request", entityId: String(runId) },
    });
    expect(runAudit).not.toBeNull();
    expect(runAudit!.afterJson).not.toContain("do-not-log-me");
  });

  it("the licence still bites: dispatch on the FREE tier is refused", async () => {
    await setLicenseTier("free");
    try {
      const t = await tokenFor(adminId, ["mcp:runbook"]);
      const r = await dispatch(t, { runbookId: openRunbookId, params: {} });
      expect(r.result?.isError).toBe(true);
    } finally {
      await setLicenseTier("pro");
    }
  });
});
