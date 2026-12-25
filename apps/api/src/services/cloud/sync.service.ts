/**
 * Cloud inventory sync.
 *
 * ── The identity question, answered once ────────────────────────────────────
 * A cloud instance is identified by the PROVIDER's id, stored on the server as
 * `cloudProviderKey` and scoped to the config's `cloudProviderId`. Not by IP,
 * not by hostname: a stopped instance comes back with a different address, and
 * an operator renames hosts. Keying on the provider id makes the operation
 * idempotent, which is the difference between "sync" and "duplicate my whole
 * fleet every five minutes".
 *
 * ── Sync never wins an argument with a human ────────────────────────────────
 * Server rows carry `cloudSyncManaged`: true when this feature created the row
 * and nobody has touched it since. A human edit clears the flag (one line in
 * `updateServer`), and from that moment sync REPORTS the instance as
 * `skipped_manually_edited` rather than writing over it. An operator who set a
 * hostname, moved the server to a rack or renamed it made a decision; the
 * provider does not get to undo it.
 *
 * ── Absent means "reported", never "deleted" ────────────────────────────────
 * If the provider stops listing an instance, the run's `absent` counter goes up
 * and the server row is left completely alone. A provider outage, a wrong region
 * list, a revoked read scope and a terminated instance all look identical from
 * here — a missing instance — and the only one of those four where deleting
 * inventory would be correct is the last. RackMap cannot tell them apart, so it
 * never guesses with a hammer. Soft-delete is an operator action on the server
 * page, where they can see what they are removing.
 *
 * ── Secrets ─────────────────────────────────────────────────────────────────
 * Credentials are sealed with the same envelope as webhook and alert-channel
 * secrets (`encryptSecret`, lib/crypto.ts) and stored in `credentialEnc`. No
 * endpoint returns them, no audit row contains them, and the connection test
 * reports the CALL it made rather than the headers it used.
 */
import { prisma } from "../../db.js";
import { getLicenseStatus } from "../license.service.js";
import { encryptSecret, decryptSecret } from "../../lib/crypto.js";
import {
  CLOUD_SYNC_MATURITY,
  type CloudSyncProviderDto,
  type CloudSyncConfigCreateInput,
  type CloudSyncConfigDto,
  type CloudSyncConfigUpdateInput,
  type CloudSyncOutcome,
  type CloudSyncProvider,
  type CloudSyncResultDto,
  type CloudSyncResultListResponse,
  type CloudSyncRunDto,
  type CloudSyncRunListResponse,
  type CloudSyncTestResponse,
} from "@inv/shared";
import { writeAuditDirect, redact, type AuditCtx } from "../../lib/audit.js";
import { conflict, notFound, validationError } from "../../lib/errors.js";
import { buildCursorWhere, getNextCursor } from "../../lib/pagination.js";
import { acquireJobLock, releaseJobLock } from "../job-lock.service.js";
import { isMspEnabled } from "../../lib/tenant.js";
import {
  CloudApiError,
  endpointOf,
  getAdapter,
  missingKeys,
  withEndpoint,
  type CloudCallOpts,
  type CloudInstance,
  type CredentialBag,
} from "./providers.js";
import type { Prisma } from "@prisma/client";

/** Lock TTL for one sync of one config. Long: a large fleet plus provider rate
 * limits can make a first sync slow, and a second sync of the same config while
 * the first runs would double-count. */
const SYNC_LOCK_TTL_MS = 15 * 60_000;

/** Keys that must never appear in an audit row or a response, whatever a
 * provider dialect calls them. */
const SECRET_KEY_HINTS = ["secret", "token", "key", "password", "passphrase"];

/** Providers this build can actually talk to. Kept next to the registry so
 * forgetting to update one of the two is impossible to miss. */
export const SUPPORTED_PROVIDERS = ["hetzner", "digitalocean", "ovh", "aws", "gcp", "custom"] as const;

/**
 * The picker data: one entry per dialect this build can actually talk to.
 *
 * Served from the adapter registry rather than a constant so adding a provider
 * cannot produce a picker entry with no adapter behind it (the failure mode the
 * shared schema's comment warns about).
 */
export function listProviders(): CloudSyncProviderDto[] {
  return SUPPORTED_PROVIDERS.map((provider) => {
    const adapter = getAdapter(provider);
    return {
      provider,
      maturity: CLOUD_SYNC_MATURITY[provider],
      requiredCredentialKeys: adapter.requiredCredentialKeys,
      defaultRegions: adapter.defaultRegions,
    };
  });
}

