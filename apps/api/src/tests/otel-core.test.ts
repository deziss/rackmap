import { describe, it, expect, afterEach } from "vitest";
import {
  ATTR_VALUE_MAX_LEN,
  NOOP_SPAN,
 SpanKind,
  TAIL_RING_SIZE,
  canonicalTraceparent,
  exporter,
  formatTraceparent,
  newSpanId,
  newTraceId,
  otelStats,
  otelTail,
  parseHeaders,
  parseRatio,
  parseResourceAttributes,
  parseTraceparent,
  ratioSamplesTrace,
  resetOtelConfigForTests,
  resetOtelExporterForTests,
  resourceAttributes,
  retryDelayMs,
  scrubStatusMessage,
  startRootSpan,
  startSpan,
  toOtlpSpan,
  traceSpansEnabled,
  validateEndpoint,
} from "../lib/otel.js";
import { env } from "../env.js";

/**
 * The OTLP core, pure-unit: no database, no sockets. The export-over-HTTP
 * behaviour (batching, retries, policy) lives in otel-export.test.ts, which
 * runs against a loopback fake collector.
 */

/** Defaults that keep this file hermetic: nothing auto-flushes, so no socket is
 * ever opened from these tests. */
const NO_NETWORK = {
  OTEL_BSP_MAX_EXPORT_BATCH_SIZE: 5000,
  OTEL_BSP_SCHEDULE_DELAY_MS: 600_000,
  OTEL_TAIL_RING_ENABLED: false,
  OTEL_TRACES_SAMPLER_ARG: "",
} as const;

/**
 * Patch env for one test, run it, restore everything. Heavy but explicit: the
 * exporter and config memos are process-global, and this is the only way a
 * unit test can trust what `env` says after it.
 */
function withEnv(patch: Record<string, unknown>, fn: () => void): void {
  const full: Record<string, unknown> = { ...NO_NETWORK, ...patch };
  const keys = Object.keys(full);
  const saved: Record<string, unknown> = {};
  for (const k of keys) saved[k] = (env as Record<string, unknown>)[k];
  for (const [k, v] of Object.entries(full)) (env as Record<string, unknown>)[k] = v;
  if (full.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined) validateEndpoint();
  resetOtelConfigForTests();
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) (env as Record<string, unknown>)[k] = v;
    resetOtelConfigForTests();
    validateEndpoint();
    resetOtelExporterForTests();
  }
}

afterEach(() => {
  resetOtelExporterForTests();
  resetOtelConfigForTests();
});

describe("ids", () => {
  it("mints lowercase hex ids of the W3C lengths, never all-zero", () => {
    for (let i = 0; i < 50; i++) {
      expect(newTraceId()).toMatch(/^[0-9a-f]{32}$/);
      expect(newSpanId()).toMatch(/^[0-9a-f]{16}$/);
      expect(newTraceId()).not.toBe("0".repeat(32));
      expect(newSpanId()).not.toBe("0".repeat(16));
    }
  });
});

describe("traceparent parse/format", () => {
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const spanId = "b7ad6b7169203331";

  it("round-trips a canonical header", () => {
    const h = formatTraceparent(traceId, spanId, true);
    expect(h).toBe(`00-${traceId}-${spanId}-01`);
    const p = parseTraceparent(h);
    expect(p).toEqual({ traceId, spanId, flags: "01", sampled: true });
  });

  it("reads sampled from bit 0 of any flags byte", () => {
    expect(parseTraceparent(`00-${traceId}-${spanId}-00`)!.sampled).toBe(false);
    expect(parseTraceparent(`00-${traceId}-${spanId}-03`)!.sampled).toBe(true);
    expect(parseTraceparent(`00-${traceId}-${spanId}-02`)!.sampled).toBe(false);
  });

  it("accepts surrounding whitespace and uppercase", () => {
    const p = parseTraceparent(` 00-${traceId.toUpperCase()}-${spanId.toUpperCase()}-01 `);
    expect(p!.traceId).toBe(traceId);
  });

  it("rejects everything malformed, without throwing", () => {
    for (const bad of [
      "",
      "   ",
      "garbage",
      `00-${traceId.slice(1)}-${spanId}-01`, // short trace id
      `00-${traceId}-${spanId.slice(1)}-01`, // short span id
      `01-${traceId}-${spanId}-01`, // newer version: refused, always safe
      `00-${traceId}-${spanId}`, // missing flags
      `00-${traceId}-${spanId}-zzz`, // bad flags length
      `00-${"0".repeat(32)}-${spanId}-01`, // all-zero trace id = invalid sentinel
      `00-${traceId}-${"0".repeat(16)}-01`, // all-zero span id
      `00-${"g".repeat(32)}-${spanId}-01`, // non-hex
      `ff-${traceId}-${spanId}-01`, // ff version is never valid
    ]) {
      expect(parseTraceparent(bad), bad).toBeNull();
    }
    expect(parseTraceparent(null)).toBeNull();
    expect(parseTraceparent(undefined)).toBeNull();
  });

  it("canonicalizes untrusted input to exactly 55 safe chars or null (storage guard)", () => {
    const evil = ` 00-${traceId.toUpperCase()}-${spanId}-01` + "A".repeat(10_000);
    expect(canonicalTraceparent(evil)).toBeNull();
    const good = canonicalTraceparent(` 00-${traceId.toUpperCase()}-${spanId}-ff `);
    expect(good).toBe(`00-${traceId}-${spanId}-ff`);
    expect(good!.length).toBe(55);
  });
});

