import { z } from "zod";
import { CursorQuery } from "./common.js";

/**
 * T3-C cloud inventory sync DTOs.
 *
 * The credential shape is a JSON object whose keys differ per provider
 * ({token} for Hetzner, {token} for DO, {applicationKey, applicationSecret,
 * consumerKey} for OVH, {accessKeyId, secretAccessKey, sessionToken?} for AWS,
 * {serviceAccountJson} for GCP). It travels on the wire exactly once (create /
 * rotate), is stored vault-sealed, and never comes back: every response shape
 * below carries `hasCredential` and nothing else.
 */

/**
 * The implemented dialect set. KEEP IN SYNC with PROVIDERS in
 * services/cloud/sync.service.ts — the API refuses a create for a provider that
 * is not implemented, and the picker only offers what is here, because an
 * unimplemented provider must not appear in the picker at all.
 *
 * `custom` is the generic REST dialect: the endpoint, the auth header and the
 * JSON field paths all come from the credential bag (see CUSTOM_SYNC_KEYS),
 * so any provider with a JSON list endpoint can be synced without a code
 * change here. It is `beta`: nothing was verified against a real third-party
 * API when it shipped, only against fakes.
 */
export const CLOUD_SYNC_PROVIDERS = ["hetzner", "digitalocean", "ovh", "aws", "gcp", "custom"] as const;
export type CloudSyncProvider = (typeof CLOUD_SYNC_PROVIDERS)[number];

/**
 * Honest maturity per provider, shown in the UI next to the name.
 *
 *  - "full": list-instances sync implemented, and exercised end-to-end against
 *    a local HTTPS listener that speaks the vendor's JSON shape, over the real
 *    `cloud` outbound rule (so paging, token auth and error mapping are verified).
 *  - "beta": functionally implemented — including the request signature, which
 *    has fixed test vectors — but the auth round-trip cannot be exercised
 *    against a real vendor account from CI, so the signing is verified against
 *    published vectors rather than a live 200. The UI says "beta" out loud
 *    instead of letting an operator conclude RackMap is broken when a typo'd
 *    IAM policy answers 403.
 */
export const CLOUD_SYNC_MATURITIES = ["full", "beta"] as const;
export type CloudSyncMaturity = (typeof CLOUD_SYNC_MATURITIES)[number];

/**
 * Label text for the maturity badge. Lives next to the enum so a new maturity
 * level cannot ship with a badge that renders `undefined`.
 */
export const CLOUD_SYNC_MATURITY_LABELS: Record<CloudSyncMaturity, string> = {
  full: "full support (tested end-to-end in CI against the vendor wire format)",
  beta: "beta (request signing verified against published vectors; no live-account round-trip in CI)",
};

export const CLOUD_SYNC_MATURITY: Record<CloudSyncProvider, CloudSyncMaturity> = {
  hetzner: "full",
  digitalocean: "full",
  ovh: "full",
  // AWS (SigV4) and GCP (service-account JWT) are implemented with narrow
  // internal signing helpers; see services/cloud/signing.ts. Marked beta per
  // the note above. If the sibling object-storage slice lands its own SigV4,
  // the orchestrator should lift one copy into lib/ (TODO(orchestrator)).
  aws: "beta",
  gcp: "beta",
  // Generic REST dialect: verified against fake JSON servers in CI, never
  // against a live third-party inventory API.
  custom: "beta",
};

/**
 * Credential-bag keys the `custom` dialect reads. `token` is required and the
 * endpoint comes from `url` (or the config's endpoint override); everything
 * else has a hetzner-shaped default, so the smallest working config is
 * `{ url, token }` against an API that answers
 * `{ servers: [{ id, name, public_net: { ips: [...] } }] }`.
 *
 * Path keys (`itemsPath`, `idPath`, …) are dot-separated; a numeric segment
 * indexes an array position (`data.items.0.id`). `authHeader`/`authValue`
 * replace the default `Authorization: Bearer <token>` — write the literal
 * `{{token}}` inside `authValue` to interpolate the token (e.g.
 * `{"token"}` or `ClientID token`); without the placeholder the value is
 * sent verbatim. Pagination (page-based only, matching what every simple
 * inventory API offers): set `pageParam` and `pageSizeParam`, and give
 * `itemsPath` a ROOT-relative path (it is re-applied on every page).
 * `pageStart` defaults to 1. The sync stops when a page yields fewer items
 * than `pageSize` or repeats an instance id already seen, and never follows
 * more than 50 pages.
 */
