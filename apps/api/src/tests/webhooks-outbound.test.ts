import crypto from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../db.js";
import { Prisma } from "@prisma/client";
import { env } from "../env.js";
import { emitAlert } from "../services/alerting/emit.js";
import { backoffDelay } from "../services/alerting/dispatcher.js";
import {
  dispatchWebhookDue,
  pruneWebhookLog,
  resetWebhookRateBuckets,
  webhookClaimLeaseMs,
} from "../services/webhooks/dispatcher.js";
import { openEndpointSecret, sealEndpointSecret, urlHint } from "../services/webhooks/endpoint-secret.js";
import { generateSigningSecret } from "../services/webhooks/endpoint.service.js";
import { testEvent } from "../services/webhooks/payload.js";
import {
  LOCAL_POLICY,
  insertChannel,
  resetAlerts,
  restoreLicense,
  setLicenseTier,
  startReceiver,
  type Receiver,
} from "./alert-test-utils.js";
import { materializeOccurrences } from "../services/maintenance/windows.service.js";
import { invalidateCoverageCache } from "../services/maintenance/store.js";
import { truncate } from "../services/alerting/formatters/common.js";

/**
 * The outbound event bus: the fan-out in `services/webhooks/bus.ts` and the
 * delivery state machine in `services/webhooks/dispatcher.ts`, driven through the
 * REAL emission point (`emitAlert`) against a real local receiver, with an
 * explicit clock wherever timing is being asserted.
 *
 * Pinned down here, roughly in order of how much it would hurt to get wrong:
 *  - the signature is verifiable by a third party and covers timestamp + body,
 *  - a maintenance window suppresses a webhook delivery for the SAME reason the
 *    alert channel gets (one rule, two consumers),
 *  - the suppression semantics chosen in services/webhooks/suppression.ts:
 *    emit-time decision, `resolve` never suppressed, `escalation` passes through,
 *    a window opened after queueing does not retroactively silence a row,
 *  - retries are bounded by the endpoint's maxAttempts and back off on the shared
 *    table; Retry-After wins when longer; a permanent 4xx is not retried;
 *    a rate-limit or quiet-hours deferral costs no attempt,
 *  - a subscription/filter mismatch creates no delivery row at all, and so does a
 *    disabled endpoint (fan-out selects enabled only),
 *  - the receiver's response body is capped and sanitized before it is stored,
 *  - the URL and signing secret are encrypted at rest; only `urlHint` is readable.
 *
 * Deliveries are dispatched with an explicit `policy: LOCAL_POLICY`, which is
 * what lets an endpoint URL be 127.0.0.1. The process-wide policy is never
 * overridden: the guard test passes its own restrictive policy explicitly, so no
 * test here can weaken the SSRF guard for another.
 *
 * Each test cleans the endpoint table in `beforeEach` because fan-out selects
 * every enabled endpoint in the database — a leftover endpoint would otherwise
 * silently receive rows and make "exactly one delivery" assertions vacuous.
 */

let rx: Receiver;

const HOLDER = "webhook-outbound-test";
const MIN = 60_000;

beforeAll(async () => {
  rx = await startReceiver();
  // The bus is deliberately ungated by license (endpoint.service.ts explains the
  // reasoning), so the tier must not matter: prove it on `pro`.
  await setLicenseTier("pro");
  // No escalation policy may fire while these tests emit `trigger` events; the
  // escalation chain itself has its own test file.
  await prisma.escalationPolicy.updateMany({ where: { enabled: true }, data: { enabled: false } });
});

afterAll(async () => {
  await rx.close();
  await resetAlerts();
  await restoreLicense();
  await prisma.maintenanceWindow.deleteMany({});
  invalidateCoverageCache();
  await prisma.webhookDelivery.deleteMany({});
  await prisma.webhookEndpoint.deleteMany({});
});

beforeEach(async () => {
  await prisma.webhookDelivery.deleteMany({});
  await prisma.webhookEndpoint.deleteMany({});
  await prisma.alertDelivery.deleteMany({});
  await prisma.alertEvent.deleteMany({});
  await prisma.maintenanceWindow.deleteMany({});
  await prisma.server.deleteMany({ where: { hostname: { endsWith: ".test.example.com" } } }).catch(() => {});
  invalidateCoverageCache();
  resetWebhookRateBuckets();
  rx.received.length = 0;
  rx.reply = () => ({ status: 200, body: "ok" });
});

let seq = 0;
const uniq = () => `${++seq}-${Math.random().toString(36).slice(2, 8)}`;

/** Node's header type permits string[]; a webhook sends one value per name. */
function hdr(v: string | string[] | undefined): string {
  return Array.isArray(v) ? v.join(", ") : (v ?? "");
}

interface EndpointFixture {
  url?: string;
  /** `null` means "no signing secret". Default: a freshly generated secret. */
  secret?: string | null;
  events?: string[];
  enabled?: boolean;
  maxAttempts?: number;
  quietHours?: unknown;
  quietTimezone?: string;
  headers?: Record<string, string>;
  filters?: Record<string, unknown> | null;
}

