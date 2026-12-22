import { createHmac } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { WEBHOOK_EVENT_ID_HEADER, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER } from "@inv/shared";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { buildNote, createSource, ingestPathFor, parseUnixSeconds, pruneInboundLog, revealToken, rotateToken } from "../services/webhooks/inbound.js";
import { signWebhook } from "../services/alerting/formatters/webhook.js";
import { materializeOccurrences } from "../services/maintenance/windows.service.js";
import { invalidateCoverageCache } from "../services/maintenance/store.js";
import { restoreLicense, setLicenseTier } from "./alert-test-utils.js";
import { WEBHOOK_NOTE_TAIL_CHARS } from "@inv/shared";

/**
 * Inbound webhooks: the anonymous ingest route, its authentication order, and
 * the exact set of things a payload is allowed to cause.
 *
 * Everything here goes through `app.request()` — the real route, the real
 * limiters, the real capped body reader — rather than calling `ingest()`
 * directly, because most of the behaviour that matters lives in the route
 * (mounting, size caps, per-peer and per-source limits) and a service-level test
 * would pass while the route was unmounted. (It WAS: the route pattern was
 * `/{regex}` with no parameter name, which Hono never matches, so every valid
 * token answered a plain 404. The very first test below is the one that catches
 * that class of failure, and it is why "valid token => 200" is test #1.)
 *
 * Pinned down:
 *  - a valid token ingests; unknown, malformed and disabled all answer 404 and
 *    record NOTHING (a row per guess is a free way to grow the table);
 *  - HMAC accepts a genuine signature and rejects a tampered body, a wrong
 *    secret, and a missing signature on a source that requires one;
 *  - the timestamp window is enforced in BOTH directions before the HMAC is
 *    trusted, so a captured-but-valid signed POST expires;
 *  - oversized bodies are refused as 413, never truncated, by all three routes
 *    to oversize (announced, unannounced, and a per-source cap below the global);
 *  - rate limits are per source AND per peer, and only the first rejection per
 *    window costs a row;
 *  - dedupe answers 200 {duplicate:true} with exactly one row;
 *  - matching refuses to guess (absent or ambiguous => failed attempt);
 *  - a runbook runs ONLY if an admin marked it webhook-dispatchable at that
 *    moment, and then only through its own approval rules;
 *  - an active maintenance window does NOT suppress ingest: recording inventory
 *    is not a notification (see services/webhooks/suppression.ts).
 */

const app = await createApp();
const MIN = 60_000;

/** Sender-side helpers: exactly what a third party would put on the wire. */
function signed(secret: string, body: string, atSeconds: number) {
  const ts = String(atSeconds);
  return { [WEBHOOK_SIGNATURE_HEADER]: signWebhook(secret, ts, body), [WEBHOOK_TIMESTAMP_HEADER]: ts };
}
function tsNow() {
  return Math.floor(Date.now() / 1000);
}

async function post(token: string, body: unknown | string, headers: Record<string, string> = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const res = await app.request(ingestPathFor(token), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* a non-JSON answer is itself a finding; tests assert on `text` */
  }
  return { status: res.status, json, text, retryAfter: res.headers.get("retry-after") };
}

let seq = 0;
const uniq = () => `${++seq}-${Math.random().toString(36).slice(2, 8)}`;
const SECRET = "whsec_inbound_test_0123456789abcdef";

type SourceFixture = Partial<Parameters<typeof createSource>[0]> & { name?: string };

async function makeSource(over: SourceFixture = {}) {
  const input = {
    name: `inh-${uniq()}`,
    tagIds: [],
    matchField: "none",
    ...over,
  } as Parameters<typeof createSource>[0];
  const created = await createSource(input, null);
  return { id: created.dto.id, token: created.token, secret: created.signingSecret, dto: created.dto };
}

/** The inbound row plus its attempts, the way the admin UI reads it. */
async function row(inboundId: number) {
  return prisma.webhookInbound.findUniqueOrThrow({
    where: { id: inboundId },
    include: { attempts: { orderBy: { id: "asc" } } },
  });
}

async function makeServer(over: { hostname?: string; ip?: string; domain?: string; remark?: string | null } = {}) {
  const h = over.hostname ?? `inh-${uniq()}.test.example.com`;
  return prisma.server.create({
    data: {
      hostname: h,
      ip: over.ip ?? "203.0.113.9",
      username: "ops",
      environment: "cloud",
      domain: over.domain ?? null,
      remark: over.remark === undefined ? "human note" : over.remark,
    },
  });
}

/**
 * Direct runbook insert (bypasses route validation) with a selector that matches
 * exactly the servers given. Approval flags are the test's to choose.
 */
async function makeRunbook(over: { serverIds: number[]; requireApproval?: boolean; runAs?: "sshUser" | "root"; dispatchable?: boolean; parameters?: unknown[] } & Record<string, unknown>) {
  return prisma.runbook.create({
    data: {
      name: `inh-rb-${uniq()}`,
      script: "echo hello\n",
      targetSelector: { serverIds: over.serverIds },
      requireApproval: over.requireApproval ?? false,
      runAs: over.runAs ?? "sshUser",
      webhookDispatchable: over.dispatchable ?? false,
      parameters: (over.parameters ?? []) as object,
      allowTargetOverride: false,
    },
  });
}

beforeAll(async () => {
  // Runbook dispatch (the gated action) is a licensed feature; the rest is not.
  await setLicenseTier("pro");
  // The pending-approval path emits an alert; no escalation policy may chain off it.
  await prisma.escalationPolicy.updateMany({ where: { enabled: true }, data: { enabled: false } });
});

afterAll(async () => {
  await restoreLicense();
  await resetAlertsQuietly();
});

async function resetAlertsQuietly() {
  await prisma.alertDelivery.deleteMany({}).catch(() => {});
  await prisma.alertEvent.deleteMany({}).catch(() => {});
}

/**
 * Every test starts from an empty ingest log: the dedupe index, the per-source
 * row counts and the "exactly one row" assertions are all meaningless with
 * leftovers, and the per-peer limiter bucket is shared by the whole file (an
 * in-process `app.request()` has no socket, so every caller is `peer:unknown`).
 */
beforeEach(async () => {
  await prisma.webhookInbound.deleteMany({});
  await prisma.webhookSource.deleteMany({});
  await prisma.runbookHostResult.deleteMany({});
  await prisma.runbookRun.deleteMany({});
  await prisma.runbook.deleteMany({});
  await prisma.serverTag.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "inh-" } } });
  await prisma.maintenanceWindow.deleteMany({});
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "webhook_source" } } });
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "runbook." } } });
  await resetAlertsQuietly();
  invalidateCoverageCache();
  resetRateLimits();
});

