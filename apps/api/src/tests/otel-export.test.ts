import { afterEach, describe, expect, it } from "vitest";
import {
  LOCAL_POLICY,
  startReceiver,
  useOutboundPolicy,
  type Receiver,
} from "./alert-test-utils.js";
import { env } from "../env.js";
import {
  exporter,
  initOtel,
  resetOtelConfigForTests,
  resetOtelExporterForTests,
  shutdownOtel,
  startRootSpan,
  startSpan,
  validateEndpoint,
} from "../lib/otel.js";
import { checkOutboundUrl, assertAllowedOutboundUrl, getOutboundPolicy, OutboundBlockedError, postJson, resetOtelPolicyCacheForTests, setOutboundPolicyForTests, type OutboundPolicy } from "../lib/outbound-http.js";

/**
 * The exporter over real HTTP, against a loopback fake OTLP collector built on
 * the same test receiver the alert tests use. Nothing here trusts the encoder:
 * every request body is parsed STRICTLY (unknown fields and wrong types make
 * the receiver answer 400), so a wire-format regression fails these tests the
 * way a real collector would fail it in production.
 */

interface StrictChecks {
  /** Set by the receiver when a body fails validation. */
  violations: string[];
}

const strictChecks: StrictChecks = { violations: [] };

/** Minimal strict OTLP/JSON validator: the fields we emit, with their types. */
function validateOtlp(body: string): string[] {
  const bad: string[] = [];
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return ["body is not JSON"];
  }
  if (Object.keys(doc).join(",") !== "resourceSpans") bad.push(`unexpected top-level keys: ${Object.keys(doc).join(",")}`);
  const rs = doc.resourceSpans;
  if (!Array.isArray(rs) || rs.length !== 1) return bad.concat("resourceSpans must be an array of exactly 1");
  const one = rs[0] as Record<string, unknown>;
  if (Object.keys(one).sort().join(",") !== "resource,scopeSpans") bad.push(`unexpected resourceSpans keys: ${Object.keys(one).join(",")}`);
  const attrOk = (a: unknown, where: string): boolean => {
    if (typeof a !== "object" || a === null) return bad.push(`${where}: not an object`) > -1;
    const { key, value } = a as { key?: unknown; value?: unknown };
    if (typeof key !== "string" || !key) bad.push(`${where}: missing key`);
    if (typeof value !== "object" || value === null) bad.push(`${where}.value missing`);
    else {
      const v = value as Record<string, unknown>;
      const forms = Object.keys(v);
      if (forms.length !== 1) bad.push(`${where}.value must carry exactly one anyValue form, got [${forms.join(",")}]`);
      const f = forms[0];
      if (!["stringValue", "boolValue", "intValue", "doubleValue", "arrayValue", "kvlistValue", "bytesValue"].includes(f ?? "")) {
        bad.push(`${where}.value has unknown anyValue form ${f}`);
      }
      if (f === "intValue" && typeof v.intValue !== "string") bad.push(`${where}.intValue must be a uint64 string`);
      if (f === "doubleValue" && (typeof v.doubleValue !== "number" || !Number.isFinite(v.doubleValue))) bad.push(`${where}.doubleValue must be a finite number`);
      if (f === "arrayValue") {
        const vals = (v.arrayValue as { values?: unknown })?.values;
        if (!Array.isArray(vals)) bad.push(`${where}.arrayValue.values must be an array`);
        else vals.forEach((x, i) => attrLikeAnyValue(x, `${where}.arrayValue.values[${i}]`, bad));
      }
      if (Object.values(v).some((x) => x === null || x === undefined)) bad.push(`${where}.value contains null (non-finite number leaked?)`);
    }
    return true;
  };
  const resource = one.resource as Record<string, unknown> | undefined;
  if (!resource || !Array.isArray(resource.attributes)) bad.push("resource.attributes missing");
  else (resource.attributes as unknown[]).forEach((a, i) => attrOk(a, `resource.attributes[${i}]`));
  const ss = one.scopeSpans;
  if (!Array.isArray(ss) || ss.length !== 1) bad.push("scopeSpans must be an array of exactly 1");
  else {
    const scope = (ss[0] as Record<string, unknown>).scope as Record<string, unknown> | undefined;
    if (!scope || scope.name !== "rackmap.runbooks") bad.push("scope.name must be rackmap.runbooks");
    const spans = (ss[0] as Record<string, unknown>).spans;
    if (!Array.isArray(spans) || spans.length === 0) bad.push("scopeSpans[0].spans must be a non-empty array");
    else {
      for (const [i, s] of (spans as Record<string, unknown>[]).entries()) {
        const w = `spans[${i}]`;
        for (const f of ["traceId", "spanId", "name", "kind", "startTimeUnixNano", "endTimeUnixNano"]) {
          if (s[f] === undefined) bad.push(`${w}.${f} missing`);
        }
        if (typeof s.traceId !== "string" || !/^[0-9a-f]{32}$/.test(s.traceId as string)) bad.push(`${w}.traceId malformed`);
        if (typeof s.spanId !== "string" || !/^[0-9a-f]{16}$/.test(s.spanId as string)) bad.push(`${w}.spanId malformed`);
        if (s.parentSpanId !== undefined && !/^[0-9a-f]{16}$/.test(s.parentSpanId as string)) bad.push(`${w}.parentSpanId malformed`);
        if (typeof s.kind !== "number" || s.kind < 1 || s.kind > 4) bad.push(`${w}.kind must be 1..4`);
        const startOk = /^\d+$/.test(String(s.startTimeUnixNano));
        const endOk = /^\d+$/.test(String(s.endTimeUnixNano));
        if (!startOk || !endOk) bad.push(`${w}.timestamps must be uint64 decimal strings`);
        else if (BigInt(String(s.endTimeUnixNano)) < BigInt(String(s.startTimeUnixNano))) bad.push(`${w}.endTime before startTime`);
        if (!Array.isArray(s.attributes)) bad.push(`${w}.attributes must be an array (possibly empty)`);
        else (s.attributes as unknown[]).forEach((a, j) => attrOk(a, `${w}.attributes[${j}]`));
        if (s.events !== undefined && !Array.isArray(s.events)) bad.push(`${w}.events must be an array`);
        for (const ev of (s.events ?? []) as Record<string, unknown>[]) {
          if (typeof ev.name !== "string") bad.push(`${w} event missing name`);
          if (!/^\d+$/.test(String(ev.timeUnixNano))) bad.push(`${w} event timeUnixNano must be a uint64 string`);
        }
        if (typeof s.status !== "object" || s.status === null) bad.push(`${w}.status missing`);
      }
    }
  }
  return bad;
}