/** Creates an endpoint the way `endpoint.service.ts` does, minus the Zod/validation layer. */
async function insertEndpoint(over: EndpointFixture = {}) {
  const url = over.url ?? `${rx.url}/hook`;
  const secret = over.secret === null ? undefined : (over.secret ?? generateSigningSecret());
  return prisma.webhookEndpoint.create({
    data: {
      name: `wh-out-${uniq()}`,
      secretEnc: sealEndpointSecret({ url, secret, headers: over.headers }),
      urlHint: urlHint(url),
      hasSecret: Boolean(secret),
      events: over.events ?? [],
      enabled: over.enabled ?? true,
      maxAttempts: over.maxAttempts ?? 4,
      quietHours: (over.quietHours ?? undefined) as never,
      quietTimezone: over.quietTimezone ?? "UTC",
      filters: (over.filters ?? undefined) as never,
    },
  });
}

/** Emits one alert-shaped event through the real emission point. */
async function downEvent(over: Partial<Parameters<typeof emitAlert>[0]> = {}) {
  return emitAlert({
    type: "server_down",
    severity: "critical",
    action: "trigger",
    dedupKey: `webhook-test:${uniq()}`,
    title: "web-01 is DOWN",
    summary: "probe failed",
    ...over,
  });
}

/**
 * A one-off window live right now, covering `scope` — the same fixture shape as
 * maintenance-suppression.test.ts, because it is the same model.
 */
async function windowCoveringNow(opts: {
  scope: "server" | "service" | "tag" | "all";
  targets?: { kind: "server" | "service" | "tag"; targetId: number }[];
}) {
  const w = await prisma.maintenanceWindow.create({
    data: {
      name: `wh-w-${uniq()}`,
      kind: "one_off",
      timezone: "UTC",
      durationMinutes: 60,
      startsAt: new Date(Date.now() - 5 * MIN),
      endsAt: new Date(Date.now() + 55 * MIN),
      scope: opts.scope,
      targets: { createMany: { data: opts.scope === "all" ? [] : (opts.targets ?? []), skipDuplicates: true } },
      suppressAlerts: true,
      suppressDependents: true,
      enabled: true,
    },
  });
  await materializeOccurrences(w.id);
  invalidateCoverageCache();
  return w;
}

function makeServer(label: string, ip: string) {
  return prisma.server.create({ data: { hostname: `${label}.test.example.com`, ip, username: "ops" } });
}

/** Verifies `X-RackMap-Signature` the way the docs tell a receiver to. */
function verifySignature(body: string, secret: string, header: string, timestamp: string): boolean {
  if (!header.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  const got = header.slice("sha256=".length);
  if (got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got, "hex"), Buffer.from(expected, "hex"));
}

function deliveries(endpointId: number) {
  return prisma.webhookDelivery.findMany({ where: { endpointId }, orderBy: { id: "asc" } });
}

/** Make every queued row due now, so a pinned `now` can reach it. */
async function markDue() {
  await prisma.webhookDelivery.updateMany({ data: { nextAttemptAt: new Date(0) } });
}

/** Today's date at HH:MM UTC, for quiet-hours assertions with a pinned clock. */
function utcToday(hours: number, minutes: number): Date {
  const d = new Date();
  d.setUTCHours(hours, minutes, 0, 0);
  return d;
}