function assertProviderSupported(provider: string): asserts provider is CloudSyncProvider {
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(provider)) {
    throw validationError(
      `Provider "${provider}" has no inventory adapter in this build. Supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
    );
  }
}

// ── credential sealing ───────────────────────────────────────────────────────

function seal(credential: CredentialBag | undefined): string | null {
  if (!credential) return null;
  const clean: CredentialBag = {};
  for (const [k, v] of Object.entries(credential)) {
    if (typeof v === "string" && v.trim() !== "") clean[k] = v.trim();
  }
  if (Object.keys(clean).length === 0) return null;
  return encryptSecret(JSON.stringify(clean));
}

function unseal(blob: string | null | undefined): CredentialBag {
  if (!blob) return {};
  const text = decryptSecret(blob);
  if (!text) {
    throw new CloudApiError("CREDENTIAL_UNREADABLE", "Stored credential could not be decrypted (APP_ENCRYPTION_KEY changed?)", 0);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as CredentialBag;
    }
  } catch {
    /* fallthrough */
  }
  throw new CloudApiError("CREDENTIAL_MALFORMED", "Stored credential is not a JSON object", 0);
}

/**
 * Audit-safe view of a credential: which KEYS are set, never their values.
 *
 * The key names themselves are filtered: a key called `tokenFingerprint` is
 * probably fine to name, but guessing wrong once is a credential leak into a
 * table the UI renders, so anything whose name SUGGESTS a secret is not even
 * named — the count is reported alongside so the operator can still confirm
 * "three keys are configured".
 */
function credentialShapeForAudit(cred: CredentialBag): { keys: string[]; keyCount: number } {
  const names = Object.keys(cred).filter((k) => !k.startsWith("__"));
  return {
    keys: names.filter((k) => !SECRET_KEY_HINTS.some((hint) => k.toLowerCase().includes(hint))).sort(),
    keyCount: names.length,
  };
}

// ── config CRUD ──────────────────────────────────────────────────────────────

async function resolveCloudProviderId(name: string | null | undefined): Promise<number | null> {
  const trimmed = (name ?? "").trim();
  if (trimmed === "") return null;
  // Case-insensitive match against the lookup, create-if-missing: "Hetzner" and
  // "hetzner" must not become two lookup rows and therefore two inventories.
  const existing = await prisma.cloudProvider.findFirst({
    where: { name: { equals: trimmed, mode: "insensitive" } },
    select: { id: true, name: true },
  });
  if (existing) return existing.id;
  const created = await prisma.cloudProvider.create({ data: { name: trimmed }, select: { id: true } });
  return created.id;
}

function validateEndpointOverride(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw validationError("endpointOverride is not a valid URL");
  }
  if (url.protocol !== "https:") {
    throw validationError("endpointOverride must use https: a provider token must never be sent in plaintext");
  }
  if (url.username || url.password) {
    throw validationError("endpointOverride must not embed credentials");
  }
  return url.toString().replace(/\/+$/, "");
}

/** Keys of the `custom` bag that are a JSON object / query string rather than
 * a path or a plain secret. Bounds here are what turn "my sync silently
 * ignores this" into a 400 that says which key. */
const CUSTOM_PATH_KEYS = [
  "itemsPath",
  "idPath",
  "namePath",
  "publicIpPath",
  "privateIpPath",
  "statePath",
  "regionPath",
  "typePath",
] as const;
const CUSTOM_SIMPLE_LIMIT = 120;

/**
 * A `custom` config is a mapping the operator wrote, so mistakes here are
 * common and the failure mode without validation is bad: a typo'd path syncs
 * "zero instances" and an http:// URL ships the token in cleartext. Both are
 * caught at save time instead. `bag` is the full merged bag (an update may
 * keep the existing `url` while patching only `itemsPath`).
 */
function validateCustomCredential(bag: CredentialBag, requireUrl: boolean): void {
  const get = (k: string): string => {
    const v = bag[k];
    return typeof v === "string" ? v.trim() : "";
  };
  const url = get("url");
  if (url === "" && requireUrl) {
    throw validationError('custom sync needs the API endpoint: set the "url" credential (or the endpoint override)');
  }
  if (url !== "") {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw validationError('custom sync "url" is not a valid URL');
    }
    if (parsed.protocol !== "https:") {
      throw validationError('custom sync "url" must use https: the provider token must never be sent in plaintext');
    }
    if (parsed.username || parsed.password) {
      throw validationError('custom sync "url" must not embed credentials; use the token / authHeader fields');
    }
  }
  for (const key of CUSTOM_PATH_KEYS) {
    const v = get(key);
    if (v === "") continue;
    if (v.length > CUSTOM_SIMPLE_LIMIT || !/^[A-Za-z0-9_$[\]-]+(\.[A-Za-z0-9_$[\]-]+)*$/.test(v)) {
      throw validationError(`custom sync "${key}" must be a dot-separated path like data.items.0.id`);
    }
  }
  for (const key of ["authHeader", "pageParam", "pageSizeParam", "regionParam"] as const) {
    const v = get(key);
    if (v !== "" && (v.length > CUSTOM_SIMPLE_LIMIT || !/^[\w.-]+$/.test(v))) {
      throw validationError(`custom sync "${key}" must be a single header or parameter name`);
    }
  }
  if (get("authValue").length > 1024) {
    throw validationError('custom sync "authValue" is too long');
  }
  const pageSize = get("pageSize");
  if (pageSize !== "" && (!/^\d+$/.test(pageSize) || Number(pageSize) < 1 || Number(pageSize) > 1000)) {
    throw validationError('custom sync "pageSize" must be a number between 1 and 1000');
  }
  const pageStart = get("pageStart");
  if (pageStart !== "" && (!/^\d+$/.test(pageStart) || Number(pageStart) > 1_000_000)) {
    throw validationError('custom sync "pageStart" must be a number');
  }
  const extra = get("extraQuery");
  if (extra !== "") {
    if (extra.length > 512 || !extra.split("&").every((p) => /^[^=&]+=[^&]*$/.test(p))) {
      throw validationError('custom sync "extraQuery" must look like key=value&key2=value2');
    }
  }
  const headers = get("headers");
  if (headers !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(headers);
    } catch {
      throw validationError('custom sync "headers" must be a JSON object of header name to value');
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw validationError('custom sync "headers" must be a JSON object of header name to value');
    }
  }
}

/**
 * The provider display name for a `custom` config. The built-in dialects name
 * their vendor; here the closest thing to a vendor is the host in the URL,
 * which keeps the CloudProvider lookup row meaningful ("api.example.com")
 * instead of five rows all called "custom".
 */
function customProviderName(bag: CredentialBag): string | null {
  // Same precedence as the adapter's `customUrl`: the endpoint override wins.
  const url = (endpointOf(bag) ?? (typeof bag.url === "string" ? bag.url : "")).trim();
  if (url === "") return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export async function createConfig(
  input: CloudSyncConfigCreateInput,
  ctx: AuditCtx,
  tenantId: number | null = null,
): Promise<CloudSyncConfigDto> {
  assertProviderSupported(input.provider);
  const adapter = getAdapter(input.provider);
  const credential = input.credential ?? {};
  const missing = missingKeys(credential, adapter.requiredCredentialKeys);
  if (Object.keys(credential).length > 0 && missing.length > 0) {
    throw validationError(`${input.provider} credentials need: ${adapter.requiredCredentialKeys.join(", ")} (missing ${missing.join(", ")})`);
  }
  if (input.provider === "custom") {
    validateCustomCredential(credential, (input.endpointOverride ?? "").trim() === "");
  }
  const name = input.name.trim();
  const dupe = await prisma.cloudSyncConfig.findFirst({
    where: { name: { equals: name, mode: "insensitive" }, ...(tenantId !== null ? { tenantId } : {}) },
    select: { id: true },
  });
  if (dupe) throw conflict(`A cloud sync config named "${name}" already exists`);

  // For `custom` there is no vendor to name, so the lookup row is named after
  // the endpoint's host; explicit input always wins. The host may live only in
  // the endpoint override, so look at the merged bag the adapter will use.
  const defaultProviderName =
    input.provider === "custom"
      ? (customProviderName(withEndpoint(credential, validateEndpointOverride(input.endpointOverride))) ??
        input.provider)
      : input.provider;
  const cloudProviderId = await resolveCloudProviderId(input.cloudProviderName ?? defaultProviderName);
  const row = await prisma.cloudSyncConfig.create({
    data: {
      name,
      provider: input.provider,
      cloudProviderId,
      regions: input.regions ?? [],
      enabled: input.enabled ?? true,
      credentialEnc: seal(credential),
      endpointOverride: validateEndpointOverride(input.endpointOverride),
      ...(tenantId !== null ? { tenantId } : {}),
    },
    select: configSelect,
  });
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "cloud_sync.config_create",
    entity: "CloudSyncConfig",
    entityId: String(row.id),
    after: {
      id: row.id,
      name: row.name,
      provider: row.provider,
      cloudProviderId,
      regions: input.regions ?? [],
      enabled: row.enabled,
      hasCredential: row.credentialEnc !== null,
      ...credentialShapeForAudit(credential),
      endpointOverride: row.endpointOverride,
    },
  });
  return toConfigDto(row);
}

export async function updateConfig(
  id: number,
  input: CloudSyncConfigUpdateInput,
  ctx: AuditCtx,
): Promise<CloudSyncConfigDto> {
  const existing = await prisma.cloudSyncConfig.findUnique({ where: { id }, select: configSelect });
  if (!existing) throw notFound("Cloud sync config");
  if (input.provider && input.provider !== existing.provider) {
    // Changing the dialect would strand every server already keyed on the old
    // provider. Delete and re-create instead; that is an explicit act.
    throw validationError("provider cannot be changed on an existing sync config; create a new one");
  }
  const adapter = getAdapter(existing.provider);
  const before = {
    name: existing.name,
    enabled: existing.enabled,
    regions: existing.regions,
    endpointOverride: existing.endpointOverride,
    hasCredential: existing.credentialEnc !== null,
  };

  let credentialEnc = existing.credentialEnc;
  if (input.credential !== undefined) {
    if (input.credential === null) {
      credentialEnc = null;
    } else {
      const missing = missingKeys(input.credential, adapter.requiredCredentialKeys);
      if (Object.keys(input.credential).length > 0 && missing.length > 0) {
        throw validationError(`${existing.provider} credentials need: ${adapter.requiredCredentialKeys.join(", ")} (missing ${missing.join(", ")})`);
      }
      if (existing.provider === "custom") {
        // A PATCH replaces the bag, but `url` may legitimately live in
        // endpointOverride instead — and this very PATCH may be changing or
        // clearing that override. Validate against the merged view the adapter
        // will see AFTER this update, not the stored one.
        const effectiveOverride =
          input.endpointOverride !== undefined
            ? validateEndpointOverride(input.endpointOverride)
            : existing.endpointOverride;
        validateCustomCredential(
          withEndpoint(input.credential, effectiveOverride),
          (effectiveOverride ?? "").trim() === ""
        );
      }
      credentialEnc = seal(input.credential);
    }
  }

  const name = input.name !== undefined ? input.name.trim() : existing.name;
  if (name !== existing.name) {
    const dupe = await prisma.cloudSyncConfig.findFirst({
      where: {
        name: { equals: name, mode: "insensitive" },
        id: { not: id },
        ...(existing.tenantId !== null ? { tenantId: existing.tenantId } : {}),
      },
      select: { id: true },
    });
    if (dupe) throw conflict(`A cloud sync config named "${name}" already exists`);
  }

  const cloudProviderId =
    input.cloudProviderName !== undefined
      ? await resolveCloudProviderId(input.cloudProviderName)
      : existing.cloudProviderId;

  const row = await prisma.cloudSyncConfig.update({
    where: { id },
    data: {
      name,
      cloudProviderId,
      regions: input.regions ?? (existing.regions as Prisma.InputJsonValue),
      enabled: input.enabled ?? existing.enabled,
      credentialEnc,
      endpointOverride:
        input.endpointOverride !== undefined ? validateEndpointOverride(input.endpointOverride) : existing.endpointOverride,
    },
    select: configSelect,
  });

  const after = {
    name: row.name,
    enabled: row.enabled,
    regions: row.regions,
    endpointOverride: row.endpointOverride,
    hasCredential: row.credentialEnc !== null,
  };
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "cloud_sync.config_update",
    entity: "CloudSyncConfig",
    entityId: String(id),
    before: redact(before as unknown as Record<string, unknown>),
    after: redact(after as unknown as Record<string, unknown>),
  });
  return toConfigDto(row);
}

export async function deleteConfig(id: number, ctx: AuditCtx): Promise<{ deleted: true }> {
  const existing = await prisma.cloudSyncConfig.findUnique({
    where: { id },
    select: { id: true, name: true, provider: true, cloudProviderId: true, credentialEnc: true, _count: { select: { runs: true } } },
  });
  if (!existing) throw notFound("Cloud sync config");
  // Deleting the config must NOT touch servers: they are inventory, and several
  // may have been promoted from a sync run and then edited by hand.
  await prisma.cloudSyncConfig.delete({ where: { id } });
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "cloud_sync.config_delete",
    entity: "CloudSyncConfig",
    entityId: String(id),
    before: {
      id,
      name: existing.name,
      provider: existing.provider,
      cloudProviderId: existing.cloudProviderId,
      runs: existing._count.runs,
      // Servers keyed on (cloudProviderId, cloudProviderKey) are left in place and
      // simply stop being synced.
      serversLeftInInventory: existing.cloudProviderId
        ? await prisma.server.count({ where: { cloudProviderId: existing.cloudProviderId, deletedAt: null } })
        : 0,
      hadCredential: existing.credentialEnc !== null,
    },
  });
  return { deleted: true };
}

// ── reading configs ──────────────────────────────────────────────────────────

const configSelect = {
  id: true,
  name: true,
  provider: true,
  cloudProviderId: true,
  regions: true,
  enabled: true,
  credentialEnc: true,
  endpointOverride: true,
  tenantId: true,
  lastRunAt: true,
  lastRunStatus: true,
  lastRunSummary: true,
  createdAt: true,
  cloudProvider: { select: { id: true, name: true } },
} satisfies Prisma.CloudSyncConfigSelect;

/**
 * The wire shape. `credentialEnc` is read from the DB only to compute
 * `hasCredential` and is dropped here — one mapper, so a new route cannot forget.
 */
function toConfigDto(row: {
  id: number;
  name: string;
  provider: string;
  cloudProviderId: number | null;
  regions: Prisma.JsonValue;
  enabled: boolean;
  credentialEnc: string | null;
  endpointOverride: string | null;
  lastRunAt: Date | null;
  lastRunStatus: string | null;
  lastRunSummary: Prisma.JsonValue;
  createdAt: Date;
  cloudProvider: { id: number; name: string } | null;
}): CloudSyncConfigDto {
  const summary = row.lastRunSummary;
  const s = summary && typeof summary === "object" && !Array.isArray(summary) ? (summary as Record<string, unknown>) : null;
  return {
    id: row.id,
    name: row.name,
    provider: row.provider as CloudSyncProvider,
    maturity: CLOUD_SYNC_MATURITY[row.provider as CloudSyncProvider] ?? "beta",
    cloudProviderId: row.cloudProviderId,
    cloudProviderName: row.cloudProvider?.name ?? null,
    regions: Array.isArray(row.regions) ? (row.regions as unknown[]).map(String) : null,
    enabled: row.enabled,
    hasCredential: row.credentialEnc !== null,
    endpointOverride: row.endpointOverride,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
    lastRunStatus: row.lastRunStatus,
    lastRunSummary: s
      ? {
          totalInstances: asInt(s["totalInstances"]),
          created: asInt(s["created"]),
          updated: asInt(s["updated"]),
          unchanged: asInt(s["unchanged"]),
          skipped: asInt(s["skipped"]),
          absent: asInt(s["absent"]),
        }
      : null,
    createdAt: row.createdAt.toISOString(),
  };
}

const asInt = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0);

export async function listConfigs(tenantId: number | null = null): Promise<CloudSyncConfigDto[]> {
  const rows = await prisma.cloudSyncConfig.findMany({
    where: tenantId !== null ? { tenantId } : {},
    orderBy: { name: "asc" },
    select: configSelect,
  });
  return rows.map((r) => toConfigDto(r));
}

export async function getConfig(id: number): Promise<CloudSyncConfigDto> {
  const row = await prisma.cloudSyncConfig.findUnique({ where: { id }, select: configSelect });
  if (!row) throw notFound("Cloud sync config");
  return toConfigDto(row);
}

// ── connection test ──────────────────────────────────────────────────────────

/**
 * One authenticated list call, with the result summarised.
 *
 * Deliberately does NOT create a CloudSyncRun row: the operator clicked "test",
 * not "sync", and run history is the audit trail of inventory changes. The audit
 * log records the test itself (`cloud_sync.test`) with the call string and the
 * outcome code.
 */
export async function testConnection(
  id: number,
  ctx: AuditCtx,
  opts: CloudCallOpts = {},
): Promise<CloudSyncTestResponse> {
  const row = await prisma.cloudSyncConfig.findUnique({ where: { id }, select: configSelect });
  if (!row) throw notFound("Cloud sync config");
  const adapter = getAdapter(row.provider);
  const cred = withEndpoint(unseal(row.credentialEnc), row.endpointOverride);
  const missing = missingKeys(cred, adapter.requiredCredentialKeys);
  const region = firstRegion(row.regions);

  let result: CloudSyncTestResponse;
  if (row.credentialEnc === null || missing.length > 0) {
    result = {
      ok: false,
      call: adapter.describeCall(cred, region ?? undefined),
      instancesVisible: null,
      errorCode: "NO_CREDENTIAL",
      reason:
        row.credentialEnc === null
          ? "No credential stored for this config"
          : `Credential is missing required keys: ${missing.join(", ")}`,
    };
  } else {
    try {
      const r = await adapter.testConnection(cred, region ?? undefined, opts);
      result = { ok: r.ok, call: r.call, instancesVisible: r.instancesVisible, errorCode: r.errorCode, reason: r.reason };
    } catch (err) {
      if (err instanceof CloudApiError) {
        result = {
          ok: false,
          call: adapter.describeCall(cred, region ?? undefined),
          instancesVisible: null,
          errorCode: err.code,
          reason: err.message,
        };
      } else {
        throw err;
      }
    }
  }

  await writeAuditDirect({
    ctx,
    category: "data",
    action: "cloud_sync.test",
    entity: "CloudSyncConfig",
    entityId: String(id),
    after: {
      configId: id,
      provider: row.provider,
      ok: result.ok,
      call: result.call,
      instancesVisible: result.instancesVisible,
      errorCode: result.errorCode,
      reason: result.reason,
      // How many keys are present, and the names of the non-secret-looking ones.
      ...credentialShapeForAudit(cred),
    },
  });
  return result;
}

/** First configured region, or "" meaning "provider default / all regions". */
function firstRegion(regions: Prisma.JsonValue): string | null {
  if (!Array.isArray(regions)) return null;
  const first = regions.find((r): r is string => typeof r === "string" && r.trim() !== "");
  return first ? first.trim() : null;
}

// ── the sync itself ──────────────────────────────────────────────────────────

export interface SyncSummary {
  totalInstances: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  absent: number;
}

interface UpsertDecision {
  outcome: CloudSyncOutcome;
  serverId: number | null;
  reason: string | null;
}

const FIELDS_WE_OWN = ["hostname", "ip", "username", "remark"] as const;

/** What the provider would write, minus anything a human has since changed. */
function desiredFields(inst: CloudInstance, providerName: string | null): Record<string, string | null> {
  const remarkBits = [
    `Cloud instance ${inst.instanceId}`,
    inst.region ? `region ${inst.region}` : null,
    inst.instanceType ? `type ${inst.instanceType}` : null,
    inst.state ? `state ${inst.state}` : null,
    providerName ? `provider ${providerName}` : null,
  ].filter(Boolean);
  return {
    hostname: inst.name ?? null,
    ip: inst.address ?? null,
    // The provider does not know the login, so it never proposes one.
    username: null,
    remark: remarkBits.join("; ").slice(0, 2000) || null,
  };
}

/**
 * Apply one instance to the inventory.
 *
 * Ordering of the checks IS the policy:
 *   1. no provider id  -> error row, nothing written (we could not key it);
 *   2. existing row by (provider, instance id) -> update ONLY if managed;
 *   3. no key match but an address match -> `skipped_manually_edited`: the
 *      machine is already in inventory from the old hand-maintained days, and
 *      silently adopting it would attribute somebody's server to a sync;
 *   4. otherwise create, flagged `cloudSyncManaged`.
 */
async function upsertInstance(
  config: { id: number; provider: string; cloudProviderId: number | null; name: string; tenantId: number },
  inst: CloudInstance,
  providerName: string | null,
  ctx: AuditCtx,
): Promise<UpsertDecision> {
  if (inst.instanceId === "") {
    return { outcome: "error", serverId: null, reason: "provider reported an instance without an id" };
  }
  if (config.cloudProviderId === null) {
    return { outcome: "error", serverId: null, reason: "sync config has no cloud provider lookup row" };
  }

  const desired = desiredFields(inst, providerName);
  const mspOn = await isMspEnabled();
  const tenantFilter = mspOn ? { tenantId: config.tenantId } : {};
  const existing = await prisma.server.findFirst({
    where: {
      cloudProviderId: config.cloudProviderId,
      cloudProviderKey: inst.instanceId,
      deletedAt: null,
      ...tenantFilter,
    },
    select: { id: true, hostname: true, ip: true, remark: true, cloudSyncManaged: true },
  });

  if (existing) {
    if (!existing.cloudSyncManaged) {
      return {
        outcome: "skipped_manually_edited",
        serverId: existing.id,
        reason: "server was edited by a human after the last sync; provider values not applied",
      };
    }
    const changes: Record<string, string> = {};
    for (const field of FIELDS_WE_OWN) {
      const want = desired[field];
      if (want === null) continue; // the provider has nothing to say; keep the stored value
      const have = existing[field as keyof typeof existing] as string | null | undefined;
      if (have !== want) changes[field] = `${have ?? "—"} → ${want}`;
    }
    if (Object.keys(changes).length === 0) {
      return { outcome: "unchanged", serverId: existing.id, reason: null };
    }
    await prisma.server.update({
      where: { id: existing.id },
      data: {
        ...(desired.hostname !== null ? { hostname: desired.hostname } : {}),
        ...(desired.ip !== null ? { ip: desired.ip } : {}),
        ...(desired.remark !== null ? { remark: desired.remark } : {}),
        updatedByEmail: ctx.actorEmail ?? null,
      },
      select: { id: true },
    });
    return { outcome: "updated", serverId: existing.id, reason: Object.entries(changes).map(([k, v]) => `${k}: ${v}`).join(", ") };
  }

  // Address collision: same machine, added by hand before this config existed.
  if (inst.address) {
    const byIp = await prisma.server.findFirst({
      where: { ip: inst.address, deletedAt: null, ...tenantFilter },
      select: { id: true, hostname: true },
    });
    if (byIp) {
      return {
        outcome: "skipped_manually_edited",
        serverId: byIp.id,
        reason: `address already used by manually-managed server #${byIp.id} (${byIp.hostname}); link it by setting its provider + instance id if this is the same machine`,
      };
    }
  }

  // New instance, so the licence server cap applies. `createServer` is not used
  // here (this path owns its own tenant/provider-key bookkeeping), so the check
  // has to be made directly. Reported per instance instead of aborting the run:
  // the instances that map to existing rows still need to be updated, and the
  // run result is where an operator expects to read "why is this host missing".
  const cap = await getLicenseStatus();
  if (!cap.canAddServer) {
    return {
      outcome: "error",
      serverId: null,
      reason: `licence server limit reached (${cap.serverCount}/${cap.maxServers}); upgrade or remove hosts to import this instance`,
    };
  }

  const hostname = inst.name ?? `cloud-${inst.instanceId}`.slice(0, 255);
  const created = await prisma.server.create({
    data: {
      hostname,
      // A row without an address is still worth having (a stopped instance), but
      // `ip` is NOT NULL in the schema, so an unassigned instance records the
      // provider id as its placeholder rather than being skipped.
      ip: inst.address ?? `unassigned:${inst.instanceId}`.slice(0, 255),
      username: "unknown",
      passwordEnc: null,
      environment: "cloud",
      cloudProviderId: config.cloudProviderId,
      cloudProviderKey: inst.instanceId,
      cloudSyncManaged: true,
      createdBy: ctx.actorEmail ?? null,
      updatedByEmail: ctx.actorEmail ?? null,
      ...(mspOn ? { tenantId: config.tenantId } : {}),
      remark: desired.remark,
    },
    select: { id: true, hostname: true },
  });
  return { outcome: "created", serverId: created.id, reason: inst.address ? null : "provider reported no address" };
}