// ─── Identity: who is allowed to POST at all ─────────────────────────────────

describe("ingest identity", () => {
  it("accepts a valid token over the real route", async () => {
    const { token } = await makeSource();
    const res = await post(token, { hello: "world" });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ ok: true, actions: ["record"] });
    expect(typeof res.json.inboundId).toBe("number");
    const r = await row(res.json.inboundId as number);
    expect(r.outcome).toBe("accepted");
    expect(r.rawBody).toBe(JSON.stringify({ hello: "world" }));
    // Only identity headers are kept — never Authorization, never cookies.
    expect(Object.keys(r.headers as Record<string, string>)).toEqual(["content-type"]);
  });

  it("answers 404 for an unknown token and records nothing", async () => {
    const res = await post("u".repeat(43), { hello: "world" });
    expect(res.status).toBe(404);
    expect(await prisma.webhookInbound.count()).toBe(0);
    expect(await prisma.webhookSource.count()).toBe(0);
  });

  it("answers 404 for a out-of-range token length without a lookup or a row", async () => {
    for (const bad of ["short", "x".repeat(65)]) {
      const res = await post(bad, { a: 1 });
      expect(res.status).toBe(404);
    }
    expect(await prisma.webhookInbound.count()).toBe(0);
  });

  it("treats a disabled source exactly like an unknown token (404, nothing recorded)", async () => {
    const { token } = await makeSource();
    const ok = await post(token, { a: 1 });
    expect(ok.status).toBe(200);
    await prisma.webhookInbound.deleteMany({});

    await prisma.webhookSource.updateMany({ data: { enabled: false } });
    const res = await post(token, { a: 1 });
    expect(res.status).toBe(404);
    // The answer must not distinguish the two cases, not even in body shape.
    const unknown = await post("n".repeat(43), { a: 1 });
    expect(unknown.status).toBe(404);
    expect(await prisma.webhookInbound.count()).toBe(0);
  });

  it("rotation invalidates the old token immediately and reveal shows the live one", async () => {
    const { id, token: first } = await makeSource();
    expect((await post(first, { a: 1 })).status).toBe(200);

    // Reveal is the same credential, not a new one.
    expect(await revealToken(id)).toBe(first);

    const { token: second } = await rotateToken(id);
    expect(second).not.toBe(first);
    expect((await post(first, { a: 1 })).status, "the old token must stop working").toBe(404);
    expect((await post(second, { a: 1 })).status).toBe(200);
    // And the old token leaves no trace in the log either.
    expect(await prisma.webhookInbound.count()).toBe(2);
    expect(await revealToken(id)).toBe(second);
  });

  it("deleting a source revokes its token", async () => {
    const { id, token } = await makeSource();
    expect((await post(token, { a: 1 })).status).toBe(200);
    await prisma.webhookSource.delete({ where: { id } });
    expect((await post(token, { a: 1 })).status).toBe(404);
  });
});

// ─── HMAC: what a signature proves, and what it does not ────────────────────

describe("ingest HMAC", () => {
  it("accepts a correctly signed body and records it as authenticated", async () => {
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ status: "firing" });
    const res = await post(token, body, signed(secret!, body, tsNow()));
    expect(res.status, res.text).toBe(200);
    const r = await row(res.json.inboundId as number);
    expect(r.outcome).toBe("accepted");
    expect(r.headers as Record<string, string>).toHaveProperty(WEBHOOK_SIGNATURE_HEADER.toLowerCase());
  });

  it("verifies the same formula an integrator would implement (independent HMAC)", async () => {
    const { token } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ b: 2, a: 1 });
    const ts = String(tsNow());
    const header = `sha256=${createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex")}`;
    expect((await post(token, body, { [WEBHOOK_SIGNATURE_HEADER]: header, [WEBHOOK_TIMESTAMP_HEADER]: ts })).status).toBe(200);

    // Same secret, same timestamp, keys reordered on purpose above: the HMAC is
    // over the raw bytes, so a re-serialised body must fail.
    const reordered = JSON.stringify({ a: 1, b: 2 });
    const tampered = await post(token, reordered, { [WEBHOOK_SIGNATURE_HEADER]: header, [WEBHOOK_TIMESTAMP_HEADER]: ts });
    expect(tampered.status).toBe(400);
    expect(tampered.json.reason).toBe("bad-signature");
  });

  it("rejects a body tampered with after signing", async () => {
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ host: "web-1", level: "info" });
    const headers = signed(secret!, body, tsNow());
    const evil = JSON.stringify({ host: "db-1", level: "info" });
    const res = await post(token, evil, headers);
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("bad-signature");
    const r = await row(res.json.inboundId as number);
    expect(r.outcome).toBe("rejected");
    expect(r.attempts[0]!.ok).toBe(false);
    expect(r.attempts[0]!.detail).toContain("Signature does not match");
    // Rejections are recorded but they change nothing.
    expect(r.matchedServerId).toBeNull();
  });

  it("rejects a signature made with a different secret", async () => {
    const { token } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ a: 1 });
    const res = await post(token, body, signed("whsec_wrong_wrong_wrong_0000000000", body, tsNow()));
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("bad-signature");
  });

  it("refuses an unsigned POST when the source requires a signature", async () => {
    const { token } = await makeSource({ secret: SECRET, requireSignature: true });
    // A timestamp is sent so the (cheaper, earlier) window check passes and what
    // is being reported is specifically the absent signature.
    const res = await post(token, { a: 1 }, { [WEBHOOK_TIMESTAMP_HEADER]: String(tsNow()) });
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("no-signature");
    expect(await prisma.webhookInbound.count()).toBe(1);
  });

  it("checks the timestamp window before demanding the signature (cheap check first)", async () => {
    // Documented order in services/webhooks/inbound.ts: a requireSignature source
    // with NEITHER header reports stale-timestamp, because the window is the
    // cheapest check and runs first. It is still a 400 with a machine reason and
    // exactly one row; only which reason string you get depends on the order.
    const { token } = await makeSource({ secret: SECRET, requireSignature: true });
    const res = await post(token, { a: 1 });
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("stale-timestamp");
    expect(await prisma.webhookInbound.count()).toBe(1);
  });

  it("refuses unsigned when requireSignature is on but no secret was ever set (wiring fault)", async () => {
    const { token } = await makeSource({ requireSignature: true });
    const res = await post(token, { a: 1 }, { [WEBHOOK_TIMESTAMP_HEADER]: String(tsNow()) });
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("no-signature");
    expect((await row(res.json.inboundId as number)).attempts[0]!.detail).toContain("no signing secret");
  });

  it("refuses a signed POST against a source with no secret rather than accepting it", async () => {
    const { token } = await makeSource({ requireSignature: false });
    const body = JSON.stringify({ a: 1 });
    const res = await post(token, body, signed(SECRET, body, tsNow()));
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("bad-signature");
  });

  it("a source with no secret accepts the token alone (documented, deliberate)", async () => {
    const { token } = await makeSource();
    expect((await post(token, { a: 1 })).status).toBe(200);
  });

  it("rotating the outbound signing secret has no bearing here; a source secret can be replaced", async () => {
    const { id, token } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ a: 1 });
    expect((await post(token, body, signed(SECRET, body, tsNow()))).status).toBe(200);
    await prisma.webhookSource.update({ where: { id }, data: { secretEnc: null } });
    // With the secret gone a signed POST can no longer be verified, and it is
    // refused rather than waved through. The reason names the WIRING fault (there
    // is no secret to verify against), which is the actionable message.
    expect((await post(token, body, signed(SECRET, body, tsNow()))).json.reason).toBe("no-signature");
  });
});

