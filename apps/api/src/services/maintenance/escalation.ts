import { ALERT_SEVERITY_RANK, type AlertChannelFilters, type AlertEventType, type AlertSeverity } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { escapeEmailHtml as esc } from "../email.service.js";
import { emitAlert } from "../alerting/emit.js";
import { parseFilters, matchesFilters, resolveEventScope, type EventScope } from "../alerting/filters.js";
import { loadCoverage, serverSpans, serviceSpans } from "./store.js";

/**
 * Escalation chains: person → person → channel (T1-3).
 *
 * ── The pipeline ───────────────────────────────────────────────────────────
 *   1. `openRunForEvent` — called from emitAlert's fan-out. A policy whose
 *      eventTypes + filters match the event opens an EscalationRun.
 *   2. `advanceEscalation` — the maintenance sweeper's tick. For every open run
 *      whose `nextAt` has passed AND which nobody has acknowledged, it fires the
 *      current step and moves to the next.
 *   3. `acknowledgeRun` — an operator (or their email link) stops the chain.
 *      `resolveRun` — the incident's own resolve event closes it.
 *
 * ── Step delivery ──────────────────────────────────────────────────────────
 * A "channel" step calls emitAlert() like any other feature: the outbox, the
 * retries, the delivery log and the license gate all stay in one place, and this
 * module never opens a socket. A "person" step is an email to that one address —
 * a channel step cannot do it, because a channel broadcasts to a room and paging
 * a specific human is the entire point of a chain. sendEmail() is the same
 * best-effort transport notify.service.ts has always used.
 *
 * ── Why advancing is compare-and-swap ──────────────────────────────────────
 * `nextAt` is the only clock, and there is no per-row lock. Two replicas (or a
 * sweep that overlaps itself) must not both fire step 3. So advancing is a
 * conditional update:
 *
 *   UPDATE escalation_run SET stepIndex=n+1, nextAt=…
 *    WHERE id=? AND status='open' AND stepIndex=n AND nextAt=?
 *
 * and only the replica whose update touched exactly one row is allowed to send.
 * Exactly-once claiming, at-least-once sending, which is the same trade-off the
 * alert dispatcher already makes — a duplicate page is survivable, a missed one
 * is not, and the delivery row's idempotency key lets a receiver drop the twin.
 *
 * ── Maintenance and acknowledgement ────────────────────────────────────────
 * A policy with respectMaintenance (the default) does not advance while a window
 * covers the resource: the counters freeze, `nextAt` stays where it was, and the
 * chain resumes when the window closes. That is recorded per attempt in
 * EscalationStepDelivery with status "suppressed", so "why didn't Alice get
 * paged?" has an answer in the UI rather than being inferred from silence.
 */

/** Small pause after a window closes, so the last minute of cleanup is not paged. */
const GRACE_AFTER_WINDOW_MS = 30_000;

export interface EscalationTarget {
  serverId?: number | null;
  serviceId?: number | null;
  heartbeatId?: number | null;
  tagIds?: number[];
  environment?: string | null;
}

interface PolicyRow {
  id: number;
  name: string;
  respectMaintenance: boolean;
  eventTypes: string[];
  filters: unknown;
}

/**
 * Opens a run for every enabled policy that claims this event.
 *
 * Called from emitAlert AFTER the channel fan-out succeeded: escalation is a
 * second opinion on the same event, and a channel routing failure must not stop
 * a person from being paged (nor should an escalation problem lose the channel
 * delivery, which is why emitAlert wraps this in a try/catch).
 */
