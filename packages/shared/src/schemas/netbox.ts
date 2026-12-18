import { z } from "zod";

/**
 * Publish-to-NetBox contracts (T3-A: RackMap becomes the collection layer).
 *
 * ── What this feature is, stated in the types ────────────────────────────────
 * A PUSH-side sync. RackMap is what is true right now (live state over SSH);
 * NetBox is the plan of record. RackMap creates and updates objects in NetBox
 * and NEVER reads edits back: there is no pull path, and a human who renames a
 * device in NetBox creates drift that only the next sync's diff shows.
 *
 * ── Idempotency is the feature ───────────────────────────────────────────────
 * Every mapped object is keyed on RackMap's numeric id ("server:42"), never on
 * a name, so the second sync of a fleet is all no-ops and a rename on either
 * side cannot produce a twin. `NetBoxPreviewItem.planned` is the whole contract
 * a reviewer needs to read before clicking sync: create / update / no-op /
 * skip(reason) / delete-candidate — and deletions are ONLY ever proposed.
 *
 * ── RackMap does not invent device types ─────────────────────────────────────
 * NetBox requires device_type and device_role objects to exist before a device
 * references them. Creating them with the wrong specs pollutes a production
 * CMDB, so an unmapped ServerType makes that ONE device skip with a stated
 * reason; it never triggers a create.
 */

/** Base URL of a NetBox instance: https (or http only for an allowlisted dev
 * instance — the outbound guard makes the final decision on every request). */
const NetBoxBaseUrlSchema = z
  .string()
  .trim()
  .min(8)
  .max(200)
  // http(s) origin with a host, no embedded credentials. Parsed precisely (and
  // policy-checked) again by the API before anything is saved; this keeps a
  // `javascript:`-style value out of the wire format.
  .regex(/^https?:\/\/[^@/]+(:\d+)?(\/.*)?$/i, "Enter the NetBox base URL, e.g. https://netbox.example.com")
  .refine((v) => !v.includes("@") && !v.includes("\\"), "The URL must not contain credentials.");

/**
 * A NetBox API token is the whole write credential for a production CMDB.
 * It is accepted on write, sealed into the vault envelope, and never travels
 * back — the DTO carries `hasToken` only, exactly like a BMC password.
 * NetBox tokens are "32hex:40hex characters"; we keep the bound loose because
 * NetBox may change the format again, but a newline-free printable bound keeps
 * it out of the header-injection business.
 */
const NetBoxTokenSchema = z
  .string()
  .trim()
  .min(20)
  .max(256)
  .regex(/^[!-~ ]+$/, "The token may only contain printable characters");

/** Per-location site mapping: RackMap locationId → remote site name. */
const SiteMappingSchema = z
  .record(z.string().regex(/^\d+$/, "Keys are RackMap location ids"), z.string().trim().min(1).max(100))
  .refine((m) => Object.keys(m).length <= 200, "At most 200 site mappings");

const NetBoxTargetFields = z.object({
  name: z.string().trim().min(1).max(120),
  baseUrl: NetBoxBaseUrlSchema,
  /** Plaintext in the request body only; encrypted at rest, never echoed back. */
  token: NetBoxTokenSchema.nullable().optional(),
  siteMapping: SiteMappingSchema.nullable().optional(),
  /** Existing remote device_role name to look up. Never created. */
  deviceRoleName: z.string().trim().min(1).max(100).nullable().optional(),
  enabled: z.boolean().optional(),
});

export const NetBoxTargetCreateInput = NetBoxTargetFields;
export type NetBoxTargetCreateInput = z.infer<typeof NetBoxTargetFields>;

/** PATCH body: omitted = unchanged, null = cleared (the repo-wide convention). */
export const NetBoxTargetUpdateInput = NetBoxTargetFields.partial();
export type NetBoxTargetUpdateInput = z.infer<typeof NetBoxTargetUpdateInput>;