describe("ratio sampler", () => {
  it("parses the spec's sampler-arg names and numbers", () => {
    expect(parseRatio("")).toBeNull(); // unset → all
    expect(parseRatio("0.5")).toBe(0.5);
    expect(parseRatio("ParentBasedAlwaysOn")).toBeNull();
    expect(parseRatio("TraceIdRatioBased(0.25)")).toBe(0.25);
    expect(parseRatio("2")).toBeNull(); // out of range → permissive, but logged nowhere
    expect(parseRatio("-1")).toBeNull();
    expect(parseRatio("nonsense")).toBeNull();
  });

  it("is deterministic per trace id and roughly honors the ratio", () => {
    const t = "0123456789abcdef0123456789abcdef";
    expect(ratioSamplesTrace(t, 0.5)).toBe(ratioSamplesTrace(t, 0.5));
    let hit = 0;
    for (let i = 0; i < 2000; i++) if (ratioSamplesTrace(newTraceId(), 0.25)) hit++;
    // 500 expected ±100 at 3σ; generous bounds to never flake.
    expect(hit).toBeGreaterThan(350);
    expect(hit).toBeLessThan(650);
    expect(ratioSamplesTrace(newTraceId(), 0)).toBe(false);
    expect(ratioSamplesTrace(newTraceId(), 1)).toBe(true);
  });
});

describe("endpoint validation (fail closed)", () => {
  it("refuses unparseable, non-http, and credential-bearing endpoints with reasons", () => {
    for (const bad of ["not a url", "ftp://collector:4317", "http://user:pw@collector:4318", "collector:4318"]) {
      const r = validateEndpoint(bad);
      expect(r.enabled, bad).toBe(false);
      expect(r.disabledReason).toMatch(/export disabled/);
    }
    expect(validateEndpoint("").enabled).toBe(false);
    expect(validateEndpoint("http://collector:4318").enabled).toBe(true);
    expect(validateEndpoint("https://otel.example.com/otlp/").enabled).toBe(true);
  });

  it("traceSpansEnabled is false with export off, whatever the endpoint says", () => {
    withEnv({ OTEL_ENABLED: false, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      expect(traceSpansEnabled()).toBe(false);
      expect(startRootSpan({ name: "x" })).toBe(NOOP_SPAN);
    });
  });
});

