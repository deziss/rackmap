import { z } from "zod";
import { isValidHeartbeatTimeZone } from "./heartbeat.js";

/**
 * Maintenance windows, acknowledgement and escalation (T1-3).
 *
 * A window suppresses alert DISPATCH for what it covers. It never suppresses
 * probing: the downtime is still stored and shown, labelled as maintenance.
 *
 * Two shapes share one record:
 *  - `one_off`  — startsAt/endsAt are the window.
 *  - `recurring`— `recurrence` (5-field cron, evaluated in `timezone`) opens an
 *                 occurrence of `durationMinutes` each time it fires, between
 *                 startsAt and endsAt (endsAt null = open-ended schedule).
 */

export const MAINTENANCE_WINDOW_KINDS = ["one_off", "recurring"] as const;
export const MaintenanceWindowKind = z.enum(MAINTENANCE_WINDOW_KINDS);
export type MaintenanceWindowKind = z.infer<typeof MaintenanceWindowKind>;

/**
 * What a window's target ids mean. `service` exists so a single service can be
 * maintained without silencing its whole host — which is what a status page needs
 * ("the API is in maintenance" while the box is fine).
 */
export const MAINTENANCE_SCOPES = ["server", "service", "tag", "all"] as const;
export const MaintenanceScope = z.enum(MAINTENANCE_SCOPES);
export type MaintenanceScope = z.infer<typeof MaintenanceScope>;

export const MAINTENANCE_TARGET_KINDS = ["server", "service", "tag"] as const;
export const MaintenanceTargetKind = z.enum(MAINTENANCE_TARGET_KINDS);
export type MaintenanceTargetKind = z.infer<typeof MaintenanceTargetKind>;

export const MAINTENANCE_SUPPRESSED_BY = ["maintenance", "dependent_host"] as const;

/** A window never runs longer than a week, and never starts before the schedule does. */
export const MAINTENANCE_MAX_DURATION_MINUTES = 7 * 24 * 60;

/**
 * Timezone validator shared with heartbeats: the runtime's IANA database is the
 * only authority, and both apps must agree on what is acceptable.
 */
export function isValidMaintenanceTimeZone(tz: string): boolean {
  return isValidHeartbeatTimeZone(tz);
}

const TimeZone = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidMaintenanceTimeZone, { message: "Unknown timezone" });

/** `HH:mm`, the only format quiet hours accept (no ambiguity with 12-hour clocks). */
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const QuietHoursEntry = z.object({
  /** Local start time, inclusive. */
  start: z.string().regex(HHMM, "Use HH:mm"),
  /** Local end time, exclusive. Before `start` means the span crosses midnight. */
  end: z.string().regex(HHMM, "Use HH:mm"),
  /** Days of week (0 = Sunday) the span applies to. Omitted = every day. */
  days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
});
export type QuietHoursEntry = z.infer<typeof QuietHoursEntry>;

export const QuietHours = z.array(QuietHoursEntry).max(7);
export type QuietHours = z.infer<typeof QuietHours>;

/**
 * A window's target rows. `scope:"all"` is stored as the sentinel row
 * `{kind:"all", targetId:0}` rather than as "no rows", so "this window covers
 * every host" is explicit in the table and in the audit diff — an absence is too
 * easy to confuse with a bug that dropped the rows.
 */
export const MAINTENANCE_ALL_TARGET = { kind: "all", id: 0 } as const;

const TargetList = z
  .array(z.object({
    kind: z.enum(["server", "service", "tag", "all"]),
    targetId: z.number().int().min(MAINTENANCE_ALL_TARGET.id),
  }))
  .max(501);

/**
 * The rules tying `scope` to `targets`, shared by create and update.
 *
 * Written against widened strings rather than the enum types on purpose: with
 * `scope` behind a `.default()`, the inferred object type is deep enough that
 * TypeScript stops narrowing it usefully inside superRefine, so the checks read
 * a plain `{ scope: string; targets: { kind: string }[] }` view of the same data.
 *
 * A target row's kind must agree with the scope: a "server" window holding
 * service ids would silently cover nothing, which is the worst kind of success.
 */
function checkScopeAgainstTargets(
  v: { scope: string; targets: { kind: string; targetId: number }[] },
  ctx: z.RefinementCtx,
): void {
  const bad = (want: string) => `A ${want} window may only list ${want}s`;
  if (v.scope === "all") {
    if (v.targets.length > 0) ctx.addIssue({ code: "custom", path: ["targets"], message: `An "all" window covers everything and cannot list targets` });
    return;
  }
  if (v.targets.length === 0) {
    ctx.addIssue({ code: "custom", path: ["targets"], message: `Choose at least one ${v.scope} for the window to cover` });
    return;
  }
  if (v.scope === "server" && v.targets.some((t) => t.kind !== "server")) {
    ctx.addIssue({ code: "custom", path: ["targets"], message: bad("server") });
  }
  if (v.scope === "service" && v.targets.some((t) => t.kind !== "service")) {
    ctx.addIssue({ code: "custom", path: ["targets"], message: bad("service") });
  }
  if (v.scope === "tag" && v.targets.some((t) => t.kind !== "tag")) {
    ctx.addIssue({ code: "custom", path: ["targets"], message: bad("tag") });
  }
}

