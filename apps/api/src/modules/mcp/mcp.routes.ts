import { Hono } from "hono";
import type { Context } from "hono";
import { env } from "../../env.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import type { AuditCtx } from "../../lib/audit.js";
import { getClientIp } from "../../lib/client-ip.js";
import { fixedWindowCounter } from "../../middleware/rate-limit.js";
import { authenticateMcpToken } from "./mcp-auth.js";
import type { McpIdentity } from "./mcp-auth.js";
import { MCP_TOOLS, auditToolCall, envGateOpen, findTool, hasPermission, hasScope, visibleTools } from "./mcp-tools.js";
import type { ToolRequest } from "./mcp-tools.js";
import { renderLlmsTxt, renderLlmsFullTxt } from "./llms-txt.js";

/**
 * The MCP server: JSON-RPC 2.0 over Streamable HTTP, hand-rolled (T4-MCP).
 *
 * WHY BY HAND — the MCP TypeScript SDK is four packages plus a peer graph, for
 * a surface this deployment needs that is four methods. The precedent in this
 * repo is explicit: Tier 3 hand-rolled SigV4 and OTLP/JSON for exactly this
 * reason. What is implemented:
 *
 *   POST   /api/v1/mcp   initialize | ping | tools/list | tools/call
 *                        (any notification -> 202, per spec)
 *   GET    /api/v1/mcp   405 - no server-initiated SSE stream (see below)
 *   DELETE /api/v1/mcp   405 - stateless: no session id was ever issued
 *
 * WHAT IS DELIBERATELY NOT IMPLEMENTED, and why that is not a gap:
 *
 *  - Server-to-client SSE / the `stream` response mode. The Streamable-HTTP
 *    transport explicitly allows a tool call to answer as ONE
 *    `application/json` body, which is what we do. Progress notifications
 *    would need a per-connection lifetime; RackMap holds no MCP session state
 *    at all (no Mcp-Session-Id), which is what makes this endpoint survive a
 *    restart and scale horizontally.
 *  - Resources and prompts. Everything an agent needs is a tool over the live
 *    database; publishing static "resources" would duplicate the REST API and
 *    rot.
 *  - Roots / sampling / completion. Client-side capabilities.
 *  - `outputSchema`. `structuredContent` is untyped JSON on purpose: DTOs
 *    evolve with the product, and pinning them into a schema advertised at boot
 *    turns every DTO change into a protocol break.
 *
 * What IS honoured strictly: JSON-RPC 2.0 framing including batch arrays and
 * the -32700/-32600/-32601/-32602 family, `initialize` protocol-version
 * negotiation, the capabilities object, MCP `isError` semantics for tool-level
 * failures, and `structuredContent` alongside the text content block.
 */

declare module "hono" {
  interface ContextVariableMap {
    mcpIdentity: McpIdentity;
  }
}

// Versions this server can speak, newest first. The spec's rule is that the
// server answers with the version it WILL use: echoing the client's when we
// speak it, otherwise our newest - a client that cannot match disconnects.
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const SERVER_INFO = {
  name: "rackmap",
  title: "RackMap infrastructure console",
  version: "1.0.0",
} as const;

/**
 * Sent on every `initialize`. This is the only place a deployment can correct
 * a model's defaults before it starts calling tools, so it carries the mistakes
 * that actually happen with infrastructure agents.
 */
const SERVER_INSTRUCTIONS = [
  "RackMap is a self-hosted, AGENTLESS infrastructure console: inventory, live status, alerting, compliance and runbooks, driven over SSH from one server. Nothing runs on your target hosts, and nothing you do through these tools installs anything.",
  "Rules that matter here:",
  "- Read before you act: list_servers / get_server / list_incidents establish ground truth. Never infer state from the absence of an alert.",
  "- get_live_metrics returns STORED samples and costs no traffic. take_live_metrics performs a real SSH probe - use it only when freshness is required.",
  "- dispatch_runbook can answer status 'pending_approval'. That is the correct outcome for an approval-gated runbook: report it as 'queued for human approval', never as a failure and never as 'done'.",
  "- add_server creates an SSH-key-only row and cannot store credentials. If a host needs a password, say so; do not work around it.",
  "- You hold no more permission than the human who issued your token. A permission error means they cannot do it either - say so plainly.",
].join("\n");

// --- JSON-RPC plumbing --------------------------------------------------------

type RpcId = string | number | null;

const RATE_LIMITED = -32003; // JSON-RPC reserves -32000..-32099 for implementations.

function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

function rpcError(id: RpcId, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0" as const,
    // An error whose request id could not be determined MUST use null (spec 5).
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data: serialisable(data) }) },
  };
}

/** Never let an Error instance or an undefined inside `data` break JSON encoding. */
function serialisable(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return String(value);
  }
}

