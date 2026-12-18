import { prisma } from "../../db.js";
import { hasScopeFilters, matchesFilters, parseFilters, resolveEventScope, type EventScope } from "../alerting/filters.js";
import { decideEventSuppression, eventIsSuppressible, suppressionReason } from "./suppression.js";

/**
 * Fan-out: write one `WebhookDelivery` row per matching `WebhookEndpoint`, from
 * the SAME emission point the alert channels use (`emitAlert`). There is
 * deliberately exactly one emitter in this API: a second one would be a second
 * thing to keep consistent with maintenance windows, severity semantics and
 * filter parsing, and it would drift within a release.
 *
 * The rows are written here and sent later by dispatcher.ts (outbox pattern),
 * so a crash between the two loses nothing.
 *
 * Suppression, in one line: a webhook delivery IS a delivery, so it is subject
 * to maintenance windows exactly like a Slack message is; a `resolve` is never
 * suppressed (it closes the incident the trigger opened); `escalation` events
 * pass because EscalationPolicy has its own `respectMaintenance` knob. The rule
 * itself lives in ./suppression.ts so this path and the channel path cannot
 * disagree.
 *
 * Matching reuses the channel filter parser and semantics
 * (services/alerting/filters.ts): an endpoint's `filters` column holds the same
 * `AlertChannelFilters` shape, and `events: []` means "every event type" — which
 * is what makes this a general event bus rather than an alert side channel.
 */

/** Exactly what the fan-out reads off the event that was just emitted. */
export interface FanoutEvent {
  type: string;
  severity: "critical" | "error" | "warning" | "info";
  action?: "trigger" | "resolve" | "info";
  serverId?: number | null;
  serviceId?: number | null;
  tagIds?: number[];
  environment?: string | null;
}

export interface WebhookFanoutResult {
  queued: number;
  suppressed: number;
}

/**
 * Called by emitAlert with the event row it just wrote. The counts are a kick
 * hint only — the delivery rows are the source of truth.
 */
export async function queueEventDeliveries(eventId: number, e: FanoutEvent, now: Date = new Date()): Promise<WebhookFanoutResult> {
  const endpoints = await prisma.webhookEndpoint.findMany({
    where: { enabled: true },
    select: { id: true, events: true, filters: true, maxAttempts: true },
    orderBy: { id: "asc" },
  });

  const subscribed = endpoints.filter((ep) => ep.events.length === 0 || ep.events.includes(e.type));
  if (subscribed.length === 0) return { queued: 0, suppressed: 0 };

  // Same lazy rule the channel path uses: only look the server up when some
  // subscriber actually filters on server/tag/environment.
  const needsScope = subscribed.some((ep) => hasScopeFilters(parseFilters(ep.filters)));
  let scope: EventScope = {
    serverId: e.serverId ?? null,
    tagIds: e.tagIds ?? [],
    environment: e.environment ?? null,
    scoped: !!(e.serverId || e.serviceId || e.tagIds?.length || e.environment),
  };
  if (needsScope) scope = await resolveEventScope(e);

  const matching = subscribed.filter((ep) =>
    matchesFilters(parseFilters(ep.filters), { severity: e.severity, action: e.action ?? "info" }, scope),
  );
  if (matching.length === 0) return { queued: 0, suppressed: 0 };

  const window = await decideEventSuppression({ type: e.type, action: e.action, serverId: e.serverId, serviceId: e.serviceId }, now);
  const windowed = eventIsSuppressible({ type: e.type, action: e.action }, window);
  // One reason string for the whole batch is enough: it is the same window.
  const reason = windowed ? suppressionReason(window) : null;

  await prisma.webhookDelivery.createMany({
    data: matching.map((ep) => ({
      kind: "event",
      alertEventId: eventId,
      endpointId: ep.id,
      maxAttempts: ep.maxAttempts,
      status: windowed ? "suppressed" : "pending",
      lastError: reason,
    })),
  });
  return windowed ? { queued: 0, suppressed: matching.length } : { queued: matching.length, suppressed: 0 };
}