describe("webhook outbound: signing", () => {
  it("signs with sha256=HMAC(secret, timestamp + '.' + body), independently verifiable", async () => {
    const secret = "whsec_deterministic_for_test";
    await insertEndpoint({ secret });
    await downEvent({ title: "sign-me" });

    const r = await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(r.succeeded).toBe(1);
    expect(rx.received).toHaveLength(1);

    const req = rx.received[0]!;
    const timestamp = hdr(req.headers["x-rackmap-timestamp"]);
    const signature = hdr(req.headers["x-rackmap-signature"]);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    // A receiver implementing the documented formula accepts it…
    expect(verifySignature(req.body, secret, signature, timestamp)).toBe(true);
    // …and rejects it over a modified body: the signature is bound to the bytes.
    expect(verifySignature(`${req.body}x`, secret, signature, timestamp)).toBe(false);
    // …and over a different timestamp, which is what makes a replay window mean
    // something rather than the signature being replayable forever.
    expect(verifySignature(req.body, secret, signature, String(Number(timestamp) + 1))).toBe(false);
    // …and a receiver holding a different secret rejects it.
    expect(verifySignature(req.body, "whsec_wrong", signature, timestamp)).toBe(false);

    expect(Number(timestamp)).toBeGreaterThan(1_000_000_000); // seconds, not ms
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["x-rackmap-delivery"]).toMatch(/^\d+$/);
    const body = JSON.parse(req.body) as { version: number; event: { type: string; severity: string } };
    expect(body.version).toBe(1);
    expect(body.event.type).toBe("server_down");
    expect(body.event.severity).toBe("critical");
  });

  it("sends no signature header at all when the endpoint has no secret", async () => {
    await insertEndpoint({ secret: null });
    await downEvent({ title: "unsigned" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });

    expect(rx.received).toHaveLength(1);
    expect(rx.received[0]!.headers["x-rackmap-signature"]).toBeUndefined();
    expect(hdr(rx.received[0]!.headers["x-rackmap-timestamp"])).toBeTruthy();
    const body = JSON.parse(rx.received[0]!.body) as { version: number };
    expect(body.version).toBe(1);
  });

  it("sends exactly one signature header (a duplicated header breaks every verifier)", async () => {
    await insertEndpoint({ secret: "whsec_dup" });
    await downEvent({ title: "dup-header" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(rx.received[0]!.headers["x-rackmap-signature"]).not.toContain(",");
  });

  it("keeps admin-authored custom headers but refuses to let them impersonate the signature", async () => {
    await insertEndpoint({
      secret: "whsec_custom",
      headers: { "X-Team": "sre", "x-rackmap-signature": "sha256=evil", authorization: "Bearer nope" },
    });
    await downEvent({ title: "custom-h" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });

    const req = rx.received[0]!;
    expect(req.headers["x-team"]).toBe("sre");
    // stripReservedHeaders() removed the forged ones when the endpoint was saved,
    // so the only signature on the wire is the real one and it verifies.
    expect(verifySignature(req.body, "whsec_custom", hdr(req.headers["x-rackmap-signature"]), hdr(req.headers["x-rackmap-timestamp"]))).toBe(true);
    expect(req.headers["authorization"]).toBeUndefined();
  });
});

describe("webhook outbound: subscription and filtering", () => {
  it("an empty subscription means every event type", async () => {
    await insertEndpoint({ events: [] });
    await downEvent({ type: "metric_alert", severity: "warning", title: "all-events-1" });
    await emitAlert({ type: "ssl_expiring", severity: "warning", action: "info", title: "cert in 20d", summary: "lets encrypt" });

    const r = await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(r.succeeded).toBe(2);
    expect(rx.received).toHaveLength(2);
    // Deliveries go out in parallel, so arrival order is not defined.
    expect(rx.received.map((q) => hdr(q.headers["x-rackmap-event-id"])).sort()).toEqual(["metric_alert", "ssl_expiring"]);
  });

  it("a subscription that does not match creates no delivery row at all", async () => {
    const ep = await insertEndpoint({ events: ["heartbeat_late"] });
    const { eventId } = await downEvent({ title: "not-subscribed" });

    expect((await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY })).claimed).toBe(0);
    expect(await deliveries(ep.id)).toHaveLength(0);
    // The event itself is still recorded — filtering happens at fan-out, not by
    // dropping the event.
    expect(await prisma.alertEvent.findUnique({ where: { id: eventId } })).not.toBeNull();
    expect(rx.received).toHaveLength(0);
  });

  it("applies the same severity filter the alert channels use", async () => {
    const ep = await insertEndpoint({ events: [], filters: { minSeverity: "critical" } });
    await emitAlert({ type: "ssl_expiring", severity: "warning", action: "info", title: "disk 80%", summary: "warn level" });
    expect(await deliveries(ep.id)).toHaveLength(0);

    await downEvent({ title: "disk 99%" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(await deliveries(ep.id)).toHaveLength(1);
  });

  it("a disabled endpoint gets no row at fan-out; a row queued before disablement is suppressed at send", async () => {
    const off = await insertEndpoint({ enabled: false });
    await downEvent({ title: "disabled-ep" });
    expect(await deliveries(off.id)).toHaveLength(0);
    expect(rx.received).toHaveLength(0);

    // Disablement AFTER queueing must not send: the row is recorded as suppressed,
    // with a reason, so "why did nothing arrive?" is answerable from the log.
    const ep = await insertEndpoint();
    await downEvent({ title: "disabled-mid-flight" });
    expect(await deliveries(ep.id)).toHaveLength(1);
    await prisma.webhookEndpoint.update({ where: { id: ep.id }, data: { enabled: false } });

    const r = await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(r).toMatchObject({ claimed: 1, suppressed: 1, succeeded: 0 });
    const rows = await deliveries(ep.id);
    expect(rows[0]!.status).toBe("suppressed");
    expect(rows[0]!.lastError).toBe("Endpoint is disabled");
    expect(rows[0]!.attempts).toBe(0);
    expect(rx.received).toHaveLength(0);
  });
});

describe("webhook outbound: maintenance-window suppression (the shared rule)", () => {
  it("a covered server_down produces the SAME suppressed reason for the webhook and the alert channel", async () => {
    const server = await makeServer(`wh-sup-${uniq()}`, "198.51.100.77");
    const w = await windowCoveringNow({ scope: "server", targets: [{ kind: "server", targetId: server.id }] });
    const chan = await insertChannel({ name: `wh-sup-chan-${uniq()}`, type: "webhook", secret: { url: `${rx.url}/chan` } });
    const ep = await insertEndpoint({ events: [] });

    const { eventId } = await downEvent({ title: `sup-${server.id}`, serverId: server.id });

    const webhookRows = await deliveries(ep.id);
    const alertRows = await prisma.alertDelivery.findMany({ where: { channelId: chan.id } });
    expect(webhookRows).toHaveLength(1);
    expect(alertRows).toHaveLength(1);
    expect(webhookRows[0]!.status).toBe("suppressed");
    expect(alertRows[0]!.status).toBe("suppressed");
    // The whole point of the shared module: one reason string, naming the window
    // and when it ends, identical on both consumers.
    const expected = `Suppressed: maintenance window "${w.name}" until ${w.endsAt!.toISOString()}`;
    expect(webhookRows[0]!.lastError).toBe(expected);
    expect(alertRows[0]!.lastError).toBe(expected);
    // The event row survives: suppression hides the delivery, never the data.
    expect(webhookRows[0]!.alertEventId).toBe(eventId);
    expect(await prisma.alertEvent.findUnique({ where: { id: eventId } })).not.toBeNull();

    // A suppressed row is never sent, later, by the dispatcher either.
    expect((await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY })).claimed).toBe(0);
    expect(rx.received).toHaveLength(0);

    await prisma.alertChannel.delete({ where: { id: chan.id } });
  });

  it("a resolve is never suppressed, even while the host is covered", async () => {
    const server = await makeServer(`wh-res-${uniq()}`, "198.51.100.78");
    await windowCoveringNow({ scope: "server", targets: [{ kind: "server", targetId: server.id }] });
    const ep = await insertEndpoint({ events: [] });
    const dedupKey = `rackmap:webhook-test:${uniq()}`;
    await downEvent({ title: `res-${server.id}`, serverId: server.id, dedupKey });
    await emitAlert({
      type: "server_up",
      severity: "info",
      action: "resolve",
      dedupKey,
      title: "web-01 is UP",
      summary: "probe recovered",
      serverId: server.id,
    });

    const rows = await deliveries(ep.id);
    expect(rows.filter((d) => d.status === "suppressed")).toHaveLength(1); // the trigger
    const pending = rows.filter((d) => d.status !== "suppressed");
    expect(pending).toHaveLength(1); // the resolve went through
    const resolveEvent = await prisma.alertEvent.findFirstOrThrow({ where: { action: "resolve" } });
    expect(pending[0]!.alertEventId).toBe(resolveEvent.id);

    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(rx.received).toHaveLength(1);
    expect(hdr(rx.received[0]!.headers["x-rackmap-event-id"])).toBe("server_up");
  });

  it("an escalation passes through a window that holds the underlying alert", async () => {
    const server = await makeServer(`wh-esc-${uniq()}`, "198.51.100.79");
    await windowCoveringNow({ scope: "server", targets: [{ kind: "server", targetId: server.id }] });
    const ep = await insertEndpoint({ events: [] });

    // The exact shape services/maintenance/escalation.ts emits. EscalationPolicy
    // has its own `respectMaintenance` knob; the bus must not overrule it.
    await emitAlert({
      type: "escalation",
      severity: "critical",
      action: "trigger",
      dedupKey: `webhook-test:esc:${uniq()}`,
      title: "Escalation step 1 (on-call): web-01 is DOWN",
      summary: "nobody acknowledged",
      serverId: server.id,
    });

    const rows = await deliveries(ep.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("pending");
    expect(rows[0]!.lastError).toBeNull();
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    expect(rx.received).toHaveLength(1);
    expect(JSON.parse(rx.received[0]!.body).event.type).toBe("escalation");
  });

  it("a window opened AFTER queueing does not retroactively silence a row already in flight", async () => {
    // The documented decision in dispatcher.ts: re-checking at send time would
    // let a window that opens during a retry storm silently discard events that
    // were already committed to being delivered.
    const server = await makeServer(`wh-late-${uniq()}`, "198.51.100.80");
    const ep = await insertEndpoint({ events: [] });
    await downEvent({ title: "queued-before-window", serverId: server.id });
    expect((await deliveries(ep.id))[0]!.status).toBe("pending");

    await windowCoveringNow({ scope: "server", targets: [{ kind: "server", targetId: server.id }] });

    expect((await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY })).succeeded).toBe(1);
    expect(rx.received).toHaveLength(1);
  });
});