/** A notification must never be answered with a Result; 202-with-no-body instead. */
const NOTIFICATION = Symbol("notification");

function isRpcId(v: unknown): v is RpcId {
  return typeof v === "string" || typeof v === "number" || v === null;
}

// --- method handlers ----------------------------------------------------------

function handleInitialize(id: RpcId, params: Record<string, unknown>) {
  const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : null;
  const protocolVersion =
    requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
  const clientInfo = params.clientInfo as { name?: unknown; version?: unknown } | null | undefined;

  return rpcResult(id, {
    protocolVersion,
    capabilities: {
      // No `listChanged`: the tool set moves only with a restart (env gates) or
      // a scope/role change, and we hold no connection open to announce it on.
      // A client re-lists per session - which is exactly what a stateless
      // server can guarantee.
      tools: { annotations: {} },
    },
    serverInfo: SERVER_INFO,
    instructions: SERVER_INSTRUCTIONS,
    ...(clientInfo && typeof clientInfo.name === "string"
      ? { _meta: { client: { name: clientInfo.name, version: typeof clientInfo.version === "string" ? clientInfo.version : null } } }
      : {}),
  });
}

function handleToolsList(id: RpcId, identity: McpIdentity) {
  return rpcResult(id, {
    tools: visibleTools(identity).map((t) => ({
      name: t.name,
      title: t.name.replace(/_/g, " "),
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: {
        title: t.name.replace(/_/g, " "),
        readOnlyHint: t.effect === "read",
        // `add_server` adds a row and a probe; a runbook dispatch runs commands.
        // None of them DELETE anything, and everything happens inside the
        // customer's own estate: destructive false, openWorld false.
        destructiveHint: false,
        idempotentHint: t.effect === "read",
        openWorldHint: false,
      },
    })),
  });
}

/**
 * tools/call. Tool-DOMAIN failures come back as `isError: true` inside a
 * successful JSON-RPC Result - that is the MCP contract, and it matters: a
 * permission error is something the model should read and route around, not a
 * transport fault that makes a client drop the connection. Protocol-level
 * rejections (bad params, no such tool) are genuine JSON-RPC errors.
 */
async function handleToolsCall(id: RpcId, params: Record<string, unknown>, c: Context) {
  const name = typeof params.name === "string" ? params.name : "";
  const rawArgs = params.arguments ?? {};
  if (rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return rpcError(id, -32602, "params.arguments must be an object");
  }
  const args = rawArgs as Record<string, unknown>;

  const identity = c.get("mcpIdentity");
  const tool = findTool(name);

  // An unknown tool, a disabled tool and a tool this token may not see get the
  // SAME answer. "Unknown tool: dispatch_runbook" would disclose which features
  // this deployment chose not to enable.
  if (!tool || !hasScope(identity, tool.scope) || !envGateOpen(tool)) {
    return rpcError(id, -32601, `Unknown tool: ${name || "(none given)"}. Call tools/list for the tools this token can use.`);
  }

  // All gates re-checked at CALL time, not only at list time: a client may be
  // running a cached tools/list, and the owner's role can change between calls.
  if (!hasPermission(identity, tool.perm)) {
    return toolError(id, `The user behind this token (role "${identity.user.role}") lacks the permission ${tool.name} requires.`);
  }

  const toolReq: ToolRequest = { name: tool.name, args, identity, audit: identityAudit(c, identity) };

  // Audit BEFORE running: the intent is on the record even if the tool throws
  // half-way through a mutation. Reads are not audited per call (see mcp-tools).
  if (tool.effect !== "read") {
    await auditToolCall(toolReq, tool, "requested").catch(() => {});
  }

  try {
    const result = await tool.run(toolReq);
    return rpcResult(id, {
      content: [{ type: "text", text: result.text }],
      structuredContent: JSON.parse(result.text) as unknown,
      isError: result.isError === true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Tool execution failed";
    const status = (err as { status?: number }).status ?? null;
    if (tool.effect !== "read") {
      await auditToolCall(toolReq, tool, "refused_permission", message).catch(() => {});
    }
    return toolError(id, message, { httpStatus: status });
  }
}

/** `isError: true` result - the model sees the message and can adapt. */
function toolError(id: RpcId, message: string, data?: unknown) {
  const structured = { error: true, message, ...(data ? { detail: serialisable(data) } : {}) };
  return rpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError: true,
  });
}

/**
 * Audit context for an MCP tool call.
 *
 * `getAuditCtx(c)` reads `c.get("user")`, which MCP never sets (the endpoint
 * authenticates itself, deliberately outside the session/API-key middleware so
 * an `sk_` key can never satisfy an MCP request). So the audit row is built
 * from the RESOLVED identity instead: the actor is the token's owner, and the
 * tool's own audit payload names the token. Without this, every MCP-driven
 * write would land in the audit log as "system" with no actor — which is the
 * one thing an audit trail must never be for an agent.
 */
