import pLimit from "p-limit";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { INSTANCE_ID, withJobLock } from "../job-lock.service.js";
import { OUTBOUND_DNS_TIMEOUT_MS, getOutboundPolicy, type OutboundPolicy } from "../../lib/outbound-http.js";
import { backoffDelay, BACKOFF_MS } from "../alerting/dispatcher.js";
import { sanitizeError } from "../alerting/formatters/common.js";
import { applyQuietHours } from "../maintenance/store.js";
import { parseQuietHours } from "../maintenance/quiet-hours.js";
import { toFormatEvent } from "../alerting/send.js";
import type { AlertEvent } from "@prisma/client";
import { openEndpointSecret } from "./endpoint-secret.js";
import { buildRequest, type WebhookEventView } from "./payload.js";
import { sendWebhook } from "./send.js";
import { recordEndpointHealth } from "./endpoint.service.js";

/**
 * Webhook outbox dispatcher: sends WebhookDelivery rows, from any replica.
 *
 * This is the alert dispatcher's design (services/alerting/dispatcher.ts)
 * applied to a second outbox, on purpose — the claiming protocol, the lease
 * arithmetic, the backoff table and the token bucket all behave the same way, so
 * one mental model covers both and both were written against the same failure
 * modes. In short:
 *
 *  - Claiming is per row, lazy and optimistic. A worker about to send row `d`
 *    issues
 *      UPDATE webhook_delivery SET status='sending', lockedBy=me, lockedUntil=now+lease
 *       WHERE id=? AND status=<what I saw> AND nextAttemptAt<=now [AND lockedUntil=<what I saw>]
 *    and sends only if that touched exactly one row. Two replicas racing for a
 *    row serialize on its row lock; the loser's predicate no longer matches.
 *    Claiming at send time (not at batch-read time) is what keeps a full batch's
 *    tail from having an already-expired lease.
 *  - Every write after the claim is conditional on still holding it
 *    (`lockedBy=me AND status='sending'`), so a replica whose lease was taken
 *    over cannot clobber the new holder's result.
 *  - A replica that dies mid-send leaves `sending` with an expired lockedUntil,
 *    which makes the row claimable again: at-least-once, and the receiver can
 *    drop the duplicate using X-RackMap-Delivery, which is stable per row.
 *  - Retries: the shared [0, 30s, 2m, 10m, 30m, 2h] table with ±20% jitter, never
 *    sooner than a Retry-After. `attempts >= endpoint.maxAttempts` becomes
 *    `failed`, so one dead receiver cannot occupy the bus forever.
 *  - A per-endpoint token bucket (WEBHOOK_RATE_LIMIT_PER_MINUTE) spreads a
 *    fleet-wide outage out instead of arriving as a burst. Deferral is not an
 *    attempt: it costs no budget and does not age the row toward `failed`.
 *  - Quiet hours are re-read per attempt and DEFER the row rather than drop it,
 *    exactly like a channel's; WEBHOOK_MAX_EVENT_AGE_MS bounds how long
 *    "deferred" can mean.
 *
 * What is NOT re-decided here: maintenance-window suppression is an emit-time
 * decision (bus.ts), the same as the channel path. A window that opens after a
 * row was queued does not retroactively silence it — re-checking at send time
 * would mean a window opening during a retry storm silently discards the events
 * that were already in flight, and "why did it stop mid-way?" is a worse question
 * to answer than "why did nothing go out at all?", which the delivery log
 * already answers.
 *
 * The loop is started from index.ts only (WEBHOOK_DISPATCH_ENABLED), never from
 * createApp(): tests call dispatchWebhookDue() directly with a fixed `now`.
 */

const MIN_CLAIM_MS = 60_000;
const CLAIM_MARGIN_MS = 30_000;
const BATCH_SIZE = 50;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * How long one claim holds a row: a worst-case send (DNS timeout, then the
 * request timeout) plus a margin for the surrounding DB round trips.
 */
export function webhookClaimLeaseMs(): number {
  return Math.max(MIN_CLAIM_MS, OUTBOUND_DNS_TIMEOUT_MS + env.WEBHOOK_OUTBOUND_TIMEOUT_MS + CLAIM_MARGIN_MS);
}

// Per-endpoint send budget. Deferral never counts as an attempt.
const buckets = new Map<number, { tokens: number; at: number }>();