function attrLikeAnyValue(x: unknown, where: string, bad: string[]): void {
  if (typeof x !== "object" || x === null) return void bad.push(`${where}: not an object`);
  const forms = Object.keys(x as object);
  if (forms.length !== 1) bad.push(`${where}: exactly one anyValue form expected`);
}

async function makeCollector(reply?: Parameters<typeof startReceiver>[0]): Promise<Receiver> {
  strictChecks.violations = [];
  return startReceiver((req, n) => {
    if (req.method === "POST" && req.path.endsWith("/v1/traces")) {
      const v = validateOtlp(req.body);
      if (v.length) {
        strictChecks.violations.push(...v);
        return { status: 400, body: '{"code":3,"message":"invalid span"}' };
      }
    }
    return reply ? reply(req, n) : { status: 200, body: "{}" };
  });
}

const BASE = { OTEL_ENABLED: true, OTEL_TAIL_RING_ENABLED: false, OTEL_TRACES_SAMPLER_ARG: "" } as const;

/** Point the exporter at a collector URL for one test; restore everything after. */
async function withCollectorUrl(url: string, patch: Record<string, unknown>, fn: () => Promise<void> | (() => void)): Promise<void> {
  const full: Record<string, unknown> = { ...BASE, OTEL_EXPORTER_OTLP_ENDPOINT: url, ...patch };
  const keys = Object.keys(full);
  const saved: Record<string, unknown> = {};
  for (const k of keys) saved[k] = (env as Record<string, unknown>)[k];
  for (const [k, v] of Object.entries(full)) (env as Record<string, unknown>)[k] = v;
  resetOtelConfigForTests();
  validateEndpoint();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) (env as Record<string, unknown>)[k] = v;
    resetOtelConfigForTests();
    validateEndpoint();
    resetOtelExporterForTests();
  }
}

afterEach(() => {
  useOutboundPolicy(null);
  setOutboundPolicyForTests(null);
  resetOtelPolicyCacheForTests();
});

