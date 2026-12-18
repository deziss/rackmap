import { randomBytes } from "node:crypto";
import { prisma } from "../../db.js";
import { validationError, notFound } from "../../lib/errors.js";
import {
  assertAllowedOutboundUrl,
  getOutboundPolicy,
  OutboundBlockedError,
  OutboundNetworkError,
} from "../../lib/outbound-http.js";
import { sanitizeError } from "../alerting/formatters/common.js";
import { encryptSecret } from "../../lib/crypto.js";
import { Prisma } from "@prisma/client";
import type { AlertEvent } from "@prisma/client";
import type {
  WebhookDeliveryDto,
  WebhookDeliveryListQuery,
  WebhookDeliveryListResponse,
  WebhookEndpointCreateInput,
  WebhookEndpointDto,
  WebhookEndpointUpdateInput,
  WebhookQuietHoursInput,
  WebhookTestResult,
} from "@inv/shared";
import { openEndpointSecret, sealEndpointSecret, urlHint } from "./endpoint-secret.js";
import { buildRequest, testEvent } from "./payload.js";
import { sendWebhook } from "./send.js";

/**
 * Outbound endpoint CRUD and the delivery-log read model.
 *
 * Two rules worth stating, because both are load-bearing for the security
 * posture rather than tidiness:
 *
 * 1. A URL is policy-checked WHEN SAVED, not only when sent. `checkOutboundUrl`
 *    runs over the raw URL and `assertAllowedOutboundUrl` also resolves DNS and
 *    checks every address, so an admin who points an endpoint at
 *    169.254.169.254 is told so in the request that did it, rather than
 *    discovering it in a delivery log a week later. Send time re-checks anyway
 *    (DNS and the allowlist both change), and a save that fails the check is
 *    refused with a 400 — never downgraded to a warning, because this is an
 *    SSRF primitive with an unattended sender behind it.
 *
 * 2. No read ever returns the URL, the signing secret or the custom headers.
 *    `urlHint`, `hasSecret` and `hasHeaders` are all that escape, and an update
 *    without a `secret` object keeps the stored material byte-for-byte.
 */

const endpointSelect = {
  id: true,
  name: true,
  description: true,
  urlHint: true,
  hasSecret: true,
  secretEnc: true,
  events: true,
  filters: true,
  enabled: true,
  quietHours: true,
  quietTimezone: true,
  maxAttempts: true,
  consecutiveFailures: true,
  lastSuccessAt: true,
  lastFailureAt: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.WebhookEndpointSelect;

type EndpointRow = Prisma.WebhookEndpointGetPayload<{ select: typeof endpointSelect }>;

export const WEBHOOK_ENDPOINT_SELECT = endpointSelect;

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export function toEndpointDto(row: EndpointRow): WebhookEndpointDto {
  const opened = openEndpointSecret(row.secretEnc);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    urlHint: row.urlHint,
    hasSecret: row.hasSecret,
    hasHeaders: !!(opened.ok && opened.secret.headers && Object.keys(opened.secret.headers).length > 0),
    events: row.events as WebhookEndpointDto["events"],
    filters: (row.filters ?? null) as WebhookEndpointDto["filters"],
    enabled: row.enabled,
    maxAttempts: row.maxAttempts,
    quietHours: (row.quietHours ?? null) as WebhookEndpointDto["quietHours"],
    quietTimezone: row.quietTimezone,
    consecutiveFailures: row.consecutiveFailures,
    lastSuccessAt: iso(row.lastSuccessAt),
    lastFailureAt: iso(row.lastFailureAt),
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Refuses a URL the outbound guard would refuse at send time. The guard's own
 * message never echoes the URL, so it is safe to show to the person who typed it.
 */
async function assertUrlSavable(url: string): Promise<void> {
  try {
    await assertAllowedOutboundUrl(url, "webhook", getOutboundPolicy("webhook"));
  } catch (err) {
    if (err instanceof OutboundBlockedError || err instanceof OutboundNetworkError) {
      throw validationError(`That URL is not allowed as a webhook destination: ${err.message}`);
    }
    throw err;
  }
}

export async function createEndpoint(input: WebhookEndpointCreateInput, actorId: string | null): Promise<WebhookEndpointDto> {
  await assertUrlSavable(input.secret.url);
  const row = await prisma.webhookEndpoint.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      secretEnc: sealEndpointSecret(input.secret),
      urlHint: urlHint(input.secret.url),
      hasSecret: !!input.secret.secret,
      events: input.events,
      filters: (input.filters ?? undefined) as object | undefined,
      enabled: input.enabled ?? true,
      maxAttempts: input.maxAttempts ?? 4,
      createdById: actorId,
    },
    select: endpointSelect,
  });
  return toEndpointDto(row);
}

export interface EndpointUpdateResult {
  dto: WebhookEndpointDto;
  urlChanged: boolean;
  secretChanged: boolean;
}