export const CUSTOM_SYNC_KEYS = {
  url: "url",
  token: "token",
  authHeader: "authHeader",
  authValue: "authValue",
  itemsPath: "itemsPath",
  idPath: "idPath",
  namePath: "namePath",
  publicIpPath: "publicIpPath",
  privateIpPath: "privateIpPath",
  statePath: "statePath",
  regionPath: "regionPath",
  typePath: "typePath",
  pageParam: "pageParam",
  pageSize: "pageSize",
  pageSizeParam: "pageSizeParam",
  pageStart: "pageStart",
  regionParam: "regionParam",
  extraQuery: "extraQuery",
  headers: "headers",
} as const;

// 20 keys, not 10: the `custom` dialect keeps its field mapping in the same
// sealed bag as the token — one secret row, one seal, and every mapping byte
// rides the same masking path as the credential itself.
const credentialShape = z
  .record(z.string(), z.union([z.string(), z.null()]))
  .refine((v) => Object.keys(v).length > 0 && Object.keys(v).length <= 20, "credential object is empty or oversized");

export const CloudSyncConfigCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.enum(CLOUD_SYNC_PROVIDERS),
  /** Lookup row name; created on demand if missing (case-insensitive match). */
  cloudProviderName: z.string().trim().min(1).max(120).optional(),
  regions: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  enabled: z.boolean().optional(),
  credential: credentialShape.optional(),
  /** https only; must resolve through the `cloud` outbound rule at use time. */
  endpointOverride: z.string().trim().url().max(500).nullable().optional(),
});
export type CloudSyncConfigCreateInput = z.infer<typeof CloudSyncConfigCreateInput>;

/**
 * PUT body. `credential` omitted = unchanged; null = cleared.
 *
 * Written out instead of `CreateInput.partial()` because one field needs a
 * different nullability on update than on create: sending `{credential: null}`
 * to remove a stored token is meaningful, whereas a null credential on create is
 * just "no credential yet". A partial of the create schema would reject the
 * clear-the-token request with an opaque zod error.
 */
export const CloudSyncConfigUpdateInput = z.object({
  name: CloudSyncConfigCreateInput.shape.name.optional(),
  provider: CloudSyncConfigCreateInput.shape.provider.optional(),
  cloudProviderName: CloudSyncConfigCreateInput.shape.cloudProviderName.nullable().optional(),
  regions: CloudSyncConfigCreateInput.shape.regions.optional(),
  enabled: CloudSyncConfigCreateInput.shape.enabled.optional(),
  credential: credentialShape.nullable().optional(),
  endpointOverride: CloudSyncConfigCreateInput.shape.endpointOverride,
});
export type CloudSyncConfigUpdateInput = z.infer<typeof CloudSyncConfigUpdateInput>;

export const CloudSyncConfigDto = z.object({
  id: z.number().int(),
  name: z.string(),
  provider: z.enum(CLOUD_SYNC_PROVIDERS),
  /** Honest maturity label; the UI renders it next to the name. */
  maturity: z.enum(CLOUD_SYNC_MATURITIES),
  cloudProviderId: z.number().int().nullable(),
  cloudProviderName: z.string().nullable(),
  regions: z.array(z.string()).nullable(),
  enabled: z.boolean(),
  hasCredential: z.boolean(),
  endpointOverride: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastRunStatus: z.string().nullable(),
  lastRunSummary: z
    .object({
      totalInstances: z.number().int(),
      created: z.number().int(),
      updated: z.number().int(),
      unchanged: z.number().int(),
      skipped: z.number().int(),
      absent: z.number().int(),
    })
    .nullable(),
  createdAt: z.string(),
});
export type CloudSyncConfigDto = z.infer<typeof CloudSyncConfigDto>;

export const CloudSyncConfigListResponse = z.object({ items: z.array(CloudSyncConfigDto) });
export type CloudSyncConfigListResponse = z.infer<typeof CloudSyncConfigListResponse>;