/**
 * Sync one config now. Creates exactly one CloudSyncRun row (plus per-instance
 * result rows) and is safe to call twice: the second run finds every server
 * unchanged.
 */
export async function runSync(
  configId: number,
  ctx: AuditCtx,
  opts: CloudCallOpts = {},
  trigger: "manual" | "scheduled" = "manual",
): Promise<{ runId: number; summary: SyncSummary; status: "succeeded" | "failed"; error: string | null }> {
  const config = await prisma.cloudSyncConfig.findUnique({ where: { id: configId }, select: configSelect });
  if (!config) throw notFound("Cloud sync config");
  if (!config.enabled && trigger === "scheduled") {
    throw conflict(`Sync config "${config.name}" is disabled`);
  }

  const lockName = `cloud:sync:${configId}`;
  if (!(await acquireJobLock(lockName, SYNC_LOCK_TTL_MS))) {
    throw conflict(`A sync of "${config.name}" is already running`);
  }

  const run = await prisma.cloudSyncRun.create({
    data: { configId, trigger, createdBy: ctx.actorEmail ?? null, status: "running" },
    select: { id: true },
  });

  const summary: SyncSummary = { totalInstances: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, absent: 0 };
  let status: "succeeded" | "failed" = "succeeded";
  let error: string | null = null;

  try {
    const adapter = getAdapter(config.provider);
    const cred = withEndpoint(unseal(config.credentialEnc), config.endpointOverride);
    const missing = missingKeys(cred, adapter.requiredCredentialKeys);
    if (config.credentialEnc === null || missing.length > 0) {
      throw new CloudApiError(
        "NO_CREDENTIAL",
        config.credentialEnc === null
          ? "No credential stored"
          : `Credential is missing required keys: ${missing.join(", ")}`,
        0,
      );
    }

    const providerName = config.cloudProvider?.name ?? null;
    const regions = Array.isArray(config.regions) ? (config.regions as unknown[]).filter((r): r is string => typeof r === "string") : [];
    const regionList = regions.length > 0 ? regions : [firstRegion(config.regions) ?? ""];

    const seen = new Map<string, CloudInstance>();
    for (const region of regionList) {
      for (const inst of await adapter.listInstances(cred, region || undefined, opts)) {
        // A duplicate id across regions is a provider bug or a mis-scoped
        // credential; first answer wins and the count stays honest.
        if (!seen.has(inst.instanceId)) seen.set(inst.instanceId, inst);
      }
    }
    summary.totalInstances = seen.size;

    for (const inst of seen.values()) {
      let decision: UpsertDecision;
      try {
        decision = await upsertInstance(
          { id: config.id, provider: config.provider, cloudProviderId: config.cloudProviderId, name: config.name, tenantId: config.tenantId },
          inst,
          providerName,
          ctx,
        );
      } catch (err) {
        decision = {
          outcome: "error",
          serverId: null,
          reason: err instanceof Error ? err.message.slice(0, 500) : "unknown error",
        };
      }
      if (decision.outcome === "created") summary.created += 1;
      else if (decision.outcome === "updated") summary.updated += 1;
      else if (decision.outcome === "unchanged") summary.unchanged += 1;
      else if (decision.outcome === "skipped_manually_edited") summary.skipped += 1;

      await prisma.cloudSyncResult.create({
        data: {
          runId: run.id,
          instanceId: inst.instanceId,
          name: inst.name,
          address: inst.address,
          outcome: decision.outcome,
          serverId: decision.serverId,
          reason: decision.reason,
        },
      });
    }

    // Instances this run did not see, compared against the PREVIOUS run's set.
    summary.absent = await markAbsent(config, run.id, seen, ctx);
  } catch (err) {
    status = "failed";
    error = err instanceof Error ? err.message.slice(0, 500) : "sync failed".slice(0, 500);
  } finally {
    await releaseJobLock(lockName).catch(() => undefined);
  }

  await prisma.cloudSyncRun.update({
    where: { id: run.id },
    data: {
      status,
      finishedAt: new Date(),
      error,
      totalInstances: summary.totalInstances,
      created: summary.created,
      updated: summary.updated,
      unchanged: summary.unchanged,
      skipped: summary.skipped,
      absent: summary.absent,
    },
  });
  await prisma.cloudSyncConfig.update({
    where: { id: configId },
    data: { lastRunAt: new Date(), lastRunStatus: status, lastRunSummary: { ...summary } },
  });

  await writeAuditDirect({
    ctx,
    category: "data",
    action: "cloud_sync.run",
    entity: "CloudSyncConfig",
    entityId: String(configId),
    after: {
      runId: run.id,
      configId,
      provider: config.provider,
      trigger,
      status,
      ...summary,
      ...(error ? { error } : {}),
    },
  });

  return { runId: run.id, summary, status, error };
}