describe("webhook outbound: retries, backoff and the delivery log", () => {
  it("retries a 500 within the shared backoff band, then succeeds; the delivery id is stable", async () => {
    const ep = await insertEndpoint({ maxAttempts: 4 });
    rx.reply = (_r, n) => (n === 0 ? { status: 500, body: "boom" } : { status: 200, body: "ok" });
    await downEvent({ title: "retry-me" });
    const t0 = new Date();

    const first = await dispatchWebhookDue({ holder: HOLDER, now: t0, policy: LOCAL_POLICY });
    expect(first).toMatchObject({ claimed: 1, retrying: 1 });
    const [d] = await deliveries(ep.id);
    expect(d!.status).toBe("retrying");
    expect(d!.attempts).toBe(1);
    expect(d!.lastStatusCode).toBe(500);
    expect(d!.lastError).toContain("HTTP 500");
    const wait = d!.nextAttemptAt.getTime() - t0.getTime();
    expect(wait).toBeGreaterThanOrEqual(backoffDelay(1, () => 0)); // 30s −20%
    expect(wait).toBeLessThanOrEqual(backoffDelay(1, () => 1)); // 30s +20%

    // Not due yet: five seconds later nothing goes out.
    expect((await dispatchWebhookDue({ holder: HOLDER, now: new Date(t0.getTime() + 5_000), policy: LOCAL_POLICY })).claimed).toBe(0);

    const second = await dispatchWebhookDue({ holder: HOLDER, now: new Date(t0.getTime() + 40_000), policy: LOCAL_POLICY });
    expect(second).toMatchObject({ claimed: 1, succeeded: 1 });
    const rows = await deliveries(ep.id);
    expect(rows[0]!.status).toBe("succeeded");
    expect(rows[0]!.attempts).toBe(2);
    expect(rows[0]!.sentAt).not.toBeNull();
    expect(rows[0]!.lockedBy).toBeNull();
    expect(rows[0]!.lastError).toBeNull();
    expect(rx.received).toHaveLength(2);
    // X-RackMap-Delivery is stable per row — that is how a receiver dedupes the
    // at-least-once duplicates this design admits to.
    expect(rx.received[0]!.headers["x-rackmap-delivery"]).toBe(rx.received[1]!.headers["x-rackmap-delivery"]);
  });

  it("honours Retry-After when the receiver asks for longer than the backoff", async () => {
    const ep = await insertEndpoint({ maxAttempts: 4 });
    rx.reply = () => ({ status: 429, headers: { "retry-after": "120" }, body: "slow down" });
    await downEvent({ title: "retry-after" });
    const t0 = new Date();

    expect((await dispatchWebhookDue({ holder: HOLDER, now: t0, policy: LOCAL_POLICY })).retrying).toBe(1);
    const [d] = await deliveries(ep.id);
    // backoffDelay(1) is 24–36s; the receiver's 120s must win.
    expect(d!.nextAttemptAt.getTime() - t0.getTime()).toBeGreaterThanOrEqual(120_000);
    expect(d!.lastError).toContain("HTTP 429");
  });

  it("gives up at maxAttempts with status failed and never exceeds the attempt budget", async () => {
    const ep = await insertEndpoint({ maxAttempts: 3 });
    rx.reply = () => ({ status: 503, body: "unavailable" });
    await downEvent({ title: "always-503" });

    let t = new Date();
    for (let i = 0; i < 6; i++) {
      await dispatchWebhookDue({ holder: HOLDER, now: t, policy: LOCAL_POLICY });
      const [d] = await deliveries(ep.id);
      if (d!.status === "failed") break;
      t = new Date(d!.nextAttemptAt.getTime());
    }
    const [d] = await deliveries(ep.id);
    expect(d!.status).toBe("failed");
    expect(d!.attempts).toBe(3);
    expect(rx.received).toHaveLength(3); // exactly maxAttempts requests hit the network
    expect(d!.lastError).toContain("HTTP 503");

    // Health counters drive the "failing" badge; endpoints are never auto-disabled.
    const endpoint = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: ep.id } });
    expect(endpoint.consecutiveFailures).toBe(3);
    expect(endpoint.lastFailureAt).not.toBeNull();
    expect(endpoint.enabled).toBe(true);
  });

  it("treats a 400 as permanent: one attempt, failed, and the receiver body captured", async () => {
    const ep = await insertEndpoint();
    rx.reply = () => ({ status: 400, body: JSON.stringify({ error: "invalid payload" }) });
    await downEvent({ title: "bad-request" });

    expect(await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY })).toMatchObject({ claimed: 1, failed: 1 });
    const [d] = await deliveries(ep.id);
    expect(d!.status).toBe("failed");
    expect(d!.attempts).toBe(1);
    expect(d!.lastStatusCode).toBe(400);
    expect(d!.responseBody).toContain("invalid payload");
    expect(rx.received).toHaveLength(1);
  });

  it("caps the stored response body at WEBHOOK_RESPONSE_MAX_BYTES", async () => {
    const ep = await insertEndpoint();
    const cap = env.WEBHOOK_RESPONSE_MAX_BYTES;
    rx.reply = () => ({ status: 500, body: "A".repeat(cap * 4) });
    await downEvent({ title: "big-response" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });

    const [d] = await deliveries(ep.id);
    expect(d!.status).toBe("retrying");
    expect(d!.responseBody).not.toBeNull();
    expect(d!.responseBody!.length).toBeLessThanOrEqual(cap);
    expect(Buffer.byteLength(d!.responseBody!, "utf8")).toBeLessThanOrEqual(cap);
  });

  it("strips NULs from the captured body and never stores the receiver URL", async () => {
    const ep = await insertEndpoint();
    rx.reply = () => ({ status: 500, body: `bad\u0000 payload at https://internal.example.com/secret-path` });
    await downEvent({ title: "sanitized-response" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });

    const [d] = await deliveries(ep.id);
    expect(d!.responseBody).not.toContain("\u0000");
    expect(d!.responseBody).toContain("bad payload");
    // lastError is sanitized the same way: URLs are replaced, so a delivery log
    // cannot become a second place a signed URL lives.
    expect(d!.lastError).toContain("[url]");
    expect(d!.lastError).not.toContain("internal.example.com");
  });

  it("records latency, and a response cap of 0 disables capture entirely", async () => {
    const ep = await insertEndpoint();
    rx.reply = () => ({ status: 500, body: "keep this out of the db" });
    const savedCap = env.WEBHOOK_RESPONSE_MAX_BYTES;
    (env as { WEBHOOK_RESPONSE_MAX_BYTES: number }).WEBHOOK_RESPONSE_MAX_BYTES = 0;
    try {
      await downEvent({ title: "no-capture" });
      await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
      const [d] = await deliveries(ep.id);
      expect(d!.responseBody).toBeNull();
      expect(d!.lastError).toContain("HTTP 500");
    } finally {
      (env as { WEBHOOK_RESPONSE_MAX_BYTES: number }).WEBHOOK_RESPONSE_MAX_BYTES = savedCap;
    }
    rx.reply = () => ({ status: 200, body: "fine" });
    await prisma.webhookDelivery.deleteMany({});
    await downEvent({ title: "latency" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    const [d2] = await deliveries(ep.id);
    expect(d2!.status).toBe("succeeded");
    expect(d2!.lastLatencyMs).not.toBeNull();
    expect(d2!.lastLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it("logs the connection error and keeps the row retryable when nothing is listening", async () => {
    const ep = await insertEndpoint({ url: "http://127.0.0.1:1/nothing-here" });
    await downEvent({ title: "no-listener" });
    await dispatchWebhookDue({ holder: HOLDER, policy: LOCAL_POLICY });
    const [d] = await deliveries(ep.id);
    expect(d!.status).toBe("retrying");
    expect(d!.attempts).toBe(1);
    expect(d!.lastError).toMatch(/Request failed|ECONNREFUSED|network/i);
    expect(d!.lastError).not.toContain("127.0.0.1");
    expect(d!.lastStatusCode).toBeNull();
  });

  it("a claimed-but-abandoned delivery is reclaimed only after its lease expires", async () => {
    const ep = await insertEndpoint();
    await downEvent({ title: "crashed-worker" });
    const [row] = await deliveries(ep.id);
    // A worker claimed this row and then died.
    await prisma.webhookDelivery.update({
      where: { id: row!.id },
      data: { status: "sending", attempts: 1, lockedBy: "dead-worker", lockedUntil: new Date(Date.now() + 60_000) },
    });

    // While the lease is live, the row is not due: another worker cannot take it.
    expect((await dispatchWebhookDue({ holder: "alive", policy: LOCAL_POLICY, leaseMs: 1_000 })).claimed).toBe(0);
    expect(rx.received).toHaveLength(0);

    // Once the lease has passed it is claimable again — at-least-once, by design.
    const after = await deliveries(ep.id);
    const r = await dispatchWebhookDue({
      holder: "alive",
      now: new Date(after[0]!.lockedUntil!.getTime() + 1_000),
      policy: LOCAL_POLICY,
      leaseMs: 1_000,
    });
    expect(r).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(rx.received).toHaveLength(1);
    expect(webhookClaimLeaseMs()).toBeGreaterThan(0);
  });

  it("two workers racing for one row: only the matching optimistic claim wins", async () => {
    const ep = await insertEndpoint();
    await downEvent({ title: "two-workers" });
    const [row] = await deliveries(ep.id);
    // Worker A holds the row. Worker B re-read it and then tries the claim with
    // the state it saw BEFORE A took it — the predicate must not match.
    await prisma.webhookDelivery.update({
      where: { id: row!.id },
      data: { status: "sending", lockedBy: "worker-a", lockedUntil: new Date(Date.now() + 120_000) },
    });
    const { count } = await prisma.webhookDelivery.updateMany({
      where: { id: row!.id, status: "pending", nextAttemptAt: { lte: new Date() } },
      data: { status: "sending", lockedBy: "worker-b", lockedUntil: new Date(Date.now() + 60_000) },
    });
    expect(count).toBe(0);
    const final = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: row!.id } });
    expect(final.lockedBy).toBe("worker-a");
    expect(rx.received).toHaveLength(0);
  });
});

