import { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import { McpTokenCreateInput, MCP_TOKEN_PREFIX, type McpTokenDto } from "@inv/shared";
import { prisma } from "../../db.js";
import type { Prisma } from "@prisma/client";
import { env } from "../../env.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { notFound } from "../../lib/errors.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";

/**
 * Admin REST surface for the MCP server (T4-MCP). Mounted at `/api/v1/mcp-admin`
 * — deliberately NOT under the MCP endpoint's own path: one URL speaks JSON-RPC
 * to machines carrying an MCP token, the other speaks REST to the browser with
 * a session cookie and the `mcp` permission. Sharing a path would leave one
 * handler guessing which audience it has.
 *
 * The token lifecycle follows the ApiKey pattern this repo already trusts:
 * sha256 hash at rest, raw value revealed exactly once at creation, soft
 * revocation so audit rows still name the credential that produced them.
 */

/** Roles a token may be capped to, least to most privileged (mirrors api-keys). */
const ROLE_RANK: Record<string, number> = { viewer: 0, editor: 1, admin: 2 };

function generateToken(): { raw: string; hash: string; start: string } {
  const raw = MCP_TOKEN_PREFIX + randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(raw).digest("hex");
  return { raw, hash, start: raw.slice(0, 9) };
}

const tokenSelect = {
  id: true,
  name: true,
  start: true,
  scopes: true,
  scopeRole: true,
  enabled: true,
  expiresAt: true,
  lastUsedAt: true,
  callCount: true,
  createdAt: true,
  revokedAt: true,
  user: { select: { id: true, name: true, email: true } },
} as const;

async function loadTokens(where: Prisma.McpTokenWhereInput) {
  return prisma.mcpToken.findMany({ where, select: tokenSelect, orderBy: { createdAt: "desc" } });
}

type TokenRow = Awaited<ReturnType<typeof loadTokens>>[number];

function toDto(t: TokenRow): McpTokenDto {
  return {
    id: t.id,
    name: t.name,
    start: t.start,
    scopes: t.scopes as McpTokenDto["scopes"],
    scopeRole: t.scopeRole,
    enabled: t.enabled,
    expiresAt: t.expiresAt?.toISOString() ?? null,
    lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
    callCount: t.callCount,
    createdAt: t.createdAt.toISOString(),
    revokedAt: t.revokedAt?.toISOString() ?? null,
    createdBy: t.user,
  };
}

export const mcpAdminRoutes = new Hono()
  .use(requireSession)

  // GET /mcp-admin — the settings view: env-derived state + live token count.
  .get("/", requirePermission({ mcp: ["read"] }), async (c) => {
    const tokenCount = await prisma.mcpToken.count({ where: { revokedAt: null, enabled: true } });
    return c.json({
      enabled: env.MCP_ENABLED,
      runbookDispatchEnabled: env.MCP_RUNBOOK_DISPATCH_ENABLED,
      llmsTxtEnabled: env.MCP_LLMS_TXT_ENABLED,
      maxCallsPerMinute: env.MCP_MAX_CALLS_PER_MINUTE,
      maxJsonBytes: env.MCP_MAX_JSON_BYTES,
      endpoint: "/api/v1/mcp",
      tokenCount,
    });
  })

  // GET /mcp-admin/tokens — the token book. The hash column is never selected.
  .get("/tokens", requirePermission({ mcp: ["read"] }), async (c) => {
    const rows = await loadTokens({});
    return c.json(rows.map(toDto));
  })

  // POST /mcp-admin/tokens — mint one. The raw token appears in THIS response only.
  .post("/tokens", requirePermission({ mcp: ["manage"] }), async (c) => {
    let rawBody: unknown = {};
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: { code: "BAD_REQUEST", message: "Invalid JSON body" } }, 400);
    }
    const parsed = McpTokenCreateInput.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: "BAD_REQUEST",
            message: "Invalid request body",
            details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
          },
        },
        400,
      );
    }
    const user = c.get("user");

    // A token must never out-rank the person minting it (same ceiling rule as
    // ApiKey.scopeRole): effective role is min(scopeRole, owner) forever, and a
    // later demotion of the owner demotes the token with it.
    if (parsed.data.scopeRole) {
      const ownerRank = ROLE_RANK[user.role] ?? 0;
      const requestedRank = ROLE_RANK[parsed.data.scopeRole] ?? 0;
      if (requestedRank > ownerRank) {
        return c.json(
          { error: { code: "FORBIDDEN", message: "Cannot create a token more privileged than your own role" } },
          403,
        );
      }
    }

    const scopes = [...new Set(parsed.data.scopes)].sort();
    const expiresAt = parsed.data.expiresInDays
      ? new Date(Date.now() + parsed.data.expiresInDays * 24 * 60 * 60 * 1000)
      : null;
    const { raw, hash, start } = generateToken();
    const id = "mcpt_" + randomBytes(12).toString("hex");

    await prisma.mcpToken.create({
      data: {
        id,
        name: parsed.data.name,
        tokenHash: hash,
        start,
        userId: user.id,
        scopes,
        scopeRole: parsed.data.scopeRole ?? null,
        expiresAt,
      },
    });

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "mcp.token_create",
      entity: "McpToken",
      entityId: id,
      after: { name: parsed.data.name, start, scopes, scopeRole: parsed.data.scopeRole ?? null, expiresAt },
    });

    // 201 with the plaintext: the one and only time this value crosses the wire.
    return c.json(
      {
        token: toDto({
          id,
          name: parsed.data.name,
          start,
          scopes,
          scopeRole: parsed.data.scopeRole ?? null,
          enabled: true,
          expiresAt,
          lastUsedAt: null,
          callCount: 0,
          createdAt: new Date(),
          revokedAt: null,
          user: { id: user.id, name: user.name, email: user.email },
        }),
        plaintext: raw,
      },
      201,
    );
  })

  /**
   * DELETE /mcp-admin/tokens/:id — revoke (soft). No idempotence: revoking an
   * already-revoked token answers 404, so a double-click or a replayed request
   * is visible rather than silently "successful" (same shape as ApiKey delete).
   */
  .delete("/tokens/:id", requirePermission({ mcp: ["manage"] }), async (c) => {
    const id = c.req.param("id");
    const existing = await prisma.mcpToken.findUnique({
      where: { id },
      select: { id: true, name: true, start: true, revokedAt: true },
    });
    if (!existing || existing.revokedAt) throw notFound("McpToken");
    await prisma.mcpToken.update({ where: { id }, data: { revokedAt: new Date(), enabled: false } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "mcp.token_revoke",
      entity: "McpToken",
      entityId: id,
      before: { name: existing.name, start: existing.start },
    });
    return c.json({ ok: true });
  });
