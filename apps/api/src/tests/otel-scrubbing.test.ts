import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pLimit from "p-limit";
import type { AlertEventInput } from "../services/alerting/emit.js";

// Capture the alert fan-out instead of delivering anywhere (the success path
// of every run emits a resolve alert).
const emitted: AlertEventInput[] = [];
vi.mock("../services/alerting/emit.js", () => ({
  emitAlert: vi.fn(async (e: AlertEventInput) => {
    emitted.push(e);
    return { eventId: 0, queued: 0 };
  }),
}));

const { prisma } = await import("../db.js");
const { claimNextRun, executeRun } = await import("../services/runbook-executor.service.js");
const { insertRun } = await import("../services/runbook-run-factory.js");
const { RunbookParamDef } = await import("@inv/shared");
const { env } = await import("../env.js");
const { exporter, resetOtelConfigForTests, resetOtelExporterForTests, validateEndpoint } = await import("../lib/otel.js");
const { startReceiver, LOCAL_POLICY, useOutboundPolicy } = await import("./alert-test-utils.js");
type Receiver = import("./alert-test-utils.js").Receiver;

/**
 * THE redaction proof for T3-OTEL.
 *
 * A real runbook run executes through the real executor with tracing ON, an
 * injected fake transport, and a loopback fake OTLP collector that records
 * every byte of every request body. The run is deliberately poisoned: a secret
 * parameter whose value is a unique marker, a script whose text is a unique
 * marker, and output containing a unique marker. Then the test asserts none of
 * those markers appear anywhere on the wire or in the in-memory tail ring.
 *
 * Poison-first is chosen over trust-first on purpose: if a future change pipes
 * the script, a parameter VALUE, or output into an attribute, this file fails
 * loudly — it does not need to know WHICH attribute, only that a secret left
 * the process.
 */

const HOLDER = "otel-holder";
const FAST = { flushIntervalMs: 20, cancelCheckIntervalMs: 5000, heartbeatIntervalMs: 5000 };

const SECRET_VALUE = "POISON-SECRET-vKfw32JdQx0lmVH8"; // run parameter VALUE (type: secret)
const PARAM_VALUE_PLAIN = "POISON-PLAIN-pFq7Nzt2YbXwR5"; // run parameter VALUE (type: string)
const SCRIPT_MARKER = "UNIQUE-SCRIPT-MARKER-8df21c not-a-real-command";
const OUTPUT_MARKER = "POISON-STDOUT-Z9tKd4Lm2QpNs7Vr";

let runbookId = 0;
let serverId = 0;

beforeAll(async () => {
  const server = await prisma.server.create({
    data: { hostname: "poison-host.example.com", ip: "198.51.100.250", username: "ops" },
  });
  serverId = server.id;
  const rb = await prisma.runbook.create({
    data: {
      name: "otel-poison-runbook",
      script: `echo ${SCRIPT_MARKER}`,
      targetSelector: { serverIds: [serverId] },
      parameters: [
        RunbookParamDef.parse({ name: "SECRET_TOKEN", type: "secret" }),
        RunbookParamDef.parse({ name: "BUILD_REF", type: "string" }),
      ],
    },
  });
  runbookId = rb.id;
});

afterEach(async () => {
  await prisma.runbookRun.deleteMany({ where: { runbookId } });
  emitted.length = 0;
  useOutboundPolicy(null);
  resetOtelExporterForTests();
  (env as Record<string, unknown>).OTEL_ENABLED = false;
  (env as Record<string, unknown>).OTEL_EXPORTER_OTLP_ENDPOINT = "";
  (env as Record<string, unknown>).OTEL_TAIL_RING_ENABLED = false;
  (env as Record<string, unknown>).RUNBOOK_OTEL_ATTRIBUTE_PARAMS = false;
  (env as Record<string, unknown>).OTEL_TRACES_SAMPLER_ARG = "";
  validateEndpoint();
  resetOtelConfigForTests();
});

afterAll(async () => {
  await prisma.runbook.deleteMany({ where: { name: { startsWith: "otel-poison" } } });
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "poison-host" } } });
});