describe("webhook outbound: quiet hours, rate limit, age limit", () => {
  const QUIET_02_03 = [{ start: "02:00", end: "03:00" }];
  const inQuiet = () => utcToday(2, 30);
  const afterQuiet = () => utcToday(3, 5);

  it("quiet hours defer the row without spending an attempt, and it goes out once quiet ends", async () => {
    const ep = await insertEndpoint({ quietHours: QUIET_02_03, quietTimezone: "UTC" });
    await downEvent({ title: "quiet" });
    await markDue();

    const r = await dispatchWebhookDue({ holder: HOLDER, now: inQuiet(), policy: LOCAL_POLICY });
    expect(r).toMatchObject({ claimed: 1, deferred: 1, succeeded: 0 });
    const [d] = await deliveries(ep.id);
    expect(d!.status).toBe("pending");
    expect(d!.attempts).toBe(0); // a deferral costs no attempt budget
    expect(d!.lastError).toContain("quiet hours");
    expect(d!.nextAttemptAt.getTime()).toBeGreaterThan(inQuiet().getTime());
    expect(rx.received).toHaveLength(0);

    // Deferral, not deletion: the same row goes out once quiet hours have passed.
    expect(d!.nextAttemptAt.getTime()).toBeLessThanOrEqual(afterQuiet().getTime());
    await markDue();
    expect((await dispatchWebhookDue({ holder: HOLDER, now: afterQuiet(), policy: LOCAL_POLICY })).succeeded).toBe(1);
    expect(rx.received).toHaveLength(1);
  });

  it("quiet hours are re-read per attempt, so an edit takes effect on the next one", async () => {
    const ep = await insertEndpoint({ quietHours: QUIET_02_03, quietTimezone: "UTC" });
    await downEvent({ title: "quiet-edit" });
    await markDue();
    expect((await dispatchWebhookDue({ holder: HOLDER, now: inQuiet(), policy: LOCAL_POLICY })).deferred).toBe(1);

    await prisma.webhookEndpoint.update({ where: { id: ep.id }, data: { quietHours: Prisma.DbNull } });
    await markDue();
    expect((await dispatchWebhookDue({ holder: HOLDER, now: inQuiet(), policy: LOCAL_POLICY })).succeeded).toBe(1);
    expect(rx.received).toHaveLength(1);
  });

  it("rate-limits per endpoint per minute and defers without consuming an attempt", async () => {
    const saved = env.WEBHOOK_RATE_LIMIT_PER_MINUTE;
    (env as { WEBHOOK_RATE_LIMIT_PER_MINUTE: number }).WEBHOOK_RATE_LIMIT_PER_MINUTE = 2;
    try {
      const ep = await insertEndpoint();
      for (let i = 0; i < 3; i++) await downEvent({ title: `burst-${i}` });
      const t0 = new Date();

      const r = await dispatchWebhookDue({ holder: HOLDER, now: t0, limit: 10, policy: LOCAL_POLICY });
      expect(r.succeeded).toBe(2);
      expect(r.deferred).toBe(1);
      expect(rx.received).toHaveLength(2);
      const rows = await deliveries(ep.id);
      const capped = rows.filter((d) => d.status === "pending" && d.attempts === 0 && d.nextAttemptAt.getTime() > t0.getTime());
      expect(capped).toHaveLength(1); // no attempt spent, just pushed back

      // And it does get delivered once the bucket refills.
      const r2 = await dispatchWebhookDue({ holder: HOLDER, now: new Date(t0.getTime() + 61_000), limit: 10, policy: LOCAL_POLICY });
      expect(r2.succeeded).toBe(1);
      expect(rx.received).toHaveLength(3);
    } finally {
      (env as { WEBHOOK_RATE_LIMIT_PER_MINUTE: number }).WEBHOOK_RATE_LIMIT_PER_MINUTE = saved;
      resetWebhookRateBuckets();
    }
  });

  it("expires an event too old to be worth delivering, and says why", async () => {
    const saved = env.WEBHOOK_MAX_EVENT_AGE_MS;
    (env as { WEBHOOK_MAX_EVENT_AGE_MS: number }).WEBHOOK_MAX_EVENT_AGE_MS = 60_000; // the schema floor
    try {
      const ep = await insertEndpoint();
      const { eventId } = await downEvent({ title: "ancient" });
      const [d] = await deliveries(ep.id);
      const old = new Date(Date.now() - env.WEBHOOK_MAX_EVENT_AGE_MS - 1_000);
      // Age is measured from the EVENT, not the row, so both must be backdated.
      await prisma.alertEvent.update({ where: { id: eventId }, data: { createdAt: old } });
      await prisma.webhookDelivery.update({ where: { id: d!.id }, data: { createdAt: old } });

      const r = await dispatchWebhookDue({ holder: HOLDER, now: new Date(), limit: 10, policy: LOCAL_POLICY });
      expect(r).toMatchObject({ expired: 1, succeeded: 0 });
      const rows = await deliveries(ep.id);
      expect(rows[0]!.status).toBe("expired");
      expect(rows[0]!.lastError).toContain("older than");
      expect(rx.received).toHaveLength(0);
    } finally {
      (env as { WEBHOOK_MAX_EVENT_AGE_MS: number }).WEBHOOK_MAX_EVENT_AGE_MS = saved;
    }
  });

  it("a queued test delivery is deferred by quiet hours like any other row, and sends once they end", async () => {
    const ep = await insertEndpoint({ quietHours: QUIET_02_03, quietTimezone: "UTC" });
    const ev = testEvent();
    await prisma.webhookDelivery.create({
      data: {
        endpointId: ep.id,
        kind: "test",
        status: "pending",
        maxAttempts: 1,
        testPayload: { title: ev.title, summary: ev.summary, payload: { test: true, signed: false } } as never,
      },
    });
    // A crash-abandoned test row follows the same deferral rule as an event row.
    await markDue();
    expect(await dispatchWebhookDue({ holder: HOLDER, now: inQuiet(), policy: LOCAL_POLICY })).toMatchObject({ deferred: 1, succeeded: 0 });
    expect(rx.received).toHaveLength(0);

    await markDue();
    expect((await dispatchWebhookDue({ holder: HOLDER, now: afterQuiet(), policy: LOCAL_POLICY })).succeeded).toBe(1);
    expect(rx.received).toHaveLength(1);
    expect(JSON.parse(rx.received[0]!.body).event.type).toBe("test");
    expect(JSON.parse(rx.received[0]!.body).event.id).toBe(0);
  });
});