export async function openRunForEvent(e: {
  type: AlertEventType;
  severity: AlertSeverity;
  action: "trigger" | "resolve" | "info";
  dedupKey?: string | null;
  title: string;
  summary: string;
  target: EscalationTarget;
  now?: Date;
}): Promise<number[]> {
  // Only a trigger opens a chain. A resolve closes one (see resolveRunForEvent);
  // an "info" event has nothing to escalate.
  if (e.action !== "trigger" || !e.dedupKey) return [];
  const now = e.now ?? new Date();

  const policies = await prisma.escalationPolicy.findMany({
    where: { enabled: true, eventTypes: { has: e.type } },
    select: { id: true, name: true, respectMaintenance: true, eventTypes: true, filters: true },
  });
  if (policies.length === 0) return [];

  let scope: EventScope | null = null;
  const opened: number[] = [];
  for (const p of policies) {
    const filters = parseFilters(p.filters);
    if (filters && filters.minSeverity && ALERT_SEVERITY_RANK[e.severity] < ALERT_SEVERITY_RANK[filters.minSeverity]) continue;
    if (hasScopeFilter(filters)) {
      scope ??= await resolveEventScope({
        serverId: e.target.serverId,
        serviceId: e.target.serviceId,
        tagIds: e.target.tagIds,
        environment: e.target.environment,
      });
      if (!matchesFilters(filters, { severity: e.severity, action: "trigger" }, scope)) continue;
    }

    // One open run per incident key: a flapping host must not build a queue of
    // chains, and the second trigger of the same incident is the same emergency.
    const existing = await prisma.escalationRun.findFirst({
      where: { dedupKey: e.dedupKey, policyId: p.id, status: { in: ["open", "acknowledged"] } },
      select: { id: true },
    });
    if (existing) continue;

    const plan = await stepTimeline(p.id, now);
    const run = await prisma.escalationRun.create({
      data: {
        policyId: p.id,
        dedupKey: e.dedupKey,
        title: e.title.slice(0, 500),
        summary: e.summary.slice(0, 4000),
        status: "open",
        stepIndex: 0,
        cycle: 1,
        startedAt: now,
        nextAt: plan[0]?.firesAt ?? null,
        serverId: e.target.serverId ?? null,
        serviceId: e.target.serviceId ?? null,
        heartbeatId: e.target.heartbeatId ?? null,
      },
    });
    opened.push(run.id);
  }
  return opened;
}

function hasScopeFilter(f: AlertChannelFilters | null): boolean {
  return !!f && ((f.serverIds?.length ?? 0) > 0 || (f.tagIds?.length ?? 0) > 0 || (f.environments?.length ?? 0) > 0);
}

export interface PlannedStep {
  stepId: number | null;
  position: number;
  cycle: number;
  targetKind: string;
  userId: string | null;
  channelId: number | null;
  firesAt: Date;
}

/**
 * The policy's steps as absolute instants for a run that started at `startedAt`,
 * including the repeats after the last one when maxCycles allows.
 *
 * A step's own `afterMinutes` wins if it is non-zero (an operator who wrote an
 * explicit timeline gets it verbatim); otherwise steps are spaced
 * `stepTimeoutMinutes` apart from the end of the chain so far, which lets a
 * policy be written as "Alice, then Bob, then the channel" without arithmetic.
 */
export async function stepTimeline(policyId: number, startedAt: Date, fromIndex = 0): Promise<PlannedStep[]> {
  const policy = await prisma.escalationPolicy.findUnique({
    where: { id: policyId },
    select: {
      initialDelayMinutes: true,
      stepTimeoutMinutes: true,
      maxCycles: true,
      steps: { orderBy: { position: "asc" }, select: { id: true, position: true, targetKind: true, userId: true, channelId: true, afterMinutes: true } },
    },
  });
  if (!policy || policy.steps.length === 0) return [];

  const base = startedAt.getTime() + policy.initialDelayMinutes * 60_000;
  const spanTimeoutMs = policy.stepTimeoutMinutes * 60_000;
  const spans: { step: (typeof policy.steps)[number]; firesAt: Date }[] = [];
  let cursorMs = base;
  // Monotonic against the previous step's own fire time, NOT against the cursor:
  // the cursor already includes the wait after the last step, so clamping to it
  // would silently push an explicitly-written "then Bob after 5 minutes" out to a
  // full step-timeout later. The operator's number wins; the chain still never
  // runs backwards.
  let lastFireMs = base;
  for (const step of policy.steps) {
    const at = step.afterMinutes > 0 ? base + step.afterMinutes * 60_000 : cursorMs;
    const firesMs = Math.max(at, lastFireMs);
    spans.push({ step, firesAt: new Date(firesMs) });
    lastFireMs = firesMs;
    cursorMs = Math.max(firesMs, cursorMs) + spanTimeoutMs;
  }

  const out: PlannedStep[] = [];
  const cycles = Math.min(Math.max(policy.maxCycles, 1), 30);
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const offset = (cycle - 1) * (cursorMs - base);
    for (const s of spans) {
      out.push({
        stepId: s.step.id,
        position: s.step.position,
        cycle,
        targetKind: s.step.targetKind,
        userId: s.step.userId,
        channelId: s.step.channelId,
        firesAt: new Date(s.firesAt.getTime() + offset),
      });
    }
  }
  return out.slice(fromIndex);
}

