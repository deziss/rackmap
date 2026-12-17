import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { prisma } from "../db.js";
import {
  acknowledgeRun,
  advanceEscalation,
  openRunForEvent,
  resolveRunForEvent,
  stepTimeline,
} from "../services/maintenance/escalation.js";
import { invalidateCoverageCache, loadCoverage } from "../services/maintenance/store.js";
import { materializeOccurrences } from "../services/maintenance/windows.service.js";

/**
 * Escalation chains (T1-3): person → person → channel, stopped by an
 * acknowledgement, frozen by a maintenance window.
 *
 * Delivery itself is not exercised here: a "person" step goes through
 * sendEmail(), which no-ops with a warning when SMTP_HOST is unset (it is, in
 * tests), and a "channel" step goes through emitAlert() into the shared outbox,
 * which alert-dispatcher.test.ts already covers. What is tested is the part that
 * is unique to escalation and easy to get wrong: WHO is next, WHEN, whether a
 * second replica fires a step twice, and what an acknowledgement actually stops.
 *
 * `advanceEscalation(now)` takes the clock, so nothing here waits or fakes time.
 */

const MIN = 60_000;
let adminId = "";
let editorId = "";
let hostId = 0;
const policyIds: number[] = [];
const windowIds: number[] = [];

interface PolicyOpts {
  initialDelayMinutes?: number;
  stepTimeoutMinutes?: number;
  maxCycles?: number;
  respectMaintenance?: boolean;
  eventTypes?: string[];
}

async function makePolicy(
  steps: { targetKind: "user" | "channel"; userId?: string; channelId?: number }[],
  opts: PolicyOpts = {},
) {
  // Own the policy table: `openRunForEvent` opens a run for every enabled policy
  // that claims the event, so a policy left enabled by an earlier test in this
  // file would answer too and the counts would drift for reasons unrelated to
  // the assertion.
  await isolatePolicies();
  const p = await prisma.escalationPolicy.create({
    data: {
      name: `esc-test-${Math.random().toString(36).slice(2, 10)}`,
      initialDelayMinutes: opts.initialDelayMinutes ?? 0,
      stepTimeoutMinutes: opts.stepTimeoutMinutes ?? 15,
      maxCycles: opts.maxCycles ?? 1,
      respectMaintenance: opts.respectMaintenance ?? true,
      eventTypes: opts.eventTypes ?? ["server_down"],
      steps: { createMany: { data: steps.map((s, i) => ({ position: i, ...s, afterMinutes: 0 })) } },
    },
  });
  policyIds.push(p.id);
  return p;
}

function openRun(policyId: number, startedAt: Date, dedupKey: string) {
  return prisma.escalationRun.create({
    data: {
      policyId,
      dedupKey,
      title: "web-3 is down",
      summary: "SSH probe refused on 10.0.0.3:22",
      status: "open",
      stepIndex: 0,
      cycle: 1,
      startedAt,
      nextAt: startedAt,
      serverId: hostId,
    },
  });
}

/**
 * `openRunForEvent` opens a run for EVERY enabled policy that claims the event —
 * correct behaviour, but it means these tests must own the policy table, or a
 * policy an earlier test in this file left enabled answers too.
 */
async function isolatePolicies() {
  await prisma.escalationPolicy.updateMany({ where: { enabled: true }, data: { enabled: false } });
}

beforeAll(async () => {
  const admin = await prisma.user.findUnique({ where: { email: "admin@inventory.local" }, select: { id: true } });
  const editor = await prisma.user.findUnique({ where: { email: "editor@inventory.local" }, select: { id: true } });
  if (!admin || !editor) throw new Error("fixture users missing");
  adminId = admin.id;
  editorId = editor.id;
  const host = await prisma.server.create({
    data: { hostname: "escalation-host.test.example.com", ip: "127.0.0.9", sshPort: 1, username: "ops" },
  });
  hostId = host.id;
});

