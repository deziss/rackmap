import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { env } from "../../env.js";
import { callerIdentity, fixedWindowCounter, rateLimit } from "../../middleware/rate-limit.js";
import { getClientIp } from "../../lib/client-ip.js";
import { prisma } from "../../db.js";
import { ingest, recordRateLimited, MAX_DECLARED_BODY_BYTES, type IngestResult } from "../../services/webhooks/inbound.js";

/**
 * Inbound webhook ingest — mounted at /api/v1/events/ingest, UNAUTHENTICATED,
 * BEFORE apiKeyAuth (see app.ts). The path token is the credential.
 *
 * Mounting position is not cosmetic. If this router sat after
 * `app.use("/api/v1/*", apiKeyAuth)`, a sender that also sends an `Authorization`
 * header of its own (many do — it is often where the HMAC key material lives)
 * would get a 401 from RackMap's API-key layer and never reach the handler that
 * knows about tokens. Same reason `/api/v1/public` and `/api/v1/ping` are
 * mounted there.
 *
 * Limits, and why each exists:
 *  - per peer (address), across ALL tokens: what makes token guessing pointless
 *    and stops one host flooding the endpoint. Keyed on `callerIdentity`, which
 *    falls back to the kernel-reported socket address (never a client-supplied
 *    `x-forwarded-for`, which anyone can rotate to mint fresh buckets).
 *  - per source (hashed token, so a raw token never becomes a map key): bounds
 *    what one broken integration can cost. Counted inside the handler rather
 *    than as middleware, because the answer must land in the inbound log — and
 *    only its FIRST rejection per window does, since a row per blocked request
 *    would let the very behaviour being limited grow the table without bound.
 *  - body: a declared length past absurd bounds gets 413 immediately; anything
 *    else is read up to min(WEBHOOK_INBOUND_MAX_BODY_BYTES, source.maxBodyBytes)
 *    and INGEST refuses a body over that cap rather than truncating it, because
 *    the HMAC covers the raw bytes and a truncated signed body can never verify.
 *
 * A signed source's failure modes all answer 4xx with a machine `reason`, so the
 * sender can debug it. An unknown or disabled token answers a plain 404, exactly
 * like a heartbeat ping: it must not look like an authentication challenge and it
 * must not confirm that a token exists.
 */

/**
 * Real tokens are exactly 43 base64url chars; the pattern bounds the index lookup.
 *
 * The segment must be NAMED (`/:token${TOKEN}`), not a bare `/{pattern}`: a
 * regex-only segment matches nothing, which silently unmounts the route so that
 * even a VALID ingest token answers a plain 404. Same convention as the
 * heartbeat pings (`heartbeat-ping.routes.ts`).
 */
const TOKEN = "{[A-Za-z0-9_-]{22,64}}";
const MINUTE_MS = 60_000;

/** Per peer address, across every token: bounds token guessing from one host. */
const peerLimit = rateLimit({
  windowMs: MINUTE_MS,
  max: env.WEBHOOK_INBOUND_PEER_RATE_LIMIT_MAX,
  key: (c) => `whpeer:${callerIdentity(c)}`,
  message: "Too many webhook deliveries from this address. Try again shortly.",
});

/** Per source. Keyed on the sha256 of the token, not the token itself. */
const sourceLimit = fixedWindowCounter({ windowMs: MINUTE_MS, max: env.WEBHOOK_INBOUND_RATE_LIMIT_MAX });

/** The limiter's own accounting, in the same headers every other limiter sends. */
function setRateHeaders(c: Context, hit: { remaining: number; resetAt: number }) {
  c.header("X-RateLimit-Limit", String(env.WEBHOOK_INBOUND_RATE_LIMIT_MAX));
  c.header("X-RateLimit-Remaining", String(hit.remaining));
  c.header("X-RateLimit-Reset", String(Math.ceil(hit.resetAt / 1000)));
}

type BodyRead = { body: string | null; truncated: boolean } | "too_large";

/**
 * Reads at most `max` bytes of the request body and cancels the rest, without
 * ever buffering more than `max`. The bytes must be exactly what the sender sent
 * (modulo the cap), because they are what the HMAC was computed over — so this
 * decodes the capped prefix and reports `truncated` rather than trying to be
 * clever about it.
 */
