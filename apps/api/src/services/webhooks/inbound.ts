import { createHash, randomBytes } from "node:crypto";
import {
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_NOTE_MAX_CHARS,
  WEBHOOK_NOTE_TAIL_CHARS,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  webhookSourceWiringIssues,
  type WebhookInboundDto,
  type WebhookInboundListQuery,
  type WebhookInboundListResponse,
  type WebhookInboundReason,
  type WebhookSourceCreateInput,
  type WebhookSourceDto,
  type WebhookSourceUpdateInput,
  type WebhookActionKind,
  type WebhookInboundAttemptDto,
} from "@inv/shared";
import { Prisma } from "@prisma/client";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { conflict, notFound, validationError } from "../../lib/errors.js";
import { decryptSecretDetailed, encryptSecret } from "../../lib/crypto.js";
import { writeAuditDirect } from "../../lib/audit.js";
import { canonicalTraceparent } from "../../lib/otel.js";
import { verifyWebhookSignature } from "../alerting/formatters/webhook.js";
import { sanitizeError, truncate } from "../alerting/formatters/common.js";
import { requestUnattendedRun } from "../../modules/runbooks/runbook.service.js";
import { parseJsonBody, readPayloadPath, scalarize, type JsonValue } from "./payload-path.js";

/**
 * Inbound webhooks: an anonymous POST against a bearer token, turned into a row
 * and (only where an admin wired it) into a bounded set of actions.
 *
 * ── THE TRUST MODEL, stated honestly ───────────────────────────────────────
 *  - The ingest token IS the credential. Anyone holding it can post as that
 *    source. It is a bearer secret — not an identity, not a user, and not
 *    revocable per-holder. Rotating it is the only way to cut off a leak.
 *  - An HMAC signature proves one thing: the sender knows the source's signing
 *    secret. It says nothing about WHO they are. Where the same secret lives in
 *    a third-party dashboard, several people "are" that sender.
 *  - Replay is BOUNDED, not prevented. We verify the HMAC over the RAW body and
 *    accept it only when `X-RackMap-Timestamp` is within
 *    WEBHOOK_INBOUND_MAX_SKEW_SECONDS of our clock, in either direction. There is
 *    deliberately no nonce/replay cache, so a body+headers captured inside that
 *    window CAN be replayed and will look identical. The per-source dedupe key
 *    catches the common case (a sender that retries with a stable delivery id)
 *    and nothing more. Anyone documenting this must not claim more.
 *  - A payload can never name an action, a server or a runbook. All three were
 *    chosen by an admin when wiring the source; a payload can only supply a VALUE
 *    for a path the admin already named, and only for a match that already
 *    exists. An inbound webhook can therefore only ever do what an admin wired it
 *    to do.
 *  - Where that wiring includes a runbook, the runbook's own approval rules still
 *    apply and are re-read per request (`Runbook.webhookDispatchable`, then
 *    requestUnattendedRun). Refusing is the default: no mark, no run.
 *  - Rate limits and payload caps protect RackMap's database and the sender's own
 *    secret from attackers AND from honest-but-broken integrations. They are not
 *    a courtesy.
 *
 * ── Failure responses ──────────────────────────────────────────────────────
 * An unknown token is a plain 404 (same rule as heartbeat pings and public
 * status pages): it must not look like an authentication challenge, and it must
 * not confirm which tokens exist. A known-but-disabled source is also 404, for
 * the same reason: "this integration exists but is switched off" is information.
 * Everything else answers 4xx with a machine `reason` from
 * WEBHOOK_INBOUND_REASONS, because a sender who cannot debug a rejected POST
 * turns it off.
 *
 * Every POST is recorded — including refusals — because "why didn't my alert
 * arrive?" is answered from this table, and an unrecorded rejection is
 * unanswerable. Recorded rows are capped (WEBHOOK_INBOUND_KEEP_BYTES) and aged
 * out, since raw third-party payloads are the least trustworthy text we store.
 */

// ─── Token material ──────────────────────────────────────────────────────────

export interface IngestTokenMaterial {
  token: string;
  tokenHash: string;
  tokenEnc: string;
  tokenPrefix: string;
}

/**
 * 32 random bytes, base64url (43 chars) — the same shape as a heartbeat token or
 * status-page link, because this is the third unauthenticated surface in the app
 * and one convention is easier to reason about than three.
 *
 * sha256 hex is the LOOKUP key (so a DB read by token never needs the app key);
 * the raw token lives only in the v3-encrypted copy, which is what makes
 * "reveal token" possible without storing it in the clear. v3 rather than vault
 * v2 for the same reason as every other system secret: an anonymous request has
 * no operator vault session.
 */
export function generateIngestToken(): IngestTokenMaterial {
  const token = randomBytes32Base64Url();
  return {
    token,
    tokenHash: hashIngestToken(token),
    tokenEnc: encryptSecret(token),
    tokenPrefix: `${token.slice(0, 4)}…${token.slice(-2)}`,
  };
}

function randomBytes32Base64Url(): string {
  return randomBytes(32).toString("base64url");
}

/** sha256 hex of a token, for the lookup. */
export function hashIngestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Same shape as every other secret we mint for a human to paste into a dashboard. */
export function generateSigningSecret(): string {
  return randomBytes32Base64Url();
}

export function openSourceSecret(secretEnc: string | null): { ok: true; secret: string } | { ok: false; reason: string } {
  if (!secretEnc) return { ok: false, reason: "This source has no signing secret" };
  const res = decryptSecretDetailed(secretEnc);
  if (!res.ok) {
    return {
      ok: false,
      reason:
        res.reason === "decryption-failed"
          ? "The stored signing secret does not decrypt (was APP_ENCRYPTION_KEY changed?) — set a new one"
          : "The stored signing secret is in an unsupported format — set a new one",
    };
  }
  return { ok: true, secret: res.plaintext };
}