// ─── The replay window (the whole replay defence, stated exactly) ───────────

describe("ingest replay window", () => {
  it(`refuses a signed POST older than WEBHOOK_INBOUND_MAX_SKEW_SECONDS (${env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS}s)`, async () => {
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ a: 1 });
    const stale = tsNow() - env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS - 60;
    const res = await post(token, body, signed(secret!, body, stale));
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("stale-timestamp");
    expect((await row(res.json.inboundId as number)).attempts[0]!.detail).toContain("from our clock");
  });

  it("refuses a signed POST from the FUTURE too (a skewed clock is not a trust signal)", async () => {
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ a: 1 });
    const future = tsNow() + env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS + 60;
    const res = await post(token, body, signed(secret!, body, future));
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("stale-timestamp");
  });

  it("accepts a signature just inside the window on both sides", async () => {
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const inner = env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS - 30;
    for (const at of [tsNow() - inner, tsNow(), tsNow() + inner]) {
      const body = JSON.stringify({ at });
      expect((await post(token, body, signed(secret!, body, at))).status, `skew ${at}`).toBe(200);
    }
  });

  it("a genuinely valid signature does NOT bypass the window", async () => {
    // The order matters: if the HMAC were checked first this would be 200, and a
    // body captured off the wire last week would be replayable forever.
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ a: 1, captured: true });
    const headers = signed(secret!, body, tsNow() - env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS * 3);
    const res = await post(token, body, headers);
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("stale-timestamp");
    expect(await prisma.webhookInbound.count()).toBe(1);
  });

  it("refuses a signed POST with a missing, junk, or millisecond timestamp", async () => {
    const { token, secret } = await makeSource({ secret: SECRET, requireSignature: true });
    const body = JSON.stringify({ a: 1 });
    const sig = signWebhook(secret!, "ignored", body);
    for (const ts of [undefined, "", "not-a-number", "-5", String(Date.now()), "1.7e9"]) {
      const headers: Record<string, string> = { [WEBHOOK_SIGNATURE_HEADER]: sig };
      if (ts !== undefined) headers[WEBHOOK_TIMESTAMP_HEADER] = ts;
      const res = await post(token, body, headers);
      expect(res.status, `ts=${String(ts)}`).toBe(400);
      expect(res.json.reason, `ts=${String(ts)}`).toBe("stale-timestamp");
    }
    // The most common sender bug, caught at the parse: a 13-digit millisecond
    // clock is not a Unix-seconds value, so it never reaches the window math.
    expect(parseUnixSeconds(String(Date.now()))).toBeNull();
    expect(parseUnixSeconds(String(tsNow()))).toBe(tsNow());
    expect(parseUnixSeconds("  1700000000  ")).toBe(1700000000);
  });

  it("the window is skipped when nothing was signed and nothing is required", async () => {
    // A sender that cannot sign is not punished with a timestamp requirement it
    // was never told about. The cap on what it can do is the wiring, not the clock.
    const { token } = await makeSource();
    expect((await post(token, { a: 1 }, { [WEBHOOK_TIMESTAMP_HEADER]: "1000000000" })).status).toBe(200);
  });
});

// ─── Size caps: refused, never silently truncated ────────────────────────────

describe("ingest payload size cap", () => {
  it(`refuses a body larger than WEBHOOK_INBOUND_MAX_BODY_BYTES (${env.WEBHOOK_INBOUND_MAX_BODY_BYTES}), recording the rejection`, async () => {
    const { token } = await makeSource();
    const big = JSON.stringify({ blob: "y".repeat(env.WEBHOOK_INBOUND_MAX_BODY_BYTES + 200) });
    const res = await post(token, big);
    expect(res.status).toBe(413);
    expect(res.json.reason).toBe("too-large");
    const r = await row(res.json.inboundId as number);
    expect(r.outcome).toBe("rejected");
    // Nothing was kept: a refused body must not occupy the log.
    expect(r.payload).toBeNull();
  });

  it("refuses an over-cap ANNOUNCED length before touching the database", async () => {
    const { token } = await makeSource();
    const req = new Request(`http://localhost${ingestPathFor(token)}`, {
      method: "POST",
      // A lie about the length is still a refusal: the announced value is a
      // bound the route honours, and the handler never sees the body.
      headers: { "content-type": "application/json", "content-length": String(env.WEBHOOK_INBOUND_MAX_BODY_BYTES + 10) },
      body: JSON.stringify({ tiny: true }),
    });
    const res = await app.request(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ ok: false, reason: "too-large" });
    expect(await prisma.webhookInbound.count()).toBe(0);
  });

  it("refuses an absurd announced length (a flood in disguise) with 413", async () => {
    const { token } = await makeSource();
    const req = new Request(`http://localhost${ingestPathFor(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "999999999" },
      body: JSON.stringify({ tiny: true }),
    });
    const res = await app.request(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ ok: false, reason: "too-large" });
    expect(await prisma.webhookInbound.count()).toBe(0);
  });

  it("honours a per-source cap LOWER than the global one", async () => {
    const { token } = await makeSource({ maxBodyBytes: 512 });
    const fits = JSON.stringify({ note: "n".repeat(200) });
    expect((await post(token, fits)).status).toBe(200);
    const over = JSON.stringify({ note: "n".repeat(900) });
    const res = await post(token, over);
    expect(res.status).toBe(413);
    expect(res.json.message).toContain("512 bytes");
    // A body that fits the global cap but not this source's is still refused
    // rather than truncated, because a truncated body cannot verify its HMAC.
    const another = await makeSource({ secret: SECRET, requireSignature: true, maxBodyBytes: 512 });
    const signedBody = JSON.stringify({ note: "n".repeat(900) });
    const signedRes = await post(another.token, signedBody, signed(another.secret!, signedBody, tsNow()));
    expect(signedRes.status, "over-cap must be reported as too-large, never as bad-signature").toBe(413);
    expect(signedRes.json.reason).toBe("too-large");
  });

  it("a source may set maxBodyBytes to 0, which refuses every body", async () => {
    const { token } = await makeSource({ maxBodyBytes: 0 });
    const res = await post(token, { a: 1 });
    expect(res.status).toBe(413);
  });

  it("keeps only WEBHOOK_INBOUND_KEEP_BYTES of an accepted body and says so", async () => {
    const { token } = await makeSource();
    const keep = env.WEBHOOK_INBOUND_KEEP_BYTES;
    expect(keep).toBeLessThan(env.WEBHOOK_INBOUND_MAX_BODY_BYTES);
    const body = JSON.stringify({ a: "z".repeat(keep + 500) });
    const bytes = Buffer.byteLength(body, "utf8");
    expect(bytes).toBeLessThanOrEqual(env.WEBHOOK_INBOUND_MAX_BODY_BYTES);
    // Announced explicitly, because an in-process Request does not carry the
    // header an HTTP client would add; the route records what it was told.
    const req = new Request(`http://localhost${ingestPathFor(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(bytes) },
      body,
    });
    const routed = await app.request(req);
    expect(routed.status).toBe(200);
    const r = await row(((await routed.json()) as { inboundId: number }).inboundId);
    // `truncate` bounds CHARACTERS, not bytes (the env name says BYTES); the
    // stored copy is therefore at most `keep` chars, which for a multibyte
    // payload can be more bytes than the name implies. contentLength is the truth.
    expect((r.rawBody ?? "").length).toBeLessThanOrEqual(keep);
    expect((r.rawBody ?? "").length).toBeGreaterThan(keep - 5);
    expect(r.contentLength).toBe(bytes);
  });
});