afterAll(async () => {
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
  await prisma.escalationPolicy.deleteMany({ where: { id: { in: policyIds } } }); // runs cascade
  await prisma.alertEvent.deleteMany({ where: { type: "escalation" } });
  await prisma.server.deleteMany({ where: { id: hostId } });
  invalidateCoverageCache();
});

beforeEach(async () => {
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
  windowIds.length = 0;
  invalidateCoverageCache();
});

describe("stepTimeline", () => {
  it("spaces steps by stepTimeoutMinutes when the operator wrote no explicit offsets", async () => {
    const p = await makePolicy(
      [{ targetKind: "user", userId: adminId }, { targetKind: "user", userId: editorId }, { targetKind: "channel" }],
      { initialDelayMinutes: 5, stepTimeoutMinutes: 20 },
    );
    const started = new Date("2026-04-01T12:00:00Z");
    const plan = await stepTimeline(p.id, started);
    expect(plan.map((s) => s.firesAt.toISOString())).toEqual([
      "2026-04-01T12:05:00.000Z",
      "2026-04-01T12:25:00.000Z",
      "2026-04-01T12:45:00.000Z",
    ]);
    expect(plan.map((s) => s.targetKind)).toEqual(["user", "user", "channel"]);
  });

  it("honours an explicit afterMinutes, and never goes backwards", async () => {
    await isolatePolicies();
    const p = await prisma.escalationPolicy.create({
      data: {
        name: `esc-test-explicit-${Date.now()}`,
        initialDelayMinutes: 0,
        stepTimeoutMinutes: 60,
        steps: {
          createMany: {
            data: [
              { position: 0, targetKind: "user", userId: adminId, afterMinutes: 0 },
              { position: 1, targetKind: "user", userId: editorId, afterMinutes: 5 }, // earlier than +60
            ],
          },
        },
      },
    });
    policyIds.push(p.id);
    const plan = await stepTimeline(p.id, new Date("2026-04-01T12:00:00Z"));
    expect(plan.map((s) => s.firesAt.toISOString())).toEqual([
      "2026-04-01T12:00:00.000Z",
      "2026-04-01T12:05:00.000Z",
    ]);
  });

  it("repeats the chain maxCycles times, each cycle starting after the previous one ends", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }, { targetKind: "user", userId: editorId }], {
      initialDelayMinutes: 0,
      stepTimeoutMinutes: 10,
      maxCycles: 2,
    });
    const plan = await stepTimeline(p.id, new Date("2026-04-01T12:00:00Z"));
    expect(plan).toHaveLength(4);
    expect(plan.map((s) => s.cycle)).toEqual([1, 1, 2, 2]);
    // Cycle 1: 12:00, 12:10. The chain's span is 20 min (12:00 → 12:20 exclusive),
    // so cycle 2 begins at 12:20 — cycles never overlap.
    expect(plan.map((s) => s.firesAt.toISOString())).toEqual([
      "2026-04-01T12:00:00.000Z",
      "2026-04-01T12:10:00.000Z",
      "2026-04-01T12:20:00.000Z",
      "2026-04-01T12:30:00.000Z",
    ]);
  });

  it("fromIndex skips steps already fired", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }, { targetKind: "user", userId: editorId }]);
    const plan = await stepTimeline(p.id, new Date("2026-04-01T12:00:00Z"), 1);
    expect(plan).toHaveLength(1);
    expect(plan[0]?.userId).toBe(editorId);
  });
});

