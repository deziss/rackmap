import { prisma } from "../../db.js";
import type { AlertEventType, AlertSeverity } from "@inv/shared";
import { hasScopeFilters, matchesFilters, parseFilters, resolveEventScope, type EventScope } from "./filters.js";
import { getLicensedChannelIds, isLicensed, UNLICENSED_REASON } from "./license.js";
import { kickDispatcher } from "./dispatcher.js";
import { DEFAULT_TENANT_ID, isMspEnabled } from "../../lib/tenant.js";
import { decideEventSuppression, eventIsSuppressible, suppressionReason } from "../webhooks/suppression.js";
import { queueEventDeliveries } from "../webhooks/bus.js";
import { kickWebhookDispatcher } from "../webhooks/dispatcher.js";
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
 * The maintenance-window rule itself lives in services/webhooks/suppression.ts,
 * which T2-6 introduced as the ONE place both delivery systems (alert channels
 * here, the outbound webhook bus there) decide what a window silences, plus the
 * `escalation` exemption and the reason string. `eventIsSuppressible` is imported
 * above as the rule; `suppressionReason` is the delivery-log wording. Both are
 * re-exported because callers and tests already import them from this module.
 */
export { suppressionReason, eventIsSuppressible as suppressible };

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

/**
 * Tenant an alert event belongs to: its subject's tenant (server, else
 * service, else heartbeat), else the default tenant (instance-wide events:
 * webhook tests, env probes). Subjects predating tenancy live in the default
 * tenant, so flag-off nothing changes. Runbook-run subjects inherit via the
 * run's own stamp (set at creation from its runbook).
 */
export async function resolveEventTenant(e: {
  serverId?: number | null;
  serviceId?: number | null;
  heartbeatId?: number | null;
  runbookRunId?: number | null;
}): Promise<number> {
  if (e.serverId) {
    const r = await prisma.server.findUnique({ where: { id: e.serverId }, select: { tenantId: true } });
    if (r) return r.tenantId;
  }
  if (e.serviceId) {
    const r = await prisma.service.findUnique({ where: { id: e.serviceId }, select: { tenantId: true } });
    if (r) return r.tenantId;
  }
  if (e.heartbeatId) {
    const r = await prisma.heartbeat.findUnique({ where: { id: e.heartbeatId }, select: { tenantId: true } });
    if (r) return r.tenantId;
  }
  if (e.runbookRunId) {
    const r = await prisma.runbookRun.findUnique({ where: { id: e.runbookRunId }, select: { runbook: { select: { tenantId: true } } } });
    if (r) return r.runbook.tenantId;
  }
  return DEFAULT_TENANT_ID;
}

export async function emitAlert(e: AlertEventInput): Promise<{ eventId: number; queued: number }> {
  const mspOn = await isMspEnabled();
  const eventTenantId = mspOn ? await resolveEventTenant(e) : DEFAULT_TENANT_ID;
  const event = await prisma.alertEvent.create({
    data: {
      tenantId: eventTenantId,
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
  let webhookQueued = 0;
  try {
    const channels = await prisma.alertChannel.findMany({
      // T4-MSP: a tenant's alert reaches its OWN channels, plus env-managed
      // instance-wide channels (which live in the default tenant). One
      // client's host outage never rings another client's pager — the event
      // title carries hostname/IP, so crossing is a leak, not a feature.
      where: {
        enabled: true,
        events: { has: e.type },
        ...(mspOn
          ? eventTenantId === DEFAULT_TENANT_ID
            ? { OR: [{ tenantId: DEFAULT_TENANT_ID }] }
            : { OR: [{ tenantId: eventTenantId }, { tenantId: DEFAULT_TENANT_ID, managedBy: "env" }] }
          : {}),
      },
      select: { id: true, filters: true },
      orderBy: { id: "asc" },
    });
    // No enabled channel wants this type: skip the channel work, NOT the whole
    // fan-out. An install whose only subscriber is a webhook endpoint must still
    // get its deliveries.
    if (channels.length > 0) {
      const parsed = channels.map((c) => ({ id: c.id, filters: parseFilters(c.filters) }));
      // Only look the server up when some channel actually filters on scope.
      let scope: EventScope = {
        serverId: e.serverId ?? null,
        tagIds: e.tagIds ?? [],
        environment: e.environment ?? null,
        scoped: !!(e.serverId || e.serviceId || e.tagIds?.length || e.environment),
      };
      const needsScope = parsed.some((c) => hasScopeFilters(c.filters));

      // Maintenance windows (T1-3), through the shared rule (services/webhooks/
      // suppression.ts) so the webhook bus and the channels never disagree — the
      // `escalation` exemption lives there. Resolved BEFORE the scope lookup so a
      // covered host skips that query too. The event row above is already written
      // and stays written: suppression hides the delivery, never the data, which is
      // what lets the UI and a status page say "this was maintenance" instead of
      // nothing.
      const window = await decideEventSuppression({ type: e.type, action: e.action, serverId: e.serverId, serviceId: e.serviceId });
      const windowed = eventIsSuppressible({ type: e.type, action: e.action }, window);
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
    }
  } catch (err) {
    // The event itself is recorded; a fan-out failure must not break the caller
    // (a status flip, a heartbeat ping). Log without payload — it can be large.
    console.error(`[alerts] fan-out failed for event ${event.id}:`, (err as Error).message);
  }

  // T2-6 event bus: the SAME event row, fanned out to the webhook endpoints from
  // this one emission point — there is deliberately no second emitter anywhere
  // else, because a second one would be a second thing to keep in step with
  // maintenance windows, severities and filters, and it would drift within a
  // release. Separate try/catch from the channels above: a broken endpoint must
  // not cost a Slack delivery, and vice versa. Suppression is decided inside
  // bus.ts through the same shared rule, so both systems answer a window
  // identically.
  try {
    webhookQueued = (await queueEventDeliveries(event.id, e)).queued;
  } catch (err) {
    console.error(`[webhooks] fan-out failed for event ${event.id}:`, (err as Error).message);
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
  if (webhookQueued > 0) kickWebhookDispatcher();
  return { eventId: event.id, queued };
}
