import type { Context } from "hono";

/**
 * Identify the calling session for vault purposes.
 *
 * Returns the raw Better Auth session cookie value, which vault.service.ts
 * hashes (sha256) before using it as a map key. There is deliberately no
 * placeholder value for "unknown": a constant fallback would hash to a fixed,
 * publicly derivable bucket shared by every request we could not attribute, so
 * any DEK ever stored under it would be usable by all of them. Callers get
 * null and must handle it (401 for an explicit vault operation; background
 * paths omit the argument and let vault.service.ts fall through to the system
 * session).
 *
 * The regex is intentionally unanchored so it also matches Better Auth's
 * `__Secure-better-auth.session_token` name on HTTPS deployments.
 */
export function getVaultSessionToken(c: Context): string | undefined {
  const cookies = c.req.header("cookie") || "";
  const match = cookies.match(/better-auth\.session_token=([^;]+)/);
  return match?.[1] || undefined;
}