// ─── Malformed payloads ─────────────────────────────────────────────────────

describe("ingest payload parsing", () => {
  it("refuses a body that is not JSON", async () => {
    const { token } = await makeSource();
    const res = await post(token, "this is not json {");
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("bad-payload");
  });

  it("refuses JSON that is not an object (arrays, scalars)", async () => {
    const { token } = await makeSource();
    for (const body of ["[1,2,3]", '"just a string"', "42", "null"]) {
      const res = await post(token, body);
      expect(res.status, body).toBe(400);
      expect(res.json.reason, body).toBe("bad-payload");
    }
  });

  it("refuses a deeply-nested body instead of recursing into it", async () => {
    const { token } = await makeSource();
    const deep = "[".repeat(60) + "]".repeat(60);
    const res = await post(token, deep);
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe("bad-payload");
  });

  it("an empty body is not a valid event", async () => {
    const { token } = await makeSource();
    const res = await app.request(ingestPathFor(token), { method: "POST" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "bad-payload" });
  });

  it("never lets a payload reach a prototype through an admin path", async () => {
    // matchPath is admin config, but the walk refuses prototype segments on its
    // own, so a loosened schema cannot turn a payload into a pollution probe.
    const { token } = await makeSource({ matchField: "hostname", matchPath: "constructor.name" } as never);
    const res = await post(token, { constructor: { name: "web-1" }, __proto__: { hostname: "x" } });
    expect(res.status).toBe(200);
    const r = await row(res.json.inboundId as number);
    expect(r.attempts.find((a) => a.kind === "match_server")!.ok).toBe(false);
    expect(r.matchedServerId).toBeNull();
  });
});

// ─── Dedupe: a sender stuck in a retry loop must not multiply its effects ───

describe("ingest dedupe", () => {
  it("collapses a repeated dedupePath value into one row and reports the duplicate", async () => {
    const { token } = await makeSource({ dedupePath: "event.uid" });
    const first = await post(token, { event: { uid: "abc-123" }, n: 1 });
    expect(first.status).toBe(200);
    expect(first.json.duplicate).toBeUndefined();

    const second = await post(token, { event: { uid: "abc-123" }, n: 2 });
    expect(second.status).toBe(200);
    expect(second.json.duplicate).toBe(true);
    expect(second.json.inboundId).toBe(first.json.inboundId);
    expect(await prisma.webhookInbound.count()).toBe(1);
  });

  it("is per source, not global: two sources may use the same delivery id", async () => {
    const a = await makeSource({ dedupePath: "uid" });
    const b = await makeSource({ dedupePath: "uid" });
    expect((await post(a.token, { uid: "same" })).json.duplicate).toBeUndefined();
    const second = await post(b.token, { uid: "same" });
    expect(second.json.duplicate).toBeUndefined();
    expect(await prisma.webhookInbound.count()).toBe(2);
  });

  it("falls back to the X-RackMap-Event-Id header when no dedupePath is wired", async () => {
    const { token } = await makeSource();
    const hdr = { [WEBHOOK_EVENT_ID_HEADER]: "deliv-77" };
    const first = await post(token, { a: 1 }, hdr);
    const second = await post(token, { a: 2 }, hdr);
    expect(second.json).toMatchObject({ duplicate: true, inboundId: first.json.inboundId });
    expect(await prisma.webhookInbound.count()).toBe(1);
  });

  it("no dedupe key at all means no dedupe (a legitimate choice)", async () => {
    const { token } = await makeSource();
    expect((await post(token, { a: 1 })).json.duplicate).toBeUndefined();
    expect((await post(token, { a: 1 })).json.duplicate).toBeUndefined();
    expect(await prisma.webhookInbound.count()).toBe(2);
  });

  it("a duplicate does not re-run its actions", async () => {
    const tag = await prisma.tag.create({ data: { name: `inh-t-${uniq()}` } });
    const server = await makeServer({ hostname: "inh-dedup.test.example.com" });
    const { token } = await makeSource({
      dedupePath: "uid",
      matchField: "hostname",
      matchPath: "host",
      noteTemplate: "retried {{uid}}",
      tagIds: [tag.id],
    });
    const body = { uid: "u1", host: "inh-dedup.test.example.com" };
    expect((await post(token, body)).status).toBe(200);
    const remarkAfterFirst = (await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).remark;
    expect(await prisma.serverTag.count({ where: { serverId: server.id } })).toBe(1);

    expect((await post(token, body)).json.duplicate).toBe(true);
    const after = await prisma.server.findUniqueOrThrow({ where: { id: server.id } });
    expect(after.remark).toBe(remarkAfterFirst);
    expect(await prisma.serverTag.count({ where: { serverId: server.id } })).toBe(1);
  });
});