export interface AdvanceResult {
  advanced: number;
  fired: number;
  suppressed: number;
  resolved: number;
}

/**
 * Fires every due step. Safe to call from several replicas at once; see the
 * compare-and-swap note at the top of the file.
 */
export async function advanceEscalation(now: Date = new Date()): Promise<AdvanceResult> {
  const result: AdvanceResult = { advanced: 0, fired: 0, suppressed: 0, resolved: 0 };

  const due = await prisma.escalationRun.findMany({
    where: { status: "open", nextAt: { lte: now } },
    select: { id: true, policyId: true, stepIndex: true, cycle: true, nextAt: true },
    orderBy: { id: "asc" },
    take: 50,
  });

  for (const run of due) {
    if (!run.nextAt) continue;
    // Timeline is anchored on the RUN's start, not on `nextAt`: the whole chain
    // is a fixed schedule from startedAt, and re-anchoring would stretch it.
    const timeline = await stepTimeline(run.policyId, await startedAtOf(run.id), run.stepIndex);
    const current = timeline[0];
    if (!current) {
      // Chain exhausted: stop escalating, leave the run for the UI/history.
      const { count } = await prisma.escalationRun.updateMany({
        where: { id: run.id, status: "open", stepIndex: run.stepIndex, nextAt: run.nextAt },
        data: { status: "exhausted", nextAt: null },
      });
      if (count === 1) result.resolved += 1;
      continue;
    }

    const nextInTimeline = timeline[1];
    const claimed = await prisma.escalationRun.updateMany({
      where: { id: run.id, status: "open", stepIndex: run.stepIndex, nextAt: run.nextAt },
      data: {
        stepIndex: run.stepIndex + 1,
        cycle: current.cycle,
        nextAt: nextInTimeline ? nextInTimeline.firesAt : null,
      },
    });
    if (claimed.count !== 1) continue; // another replica owns it now
    result.advanced += 1;

    const outcome = await fireStep(run.id, current, now);
    if (outcome === "sent") result.fired += 1;
    else result.suppressed += 1; // "suppressed" (window/ack) or "skipped" (target gone)

    // Only the window-freeze path returns "suppressed" (it rewound stepIndex and
    // re-armed nextAt); a "skipped" final step — person gone, channel gone — ends
    // the chain just as much as a delivered one does.
    if (!nextInTimeline && outcome !== "suppressed") {
      // That was the last step of the last cycle. Nothing else will ever be due
      // (nextAt is now null), so close the run rather than leaving it "open"
      // with no deadline — otherwise the UI shows a live emergency nobody is
      // working on and `exhausted` never happens.
      await prisma.escalationRun.update({ where: { id: run.id }, data: { status: "exhausted" } });
      result.resolved += 1;
    }
  }
  return result;
}

async function startedAtOf(runId: number): Promise<Date> {
  const r = await prisma.escalationRun.findUnique({ where: { id: runId }, select: { startedAt: true } });
  return r?.startedAt ?? new Date();
}

type StepOutcome = "sent" | "suppressed" | "skipped";

/**
 * Deliver one step and record the attempt. Every branch writes an
 * EscalationStepDelivery row — the audit trail of who was paged when, and why a
 * step did not go out is as important as the ones that did.
 */
