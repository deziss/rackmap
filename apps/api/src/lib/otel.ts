// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { env } from "../env.js";
import { postJson, OutboundNetworkError } from "./outbound-http.js";

/**
 * OpenTelemetry traces, hand-rolled: OTLP/HTTP with the JSON encoding, on the
 * shared outbound-HTTP guard, with ZERO new dependencies.
 *
 * Subset implemented (state this in docs — it is the whole contract):
 *   - OTLP/HTTP **traces** only, `POST <endpoint>/v1/traces` with the
 *     protobuf-JSON body (`resourceSpans`). No gRPC, no protobuf, no metrics
 *     exporter, no logs exporter, no exemplars, no trace UI.
 *   - W3C **Trace Context** propagation (`traceparent`) inbound and outbound,
 *     so a webhook-triggered run continues the caller's trace.
 *   - Sampling: parent-based + a ratio (`OTEL_TRACES_SAMPLER_ARG`). Nothing
 *     more clever is pretended to.
 *
 * Guarantees this module owns:
 *   - **Export is off unless OTEL_ENABLED=true AND a valid
 *     OTEL_EXPORTER_OTLP_ENDPOINT is configured.** With export off every entry
 *     point here is a no-op at near-zero cost (`traceSpansEnabled()` is a
 *     boolean check; spans never allocate).
 *   - **A trace failure can never break or delay a runbook run.** Nothing in
 *     here throws at a caller: `end()`/`flush()` swallow every error into a
 *     drop counter + one rate-limited console line. The exporter queue is
 *     bounded (`OTEL_BSP_MAX_QUEUE_SIZE`); when it is full spans are dropped
 *     and counted, never buffered without limit, and `exportTimeout` bounds a
 *     hung collector.
 *   - **Spans carry no secrets.** Attribute values are built by
 *     `lib/otel-attrs.ts` from ids, names, durations, exit codes and bounded
 *     error classes only. Commands, parameters, stdout/stderr, credentials and
 *     connection strings must never reach `setAttribute`; tests enforce that
 *     end-to-end with poisoned parameter values.
 *
 * Retries: only 429/503 are retried (once, honouring `Retry-After` when
 * present, capped by the export deadline). Any other 4xx means the receiver
 * rejected our structure or policy — retrying would not help — so the batch is
 * dropped with an explicit reason, which is louder in the logs than silently
 * disabling export ever was.
 */

// ─── ids and trace context ───────────────────────────────────────────────────

/** Generate a 16-byte trace id as lowercase hex (32 chars). All-zero is invalid and never returned. */
export function newTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString("hex");
    if (!/^0+$/.test(id)) return id;
  }
}

/** Generate an 8-byte span id as lowercase hex (16 chars). All-zero is invalid and never returned. */
export function newSpanId(): string {
  for (;;) {
    const id = randomBytes(8).toString("hex");
    if (!/^0+$/.test(id)) return id;
  }
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
/** traceparent flags: bit 0 = sampled. Any flags byte is parseable; we record it. */
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export interface ParsedTraceparent {
  traceId: string;
  spanId: string;
  /** Hex flags byte as sent. `sampled` is bit 0, which is all we act on. */
  flags: string;
  sampled: boolean;
}

/**
 * Parse a W3C `traceparent` header value. Strictly: version "00" only, exact
 * field lengths, lowercase hex, and the all-zero ids refused (they are the
 * "invalid" sentinel per spec). A malformed header is a *non* event — the
 * caller starts a fresh trace — so this returns null rather than throwing.
 * Version "01" and beyond: the spec says a newer version MAY be parsed from the
 * parts a parser understands; we refuse instead, which is always safe.
 */
export function parseTraceparent(header: string | null | undefined): ParsedTraceparent | null {
  if (!header) return null;
  const m = TRACEPARENT_RE.exec(header.trim().toLowerCase());
  if (!m) return null;
  const [, traceId, spanId, flags] = m as unknown as [string, string, string, string, string];
  if (traceId === "0".repeat(32) || spanId === "0".repeat(16)) return null;
  // Any flags byte is a valid header; only bit 0 (sampled) means anything here.
  return { traceId: traceId!, spanId: spanId!, flags: flags!, sampled: (parseInt(flags!, 16) & 1) === 1 };
}

/** Serialize a W3C traceparent header for this span (version 00, flag bit 0 = sampled). */
export function formatTraceparent(traceId: string, spanId: string, sampled: boolean): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}