function takeToken(endpointId: number, nowMs: number): number {
  const capacity = env.WEBHOOK_RATE_LIMIT_PER_MINUTE;
  const refillPerMs = capacity / 60_000;
  const b = buckets.get(endpointId) ?? { tokens: capacity, at: nowMs };
  b.tokens = Math.min(capacity, b.tokens + Math.max(0, nowMs - b.at) * refillPerMs);
  b.at = nowMs;
  buckets.set(endpointId, b);
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return 0;
  }
  return Math.ceil((1 - b.tokens) / refillPerMs);
}

/** Test-only: forget every per-endpoint send budget. */
export function resetWebhookRateBuckets(): void {
  buckets.clear();
}

export interface WebhookDispatchOptions {
  holder?: string;
  now?: Date;
  limit?: number;
  /** Outbound policy override (tests point this at 127.0.0.1). */
  policy?: OutboundPolicy;
  /** Claim-lease override (tests use a short one). */
  leaseMs?: number;
}

export interface WebhookDispatchResult {
  claimed: number;
  succeeded: number;
  retrying: number;
  failed: number;
  deferred: number;
  expired: number;
  suppressed: number;
}

type Outcome = "succeeded" | "retrying" | "failed" | "deferred" | "expired" | "suppressed" | "lost";

/** Claim due deliveries and send them. Safe to run concurrently on every replica. */
export async function dispatchWebhookDue(opts: WebhookDispatchOptions = {}): Promise<WebhookDispatchResult> {
  const holder = opts.holder ?? INSTANCE_ID;
  // Tests pin `now`; otherwise each row reads the clock when its turn comes.
  const clock = () => opts.now ?? new Date();
  const leaseMs = opts.leaseMs ?? webhookClaimLeaseMs();
  const now = clock();
  const result: WebhookDispatchResult = { claimed: 0, succeeded: 0, retrying: 0, failed: 0, deferred: 0, expired: 0, suppressed: 0 };

  const due = await prisma.webhookDelivery.findMany({
    where: {
      nextAttemptAt: { lte: now },
      OR: [{ status: { in: ["pending", "retrying"] } }, { status: "sending", lockedUntil: { lt: now } }],
    },
    select: { id: true, status: true, lockedUntil: true },
    orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
    take: opts.limit ?? BATCH_SIZE,
  });

  const limit = pLimit(env.WEBHOOK_SEND_CONCURRENCY);
  const outcomes = await Promise.all(
    due.map((d) =>
      limit(async (): Promise<Outcome> => {
        // Claim only now that a worker is free: `d` may be stale, and the predicate re-checks it.
        const at = clock();
        const { count } = await prisma.webhookDelivery.updateMany({
          where: {
            id: d.id,
            status: d.status,
            nextAttemptAt: { lte: at },
            ...(d.status === "sending" ? { lockedUntil: d.lockedUntil } : {}),
          },
          // Wall clock, not `at`: the lease has to cover the real send even when a test pins `now`.
          data: { status: "sending", lockedBy: holder, lockedUntil: new Date(Date.now() + leaseMs) },
        });
        if (count !== 1) return "lost";
        result.claimed += 1;
        return deliverClaimed(d.id, holder, at, opts.policy);
      }),
    ),
  );
  for (const o of outcomes) if (o !== "lost") result[o] += 1;
  return result;
}