/**
 * Masked hint for the list view and the audit trail: 4 + 2 characters, same
 * convention as a token prefix, enough to tell two secrets apart and useless to
 * an attacker.
 */
export function secretHintFor(secret: string): string {
  if (secret.length <= 6) return "••••";
  return `${secret.slice(0, 4)}…${secret.slice(-2)}`;
}

// ─── CRUD ────────────────────────────────────────────────────────────────────

const sourceSelect = {
  id: true,
  name: true,
  description: true,
  tokenHash: true,
  tokenEnc: true,
  tokenPrefix: true,
  secretEnc: true,
  secretHint: true,
  enabled: true,
  requireSignature: true,
  matchField: true,
  matchPath: true,
  noteTemplate: true,
  tagIds: true,
  runbookId: true,
  runbookParams: true,
  dedupePath: true,
  maxBodyBytes: true,
  createdAt: true,
  updatedAt: true,
  runbook: { select: { id: true, name: true, requireApproval: true, webhookDispatchable: true } },
} satisfies Prisma.WebhookSourceSelect;

type SourceRow = Prisma.WebhookSourceGetPayload<{ select: typeof sourceSelect }>;

export const WEBHOOK_SOURCE_SELECT = sourceSelect;

/**
 * Token material for one source, recovered from the encrypted copy. `reveal`
 * audited at the route; `ingestPath` is only ever sent on create/rotate/reveal.
 */
export function toSourceDto(row: SourceRow, ingestPath: string | null = null): WebhookSourceDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tokenPrefix: row.tokenPrefix,
    hasSecret: !!row.secretEnc,
    secretHint: row.secretHint,
    enabled: row.enabled,
    requireSignature: row.requireSignature,
    matchField: row.matchField as WebhookSourceDto["matchField"],
    matchPath: row.matchPath,
    noteTemplate: row.noteTemplate,
    tagIds: row.tagIds,
    tagNames: [],
    runbookId: row.runbookId,
    runbookName: row.runbook?.name ?? null,
    // Surfaced in the list so a source wired to an unmarked runbook is visibly
    // broken instead of silently doing nothing.
    runbookDispatchable: row.runbook?.webhookDispatchable ?? false,
    runbookRequiresApproval: row.runbook?.requireApproval ?? false,
    runbookParams: asRecord(row.runbookParams) as Record<string, string>,
    dedupePath: row.dedupePath,
    maxBodyBytes: row.maxBodyBytes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ingestPath,
  };
}

/** Names for the tag ids, resolved separately so `sourceSelect` stays a single shape. */
export async function withSourceNames(rows: SourceRow[]): Promise<WebhookSourceDto[]> {
  const allIds = [...new Set(rows.flatMap((r) => r.tagIds))];
  const tags = allIds.length ? await prisma.tag.findMany({ where: { id: { in: allIds } }, select: { id: true, name: true } }) : [];
  const byId = new Map(tags.map((t) => [t.id, t.name]));
  return rows.map((r) => {
    const dto = toSourceDto(r);
    return { ...dto, tagNames: r.tagIds.map((id) => byId.get(id) ?? `#${id}`) };
  });
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Rejects wiring that would silently do nothing (see webhookSourceWiringIssues). */
function assertWiring(input: { matchField?: string; matchPath?: string | null; noteTemplate?: string | null; tagIds?: number[] }): void {
  const issues = webhookSourceWiringIssues(input as Parameters<typeof webhookSourceWiringIssues>[0]);
  if (issues.length) throw validationError(issues.join("; "));
}

async function assertTagsExist(tagIds: number[]): Promise<void> {
  if (tagIds.length === 0) return;
  const n = await prisma.tag.count({ where: { id: { in: tagIds } } });
  if (n !== new Set(tagIds).size) throw validationError("One or more selected tags no longer exist");
}

async function assertRunbookExists(id: number): Promise<void> {
  const rb = await prisma.runbook.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
  if (!rb) throw validationError("That runbook no longer exists");
}

/**
 * Parameter names must be names the runbook actually defines. Checked at SAVE
 * time rather than per POST so an admin discovers a typo while editing the form,
 * not in an inbound log after an incident went unhandled.
 */
async function assertRunbookParamNames(runbookId: number, params: Record<string, string> | undefined): Promise<void> {
  if (!params || Object.keys(params).length === 0) return;
  const rb = await prisma.runbook.findFirst({ where: { id: runbookId, deletedAt: null }, select: { parameters: true } });
  if (!rb) throw validationError("That runbook no longer exists");
  const defs = Array.isArray(rb.parameters) ? (rb.parameters as Array<{ name?: unknown }>) : [];
  const known = new Set(defs.map((d) => (typeof d?.name === "string" ? d.name : "")));
  const unknown = Object.keys(params).filter((k) => !known.has(k));
  if (unknown.length) {
    throw validationError(`Runbook has no parameter(s): ${unknown.sort().join(", ")}`);
  }
}

export async function createSource(
  input: WebhookSourceCreateInput,
  actorId: string | null,
): Promise<{ dto: WebhookSourceDto; token: string; signingSecret: string | null }> {
  assertWiring(input);
  await assertTagsExist(input.tagIds);
  if (input.runbookId) {
    await assertRunbookExists(input.runbookId);
    await assertRunbookParamNames(input.runbookId, input.runbookParams);
  }

  const token = generateIngestToken();
  const signingSecret = input.secret ?? null;
  const row = await prisma.webhookSource.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      tokenHash: token.tokenHash,
      tokenEnc: token.tokenEnc,
      tokenPrefix: token.tokenPrefix,
      secretEnc: signingSecret ? encryptSecret(signingSecret) : null,
      secretHint: signingSecret ? secretHintFor(signingSecret) : null,
      enabled: input.enabled ?? true,
      requireSignature: input.requireSignature ?? false,
      matchField: input.matchField,
      matchPath: input.matchPath ?? null,
      noteTemplate: input.noteTemplate ?? null,
      tagIds: input.tagIds,
      runbookId: input.runbookId ?? null,
      runbookParams: (input.runbookParams ?? undefined) as object | undefined,
      dedupePath: input.dedupePath ?? null,
      maxBodyBytes: input.maxBodyBytes ?? null,
      createdById: actorId,
    },
    select: sourceSelect,
  });
  // The token is in this answer and nowhere else in plaintext. Nothing about it
  // appears in the audit row: a bearer secret must not end up in the audit log.
  return {
    dto: toSourceDto(row, ingestPathFor(token.token)),
    token: token.token,
    signingSecret,
  };
}