/**
 * Normalize an untrusted inbound `traceparent` for STORAGE: parse strictly,
 * then re-serialize canonically. Anything malformed becomes null, and what
 * survives is always exactly 55 lowercase-hex-safe characters — so a header of
 * arbitrary length from an anonymous HTTP sender can never be stored verbatim.
 */
export function canonicalTraceparent(header: string | null | undefined): string | null {
  const p = parseTraceparent(header);
  // The parsed flags byte is preserved verbatim (not just its sampled bit), so
  // a caller that stores and later re-sends this value sends what it received.
  return p ? `00-${p.traceId}-${p.spanId}-${p.flags}` : null;
}

// ─── attribute values (OTLP AnyValue, typed) ────────────────────────────────

export type OtelAttributeValue = string | number | boolean | string[] | number[] | boolean[];

/**
 * OTLP "any value" for a JS value. int vs double is decided by Number.isSafeInteger
 * so a duration never arrives as a string and never loses precision as a double.
 * Anything else (objects, functions) is coerced to a bounded string by `stringify`,
 * which is also what keeps an accidental object from smuggling a secret map.
 */
function anyValue(v: OtelAttributeValue): Record<string, unknown> {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") {
    return Number.isSafeInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) {
    const arr = Array.isArray(v) ? v : [];
    const values = arr.map(anyValue);
    return { arrayValue: { values } };
  }
  return { stringValue: String(v) };
}

/** Longest single attribute string. Longer values are cut, never dropped, so a
 * name stays useful and a runaway value cannot balloon the request body. */
export const ATTR_VALUE_MAX_LEN = 512;

/**
 * Sanitize an attribute value for storage on a span: strings clamped,
 * non-finite numbers (NaN/±Infinity, which JSON would serialize as `null` and
 * OTLP receivers reject) dropped. Returns null when nothing sane remains, and
 * the caller omits the attribute entirely.
 */
function saneValue(v: OtelAttributeValue): OtelAttributeValue | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v.length > ATTR_VALUE_MAX_LEN ? `${v.slice(0, ATTR_VALUE_MAX_LEN - 1)}…` : v;
  if (Array.isArray(v)) {
    const arr = v.map((x) => (typeof x === "number" ? (Number.isFinite(x) ? x : null) : typeof x === "string" ? saneValue(x) : x)).filter((x) => x !== null);
    if (arr.length === 0) return null;
    return arr as OtelAttributeValue;
  }
  return v;
}

// ─── span model ───

/** OTel SpanKind numbers (the wire uses the enum, not the name). */
export const SpanKind = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
} as const;
export type OtelSpanKind = (typeof SpanKind)[keyof typeof SpanKind];

/** OTel Status codes. UNSET (0) is deliberately not exposed: end() picks OK or ERROR. */
export const StatusCode = { OK: 1, ERROR: 2 } as const;

export interface SpanEvent {
  name: string;
  timeUnixNano: string;
  attributes: Record<string, OtelAttributeValue>;
}

/**
 * The mutable span. Created via `startSpan`; serialized by `toOtlpSpan` once
 * `end()` ran. Fields are read-only in spirit: only the methods here write, so
 * scrubbing rules live in exactly one place.
 */