// ─── What a payload may cause (all of it admin-authored) ────────────────────

describe("ingest match / note / tag", () => {
  it("matches by hostname and appends the admin's note without overwriting the human's", async () => {
    const server = await makeServer({ hostname: "inh-web1.test.example.com", remark: "Managed by Ada. Do not delete." });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "labels.instance", noteTemplate: "Alert: {{alert}} fired" });
    const res = await post(token, { labels: { instance: "inh-web1.test.example.com" }, alert: "disk full" });
    expect(res.status).toBe(200);
    expect(res.json.actions).toEqual(["record", "match_server", "note"]);

    const r = await row(res.json.inboundId as number);
    expect(r.matchedServerId).toBe(server.id);
    const after = await prisma.server.findUniqueOrThrow({ where: { id: server.id } });
    expect(after.remark).toContain("Managed by Ada. Do not delete.");
    expect(after.remark).toContain("- Alert: disk full fired");
    expect(after.remark!.indexOf("Managed by Ada")).toBeLessThan(after.remark!.indexOf("Alert: disk full"));
  });

  it("renders array indices and marks missing placeholders, never raw JSON or undefined", async () => {
    const server = await makeServer({ hostname: "inh-web2.test.example.com", remark: null });
    const { token } = await makeSource({
      matchField: "hostname",
      matchPath: "hosts.0.name",
      noteTemplate: "{{hosts.0.state}} / {{nothing.here}} / n={{count}}",
    });
    const res = await post(token, { hosts: [{ name: "inh-web2.test.example.com", state: "down" }], count: 3 });
    expect(res.status).toBe(200);
    const after = await prisma.server.findUniqueOrThrow({ where: { id: server.id } });
    expect(after.remark).toBe("- down / — / n=3");
  });

  it("strips control characters so a payload cannot forge extra remark lines", async () => {
    const server = await makeServer({ hostname: "inh-web3.test.example.com", remark: "real note" });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", noteTemplate: "state {{state}}" });
    await post(token, { host: "inh-web3.test.example.com", state: "down\n- [ADMIN] approved by boss" });
    const after = await prisma.server.findUniqueOrThrow({ where: { id: server.id } });
    // scalarize replaces control characters, so the injected CRLF never becomes a
    // second line: one pre-existing human line plus one webhook line, always.
    const lines = (after.remark ?? "").split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("real note");
    expect(lines[1]).toBe("- state down - [ADMIN] approved by boss");
    expect(after.remark).toContain("approved by boss"); // the text survives, de-fanged
  });

  it("keeps the tail of a long remark (the newest line is the useful one)", async () => {
    const long = "H".repeat(3_000);
    const server = await makeServer({ hostname: "inh-web4.test.example.com", remark: long });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", noteTemplate: "NEW {{why}}" });
    await post(token, { host: "inh-web4.test.example.com", why: "rebooted" });
    const after = await prisma.server.findUniqueOrThrow({ where: { id: server.id } });
    // TAIL kept: the last WEBHOOK_NOTE_TAIL_CHARS of "old remark + note", so the
    // note survives and it is the OLDEST text that is lost. Head-truncating here
    // (what `truncate` does) dropped the note entirely while still reporting the
    // note action as successful.
    const expected = `${long}\n- NEW rebooted`.slice(-WEBHOOK_NOTE_TAIL_CHARS);
    expect(after.remark).toBe(expected);
    expect(after.remark!.endsWith("- NEW rebooted")).toBe(true);
  });

  it("adds tags idempotently (senders retry)", async () => {
    const tagA = await prisma.tag.create({ data: { name: `inh-a-${uniq()}` } });
    const tagB = await prisma.tag.create({ data: { name: `inh-b-${uniq()}` } });
    const server = await makeServer({ hostname: "inh-web5.test.example.com" });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", tagIds: [tagA.id, tagB.id] });
    for (let i = 0; i < 3; i++) {
      const res = await post(token, { host: "inh-web5.test.example.com", i });
      expect(res.status).toBe(200);
      expect(res.json.actions).toContain("tag");
    }
    expect(await prisma.serverTag.count({ where: { serverId: server.id } })).toBe(2);
  });

  it("records a failed attempt when the match value points at no server", async () => {
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", noteTemplate: "saw {{host}}" });
    const res = await post(token, { host: "does-not-exist.example.com" });
    expect(res.status, "the sender is not at fault; the POST is still accepted").toBe(200);
    expect(res.json.actions).toEqual(["record"]);
    const r = await row(res.json.inboundId as number);
    const failed = r.attempts.find((a) => a.kind === "match_server")!;
    expect(failed.ok).toBe(false);
    expect(failed.detail).toContain("No server with hostname");
    expect(r.matchedServerId).toBeNull();
  });

  it("records a failed attempt when the path holds no usable value", async () => {
    const { token } = await makeSource({ matchField: "ip", matchPath: "missing.path" });
    const res = await post(token, { other: 1 });
    expect(res.status).toBe(200);
    const r = await row(res.json.inboundId as number);
    expect(r.attempts.find((a) => a.kind === "match_server")!.detail).toContain("No usable value at path");
  });

  it("refuses to guess between two servers with the same hostname", async () => {
    await makeServer({ hostname: "inh-twin.test.example.com" });
    const twin = await makeServer({ hostname: "inh-twin.test.example.com" });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", noteTemplate: "touched {{host}}" });
    const res = await post(token, { host: "inh-twin.test.example.com" });
    expect(res.status).toBe(200);
    const r = await row(res.json.inboundId as number);
    expect(r.matchedServerId).toBeNull();
    expect(r.attempts.find((a) => a.kind === "match_server")!.detail).toContain("refusing to guess");
    expect(await prisma.server.findUniqueOrThrow({ where: { id: twin.id } })).toMatchObject({ remark: "human note" });
  });

  it("matches by ip and by domain too", async () => {
    const byIp = await makeServer({ ip: "203.0.113.77" });
    const s1 = await makeSource({ matchField: "ip", matchPath: "ip" });
    expect((await row((await post(s1.token, { ip: "203.0.113.77" })).json.inboundId as number)).matchedServerId).toBe(byIp.id);

    const byDomain = await makeServer({ domain: "inh-acme.test" });
    const s2 = await makeSource({ matchField: "domain", matchPath: "customer" });
    expect((await row((await post(s2.token, { customer: "inh-acme.test" })).json.inboundId as number)).matchedServerId).toBe(byDomain.id);
  });

  it("ignores a soft-deleted server rather than annotating a ghost", async () => {
    const server = await makeServer({ hostname: "inh-dead.test.example.com" });
    await prisma.server.update({ where: { id: server.id }, data: { deletedAt: new Date() } });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host" });
    const res = await post(token, { host: "inh-dead.test.example.com" });
    expect((await row(res.json.inboundId as number)).matchedServerId).toBeNull();
  });

  it("a payload cannot name a server that was not wired: matchPath picks the field, nothing else", async () => {
    const wired = await makeServer({ hostname: "inh-wired.test.example.com" });
    const other = await makeServer({ hostname: "inh-other.test.example.com" });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host" });
    // A payload offering its own serverId, hostname and runbook name changes nothing.
    const res = await post(token, { host: "inh-wired.test.example.com", serverId: other.id, runbook: "wipe-everything", target: other.hostname });
    const r = await row(res.json.inboundId as number);
    expect(r.matchedServerId).toBe(wired.id);
    expect(r.actions).not.toContain("runbook_dispatch");
  });

  it("buildNote bounds the rendered note", () => {
    const note = buildNote("x {{v}}", { v: "a".repeat(10_000) });
    expect(note.length).toBeLessThanOrEqual(400 * 2);
    expect(buildNote("{{miss}}", {})).toBe("—");
  });
});