/**
 * Report instances the previous run saw and this one does not.
 *
 * Only servers this config's provider created are considered, and no row is
 * changed or deleted — `absent` is a number in a summary plus, for the operator
 * who wants detail, an `absent` result row each.
 */
async function markAbsent(
  config: { id: number; cloudProviderId: number | null; provider: string },
  runId: number,
  seen: Map<string, CloudInstance>,
  ctx: AuditCtx,
): Promise<number> {
  if (config.cloudProviderId === null) return 0;
  const known = await prisma.server.findMany({
    where: {
      cloudProviderId: config.cloudProviderId,
      deletedAt: null,
      cloudProviderKey: { not: null },
      cloudSyncManaged: true,
    },
    select: { id: true, cloudProviderKey: true, hostname: true },
  });
  let absent = 0;
  for (const server of known) {
    const key = server.cloudProviderKey;
    if (!key || seen.has(key)) continue;
    absent += 1;
    await prisma.cloudSyncResult.create({
      data: {
        runId,
        instanceId: key,
        name: server.hostname,
        address: null,
        outcome: "absent",
        serverId: server.id,
        reason: "provider no longer lists this instance; server left in inventory (nothing was deleted)",
      },
    });
  }
  void ctx;
  return absent;
}

// ── run history ──────────────────────────────────────────────────────────────

