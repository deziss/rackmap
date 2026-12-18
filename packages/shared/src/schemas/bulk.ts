import { z } from "zod";
import { isValidMaintenanceTimeZone } from "./maintenance.js";

/**
 * T2-3 Bulk / fleet actions.
 *
 * One request = one operation over one fleet selection. The selection is either
 * an explicit id list, a filter (any of tag / environment / location / rack),
 * or both unioned — the same "explicit ids ∪ non-empty filter dimensions"
 * semantics as runbook targets (services/runbook-targets.ts), because operators
 * already understand that shape. An empty selection is always rejected: "I chose
 * nothing" must never mean "do it to everything" in a fleet tool.
 *
 * The response is one typed result per host (succeeded / failed / skipped) plus
 * a summary. Nothing here is a generic "run anything" engine — each action
 * reuses an existing single-host service and inherits its permissions.
 */

// ─── Selection ───────────────────────────────────────────────────────────────

export const BulkSelection = z
  .object({
    serverIds: z.array(z.number().int().positive()).max(2000).default([]),
    tagIds: z.array(z.number().int().positive()).max(50).default([]),
    /** Server `environment` values ("on-premise", "cloud", …). ORed. */
    environments: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
    locationIds: z.array(z.number().int().positive()).max(50).default([]),
    rackIds: z.array(z.number().int().positive()).max(50).default([]),
    /** Subtracted after the union, so you can select a tag and drop two hosts. */
    excludeServerIds: z.array(z.number().int().positive()).max(2000).default([]),
  })
  .superRefine((sel, ctx) => {
    const empty =
      sel.serverIds.length === 0 &&
      sel.tagIds.length === 0 &&
      sel.environments.length === 0 &&
      sel.locationIds.length === 0 &&
      sel.rackIds.length === 0;
    if (empty) {
      ctx.addIssue({
        code: "custom",
        message: "Select at least one server, tag, environment, location or rack. An empty selection is never \"all servers\".",
      });
    }
  });
export type BulkSelection = z.infer<typeof BulkSelection>;

/** What a resolved selection looks like back to the caller. */
export const BulkSelectionEcho = z.object({
  serverIds: z.array(z.number().int()),
  hostnames: z.array(z.string()),
  count: z.number().int(),
});
export type BulkSelectionEcho = z.infer<typeof BulkSelectionEcho>;

// ─── Actions ─────────────────────────────────────────────────────────────────

export const BULK_OPERATIONS = [
  "tag_add",
  "tag_remove",
  "check",
  "monitoring_mute",
  "monitoring_unmute",
  "maintenance_window",
  "patch_scan",
] as const;
export type BulkOperation = (typeof BULK_OPERATIONS)[number];

/** Human labels for the UI action bar, in menu order. */
export const BULK_OPERATION_LABELS: Record<BulkOperation, string> = {
  tag_add: "Add tag",
  tag_remove: "Remove tag",
  check: "Check health now",
  monitoring_mute: "Mute monitoring",
  monitoring_unmute: "Resume monitoring",
  maintenance_window: "Book maintenance window",
  patch_scan: "Patch scan",
};

/** Actions that change something on the target hosts or suppress alerting. */
export const BULK_DESTRUCTIVE_OPERATIONS: readonly BulkOperation[] = ["tag_remove", "monitoring_mute", "maintenance_window", "patch_scan"];

const TagIds = z.array(z.number().int().positive()).min(1).max(20);