describe("advanceEscalation", () => {
  it("fires step 1 then step 2, one step per call, recording each attempt", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }, { targetKind: "user", userId: editorId }]);
    const t0 = new Date(Date.now() - 10 * MIN);
    const run = await openRun(p.id, t0, "rackmap:server:advance-basic");

    const first = await advanceEscalation(new Date());
    expect(first.fired).toBeGreaterThanOrEqual(1);
    let r = await prisma.escalationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(r.stepIndex).toBe(1);
    expect(r.status).toBe("open");
    // Only the due step went out — step 2 is 15 minutes away.
    expect(await prisma.escalationStepDelivery.count({ where: { runId: run.id } })).toBe(1);
    expect(r.nextAt?.toISOString()).toBe(new Date(t0.getTime() + 15 * MIN).toISOString());

    await advanceEscalation(new Date(t0.getTime() + 20 * MIN));
    r = await prisma.escalationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(r.stepIndex).toBe(2);

    const deliveries = await prisma.escalationStepDelivery.findMany({ where: { runId: run.id }, orderBy: { position: "asc" } });
    expect(deliveries.map((d) => [d.position, d.userId, d.status])).toEqual([
      [0, adminId, "sent"],
      [1, editorId, "sent"],
    ]);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });

  it("marks the run exhausted as soon as the last step is done, instead of paging forever", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }], { maxCycles: 1 });
    const t0 = new Date(Date.now() - 10 * MIN);
    const run = await openRun(p.id, t0, "rackmap:server:exhaust");
    const first = await advanceEscalation(new Date());
    expect(first.fired).toBe(1);
    expect(first.resolved).toBe(1);

    const r = await prisma.escalationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(r.status).toBe("exhausted");
    expect(r.nextAt).toBeNull();
    // Nothing is due ever again.
    const second = await advanceEscalation(new Date(Date.now() + 60 * MIN));
    expect(second.advanced).toBe(0);
    expect(await prisma.escalationStepDelivery.count({ where: { runId: run.id } })).toBe(1);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });

  it("a step whose person vanished is skipped with a reason, not silently lost", async () => {
    // A real user first: EscalationStep.userId has onDelete: SetNull, which is
    // exactly how a deleted operator shows up at dispatch time — a null target.
    const ghost = await prisma.user.create({
      data: { id: `ghost-${Date.now()}`, email: `ghost-${Date.now()}@inventory.local`, name: "Leaver", emailVerified: true, role: "editor" },
    });
    const p = await makePolicy([{ targetKind: "user", userId: ghost.id }]);
    await prisma.user.delete({ where: { id: ghost.id } });

    const run = await openRun(p.id, new Date(Date.now() - MIN), "rackmap:server:ghost");
    const res = await advanceEscalation(new Date());
    expect(res.fired).toBe(0);
    const d = await prisma.escalationStepDelivery.findFirstOrThrow({ where: { runId: run.id } });
    expect(d.status).toBe("suppressed");
    expect(d.reason).toMatch(/no user|no longer exists/);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });

  it("fires the SAME step on at most one caller (compare-and-swap, multi-replica safe)", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }, { targetKind: "user", userId: editorId }]);
    const run = await openRun(p.id, new Date(Date.now() - 10 * MIN), "rackmap:server:race");
    // Two "replicas", same instant, distinct holders: only one may claim the step.
    const [a, b] = await Promise.all([advanceEscalation(new Date()), advanceEscalation(new Date())]);
    expect(a.advanced + b.advanced).toBe(1);
    expect(await prisma.escalationStepDelivery.count({ where: { runId: run.id } })).toBe(1);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });

  it("does nothing for an acknowledged run — that is the whole point of an ack", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }, { targetKind: "user", userId: editorId }]);
    const run = await openRun(p.id, new Date(Date.now() - 10 * MIN), "rackmap:server:acked");
    await acknowledgeRun({ runId: run.id, by: "admin@inventory.local", note: "on it" });
    const res = await advanceEscalation(new Date(Date.now() + 60 * MIN));
    expect(res.advanced).toBe(0);
    expect(await prisma.escalationStepDelivery.count({ where: { runId: run.id } })).toBe(0);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });
});

