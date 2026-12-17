import { z } from "zod";
import { CursorQuery } from "./common.js";
import { AlertChannelFilters, AlertEventTypeSchema } from "./alert-channel.js";

/**
 * Escalation chains (T1-3): person → person → channel.
 *
 * RackMap has no on-call rotation, so a policy is a hand-written timeline. Each
 * step is either a RackMap user (paged by email, and expected to acknowledge) or
 * an existing alert channel. Channel steps deliver through the alert outbox —
 * there is deliberately no second delivery path — and honour both maintenance
 * windows and the channel's own quiet hours.
 */

export const ESCALATION_TARGET_KINDS = ["user", "channel"] as const;
export const EscalationTargetKind = z.enum(ESCALATION_TARGET_KINDS);
export type EscalationTargetKind = z.infer<typeof EscalationTargetKind>;

export const ESCALATION_RUN_STATUSES = [
  "open",
  "acknowledged",
  "resolved",
  "exhausted",
  "cancelled",
] as const;

export const EscalationStepInput = z.discriminatedUnion("targetKind", [
  z.object({
    targetKind: z.literal("user"),
    userId: z.string().min(1).max(64),
    /** Minutes after the run started. Must increase with position. */
    afterMinutes: z.number().int().min(0).max(7 * 24 * 60).default(0),
  }),
  z.object({
    targetKind: z.literal("channel"),
    channelId: z.number().int().positive(),
    afterMinutes: z.number().int().min(0).max(7 * 24 * 60).default(0),
  }),
]);
export type EscalationStepInput = z.infer<typeof EscalationStepInput>;

const Steps = z.array(EscalationStepInput).min(1).max(20);

export const EscalationPolicyCreateInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullish(),
  enabled: z.boolean().default(true),
  /** Grace before step 1, so a 30-second blip never pages anyone. */
  initialDelayMinutes: z.number().int().min(0).max(7 * 24 * 60).default(0),
  /**
   * How long a step waits for an acknowledgement. Used as the gap between a
   * step and the next when `afterMinutes` is left at 0, so a chain can be
   * written without doing arithmetic.
   */
  stepTimeoutMinutes: z.number().int().min(1).max(7 * 24 * 60).default(15),
  /** 0 = stop after the last step. */
  maxCycles: z.number().int().min(0).max(30).default(1),
  /** Maintenance windows covering the target also silence this policy. */
  respectMaintenance: z.boolean().default(true),
  /** Events that open a run for this policy. */
  eventTypes: z.array(AlertEventTypeSchema).min(1).max(20).default(["server_down", "service_down", "heartbeat_fail"]),
  /** Same shape as an alert channel's routing filters, same matcher. */
  filters: AlertChannelFilters.nullish(),
  steps: Steps,
});
export type EscalationPolicyCreateInput = z.infer<typeof EscalationPolicyCreateInput>;

export const EscalationPolicyUpdateInput = EscalationPolicyCreateInput.partial();
export type EscalationPolicyUpdateInput = z.infer<typeof EscalationPolicyUpdateInput>;

export const EscalationStepDto = z.object({
  id: z.number().int(),
  position: z.number().int(),
  targetKind: EscalationTargetKind,
  userId: z.string().nullable(),
  /** Display name for the target — never an email or a channel secret. */
  label: z.string().nullable(),
  channelId: z.number().int().nullable(),
  afterMinutes: z.number().int(),
  /** ISO instant this step fires at, relative to `startedAt`. */
  firesAt: z.string().nullable(),
});
export type EscalationStepDto = z.infer<typeof EscalationStepDto>;

export const EscalationPolicyDto = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  enabled: z.boolean(),
  initialDelayMinutes: z.number().int(),
  stepTimeoutMinutes: z.number().int(),
  maxCycles: z.number().int(),
  respectMaintenance: z.boolean(),
  eventTypes: z.array(AlertEventTypeSchema),
  filters: AlertChannelFilters.nullable(),
  steps: z.array(EscalationStepDto),
  openRuns: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EscalationPolicyDto = z.infer<typeof EscalationPolicyDto>;

export const EscalationPolicyListResponse = z.object({
  items: z.array(EscalationPolicyDto),
  total: z.number().int(),
});
export type EscalationPolicyListResponse = z.infer<typeof EscalationPolicyListResponse>;

export const EscalationRunDto = z.object({
  id: z.number().int(),
  policyId: z.number().int(),
  policyName: z.string(),
  dedupKey: z.string(),
  title: z.string(),
  summary: z.string(),
  status: z.enum(ESCALATION_RUN_STATUSES),
  stepIndex: z.number().int(),
  cycle: z.number().int(),
  startedAt: z.string(),
  nextAt: z.string().nullable(),
  acknowledgedAt: z.string().nullable(),
  acknowledgedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  suppressedCount: z.number().int(),
  serverId: z.number().int().nullable(),
  serviceId: z.number().int().nullable(),
  heartbeatId: z.number().int().nullable(),
  steps: z.array(
    z.object({
      position: z.number().int(),
      cycle: z.number().int(),
      targetKind: EscalationTargetKind,
      label: z.string().nullable(),
      status: z.string(),
      reason: z.string().nullable(),
      sentAt: z.string().nullable(),
    }),
  ),
});
export type EscalationRunDto = z.infer<typeof EscalationRunDto>;

export const EscalationRunListQuery = z.object({
  status: z.enum(ESCALATION_RUN_STATUSES).optional(),
  policyId: z.coerce.number().int().positive().optional(),
  cursor: CursorQuery.shape.cursor,
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type EscalationRunListQuery = z.infer<typeof EscalationRunListQuery>;

export const EscalationRunListResponse = z.object({
  items: z.array(EscalationRunDto),
  total: z.number().int(),
  nextCursor: z.number().int().nullable(),
});
export type EscalationRunListResponse = z.infer<typeof EscalationRunListResponse>;