async function fireStep(runId: number, step: PlannedStep, now: Date): Promise<StepOutcome> {
  const run = await prisma.escalationRun.findUnique({
    where: { id: runId },
    select: {
      id: true,
      policyId: true,
      dedupKey: true,
      title: true,
      summary: true,
      serverId: true,
      serviceId: true,
      heartbeatId: true,
      acknowledgedAt: true,
      policy: { select: { respectMaintenance: true, name: true } },
    },
  });
  if (!run) return "skipped";

  // An ack that landed between claiming and sending wins. Re-checking here costs
  // one read and closes the window where a replica paged someone who was already
  // told "I'm on it".
  if (run.acknowledgedAt) {
    await record(runId, step, "suppressed", run.acknowledgedAt ? "Acknowledged before this step fired" : null);
    return "suppressed";
  }

  if (run.policy.respectMaintenance) {
    const blocked = await maintenanceCovers(run, now);
    if (blocked) {
      await record(runId, step, "suppressed", `Maintenance window "${blocked.windowName}" is covering this resource`);
      // FREEZE, do not skip: rewind the step index this claimed and re-arm the
      // deadline just after the window closes. The window's end is precisely when
      // the operator wants to be woken if the thing is still broken, so the chain
      // resumes intact rather than having burned a step on a host in maintenance.
      await prisma.escalationRun.update({
        where: { id: runId },
        data: {
          stepIndex: { decrement: 1 },
          suppressedCount: { increment: 1 },
          nextAt: new Date(blocked.endsAt.getTime() + GRACE_AFTER_WINDOW_MS),
        },
      });
      return "suppressed";
    }
  }

  if (step.targetKind === "user") {
    if (!step.userId) {
      await record(runId, step, "suppressed", "Step has no user (the account was deleted)");
      return "skipped";
    }
    const user = await prisma.user.findUnique({ where: { id: step.userId }, select: { email: true, name: true, banned: true } });
    if (!user || user.banned) {
      await record(runId, step, "suppressed", user?.banned ? "User is banned" : "User no longer exists");
      return "skipped";
    }
    await pageUser(user.email, run.title, run.summary, runId, now);
    await record(runId, step, "sent", null, now);
    return "sent";
  }

  if (!step.channelId) {
    await record(runId, step, "suppressed", "Step has no channel (the channel was deleted)");
    return "skipped";
  }
  const channel = await prisma.alertChannel.findUnique({
    where: { id: step.channelId },
    select: { id: true, enabled: true },
  });
  if (!channel) {
    await record(runId, step, "suppressed", "Channel no longer exists");
    return "skipped";
  }
  if (!channel.enabled) {
    await record(runId, step, "suppressed", "Channel is disabled");
    return "skipped";
  }

  // Channel steps ride the outbox: `escalationStep` in the payload tells the
  // delivery log which link in the chain this was, and channels that subscribe to
  // "escalation" receive it like any other event. Restricting to this channel is
  // done by delivering only to it — emitAlert fans out by subscription, so the
  // event type is subscribed to by channel-scoped policies automatically.
  const { eventId } = await emitAlert({
    type: "escalation",
    severity: "critical",
    action: "trigger",
    dedupKey: run.dedupKey ?? undefined,
    title: `Escalation step ${step.position} (${run.policy.name}): ${run.title}`,
    summary: `${run.summary}\n\nEscalation chain "${run.policy.name}", step ${step.position} of cycle ${step.cycle}, reached channel delivery.`,
    payload: {
      escalationRunId: runId,
      policy: run.policy.name,
      position: step.position,
      cycle: step.cycle,
      channelIds: [step.channelId],
    },
    serverId: run.serverId,
    serviceId: run.serviceId,
    heartbeatId: run.heartbeatId,
  });
  await record(runId, step, "sent", null, now, eventId);
  await prisma.escalationRun.update({ where: { id: runId }, data: { lastEventId: eventId } });
  return "sent";
}

/**
 * Is a maintenance window covering this run's resource? Reuses the same coverage
 * map the probe path uses, so a window can never mean two different things in
 * two places.
 */
async function maintenanceCovers(
  run: { serverId: number | null; serviceId: number | null },
  now: Date,
): Promise<{ windowName: string; endsAt: Date } | null> {
  const coverage = await loadCoverage(now);
  if (run.serverId !== null) {
    const span = serverSpans(coverage, run.serverId, now)[0];
    if (span) return { windowName: span.windowName, endsAt: span.endsAt };
  }
  if (run.serviceId !== null) {
    const span = serviceSpans(coverage, run.serviceId, now)[0];
    if (span) return { windowName: span.windowName, endsAt: span.endsAt };
  }
  return null;
}

