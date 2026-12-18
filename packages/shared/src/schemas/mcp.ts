import { z } from "zod";

/**
 * T4-MCP: the MCP token book and the settings view.
 *
 * The MCP server itself speaks JSON-RPC 2.0 (see docs/mcp.md); this file only
 * shapes the ADMIN REST surface (`/api/v1/mcp-admin`) and the two constants the
 * server and the UI must agree on: the scope names and the token prefix.
 */

/** The three tool sets a token can be given. Strictly additive: `operate` does not imply `read` visibility of tools, and none of the three implies the RBAC permission behind a tool. */
export const MCP_SCOPES = ["mcp:read", "mcp:operate", "mcp:runbook"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/**
 * Tokens begin with this so a leaked one in a logfile or shell history is
 * recognisable (and greppable) as what it is. Distinct from the `sk_` used by
 * the general API keys so the two never cross-apply.
 */
export const MCP_TOKEN_PREFIX = "mcp_";

export const McpTokenCreateInput = z.object({
  name: z.string().trim().min(1).max(100),
  /**
   * Tool sets this token may use. REQUIRED on purpose: `["mcp:read"]` written
   * down is a decision; a silently-defaulted full-scope token is the incident.
   */
  scopes: z.array(z.enum(MCP_SCOPES)).min(1).max(3),
  /**
   * Role ceiling, exactly like ApiKey.scopeRole: the effective role is the
   * LOWER of this and the owner's current role. Optional, but omitting it
   * means "as powerful as me forever", which should be a conscious choice.
   */
  scopeRole: z.enum(["viewer", "editor", "admin"]).optional(),
  /** Days until the token stops working. No default: no-expiry must be chosen. */
  expiresInDays: z.number().int().min(1).max(3650).optional(),
});
export type McpTokenCreateInput = z.infer<typeof McpTokenCreateInput>;

export const McpTokenDto = z.object({
  id: z.string(),
  name: z.string(),
  /** First characters of the raw token — display only, never a secret worth guarding. */
  start: z.string(),
  scopes: z.array(z.enum(MCP_SCOPES)),
  scopeRole: z.string().nullable(),
  enabled: z.boolean(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  callCount: z.number().int(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  /** The owner (admin UI lists other people's tokens too). */
  createdBy: z.object({ id: z.string(), name: z.string(), email: z.string() }),
});
export type McpTokenDto = z.infer<typeof McpTokenDto>;

/** POST /mcp-admin/tokens response: the ONLY place raw token material ever appears. */
export const McpTokenCreateResponse = z.object({
  token: McpTokenDto,
  /** Shown once. The API stores only its hash and can never show it again. */
  plaintext: z.string(),
});
export type McpTokenCreateResponse = z.infer<typeof McpTokenCreateResponse>;

/**
 * GET /mcp-admin — what the settings tab renders: the env-derived kill-switch
 * state plus the token list. Feature flags come from env (read-only); the UI
 * must not pretend these are editable.
 */
export const McpSettingsDto = z.object({
  enabled: z.boolean(),
  runbookDispatchEnabled: z.boolean(),
  llmsTxtEnabled: z.boolean(),
  maxCallsPerMinute: z.number().int(),
  maxJsonBytes: z.number().int(),
  endpoint: z.string(),
  tokenCount: z.number().int(),
});
export type McpSettingsDto = z.infer<typeof McpSettingsDto>;