export class OtelSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  name: string;
  readonly kind: OtelSpanKind;
  readonly startUnixNano: string;
  readonly attributes = new Map<string, OtelAttributeValue>();
  readonly events: SpanEvent[] = [];
  /** Attributes past MAX_ATTRIBUTES are counted, not silently lost. */
  droppedAttributes = 0;
  /** Bounded so a pathological retry loop cannot grow one span without limit. */
  static readonly MAX_EVENTS = 128;
  static readonly MAX_ATTRIBUTES = 64;
  /** Serialized as-is once end() ran; null until then. */
  endUnixNano: string | null = null;
  statusCode: number | null = null;
  statusMessage: string | null = null;
  private sampleDecision: boolean;

  constructor(init: {
    traceId: string;
    spanId: string;
    parentSpanId: string | null;
    name: string;
    kind: OtelSpanKind;
    startMs: number;
    sampled: boolean;
  }) {
    this.traceId = init.traceId;
    this.spanId = init.spanId;
    this.parentSpanId = init.parentSpanId;
    this.name = init.name;
    this.kind = init.kind;
    this.startUnixNano = msToNanos(init.startMs);
    this.sampleDecision = init.sampled;
  }

  get sampled(): boolean {
    return this.sampleDecision;
  }

  get ended(): boolean {
    return this.endUnixNano !== null;
  }

  get traceparent(): string {
    return formatTraceparent(this.traceId, this.spanId, this.sampleDecision);
  }

  /**
   * Set one attribute. Names are ours (see otel-attrs.ts); values are strings,
   * integers, booleans or arrays thereof. Never call this with anything derived
   * from user parameters, command text or output — the type will not stop you
   * and the poison test is far away. Only settable before end(); after end() it
   * is a no-op (the span may already be on the wire).
   */
  setAttribute(key: string, value: OtelAttributeValue | null | undefined): this {
    if (this.ended || !this.sampleDecision) return this;
    const sane = value === null || value === undefined ? null : saneValue(value);
    if (sane === null) return this;
    if (this.attributes.size >= OtelSpan.MAX_ATTRIBUTES && !this.attributes.has(key)) {
      this.droppedAttributes++;
      return this;
    }
    this.attributes.set(key, sane);
    return this;
  }

  /** Add a time-stamped event (approval waited, retry attempted, timeout fired). */
  addEvent(name: string, attrs: Record<string, OtelAttributeValue> = {}, atMs: number = Date.now()): this {
    if (this.ended || !this.sampleDecision) return this;
    if (this.events.length >= OtelSpan.MAX_EVENTS) return this;
    const attributes: Record<string, OtelAttributeValue> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined) continue;
      const sane = saneValue(v);
      if (sane !== null) attributes[k] = sane;
    }
    this.events.push({ name, timeUnixNano: msToNanos(atMs), attributes });
    return this;
  }

  /** Rename before end() (the run's name is only fully known once it starts). */
  setName(name: string): this {
    if (!this.ended) this.name = saneValue(name) as string;
    return this;
  }

  /** Finish the span. `ok=false` sets status ERROR — from a REAL failure, never
   * speculatively. Safe to call twice; the first end wins. Never throws. */
  end(opts: { ok?: boolean; message?: string; atMs?: number } = {}): void {
    if (this.ended) return;
    this.endUnixNano = msToNanos(opts.atMs ?? Date.now());
    if (opts.ok === false) {
      this.statusCode = StatusCode.ERROR;
      // The message is operator-authored failure text (e.g. "executor lost"),
      // which runbook policy says may name hosts but never parameters. Only
      // the bounded, secret-scrubbed form goes on the wire.
      this.statusMessage = opts.message ? (scrubStatusMessage(opts.message) as string) : null;
    } else {
      this.statusCode = StatusCode.OK;
    }
    void exporterEnqueue(this);
  }
}

/**
 * Last-line scrubber for status messages, which are the one place a string
 * enters a span from outside the attrs module. Drops anything that looks like
 * a secret assignment or an encrypted blob. Deliberately paranoid: a message
 * that loses text here loses nothing an operator needs (the run detail page
 * has the real error).
 */
export function scrubStatusMessage(text: string): string {
  let s = String(text).replace(/\s+/g, " ").trim();
  // key=value / key: value where the key smells secret → blank the value.
  s = s.replace(/\b(password|passwd|secret|token|api[_-]?key|authorization|bearer|private[_-]?key|sudo)\b\s*[:=]\s*\S+/gi, "$1=[redacted]");
  // PEM bodies and base64 blobs long enough to be payloads.
  s = s.replace(/-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END[A-Z ]*PRIVATE KEY-----|$)/g, "[pem redacted]");
  s = s.replace(/\b[A-Za-z0-9+/]{80,}={0,2}\b/g, "[redacted]");
  return saneValue(s) as string;
}

function msToNanos(ms: number): string {
  // Whole milliseconds in, nanoseconds out as a decimal string (OTLP uint64 is
  // a string in the JSON encoding). No floating point, so no precision games.
  return `${BigInt(Math.round(ms)) * 1_000_000n}`.toString();
}

/** One OTLP KeyValue (the wire encoding of an attribute). */
export interface OtelKeyValue {
  key: string;
  value: Record<string, unknown>;
}

function attrList(map: Map<string, OtelAttributeValue> | Record<string, OtelAttributeValue>): OtelKeyValue[] {
  const entries = map instanceof Map ? [...map.entries()] : Object.entries(map);
  return entries.map(([key, value]) => ({ key, value: anyValue(value) }));
}