// ─── The gated action: runbook dispatch ─────────────────────────────────────

describe("ingest runbook dispatch", () => {
  it("REFUSES a runbook that is not marked webhook-dispatchable, and still accepts the POST", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: false });
    const { token } = await makeSource({ runbookId: rb.id });

    const res = await post(token, { a: 1 });
    expect(res.status, "200 so a sender does not redeliver everything while the admin decides").toBe(200);
    expect(res.json.actions).toContain("runbook_blocked");
    expect(await prisma.runbookRun.count()).toBe(0);

    const r = await row(res.json.inboundId as number);
    const blocked = r.attempts.find((a) => a.kind === "runbook_blocked")!;
    expect(blocked.ok).toBe(false);
    expect(blocked.detail).toContain("not marked webhook-dispatchable");

    const audit = await prisma.auditLog.findFirst({ where: { action: "webhook_source.runbook_blocked", entityId: String((await prisma.webhookSource.findFirstOrThrow()).id) } });
    expect(audit, "a probe for a dispatchable runbook belongs in the security trail").not.toBeNull();
    expect(audit!.category).toBe("security");
    expect(audit!.actorId).toBeNull();
  });

  it("un-marking a runbook stops dispatch immediately (kill switch)", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true });
    const { token } = await makeSource({ runbookId: rb.id });
    expect((await post(token, { n: 1 })).json.actions).toContain("runbook_dispatch");
    expect(await prisma.runbookRun.count()).toBe(1);

    await prisma.runbook.update({ where: { id: rb.id }, data: { webhookDispatchable: false } });
    const res = await post(token, { n: 2 });
    expect(res.json.actions).toContain("runbook_blocked");
    expect(await prisma.runbookRun.count(), "no new run after the mark was removed").toBe(1);
  });

  it("a deleted runbook blocks rather than crashing", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true });
    const { token } = await makeSource({ runbookId: rb.id });
    await prisma.runbook.update({ where: { id: rb.id }, data: { deletedAt: new Date() } });
    const res = await post(token, { a: 1 });
    expect(res.status).toBe(200);
    expect(res.json.actions).toContain("runbook_blocked");
    expect(await prisma.runbookRun.count()).toBe(0);
  });

  it("dispatches a marked, approval-free runbook as a webhook run with NO requester", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true, requireApproval: false, runAs: "sshUser" });
    const { token } = await makeSource({ runbookId: rb.id });

    const res = await post(token, { a: 1 });
    expect(res.json.actions).toContain("runbook_dispatch");
    const run = await prisma.runbookRun.findFirstOrThrow();
    const r = await row(res.json.inboundId as number);
    expect(r.runbookRunId).toBe(run.id);
    expect(run.triggeredBy).toBe("webhook");
    // Nobody to approve yourself with: self-approval is structurally impossible.
    expect(run.requestedById).toBeNull();
    expect(run.status).toBe("queued");
    expect(run.dryRun).toBe(false);
    expect(await prisma.runbookHostResult.count({ where: { runId: run.id } })).toBe(1);
  });

  it("a marked runbook that requires approval still lands in pending_approval", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true, requireApproval: true });
    const { token } = await makeSource({ runbookId: rb.id });
    const res = await post(token, { a: 1 });
    expect(res.json.actions).toContain("runbook_dispatch");

    const run = await prisma.runbookRun.findFirstOrThrow();
    expect(run.status).toBe("pending_approval");
    expect(run.requestedById).toBeNull();
    const attempt = (await row(res.json.inboundId as number)).attempts.find((a) => a.kind === "runbook_dispatch")!;
    expect(attempt.detail).toContain("waiting for approval by a second person");
    expect(attempt.ok).toBe(true);
  });

  it("a marked root runbook also waits for approval (an unattended caller has no rights)", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true, requireApproval: false, runAs: "root" });
    const { token } = await makeSource({ runbookId: rb.id });
    await post(token, { a: 1 });
    const run = await prisma.runbookRun.findFirstOrThrow();
    expect(run.runAs).toBe("root");
    expect(run.status, "runAs root needs runbook:approve, which an anonymous caller does not have").toBe("pending_approval");
  });

  it("parameters come only from admin-named payload paths and are validated", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({
      serverIds: [server.id],
      dispatchable: true,
      parameters: [
        { name: "TARGET_PATH", type: "string", required: true },
        { name: "FORCE", type: "boolean", required: false, default: "false" },
      ],
    });
    const { token } = await makeSource({ runbookId: rb.id, runbookParams: { TARGET_PATH: "p.payload.dir" } });
    const res = await post(token, { p: { payload: { dir: "/srv/app" } } });
    expect(res.json.actions).toContain("runbook_dispatch");
    const run = await prisma.runbookRun.findFirstOrThrow();
    expect((run.params as Record<string, string>).TARGET_PATH).toBe("/srv/app");
    expect((run.params as Record<string, string>).FORCE).toBe("false");
  });

  it("blocks when an admin-named parameter has no value in the payload", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true, parameters: [{ name: "TARGET_PATH", type: "string", required: true }] });
    const { token } = await makeSource({ runbookId: rb.id, runbookParams: { TARGET_PATH: "missing.dir" } });
    const res = await post(token, { unrelated: 1 });
    expect(res.json.actions).toContain("runbook_blocked");
    expect((await row(res.json.inboundId as number)).attempts.find((a) => a.kind === "runbook_blocked")!.detail).toContain('no value for runbook parameter "TARGET_PATH"');
    expect(await prisma.runbookRun.count()).toBe(0);
  });

  it("a payload value that fails the runbook's own validation stops the run", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true, parameters: [{ name: "MODE", type: "enum", enumValues: ["safe", "full"], required: true }] });
    const { token } = await makeSource({ runbookId: rb.id, runbookParams: { MODE: "mode" } });
    const res = await post(token, { mode: "yolo" });
    expect(res.json.actions).toContain("runbook_blocked");
    expect((await row(res.json.inboundId as number)).attempts.find((a) => a.kind === "runbook_blocked")!.detail).toContain("parameters are invalid");
    expect(await prisma.runbookRun.count()).toBe(0);
  });

  it("a runbook whose selector matches nothing is refused with a recorded reason", async () => {
    const orphan = await prisma.runbook.create({
      data: { name: `inh-orphan-${uniq()}`, script: "echo hi", targetSelector: { serverIds: [999999] }, webhookDispatchable: true },
    });
    const { token } = await makeSource({ runbookId: orphan.id });
    const res = await post(token, { a: 1 });
    expect(res.json.actions).toContain("runbook_blocked");
    expect((await row(res.json.inboundId as number)).attempts.find((a) => a.kind === "runbook_blocked")!.detail).toContain("matches no servers");
    expect(await prisma.runbookRun.count()).toBe(0);
  });

  it("one source can never reach a different runbook than the one it names", async () => {
    const server = await makeServer();
    const marked = await makeRunbook({ serverIds: [server.id], dispatchable: true, requireApproval: false });
    const wired = await makeRunbook({ serverIds: [server.id], dispatchable: false, requireApproval: false });
    const { token } = await makeSource({ runbookId: wired.id });
    // The payload naming another runbook (by id and by name) has no effect.
    const res = await post(token, { runbookId: marked.id, runbook: marked.name, id: marked.id });
    const r = await row(res.json.inboundId as number);
    expect(r.actions).toContain("runbook_blocked");
    const run = await prisma.runbookRun.findFirst();
    expect(run, "the marked runbook must not run just because a payload asked for it").toBeNull();
  });

  it("dispatching is audited in the security trail with names, not payload values", async () => {
    const server = await makeServer();
    const rb = await makeRunbook({ serverIds: [server.id], dispatchable: true, parameters: [{ name: "SECRET_PATH", type: "secret", required: false }] });
    const { token } = await makeSource({ runbookId: rb.id, runbookParams: { SECRET_PATH: "creds.token" } });
    const res = await post(token, { creds: { token: "super-secret-token-value" } });
    expect(res.json.actions).toContain("runbook_dispatch");

    const audit = await prisma.auditLog.findFirst({ where: { action: "runbook.webhook_dispatch" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(audit!.afterJson ?? "").not.toContain("super-secret-token-value");
    // Only the parameter NAME is audited, never its value.
    expect(audit!.afterJson ?? "").toContain("SECRET_PATH");

    const run = await prisma.runbookRun.findFirstOrThrow();
    expect(JSON.stringify(run.params)).not.toContain("super-secret-token-value");
    const ingestAudit = await prisma.auditLog.findFirst({ where: { action: "webhook_source.ingest" } });
    expect(ingestAudit!.afterJson ?? "").not.toContain("super-secret-token-value");
  });

  it("a plain record-only POST is not audited (the inbound log already is the record)", async () => {
    const { token } = await makeSource();
    for (let i = 0; i < 3; i++) await post(token, { n: i });
    expect(await prisma.webhookInbound.count()).toBe(3);
    expect(await prisma.auditLog.count({ where: { action: "webhook_source.ingest" } })).toBe(0);
  });

  it("an inventory-changing POST IS audited, with no actor", async () => {
    await makeServer({ hostname: "inh-audit.test.example.com" });
    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", noteTemplate: "ping {{host}}" });
    await post(token, { host: "inh-audit.test.example.com" });
    const audit = await prisma.auditLog.findFirst({ where: { action: "webhook_source.ingest" } });
    expect(audit).not.toBeNull();
    expect(audit!.category).toBe("security");
    expect(audit!.actorId).toBeNull();
    expect(audit!.afterJson ?? "").toContain("note");
  });
});

// ─── Limits: one broken sender must not cost the whole box ──────────────────

describe("ingest rate limits", () => {
  it("per source: 429 with Retry-After, and only ONE recorded row per window", async () => {
    const max = env.WEBHOOK_INBOUND_RATE_LIMIT_MAX;
    const { token } = await makeSource();
    let firstDenied = -1;
    for (let i = 0; i < max + 3; i++) {
      const res = await post(token, { i });
      if (res.status === 429) {
        firstDenied = i;
        expect(res.json.reason).toBe("rate-limited");
        expect(Number(res.retryAfter)).toBeGreaterThanOrEqual(1);
        break;
      }
      expect(res.status).toBe(200);
    }
    expect(firstDenied, "the limit must actually bite").toBeGreaterThan(0);

    const blocked = await prisma.webhookInbound.findMany({ where: { reason: "rate-limited" }, include: { attempts: true } });
    expect(blocked, "a rate-limited window costs one row, not one per blocked request").toHaveLength(1);
    expect(blocked[0]!.statusCode).toBe(429);
    expect(blocked[0]!.outcome).toBe("rejected");
    expect(await prisma.auditLog.count({ where: { action: "webhook_source.ingest_denied" } })).toBe(1);
    // Accepted traffic is what filled the budget, plus the one recorded rejection.
    expect(await prisma.webhookInbound.count()).toBe(firstDenied + 1);
  });

  it("per source: another token has its own budget", async () => {
    const max = env.WEBHOOK_INBOUND_RATE_LIMIT_MAX;
    const a = await makeSource();
    const b = await makeSource();
    const hammer = async (token: string, n: number) => {
      let denied = 0;
      for (let i = 0; i < n; i++) if ((await post(token, { i })).status === 429) denied++;
      return denied;
    };
    // Exhaust a's window with a body small enough to stay fast.
    expect(await hammer(a.token, max + 2)).toBe(2);
    const bRes = await post(b.token, { hello: 1 });
    expect(bRes.status, "one broken integration must not lock out the others").toBe(200);
  });

  it("per peer: a caller hammering UNKNOWN tokens is cut off and writes nothing", async () => {
    // In-process requests have no socket, so every request here is the same
    // peer. This exercises the real ceiling (WEBHOOK_INBOUND_PEER_RATE_LIMIT_MAX)
    // with the real number of requests: ~300 in-process POSTs cost well under a
    // second, and it is the only honest way to test a limiter whose budget is
    // frozen at import time.
    const max = env.WEBHOOK_INBOUND_PEER_RATE_LIMIT_MAX;
    const { token } = await makeSource();
    let denied = 0;
    const started = Date.now();
    for (let i = 0; i < max + 5; i++) {
      // Unknown 22-char tokens: no source row, so only the peer limiter can act.
      const fake = `${String(i).padStart(4, "0")}${"k".repeat(18)}`;
      const res = await post(fake, { i });
      if (res.status === 429) denied++;
    }
    expect(denied, `${max}+5 anonymous attempts must include refusals`).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await prisma.webhookInbound.count(), "an unknown token must never write a row, limited or not").toBe(0);
    // And a legitimate source is refused too, from the same exhausted peer bucket.
    expect(await post(token, { a: 1 })).toMatchObject({ status: 429 });
  });

  it("a source-level 429 for an UNKNOWN token records nothing at all", async () => {
    const max = env.WEBHOOK_INBOUND_RATE_LIMIT_MAX;
    const token = "q".repeat(43);
    let denied = 0;
    for (let i = 0; i < max + 2; i++) if ((await post(token, { i })).status === 429) denied++;
    expect(denied).toBeGreaterThan(0);
    expect(await prisma.webhookInbound.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "webhook_source.ingest_denied" } })).toBe(0);
  });

  it("resetRateLimits() clears both ingest buckets (a limiter that cannot be reset cannot be tested)", async () => {
    const max = env.WEBHOOK_INBOUND_RATE_LIMIT_MAX;
    const { token } = await makeSource();
    for (let i = 0; i < max + 1; i++) await post(token, { i });
    expect((await post(token, { x: 1 })).status).toBe(429);
    resetRateLimits();
    expect((await post(token, { x: 2 })).status).toBe(200);
  });
});