/** "Test connection" result: names the EXACT API call that was made. */
export const CloudSyncTestResponse = z.object({
  ok: z.boolean(),
  /** e.g. "GET /v1/servers?per_page=1" — the operator sees what was tested. */
  call: z.string(),
  /** Instances visible to this credential at the moment of the test. */
  instancesVisible: z.number().int().nullable(),
  /** Machine code on failure (HTTP_401 / OUTBOUND_BLOCKED / …). */
  errorCode: z.string().nullable(),
  reason: z.string().nullable(),
});
export type CloudSyncTestResponse = z.infer<typeof CloudSyncTestResponse>;

export const CloudSyncRunDto = z.object({
  id: z.number().int(),
  configId: z.number().int(),
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  trigger: z.enum(["manual", "scheduled"]),
  createdBy: z.string().nullable(),
  totalInstances: z.number().int(),
  created: z.number().int(),
  updated: z.number().int(),
  unchanged: z.number().int(),
  skipped: z.number().int(),
  absent: z.number().int(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type CloudSyncRunDto = z.infer<typeof CloudSyncRunDto>;

export const CloudSyncRunListResponse = z.object({
  items: z.array(CloudSyncRunDto),
  nextCursor: z.number().int().nullable(),
});
export type CloudSyncRunListResponse = z.infer<typeof CloudSyncRunListResponse>;

export const CLOUD_SYNC_OUTCOMES = ["created", "updated", "unchanged", "skipped_manually_edited", "absent", "error"] as const;
export type CloudSyncOutcome = (typeof CLOUD_SYNC_OUTCOMES)[number];

export const CloudSyncResultDto = z.object({
  id: z.number().int(),
  instanceId: z.string(),
  name: z.string().nullable(),
  address: z.string().nullable(),
  outcome: z.enum(CLOUD_SYNC_OUTCOMES),
  serverId: z.number().int().nullable(),
  reason: z.string().nullable(),
});
export type CloudSyncResultDto = z.infer<typeof CloudSyncResultDto>;

export const CloudSyncResultListResponse = z.object({
  items: z.array(CloudSyncResultDto),
  nextCursor: z.number().int().nullable(),
});
export type CloudSyncResultListResponse = z.infer<typeof CloudSyncResultListResponse>;

export const CloudSyncRunListQuery = CursorQuery.extend({
  configId: z.coerce.number().int().positive().optional(),
});
export type CloudSyncRunListQuery = z.infer<typeof CloudSyncRunListQuery>;

export const CloudSyncResultListQuery = CursorQuery.extend({
  outcome: z.enum(CLOUD_SYNC_OUTCOMES).optional(),
});
export type CloudSyncResultListQuery = z.infer<typeof CloudSyncResultListQuery>;

/**
 * What `GET /cloud-sync/providers` reports: one entry per implemented dialect,
 * with the honest maturity label and the credential keys the API expects.
 *
 * The key NAMES are public information (they appear in every provider doc and
 * contain no values), and reporting them here is what lets the UI build a
 * credential form that can't ask for the wrong field. A provider not in this
 * list cannot be created — that is the point of serving it from the server
 * rather than hard-coding a picker in the frontend.
 */
export const CloudSyncProviderDto = z.object({
  provider: z.enum(CLOUD_SYNC_PROVIDERS),
  maturity: z.enum(CLOUD_SYNC_MATURITIES),
  /** Credential keys the create/update request must contain. */
  requiredCredentialKeys: z.array(z.string()),
  /** Region strings used when `regions` is left empty ("" = provider default). */
  defaultRegions: z.array(z.string()),
});
export type CloudSyncProviderDto = z.infer<typeof CloudSyncProviderDto>;

export const CloudSyncProviderListResponse = z.object({ items: z.array(CloudSyncProviderDto) });
export type CloudSyncProviderListResponse = z.infer<typeof CloudSyncProviderListResponse>;

/** Body of `POST /configs/:id/sync`. Empty body is allowed; this is the default.
 * `scheduled` is reserved for the scheduler and refused from the HTTP route. */
export const CloudSyncRunInput = z.object({
  trigger: z.enum(["manual"]).optional(),
});
export type CloudSyncRunInput = z.infer<typeof CloudSyncRunInput>;