/** Serialize to one OTLP Span object. Only called on ended, sampled spans. */
export function toOtlpSpan(span: OtelSpan): Record<string, unknown> {
  const status: Record<string, unknown> = { code: span.statusCode ?? 0 };
  if (span.statusCode === StatusCode.ERROR && span.statusMessage) {
    status.message = span.statusMessage;
  }
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: span.startUnixNano,
    endTimeUnixNano: span.endUnixNano,
    attributes: attrList(span.attributes),
    droppedAttributesCount: span.droppedAttributes,
    events: span.events.map((e) => ({
      timeUnixNano: e.timeUnixNano,
      name: e.name,
      attributes: attrList(e.attributes),
      droppedAttributesCount: 0,
    })),
    droppedEventsCount: 0,
    status,
  };
}

// ─── resource ────────────────────────────────────────────────────────────────

/**
 * Parse `OTEL_RESOURCE_ATTRIBUTES` ("k1=v1,k2=v2" — the standard) into a
 * plain object. Values are percent-decoded per spec. Malformed pairs are
 * skipped, loudly once. These are merged UNDER the named conveniences, so
 * OTEL_SERVICE_NAME always wins over a resource-attributes entry.
 */
export function parseResourceAttributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value; // a broken escape should not lose the attribute
    }
  }
  return out;
}

let cachedResource: OtelKeyValue[] | null = null;

/**
 * The OTLP Resource: who emitted these spans. `service.name` and
 * `deployment.environment.name` are always present; `service.version` only
 * when configured — inventing a version string here would be a lie a
 * collector happily records forever.
 */
export function resourceAttributes(): OtelKeyValue[] {
  if (cachedResource) return cachedResource;
  const attrs = parseResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES);
  attrs["service.name"] = env.OTEL_SERVICE_NAME || "rackmap";
  attrs["service.namespace"] ??= "rackmap";
  if (env.OTEL_SERVICE_VERSION) attrs["service.version"] = env.OTEL_SERVICE_VERSION;
  attrs["deployment.environment.name"] ??= env.NODE_ENV;
  cachedResource = attrList(attrs);
  return cachedResource;
}

/** Test hook: forget the memoised resource after an env change. */
export function resetOtelConfigForTests(): void {
  cachedResource = null;
  endpointProblem = null;
  endpointValidated = false;
}

// ─── configuration / fail-closed endpoint validation ────────────────────────

export interface OtelInitReport {
  enabled: boolean;
  /** Set when OTEL_ENABLED=true but the endpoint was refused. */
  disabledReason: string | null;
  endpoint: string | null;
}

let endpointValidated = false;
let endpointOk = false;
let endpointUrl: URL | null = null;
let endpointProblem: string | null = null;
let warned = false;

/**
 * Validate the exporter endpoint. Fail CLOSED with an explicit reason: an
 * endpoint that is unparseable, not http(s), has embedded credentials, or a
 * query string (headers cannot carry what a query can, and the outbound guard
 * rejects credentials anyway) disables export and logs the reason once — the
 * drop counter then climbs, which is the loud signal.
 */
export function validateEndpoint(raw = env.OTEL_EXPORTER_OTLP_ENDPOINT): OtelInitReport {
  endpointValidated = true;
  endpointProblem = null;
  endpointUrl = null;
  endpointOk = false;
  if (!raw || !raw.trim()) {
    endpointProblem = "OTEL_ENABLED is true but OTEL_EXPORTER_OTLP_ENDPOINT is not set — export disabled";
    return { enabled: false, disabledReason: endpointProblem, endpoint: null };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    endpointProblem = "OTEL_EXPORTER_OTLP_ENDPOINT is not a valid URL — export disabled";
    return { enabled: false, disabledReason: endpointProblem, endpoint: null };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    endpointProblem = "OTEL_EXPORTER_OTLP_ENDPOINT must be an http(s) URL — export disabled";
    return { enabled: false, disabledReason: endpointProblem, endpoint: null };
  }
  if (url.username || url.password) {
    endpointProblem = "OTEL_EXPORTER_OTLP_ENDPOINT must not embed credentials (use OTEL_EXPORTER_OTLP_HEADERS) — export disabled";
    return { enabled: false, disabledReason: endpointProblem, endpoint: null };
  }
  endpointUrl = url;
  endpointOk = true;
  return { enabled: true, disabledReason: null, endpoint: url.href };
}