describe("OTLP over HTTP against a strict fake collector", () => {
  it("posts a schema-valid OTLP/JSON payload to <endpoint>/v1/traces", async () => {
    const collector = await makeCollector();
    useOutboundPolicy(LOCAL_POLICY);
    try {
      await withCollectorUrl(collector.url, { OTEL_SERVICE_VERSION: "9.9.9" }, async () => {
        const root = startRootSpan({ name: "runbook.run deploy" });
        const child = startSpan({ name: "runbook.host.web1", parent: root });
        child.setAttribute("rackmap.server.hostname", "web1.example.com");
        child.setAttribute("rackmap.runbook.exit_code", 3);
        child.end({ ok: false, message: "exit 3" });
        root.end({ ok: false });
        await shutdownOtel();
        expect(strictChecks.violations).toEqual([]);
        expect(collector.received).toHaveLength(1);
        const req = collector.received[0]!;
        expect(req.path).toBe("/v1/traces");
        expect(req.headers["content-type"]).toBe("application/json");
        const doc = JSON.parse(req.body) as { resourceSpans: { resource: { attributes: { key: string; value: Record<string, unknown> }[] }, scopeSpans: { spans: Record<string, unknown>[] }[] }[] };
        const resAttrs = Object.fromEntries(doc.resourceSpans[0]!.resource.attributes.map((a) => [a.key, a.value]));
        expect(resAttrs["service.name"]).toEqual({ stringValue: "rackmap" });
        expect(resAttrs["service.version"]).toEqual({ stringValue: "9.9.9" });
        const spans = doc.resourceSpans[0]!.scopeSpans[0]!.spans;
        expect(spans).toHaveLength(2); // batched into ONE request
        const host = spans.find((s) => s.name === "runbook.host.web1")!;
        expect(host.parentSpanId).toBe(spans.find((s) => s.name === "runbook.run deploy")!.spanId);
        expect(host.status).toEqual({ code: 2, message: "exit 3" });
      });
    } finally {
      await collector.close();
    }
  });

  it("the strict receiver really rejects a malformed payload (test of the test)", async () => {
    // PostJson directly at the same fake collector: a payload with a number
    // int64 and an unknown top-level field must answer 400, and
    // validateOtlp must name BOTH problems (a validator that always passes
    // would make every other test here meaningless).
    const collector = await makeCollector();
    try {
      const bad = JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [{ key: "service.name", value: { stringValue: "x" } }] },
            scopeSpans: [{ scope: { name: "rackmap.runbooks" }, spans: [{ traceId: "z".repeat(32), spanId: "a".repeat(16), name: "bad", kind: 1, startTimeUnixNano: "soon", endTimeUnixNano: "later", attributes: [{ key: "n", value: { intValue: 42 } }] }] }],
          },
        ],
        extraTopLevel: true,
      });
      const res = await postJson(`${collector.url}/v1/traces`, bad, { rule: "otel", timeoutMs: 2000, maxResponseBytes: 4096 });
      expect(res.status).toBe(400);
      expect(strictChecks.violations.join("\n")).toMatch(/intValue must be a uint64 string/);
      expect(strictChecks.violations.join("\n")).toMatch(/traceId malformed/);
      expect(strictChecks.violations.join("\n")).toMatch(/timestamps must be uint64 decimal strings/);
      expect(strictChecks.violations.join("\n")).toMatch(/unexpected top-level keys/);
    } finally {
      await collector.close();
    }
  });

  it("sends OTEL_EXPORTER_OTLP_HEADERS (api-key auth) to the collector", async () => {
    const collector = await makeCollector();
    useOutboundPolicy(LOCAL_POLICY);
    try {
      await withCollectorUrl(collector.url, { OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer otel-key-1" }, async () => {
        startRootSpan({ name: "x" }).end();
        await shutdownOtel();
      });
      expect(collector.received[0]!.headers["authorization"]).toBe("Bearer otel-key-1");
    } finally {
      await collector.close();
    }
  });

  it("flushes on batch size and on timer, and single-flights", async () => {
    const collector = await makeCollector();
    useOutboundPolicy(LOCAL_POLICY);
    try {
      await withCollectorUrl(collector.url, { OTEL_BSP_MAX_EXPORT_BATCH_SIZE: 3, OTEL_BSP_SCHEDULE_DELAY_MS: 60 }, async () => {
        for (let i = 0; i < 2; i++) startRootSpan({ name: `early${i}` }).end();
        await new Promise((r) => setTimeout(r, 30));
        expect(collector.received).toHaveLength(0); // under batch size, timer not yet fired
        startRootSpan({ name: "third" }).end(); // triggers the size flush
        await exporter.flush();
        expect(collector.received).toHaveLength(1);
        const spans = JSON.parse(collector.received[0]!.body).resourceSpans[0].scopeSpans[0].spans as unknown[];
        expect(spans).toHaveLength(3);
        startRootSpan({ name: "timed" }).end();
        await new Promise((r) => setTimeout(r, 120)); // delay 60ms → timer flush
        expect(collector.received.length).toBeGreaterThanOrEqual(2);
      });
    } finally {
      await collector.close();
    }
  });

  it("drops spans when the queue is full, counting every one (no flush, so the accounting is exact)", async () => {
    // Closed port + batch size above the queue size ⇒ nothing auto-flushes and
    // the queue fills deterministically: every span is queued, dropped-queue-full,
    // flushed-and-failed, and the books must balance exactly.
    await withCollectorUrl("http://127.0.0.1:1", { OTEL_BSP_MAX_QUEUE_SIZE: 3, OTEL_BSP_MAX_EXPORT_BATCH_SIZE: 100, OTEL_BSP_SCHEDULE_DELAY_MS: 600_000 }, async () => {
      for (let i = 0; i < 8; i++) startRootSpan({ name: `q${i}` }).end();
      expect(exporter.queued).toBe(3);
      expect(exporter.droppedQueueFull).toBe(5);
      useOutboundPolicy(LOCAL_POLICY);
      await exporter.flush();
      expect(exporter.droppedFailed).toBe(3);
      expect(exporter.exportedSpans).toBe(0);
      expect(exporter.exportedBatches).toBe(0);
      // Every span accounted for exactly once.
      expect(exporter.droppedQueueFull + exporter.droppedFailed + exporter.exportedSpans).toBe(8);
    });
  });

  it("retries once on 503 honouring Retry-After, then succeeds", async () => {
    const collector = await makeCollector((_req, n) =>
      n === 0 ? { status: 503, headers: { "retry-after": "0" }, body: "throttled" } : { status: 200, body: "{}" },
    );
    useOutboundPolicy(LOCAL_POLICY);
    try {
      await withCollectorUrl(collector.url, { OTEL_BSP_MAX_ATTEMPTS: 2, OTEL_BSP_RETRY_BACKOFF_MS: 10, OTEL_BSP_MAX_RETRY_WAIT_MS: 2000 }, async () => {
        startRootSpan({ name: "retry-me" }).end();
        await shutdownOtel();
        expect(collector.received).toHaveLength(2);
        expect(exporter.retriedBatches).toBe(1);
        expect(exporter.exportedSpans).toBe(1);
        expect(exporter.droppedFailed).toBe(0);
      });
    } finally {
      await collector.close();
    }
  });

  it("never retries a permanent 4xx, drops with a reason", async () => {
    const collector = await makeCollector(() => ({ status: 400, body: '{"code":3}' }));
    useOutboundPolicy(LOCAL_POLICY);
    try {
      await withCollectorUrl(collector.url, { OTEL_BSP_MAX_ATTEMPTS: 2 }, async () => {
        startRootSpan({ name: "rejected" }).end();
        await shutdownOtel();
        expect(collector.received).toHaveLength(1);
        expect(exporter.failedBatches).toBe(1);
        expect(exporter.droppedFailed).toBe(1);
        expect(exporter.lastError).toMatch(/rejected export \(400\)/);
      });
    } finally {
      await collector.close();
    }
  });

  it("a dead collector counts failures and never throws into the caller", async () => {
    // Port 1: nothing listens; connect is refused, and no DNS is needed.
    await withCollectorUrl("http://127.0.0.1:1", {}, async () => {
      expect(() => startRootSpan({ name: "into-the-void" }).end()).not.toThrow();
      await shutdownOtel(); // bounded: flush resolves even though the POST failed
      expect(exporter.failedBatches).toBeGreaterThanOrEqual(1);
      expect(exporter.droppedFailed).toBe(1);
    });
  });

  it("initOtel logs the verdict once and shutdownOtel flushes the tail batch", async () => {
    const collector = await makeCollector();
    useOutboundPolicy(LOCAL_POLICY);
    try {
      await withCollectorUrl(`${collector.url}/otlp`, { OTEL_BSP_MAX_EXPORT_BATCH_SIZE: 5000, OTEL_BSP_SCHEDULE_DELAY_MS: 600_000 }, async () => {
        const report = initOtel();
        expect(report.enabled).toBe(true);
        expect(report.endpoint).toBe(`${collector.url}/otlp`);
        startRootSpan({ name: "shutdown-flush" }).end();
        expect(collector.received).toHaveLength(0); // still queued
        await shutdownOtel();
        expect(collector.received).toHaveLength(1);
        expect(collector.received[0]!.path).toBe("/otlp/v1/traces"); // /v1/traces appended once
      });
    } finally {
      await collector.close();
    }
  });
});