describe("webhook outbound: URL policy and secret storage", () => {
  it("the guard refuses a loopback destination without allow-private, and metadata ALWAYS", async () => {
    // The guard itself, not the route layer: this is what stops an admin (or a
    // stolen manage session) from aiming the instance at an internal service.
    // The restrictive policy is passed EXPLICITLY, so no test weakens the
    // process-wide default for another test.
    const { assertAllowedOutboundUrl } = await import("../lib/outbound-http.js");
    const restrictive = {
      allowPrivate: false,
      allowHttp: true,
      allowlist: [],
      lookup: async () => [{ address: "127.0.0.1", family: 4 as const }],
    };
    await expect(assertAllowedOutboundUrl("http://127.0.0.1/hook", "webhook", restrictive)).rejects.toThrow(/private or loopback/);
    // link-local / metadata is refused even when private ranges ARE allowed.
    await expect(assertAllowedOutboundUrl("http://169.254.169.254/latest/meta-data/", "webhook", LOCAL_POLICY)).rejects.toThrow(
      /link-local, metadata/,
    );
    // Plain http without allow-http: refused, and the message names the env var.
    const httpsOnly = {
      ...LOCAL_POLICY,
      allowPrivate: false,
      allowHttp: false,
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
    };
    await expect(assertAllowedOutboundUrl("http://example.com/hook", "webhook", httpsOnly)).rejects.toThrow(/https/);
  });

  it("the URL is encrypted at rest; only a masked hint is readable", async () => {
    const secret = generateSigningSecret();
    const url = "https://hooks.example.com/ingest/abc123def456?token=supersecretvalue";
    await insertEndpoint({ url, secret });
    const raw = await prisma.webhookEndpoint.findFirstOrThrow({ where: { urlHint: urlHint(url) } });

    expect(raw.secretEnc).toBeTruthy();
    expect(raw.secretEnc).not.toContain("abc123def456");
    expect(raw.secretEnc).not.toContain(secret);
    expect(raw.secretEnc).not.toContain("supersecretvalue");
    expect(raw.urlHint).not.toContain("supersecretvalue"); // query strings are dropped
    expect(raw.urlHint).toContain("hooks.example.com");

    const opened = openEndpointSecret(raw.secretEnc!);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.secret.url).toBe(url);
      expect(opened.secret.secret).toBe(secret);
    }
  });

  it("a bad webhook URL is refused at save time, before anything is stored", async () => {
    const { createEndpoint } = await import("../services/webhooks/endpoint.service.js");
    const admin = await prisma.user.findFirst({ where: { role: "admin" }, select: { id: true } });
    const nameA = `wh-badurl-${uniq()}`;
    const nameB = `wh-priv-${uniq()}`;
    await expect(createEndpoint({ name: nameA, secret: { url: "ftp://example.com/hook" }, events: [] }, admin?.id ?? null)).rejects.toThrow(/http/i);
    await expect(createEndpoint({ name: nameB, secret: { url: "http://127.0.0.1:9999/hook" }, events: [] }, admin?.id ?? null)).rejects.toThrow();
    expect(await prisma.webhookEndpoint.findFirst({ where: { name: { in: [nameA, nameB] } } })).toBeNull();
  });
});