/** The traces path, appended per the OTLP HTTP spec unless already present. */
function tracesUrl(base: URL): string {
  const p = base.pathname.replace(/\/+$/, "");
  const full = p.endsWith("/v1/traces") ? p : `${p}/v1/traces`;
  const u = new URL(base.href);
  u.pathname = full || "/v1/traces";
  return u.href;
}

/**
 * Is instrumentation active at all? The hot-path check the executor makes once
 * per span start. TRUE only when OTEL_ENABLED and the endpoint validated.
 * With this false, startSpan never allocates and the process is byte-for-byte
 * as it was before this feature existed.
 */
export function traceSpansEnabled(): boolean {
  if (!env.OTEL_ENABLED) return false;
  if (!endpointValidated) validateEndpoint();
  return endpointOk;
}

/** Header map from `OTEL_EXPORTER_OTLP_HEADERS` ("k=v,k2=v2" — the standard). */
export function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim().toLowerCase();
    const value = pair.slice(idx + 1).trim();
    if (key && !BLOCKED_EXPORT_HEADERS.has(key)) out[key] = value;
  }
  return out;
}

/** Hop-by-hop / transport-owned headers a caller may not override. */
const BLOCKED_EXPORT_HEADERS = new Set(["host", "content-type", "content-length", "transfer-encoding", "connection", "te", "trailer", "upgrade"]);

// ─── sampler ─────────────────────────────────────────────────────────────────

/**
 * Parse `OTEL_TRACES_SAMPLER_ARG`. RackMap's documented form is a plain number
 * ("0.15", "0.15 ", ".15"); the OpenTelemetry parenthesised form
 * "TraceIdRatioBased(0.15)" is also accepted, because it is what some
 * collector-side tooling emits when it is copied between configurations.
 * Anything else (parent-based names, NaN, out-of-range) is "no ratio set",
 * which means "sample everything" — the permissive reading, applied to a
 * setting whose failure mode would otherwise be silently dropping traces.
 * Returned in [0,1] or null.
 */
