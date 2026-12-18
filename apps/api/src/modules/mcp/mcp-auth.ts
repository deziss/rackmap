import { createHash } from "node:crypto";
import type { McpScope } from "@inv/shared";
import { prisma } from "../../db.js";
import { MCP_TOKEN_PREFIX } from "@inv/shared";

/**
 * Bearer authentication for the MCP endpoint (T4-MCP).
 *
 * An MCP token is NOT an identity. It resolves to its owner's user row, and
 * from that moment every authorisation decision — list_servers versus
 * add_server versus dispatch_runbook — is made against the owner's ROLE
 * permissions, exactly as if they were sitting in the web UI. The token's
 * `scopes` only ever REMOVE tools from view; they never add authority. That is
 * the whole security model of this feature, and this file is where it starts.
 *
 * Failure modes are deliberately uniform: a wrong token, a revoked token, an
 * expired token and a banned owner all produce the same 401 shape, because
 * distinguishing them over the wire tells an attacker which guesses were
 * structurally valid.
 */

export type McpIdentity = {
  /** The token row's id — appears in audit rows so a call is attributable to a credential, not just a person. */
  tokenId: string;
  tokenStart: string;
  tokenName: string;
  scopes: McpScope[];
  user: { id: string; email: string; name: string; role: string };
};

export type McpAuthResult =
  | { ok: true; identity: McpIdentity }
  | { ok: false; reason: "missing" | "malformed" | "unknown" | "revoked_or_expired" | "owner_banned" };

const ROLE_RANK: Record<string, number> = { viewer: 0, editor: 1, admin: 2 };

/** Parse `Authorization: Bearer mcp_...`. Anything else is `missing`/`malformed`. */
export function extractMcpBearer(header: string | undefined | null): string | null | undefined {
  if (!header) return undefined; // no credential presented at all
  if (!header.startsWith(`Bearer ${MCP_TOKEN_PREFIX}`)) return null; // a bearer token, but not an MCP one
  const raw = header.slice("Bearer ".length).trim();
  // 3 + 64 hex chars minimum (prefix + 32 random bytes); shorter cannot be one we minted.
  return raw.length >= 67 && raw.length <= 128 ? raw : null;
}

/**
 * Resolve a raw MCP token to its identity. Returns the reason on failure; the
 * HTTP layer turns every failure into the same 401 body.
 */
export async function authenticateMcpToken(headerValue: string | undefined | null): Promise<McpAuthResult> {
  const raw = extractMcpBearer(headerValue);
  if (raw === undefined) return { ok: false, reason: "missing" };
  if (raw === null) return { ok: false, reason: "malformed" };

  const hash = createHash("sha256").update(raw).digest("hex");
  // `tokenHash` is @unique: this is an indexed point lookup, constant work per request.
  const token = await prisma.mcpToken.findUnique({
    where: { tokenHash: hash },
    include: { user: { select: { id: true, email: true, name: true, role: true, banned: true } } },
  });

  if (!token) return { ok: false, reason: "unknown" };
  if (!token.enabled || token.revokedAt) return { ok: false, reason: "revoked_or_expired" };
  if (token.expiresAt && token.expiresAt.getTime() <= Date.now()) return { ok: false, reason: "revoked_or_expired" };
  if (!token.user || token.user.banned) return { ok: false, reason: "owner_banned" };

  // Scope ceiling, never a promotion (identical rule to ApiKey): a demotion of
  // the owner takes effect on this request, not after a token rotation.
  const ownerRole = token.user.role ?? "viewer";
  const scoped = token.scopeRole ?? ownerRole;
  const effectiveRole =
    (ROLE_RANK[scoped] ?? 0) <= (ROLE_RANK[ownerRole] ?? 0) ? scoped : ownerRole;

  // Usage bookkeeping, best-effort and never awaited on the hot path — a
  // failed counter update must not fail the request (same trade-off as api-keys).
  void prisma.mcpToken
    .update({ where: { id: token.id }, data: { callCount: { increment: 1 }, lastUsedAt: new Date() } })
    .catch(() => {});

  return {
    ok: true,
    identity: {
      tokenId: token.id,
      tokenStart: token.start,
      tokenName: token.name,
      scopes: token.scopes as McpScope[],
      user: {
        id: token.user.id,
        email: token.user.email,
        name: token.user.name,
        role: effectiveRole,
      },
    },
  };
}