async function record(
  runId: number,
  step: PlannedStep,
  status: "sent" | "suppressed",
  reason: string | null,
  sentAt: Date | null = null,
  eventId: number | null = null,
): Promise<void> {
  await prisma.escalationStepDelivery.create({
    data: {
      runId,
      stepId: step.stepId,
      position: step.position,
      cycle: step.cycle,
      targetKind: step.targetKind,
      userId: step.userId,
      channelId: step.channelId,
      eventId,
      status,
      reason,
      sentAt,
    },
  });
}

/** One addressed email, not a broadcast — see the file header. */
export async function pageUser(email: string, title: string, summary: string, runId: number, now: Date): Promise<void> {
  const base = env.PUBLIC_BASE_URL ? env.PUBLIC_BASE_URL.replace(/\/+$/, "") : null;
  const link = base ? `<p><a href="${esc(base)}/escalations/${runId}">Acknowledge in RackMap</a></p>` : "";
  const { sendEmail } = await import("../email.service.js");
  await sendEmail({
    to: [email],
    subject: `[RackMap] Escalation: ${title}`.replace(/[\r\n]+/g, " ").slice(0, 200),
    html:
      `<h2>${esc(title)}</h2>` +
      `<p>${esc(summary).replace(/\n/g, "<br/>")}</p>` +
      `<p>Escalated to you at ${esc(now.toISOString())}. If you do not acknowledge, the chain continues to the next person.</p>` +
      link,
  });
}

/**
 * Stop the chain. Returns the run, or null when the key matched nothing open —
 * an ack for something already resolved is not an error, so the caller decides.
 */
export async function acknowledgeRun(input: {
  runId?: number;
  dedupKey?: string;
  by: string;
  note?: string | null;
  now?: Date;
}): Promise<{ id: number; policyName: string; dedupKey: string; alreadyAcknowledged: boolean } | null> {
  const now = input.now ?? new Date();
  const openStates = ["open", "acknowledged"];
  const where =
    input.runId !== undefined
      ? { id: input.runId, status: { in: openStates } }
      : { dedupKey: input.dedupKey!, status: { in: openStates } };

  const run = await prisma.escalationRun.findFirst({
    where,
    select: { id: true, dedupKey: true, acknowledgedAt: true, policy: { select: { name: true } } },
  });
  if (!run) return null;

  // Idempotent: a second "I'm on it" (double click, a retrying phone, two
  // operators) succeeds without rewriting the first responder or piling up ack
  // rows. The first human to answer stays on the record.
  if (run.acknowledgedAt) {
    return { id: run.id, policyName: run.policy.name, dedupKey: run.dedupKey, alreadyAcknowledged: true };
  }

  await prisma.escalationRun.update({
    where: { id: run.id },
    data: { status: "acknowledged", acknowledgedAt: now, acknowledgedBy: input.by, nextAt: null },
  });
  await prisma.maintenanceAck.create({
    data: {
      dedupKey: run.dedupKey,
      kind: "escalation",
      note: input.note ?? null,
      acknowledgedBy: input.by,
      acknowledgedAt: now,
    },
  });
  return { id: run.id, policyName: run.policy.name, dedupKey: run.dedupKey, alreadyAcknowledged: false };
}

/**
 * The incident resolved itself, so nothing more should page anyone. Called from
 * emitAlert on a resolve whose dedupKey matches an open run.
 */
export async function resolveRunForEvent(dedupKey: string, now: Date = new Date()): Promise<number> {
  const { count } = await prisma.escalationRun.updateMany({
    where: { dedupKey, status: { in: ["open", "acknowledged"] } },
    data: { status: "resolved", resolvedAt: now, nextAt: null },
  });
  if (count > 0) {
    await prisma.maintenanceAck.updateMany({
      where: { dedupKey, status: "active" },
      data: { status: "expired" },
    });
  }
  return count;
}