function identityAudit(c: Context, identity: McpIdentity): AuditCtx {
  return {
    actorId: identity.user.id,
    actorEmail: identity.user.email,
    ip: getClientIp(c as unknown as Parameters<typeof getClientIp>[0]),
  };
}

// --- rate limiting -------------------------------------------------------------

/**
 * Per-token tool-call budget, MCP_MAX_CALLS_PER_MINUTE per 60s window.
 *
 * Only `tools/call` spends it. An initialize/ping/tools/list round must not eat
 * the budget that exists to survive a runaway agent loop, and a liveness probe
 * that can be rate-limited into looking dead is not a liveness probe. Same
 * single-process fixed-window caveat as every other limiter in
 * middleware/rate-limit.ts (one API instance; counters are lost on restart).
 */
export const mcpCallBudget = fixedWindowCounter({ windowMs: 60_000, max: () => env.MCP_MAX_CALLS_PER_MINUTE });

// --- the router -----------------------------------------------------------------

type RpcResponse = ReturnType<typeof rpcError> | ReturnType<typeof rpcResult> | typeof NOTIFICATION;

async function dispatchRpc(body: unknown, c: Context): Promise<RpcResponse> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return rpcError(null, -32600, "Invalid Request: a JSON-RPC message must be an object");
  }
  const req = body as Record<string, unknown>;
  const hasId = "id" in req && req.id !== undefined;
  const id: RpcId = hasId && isRpcId(req.id) ? req.id : null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    // A malformed NOTIFICATION cannot be answered at all (spec 4.1).
    return hasId ? rpcError(id, -32600, 'Invalid Request: "jsonrpc":"2.0" and a string "method" are required') : NOTIFICATION;
  }
  const method = req.method;

  // Notifications carry no id, so there is nothing to answer. `initialized` is
  // the one MCP actually sends; anything else is accepted and dropped - the
  // alternative (an error per unknown notification) turns a compliant client's
  // housekeeping into a stream of failures.
  if (!hasId) return NOTIFICATION;

  // Authentication happens at the HTTP edge; initialize needs no tool scope, so
  // it is answered before the method switch, and every method below has an
  // authenticated identity to work with.
  if (method === "initialize") {
    return handleInitialize(id, (req.params ?? {}) as Record<string, unknown>);
  }

  const identity = c.get("mcpIdentity");

  switch (method) {
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return handleToolsList(id, identity);
    case "tools/call": {
      const hit = mcpCallBudget.hit(`mcp:${identity.tokenId}`);
      if (!hit.allowed) {
        // One audit row per window, not per rejection - a token hammering the
        // limit must not be able to flood the audit table (same rule as
        // middleware/rate-limit.ts). Awaited (not fire-and-forget) so the
        // rejection response never races its own audit row.
        if (hit.firstRejection) {
          await writeAuditDirect({
            ctx: getAuditCtx(c),
            category: "security",
            action: "mcp.rate_limited",
            entity: "McpToken",
            entityId: identity.tokenId,
            after: { tokenName: identity.tokenName, tokenStart: identity.tokenStart, limit: env.MCP_MAX_CALLS_PER_MINUTE, windowMs: 60_000 },
          }).catch(() => {});
        }
        c.header("Retry-After", String(hit.retryAfterSec));
        c.header("X-RateLimit-Limit", String(env.MCP_MAX_CALLS_PER_MINUTE));
        c.header("X-RateLimit-Remaining", "0");
        return rpcError(id, RATE_LIMITED, `Tool-call budget exhausted (${env.MCP_MAX_CALLS_PER_MINUTE}/minute for this token). Retry in ${hit.retryAfterSec}s.`, {
          retryAfterSec: hit.retryAfterSec,
        });
      }
      c.header("X-RateLimit-Limit", String(env.MCP_MAX_CALLS_PER_MINUTE));
      c.header("X-RateLimit-Remaining", String(hit.remaining));
      return handleToolsCall(id, (req.params ?? {}) as Record<string, unknown>, c);
    }
    default:
      // Everything unsupported - resources/*, prompts/*, completion/*,
      // logging/*, and any future verb - lands here with the same code.
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export const mcpRoutes = new Hono()
  /**
   * Not "unimplemented" in the sense of unfinished: a GET here is the
   * Streamable-HTTP request for the server-to-client SSE stream this server
   * deliberately does not offer. 405 with Allow is the honest HTTP answer.
   */
  .get("/", (c) =>
    c.body("This MCP endpoint is stateless and offers no SSE stream. POST JSON-RPC 2.0 to this path. See docs/mcp.md.", 405, {
      Allow: "POST",
      "Content-Type": "text/plain; charset=utf-8",
    }),
  )
  .delete("/", (c) =>
    c.body("This MCP endpoint issues no session id, so there is nothing to terminate.", 405, {
      Allow: "POST",
      "Content-Type": "text/plain; charset=utf-8",
    }),
  )
  .post("/", async (c) => {
    // Kill switch: 404, so a disabled surface is indistinguishable from one
    // that was never built. The body still explains, because this API is not a
    // secret and an operator looking for it deserves the answer.
    if (!env.MCP_ENABLED) {
      return c.json({ error: { code: "DISABLED", message: "MCP is disabled (MCP_ENABLED=false)." } }, 404);
    }

    // Size cap measured in BYTES, not characters: MCP_MAX_JSON_BYTES is a
    // memory ceiling, and a limit that quietly means "64k UTF-16 units" leaks
    // multiples of what it promises for CJK payloads.
    const raw = await c.req.arrayBuffer();
    if (raw.byteLength > env.MCP_MAX_JSON_BYTES) {
      return c.json(
        { error: { code: "PAYLOAD_TOO_LARGE", message: `MCP request body exceeds MCP_MAX_JSON_BYTES (${env.MCP_MAX_JSON_BYTES} bytes).` } },
        413,
      );
    }
    const body = new TextDecoder("utf8", { fatal: false }).decode(raw);

    // Authentication: one uniform 401 for missing, malformed, unknown,
    // revoked, expired and banned-owner. The reason is logged server-side -
    // telling the caller which of the six it was is a free oracle.
    const auth = await authenticateMcpToken(c.req.header("Authorization"));
    if (!auth.ok) {
      if (auth.reason !== "missing") console.warn(`[mcp] request refused: ${auth.reason}`);
      return c.json({ error: { code: "UNAUTHORIZED", message: "A valid MCP token is required: Authorization: Bearer mcp_..." } }, 401);
    }
    c.set("mcpIdentity", auth.identity);

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Streamable-HTTP: a body that is not well-formed JSON gets 400 with a
      // -32700 JSON-RPC error. 400, not 200, because a proxy SHOULD be able to
      // tell a broken client from a healthy exchange by status alone.
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: body is not valid JSON" } }, 400);
    }

    // JSON-RPC batch: not something MCP clients send, but honouring it costs
    // one Promise.all and keeps a generic JSON-RPC client working.
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return c.json(rpcError(null, -32600, "Invalid Request: batch must not be empty"));
      }
      // Rejected before dispatch: `Promise.all` over an unbounded array turns one
      // HTTP request into that many concurrent tool calls, each of which may open
      // SSH sessions or queue runbook work. MCP_MAX_JSON_BYTES caps the body, not
      // the concurrency, so a batch of small calls slipped straight through.
      if (parsed.length > env.MCP_MAX_BATCH_SIZE) {
        return c.json(
          rpcError(
            null,
            -32600,
            `Invalid Request: batch of ${parsed.length} exceeds MCP_MAX_BATCH_SIZE (${env.MCP_MAX_BATCH_SIZE})`,
          ),
          413,
        );
      }
      const responses = (await Promise.all(parsed.map((one) => dispatchRpc(one, c)))).filter((r) => r !== NOTIFICATION);
      if (responses.length === 0) return c.body(null, 202);
      return c.json(responses);
    }

    const response = await dispatchRpc(parsed, c);
    if (response === NOTIFICATION) return c.body(null, 202);
    // Rate limiting stays visible at the HTTP layer too (streamable-HTTP
    // "status codes" section), so a proxy or agent framework retries on its own
    // back-off instead of treating it as an application failure.
    if ("error" in response && response.error.code === RATE_LIMITED) {
      return c.json(response, 429);
    }
    return c.json(response);
  });

// --- llms.txt (also mounted at the site root - see app.ts) -----------------------

/**
 * `/llms.txt` and `/llms-full.txt` (llmstxt.org). Public and unauthenticated;
 * they carry no secrets by construction (see llms-txt.ts). Cached for ten
 * minutes: the content changes when the BUILD changes, never per-request.
 */
function llmsResponse(c: Context, text: string) {
  const etag = `"${text.length.toString(16)}"`;
  c.header("Cache-Control", "public, max-age=600");
  c.header("ETag", etag);
  return c.body(text, 200, { "Content-Type": "text/plain; charset=utf-8" });
}

export const llmsRoutes = new Hono()
  .get("/llms.txt", (c) => {
    if (!env.MCP_LLMS_TXT_ENABLED) return c.notFound();
    return llmsResponse(c, renderLlmsTxt());
  })
  .get("/llms-full.txt", (c) => {
    if (!env.MCP_LLMS_TXT_ENABLED) return c.notFound();
    return llmsResponse(c, renderLlmsFullTxt());
  });

/** Exported for tests. */
export const __mcpIntrospection = {
  supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
  serverInfo: SERVER_INFO,
  toolNames: () => MCP_TOOLS.map((t) => t.name),
};