export async function updateEndpoint(id: number, input: WebhookEndpointUpdateInput): Promise<EndpointUpdateResult> {
  const before = await prisma.webhookEndpoint.findUnique({ where: { id }, select: endpointSelect });
  if (!before) throw notFound("Webhook endpoint");

  const data: Prisma.WebhookEndpointUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description;
  if (input.events !== undefined) data.events = input.events;
  if (input.filters !== undefined) data.filters = input.filters === null ? Prisma.DbNull : ((input.filters ?? undefined) as object | undefined);
  if (input.enabled !== undefined) data.enabled = input.enabled;
  if (input.maxAttempts !== undefined) data.maxAttempts = input.maxAttempts;

  let urlChanged = false;
  let secretChanged = false;
  if (input.secret) {
    await assertUrlSavable(input.secret.url);
    const openedBefore = openEndpointSecret(before.secretEnc);
    // Compare plaintexts, not ciphertexts: every seal() uses a fresh IV, so two
    // identical secrets never produce the same blob. `urlChanged` drives the UI's
    // "re-test this" hint; `secretChanged` drives the audit diff, which must say
    // "the signing secret changed" without ever containing a secret.
    urlChanged = !openedBefore.ok || openedBefore.secret.url !== input.secret.url;
    secretChanged = !openedBefore.ok || openedBefore.secret.secret !== input.secret.secret;
    data.secretEnc = sealEndpointSecret(input.secret);
    data.urlHint = urlHint(input.secret.url);
    data.hasSecret = !!input.secret.secret;
  }

  const row = await prisma.webhookEndpoint.update({ where: { id }, data, select: endpointSelect });
  return { dto: toEndpointDto(row), urlChanged, secretChanged };
}

export async function setQuietHours(id: number, input: WebhookQuietHoursInput): Promise<WebhookEndpointDto> {
  const row = await prisma.webhookEndpoint
    .update({
      where: { id },
      data: { quietHours: input.quietHours === null ? Prisma.DbNull : ((input.quietHours ?? undefined) as object | undefined), quietTimezone: input.quietTimezone },
      select: endpointSelect,
    })
    .catch(() => {
      throw notFound("Webhook endpoint");
    });
  return toEndpointDto(row);
}

/**
 * What the audit trail records about an endpoint. Never the URL, secret or
 * headers — `urlHint` and the two booleans are all a reader of the audit log
 * needs, and audit rows are readable by anyone with `audit.read`.
 */
export function auditViewEndpoint(dto: WebhookEndpointDto): Record<string, unknown> {
  return {
    name: dto.name,
    urlHint: dto.urlHint,
    hasSecret: dto.hasSecret,
    hasHeaders: dto.hasHeaders,
    events: dto.events,
    enabled: dto.enabled,
    maxAttempts: dto.maxAttempts,
    filters: dto.filters,
  };
}

// ─── Delivery log ────────────────────────────────────────────────────────────

const deliverySelect = {
  id: true,
  endpointId: true,
  kind: true,
  alertEventId: true,
  status: true,
  attempts: true,
  maxAttempts: true,
  nextAttemptAt: true,
  lastStatusCode: true,
  lastLatencyMs: true,
  responseBody: true,
  lastError: true,
  sentAt: true,
  createdAt: true,
} satisfies Prisma.WebhookDeliverySelect;

type DeliveryRow = Prisma.WebhookDeliveryGetPayload<{ select: typeof deliverySelect }>;

export const WEBHOOK_DELIVERY_SELECT = deliverySelect;

/** Attaches the event summary without a relation, since alertEventId is not an FK. */
export async function toDeliveryDtos(rows: DeliveryRow[]): Promise<WebhookDeliveryDto[]> {
  const ids = [...new Set(rows.map((r) => r.alertEventId).filter((x): x is number => x !== null))];
  const events = ids.length
    ? await prisma.alertEvent.findMany({ where: { id: { in: ids } }, select: { id: true, type: true, severity: true, title: true } })
    : [];
  const byId = new Map<number, AlertEvent>(events.map((e) => [e.id, e as AlertEvent]));
  return rows.map((row) => {
    const ev = row.alertEventId ? byId.get(row.alertEventId) : undefined;
    return {
      id: row.id,
      endpointId: row.endpointId,
      kind: row.kind === "test" ? "test" : "event",
      alertEventId: row.alertEventId,
      status: row.status as WebhookDeliveryDto["status"],
      attempts: row.attempts,
      maxAttempts: row.maxAttempts,
      nextAttemptAt: row.nextAttemptAt.toISOString(),
      lastStatusCode: row.lastStatusCode,
      lastLatencyMs: row.lastLatencyMs,
      responseBody: row.responseBody,
      lastError: row.lastError,
      sentAt: iso(row.sentAt),
      createdAt: row.createdAt.toISOString(),
      // null for a `test` delivery, and also for an event delivery whose event
      // row has since been pruned — which is exactly why the FK is absent.
      event: ev ? ({ type: ev.type, severity: ev.severity, title: ev.title } as NonNullable<WebhookDeliveryDto["event"]>) : null,
    };
  });
}