async function deliverClaimed(id: number, holder: string, now: Date, policyOverride?: OutboundPolicy): Promise<Outcome> {
  const d = await prisma.webhookDelivery.findUnique({
    where: { id },
    include: { endpoint: true },
  });
  if (!d || d.lockedBy !== holder || d.status !== "sending") return "lost";
  // `alertEventId` is intentionally NOT a relation (see schema.prisma: event
  // pruning must not erase the delivery log), so the event is read by id here.
  const event = d.alertEventId ? await prisma.alertEvent.findUnique({ where: { id: d.alertEventId } }) : null;

  const finalize = async (data: Record<string, unknown>) => {
    const { count } = await prisma.webhookDelivery.updateMany({
      where: { id, lockedBy: holder, status: "sending" },
      data: { ...data, lockedBy: null, lockedUntil: null },
    });
    if (count !== 1) {
      // The lease ran out mid-delivery and another replica took the row over; its result stands.
      console.warn(`[webhooks] delivery ${id}: lease lost before recording "${String(data.status)}"; another replica owns it now`);
    }
    return count === 1;
  };

  const ep = d.endpoint;
  try {
    // An endpoint can be deleted between queue and send; the row cascades away,
    // so this is the "someone else got here first" case rather than a real state.
    if (!ep) {
      await finalize({ status: "failed", lastError: "Endpoint no longer exists" });
      return "failed";
    }
    if (!ep.enabled) {
      await finalize({ status: "suppressed", lastError: "Endpoint is disabled" });
      return "suppressed";
    }

    const ageLimit = env.WEBHOOK_MAX_EVENT_AGE_MS;
    const born = event?.createdAt ?? d.createdAt;
    if (d.kind === "event" && now.getTime() - born.getTime() > ageLimit) {
      await finalize({ status: "expired", lastError: "Event is older than WEBHOOK_MAX_EVENT_AGE_MS; not sent" });
      return "expired";
    }

    // Per-endpoint quiet hours DEFER the row (never drop it) and are re-read here
    // so an edit takes effect on the next attempt.
    const quiet = applyQuietHours(parseQuietHours(ep.quietHours), ep.quietTimezone, now);
    if (!quiet.send) {
      await finalize({
        status: d.attempts > 0 ? "retrying" : "pending",
        nextAttemptAt: quiet.nextAttemptAt,
        lastError: quiet.reason,
      });
      return "deferred";
    }

    const opened = openEndpointSecret(ep.secretEnc);
    if (!opened.ok) {
      await finalize({ status: "failed", attempts: d.attempts + 1, lastError: opened.reason });
      await recordEndpointHealth(ep.id, false, opened.reason);
      return "failed";
    }

    const wait = takeToken(ep.id, now.getTime());
    if (wait > 0) {
      await finalize({ status: d.attempts > 0 ? "retrying" : "pending", nextAttemptAt: new Date(now.getTime() + wait) });
      return "deferred";
    }

    const body = viewForDelivery(d.kind, d.testPayload, event);
    if (!body) {
      await finalize({
        status: "failed",
        attempts: d.attempts + 1,
        // Normal on a long-lived install: the event was pruned before this row was.
        lastError: "The alert event this delivery referenced is no longer retained; nothing to send",
      });
      return "failed";
    }

    let req;
    try {
      req = buildRequest({
        event: body,
        endpoint: { id: ep.id, name: ep.name },
        // The inline test body wins over the endpoint's own test payload, so a
        // re-sent test reproduces exactly what the operator saw.
        secret: opened.secret,
        deliveryId: String(d.id),
        now,
      });
    } catch (err) {
      const msg = sanitizeError(`Could not build the request: ${(err as Error).message}`);
      await finalize({ status: "failed", attempts: d.attempts + 1, lastError: msg });
      await recordEndpointHealth(ep.id, false, msg);
      return "failed";
    }

    const policy = policyOverride ?? getOutboundPolicy("webhook");
    const out = await sendWebhook(req, policy);
    const attempts = d.attempts + 1;

    if (out.ok) {
      await finalize({
        status: "succeeded",
        attempts,
        sentAt: new Date(),
        lastStatusCode: out.statusCode,
        lastLatencyMs: out.lastLatencyMs,
        responseBody: out.responseBody,
        lastError: null,
      });
      await recordEndpointHealth(ep.id, true, null);
      return "succeeded";
    }

    await recordEndpointHealth(ep.id, false, out.error);
    if (out.retryable && attempts < d.maxAttempts) {
      const delay = Math.max(backoffDelay(attempts), out.retryAfterMs ?? 0);
      await finalize({
        status: "retrying",
        attempts,
        nextAttemptAt: new Date(now.getTime() + delay),
        lastStatusCode: out.statusCode,
        lastLatencyMs: out.lastLatencyMs,
        responseBody: out.responseBody,
        lastError: out.error,
      });
      return "retrying";
    }
    await finalize({
      status: "failed",
      attempts,
      lastStatusCode: out.statusCode,
      lastLatencyMs: out.lastLatencyMs,
      responseBody: out.responseBody,
      lastError: out.error,
    });
    return "failed";
  } catch (err) {
    // Unexpected (a DB hiccup mid-delivery): release the claim for a later retry.
    console.error(`[webhooks] delivery ${id} crashed:`, (err as Error).message);
    await finalize({
      status: "retrying",
      nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[1]),
      lastError: sanitizeError((err as Error).message ?? "internal error"),
    }).catch(() => {});
    return "retrying";
  }
}

