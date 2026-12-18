import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  type AlertEventType,
  type AlertSeverity,
} from "@inv/shared";
import { signWebhook } from "../alerting/formatters/webhook.js";
import { env } from "../../env.js";
import type { EndpointSecret } from "./endpoint-secret.js";
import type { OutboundRule } from "../../lib/outbound-http.js";

/**
 * Building one outbound webhook request.
 *
 * THE POINT OF THIS FILE is that the event bus and the alert channels send
 * byte-identifiable traffic: the same `version: 1` envelope as
 * `formatters/webhook.ts`'s `defaultBody`, the same header names, and the same
 * signature formula `X-RackMap-Signature: sha256=HMAC(secret, ts + "." + body)`.
 * Signing is imported from the alerting formatter rather than reimplemented
 * here, so the two cannot drift into two different "RackMap signatures".
 *
 * Header casing: this module sends the casing in `@inv/shared` (`X-RackMap-*`).
 * HTTP header names are case-insensitive, and the alert channels use
 * `X-Rackmap-*`; receivers must not depend on the difference, and RackMap's own
 * inbound verification never does (Hono lowercases).
 *
 * The signature covers the timestamp and the raw body — nothing else — which is
 * what lets a receiver apply a timestamp window without trusting any other
 * header. It is not an identity claim, and it is not replay-proof beyond that
 * window (there is no nonce cache). See the trust model at the top of
 * packages/shared/src/schemas/webhooks.ts.
 */

/** The subset of an AlertEvent row (or a synthetic test event) the bus publishes. */
export interface WebhookEventView {
  id: number;
  type: AlertEventType;
  severity: AlertSeverity;
  action: "trigger" | "resolve" | "info";
  dedupKey: string | null;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  serverId: number | null;
  serviceId: number | null;
  heartbeatId: number | null;
  runbookRunId: number | null;
  createdAt: Date;
}

/** `payload.legacy` is an internal adapter stash for the legacy channel format. */
function publicPayload(e: WebhookEventView): Record<string, unknown> {
  const { legacy: _legacy, ...rest } = e.payload;
  return rest;
}

function eventObject(e: WebhookEventView) {
  return {
    id: e.id,
    type: e.type,
    severity: e.severity,
    action: e.action,
    dedupKey: e.dedupKey,
    title: e.title,
    summary: e.summary,
    serverId: e.serverId,
    serviceId: e.serviceId,
    heartbeatId: e.heartbeatId,
    runbookRunId: e.runbookRunId,
    createdAt: e.createdAt.toISOString(),
  };
}

/**
 * Stable, self-describing test payload. Deliberately contains nothing learned
 * from a real incident, and nothing secret: the operator is about to send it to
 * a URL, and a "test" should be safe to poke at for hours. `id` is 0 and the
 * type is `test` so a receiver can filter it out.
 */
export function testEvent(now: Date = new Date()): WebhookEventView {
  return {
    id: 0,
    type: "test",
    severity: "info",
    action: "info",
    dedupKey: "rackmap:webhook-test",
    title: "RackMap webhook test",
    summary:
      "This is a test delivery from RackMap. If you received it, the URL, the signing secret and the signature check all work.",
    payload: { test: true, signed: false },
    serverId: null,
    serviceId: null,
    heartbeatId: null,
    runbookRunId: null,
    createdAt: now,
  };
}

export interface BuildRequestInput {
  event: WebhookEventView;
  endpoint: { id: number; name: string };
  secret: EndpointSecret;
  /** Idempotency key sent as X-RackMap-Delivery; stable across retries of one row. */
  deliveryId: string;
  now: Date;
}

export interface BuiltRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  rule: OutboundRule;
  timeoutMs: number;
  maxResponseBytes: number;
}

/** The delivery body. Same envelope as the alert-channel default format. */
export function buildBody(input: BuildRequestInput): string {
  return JSON.stringify({
    version: 1,
    deliveryId: input.deliveryId,
    endpoint: { id: input.endpoint.id, name: input.endpoint.name },
    event: { ...eventObject(input.event), payload: publicPayload(input.event) },
  });
}

/**
 * Builds the request, or returns null when the endpoint has nothing to sign or
 * send beyond what the caller already knows. The URL and headers come from the
 * decrypted secret blob; reserved header names were stripped at save time and
 * are stripped again here, so a stored header can never overwrite the signature.
 */
export function buildRequest(input: BuildRequestInput): BuiltRequest {
  const { secret } = input;
  if (!secret.url) throw new Error("Endpoint has no URL");
  const body = buildBody(input);
  const ts = String(Math.floor(input.now.getTime() / 1000));
  const headers: Record<string, string> = {
    ...secret.headers,
    [WEBHOOK_EVENT_ID_HEADER]: input.event.type,
    [WEBHOOK_DELIVERY_HEADER]: input.deliveryId,
    [WEBHOOK_TIMESTAMP_HEADER]: ts,
  };
  // `payload.signed` is only ever set on the test payload, and it records whether
  // THIS delivery got a signature — so an operator sees the truth in the body too.
  if (secret.secret) headers[WEBHOOK_SIGNATURE_HEADER] = signWebhook(secret.secret, ts, body);
  return {
    url: secret.url,
    headers,
    body,
    // The generic-webhook rule: the ALERT_OUTBOUND_* policy, DNS-pinned, no
    // redirects, metadata/link-local always refused. Never "metrics".
    rule: "webhook",
    timeoutMs: env.WEBHOOK_OUTBOUND_TIMEOUT_MS,
    maxResponseBytes: env.WEBHOOK_RESPONSE_MAX_BYTES,
  };
}