export async function updateSource(id: number, input: WebhookSourceUpdateInput): Promise<WebhookSourceDto> {
  const before = await prisma.webhookSource.findUnique({ where: { id }, select: sourceSelect });
  if (!before) throw notFound("Webhook source");

  const merged = {
    matchField: input.matchField ?? before.matchField,
    matchPath: input.matchPath !== undefined ? input.matchPath : before.matchPath,
    noteTemplate: input.noteTemplate !== undefined ? input.noteTemplate : before.noteTemplate,
    tagIds: input.tagIds ?? before.tagIds,
  };
  assertWiring(merged);
  if (input.tagIds) await assertTagsExist(input.tagIds);
  const runbookId = input.runbookId !== undefined ? input.runbookId : before.runbookId;
  if (runbookId) {
    await assertRunbookExists(runbookId);
    await assertRunbookParamNames(runbookId, input.runbookParams ?? (asRecord(before.runbookParams) as Record<string, string>));
  }

  const data: Prisma.WebhookSourceUncheckedUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description;
  if (input.enabled !== undefined) data.enabled = input.enabled;
  if (input.requireSignature !== undefined) data.requireSignature = input.requireSignature;
  data.matchField = merged.matchField;
  data.matchPath = merged.matchPath;
  data.noteTemplate = merged.noteTemplate;
  if (input.tagIds !== undefined) data.tagIds = input.tagIds;
  if (input.runbookId !== undefined) data.runbookId = input.runbookId;
  if (input.runbookParams !== undefined) data.runbookParams = input.runbookParams as object;
  if (input.dedupePath !== undefined) data.dedupePath = input.dedupePath;
  if (input.maxBodyBytes !== undefined) data.maxBodyBytes = input.maxBodyBytes;

  if (input.secret !== undefined) {
    if (input.secret === null) {
      data.secretEnc = null;
      data.secretHint = null;
    } else {
      data.secretEnc = encryptSecret(input.secret);
      data.secretHint = secretHintFor(input.secret);
    }
  }

  const row = await prisma.webhookSource.update({ where: { id }, data, select: sourceSelect });
  void before;
  return toSourceDto(row);
}

export async function rotateToken(id: number): Promise<{ dto: WebhookSourceDto; token: string }> {
  const before = await prisma.webhookSource.findUnique({ where: { id }, select: { id: true, tokenPrefix: true } });
  if (!before) throw notFound("Webhook source");
  const token = generateIngestToken();
  const row = await prisma.webhookSource.update({
    where: { id },
    data: { tokenHash: token.tokenHash, tokenEnc: token.tokenEnc, tokenPrefix: token.tokenPrefix },
    select: sourceSelect,
  });
  return { dto: toSourceDto(row, ingestPathFor(token.token)), token: token.token };
}

/** Shows the existing token again. Not an escalation: whoever can rotate can remake it. */
export async function revealToken(id: number): Promise<string> {
  const row = await prisma.webhookSource.findUnique({ where: { id }, select: { id: true, tokenEnc: true } });
  if (!row) throw notFound("Webhook source");
  const opened = decryptSecretDetailed(row.tokenEnc);
  if (!opened.ok) throw conflict("The stored token could not be decrypted (APP_ENCRYPTION_KEY changed). Rotate it instead.");
  return opened.plaintext;
}

/**
 * What the audit trail stores about a source. Deliberately no token, no hash and
 * no secret: `tokenPrefix`/`secretHint` say which credential changed, which is
 * all a reader needs, and audit rows are readable by anyone with `audit.read`.
 */
export function auditViewSource(dto: WebhookSourceDto): Record<string, unknown> {
  return {
    name: dto.name,
    tokenPrefix: dto.tokenPrefix,
    hasSecret: dto.hasSecret,
    secretHint: dto.secretHint,
    enabled: dto.enabled,
    requireSignature: dto.requireSignature,
    matchField: dto.matchField,
    matchPath: dto.matchPath,
    noteTemplate: dto.noteTemplate,
    tagIds: dto.tagIds,
    runbookId: dto.runbookId,
    runbookParams: dto.runbookParams,
    dedupePath: dto.dedupePath,
    maxBodyBytes: dto.maxBodyBytes,
  };
}

export async function sourceNameTaken(name: string, exceptId?: number): Promise<boolean> {
  const n = await prisma.webhookSource.count({ where: { name, ...(exceptId ? { id: { not: exceptId } } : {}) } });
  return n > 0;
}