/** Keyset (cursor) paging: the delivery log is append-only and can be long. */
export async function listDeliveries(where: { endpointId?: number } & WebhookDeliveryListQuery): Promise<WebhookDeliveryListResponse> {
  const { endpointId, status, kind, cursor, limit } = where;
  const rows = await prisma.webhookDelivery.findMany({
    where: { ...(endpointId ? { endpointId } : {}), ...(status ? { status } : {}), ...(kind ? { kind } : {}) },
    orderBy: [{ id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: deliverySelect,
  });
  const page = rows.slice(0, limit);
  return { items: await toDeliveryDtos(page), nextCursor: rows.length > limit ? page[page.length - 1]!.id : null };
}

// ─── Test delivery ───────────────────────────────────────────────────────────

/** A fresh HMAC signing secret. 32 random bytes, base64url — like every other secret we mint. */
export function generateSigningSecret(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Rotates an endpoint's HMAC signing secret in place, keeping its URL and
 * custom headers. Returns the new secret — the ONLY time it is readable; a
 * rotation is also the recovery path when the old one leaked, since a webhook
 * endpoint cannot be "revealed" without also revealing the URL's path token.
 */
export async function rotateEndpointSecret(id: number): Promise<{ dto: WebhookEndpointDto; secret: string }> {
  const before = await prisma.webhookEndpoint.findUnique({ where: { id }, select: endpointSelect });
  if (!before) throw notFound("Webhook endpoint");
  const opened = openEndpointSecret(before.secretEnc);
  if (!opened.ok) throw validationError(opened.reason);
  const secret = generateSigningSecret();
  const row = await prisma.webhookEndpoint.update({
    where: { id },
    data: { secretEnc: sealEndpointSecret({ url: opened.secret.url, secret, headers: opened.secret.headers }), hasSecret: true },
    select: endpointSelect,
  });
  return { dto: toEndpointDto(row), secret };
}

/**
 * POSTs one stable test payload now and records the attempt. Never retried: the
 * operator is watching, and a retried "test" is indistinguishable from a bug.
 *
 * The payload is `testEvent()` — never a real incident — so clicking Test
 * against a third-party receiver cannot inject a fake outage into their system.
 * The row lands in the delivery log with kind="test" so "did it work?" stays
 * answerable after the browser tab is closed.
 */
export async function testEndpoint(id: number): Promise<WebhookTestResult> {
  const started = Date.now();
  const row = await prisma.webhookEndpoint.findUnique({ where: { id }, select: endpointSelect });
  if (!row) throw notFound("Webhook endpoint");
  const opened = openEndpointSecret(row.secretEnc);
  if (!opened.ok) throw validationError(opened.reason);

  const now = new Date();
  const ev = testEvent(now);
  const delivery = await prisma.webhookDelivery.create({
    data: {
      endpointId: id,
      kind: "test",
      status: "sending",
      maxAttempts: 1,
      // No lease to hand over: this row is created, sent and finalised in one request.
      lockedBy: "test",
      lockedUntil: new Date(now.getTime() + 60_000),
    },
    select: { id: true },
  });

  // `payload.signed` records whether THIS delivery carried a signature, so the
  // body the receiver logs tells the truth about the endpoint's configuration.
  const event = { ...ev, payload: { test: true, signed: !!opened.secret.secret, endpointId: id } };
  const req = buildRequest({
    event,
    endpoint: { id: row.id, name: row.name },
    secret: opened.secret,
    deliveryId: String(delivery.id),
    now,
  });

  const out = await sendWebhook(req);
  const latencyMs = Date.now() - started;
  await prisma.webhookDelivery.update({
    where: { id: delivery.id },
    data: {
      status: out.ok ? "succeeded" : "failed",
      attempts: 1,
      lockedBy: null,
      lockedUntil: null,
      nextAttemptAt: new Date(),
      lastStatusCode: out.statusCode,
      lastLatencyMs: latencyMs,
      responseBody: out.responseBody,
      lastError: out.ok ? null : out.error,
      sentAt: out.ok ? new Date() : null,
      testPayload: { title: event.title, summary: event.summary, payload: event.payload } as object,
    },
  });
  await recordEndpointHealth(id, out.ok, out.error);
  return { ok: out.ok, statusCode: out.statusCode, latencyMs, error: out.ok ? null : out.error, deliveryId: delivery.id };
}

/** Health for the "failing" badge. Endpoints are never auto-disabled. */
export async function recordEndpointHealth(endpointId: number, ok: boolean, error: string | null): Promise<void> {
  if (ok) {
    await prisma.webhookEndpoint.updateMany({
      where: { id: endpointId },
      data: { consecutiveFailures: 0, lastSuccessAt: new Date(), lastError: null },
    });
  } else {
    await prisma.webhookEndpoint.updateMany({
      where: { id: endpointId },
      data: { consecutiveFailures: { increment: 1 }, lastFailureAt: new Date(), lastError: sanitizeError(error ?? "failed", 1000) },
    });
  }
}

export async function endpointNameTaken(name: string, exceptId?: number): Promise<boolean> {
  const n = await prisma.webhookEndpoint.count({ where: { name, ...(exceptId ? { id: { not: exceptId } } : {}) } });
  return n > 0;
}