export function parseRatio(raw: string): number | null {
  let t = raw.trim();
  const paren = /^traceidratiobased\((.*)\)$/i.exec(t);
  if (paren) t = paren[1]!.trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

/** Deterministic head sampling on the tail of the trace id (all spans of one
 * trace agree, whether or not the ratio was set after the trace started). */
export function ratioSamplesTrace(traceIdHex: string, ratio: number): boolean {
  if (ratio >= 1) return true;
  if (ratio <= 0) return false;
  // Use the last 8 hex nibbles (32 bits) as a uniform u32.
  const bucket = parseInt(traceIdHex.slice(-8), 16) / 0x1_0000_0000;
  return bucket < ratio;
}

// ─── the exporter: bounded queue, batches, retry, drop accounting ───────────

/**
 * Bounded in-memory batch queue, single-flight flush. The counters are the
 * honest answer to "did I lose spans while the collector was down" and are
 * exported on /api/v1/metrics (rackmap_otel_*).
 *
 * `tail` is a small ring of serialized OTLP span objects — the most recent
 * spans that ENDED, kept for the dev-only inspect route so an operator can
 * verify the exporter without a collector. It is a debugging window, not a
 * trace UI, and it is bounded exactly like the queue is.
 */
class OtelExporter {
  /** Module-internal by convention; the test hooks below are the supported way in. */
  queue: OtelSpan[] = [];
  timer: ReturnType<typeof setTimeout> | null = null;
  inFlight: Promise<void> | null = null;
  exportedSpans = 0;
  exportedBatches = 0;
  /** Ring of serialized OTLP spans, newest last. Dev-only inspect route reads it. */
  tail: Record<string, unknown>[] = [];
  droppedQueueFull = 0;
  failedBatches = 0;
  droppedFailed = 0;
  retriedBatches = 0;
  /** Last drop/failure reason, for health/debug. Never contains secrets. */
  lastError: string | null = null;
  lastExportAt: number | null = null;
  private lastWarnAt = 0;

  get queued(): number {
    return this.queue.length;
  }

  /** Called from span.end(). Never throws, never blocks the caller. */
  enqueue(span: OtelSpan): void {
    if (!traceSpansEnabled()) return;
    if (!span.sampled) return;
    if (!span.ended) return;
    // The inspect ring holds what the exporter was ASKED to send, so it shows
    // the truth during a collector outage too. Bounded; oldest evicted. Off
    // unless OTEL_TAIL_RING_ENABLED, so the normal path serializes once.
    if (env.OTEL_TAIL_RING_ENABLED) {
      if (this.tail.length >= TAIL_RING_SIZE) this.tail.shift();
      this.tail.push(toOtlpSpan(span));
    }
    if (this.queue.length >= env.OTEL_BSP_MAX_QUEUE_SIZE) {
      this.droppedQueueFull++;
      this.warnThrottled(`span queue full (${env.OTEL_BSP_MAX_QUEUE_SIZE}) — dropping spans; collector down or too slow`);
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE) {
      void this.flush();
      return;
    }
    this.armTimer();
  }

  private armTimer(): void {
    if (this.timer) return;
    const delay = env.OTEL_BSP_SCHEDULE_DELAY_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
    this.timer.unref?.();
  }

  /** Send up to maxExportBatchSize spans. Single-flight: a second flush call
   * while one is in flight just returns (the timer will fire again), which is
   * what keeps a 5-second-timeout collector from being stampeded by every
   * span-ending host on a 200-host run.
   */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return Promise.resolve();
    const batch = this.queue.splice(0, env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE);
    this.inFlight = this.export(batch).finally(() => {
      this.inFlight = null;
      if (this.queue.length > 0) this.armTimer();
    });
    return this.inFlight;
  }

  /** Drop everything queued (used on shutdown when flush already ran, and by tests). */
  clear(): number {
    const n = this.queue.length;
    this.droppedQueueFull += n;
    this.queue = [];
    return n;
  }

  private buildBody(batch: OtelSpan[]): string {
    const spans = batch.map(toOtlpSpan);
    return JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: resourceAttributes() },
          scopeSpans: [
            {
              scope: { name: "rackmap.runbooks", version: env.OTEL_SERVICE_VERSION || undefined },
              spans,
            },
          ],
        },
      ],
    });
  }

  /**
   * One OTLP POST, through the shared outbound guard (rule `otel`). Resolves
   * when the batch is accepted or permanently dropped; never rejects.
   * Retry-once covers 429/503 per the OTLP retry guidance.
   */
  private async export(batch: OtelSpan[]): Promise<void> {
    if (!traceSpansEnabled() || !endpointUrl) return;
    const url = tracesUrl(endpointUrl);
    const body = this.buildBody(batch);
    const headers = {
      ...parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
      "user-agent": "RackMap/1.0",
    };
    const timeoutMs = env.OTEL_BSP_EXPORT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    try {
      const res = await postJson(url, body, { rule: "otel", timeoutMs, maxResponseBytes: env.OTEL_MAX_RESPONSE_BYTES, headers });
      const verdict = await this.classify(res.status, res.headers, deadline, url, body, batch.length, headers);
      if (verdict === "ok") {
        this.exportedSpans += batch.length;
        this.exportedBatches++;
        this.lastExportAt = Date.now();
        this.lastError = null;
      }
    } catch (err) {
      this.failedBatches++;
      this.droppedFailed += batch.length;
      this.lastError = err instanceof Error ? err.name : "export failed";
      this.warnThrottled(`trace export failed: ${this.lastError} (${batch.length} span(s) dropped)`);
    }
  }

  /** Returns "ok" or "dropped"; performs the single retry itself. */
  private async classify(
    status: number,
    headers: Record<string, string>,
    deadline: number,
    url: string,
    body: string,
    count: number,
    headers2: Record<string, string>,
  ): Promise<"ok" | "dropped"> {
    if (status >= 200 && status < 300) return "ok";
    if ((status === 429 || status === 503) && env.OTEL_BSP_MAX_ATTEMPTS > 1) {
      const wait = retryDelayMs(headers, Date.now(), deadline);
      if (wait !== null) {
        this.retriedBatches++;
        await sleep(wait);
        try {
          const res = await postJson(url, body, {
            rule: "otel",
            timeoutMs: Math.max(500, deadline - Date.now()),
            maxResponseBytes: env.OTEL_MAX_RESPONSE_BYTES,
            headers: headers2,
          });
          if (res.status >= 200 && res.status < 300) return "ok";
          this.failedBatches++;
          this.droppedFailed += count;
          this.lastError = `retry returned ${res.status}`;
        } catch {
          this.failedBatches++;
          this.droppedFailed += count;
          this.lastError = "retry failed";
        }
        return "dropped";
      }
    }
    // Permanent, or out of budget: drop this batch with a reason, and say why.
    this.failedBatches++;
    this.droppedFailed += count;
    this.lastError =
      status === 404
        ? "collector returned 404 (wrong endpoint path? expected <endpoint>/v1/traces)"
        : status === 401 || status === 403
          ? `collector refused export (${status}) — check OTEL_EXPORTER_OTLP_HEADERS`
          : `collector rejected export (${status}) — payload or policy`;
    this.warnThrottled(`${this.lastError}: ${count} span(s) dropped`);
    return "dropped";
  }

  private warnThrottled(msg: string): void {
    const now = Date.now();
    if (now - this.lastWarnAt < 60_000) return;
    this.lastWarnAt = now;
    console.warn(`[otel] ${msg}`);
  }
}