/** Path relative to the API origin; the route is mounted before apiKeyAuth. */
export function ingestPathFor(token: string): string {
  return `/api/v1/events/ingest/${token}`;
}

/** Path built from a stored prefix — used only for display fallbacks. */
export function ingestPathOf(row: { tokenEnc: string }): string | null {
  const opened = decryptSecretDetailed(row.tokenEnc);
  return opened.ok ? ingestPathFor(opened.plaintext) : null;
}

// ─── The ingest request itself ───────────────────────────────────────────────

/** What the route hands in after it has read the body under its own size cap. */
export interface IngestRequest {
  token: string;
  rawBody: string | null;
  /**
   * The body kept growing past the accept cap without announcing it. Refused as
   * `too-large` (see the note below on why truncation is not an option here).
   */
  overCap?: boolean;
  /** True when the STORED copy is shorter than what arrived (KEEP_BYTES cap). */
  bodyTruncated: boolean;
  contentType: string | null;
  contentLength: number | null;
  remoteIp: string | null;
  userAgent: string | null;
  /** Lower-cased header map. Only what the source identified itself by. */
  headers: Record<string, string>;
  now?: Date;
}

export interface IngestResult {
  status: 200 | 202 | 400 | 404 | 413 | 429;
  reason?: WebhookInboundReason;
  message?: string;
  inboundId?: number;
  actions?: WebhookActionKind[];
  duplicate?: boolean;
}

/** Header names worth keeping: identity, idempotency, and nothing else. */
const WEBHOOK_DELIVERY_ID_HEADER_NAME = "x-rackmap-delivery";
const KEPT_HEADERS = [WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER, WEBHOOK_DELIVERY_ID_HEADER_NAME, "user-agent", "content-type"];

/**
 * The whole inbound pipeline. Never throws for a reason a caller can cause; it
 * answers, and it always records the answer first when a source was identified.
 */