describe("maintenance freezes a chain", () => {
  it("respects the window: no step fires, the index is rewound, and it resumes after the window", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }], { respectMaintenance: true });
    const endsAt = new Date(Date.now() + 30 * MIN);
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: "freeze test",
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 60,
        startsAt: new Date(Date.now() - 5 * MIN),
        endsAt,
        scope: "server",
        targets: { createMany: { data: [{ kind: "server", targetId: hostId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id);
    invalidateCoverageCache();
    await loadCoverage(new Date(), { force: true });

    const run = await openRun(p.id, new Date(Date.now() - 10 * MIN), "rackmap:server:frozen");
    const res = await advanceEscalation(new Date());
    expect(res.suppressed).toBe(1);
    expect(res.fired).toBe(0);

    const r = await prisma.escalationRun.findUniqueOrThrow({ where: { id: run.id } });
    // Frozen, not skipped: the step is still ahead of us and the count records why.
    expect(r.stepIndex).toBe(0);
    expect(r.suppressedCount).toBe(1);
    expect(r.nextAt?.getTime()).toBeGreaterThan(endsAt.getTime());
    const d = await prisma.escalationStepDelivery.findFirstOrThrow({ where: { runId: run.id } });
    expect(d.status).toBe("suppressed");
    expect(d.reason).toMatch(/freeze test/);

    // After the window the chain runs normally — a pre-existing break is not lost.
    await prisma.escalationRun.update({ where: { id: run.id }, data: { nextAt: new Date(endsAt.getTime() + 60_000) } });
    const after = await advanceEscalation(new Date(endsAt.getTime() + 60_000));
    expect(after.fired).toBe(1);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });

  it("respectMaintenance:false is the operator's explicit override and pages anyway", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }], { respectMaintenance: false });
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: "ignored window",
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 60,
        startsAt: new Date(Date.now() - 5 * MIN),
        endsAt: new Date(Date.now() + 30 * MIN),
        scope: "server",
        targets: { createMany: { data: [{ kind: "server", targetId: hostId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id);
    invalidateCoverageCache();

    const run = await openRun(p.id, new Date(Date.now() - 10 * MIN), "rackmap:server:override");
    const res = await advanceEscalation(new Date());
    expect(res.fired).toBe(1);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });
});

describe("acknowledgeRun / resolveRunForEvent", () => {
  it("acknowledge stops the chain, records who and why, and is found by dedupKey too", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }]);
    const run = await openRun(p.id, new Date(Date.now() - 10 * MIN), "rackmap:server:ackme");

    const byKey = await acknowledgeRun({ dedupKey: "rackmap:server:ackme", by: "admin@inventory.local", note: "investigating" });
    expect(byKey).toMatchObject({ id: run.id, dedupKey: "rackmap:server:ackme", alreadyAcknowledged: false });

    const r = await prisma.escalationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(r).toMatchObject({ status: "acknowledged", acknowledgedBy: "admin@inventory.local" });
    expect(r.acknowledgedAt).toBeInstanceOf(Date);
    expect(r.nextAt).toBeNull(); // no future step is scheduled

    const ack = await prisma.maintenanceAck.findFirstOrThrow({ where: { dedupKey: "rackmap:server:ackme" } });
    expect(ack).toMatchObject({ kind: "escalation", status: "active", note: "investigating" });

    // A second ack (double click, a retrying phone) succeeds but must not rewrite
    // the first responder or pile up ack rows.
    const twice = await acknowledgeRun({ dedupKey: "rackmap:server:ackme", by: "someone-else@inventory.local" });
    expect(twice).toMatchObject({ id: run.id, alreadyAcknowledged: true });
    const after = await prisma.escalationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.acknowledgedBy).toBe("admin@inventory.local");
    expect(await prisma.maintenanceAck.count({ where: { dedupKey: "rackmap:server:ackme" } })).toBe(1);
    await prisma.escalationRun.delete({ where: { id: run.id } });
  });

  it("returns null for an unknown key (an ack for a resolved incident is not an error)", async () => {
    expect(await acknowledgeRun({ dedupKey: "rackmap:server:nope", by: "a@b.c" })).toBeNull();
  });

  it("a resolve closes every open run for the key and expires its acks", async () => {
    const p1 = await makePolicy([{ targetKind: "user", userId: adminId }]);
    const p2 = await makePolicy([{ targetKind: "user", userId: editorId }]);
    const a = await openRun(p1.id, new Date(Date.now() - 10 * MIN), "rackmap:server:resolveme");
    const b = await openRun(p2.id, new Date(Date.now() - 10 * MIN), "rackmap:server:resolveme");
    await acknowledgeRun({ runId: a.id, by: "admin@inventory.local" });

    expect(await resolveRunForEvent("rackmap:server:resolveme")).toBe(2);
    const rows = await prisma.escalationRun.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(rows.every((r) => r.status === "resolved" && r.nextAt === null)).toBe(true);
    expect(await prisma.maintenanceAck.count({ where: { dedupKey: "rackmap:server:resolveme", status: "active" } })).toBe(0);

    // A re-trigger after the resolve must be able to open a fresh run, so the
    // resolve must not leave anything in open/acknowledged.
    expect(await prisma.escalationRun.count({ where: { dedupKey: "rackmap:server:resolveme", status: { in: ["open", "acknowledged"] } } })).toBe(0);
    await prisma.escalationRun.deleteMany({ where: { id: { in: [a.id, b.id] } } });
  });
});