/** Per-operation payload, with the selection. Exactly one shape is valid per operation. */
export const BulkExecuteInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("tag_add"), selection: BulkSelection, tagIds: TagIds }),
  z.object({ operation: z.literal("tag_remove"), selection: BulkSelection, tagIds: TagIds }),
  z.object({ operation: z.literal("check"), selection: BulkSelection }),
  z.object({ operation: z.literal("monitoring_mute"), selection: BulkSelection }),
  z.object({ operation: z.literal("monitoring_unmute"), selection: BulkSelection }),
  z
    .object({
      operation: z.literal("maintenance_window"),
      selection: BulkSelection,
      name: z.string().trim().min(1).max(120),
      startsAt: z.string().datetime(),
      endsAt: z.string().datetime(),
      // The same IANA validator the single-window API uses: an unknown zone is
      // a 400 form error here too, not a stored value the engine later trips on.
      timezone: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .refine(isValidMaintenanceTimeZone, { message: "Unknown timezone" })
        .default("UTC"),
      suppressAlerts: z.boolean().default(true),
      showOnStatusPages: z.boolean().default(false),
    })
    // The same span rule the single-window API enforces in its schema. Without
    // it the request reaches the scheduling engine, which throws a plain Error
    // and the operator gets a 500 for what is a form error.
    .superRefine((v, ctx) => {
      if (new Date(v.endsAt).getTime() <= new Date(v.startsAt).getTime()) {
        ctx.addIssue({ code: "custom", path: ["endsAt"], message: "The window must end after it starts" });
      }
    }),
  z.object({ operation: z.literal("patch_scan"), selection: BulkSelection, refresh: z.boolean().default(true) }),
]);
export type BulkExecuteInput = z.infer<typeof BulkExecuteInput>;
export type BulkExecuteInputInput = z.input<typeof BulkExecuteInput>;

/** The payload an operation accepts, without the discriminant or selection. */
export type BulkTagParams = { tagIds: number[] };
export type BulkWindowParams = {
  name: string;
  startsAt: string;
  endsAt: string;
  timezone: string;
  suppressAlerts: boolean;
  showOnStatusPages: boolean;
};
export type BulkPatchScanParams = { refresh: boolean };

// ─── Results ─────────────────────────────────────────────────────────────────

export const BULK_HOST_STATUSES = ["succeeded", "failed", "skipped"] as const;
export type BulkHostStatus = (typeof BULK_HOST_STATUSES)[number];

/** Stable, machine-readable reasons a host was skipped (never raw errors). */
export const BULK_SKIP_REASONS = [
  /** tag ops: the host already had exactly the requested tag state. */
  "no_change",
  /** monitoring ops: the host has no heartbeats at all. */
  "no_heartbeats",
  /** all of the host's heartbeats were already paused. */
  "already_muted",
  /** all of the host's heartbeats were already running. */
  "already_monitoring",
] as const;
export type BulkSkipReason = (typeof BULK_SKIP_REASONS)[number];

/** Returned instead of per-host results when a batch-level gate refused. */
export const BulkWindowEcho = z.object({
  id: z.number().int(),
  name: z.string(),
  startsAt: z.string(),
  endsAt: z.string().nullable(),
  suppressAlerts: z.boolean(),
});
export type BulkWindowEcho = z.infer<typeof BulkWindowEcho>;

export const BulkHostResult = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  status: z.enum(BULK_HOST_STATUSES),
  /** Error code for `failed` (e.g. UNREACHABLE, VAULT_LOCKED, NOT_FOUND). */
  errorCode: z.string().nullable(),
  /** Human message for `failed`. Whitelisted messages only, never remote stderr. */
  message: z.string().nullable(),
  /** Machine reason for `skipped`. */
  skippedReason: z.enum(BULK_SKIP_REASONS).nullable(),
  /** Operation-specific note (e.g. "3 upgradable", "up", "window #12"). */
  detail: z.string().nullable(),
});
export type BulkHostResult = z.infer<typeof BulkHostResult>;

export const BulkResultSummary = z.object({
  total: z.number().int(),
  succeeded: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
});
export type BulkResultSummary = z.infer<typeof BulkResultSummary>;

export const BulkExecuteResponse = z.object({
  operation: z.enum(BULK_OPERATIONS),
  selection: BulkSelectionEcho,
  summary: BulkResultSummary,
  results: z.array(BulkHostResult),
  /**
   * Set by `maintenance_window` only. Booking one window for a selection is a
   * single mutation (one window row, one audit row), so the per-host results
   * above all point at it; the UI shows the window and links to it.
   */
  window: BulkWindowEcho.nullable(),
});
export type BulkExecuteResponse = z.infer<typeof BulkExecuteResponse>;

/** Preview takes only a selection — it must not look like a mutating payload. */
export const BulkPreviewInput = z.object({ selection: BulkSelection });
export type BulkPreviewInput = z.infer<typeof BulkPreviewInput>;

export const BulkPreviewResponse = z.object({
  selection: BulkSelectionEcho,
  /** Resolved count exceeded the configured cap; the action would be refused. */
  overCap: z.boolean(),
  maxTargets: z.number().int(),
});
export type BulkPreviewResponse = z.infer<typeof BulkPreviewResponse>;