export async function ingest(req: IngestRequest): Promise<IngestResult> {
  const now = req.now ?? new Date();
  const started = Date.now();

  if (req.token.length < 22 || req.token.length > 64) return { status: 404 };
  const source = await prisma.webhookSource.findUnique({ where: { tokenHash: hashIngestToken(req.token) }, select: sourceSelect });
  // Unknown and disabled both answer 404, and neither is recorded: a row per
  // guess against a nonexistent token would be a free way to grow the table.
  if (!source || !source.enabled) return { status: 404 };

  const identity = {
    sourceId: source.id,
    remoteIp: req.remoteIp,
    userAgent: truncateOr(req.userAgent, 300),
    contentType: truncateOr(req.contentType, 120),
    contentLength: req.contentLength,
  };

  const body = req.rawBody ?? "";
  const signatureHeader = req.headers[lower(WEBHOOK_SIGNATURE_HEADER)];
  const timestampHeader = req.headers[lower(WEBHOOK_TIMESTAMP_HEADER)];

  // Refusing an oversized body rather than truncating it is deliberate. A
  // heartbeat log may be cut short harmlessly; here the signature covers the
  // exact bytes that arrived, so a silently truncated body of a SIGNING sender can
  // never verify, and the operator would be told "bad signature" for what is
  // really "you sent too much".
  const cap = Math.min(env.WEBHOOK_INBOUND_MAX_BODY_BYTES, source.maxBodyBytes ?? env.WEBHOOK_INBOUND_MAX_BODY_BYTES);
  // Three ways to be too big, all answered the same way: an announced length over
  // the cap, an unannounced body that grew past the read cap (`overCap`), and —
  // the one a per-source cap makes reachable — a body that fit the global read
  // cap but is over THIS source's lower one. Measuring the bytes we actually hold
  // is the only check that covers all three.
  const received = body ? Buffer.byteLength(body, "utf8") : 0;
  if (req.overCap || (req.contentLength ?? 0) > cap || received > cap) {
    return await reject(source.id, "too-large", now, identity, started, `Body exceeds this source's limit of ${cap} bytes`);
  }
  // Timestamp window FIRST, before the HMAC work: it is the cheapest check, and it
  // is the whole replay defence. Applied whenever a signature is present (a stale
  // signed POST must not be verifiable) and required whenever the source demands a
  // signature at all.
  if (signatureHeader !== undefined || source.requireSignature) {
    const ts = parseUnixSeconds(timestampHeader);
    if (ts === null) {
      return await reject(source.id, "stale-timestamp", now, identity, started, "Missing or unparseable X-RackMap-Timestamp");
    }
    const skew = Math.abs(Math.floor(now.getTime() / 1000) - ts);
    if (skew > env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS) {
      return await reject(
        source.id,
        "stale-timestamp",
        now,
        identity,
        started,
        `Timestamp is ${skew}s from our clock (limit ${env.WEBHOOK_INBOUND_MAX_SKEW_SECONDS}s). Is the sender's clock on NTP?`,
      );
    }
  }

  const opened = openSourceSecret(source.secretEnc);
  if (source.requireSignature && !opened.ok) {
    // Wiring problem, not the sender's fault: refuse rather than accept unsigned.
    return await reject(source.id, "no-signature", now, identity, started, opened.reason);
  }
  if (source.requireSignature && signatureHeader === undefined) {
    return await reject(source.id, "no-signature", now, identity, started, "This source requires a signature");
  }
  if (signatureHeader !== undefined) {
    if (!opened.ok) {
      return await reject(source.id, "bad-signature", now, identity, started, opened.reason);
    }
    // The window check above already ran. verifyWebhookSignature compares
    // constant-time and covers `ts + "." + rawBody`, so both the body and the
    // timestamp are authenticated by one HMAC over the bytes we actually received.
    const ok = verifyWebhookSignature(opened.secret, timestampHeader ?? "", body, signatureHeader);
    if (!ok) return await reject(source.id, "bad-signature", now, identity, started, "Signature does not match the raw body");
  }

  // ── Accepted as far as authentication goes. Parse the payload. ────────────
  const parsed = body ? parseJsonBody(body) : { ok: false as const, error: "Empty body" };
  const payload = parsed.ok ? (parsed.value as JsonValue) : null;
  if (req.rawBody && !parsed.ok) {
    return await reject(source.id, "bad-payload", now, identity, started, parsed.error);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return await reject(source.id, "bad-payload", now, identity, started, "Body must be a JSON object");
  }

  // ── Dedupe. Key = admin-named payload path, else the sender's idempotency
  //    header. Absent both = no dedupe, which is a legitimate choice. ───────
  const dedupeRaw =
    (source.dedupePath ? scalarize(readPayloadPath(payload, source.dedupePath), 200) : null) ??
    scalarize(req.headers[lower(WEBHOOK_EVENT_ID_HEADER)] as JsonValue | undefined, 200);
  const dedupeHash = dedupeRaw ? createHash("sha256").update(`${source.id}:${dedupeRaw}`, "utf8").digest("hex") : null;

  const keptHeaders: Record<string, string> = {};
  for (const h of KEPT_HEADERS) {
    const v = req.headers[lower(h)];
    if (v !== undefined) keptHeaders[lower(h)] = truncate(v, 300);
  }

  const base = {
    sourceId: source.id,
    dedupeHash,
    contentType: identity.contentType,
    contentLength: identity.contentLength,
    // Raw text is kept (not only the parsed object) because the signature covers
    // it, so the log can answer "what exactly did we verify?" months later.
    rawBody: truncate(body.replace(/\u0000/g, ""), env.WEBHOOK_INBOUND_KEEP_BYTES) || null,
    bodyTruncated: req.bodyTruncated,
    payload: payload as object,
    headers: keptHeaders as unknown as object,
    remoteIp: identity.remoteIp,
    userAgent: identity.userAgent,
    deliveryId: dedupeRaw,
    latencyMs: 0,
  };

  if (dedupeHash) {
    const dupe = await prisma.webhookInbound.findUnique({
      where: { sourceId_dedupeHash: { sourceId: source.id, dedupeHash } },
      select: { id: true },
    });
    if (dupe) {
      // Not re-recorded: the original row already describes this delivery, and a
      // sender stuck in a retry loop must not be able to grow the log per retry.
      return { status: 200, inboundId: dupe.id, duplicate: true, actions: ["record"] };
    }
  }

  // ── Actions. `record` is unconditional and always first. ─────────────────
  const actions: WebhookActionKind[] = ["record"];
  const attemptRows: Prisma.WebhookInboundAttemptCreateManyInboundInput[] = [
    { kind: "record", ok: true, detail: truncate(`${body.length} bytes recorded`, 500) },
  ];
  let matchedServerId: number | null = null;
  let runbookRunId: number | null = null;

  if (source.matchField !== "none" && source.matchPath) {
    const outcome = await applyMatchAndAnnotate(source, payload, attemptRows);
    actions.push(...outcome.actions);
    matchedServerId = outcome.serverId;
  } else {
    attemptRows.push({ kind: "match_server", ok: true, detail: "No matching configured (matchField none): record only" });
  }

  if (source.runbookId) {
    // T3-OTEL: a sender's `traceparent` is trace context, not payload. It is
    // canonicalized here ( parse + re-serialize → null when malformed ) so an
    // anonymous sender can never store an arbitrary-length string on the run,
    // and it is NOT added to KEPT_HEADERS (inbound rows keep identity only).
    const outcome = await dispatchRunbook(source, payload, canonicalTraceparent(req.headers["traceparent"]));
    actions.push(outcome.kind);
    runbookRunId = outcome.runId;
    attemptRows.push(outcome.attempt);
  }

  const latencyMs = Date.now() - started;

  // Audit the actions, not the POST. `record` alone is already fully described by
  // the inbound row (which is searchable in the UI), so auditing every accepted
  // POST would duplicate the inbound log into the audit log at the sender's
  // request rate. What an auditor needs from the audit trail is "inventory changed
  // / a runbook was caused, by an anonymous caller, via source N" — so audit only
  // when something beyond recording happened.
  const notable = actions.filter((a) => a === "note" || a === "tag" || a === "runbook_dispatch" || a === "runbook_blocked");
  if (notable.length > 0) {
    await writeAuditDirect({
      ctx: { actorId: null, actorEmail: null, ip: req.remoteIp },
      category: "security",
      action: "webhook_source.ingest",
      entity: "WebhookSource",
      entityId: String(source.id),
      after: {
        sourceName: source.name,
        actions: notable,
        matchedServerId,
        runbookRunId,
        deliveryId: dedupeRaw,
      },
    }).catch((err) => console.warn("[webhooks] ingest audit failed:", (err as Error).message));
  }

  let inboundId: number;
  try {
        const row = await prisma.webhookInbound.create({
      data: {
        ...base,
        outcome: "accepted",
        statusCode: 200,
        actions: actions as unknown as object,
        matchedServerId,
        runbookRunId,
        latencyMs,
        attempts: { createMany: { data: attemptRows } },
      },
      select: { id: true },
    });
    inboundId = row.id;
  } catch (err) {
    // Race: the same dedupe key arrived twice concurrently. The unique index is
    // the arbiter, and the loser reports a duplicate rather than a 500.
    if (isUniqueViolation(err)) {
      const dupe = await prisma.webhookInbound.findUnique({
        where: { sourceId_dedupeHash: { sourceId: source.id, dedupeHash: dedupeHash ?? "" } },
        select: { id: true },
      });
      if (dupe) return { status: 200, inboundId: dupe.id, duplicate: true, actions: ["record"] };
    }
    throw err;
  }

  return { status: 200, inboundId, actions };
}

