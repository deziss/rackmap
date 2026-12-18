import { z } from "zod";
import { CursorQuery } from "./common.js";
import { isValidHeartbeatTimeZone } from "./heartbeat.js";

/**
 * T2-5 Scheduled reports — API contract shared by the API routes and the web UI.
 *
 * A report is a saved read over data RackMap already holds (inventory, patch
 * status, SSL status, access grants/requests) rendered to CSV/PDF and optionally
 * emailed on a cron. Nothing here collects anything new from a target host.
 *
 * ── PII / egress contract ──────────────────────────────────────────────────
 * Emailed reports LEAVE the box over whatever SMTP the operator configured.
 * Every kind is deliberately composed of inventory/entitlement metadata
 * (hostnames, environment, tags, usernames of people who hold access, key
 * fingerprints, certificate expiry) and NEVER of credentials, password material,
 * vault contents or private keys. IP addresses appear in the asset inventory
 * only, because "which machine is this" is the point of an inventory report;
 * the access review omits the host's SSH username and any address because a
 * reviewer approves people-to-hosts mappings, not credentials. The exact column
 * set lives in services/reports/data.ts and is asserted by tests.
 */

export const REPORT_KINDS = ["asset_inventory", "patch_status", "ssl_expiry", "access_review"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const REPORT_FORMATS = ["pdf", "csv"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export const REPORT_DELIVERY_STATUSES = ["sent", "failed", "skipped"] as const;
export type ReportDeliveryStatus = (typeof REPORT_DELIVERY_STATUSES)[number];
export const REPORT_RUN_STATUSES = ["success", "failed"] as const;
export type ReportRunStatus = (typeof REPORT_RUN_STATUSES)[number];
export const REPORT_TRIGGERS = ["schedule", "manual"] as const;
export type ReportTrigger = (typeof REPORT_TRIGGERS)[number];

/** Human label for UI + email subjects. Single source, both apps. */
export const REPORT_KIND_LABELS: Record<ReportKind, string> = {
  asset_inventory: "Asset inventory",
  patch_status: "Patch / compliance status",
  ssl_expiry: "SSL certificate expiry",
  access_review: "Access review (SSH grants & requests)",
};

/**
 * Optional scope filter. `.strict()` on purpose: an unknown key like
 * `{ environments: "prod" }` must be a 400, because silently ignoring it would
 * silently WIDEN the report to the whole fleet — which then gets emailed.
 */
export const ReportScope = z
  .object({
    tagIds: z.array(z.number().int().positive()).max(50).optional(),
    environment: z.string().trim().min(1).max(60).optional(),
    locationId: z.number().int().positive().optional(),
  })
  .strict();
export type ReportScope = z.infer<typeof ReportScope>;

/**
 * One email address. Deliberately permissive (no quoted locals, no IDN): SMTP
 * answers "is this a real mailbox". What this schema defends against is a
 * recipient field being used to smuggle a hostname/credential blob into an
 * outbound message, hence the tight charset and length caps.
 */
const RecipientEmail = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .regex(/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/, "Not a valid email address");

const Recipients = z
  .array(RecipientEmail)
  .max(50)
  .refine((list) => new Set(list.map((e) => e.toLowerCase())).size === list.length, {
    message: "Duplicate recipients",
  });

/** Timezone validator: the same IANA authority heartbeats/maintenance use. */
const TimeZone = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidHeartbeatTimeZone, { message: "Unknown timezone" });

export const ReportDefinitionCreateInput = z.object({
  name: z.string().trim().min(2).max(120),
  kind: z.enum(REPORT_KINDS),
  /** Empty list is legal: a download-only report that nothing is emailed about. */
  recipients: Recipients.default([]),
  formats: z.array(z.enum(REPORT_FORMATS)).min(1).max(2),
  /** 5-field crontab expression or @nickname; normalised by the API service. */
  schedule: z.string().trim().min(1).max(120),
  timezone: TimeZone.default("UTC"),
  active: z.boolean().default(true),
  scope: ReportScope.default({}),
});
export type ReportDefinitionCreateInput = z.infer<typeof ReportDefinitionCreateInput>;

/** PATCH body: any subset. Each field keeps the create rules. */
export const ReportDefinitionUpdateInput = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  kind: z.enum(REPORT_KINDS).optional(),
  recipients: Recipients.optional(),
  formats: z.array(z.enum(REPORT_FORMATS)).min(1).max(2).optional(),
  schedule: z.string().trim().min(1).max(120).optional(),
  timezone: TimeZone.optional(),
  active: z.boolean().optional(),
  scope: ReportScope.optional(),
});
export type ReportDefinitionUpdateInput = z.infer<typeof ReportDefinitionUpdateInput>;