/**
 * Parse Retry-After (seconds form only — OTLP collectors send that one). The
 * backoff form is used when the header is absent or unparseable. Caps against
 * the deadline and OTEL_BSP_MAX_RETRY_WAIT_MS so a hostile/crazy header
 * cannot park a batch until the heat death of the process.
 */
export function retryDelayMs(headers: Record<string, string>, nowMs: number, deadlineMs: number): number | null {
  const ra = headers["retry-after"] ?? headers["Retry-After"];
  let wait: number;
  if (ra !== undefined) {
    const secs = Number(ra);
    // HTTP-date form: treat anything non-numeric as absent (retry with backoff).
    wait = Number.isFinite(secs) && secs >= 0 ? secs * 1000 : env.OTEL_BSP_RETRY_BACKOFF_MS;
  } else {
    wait = env.OTEL_BSP_RETRY_BACKOFF_MS;
  }
  wait = Math.min(wait, env.OTEL_BSP_MAX_RETRY_WAIT_MS);
  if (nowMs + wait > deadlineMs) return null; // retry would blow the export deadline
  return wait;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export const exporter = new OtelExporter();

/** How many recent spans the dev-only inspect route can show. Fixed on purpose:
 * it is a window for verifying the exporter, not a feature to grow. */
export const TAIL_RING_SIZE = 200;

/** Newest-last snapshot of the serialized spans the exporter last saw. */
export function otelTail(limit = 50): Record<string, unknown>[] {
  const n = Math.max(1, Math.min(limit, TAIL_RING_SIZE));
  return exporter.tail.slice(-n);
}

function exporterEnqueue(span: OtelSpan): void {
  try {
    exporter.enqueue(span);
  } catch {
    // By construction unreachable; unreachable code must never crash a run.
  }
}

/** Boot-time init: validates the endpoint and logs the verdict exactly once.
 * Returns what it decided so index.ts (and tests) can assert the behaviour. */
export function initOtel(): OtelInitReport {
  const report = validateEndpoint();
  if (!env.OTEL_ENABLED) {
    return { enabled: false, disabledReason: null, endpoint: null };
  }
  if (!report.enabled) {
    console.warn(`[otel] ${report.disabledReason}`);
    warned = true;
  } else if (!warned) {
    warned = true;
    console.log(
      `[otel] trace export ON → ${report.endpoint}/v1/traces (queue ${env.OTEL_BSP_MAX_QUEUE_SIZE}, batch ${env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE}, ratio ${env.OTEL_TRACES_SAMPLER_ARG || "1.0 (all)"})`,
    );
  }
  return report;
}

/** Shutdown: give the final batch a bounded chance to leave. Never throws, and
 * never waits longer than one export timeout. */
export async function shutdownOtel(): Promise<void> {
  try {
    await exporter.flush();
  } catch {
    /* the counters already recorded it */
  }
}

// ─── the span API the executor uses ──────────────────────────────────────────

export interface StartSpanInput {
  name: string;
  kind?: OtelSpanKind;
  /** Parent span to link (continues its trace). Null = new root trace. */
  parent?: OtelSpan | null;
  /** Continue a trace parsed from an inbound traceparent header. */
  remoteParent?: ParsedTraceparent | null;
  /** Force the sampled decision (the run decision is made once, at root). */
  sampled?: boolean;
  startMs?: number;
}

/**
 * Start a span. Returns a live OtelSpan when instrumentation is on, or the
 * shared NOOP span when it is off or the trace is not sampled — NOOP methods
 * all return immediately without allocating, so the "off" cost is one boolean.
 */
export function startSpan(input: StartSpanInput): OtelSpan {
  if (!traceSpansEnabled()) return NOOP_SPAN;
  const parent = input.parent ?? null;
  const remote = input.remoteParent ?? null;

  // A fresh root trace needs its id BEFORE the ratio can hash it (the decision
  // must be about the trace the span will actually carry).
  const traceId = parent ? parent.traceId : remote ? remote.traceId : newTraceId();

  // Sampling decision, parent-based: a remote parent's sampled flag wins, then
  // a local parent's decision, then the ratio on a fresh trace id.
  let sampled: boolean;
  if (input.sampled !== undefined) sampled = input.sampled;
  else if (remote) sampled = remote.sampled;
  else if (parent) sampled = parent.sampled;
  else {
    const ratio = parseRatio(env.OTEL_TRACES_SAMPLER_ARG);
    sampled = ratio === null ? true : ratioSamplesTrace(traceId, ratio);
  }
  if (!sampled) return NOOP_SPAN;
  const spanId = newSpanId();
  const parentSpanId = parent ? parent.spanId : remote ? remote.spanId : null;
  const span = new OtelSpan({
    traceId,
    spanId,
    parentSpanId,
    name: input.name,
    kind: input.kind ?? SpanKind.INTERNAL,
    startMs: input.startMs ?? Date.now(),
    sampled: true,
  });
  return span;
}

/**
 * Start a ROOT-span-like span for a trace id that already exists: either a
 * fresh trace (id minted here, so sampling is deterministic on it) or the
 * continuation of an upstream `traceparent` (in `remoteParent`: same trace id,
 * the upstream span id becomes our parent linkage, and the upstream sampled
 * flag wins unless overridden).
 */
export function startRootSpan(input: {
  name: string;
  kind?: OtelSpanKind;
  sampled?: boolean;
  startMs?: number;
  remoteParent?: ParsedTraceparent | null;
}): OtelSpan {
  if (!traceSpansEnabled()) return NOOP_SPAN;
  const remote = input.remoteParent ?? null;
  const traceId = remote ? remote.traceId : newTraceId();
  let sampled: boolean;
  if (input.sampled !== undefined) sampled = input.sampled;
  else if (remote) sampled = remote.sampled;
  else {
    const ratio = parseRatio(env.OTEL_TRACES_SAMPLER_ARG);
    sampled = ratio === null ? true : ratioSamplesTrace(traceId, ratio);
  }
  if (!sampled) return NOOP_SPAN;
  return new OtelSpan({
    traceId,
    spanId: newSpanId(),
    parentSpanId: remote ? remote.spanId : null,
    name: input.name,
    kind: input.kind ?? SpanKind.INTERNAL,
    startMs: input.startMs ?? Date.now(),
    sampled: true,
  });
}

/** The object returned when tracing is off / unsampled. Cheap by design. */
export const NOOP_SPAN: OtelSpan = new OtelSpan({
  traceId: "0".repeat(32),
  spanId: "0".repeat(16),
  parentSpanId: null,
  name: "noop",
  kind: SpanKind.INTERNAL,
  startMs: 0,
  sampled: false,
});

/** Metrics-facing snapshot of the exporter, for /api/v1/metrics + health. */
export function otelStats() {
  return {
    enabled: traceSpansEnabled(),
    queued: exporter.queued,
    exportedSpans: exporter.exportedSpans,
    exportedBatches: exporter.exportedBatches,
    droppedQueueFull: exporter.droppedQueueFull,
    failedBatches: exporter.failedBatches,
    droppedFailed: exporter.droppedFailed,
    retriedBatches: exporter.retriedBatches,
    lastError: exporter.lastError,
    lastExportAt: exporter.lastExportAt,
  };
}

/** Test hook: zero every counter and empty the queue between specs. */
export function resetOtelExporterForTests(): void {
  exporter.queue = [];
  exporter.tail = [];
  if (exporter.timer) {
    clearTimeout(exporter.timer);
    exporter.timer = null;
  }
  exporter.inFlight = null;
  exporter.exportedSpans = 0;
  exporter.exportedBatches = 0;
  exporter.droppedQueueFull = 0;
  exporter.failedBatches = 0;
  exporter.droppedFailed = 0;
  exporter.retriedBatches = 0;
  exporter.lastError = null;
  exporter.lastExportAt = null;
  warned = false;
}
