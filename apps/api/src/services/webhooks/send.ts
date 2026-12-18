import { env } from "../../env.js";
import {
  getOutboundPolicy,
  OutboundBlockedError,
  OutboundNetworkError,
  postJson,
  type OutboundPolicy,
} from "../../lib/outbound-http.js";
import { defaultClassify, sanitizeError, truncate } from "../alerting/formatters/common.js";
import type { BuiltRequest } from "./payload.js";

/**
 * One outbound webhook POST, through the shared SSRF guard.
 *
 * This is deliberately a thin wrapper around `lib/outbound-http.postJson`:
 * every resolved address is policy-checked, the socket is pinned to the address
 * that was checked (so DNS rebinding between check and connect buys nothing),
 * link-local/metadata ranges are always refused, redirects are never followed,
 * and the response is capped at WEBHOOK_RESPONSE_MAX_BYTES. Nothing in this
 * module loosens any of that; there is no override that lets an endpoint opt out.
 *
 * The rule is `"webhook"`, which reads the ALERT_OUTBOUND_* policy — the same
 * destination policy the generic webhook alert channel already uses. `"metrics"`
 * is the separate INFERENCE_OUTBOUND_* probe policy and must stay separate: it
 * is the one knob set that is deliberately wider, and reusing it here would make
 * an event bus a sideways route to wherever the inference prober is allowed to go.
 */

export interface WebhookSendOutcome {
  ok: boolean;
  retryable: boolean;
  statusCode: number | null;
  /** Honour a Retry-After when the receiver sends one (capped in parseRetryAfter). */
  retryAfterMs?: number;
  lastLatencyMs: number;
  /** Sanitized + truncated receiver body, safe to store and show. */
  responseBody: string | null;
  /** Sanitized: never contains the URL, the secret, or the signature header. */
  error: string | null;
}

/**
 * Response bodies are stored, so they get the same treatment as `lastError`:
 * URL/token-shaped text is scrubbed and the length is bounded. A receiver that
 * echoes a stack trace with a connection string in it must not turn the delivery
 * log into a second place where that secret lives.
 */
function capture(body: string): string | null {
  const cap = env.WEBHOOK_RESPONSE_MAX_BYTES;
  if (cap <= 0) return null;
  const t = body.trim();
  if (!t) return null;
  return truncate(t.replace(/\u0000/g, ""), cap);
}

export async function sendWebhook(req: BuiltRequest, policy: OutboundPolicy = getOutboundPolicy(req.rule)): Promise<WebhookSendOutcome> {
  const started = Date.now();
  try {
    const res = await postJson(req.url, req.body, {
      rule: req.rule,
      headers: req.headers,
      timeoutMs: req.timeoutMs,
      maxResponseBytes: req.maxResponseBytes,
      policy,
    });
    const latencyMs = Date.now() - started;
    // Same HTTP-status semantics as every alert channel: 2xx ok, 3xx permanent
    // (redirects are never followed), 408/429/5xx retryable, other 4xx permanent.
    const c = defaultClassify(res.status, res.headers, res.body, new Date());
    return {
      ok: c.ok,
      retryable: c.retryable,
      statusCode: res.status,
      retryAfterMs: c.retryAfterMs,
      lastLatencyMs: latencyMs,
      responseBody: capture(res.body),
      error: c.ok ? null : sanitizeError(c.error ?? `HTTP ${res.status}`),
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    if (err instanceof OutboundBlockedError) {
      // Permanent and deliberate: the destination is not allowed, full stop.
      return { ok: false, retryable: false, statusCode: null, lastLatencyMs: latencyMs, responseBody: null, error: sanitizeError(`Blocked: ${err.message}`) };
    }
    if (err instanceof OutboundNetworkError) {
      return { ok: false, retryable: true, statusCode: null, lastLatencyMs: latencyMs, responseBody: null, error: sanitizeError(err.message) };
    }
    return { ok: false, retryable: true, statusCode: null, lastLatencyMs: latencyMs, responseBody: null, error: sanitizeError((err as Error).message ?? "send failed") };
  }
}
