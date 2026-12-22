import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { createSource, ingestPathFor } from "../services/webhooks/inbound.js";
import { restoreLicense, setLicenseTier } from "./alert-test-utils.js";
import { loginAs } from "./helpers.js";

/**
 * The two edges T3-OTEL adds to the public surface:
 *
 *  1. a webhook sender's `traceparent` becomes run.traceParentUpstream —
 *     canonicalized, never stored verbatim, malformed headers stored as null;
 *  2. GET /api/v1/otel/{stats,tail} follow the house auth rules (session +
 *     runbook:read) and /tail hides behind OTEL_TAIL_RING_ENABLED with a 404.
 */

const app = await createApp();
let seq = 0;
const uniq = () => `${++seq}-${Math.random().toString(36).slice(2, 8)}`;

let serverId = 0;
let runbookId = 0;

beforeAll(async () => {
  await setLicenseTier("pro"); // runbook dispatch is a licensed feature
  const server = await prisma.server.create({
    data: { hostname: `tp-${uniq()}.test.example.com`, ip: "203.0.113.88", username: "ops" },
  });
  serverId = server.id;
  const rb = await prisma.runbook.create({
    data: {
      name: `tp-rb-${uniq()}`,
      script: "echo hi",
      targetSelector: { serverIds: [serverId] },
      webhookDispatchable: true,
      requireApproval: false,
      runAs: "sshUser",
      allowTargetOverride: false,
    },
  });
  runbookId = rb.id;
});

afterAll(async () => {
  await prisma.runbookRun.deleteMany({ where: { runbook: { name: { startsWith: "tp-rb-" } } } });
  await prisma.runbook.deleteMany({ where: { name: { startsWith: "tp-rb-" } } });
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "tp-" } } });
  await prisma.webhookSource.deleteMany({ where: { name: { startsWith: "tp-" } } });
  await restoreLicense();
});

async function postIngest(body: unknown, headers: Record<string, string> = {}) {
  const created = await createSource({ name: `tp-${uniq()}`, tagIds: [], matchField: "none", runbookId } as never, null);
  const res = await app.request(ingestPathFor(created.token), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  const run = await prisma.runbookRun.findFirstOrThrow({ where: { runbookId: created.dto.runbookId ?? runbookId }, orderBy: { id: "desc" } });
  return run;
}

describe("webhook traceparent → run.traceParentUpstream", () => {
  it("stores a valid traceparent canonicalized (case + whitespace normalized)", async () => {
    const run = await postIngest({ a: 1 }, { traceparent: " 00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01 " });
    expect(run.traceParentUpstream).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
  });

  it("preserves a non-standard flags byte, and stores nothing for malformed or oversized headers", async () => {
    const run = await postIngest({ a: 1 }, { traceparent: "00-11111111111111111111111111111111-2222222222222222-0d" });
    expect(run.traceParentUpstream).toBe("00-11111111111111111111111111111111-2222222222222222-0d");

    for (const bad of ["garbage", "00-nope-nope-01", "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "x".repeat(4096)]) {
      const r = await postIngest({ a: 1 }, { traceparent: bad });
      expect(r.traceParentUpstream, bad.slice(0, 16)).toBeNull();
    }
    const none = await postIngest({ a: 1 });
    expect(none.traceParentUpstream).toBeNull();
  });
});

describe("GET /api/v1/otel/stats and /tail", () => {
  async function call(path: string, cookie: string) {
    const res = await app.request(`/api/v1/otel/${path}`, { headers: { cookie } });
    return { status: res.status, json: await res.json().catch(() => null) as Record<string, unknown> | null };
  }

  it("requires authentication", async () => {
    const res = await app.request("/api/v1/otel/stats");
    expect(res.status).toBe(401);
  });

  it("stats answers for runbook:read holders with the exporter counters", async () => {
    const cookie = await loginAs(app, "admin");
    const { status, json } = await call("stats", cookie);
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, enabled: false, queued: 0 });
    expect(json).toHaveProperty("droppedQueueFull");
    expect(json).toHaveProperty("tailRingEnabled");
  });

  it("a viewer is refused: the same boundary as run history itself", async () => {
    const cookie = await loginAs(app, "viewer");
    expect((await call("stats", cookie)).status).toBe(403);
    expect((await call("tail", cookie)).status).toBe(403);
  });

  it("tail is one notch stricter than stats: admin role required even for a runbook:read editor", async () => {
    const cookie = await loginAs(app, "editor"); // editors hold runbook:read
    expect((await call("stats", cookie)).status).toBe(200);
    expect((await call("tail", cookie)).status).toBe(403);
  });

  it("tail is 404 while OTEL_TAIL_RING_ENABLED is off (the default), 200 with spans when on", async () => {
    const cookie = await loginAs(app, "admin");
    expect((await call("tail", cookie)).status).toBe(404);

    const before = env.OTEL_TAIL_RING_ENABLED;
    (env as Record<string, unknown>).OTEL_TAIL_RING_ENABLED = true;
    try {
      const { status, json } = await call("tail", cookie);
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: true, count: 0 });
      expect(Array.isArray(json!.spans)).toBe(true);
    } finally {
      (env as Record<string, unknown>).OTEL_TAIL_RING_ENABLED = before;
    }
  });
});
