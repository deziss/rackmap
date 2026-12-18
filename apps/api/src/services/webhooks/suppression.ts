import { NOT_SUPPRESSED, decideAlertSuppression, type SuppressionDecision } from "../maintenance/store.js";

/**
 * The maintenance-window rule, in ONE place, for BOTH delivery systems.
 *
 * T1-3 established it for alert channels (services/alerting/emit.ts); T2-6's
 * outbound webhook bus is the second consumer. If the two drifted, a webhook
 * would fire through a declared maintenance window that Slack correctly stays
 * quiet through — which is exactly the noise a window exists to prevent, arriving
 * on the one channel with no license limit to slow it down.
 *
 * ── THE RULE, and the decision it encodes ──────────────────────────────────
 * 1./alert-shaped event IS subject to window suppression. A webhook is a
 *    delivery, and "we are working on this host" means "do not tell anyone about
 *    this host right now", whoever the recipient is.
 * 2. A RESOLVE is never suppressed, by either system. It closes the incident the
 *    trigger opened; dropping it leaves an incident hanging open forever in
 *    whatever consumed the trigger. Suppression hides notifications, never state.
 * 3. An `escalation` event passes. v1.3.0 exempts it because EscalationPolicy has
 *    its OWN `respectMaintenance` knob, and silencing at the bus would overrule a
 *    policy that deliberately says otherwise. Same reason applies to webhooks — if
 *    anything more strongly, since the webhook is usually the thing that shows
 *    the escalation to a human.
 * 4. The window's own scope decides coverage, and it is scope-based (server /
 *    service / dependent host), NOT event-type based. So a custom event type
 *    whose payload points at a covered host or service IS suppressed: the rule is
 *    about the machine, not about a label. An event about nothing in particular
 *    (no serverId/serviceId) can only be covered by a `scope:"all"` window, which
 *    is what `decideAlertSuppression` already returns for it.
 *    A new event type therefore needs no change here. Only an explicit exemption
 *    would, and the only one that has ever been justified is `escalation`.
 *
 * Suppression never deletes data. The event row and the `suppressed` delivery row
 * (with this reason string in `lastError`) both stay, so "why did my hook not
 * fire?" is answerable from the delivery log rather than by shrugging.
 */

/** Exactly the fields of an emitted event that the suppression rule reads. */
export interface SuppressionTarget {
  type: string;
  action?: "trigger" | "resolve" | "info";
  serverId?: number | null;
  serviceId?: number | null;
}

/** True when this event's DELIVERY should be silenced by a window. */
export function eventIsSuppressible(target: SuppressionTarget, decision: SuppressionDecision): boolean {
  return decision.suppressed && (target.action ?? "info") !== "resolve";
}

/** The window decision for one event, with the `escalation` exemption applied here once. */
export async function decideEventSuppression(target: SuppressionTarget, now: Date = new Date()): Promise<SuppressionDecision> {
  // Escalation chains decide for themselves (EscalationPolicy.respectMaintenance).
  if (target.type === "escalation") return NOT_SUPPRESSED;
  return decideAlertSuppression({ serverId: target.serverId, serviceId: target.serviceId }, now);
}

/**
 * The delivery-log explanation for a window-suppressed delivery. Wording matters:
 * this string is the entire answer to "why did nothing arrive?", so it names the
 * window, says when it ends, and — for dependent suppression — names the host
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