// ─── Ingest and maintenance windows ────────────────────────────────────────

describe("ingest and maintenance windows", () => {
  it("an active window does NOT suppress inbound ingest (chosen semantics)", async () => {
    const server = await makeServer({ hostname: "inh-maint.test.example.com" });
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: `inh-w-${uniq()}`,
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 60,
        startsAt: new Date(Date.now() - 5 * MIN),
        endsAt: new Date(Date.now() + 55 * MIN),
        scope: "server",
        targets: { createMany: { data: [{ kind: "server", targetId: server.id }] } },
        suppressAlerts: true,
        suppressDependents: true,
        enabled: true,
      },
    });
    await materializeOccurrences(w.id);
    invalidateCoverageCache();

    const { token } = await makeSource({ matchField: "hostname", matchPath: "host", noteTemplate: "collector said {{state}}" });
    const res = await post(token, { host: "inh-maint.test.example.com", state: "cpu high" });
    // Inbound ingest records/annotates inventory; it is not a notification, so
    // windows (which suppress NOTIFICATIONS) do not apply. services/webhooks/
    // suppression.ts is deliberately outbound-only. If this ever changes, this
    // test is the one that must be re-decided, not deleted.
    expect(res.status).toBe(200);
    expect(res.json.actions).toEqual(["record", "match_server", "note"]);
    expect((await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).remark).toContain("cpu high");
  });
});

