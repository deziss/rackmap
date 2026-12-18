import { decryptSecretDetailed, encryptSecret } from "../../lib/crypto.js";
import type { WebhookEndpointSecretInput } from "@inv/shared";

/**
 * Endpoint secret material at rest: one v3 `encryptSecret` blob of a small JSON
 * object, exactly like an alert channel's (services/alerting/channel-secret.ts).
 *
 * v3, never the vault v2: deliveries are sent by the background dispatcher,
 * which has no request and so no operator vault session. A v2 blob would stop
 * decrypting the moment the system vault session locked and every webhook would
 * silently fail. APP_ENCRYPTION_KEY is mandatory at boot, so v3 always opens.
 *
 * The URL lives INSIDE the encrypted blob rather than in a plain column: a
 * webhook URL routinely carries a credential in its path (`/hooks/ab12CD…`), so
 * treating it as public inventory data would leak that into every backup,
 * export and `SELECT *`. Reads only ever see `urlHint`.
 */

/** What was stored has the same shape as the write-only input. */
export type EndpointSecret = Partial<WebhookEndpointSecretInput>;

/** Header names this system owns. A stored custom header may never impersonate them. */
const RESERVED_HEADERS = new Set([
  "x-rackmap-signature",
  "x-rackmap-timestamp",
  "x-rackmap-delivery",
  "x-rackmap-event",
  "x-rackmap-event-id",
  "content-type",
  "content-length",
  "host",
  "authorization",
]);

/** Drops reserved names (and case-insensitive duplicates) so a header cannot override the signature. */
export function stripReservedHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const seen = new Set<string>();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (RESERVED_HEADERS.has(lk) || seen.has(lk)) continue;
    seen.add(lk);
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sealEndpointSecret(input: EndpointSecret): string {
  const clean: EndpointSecret = { url: input.url };
  if (input.secret) clean.secret = input.secret;
  const headers = stripReservedHeaders(input.headers);
  if (headers) clean.headers = headers;
  return encryptSecret(JSON.stringify(clean));
}

export type OpenEndpointSecret = { ok: true; secret: EndpointSecret } | { ok: false; reason: string };

export function openEndpointSecret(secretEnc: string | null): OpenEndpointSecret {
  if (!secretEnc) return { ok: false, reason: "Endpoint has no URL configured — edit it and save the URL" };
  const res = decryptSecretDetailed(secretEnc);
  if (!res.ok) {
    return {
      ok: false,
      reason:
        res.reason === "decryption-failed"
          ? "Endpoint secret does not decrypt (was APP_ENCRYPTION_KEY changed?) — re-enter the URL and secret"
          : "Endpoint secret is in an unsupported format — re-enter it",
    };
  }
  try {
    const parsed = JSON.parse(res.plaintext) as EndpointSecret;
    if (!parsed || typeof parsed !== "object" || typeof parsed.url !== "string" || !parsed.url) {
      return { ok: false, reason: "Endpoint secret is corrupt — re-enter the URL" };
    }
    return { ok: true, secret: parsed };
  } catch {
    return { ok: false, reason: "Endpoint secret is corrupt — re-enter it" };
  }
}

/**
 * Masked, display-safe form of the URL: host plus the last 4 characters of the
 * last path segment. Enough to tell two endpoints apart in a list, never enough
 * to POST to. Query strings are dropped entirely — they are where tokens hide.
 */
export function urlHint(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.replace(/\/+$/, "").split("/").pop() ?? "";
    const tail = seg.length <= 4 ? seg : seg.slice(-4);
    const path = u.pathname && u.pathname !== "/" ? `/…/${tail}` : "";
    return `${u.host}${path}`;
  } catch {
    return "…";
  }
}