describe("otel outbound policy (SSRF posture)", () => {
  const fakeDns = (answers: Record<string, string[]>): OutboundPolicy["lookup"] => async (host) => {
    const a = answers[host];
    if (!a) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };

  it("defaults its own knobs ON for a self-hosted collector (private + http)", () => {
    setOutboundPolicyForTests(null);
    resetOtelPolicyCacheForTests();
    const p = getOutboundPolicy("otel");
    expect(p.allowPrivate).toBe(true);
    expect(p.allowHttp).toBe(true);
    // A literal-IP LAN collector passes the sync check with the default policy.
    expect(() => checkOutboundUrl("http://192.168.1.50:4318/v1/traces", "otel", p)).not.toThrow();
  });

  it("the otel rule refuses http/private only when ITS knobs say so, independent of ALERT_*", async () => {
    // The whole point of a separate knob set: turning off ALERT outbound
    // softening must not silence the collector, or vice versa.
    const strict: OutboundPolicy = { allowPrivate: true, allowHttp: false, allowlist: [], lookup: fakeDns({ "collector.internal": ["10.0.0.9"] }) };
    expect(() => checkOutboundUrl("http://collector.internal:4318/v1/traces", "otel", strict)).toThrow(/OTEL_OUTBOUND_ALLOW_HTTP/);
    expect(() => checkOutboundUrl("http://collector.internal:4318/v1/traces", "otel", { ...strict, allowlist: ["collector.internal"] })).not.toThrow();
    const noPrivate: OutboundPolicy = { allowPrivate: false, allowHttp: true, allowlist: [], lookup: fakeDns({ "collector.internal": ["10.0.0.9"] }) };
    // Private-range refusal happens at resolution time for hostnames.
    await expect(assertAllowedOutboundUrl("https://collector.internal:4318/v1/traces", "otel", noPrivate)).rejects.toThrow(/OTEL_OUTBOUND_ALLOW_PRIVATE/);
  });

  it("refuses link-local / metadata / credentials-in-URL whatever the knobs say", () => {
    const open: OutboundPolicy = { allowPrivate: true, allowHttp: true, allowlist: [] };
    for (const url of ["http://169.254.169.254/v1/traces", "http://[fe80::1]/v1/traces", "http://0.0.0.0:4318/v1/traces"]) {
      expect(() => checkOutboundUrl(url, "otel", open), url).toThrow(OutboundBlockedError);
    }
    // Credentials in the URL never get as far as a policy decision.
    expect(() => checkOutboundUrl("http://user:pw@collector.internal/v1/traces", "otel", open)).toThrow(OutboundBlockedError);
    // Allowlisting cannot rescue a metadata address.
    const allowAll: OutboundPolicy = { ...open, allowlist: ["169.254.0.0/16", "169.254.169.254"] };
    expect(() => checkOutboundUrl("http://169.254.169.254/v1/traces", "otel", allowAll)).toThrow(OutboundBlockedError);
  });

  it("checks every DNS answer: a hostname that resolves to metadata is refused", async () => {
    const open: OutboundPolicy = {
      allowPrivate: true,
      allowHttp: true,
      allowlist: [],
      lookup: fakeDns({ "otel.example.com": ["203.0.113.9", "169.254.169.254"], "evil.example.com": ["169.254.169.254"] }),
    };
    await expect(assertAllowedOutboundUrl("http://otel.example.com/v1/traces", "otel", open)).rejects.toBeInstanceOf(OutboundBlockedError);
    await expect(assertAllowedOutboundUrl("http://evil.example.com/v1/traces", "otel", open)).rejects.toBeInstanceOf(OutboundBlockedError);
    // A clean answer passes and pins to the checked address.
    const ok = await assertAllowedOutboundUrl("http://good.example.com/v1/traces", "otel", { ...open, lookup: fakeDns({ "good.example.com": ["203.0.113.10"] }) });
    expect(ok.pinned.address).toBe("203.0.113.10");
  });
});