/** Response shape. `hasToken`, never the token — same rule as BmcCredentialDto. */
export const NetBoxTargetDto = z.object({
  id: z.number().int(),
  name: z.string(),
  baseUrl: z.string(),
  hasToken: z.boolean(),
  siteMapping: z.record(z.string(), z.string()).nullable(),
  deviceRoleName: z.string().nullable(),
  enabled: z.boolean(),
  netboxVersion: z.string().nullable(),
  lastCheckAt: z.string().nullable(),
  lastCheckOk: z.boolean().nullable(),
  lastCheckNote: z.string().nullable(),
  lastSyncRunId: z.number().int().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NetBoxTargetDto = z.infer<typeof NetBoxTargetDto>;

export const NetBoxTargetListResponse = z.object({ items: z.array(NetBoxTargetDto) });
export type NetBoxTargetListResponse = z.infer<typeof NetBoxTargetListResponse>;

/** Result of a "Test connection" click: GET /api/status/ through the guard. */
export const NetBoxTestResultDto = z.object({
  ok: z.boolean(),
  /** netbox-release from /api/status/ when the answer looked like NetBox. */
  version: z.string().nullable(),
  /** Machine-readable code (OUTBOUND_BLOCKED, AUTH_FAILED, NOT_NETBOX…). */
  errorCode: z.string().nullable(),
  reason: z.string().nullable(),
  /** Warnings that do NOT block a sync: a missing custom field, 3.x, … */
  warnings: z.array(z.string()),
  checkedAt: z.string(),
});
export type NetBoxTestResultDto = z.infer<typeof NetBoxTestResultDto>;

// ─── Preview / sync ───────────────────────────────────────────────────────────

export const NETBOX_OBJECT_TYPES = ["site", "tag", "rack", "device", "ip_address", "service"] as const;
export type NetBoxObjectType = (typeof NETBOX_OBJECT_TYPES)[number];

export const NETBOX_PLANNED = ["create", "update", "no-op", "skip", "delete-candidate"] as const;
export type NetBoxPlanned = (typeof NETBOX_PLANNED)[number];

/** One object in a preview diff. `payload` is exactly what would be sent. */
export const NetBoxPreviewItemDto = z.object({
  objectType: z.enum(NETBOX_OBJECT_TYPES),
  localKey: z.string(),
  localLabel: z.string(),
  planned: z.enum(NETBOX_PLANNED),
  /** Stated reason for a skip or an unresolved remote reference. */
  reason: z.string().nullable(),
  payload: z.unknown(),
  remoteId: z.number().int().nullable(),
});
export type NetBoxPreviewItemDto = z.infer<typeof NetBoxPreviewItemDto>;

export const NetBoxPreviewResponse = z.object({
  targetId: z.number().int(),
  /** True when a plan cannot be trusted (unreachable target or unknown remote
   * truth) — a sync on such a plan is refused, not guessed. */
  degraded: z.boolean(),
  reason: z.string().nullable(),
  version: z.string().nullable(),
  warnings: z.array(z.string()),
  counts: z.object({
    create: z.number().int(),
    update: z.number().int(),
    noop: z.number().int(),
    skip: z.number().int(),
    deleteCandidate: z.number().int(),
    total: z.number().int(),
  }),
  items: z.array(NetBoxPreviewItemDto),
});
export type NetBoxPreviewResponse = z.infer<typeof NetBoxPreviewResponse>;

/** POST .../sync just starts a background run; the route answers immediately. */
export const NetBoxSyncStartDto = z.object({
  runId: z.number().int(),
  status: z.string(),
  total: z.number().int(),
});
export type NetBoxSyncStartDto = z.infer<typeof NetBoxSyncStartDto>;

export const NETBOX_ITEM_STATUSES = ["pending", "created", "updated", "noop", "skipped", "failed", "cancelled", "proposed"] as const;
export type NetBoxItemStatus = (typeof NETBOX_ITEM_STATUSES)[number];

export const NetBoxSyncRunDto = z.object({
  id: z.number().int(),
  targetId: z.number().int(),
  status: z.string(),
  total: z.number().int(),
  created: z.number().int(),
  updated: z.number().int(),
  noops: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  deleteCandidates: z.number().int(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  cancelRequested: z.boolean(),
  requestedByEmail: z.string().nullable(),
});
export type NetBoxSyncRunDto = z.infer<typeof NetBoxSyncRunDto>;

export const NetBoxSyncRunListResponse = z.object({ items: z.array(NetBoxSyncRunDto) });
export type NetBoxSyncRunListResponse = z.infer<typeof NetBoxSyncRunListResponse>;

export const NetBoxSyncItemDto = z.object({
  id: z.number().int(),
  objectType: z.enum(NETBOX_OBJECT_TYPES),
  localKey: z.string(),
  localLabel: z.string(),
  planned: z.enum(NETBOX_PLANNED),
  status: z.enum(NETBOX_ITEM_STATUSES),
  remoteId: z.number().int().nullable(),
  reason: z.string().nullable(),
});
export type NetBoxSyncItemDto = z.infer<typeof NetBoxSyncItemDto>;

export const NetBoxSyncItemListResponse = z.object({ items: z.array(NetBoxSyncItemDto) });
export type NetBoxSyncItemListResponse = z.infer<typeof NetBoxSyncItemListResponse>;

export const NetBoxSyncListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type NetBoxSyncListQuery = z.infer<typeof NetBoxSyncListQuery>;

export const NetBoxItemsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
export type NetBoxItemsQuery = z.infer<typeof NetBoxItemsQuery>;