// ─── The log itself ─────────────────────────────────────────────────────────

describe("inbound log retention", () => {
  it("prunes by age and keeps the newest WEBHOOK_INBOUND_KEEP rows per source", async () => {
    const { id: sourceId, token } = await makeSource();
    for (let i = 0; i < 3; i++) await post(token, { i });
    expect(await prisma.webhookInbound.count()).toBe(3);

    const savedDays = env.WEBHOOK_INBOUND_RETENTION_DAYS;
    const savedKeep = env.WEBHOOK_INBOUND_KEEP;
    (env as { WEBHOOK_INBOUND_RETENTION_DAYS: number }).WEBHOOK_INBOUND_RETENTION_DAYS = 1;
    try {
      const old = new Date(Date.now() - 3 * 24 * 60 * MIN);
      const first = await prisma.webhookInbound.findFirstOrThrow({ where: { sourceId }, orderBy: { id: "asc" } });
      await prisma.webhookInbound.update({ where: { id: first.id }, data: { createdAt: old } });
      expect(await pruneInboundLog()).toBe(1);
      expect(await prisma.webhookInbound.count()).toBe(2);

      // Count cap: 5 rows, keep 10 (the floor) => nothing goes; keep 5 rows => the oldest boundary goes.
      for (let i = 0; i < 4; i++) await post(token, { more: i });
      (env as { WEBHOOK_INBOUND_KEEP: number }).WEBHOOK_INBOUND_KEEP = savedKeep; // 1000 -> no count pruning
      expect(await pruneInboundLog()).toBe(0);
      expect(await prisma.webhookInbound.count()).toBe(6);
      (env as { WEBHOOK_INBOUND_KEEP: number }).WEBHOOK_INBOUND_KEEP = 3;
      expect(await pruneInboundLog()).toBe(3);
      expect(await prisma.webhookInbound.count()).toBe(3);
    } finally {
      (env as { WEBHOOK_INBOUND_RETENTION_DAYS: number }).WEBHOOK_INBOUND_RETENTION_DAYS = savedDays;
      (env as { WEBHOOK_INBOUND_KEEP: number }).WEBHOOK_INBOUND_KEEP = savedKeep;
    }
  });

  it("does not prune another source's rows when enforcing a count cap", async () => {
    const a = await makeSource();
    const b = await makeSource();
    for (let i = 0; i < 4; i++) {
      await post(a.token, { i });
      await post(b.token, { i });
    }
    const savedKeep = env.WEBHOOK_INBOUND_KEEP;
    try {
      (env as { WEBHOOK_INBOUND_KEEP: number }).WEBHOOK_INBOUND_KEEP = 4;
      expect(await pruneInboundLog()).toBe(0);
      (env as { WEBHOOK_INBOUND_KEEP: number }).WEBHOOK_INBOUND_KEEP = 3;
      const pruned = await pruneInboundLog();
      expect(pruned).toBe(2);
      expect(await prisma.webhookInbound.count({ where: { sourceId: a.id } })).toBe(3);
      expect(await prisma.webhookInbound.count({ where: { sourceId: b.id } })).toBe(3);
    } finally {
      (env as { WEBHOOK_INBOUND_KEEP: number }).WEBHOOK_INBOUND_KEEP = savedKeep;
    }
  });
});
