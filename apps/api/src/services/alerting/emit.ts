import { prisma } from "../../db.js";
import type { AlertEventType, AlertSeverity } from "@inv/shared";
import { hasScopeFilters, matchesFilters, parseFilters, resolveEventScope, type EventScope } from "./filters.js";
import { getLicensedChannelIds, isLicensed, UNLICENSED_REASON } from "./license.js";
import { kickDispatcher } from "./dispatcher.js";
import { decideAlertSuppression, NOT_SUPPRESSED, type SuppressionDecision } from "../maintenance/store.js";
// escalation.ts imports emitAlert back, so the cycle is broken with a dynamic
// import at the call site rather than a static one here.
const escalation = () => import("../maintenance/escalation.js");

/**
 * The single entry point for raising an alert. Every feature (status flips,
 * metrics, SSL, heartbeats, runbooks, access requests) calls emitAlert() and
 * nothing else; the channels are this module's problem.
 *
 * Outbox pattern: the event row is written first, then one AlertDelivery row
 * per channel that should get it. The dispatcher sends those rows in the
 * background — any replica can claim any row — with retries, backoff and a
 * delivery log. A crash between here and the send loses nothing: the rows are
 * already in the database.
 *
 * Channels that match but are outside the current license still get a
 * delivery row, created `suppressed` with the reason, so "why did Slack not
 * get this?" is answered by the delivery log rather than by silence.
 *
 * Per-user email preferences are NOT a channel: notify.service.ts sends those
 * directly, as it always has.
 */
export interface AlertEventInput {
  type: AlertEventType;
  severity: AlertSeverity;
  /** "trigger" opens an incident, "resolve" closes the one with the same dedupKey. */
  action?: "trigger" | "resolve" | "info";
  /** Stable incident key, e.g. `rackmap:server:12`, `rackmap:heartbeat:3`, `rackmap:runbook:7`. */
  dedupKey?: string;
  title: string;
  summary: string;
  payload?: Record<string, unknown>;
  serverId?: number | null;
  serviceId?: number | null;
  heartbeatId?: number | null;
  runbookRunId?: number | null;
  /** Used for channel filters when a serverId is not enough. */
  tagIds?: number[];
  environment?: string | null;
}

/**
 * The delivery-log explanation for a window-suppressed alert. Wording matters:
 * this string is the entire answer to "why did Slack not get this?", so it names
 * the window, says when it ends, and (for dependent suppression) names the host
 * whose downtime did the silencing.
 */
export function suppressionReason(d: SuppressionDecision): string {
  if (d.suppressedBy === "dependent_host") {
    return (
      `Suppressed: host ${d.windowName ? `"${d.windowName}" is under maintenance` : "is down"}, ` +
      `so alerts for services running on it are silenced until ${d.windowEndsAt?.toISOString() ?? "the host recovers"}`
    );
  }
  return `Suppressed: maintenance window "${d.windowName}" until ${d.windowEndsAt?.toISOString() ?? "unknown"}`;
}

/** A resolve must never be dropped: it closes the incident the trigger opened. */
function suppressible(e: AlertEventInput, decision: SuppressionDecision): boolean {
  return decision.suppressed && (e.action ?? "info") !== "resolve";
}

/** Postgres text columns reject NUL; titles/summaries come from hosts and job output. */
function clean(s: string, max: number): string {
  const t = s.replace(/\u0000/g, "");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Deep copy with NUL removed from every string (jsonb rejects \u0000 too); drops undefined like JSON. */
function stripNul(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/\u0000/g, "");
  if (Array.isArray(v)) return v.map(stripNul);
  if (v instanceof Date) return v.toISOString();
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) if (val !== undefined) out[k] = stripNul(val);
    return out;
  }
  return v;
}