const WindowBase = {
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullish(),
  timezone: TimeZone.default("UTC"),
  scope: MaintenanceScope.default("server"),
  /** Required unless scope is "all", which by definition needs no targets. */
  targets: TargetList.default([]),
  suppressAlerts: z.boolean().default(true),
  suppressDependents: z.boolean().default(true),
  showOnStatusPages: z.boolean().default(true),
  enabled: z.boolean().default(true),
};

export const MaintenanceWindowCreateInput = z
  .object({
    ...WindowBase,
    kind: MaintenanceWindowKind.default("one_off"),
    recurrence: z.string().min(1).max(120).nullish(),
    durationMinutes: z.number().int().min(1).max(MAINTENANCE_MAX_DURATION_MINUTES).default(60),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime().nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "one_off") {
      if (!v.endsAt) {
        ctx.addIssue({ code: "custom", path: ["endsAt"], message: "A one-off window needs an end time" });
        return;
      }
      if (v.endsAt <= v.startsAt) {
        ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The window must end after it starts" });
      }
      if (v.recurrence) {
        ctx.addIssue({ code: "custom", path: ["recurrence"], message: "Only a recurring window can have a schedule" });
      }
    } else {
      if (!v.recurrence) {
        ctx.addIssue({ code: "custom", path: ["recurrence"], message: "A recurring window needs a schedule" });
      }
      if (v.endsAt && v.endsAt <= v.startsAt) {
        ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The schedule must stop after it starts" });
      }
    }
    checkScopeAgainstTargets(v, ctx);
  });
export type MaintenanceWindowCreateInput = z.infer<typeof MaintenanceWindowCreateInput>;

/**
 * `WindowBase` with its `.default()`s stripped.
 *
 * They cannot simply be reused here: on a PATCH, an absent field means
 * "unchanged", not "reset to the create-time default". Spreading WindowBase
 * would turn `PATCH {enabled:false}` into a silent reset of the timezone to UTC
 * and of every suppression flag to true, which is the opposite of what the
 * caller asked for and nothing near it in the audit diff.
 */
const WindowPatchBase = {
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullish(),
  timezone: TimeZone.optional(),
  scope: MaintenanceScope.optional(),
  targets: TargetList.optional(),
  suppressAlerts: z.boolean().optional(),
  suppressDependents: z.boolean().optional(),
  showOnStatusPages: z.boolean().optional(),
  enabled: z.boolean().optional(),
};

/** Every field optional; the same cross-field rules apply to whatever is present. */
export const MaintenanceWindowUpdateInput = z
  .object({
    ...WindowPatchBase,
    kind: MaintenanceWindowKind.optional(),
    recurrence: z.string().min(1).max(120).nullish(),
    durationMinutes: z.number().int().min(1).max(MAINTENANCE_MAX_DURATION_MINUTES).optional(),
    startsAt: z.string().datetime().optional(),
    endsAt: z.string().datetime().nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.startsAt && v.endsAt && v.endsAt <= v.startsAt) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The window must end after it starts" });
    }
    // The PATCH body's scope/targets are optional, so only check what is present.
    if (v.scope && v.targets) checkScopeAgainstTargets({ scope: v.scope, targets: v.targets }, ctx);
    else if (v.scope && v.targets === undefined && v.scope !== "all") {
      // Scope changed without targets: the service layer carries the old rows
      // over, which would then contradict the new scope. Refuse and make the
      // client send both.
      ctx.addIssue({ code: "custom", path: ["targets"], message: "Changing the scope also requires sending its targets" });
    }
  });
export type MaintenanceWindowUpdateInput = z.infer<typeof MaintenanceWindowUpdateInput>;

export const MaintenanceWindowDto = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  kind: MaintenanceWindowKind,
  recurrence: z.string().nullable(),
  timezone: z.string(),
  durationMinutes: z.number().int(),
  startsAt: z.string(),
  endsAt: z.string().nullable(),
  scope: MaintenanceScope,
  targets: z.array(z.object({ kind: MaintenanceTargetKind, targetId: z.number().int(), label: z.string().nullable() })),
  suppressAlerts: z.boolean(),
  suppressDependents: z.boolean(),
  showOnStatusPages: z.boolean(),
  enabled: z.boolean(),
  /** Live coverage, computed per request: what the window means right now. */
  currentlyActive: z.boolean(),
  activeSince: z.string().nullable(),
  activeUntil: z.string().nullable(),
  nextStartsAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MaintenanceWindowDto = z.infer<typeof MaintenanceWindowDto>;