describe("spans", () => {
  it("off → NOOP, and NOOP allocation-cost guards hold", () => {
    withEnv({ OTEL_ENABLED: false }, () => {
      const s = startSpan({ name: "x" });
      expect(s).toBe(NOOP_SPAN);
      s.setAttribute("a", 1).addEvent("e").setName("y");
      s.end();
      expect(exporter.queue).toHaveLength(0);
    });
  });

  it("on + sampled → real span with parent linkage and traceparent", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      const root = startRootSpan({ name: "runbook.run demo" });
      expect(root).not.toBe(NOOP_SPAN);
      const child = startSpan({ name: "runbook.host.a", parent: root, kind: SpanKind.CLIENT });
      expect(child.traceId).toBe(root.traceId);
      expect(child.parentSpanId).toBe(root.spanId);
      const tp = child.traceparent;
      expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(tp.startsWith(`00-${root.traceId}-`)).toBe(true);
    });
  });

  it("continues a remote parent: same trace id, upstream span as parent, sampled flag honored", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      const up = parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")!;
      const root = startRootSpan({ name: "continued", remoteParent: up });
      expect(root.traceId).toBe(up.traceId);
      expect(root.parentSpanId).toBe(up.spanId);
      const down = startRootSpan({ name: "not sampled by upstream", remoteParent: { ...up, flags: "00", sampled: false } });
      expect(down).toBe(NOOP_SPAN);
    });
  });

  it("clamps long attribute values and counts excess attributes", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      const s = startRootSpan({ name: "bounds" });
      s.setAttribute("long", "x".repeat(5000));
      expect(s.attributes.get("long")).toHaveLength(ATTR_VALUE_MAX_LEN);
      for (let i = 0; i < 100; i++) s.setAttribute(`k${i}`, i);
      expect(s.attributes.size).toBeLessThanOrEqual(64);
      expect(s.droppedAttributes).toBeGreaterThan(0);
      s.end();
      // Ended spans ignore late writes.
      s.setAttribute("late", 1);
      s.addEvent("late");
      expect(s.attributes.has("late")).toBe(false);
      expect(s.events.some((e) => e.name === "late")).toBe(false);
    });
  });

  it("end() is idempotent and enqueues exactly once", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      const s = startRootSpan({ name: "twice" });
      s.end({ ok: true });
      const first = s.endUnixNano;
      s.end({ ok: false, message: "ignored" });
      expect(s.endUnixNano).toBe(first);
      expect(s.statusCode).toBe(1);
      expect(exporter.queue.filter((x) => x === s)).toHaveLength(1);
    });
  });
});

describe("OTLP JSON encoding (typed AnyValue)", () => {
  it("ints are uint64 strings, floats are numbers, arrays bundle typed values", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      const s = startRootSpan({ name: "enc" });
      s.setAttribute("i", 42);
      s.setAttribute("big", Number.MAX_SAFE_INTEGER);
      s.setAttribute("f", 1.5);
      s.setAttribute("b", true);
      s.setAttribute("s", "text");
      s.setAttribute("arr", ["p", "q"]);
      s.setAttribute("nul", null);
      s.addEvent("ev", { n: 3 }, 1700000000123);
      s.end({ ok: false, message: "boom" });
      const j = toOtlpSpan(exporter.queue[0]!) as {
        attributes: { key: string; value: Record<string, unknown> }[];
        events: Record<string, unknown>[];
        status: Record<string, unknown>;
        traceId: string;
        spanId: string;
        startTimeUnixNano: string;
        endTimeUnixNano: string;
        kind: number;
      };
      const attr = (k: string) => j.attributes.find((a) => a.key === k)?.value;
      expect(attr("i")).toEqual({ intValue: "42" });
      expect(attr("big")).toEqual({ intValue: String(Number.MAX_SAFE_INTEGER) });
      expect(attr("f")).toEqual({ doubleValue: 1.5 });
      expect(attr("b")).toEqual({ boolValue: true });
      expect(attr("s")).toEqual({ stringValue: "text" });
      expect(attr("arr")).toEqual({
        arrayValue: { values: [{ stringValue: "p" }, { stringValue: "q" }] },
      });
      expect(j.attributes.some((a) => a.key === "nul")).toBe(false);
      expect(j.status).toEqual({ code: 2, message: "boom" });
      expect(j.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(j.endTimeUnixNano).toMatch(/^\d+$/);
      expect(BigInt(j.endTimeUnixNano) >= BigInt(j.startTimeUnixNano)).toBe(true);
      const ev = j.events[0] as { name: string; timeUnixNano: string; attributes: unknown[] };
      expect(ev.name).toBe("ev");
      expect(ev.timeUnixNano).toBe("1700000000123000000");
    });
  });

  it("drops non-finite numbers rather than emitting NaN", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, () => {
      const s = startRootSpan({ name: "nan" });
      s.setAttribute("bad", Number.NaN);
      s.end();
      const j = toOtlpSpan(s) as { attributes: { key: string }[] };
      expect(j.attributes.some((a) => a.key === "bad")).toBe(false);
    });
  });

  it("resource carries service.name, namespace and environment; version only when set", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_SERVICE_NAME: "", OTEL_SERVICE_VERSION: "", OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=staging,deployment.cluster=a" }, () => {
      const keys = Object.fromEntries(resourceAttributes().map((a) => [a.key, a.value.stringValue]));
      expect(keys["service.name"]).toBe("rackmap");
      expect(keys["service.namespace"]).toBe("rackmap");
      expect(keys["deployment.environment.name"]).toBe("staging"); // OTEL_ value wins over NODE_ENV default
      expect(keys["deployment.cluster"]).toBe("a");
      expect(keys["service.version"]).toBeUndefined();
    });
    withEnv({ OTEL_ENABLED: true, OTEL_SERVICE_NAME: "rackmap-api", OTEL_SERVICE_VERSION: "1.2.3" }, () => {
      const keys = Object.fromEntries(resourceAttributes().map((a) => [a.key, a.value.stringValue]));
      expect(keys["service.name"]).toBe("rackmap-api");
      expect(keys["service.version"]).toBe("1.2.3");
    });
  });

  it("parses OTEL_RESOURCE_ATTRIBUTES tolerantly", () => {
    expect(parseResourceAttributes("a=1,b=two,nokey,=novalue,c=a%2Cb")).toEqual({ a: "1", b: "two", c: "a,b" });
  });
});