describe("webhook outbound: retention", () => {
  it("pruneWebhookLog deletes only rows older than WEBHOOK_DELIVERY_RETENTION_DAYS", async () => {
    const ep = await insertEndpoint();
    await downEvent({ title: "old-delivery" });
    await downEvent({ title: "fresh-delivery" });
    const rows = await deliveries(ep.id);
    expect(rows).toHaveLength(2);
    await prisma.webhookDelivery.update({ where: { id: rows[0]!.id }, data: { createdAt: new Date(Date.now() - 40 * 86_400_000) } });

    const saved = env.WEBHOOK_DELIVERY_RETENTION_DAYS;
    (env as { WEBHOOK_DELIVERY_RETENTION_DAYS: number }).WEBHOOK_DELIVERY_RETENTION_DAYS = 7;
    try {
      expect(await pruneWebhookLog()).toBe(1);
    } finally {
      (env as { WEBHOOK_DELIVERY_RETENTION_DAYS: number }).WEBHOOK_DELIVERY_RETENTION_DAYS = saved;
    }
    // Only the old row went; nothing the operator can still act on is touched.
    expect(await deliveries(ep.id)).toHaveLength(1);
  });

  it("pruning deliveries never takes the AlertEvents with them", async () => {
    const ep = await insertEndpoint();
    await downEvent({ title: "event-survives" });
    const [d] = await deliveries(ep.id);
    expect((await prisma.webhookDelivery.deleteMany({ where: { id: d!.id } })).count).toBe(1);
    // alertEventId is deliberately not a FK for exactly this reason.
    expect(await prisma.alertEvent.count()).toBe(1);
  });
});

describe("webhook outbound: log shape", () => {
  it("truncate() marks a shortened value with the ellipsis, which is what the UI shows", () => {
    expect(truncate("abc", 10)).toBe("abc");
    expect(truncate("abcd", 3)).toBe("ab…");
  });
});