export const MaintenanceWindowListResponse = z.object({
  items: z.array(MaintenanceWindowDto),
  total: z.number().int(),
});
export type MaintenanceWindowListResponse = z.infer<typeof MaintenanceWindowListResponse>;

export const MaintenanceOccurrenceDto = z.object({
  id: z.number().int(),
  windowId: z.number().int(),
  windowName: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  state: z.string(),
  acknowledged: z.boolean(),
});
export type MaintenanceOccurrenceDto = z.infer<typeof MaintenanceOccurrenceDto>;

/** `GET /maintenance-windows/active` — what is suppressed right now, and why. */
export const ActiveMaintenanceDto = z.object({
  occurrenceId: z.number().int(),
  windowId: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  showOnStatusPages: z.boolean(),
  serverIds: z.array(z.number().int()),
  serviceIds: z.array(z.number().int()),
  /**
   * True for a scope:"all" window, whose id lists are necessarily empty. Without
   * this, a site-wide freeze would be indistinguishable from a window that covers
   * nothing, and no "under maintenance" badge would render anywhere.
   */
  coversEverything: z.boolean(),
});
export type ActiveMaintenanceDto = z.infer<typeof ActiveMaintenanceDto>;

export const ActiveMaintenanceResponse = z.object({
  items: z.array(ActiveMaintenanceDto),
  /** Windows currently covering at least one server/service. */
  serverCount: z.number().int(),
  serviceCount: z.number().int(),
});
export type ActiveMaintenanceResponse = z.infer<typeof ActiveMaintenanceResponse>;

/**
 * Acknowledgement. Exactly one of windowId / occurrenceId / dedupKey selects
 * what is being acknowledged:
 *  - windowId   → the current occurrence of that window, and future ones until
 *                 it is re-opened;
 *  - occurrenceId → that one occurrence;
 *  - dedupKey   → an incident (stops its escalation run).
 */
export const MaintenanceAckInput = z
  .object({
    windowId: z.number().int().positive().optional(),
    occurrenceId: z.number().int().positive().optional(),
    dedupKey: z.string().min(1).max(200).optional(),
    note: z.string().max(2000).optional(),
  })
  .refine(
    (v) => [v.windowId, v.occurrenceId, v.dedupKey].filter((x) => x !== undefined).length === 1,
    { message: "Acknowledge exactly one of windowId, occurrenceId or dedupKey" },
  );
export type MaintenanceAckInput = z.infer<typeof MaintenanceAckInput>;

export const MaintenanceAckDto = z.object({
  id: z.number().int(),
  windowId: z.number().int().nullable(),
  occurrenceId: z.number().int().nullable(),
  dedupKey: z.string().nullable(),
  kind: z.string(),
  note: z.string().nullable(),
  acknowledgedBy: z.string(),
  acknowledgedAt: z.string(),
  status: z.string(),
});
export type MaintenanceAckDto = z.infer<typeof MaintenanceAckDto>;

/** `GET /servers/:id/maintenance` / `…/services/:id/maintenance` — the badge source. */
export const MaintenanceStateDto = z.object({
  underMaintenance: z.boolean(),
  /** A covered host is down, so its services are silenced as dependents. */
  dependentOnDownHost: z.boolean(),
  windowId: z.number().int().nullable(),
  windowName: z.string().nullable(),
  endsAt: z.string().nullable(),
  acknowledged: z.boolean(),
});
export type MaintenanceStateDto = z.infer<typeof MaintenanceStateDto>;

/**
 * PUT /alert-channels/:id/quiet-hours — kept as its own endpoint rather than a
 * field on AlertChannelUpdateInput, because that input is a discriminated union
 * over channel *type* whose members describe credentials; delivery etiquette has
 * nothing to do with the type, and env-managed channels need to set it too.
 * `quietHours: null` clears them (the channel is then always live).
 */
export const AlertChannelQuietHoursInput = z.object({
  quietHours: QuietHours.nullable(),
  quietTimezone: TimeZone.default("UTC"),
});
export type AlertChannelQuietHoursInput = z.infer<typeof AlertChannelQuietHoursInput>;

/** Why a probe's alert was not dispatched. Surfaced in the UI and the delivery log. */
export const SUPPRESSION_REASONS = [
  "maintenance_window",
  "dependent_host_down",
  "quiet_hours",
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const SuppressionExplanation = z.object({
  resourceId: z.number().int(),
  kind: z.enum(["server", "service"]),
  suppressed: z.boolean(),
  reasons: z.array(z.enum(SUPPRESSION_REASONS)),
  windowId: z.number().int().nullable(),
  windowName: z.string().nullable(),
  windowEndsAt: z.string().nullable(),
  /** Set when a covered host being down silenced this service. */
  dependentServerId: z.number().int().nullable(),
});
export type SuppressionExplanation = z.infer<typeof SuppressionExplanation>;