function toRunDto(row: {
  id: number;
  configId: number;
  status: string;
  trigger: string;
  createdBy: string | null;
  totalInstances: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  absent: number;
  startedAt: Date;
  finishedAt: Date | null;
  error: string | null;
}): CloudSyncRunDto {
  return {
    id: row.id,
    configId: row.configId,
    status: row.status as CloudSyncRunDto["status"],
    trigger: row.trigger as CloudSyncRunDto["trigger"],
    createdBy: row.createdBy,
    totalInstances: row.totalInstances,
    created: row.created,
    updated: row.updated,
    unchanged: row.unchanged,
    skipped: row.skipped,
    absent: row.absent,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    error: row.error,
  };
}

export async function listRuns(
  limit: number,
  cursor: number | undefined,
  configId?: number,
  tenantId: number | null = null,
): Promise<CloudSyncRunListResponse> {
  const rows = await prisma.cloudSyncRun.findMany({
    where: {
      ...buildCursorWhere(cursor),
      ...(configId ? { configId } : {}),
      ...(tenantId !== null ? { config: { tenantId } } : {}),
    },
    orderBy: { id: "desc" },
    take: limit,
  });
  const items = rows.map(toRunDto);
  return { items, nextCursor: getNextCursor(items, limit) };
}

export async function getRun(id: number, tenantId: number | null = null): Promise<CloudSyncRunDto> {
  // CloudSyncRun has no tenantId column of its own; it belongs to its config.
  const row = await prisma.cloudSyncRun.findFirst({
    where: { id, ...(tenantId !== null ? { config: { tenantId } } : {}) },
  });
  if (!row) throw notFound("Cloud sync run");
  return toRunDto(row);
}

export async function listRunResults(
  runId: number,
  opts: { limit: number; cursor?: number; outcome?: string; tenantId?: number | null },
): Promise<CloudSyncResultListResponse> {
  const run = await prisma.cloudSyncRun.findFirst({
    where: { id: runId, ...(opts.tenantId != null ? { config: { tenantId: opts.tenantId } } : {}) },
    select: { id: true },
  });
  if (!run) throw notFound("Cloud sync run");
  const rows = await prisma.cloudSyncResult.findMany({
    where: { runId, ...buildCursorWhere(opts.cursor), ...(opts.outcome ? { outcome: opts.outcome } : {}) },
    orderBy: { id: "desc" },
    take: opts.limit,
  });
  const items: CloudSyncResultDto[] = rows.map((r) => ({
    id: r.id,
    instanceId: r.instanceId,
    name: r.name,
    address: r.address,
    outcome: r.outcome as CloudSyncOutcome,
    serverId: r.serverId,
    reason: r.reason,
  }));
  return { items, nextCursor: getNextCursor(items, opts.limit) };
}