describe("openRunForEvent", () => {
  it("opens a run for a matching trigger and skips it when one is already open", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }], { eventTypes: ["server_down"] });
    const opened = await openRunForEvent({
      type: "server_down",
      severity: "critical",
      action: "trigger",
      dedupKey: "rackmap:server:openme",
      title: "web-1 is down",
      summary: "probe refused",
      target: { serverId: hostId },
    });
    expect(opened).toHaveLength(1);
    // The flapping host's second trigger must not queue a second chain.
    const again = await openRunForEvent({
      type: "server_down",
      severity: "critical",
      action: "trigger",
      dedupKey: "rackmap:server:openme",
      title: "web-1 is down",
      summary: "probe refused",
      target: { serverId: hostId },
    });
    expect(again).toHaveLength(0);
    await prisma.escalationRun.deleteMany({ where: { id: { in: opened } } });
  });

  it("does not open for a resolve, an info event, or a policy that ignores the event type", async () => {
    const p = await makePolicy([{ targetKind: "user", userId: adminId }], { eventTypes: ["server_down"] });
    const base = { severity: "critical" as const, title: "t", summary: "s", target: { serverId: hostId }, dedupKey: "k" };
    expect(await openRunForEvent({ ...base, type: "server_down", action: "resolve" })).toHaveLength(0);
    expect(await openRunForEvent({ ...base, type: "server_down", action: "info" })).toHaveLength(0);
    expect(await openRunForEvent({ ...base, type: "service_down", action: "trigger" })).toHaveLength(0);
    // No dedupKey → no incident identity → nothing that could ever be resolved.
    expect(await openRunForEvent({ ...base, type: "server_down", action: "trigger", dedupKey: null })).toHaveLength(0);
    expect(await prisma.escalationRun.count({ where: { policyId: p.id } })).toBe(0);
  });

  it("honours the policy's minSeverity filter", async () => {
    await isolatePolicies();
    const p = await prisma.escalationPolicy.create({
      data: {
        name: `esc-test-sev-${Date.now()}`,
        eventTypes: ["server_down"],
        filters: { minSeverity: "critical" },
        steps: { createMany: { data: [{ position: 0, targetKind: "user", userId: adminId, afterMinutes: 0 }] } },
      },
    });
    policyIds.push(p.id);
    const opts = { type: "server_down" as const, action: "trigger" as const, title: "t", summary: "s", target: { serverId: hostId } };
    expect(await openRunForEvent({ ...opts, severity: "warning", dedupKey: "rackmap:server:sev-warn" })).toHaveLength(0);
    const opened = await openRunForEvent({ ...opts, severity: "critical", dedupKey: "rackmap:server:sev-crit" });
    expect(opened).toHaveLength(1);
    await prisma.escalationRun.deleteMany({ where: { id: { in: opened } } });
  });
});