/**
 * Matches one server by an admin-chosen field + payload path, then appends the
 * admin's note and adds the admin's tags. Both are non-destructive and bounded.
 *
 * A note is APPENDED to the human's remark, never written over it, and the tail
 * is kept because the newest line is the one a person reading the field wants.
 * An absent or ambiguous match is recorded as a failed attempt — silently doing
 * nothing is the failure mode an operator cannot debug.
 */
async function applyMatchAndAnnotate(
  source: { id: number; matchField: string; matchPath: string | null; noteTemplate: string | null; tagIds: number[] },
  payload: JsonValue,
  attempts: Prisma.WebhookInboundAttemptCreateManyInboundInput[],
): Promise<{ actions: WebhookActionKind[]; serverId: number | null }> {
  const actions: WebhookActionKind[] = [];
  const rawValue = scalarize(readPayloadPath(payload, source.matchPath!), 254);
  if (!rawValue) {
    attempts.push({ kind: "match_server", ok: false, detail: `No usable value at path "${source.matchPath}"` });
    return { actions, serverId: null };
  }

  const field = source.matchField as "hostname" | "ip" | "domain";
  const where =
    field === "hostname" ? { hostname: rawValue, deletedAt: null } : field === "ip" ? { ip: rawValue, deletedAt: null } : { domain: rawValue, deletedAt: null };
  const matches = await prisma.server.findMany({ where, select: { id: true }, take: 2 });
  if (matches.length === 0) {
    attempts.push({ kind: "match_server", ok: false, detail: `No server with ${field} "${truncate(rawValue, 120)}"` });
    return { actions, serverId: null };
  }
  if (matches.length > 1) {
    // Ambiguity is refused, not guessed: two hosts answering the same name means
    // the inventory disagrees, and picking one would be a coin flip with a
    // production host on the table.
    attempts.push({ kind: "match_server", ok: false, detail: `${matches.length} servers match ${field} "${truncate(rawValue, 120)}"; refusing to guess` });
    return { actions, serverId: null };
  }
  const server = matches[0]!;
  actions.push("match_server");
  attempts.push({ kind: "match_server", ok: true, detail: `Matched by ${field}`, serverId: server.id });

  if (source.noteTemplate) {
    const note = buildNote(source.noteTemplate, payload);
    const current = await prisma.server.findUnique({ where: { id: server.id }, select: { remark: true } });
    const line = `- ${note}`;
    const next = keepTail(`${(current?.remark ?? "").trim()}\n${line}`.trim(), WEBHOOK_NOTE_TAIL_CHARS);
    await prisma.server.update({ where: { id: server.id }, data: { remark: next } });
    actions.push("note");
    attempts.push({ kind: "note", ok: true, detail: `Appended ${Math.min(note.length, WEBHOOK_NOTE_MAX_CHARS)} chars, remark now ${next.length}`, serverId: server.id });
  }

  if (source.tagIds.length > 0) {
    // Idempotent by construction: the composite primary key means re-adding is a
    // no-op, which matters because senders retry.
    await prisma.serverTag.createMany({ data: source.tagIds.map((tagId) => ({ serverId: server.id, tagId })), skipDuplicates: true });
    actions.push("tag");
    attempts.push({ kind: "tag", ok: true, detail: `Ensured ${source.tagIds.length} tag(s)`, serverId: server.id });
  }

  return { actions, serverId: server.id };
}

/**
 * Renders the admin's note template. Placeholders are `{{dotted.path}}`, exactly
 * the subset `readPayloadPath` can resolve (own properties, numeric array
 * indices, no prototype segments), and every substituted value is scalarized
 * (control characters removed, bounded by WEBHOOK_NOTE_MAX_CHARS).
 *
 * Never string-concatenated JSON, never eval'd, never allowed to grow past the
 * overall remark tail budget applied by the caller.
 */
export function buildNote(template: string, payload: JsonValue): string {
  const rendered = template.replace(/\{\{\s*([A-Za-z0-9_.\-$]{1,200})\s*\}\}/g, (_m, path: string) => {
    const v = scalarize(readPayloadPath(payload, path), WEBHOOK_NOTE_MAX_CHARS);
    return v ?? "—";
  });
  return truncate(rendered, WEBHOOK_NOTE_MAX_CHARS * 2);
}

/**
 * Runbook dispatch, and the reason this whole file needs its own header comment.
 *
 * The order of the checks IS the security property, so they are explicit here:
 *
 *  1. The runbook must still exist (a deleted one cannot run).
 *  2. `Runbook.webhookDispatchable` must be true AT THIS MOMENT — an admin marked
 *     this specific runbook, and un marking it is an immediate kill switch.
 *     Absent or false ⇒ refused, recorded as `runbook_blocked`, audited, and the
 *     POST itself is still accepted (200) so a sender does not start
 *     re-delivering everything while the admin decides.
 *  3. The source must name this exact runbook (`source.runbookId`), which is what
 *     stops one source's payload from reaching a different runbook.
 *  4. Parameters come only from admin-named payload paths. Values are validated by
 *     the runbook's own parameter definitions.
 *  5. requestUnattendedRun() then applies the runbook's NORMAL approval rules
 *     against an actor with no permissions and no id, so requireApproval and
 *     runAs:"root" both land in `pending_approval` — and the null requester makes
 *     self-approval structurally impossible. A webhook cannot execute an
 *     unapproved runbook; it can only ever file the request.
 */