async function makePoisonRun(extra: { traceParentUpstream?: string | null } = {}) {
  const rb = await prisma.runbook.findUniqueOrThrow({ where: { id: runbookId } });
  return insertRun({
    runbook: { ...rb, concurrency: 2, maxFailures: null },
    servers: [{ id: serverId, hostname: "poison-host.example.com" }],
    defs: rb.parameters as never,
    values: { SECRET_TOKEN: SECRET_VALUE, BUILD_REF: PARAM_VALUE_PLAIN },
    triggeredBy: "user",
    requestedById: null,
    status: "queued",
    dryRun: false,
    traceParentUpstream: extra.traceParentUpstream ?? null,
  });
}

const transportWithOutput = async (_run: unknown, _sid: number, deps: { onStdout: (s: string) => void }) => {
  deps.onStdout(`${OUTPUT_MARKER}\nsecret-ish line password=sneakyvalue\n`);
  return { status: "succeeded" as const, exitCode: 0 };
};

function enableTracing(url: string) {
  (env as Record<string, unknown>).OTEL_ENABLED = true;
  (env as Record<string, unknown>).OTEL_EXPORTER_OTLP_ENDPOINT = url;
  (env as Record<string, unknown>).OTEL_BSP_MAX_EXPORT_BATCH_SIZE = 500;
  (env as Record<string, unknown>).OTEL_BSP_SCHEDULE_DELAY_MS = 600_000; // flush manually
  validateEndpoint();
  resetOtelConfigForTests();
  useOutboundPolicy(LOCAL_POLICY);
}

async function runOnceWithCollector(reply?: (n: number) => { status: number; body?: string }) {
  const collector: Receiver = await startReceiver((_req, n) => reply?.(n) ?? { status: 200, body: "{}" });
  try {
    enableTracing(collector.url);
    const runId = await makePoisonRun();
    const id = await claimNextRun(HOLDER);
    expect(id).toBe(runId);
    const status = await executeRun(runId, { holder: HOLDER, runOnHost: transportWithOutput as never, globalLimit: pLimit(4), ...FAST });
    expect(status).toBe("succeeded");
    await exporter.flush();
    const wire = collector.received.map((r) => r.body).join("\n");
    const headers = collector.received.map((r) => JSON.stringify(r.headers)).join("\n");
    return { collector, runId, wire, headers, bodies: collector.received.map((r) => r.body) };
  } finally {
    await collector.close();
  }
}