/**
 * The body for one delivery: the AlertEvent it came from, or the inline test
 * envelope for a `test` row. Kept separate from buildRequest so a test delivery
 * whose AlertEvent has since been pruned still sends something coherent.
 */
function viewForDelivery(kind: string, testPayload: unknown, event: AlertEvent | null): WebhookEventView | null {
  if (kind === "test") {
    // A `test` row is normally created, sent and finalised inside one request, so
    // this path only runs for a row abandoned by a crash. It sends the generic
    // test envelope rather than nothing, and never an invented incident.
    const p = (testPayload ?? null) as { title?: string; summary?: string; payload?: Record<string, unknown> } | null;
    return {
      id: 0,
      type: "test",
      severity: "info",
      action: "info",
      dedupKey: "rackmap:webhook-test",
      title: p?.title ?? "RackMap webhook test",
      summary: p?.summary ?? "",
      payload: p?.payload && typeof p.payload === "object" ? p.payload : { test: true, signed: false },
      serverId: null,
      serviceId: null,
      heartbeatId: null,
      runbookRunId: null,
      createdAt: new Date(),
    };
  }
  if (!event) {
    return null;
  }
  const f = toFormatEvent(event);
  return {
    id: f.id,
    type: f.type,
    severity: f.severity,
    action: f.action,
    dedupKey: f.dedupKey,
    title: f.title,
    summary: f.summary,
    payload: f.payload,
    serverId: f.serverId,
    serviceId: f.serviceId,
    heartbeatId: f.heartbeatId,
    runbookRunId: f.runbookRunId,
    createdAt: f.createdAt,
  };
}

/**
 * Deletes delivery rows older than WEBHOOK_DELIVERY_RETENTION_DAYS. Never
 * touches AlertEvents — those have their own retention and their own pruner, and
 * `alertEventId` is deliberately not a foreign key so that pruning events does
 * not erase the answer to "what did we send last month?".
 */
export async function pruneWebhookLog(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - env.WEBHOOK_DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const { count } = await prisma.webhookDelivery.deleteMany({ where: { createdAt: { lt: cutoff } } });
  return count;
}

// ─── Loop ────────────────────────────────────────────────────────────────────

let started = false;
let running = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;

function schedule(ms: number) {
  if (!started) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tick(), ms);
  timer.unref?.();
}

async function tick() {
  if (!started) return;
  if (running) return schedule(env.WEBHOOK_DISPATCH_INTERVAL_MS);
  running = true;
  let more = false;
  try {
    const r = await dispatchWebhookDue();
    // A full batch means there is likely more waiting: go again right away.
    more = r.claimed >= BATCH_SIZE;
  } catch (err) {
    console.error("[webhooks] dispatch tick failed:", (err as Error).message);
  } finally {
    running = false;
    schedule(more ? 0 : env.WEBHOOK_DISPATCH_INTERVAL_MS);
  }
}

/** Nudge the loop after fan-out queued rows, so webhooks go out in ms, not at the next tick. */
export function kickWebhookDispatcher(): void {
  if (!started || running) return;
  schedule(25);
}

export function startWebhookDispatcher(): void {
  if (!env.WEBHOOK_DISPATCH_ENABLED || started) return;
  started = true;
  console.log(`[webhooks] dispatcher starting — interval ${env.WEBHOOK_DISPATCH_INTERVAL_MS}ms`);
  schedule(1_000);
  pruneTimer = setInterval(() => {
    void withJobLock("webhooks:prune", env.JOB_LOCK_TTL_MS, () => pruneWebhookLog())
      .then((r) => {
        if (r.acquired && r.result > 0) console.log(`[webhooks] pruned ${r.result} old delivery row(s)`);
      })
      .catch((err) => console.error("[webhooks] prune failed:", (err as Error).message));
  }, PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();
}

export function stopWebhookDispatcher(): void {
  started = false;
  if (timer) clearTimeout(timer);
  if (pruneTimer) clearInterval(pruneTimer);
  timer = null;
  pruneTimer = null;
}