export async function emitAlert(e: AlertEventInput): Promise<{ eventId: number; queued: number }> {
  const event = await prisma.alertEvent.create({
    data: {
      type: e.type,
      severity: e.severity,
      action: e.action ?? "info",
      dedupKey: e.dedupKey ?? null,
      title: clean(e.title, 500),
      summary: clean(e.summary, 4000),
      payload: stripNul(e.payload ?? {}) as object,
      serverId: e.serverId ?? null,
      serviceId: e.serviceId ?? null,
      heartbeatId: e.heartbeatId ?? null,
      runbookRunId: e.runbookRunId ?? null,
    },
  });

  let queued = 0;
  try {
    const channels = await prisma.alertChannel.findMany({
      where: { enabled: true, events: { has: e.type } },
      select: { id: true, filters: true },
      orderBy: { id: "asc" },
    });
    if (channels.length === 0) return { eventId: event.id, queued: 0 };

    const parsed = channels.map((c) => ({ id: c.id, filters: parseFilters(c.filters) }));
    // Only look the server up when some channel actually filters on scope.
    let scope: EventScope = {
      serverId: e.serverId ?? null,
      tagIds: e.tagIds ?? [],
      environment: e.environment ?? null,
      scoped: !!(e.serverId || e.serviceId || e.tagIds?.length || e.environment),
    };
    const needsScope = parsed.some((c) => hasScopeFilters(c.filters));

    // Maintenance windows (T1-3). Resolved BEFORE the scope lookup so a covered
    // host skips that query too. The event row above is already written and stays
    // written: suppression hides the delivery, never the data, which is what lets
    // the UI and a status page say "this was maintenance" instead of nothing.
    //
    // Exception: an "escalation" event is a chain the operator explicitly wrote,
    // and the policy itself decides whether it respects maintenance
    // (EscalationPolicy.respectMaintenance). Silencing it here too would overrule
    // a policy that deliberately says otherwise.
    const window = e.type === "escalation" ? NOT_SUPPRESSED : await decideAlertSuppression({ serverId: e.serverId, serviceId: e.serviceId });
    const windowed = suppressible(e, window);
    if (windowed || needsScope) scope = await resolveEventScope(e);

    const licensed = await getLicensedChannelIds();
    const action = e.action ?? "info";
    // One reason string per (channel, suppression) pair is enough; compute once.
    const reason = windowed ? suppressionReason(window) : null;
    const rows = parsed
      .filter((c) => matchesFilters(c.filters, { severity: e.severity, action }, scope))
      .map((c) =>
        windowed
          ? { eventId: event.id, channelId: c.id, status: "suppressed", lastError: reason }
          : isLicensed(licensed, c.id)
            ? { eventId: event.id, channelId: c.id, status: "pending" }
            : { eventId: event.id, channelId: c.id, status: "suppressed", lastError: UNLICENSED_REASON },
      );
    if (rows.length > 0) {
      await prisma.alertDelivery.createMany({ data: rows });
      queued = rows.filter((r) => r.status === "pending").length;
    }
  } catch (err) {
    // The event itself is recorded; a fan-out failure must not break the caller
    // (a status flip, a heartbeat ping). Log without payload — it can be large.
    console.error(`[alerts] fan-out failed for event ${event.id}:`, (err as Error).message);
  }

  // Escalation chains (T1-3) ride the same event: a trigger opens a run for every
  // policy that claims it, a resolve closes the matching run. Wrapped separately
  // from the fan-out above so a channel problem cannot stop a person from being
  // paged, and a policy problem cannot lose a channel delivery.
  //
  // A window does NOT stop a run from opening. `respectMaintenance` freezes the
  // chain while the window is open and resumes it when it closes — so a host that
  // was broken before the maintenance started is still escalated afterwards,
  // rather than quietly dropping off the radar because someone scheduled a window.
  try {
    // Never let an escalation's own channel delivery open another run: a policy
    // that subscribes to "escalation" would otherwise feed itself.
    if (e.type !== "escalation") {
      if ((e.action ?? "info") === "resolve" && e.dedupKey) {
        const { resolveRunForEvent } = await escalation();
        await resolveRunForEvent(e.dedupKey);
      } else if (e.action === "trigger") {
        const { openRunForEvent } = await escalation();
        await openRunForEvent({
          type: e.type,
          severity: e.severity,
          action: "trigger",
          dedupKey: e.dedupKey ?? null,
          title: e.title,
          summary: e.summary,
          target: { serverId: e.serverId, serviceId: e.serviceId, heartbeatId: e.heartbeatId, tagIds: e.tagIds, environment: e.environment },
        });
      }
    }
  } catch (err) {
    console.error(`[alerts] escalation hook failed for event ${event.id}:`, (err as Error).message);
  }

  if (queued > 0) kickDispatcher();
  return { eventId: event.id, queued };
}