describe("redaction proof: secrets in, secrets never out", () => {
  it("a traced run ships spans that carry no secret, no script, no output", async () => {
    (env as Record<string, unknown>).RUNBOOK_OTEL_ATTRIBUTE_PARAMS = true; // names ON — values must STILL never appear
    const { collector, wire } = await runOnceWithCollector();
    expect(collector.received.length).toBeGreaterThan(0);
    expect(wire).toContain("poison-host.example.com"); // positive control: spans really flowed

    // The four poison markers must not exist anywhere on the wire…
    for (const poison of [SECRET_VALUE, PARAM_VALUE_PLAIN, SCRIPT_MARKER, OUTPUT_MARKER]) {
      expect(wire, `wire must not contain ${poison.slice(0, 12)}…`).not.toContain(poison);
    }
    // …nor in what was sent as headers, nor in the local tail ring, nor in the
    // serialized queue/exporter state the process keeps.
    expect(collector.received.map((r) => JSON.stringify(r.headers)).join()).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(exporter.queue)).not.toContain(SECRET_VALUE);
    // Parameter VALUES must be absent even though names are on.
    expect(wire).toContain("SECRET_TOKEN"); // the NAME is allowed (opt-in)
    expect(wire).toContain("BUILD_REF");
    // And the masked copy the DB keeps ("***") must not have leaked either way.
    expect(wire).not.toContain("sneakyvalue");
  });

  it("tracing OFF (the shipped default): zero outbound requests, zero trace columns", async () => {
    // env defaults are restored in afterEach; ENABLED stays false here.
    const collector = await startReceiver();
    useOutboundPolicy(LOCAL_POLICY);
    try {
      const runId = await makePoisonRun();
      const id = await claimNextRun(HOLDER);
      expect(await executeRun(id!, { holder: HOLDER, runOnHost: transportWithOutput as never, globalLimit: pLimit(4), ...FAST })).toBe("succeeded");
      expect(collector.received).toHaveLength(0);
      const run = await prisma.runbookRun.findUniqueOrThrow({ where: { id: runId } });
      expect(run.traceParent).toBeNull();
      expect(run.traceId).toBeNull();
    } finally {
      await collector.close();
    }
  });

  it("tracing ON through a broken collector: the run still succeeds, drops counted", async () => {
    const { runId, collector } = await runOnceWithCollector(() => ({ status: 500, body: "boom" }));
    expect(collector.received.length).toBeGreaterThan(0); // we tried
    const run = await prisma.runbookRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("succeeded"); // export failure cannot fail the run
    expect(exporter.droppedFailed).toBeGreaterThan(0);
    expect(run.traceId).toMatch(/^[0-9a-f]{32}$/); // correlation still recorded
  });

  it("stores correlation columns when the span is real, and continues an upstream webhook trace", async () => {
    (env as Record<string, unknown>).OTEL_TAIL_RING_ENABLED = true;
    const upstream = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const collector = await startReceiver(() => ({ status: 200, body: "{}" }));
    try {
      enableTracing(collector.url);
      const runId = await makePoisonRun({ traceParentUpstream: upstream });
      const id = await claimNextRun(HOLDER);
      expect(await executeRun(id!, { holder: HOLDER, runOnHost: transportWithOutput as never, globalLimit: pLimit(4), ...FAST })).toBe("succeeded");
      await exporter.flush();
      const run = await prisma.runbookRun.findUniqueOrThrow({ where: { id: runId } });
      expect(run.traceParentUpstream).toBe(upstream);
      expect(run.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736"); // SAME trace as the webhook sender
      expect(run.traceParent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);

      const doc = JSON.parse(collector.received[0]!.body) as { resourceSpans: { scopeSpans: { spans: { traceId: string; spanId: string; parentSpanId?: string | null; name: string }[] }[] }[] };
      const spans = doc.resourceSpans[0]!.scopeSpans[0]!.spans;
      const root = spans.find((s) => s.name.startsWith("runbook.run"))!;
      const host = spans.find((s) => s.name.includes("poison-host"))!;
      expect(root.parentSpanId).toBe("00f067aa0ba902b7"); // the sender's span, as our parent
      expect(host.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
      expect(host.parentSpanId).toBe(root.spanId); // host under OUR root span, not the sender's

      // Tail ring sees the same (and equally carries no poison).
      const { otelTail } = await import("../lib/otel.js");
      const ring = JSON.stringify(otelTail(100));
      expect(ring).toContain("poison-host.example.com");
      expect(ring).not.toContain(SECRET_VALUE);
      expect(ring).not.toContain(SCRIPT_MARKER);
      expect(ring).not.toContain(OUTPUT_MARKER);
    } finally {
      await collector.close();
    }
  });

  it("span vocabulary check: only the attribute names otel-attrs.ts defines are on the wire", async () => {
    const { bodies } = await runOnceWithCollector();
    const allowed = new Set([
      "rackmap.runbook.run_id", "rackmap.runbook.id", "rackmap.runbook.name", "rackmap.runbook.version",
      "rackmap.runbook.trigger", "rackmap.runbook.actor", "rackmap.runbook.host_count", "rackmap.runbook.dry_run",
      "rackmap.approval.actor", "rackmap.runbook.approval_wait_ms", "rackmap.runbook.status", "rackmap.runbook.error_class",
      "rackmap.server.id", "rackmap.server.hostname", "rackmap.runbook.step_index", "rackmap.runbook.exit_code",
      "rackmap.runbook.duration_ms", "rackmap.runbook.concurrency_limit", "rackmap.runbook.concurrency_wait_ms",
      "rackmap.runbook.global_wait_ms", "rackmap.runbook.error_code", "rackmap.runbook.timeout_sec",
      "rackmap.runbook.attempt", "rackmap.trace.continued",
      "rackmap.runbook.hosts_succeeded", "rackmap.runbook.hosts_failed", "rackmap.runbook.hosts_skipped",
      "rackmap.runbook.param_names",
    ]);
    for (const body of bodies) {
      const doc = JSON.parse(body) as {
        resourceSpans: { scopeSpans: { spans: { attributes?: { key: string }[]; events?: { name: string; attributes: Record<string, unknown> }[] }[] }[] }[];
      };
      for (const s of doc.resourceSpans[0]!.scopeSpans[0]!.spans) {
        for (const a of s.attributes ?? []) expect(allowed.has(a.key), `attribute ${a.key} not in vocabulary`).toBe(true);
        for (const e of s.events ?? []) expect(e.name.startsWith("rackmap."), `event ${e.name}`).toBe(true);
      }
    }
  });
});