async function dispatchRunbook(
  source: { id: number; name: string; runbookId: number | null; runbookParams: unknown },
  payload: JsonValue,
  traceParent: string | null,
): Promise<{ kind: WebhookActionKind; runId: number | null; attempt: Prisma.WebhookInboundAttemptCreateManyInboundInput }> {
  const runbookId = source.runbookId!;
  const rb = await prisma.runbook.findFirst({
    where: { id: runbookId, deletedAt: null },
    select: { id: true, name: true, webhookDispatchable: true, requireApproval: true, runAs: true },
  });

  if (!rb) {
    return block(source, runbookId, null, "The runbook this source points at no longer exists");
  }
  if (!rb.webhookDispatchable) {
    return block(
      source,
      runbookId,
      rb.name,
      `Refused: runbook "${rb.name}" is not marked webhook-dispatchable (PUT /runbooks/${runbookId}/webhook-dispatchable)`,
    );
  }

  const params: Record<string, string> = {};
  for (const [name, path] of Object.entries(asRecord(source.runbookParams))) {
    if (typeof path !== "string") continue;
    const value = scalarize(readPayloadPath(payload, path), 500);
    if (value === null) {
      return block(source, runbookId, rb.name, `Refused: no value for runbook parameter "${name}" at payload path "${path}"`);
    }
    params[name] = value;
  }

  try {
    const { runId, status } = await requestUnattendedRun(runbookId, {
      actorLabel: `webhook source "${source.name}" (#${source.id})`,
      params,
      auditExtra: { sourceId: source.id, webhookRequiredApproval: rb.requireApproval, webhookRunAs: rb.runAs },
      traceParent,
    }, "webhook");
    return {
      kind: "runbook_dispatch",
      runId,
      attempt: {
        kind: "runbook_dispatch",
        ok: true,
        // Says whether an approval is still needed, because "the webhook fired"
        // does not mean "it ran", and the operator needs to know which happened.
        detail: `Run ${runId} ${status === "queued" ? "queued" : "created and waiting for approval by a second person"}`,
        runbookRunId: runId,
      },
    };
  } catch (err) {
    const msg = sanitizeError((err as Error).message ?? "runbook dispatch failed", 500);
    return block(source, runbookId, rb.name, `Refused: ${msg}`);
  }
}

/**
 * A refused runbook is audited as `webhook_source.runbook_blocked` in the
 * `security` category: a sender POSTing to a source that points at an unmarked
 * runbook is either a mis-wiring or someone probing for one, and both are worth
 * a security-trail row rather than only an inbound log entry.
 */
async function block(
  source: { id: number; name: string },
  runbookId: number,
  runbookName: string | null,
  detail: string,
): Promise<{ kind: WebhookActionKind; runId: null; attempt: Prisma.WebhookInboundAttemptCreateManyInboundInput }> {
  // An anonymous request has no operator to attribute, so the actor fields are
  // null and the cause is in `after` — the same shape the runbook scheduler's
  // audit rows use. Not an audit *failure* if it cannot be written, but also not
  // a reason to lose the inbound row: this runs before the row is created and
  // swallows its own error.
  await writeAuditDirect({
    ctx: { actorId: null, actorEmail: null, ip: null },
    category: "security",
    action: "webhook_source.runbook_blocked",
    entity: "WebhookSource",
    entityId: String(source.id),
    after: { sourceName: source.name, runbookId, runbookName, detail: truncate(detail, 500) },
  }).catch((err) => console.warn("[webhooks] runbook-blocked audit failed:", (err as Error).message));
  return { kind: "runbook_blocked", runId: null, attempt: { kind: "runbook_blocked", ok: false, detail: truncate(detail, 500) } };
}

/** Writes the rejection row (and its attempt) and returns the HTTP answer. */
async function reject(
  sourceId: number,
  reason: WebhookInboundReason,
  now: Date,
  identity: { remoteIp: string | null; userAgent: string | null; contentType: string | null; contentLength: number | null },
  started: number,
  detail: string,
): Promise<IngestResult> {
  const status: 400 | 413 | 429 = reason === "too-large" ? 413 : reason === "rate-limited" ? 429 : 400;
  const message = truncate(detail, 300);
  const row = await prisma.webhookInbound.create({
    data: {
      sourceId,
      outcome: "rejected",
      reason,
      statusCode: status,
      contentType: identity.contentType,
      contentLength: identity.contentLength,
      remoteIp: identity.remoteIp,
      userAgent: identity.userAgent,
      latencyMs: Date.now() - started,
      actions: ["record"] as unknown as object,
      attempts: { createMany: { data: [{ kind: "record", ok: false, detail: truncate(message, 500) }] } },
    },
    select: { id: true },
  });
  void now;
  return { status, reason, inboundId: row.id, message };
}

/**
 * Records a rate-limit rejection against an identified source. Separate from
 * reject() because the limiter fires before the handler has a source in hand; the
 * caller passes the id once it has resolved the token.
 */