export const ReportDefinitionListQuery = CursorQuery.extend({
  kind: z.enum(REPORT_KINDS).optional(),
  active: z
    .union([z.boolean(), z.string()])
    .transform((v) => v === true || v === "true")
    .optional(),
  q: z.string().trim().max(255).optional(),
});
export type ReportDefinitionListQuery = z.infer<typeof ReportDefinitionListQuery>;

/** Param for the run-scoped routes (/reports/runs/:runId...). */
export const ReportRunIdParam = z.object({ runId: z.coerce.number().int().positive() });
export type ReportRunIdParam = z.infer<typeof ReportRunIdParam>;

/** Query for /reports/:id/runs and the fleet-wide /reports/runs. */
export const ReportRunListQuery = CursorQuery.extend({
  status: z.enum(REPORT_RUN_STATUSES).optional(),
  definitionId: z.coerce.number().int().positive().optional(),
});
export type ReportRunListQuery = z.infer<typeof ReportRunListQuery>;

export const ReportArtifactDto = z.object({
  id: z.number().int(),
  format: z.enum(REPORT_FORMATS),
  fileName: z.string(),
  bytes: z.number().int(),
  rowCount: z.number().int(),
  createdAt: z.string(),
  /** False when retention removed the file; the row stays as evidence. */
  available: z.boolean(),
});
export type ReportArtifactDto = z.infer<typeof ReportArtifactDto>;

export const ReportRunDto = z.object({
  id: z.number().int(),
  definitionId: z.number().int().nullable(),
  definitionName: z.string(),
  kind: z.enum(REPORT_KINDS),
  trigger: z.enum(REPORT_TRIGGERS),
  status: z.enum(REPORT_RUN_STATUSES),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  rowCount: z.number().int().nullable(),
  error: z.string().nullable(),
  deliveryStatus: z.enum(REPORT_DELIVERY_STATUSES).nullable(),
  deliveryError: z.string().nullable(),
  recipients: z.array(z.string()),
  artifacts: z.array(ReportArtifactDto),
});
export type ReportRunDto = z.infer<typeof ReportRunDto>;

export const ReportDefinitionDto = z.object({
  id: z.number().int(),
  name: z.string(),
  kind: z.enum(REPORT_KINDS),
  recipients: z.array(z.string()),
  formats: z.array(z.enum(REPORT_FORMATS)),
  schedule: z.string(),
  timezone: z.string(),
  active: z.boolean(),
  scope: ReportScope,
  lastRunAt: z.string().nullable(),
  lastRunStatus: z.string().nullable(),
  /** Next scheduled instant, or null when paused / the expression never fires. */
  nextRunAt: z.string().nullable(),
  createdById: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReportDefinitionDto = z.infer<typeof ReportDefinitionDto>;

/** Validated list of kinds/formats for the UI's dropdowns. */
export const ReportCatalog = z.object({
  kinds: z.array(z.object({ value: z.enum(REPORT_KINDS), label: z.string() })),
  formats: z.array(z.enum(REPORT_FORMATS)),
});
export type ReportCatalog = z.infer<typeof ReportCatalog>;