async function readCappedBody(c: Context, max: number): Promise<BodyRead> {
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DECLARED_BODY_BYTES) return "too_large";
  if (Number.isFinite(declared) && declared > max) return "too_large";

  const stream = c.req.raw.body;
  if (!stream) return { body: null, truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = max - total;
      if (value.byteLength > room) {
        if (room > 0) chunks.push(value.subarray(0, room));
        total += Math.max(room, 0);
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    // Whatever is left unread has to be drained or the socket stays half-open.
    if (truncated) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (total === 0) return { body: null, truncated };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    bytes.set(ch, offset);
    offset += ch.byteLength;
  }
  // Postgres `text` rejects NUL. A cut mid-character decodes to U+FFFD rather
  // than failing, which is fine: that body cannot verify a signature anyway.
  const body = new TextDecoder("utf-8").decode(bytes).replace(/\u0000/g, "");
  return { body, truncated };
}

/** Lower-cased header map. Only what a signed sender identifies itself by. */
function headerMap(c: Context): Record<string, string> {
  const out: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function respond(c: Context, r: IngestResult) {
  const body: Record<string, unknown> = { ok: r.status < 400 };
  if (r.inboundId !== undefined) body.inboundId = r.inboundId;
  if (r.actions) body.actions = r.actions;
  if (r.duplicate) body.duplicate = true;
  if (r.reason) body.reason = r.reason;
  if (r.message) body.message = r.message;
  return c.json(body, r.status as 200 | 202 | 400 | 404 | 413 | 429);
}

async function handle(c: Context) {
  const token = c.req.param("token") ?? "";
  const max = env.WEBHOOK_INBOUND_MAX_BODY_BYTES;

  // The rate-limit bucket key must not contain the raw token, so a heap dump or
  // a debug log of the limiter's Map cannot leak a live credential. Hashing the
  // token for the key costs one sha256 and gives a value with no meaning outside
  // this process.
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const hit = sourceLimit.hit(`whsrc:${tokenHash}`);
  const ip = getClientIp(c);

  if (!hit.allowed) {
    setRateHeaders(c, hit);
    c.header("Retry-After", String(hit.retryAfterSec));
    // Only the first rejection of the window is recorded, so the limit cannot be
    // used to grow the inbound log. An unknown token records nothing at all —
    // it has no source row, and creating one per guess is not an option.
    if (hit.firstRejection) {
      const recorded = await recordRejectedRateLimit(tokenHash, ip);
      if (recorded) return respond(c, recorded);
    }
    return c.json(
      { ok: false, reason: "rate-limited", message: `Too many deliveries for this source (${env.WEBHOOK_INBOUND_RATE_LIMIT_MAX}/min). Try again in ${hit.retryAfterSec}s.` },
      429,
    );
  }
  setRateHeaders(c, hit);

  const body = await readCappedBody(c, max);
  // "too_large" means the sender ANNOUNCED a length no ingest will accept, which
  // is answerable without touching the database. A body that grows past the cap
  // without announcing it arrives as `truncated` and is refused inside ingest(),
  // where the source is already resolved and the rejection can be recorded.
  if (body === "too_large") {
    return c.json(
      { ok: false, reason: "too-large", message: `Request body is larger than ${max} bytes. Post less, or send a smaller payload.` },
      413,
    );
  }

  const declared = Number(c.req.header("content-length"));
  const result = await ingest({
    token,
    rawBody: body.body,
    overCap: body.truncated,
    bodyTruncated: false,
    contentType: c.req.header("content-type") ?? null,
    contentLength: Number.isFinite(declared) ? declared : null,
    remoteIp: ip,
    userAgent: c.req.header("user-agent") ?? null,
    headers: headerMap(c),
  });
  return respond(c, result);
}

/** Records one rate-limit rejection, for a token that resolves to a real source. */
async function recordRejectedRateLimit(tokenHash: string, ip: string | null): Promise<IngestResult | null> {
  try {
    const row = await prisma.webhookSource.findUnique({ where: { tokenHash }, select: { id: true } });
    if (!row) return null;
    return await recordRateLimited(row.id, ip);
  } catch (err) {
    // A failed bookkeeping write must never turn a 429 into a 500.
    console.warn("[webhooks] rate-limit record failed:", (err as Error).message);
    return null;
  }
}

export const webhookIngestRoutes = new Hono().post(`/:token${TOKEN}`, peerLimit, handle);
