import { apiFetch } from "./api";
import type { McpSettingsDto, McpTokenCreateInput, McpTokenCreateResponse, McpTokenDto } from "@inv/shared";

/**
 * MCP admin client (T4-MCP).
 *
 * The one rule this file cannot break: the plaintext token exists only in the
 * `McpTokenCreateResponse` of the create call. There is no reveal endpoint —
 * the API stores a sha256 hash — so the UI must capture it at creation time
 * and say plainly that closing the dialog loses it forever.
 */

export const mcpKeys = {
  all: ["mcp"] as const,
  settings: ["mcp", "settings"] as const,
  tokens: ["mcp", "tokens"] as const,
};

/** Env-derived feature flags + token count. Read-only: flags live in env, not the DB. */
export function fetchMcpSettings(): Promise<McpSettingsDto> {
  return apiFetch<McpSettingsDto>("/api/v1/mcp-admin");
}

export function fetchMcpTokens(): Promise<McpTokenDto[]> {
  return apiFetch<McpTokenDto[]>("/api/v1/mcp-admin/tokens");
}

/** Returns the plaintext exactly once. Store it in component state, nowhere else. */
export function createMcpToken(input: McpTokenCreateInput): Promise<McpTokenCreateResponse> {
  return apiFetch<McpTokenCreateResponse>("/api/v1/mcp-admin/tokens", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Soft revoke: audit rows keep naming the credential that produced them. */
export function revokeMcpToken(id: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(`/api/v1/mcp-admin/tokens/${id}`, { method: "DELETE" });
}