describe("headers parsing", () => {
  it("parses k=v pairs, lowercases keys, refuses hop-by-hop overrides", () => {
    const h = parseHeaders("Authorization=Bearer abc123,X-Tenant=acme,Content-Type=application/xml,Connection=close,te=trailers,=bad,noword");
    expect(h["authorization"]).toBe("Bearer abc123");
    expect(h["x-tenant"]).toBe("acme");
    expect(h["content-type"]).toBeUndefined();
    expect(h["connection"]).toBeUndefined();
    expect(h["te"]).toBeUndefined();
    expect(Object.keys(h)).toHaveLength(2);
  });
});

describe("retryDelayMs", () => {
  it("honours Retry-After in seconds, caps at MAX_RETRY_WAIT, refuses past-deadline retries", () => {
    const now = 1_000_000;
    expect(retryDelayMs({ "retry-after": "2" }, now, now + 30_000)).toBe(2000);
    withEnv({ OTEL_BSP_MAX_RETRY_WAIT_MS: 1000 }, () => {
      expect(retryDelayMs({ "retry-after": "30" }, now, now + 60_000)).toBe(1000);
    });
    expect(retryDelayMs({ "retry-after": "9" }, now, now + 5000)).toBeNull();
    expect(retryDelayMs({}, now, now + 5000)).not.toBeNull(); // exponential backoff fallback
    expect(retryDelayMs({ "retry-after": "garbage" }, now, now + 5000)).not.toBeNull();
    expect(retryDelayMs({ "retry-after": "0" }, now, now + 5000)).toBe(0);
  });
});

describe("scrubStatusMessage (last line of defense)", () => {
  it("redacts secret-looking assignments, PEM bodies and long blobs", () => {
    const dirty =
      "connect failed password=hunter2 for root@web3; token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh; " +
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----";
    const clean = scrubStatusMessage(dirty);
    for (const poison of ["hunter2", "eyJhbGciOiJIUzI1NiJ9", "b3BlbnNzaC1rZXktdjEAAAAA"]) {
      expect(clean).not.toContain(poison);
    }
    expect(clean).toContain("password=[redacted]");
    expect(clean).toContain("[pem redacted]");
  });

  it("keeps ordinary operator text intact", () => {
    expect(scrubStatusMessage(" Executor lost (the API instance running it stopped) ")).toBe(
      "Executor lost (the API instance running it stopped)",
    );
  });
});

describe("tail ring", () => {
  it("stays empty by default and holds ≤TAIL_RING_SIZE serialized spans when enabled", () => {
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", OTEL_TAIL_RING_ENABLED: false, OTEL_BSP_MAX_EXPORT_BATCH_SIZE: 5000 }, () => {
      const a = startRootSpan({ name: "a" });
      a.end();
      expect(otelTail()).toHaveLength(0);
    });
    withEnv({ OTEL_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", OTEL_TAIL_RING_ENABLED: true, OTEL_BSP_MAX_EXPORT_BATCH_SIZE: 5000 }, () => {
      for (let i = 0; i < TAIL_RING_SIZE + 5; i++) startRootSpan({ name: `s${i}` }).end();
      const t = otelTail(1000);
      expect(t).toHaveLength(TAIL_RING_SIZE);
      expect((t[t.length - 1] as { name: string }).name).toBe(`s${TAIL_RING_SIZE + 4}`);
      expect((t[0] as { name: string }).name).toBe("s5");
      expect(otelTail()[0]).toBeDefined();
    });
  });
});

describe("otelStats", () => {
  it("mirrors exporter counters without leaking endpoint detail", () => {
    const s = otelStats();
    expect(s.enabled).toBe(false);
    expect(Object.keys(s)).toEqual(
      expect.arrayContaining(["queued", "exportedSpans", "droppedQueueFull", "failedBatches", "droppedFailed", "retriedBatches"]),
    );
  });
});