export async function recordRateLimited(sourceId: number, remoteIp: string | null): Promise<IngestResult> {
  const row = await prisma.webhookInbound.create({
    data: {
      sourceId,
      outcome: "rejected",
      reason: "rate-limited",
      statusCode: 429,
      remoteIp,
      actions: ["record"] as unknown as object,
      attempts: { createMany: { data: [{ kind: "record", ok: false, detail: "Rate limited" }] } },
    },
    select: { id: true },
  });
  // One audit row per rate-limited window (the caller only records the first
  // rejection per window). A source being rate limited is worth a security-trail
  // row — it is either a broken retry loop or someone hammering one integration —
  // and the budget bounds how many rows either can produce.
  await writeAuditDirect({
    ctx: { actorId: null, actorEmail: null, ip: remoteIp },
    category: "security",
    action: "webhook_source.ingest_denied",
    entity: "WebhookSource",
    entityId: String(sourceId),
    after: { reason: "rate-limited", limit: env.WEBHOOK_INBOUND_RATE_LIMIT_MAX, windowMs: 60_000 },
  }).catch(() => {});
  return { status: 429, reason: "rate-limited", inboundId: row.id };
}

// ─── Read model for the admin UI ─────────────────────────────────────────────

const inboundSelect = {
  id: true,
  sourceId: true,
  outcome: true,
  reason: true,
  statusCode: true,
  contentType: true,
  contentLength: true,
  bodyTruncated: true,
  rawBody: true,
  payload: true,
  headers: true,
  remoteIp: true,
  userAgent: true,
  deliveryId: true,
  matchedServerId: true,
  actions: true,
  runbookRunId: true,
  latencyMs: true,
  createdAt: true,
  attempts: { orderBy: { id: "asc" as const }, select: { id: true, kind: true, ok: true, detail: true, serverId: true, runbookRunId: true, createdAt: true } },
} satisfies Prisma.WebhookInboundSelect;

type InboundRow = Prisma.WebhookInboundGetPayload<{ select: typeof inboundSelect }>;

export function toInboundDto(row: InboundRow): WebhookInboundDto {
  return {
    id: row.id,
    sourceId: row.sourceId,
    outcome: row.outcome as WebhookInboundDto["outcome"],
    reason: row.reason,
    statusCode: row.statusCode,
    contentType: row.contentType,
    contentLength: row.contentLength,
    bodyTruncated: row.bodyTruncated,
    rawBody: row.rawBody,
    headers: asRecord(row.headers) as Record<string, string>,
    remoteIp: row.remoteIp,
    userAgent: row.userAgent,
    deliveryId: row.deliveryId,
    matchedServerId: row.matchedServerId,
    actions: (Array.isArray(row.actions) ? row.actions : []) as WebhookActionKind[],
    runbookRunId: row.runbookRunId,
    latencyMs: row.latencyMs,
    createdAt: row.createdAt.toISOString(),
    attempts: row.attempts.map((a) => ({
      id: a.id,
      kind: a.kind as WebhookInboundAttemptDto["kind"],
      ok: a.ok,
      detail: a.detail,
      serverId: a.serverId,
      runbookRunId: a.runbookRunId,
      createdAt: a.createdAt.toISOString(),
    })),
  };
}

export async function listInbound(where: { sourceId?: number } & WebhookInboundListQuery): Promise<WebhookInboundListResponse> {
  const { sourceId, outcome, cursor, limit } = where;
  const rows = await prisma.webhookInbound.findMany({
    where: { ...(sourceId ? { sourceId } : {}), ...(outcome ? { outcome } : {}) },
    orderBy: [{ id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: inboundSelect,
  });
  const page = rows.slice(0, limit);
  return { items: page.map(toInboundDto), nextCursor: rows.length > limit ? page[page.length - 1]!.id : null };
}

/**
 * Age + count limits, both on purpose. Raw third-party payloads are the least
 * trustworthy text we store, and a chatty sender must not be able to grow the
 * table faster than the hourly prune shrinks it — so a source keeps the newest
 * WEBHOOK_INBOUND_KEEP rows regardless of age, and everything older than
 * WEBHOOK_INBOUND_RETENTION_DAYS goes.
 */
export async function pruneInboundLog(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - env.WEBHOOK_INBOUND_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const old = await prisma.webhookInbound.deleteMany({ where: { createdAt: { lt: cutoff } } });
  const ids = await prisma.webhookSource.findMany({ select: { id: true } });
  let extra = 0;
  for (const s of ids) {
    const Keep = env.WEBHOOK_INBOUND_KEEP;
    const oldest = await prisma.webhookInbound.findMany({ where: { sourceId: s.id }, orderBy: { id: "desc" }, skip: Keep, take: 1, select: { id: true } });
    const boundary = oldest[0];
    if (boundary) {
      const r = await prisma.webhookInbound.deleteMany({ where: { sourceId: s.id, id: { lte: boundary.id } } });
      extra += r.count;
    }
  }
  return old.count + extra;
}

// ─── Small helpers ───────────────────────────────────────────────────────────

function lower(s: string): string {
  return s.toLowerCase();
}

/** `truncate` is for strings; header values arriving here may be absent. */
function truncateOr(v: string | null | undefined, max: number): string | null {
  return v ? truncate(v, max) : null;
}

/**
 * Bounded with the TAIL kept, unlike `truncate`.
 *
 * A webhook note is appended to a human's remark because the newest thing said
 * about a host is the thing worth reading. Keeping the head (which `truncate`
 * does) would keep the old text and silently discard the note that was just
 * written, while still reporting the note as a successful action.
 */
function keepTail(s: string, max: number): string {
  return s.length <= max ? s : s.slice(s.length - max);
}

/** Unix seconds only. A millisecond clock is the single most common sender bug. */
export function parseUnixSeconds(raw: string | undefined): number | null {
  if (!raw) return null;
  const t = raw.trim();
  if (!/^\d{1,12}$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}

/** Kept for the route's declared-length guard. */
export const MAX_DECLARED_BODY_BYTES = 1_048_576;

/** Re-exported so the ingest route can reuse the same constant the DB write uses. */
export { conflict, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER };
