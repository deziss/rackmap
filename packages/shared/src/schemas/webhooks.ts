import { z } from "zod";
import { ALERT_EVENT_TYPES, ALERT_SEVERITIES } from "../constants.js";
import { AlertChannelFilters } from "./alert-channel.js";
import { QuietHours } from "./maintenance.js";

/**
 * T2-6 — inbound and outbound webhooks.
 *
 * ── The trust model, in one place ──────────────────────────────────────────
 * Read this before changing anything here; the same words are in
 * docs/CONFIGURATION.md and in services/webhooks/inbound.ts.
 *
 * OUTBOUND (endpoints): the URL is admin configuration, and the API POSTs to it
 * from inside the perimeter on a timer with nobody watching. That is a
 * request-forgery primitive unless guarded, so an endpoint URL never goes
 * anywhere except through `lib/outbound-http.ts` (every resolved address
 * checked, socket pinned to it, link-local/metadata ranges always refused,
 * redirects never followed, response capped). Nothing here loosens that guard.
 *
 * INBOUND (sources): the caller is anonymous, on the open internet.
 *  - The ingest token is a BEARER SECRET. Anyone holding it can post as that
 *    source. It is not an identity and it is not a user.
 *  - An HMAC signature proves only that the sender knows the source's signing
 *    secret. It proves nothing about who they are and — without a timestamp
 *    window — nothing about when the message was meant to arrive.
 *  - We verify `X-RackMap-Signature: sha256=HMAC(secret, ts + "." + rawBody)`
 *    over the RAW body and accept it only when the header timestamp is within
 *    WEBHOOK_INBOUND_MAX_SKEW_SECONDS of our clock. That bounds replay to that
 *    window. There is deliberately NO nonce/replay cache: a bounded window plus
 *    a per-source dedupe key is what can be implemented honestly, and the docs
 *    say exactly that instead of claiming replay-proof signatures.
 *  - A payload can never name an action, a server, or a runbook. The admin chose
 *    all three when wiring the source; a payload can only supply a VALUE for a
 *    path the admin already named. An inbound webhook can therefore only ever do
 *    what an admin explicitly wired it to do — and when that wiring includes a
 *    runbook, the runbook's own approval rules still apply (`webhookDispatchable`).
 *  - Rate limits and payload caps protect RackMap's database and the sender's
 *    own secrets from attackers and from honest-but-chatty integrations alike.
 */

// ─── Shared shapes ───────────────────────────────────────────────────────────

/**
 * A dotted path into a JSON payload: `labels.instance`, `host.name`,
 * `servers.0.ip`. Array indices are allowed because Alertmanager and Grafana
 * both send arrays. Deliberately strict: this string is admin config, but it is
 * then used to walk an untrusted object, so it can only ever be a plain property
 * path — no expressions, no prototype access (see readPayloadPath).
 */
export const PAYLOAD_PATH_PATTERN =
  /^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,63}(?:\.(?:[A-Za-z0-9_$][A-Za-z0-9_$-]{0,63}|\d+)){0,15}$/;

export const WebhookPayloadPath = z
  .string()
  .trim()
  .regex(PAYLOAD_PATH_PATTERN, "Use a dotted path like labels.instance (max 16 segments)");

/** The same header names the outbound formatter emits: one convention, both directions. */
export const WEBHOOK_SIGNATURE_HEADER = "X-RackMap-Signature";
export const WEBHOOK_TIMESTAMP_HEADER = "X-RackMap-Timestamp";
export const WEBHOOK_DELIVERY_HEADER = "X-RackMap-Delivery";
/** Optional caller-supplied idempotency key; the fallback dedupe key when no dedupePath is set. */
export const WEBHOOK_EVENT_ID_HEADER = "X-RackMap-Event-Id";

/** Outbound signing prefix, identical formula to the alert-channel webhook formatter. */
export const WEBHOOK_SIGNATURE_PREFIX = "sha256=";

export const WEBHOOK_DELIVERY_STATUSES = [
  "pending",
  "sending",
  "retrying",
  "succeeded",
  "failed",
  "expired",
  "suppressed",
] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export const WEBHOOK_INBOUND_OUTCOMES = ["accepted", "duplicate", "rejected"] as const;
export type WebhookInboundOutcome = (typeof WEBHOOK_INBOUND_OUTCOMES)[number];

export const WEBHOOK_INBOUND_REASONS = [
  "disabled",
  "no-signature",
  "bad-signature",
  "stale-timestamp",
  "too-large",
  "bad-payload",
  "rate-limited",
  "duplicate",
] as const;
export type WebhookInboundReason = (typeof WEBHOOK_INBOUND_REASONS)[number];

/** What an inbound POST was allowed to do. Fixed vocabulary — nothing extensible. */
export const WEBHOOK_ACTION_KINDS = [
  "record",
  "match_server",
  "note",
  "tag",
  "runbook_dispatch",
  "runbook_blocked",
] as const;
export type WebhookActionKind = (typeof WEBHOOK_ACTION_KINDS)[number];

/** How the payload's match value is looked up in the inventory. */
export const WEBHOOK_MATCH_FIELDS = ["none", "hostname", "ip", "domain"] as const;
export type WebhookMatchField = (typeof WEBHOOK_MATCH_FIELDS)[number];

/** Characters a note may contain. Control characters would let a payload forge log lines. */
export const WEBHOOK_NOTE_MAX_CHARS = 400;
/** How much of a note's tail remark.replace keeps. A remark is inventory data, not a log. */
export const WEBHOOK_NOTE_TAIL_CHARS = 2000;

// ─── Outbound: endpoints ─────────────────────────────────────────────────────

/** Bounded so a mistaken "retry forever" cannot turn an outage into a slow DoS. */
const MaxAttempts = z.coerce.number().int().min(1).max(8).default(4);

/** Secret material: write-only, never returned by a read. */
export const WebhookEndpointSecretInput = z.object({
  url: z.string().trim().min(8).max(2048),
  /** HMAC signing secret. Omit to send unsigned. */
  secret: z.string().trim().min(16).max(256).optional(),
  /** Extra static headers. Reserved X-RackMap-* names are dropped, never honoured. */
  headers: z.record(z.string().trim().min(1).max(64), z.string().max(512)).optional(),
});
export type WebhookEndpointSecretInput = z.infer<typeof WebhookEndpointSecretInput>;

export const WebhookEndpointCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  secret: WebhookEndpointSecretInput,
  /** Subscribed event types. Empty array means "everything". */
  events: z.array(z.enum(ALERT_EVENT_TYPES)).max(ALERT_EVENT_TYPES.length).default([]),
  filters: AlertChannelFilters.nullish(),
  enabled: z.boolean().optional(),
  maxAttempts: MaxAttempts.optional(),
});
export type WebhookEndpointCreateInput = z.infer<typeof WebhookEndpointCreateInput>;

export const WebhookEndpointUpdateInput = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(500).nullable().optional(),
    /** Omitted = keep the stored URL/secret/headers exactly as they are. */
    secret: WebhookEndpointSecretInput.optional(),
    events: z.array(z.enum(ALERT_EVENT_TYPES)).max(ALERT_EVENT_TYPES.length).optional(),
    filters: AlertChannelFilters.nullish(),
    enabled: z.boolean().optional(),
    maxAttempts: MaxAttempts.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Nothing to update" });
export type WebhookEndpointUpdateInput = z.infer<typeof WebhookEndpointUpdateInput>;

export const WebhookQuietHoursInput = z.object({
  quietHours: QuietHours.nullable(),
  quietTimezone: z.string().trim().min(1).max(64).default("UTC"),
});
export type WebhookQuietHoursInput = z.infer<typeof WebhookQuietHoursInput>;

export const WebhookDeliveryListQuery = z.object({
  status: z.enum(WEBHOOK_DELIVERY_STATUSES).optional(),
  kind: z.enum(["event", "test"]).optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type WebhookDeliveryListQuery = z.infer<typeof WebhookDeliveryListQuery>;

/** Read model. `urlHint` is the masked URL; the URL itself never leaves the API. */
export const WebhookEndpointDto = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  urlHint: z.string().nullable(),
  /** True when a signing secret is stored. The value itself is write-only. */
  hasSecret: z.boolean(),
  hasHeaders: z.boolean(),
  /** Empty = every event type (the UI shows "All events"). */
  events: z.array(z.enum(ALERT_EVENT_TYPES)),
  filters: AlertChannelFilters.nullable(),
  enabled: z.boolean(),
  maxAttempts: z.number().int(),
  quietHours: QuietHours.nullable(),
  quietTimezone: z.string(),
  consecutiveFailures: z.number().int(),
  lastSuccessAt: z.string().nullable(),
  lastFailureAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WebhookEndpointDto = z.infer<typeof WebhookEndpointDto>;

export const WebhookDeliveryDto = z.object({
  id: z.number().int(),
  endpointId: z.number().int(),
  kind: z.enum(["event", "test"]),
  alertEventId: z.number().int().nullable(),
  status: z.enum(WEBHOOK_DELIVERY_STATUSES),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  nextAttemptAt: z.string(),
  lastStatusCode: z.number().int().nullable(),
  lastLatencyMs: z.number().int().nullable(),
  /** Receiver body, sanitized and truncated; empty for receivers that answer nothing. */
  responseBody: z.string().nullable(),
  lastError: z.string().nullable(),
  sentAt: z.string().nullable(),
  createdAt: z.string(),
  event: z
    .object({
      type: z.enum(ALERT_EVENT_TYPES),
      severity: z.enum(ALERT_SEVERITIES),
      title: z.string(),
    })
    .nullable(),
});
export type WebhookDeliveryDto = z.infer<typeof WebhookDeliveryDto>;

export const WebhookEndpointListResponse = z.object({ items: z.array(WebhookEndpointDto) });
export type WebhookEndpointListResponse = z.infer<typeof WebhookEndpointListResponse>;

export const WebhookDeliveryListResponse = z.object({
  items: z.array(WebhookDeliveryDto),
  nextCursor: z.number().int().nullable(),
});
export type WebhookDeliveryListResponse = z.infer<typeof WebhookDeliveryListResponse>;

/** Result of a synchronous "Test" click. */
export const WebhookTestResult = z.object({
  ok: z.boolean(),
  statusCode: z.number().int().nullable(),
  latencyMs: z.number().int().nullable(),
  error: z.string().nullable(),
  deliveryId: z.number().int().nullable(),
});
export type WebhookTestResult = z.infer<typeof WebhookTestResult>;

// ─── Inbound: sources ────────────────────────────────────────────────────────

export const WebhookSourceCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  /** HMAC secret for body verification. Omit = the token alone authenticates. */
  secret: z.string().trim().min(16).max(256).optional(),
  enabled: z.boolean().optional(),
  /**
   * `true` refuses unsigned posts. It defaults to false only so an operator can
   * wire a sender that cannot sign; every doc and the UI say to turn it on.
   */
  requireSignature: z.boolean().optional(),
  matchField: z.enum(WEBHOOK_MATCH_FIELDS).default("none"),
  /** Path for the match value. Required when matchField != "none". */
  matchPath: WebhookPayloadPath.nullish(),
  /** Text APPENDED (never written over) to the matched server's remark. */
  noteTemplate: z.string().trim().min(1).max(500).nullish(),
  tagIds: z.array(z.number().int().positive()).max(20).default([]),
  /**
   * Runbook to dispatch. Setting this permits nothing on its own: the runbook
   * must separately carry `webhookDispatchable`, and its approval rules still
   * apply. See services/webhooks/inbound.ts.
   */
  runbookId: z.number().int().positive().nullish(),
  /** {runbookParamName: "dotted.payload.path"} — payload-sourced parameters. */
  runbookParams: z.record(z.string().trim().min(1).max(64), WebhookPayloadPath).optional(),
  dedupePath: WebhookPayloadPath.nullish(),
  /** Per-source override of WEBHOOK_INBOUND_MAX_BODY_BYTES (may only lower it). */
  maxBodyBytes: z.number().int().min(0).max(262_144).nullish(),
});
export type WebhookSourceCreateInput = z.infer<typeof WebhookSourceCreateInput>;

export const WebhookSourceUpdateInput = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(500).nullable().optional(),
    /** Omitted = keep. `null` = remove the signing secret. */
    secret: z.string().trim().min(16).max(256).nullable().optional(),
    enabled: z.boolean().optional(),
    requireSignature: z.boolean().optional(),
    matchField: z.enum(WEBHOOK_MATCH_FIELDS).optional(),
    matchPath: WebhookPayloadPath.nullish(),
    noteTemplate: z.string().trim().min(1).max(500).nullish(),
    tagIds: z.array(z.number().int().positive()).max(20).optional(),
    runbookId: z.number().int().positive().nullish(),
    runbookParams: z.record(z.string().trim().min(1).max(64), WebhookPayloadPath).optional(),
    dedupePath: WebhookPayloadPath.nullish(),
    maxBodyBytes: z.number().int().min(0).max(262_144).nullish(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Nothing to update" });
export type WebhookSourceUpdateInput = z.infer<typeof WebhookSourceUpdateInput>;

/** Read model. Carries no token and no HMAC secret — only their masked hints. */
export const WebhookSourceDto = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  tokenPrefix: z.string().nullable(),
  hasSecret: z.boolean(),
  secretHint: z.string().nullable(),
  enabled: z.boolean(),
  requireSignature: z.boolean(),
  matchField: z.enum(WEBHOOK_MATCH_FIELDS),
  matchPath: z.string().nullable(),
  noteTemplate: z.string().nullable(),
  tagIds: z.array(z.number().int()),
  /** Names resolved server-side, for the admin editor only. */
  tagNames: z.array(z.string()),
  runbookId: z.number().int().nullable(),
  runbookName: z.string().nullable(),
  /** Whether that runbook is admin-marked webhook-dispatchable right now. */
  runbookDispatchable: z.boolean(),
  runbookRequiresApproval: z.boolean(),
  runbookParams: z.record(z.string(), z.string()),
  dedupePath: z.string().nullable(),
  maxBodyBytes: z.number().int().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Populated on create/rotate only: the ingest path, shown once. */
  ingestPath: z.string().nullable(),
});
export type WebhookSourceDto = z.infer<typeof WebhookSourceDto>;

export const WebhookSourceListResponse = z.object({ items: z.array(WebhookSourceDto) });
export type WebhookSourceListResponse = z.infer<typeof WebhookSourceListResponse>;

export const WebhookInboundListQuery = z.object({
  outcome: z.enum(WEBHOOK_INBOUND_OUTCOMES).optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type WebhookInboundListQuery = z.infer<typeof WebhookInboundListQuery>;

export const WebhookInboundAttemptDto = z.object({
  id: z.number().int(),
  kind: z.enum(WEBHOOK_ACTION_KINDS),
  ok: z.boolean(),
  detail: z.string().nullable(),
  serverId: z.number().int().nullable(),
  runbookRunId: z.number().int().nullable(),
  createdAt: z.string(),
});
export type WebhookInboundAttemptDto = z.infer<typeof WebhookInboundAttemptDto>;

export const WebhookInboundDto = z.object({
  id: z.number().int(),
  sourceId: z.number().int(),
  outcome: z.enum(WEBHOOK_INBOUND_OUTCOMES),
  reason: z.string().nullable(),
  statusCode: z.number().int(),
  contentType: z.string().nullable(),
  contentLength: z.number().int().nullable(),
  bodyTruncated: z.boolean(),
  rawBody: z.string().nullable(),
  headers: z.record(z.string(), z.string()),
  remoteIp: z.string().nullable(),
  userAgent: z.string().nullable(),
  deliveryId: z.string().nullable(),
  matchedServerId: z.number().int().nullable(),
  actions: z.array(z.enum(WEBHOOK_ACTION_KINDS)),
  runbookRunId: z.number().int().nullable(),
  /** How long the request took, for "is my ingest slow?" without a stopwatch. */
  latencyMs: z.number().int().nullable(),
  createdAt: z.string(),
  attempts: z.array(WebhookInboundAttemptDto).optional(),
});
export type WebhookInboundDto = z.infer<typeof WebhookInboundDto>;

export const WebhookInboundListResponse = z.object({
  items: z.array(WebhookInboundDto),
  nextCursor: z.number().int().nullable(),
});
export type WebhookInboundListResponse = z.infer<typeof WebhookInboundListResponse>;

/**
 * Admin wiring validation shared by create and update, so the API cannot accept
 * a configuration that silently does nothing ("note set but nothing to match on"
 * is the easy mistake). Returns human-readable strings; empty array = fine.
 */
export function webhookSourceWiringIssues(input: {
  matchField?: WebhookMatchField;
  matchPath?: string | null;
  noteTemplate?: string | null;
  tagIds?: number[];
}): string[] {
  const issues: string[] = [];
  const field = input.matchField ?? "none";
  if (field !== "none" && !input.matchPath) {
    issues.push(`matchPath is required when matching by ${field}`);
  }
  if (field === "none" && input.matchPath) {
    issues.push('matchPath is set but matchField is "none", so no matching will ever happen');
  }
  if ((input.noteTemplate || input.tagIds?.length) && field === "none") {
    issues.push('A note or tag needs matchField to be something other than "none"');
  }
  return issues;
}
