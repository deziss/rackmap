import type { ObjectStoreConfigDto, ObjectStoreTestResultDto } from "@inv/shared";
import { sseCombinationError } from "@inv/shared";
import type { ObjectStoreConfig } from "@prisma/client";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { validationError } from "../../lib/errors.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import { decryptPasswordWithVault, encryptPasswordWithVault } from "../vault.service.js";
import {
  ObjectStoreBlockedError,
  ObjectStoreDeniedError,
  ObjectStoreUnavailableError,
  assertPrunablePrefix,
  normalizePrefix,
  type ObjectStore,
} from "../../lib/object-store.js";
import { FsObjectStore } from "./fs-store.js";
import { S3ObjectStore, redactEndpoint } from "./s3.js";

/**
 * The singleton object-storage configuration, and the only place that turns a
 * stored row into a usable `ObjectStore`.
 *
 * Three rules this file exists to keep:
 *
 *  1. **The secret never leaves in plaintext.** It is vault-sealed with the same
 *     `encryptPasswordWithVault` a BMC password uses, the DTO is built field by
 *     field (no spreads, so a renamed or added column cannot leak by accident),
 *     and there is no reveal route anywhere in the feature. A DTO carries
 *     `hasSecret` and nothing else about the secret.
 *  2. **A usable store exists only for an enabled destination.** The same
 *     `enabled` flag gates shipping and retention, so disabling the destination
 *     cannot leave a retention job deleting from it.
 *  3. **A stored endpoint is not trusted because it is in the database.** Every
 *     use goes through the outbound guard again, so hand-editing the row in SQL
 *     cannot get a request past the OBJECTSTORE_* policy or point RackMap at
 *     cloud metadata.
 */

/** The singleton id. There is exactly one row, or none. */
const CONFIG_ID = 1;

/** Fields selected for anything that builds a store or renders the panel. */
const configSelect = {
  id: true,
  endpoint: true,
  region: true,
  bucket: true,
  pathStyle: true,
  prefix: true,
  accessKeyId: true,
  secretAccessKeyEnc: true,
  storageClass: true,
  serverSideEncryption: true,
  ssekmsKeyId: true,
  enabled: true,
  retentionDays: true,
  lastVerifiedAt: true,
  lastVerifyStatus: true,
  lastVerifyMessage: true,
  lastVerifyWritable: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type StoredObjectStoreConfig = ObjectStoreConfig;

export async function loadObjectStoreConfig(): Promise<StoredObjectStoreConfig | null> {
  return prisma.objectStoreConfig.findUnique({ where: { id: CONFIG_ID }, select: configSelect });
}

/** Retention age in days, falling back to the env default when the row leaves 0. */
export function effectiveRetentionDays(row: Pick<StoredObjectStoreConfig, "retentionDays"> | null): number {
  return row && row.retentionDays > 0 ? row.retentionDays : env.OBJECTSTORE_RETENTION_DAYS;
}

/**
 * Field by field, on purpose: `secretAccessKeyEnc` is not copied under any name,
 * so the DTO cannot leak the blob the way `{ ...row }` would.
 */
export function toObjectStoreDto(row: StoredObjectStoreConfig | null): ObjectStoreConfigDto {
  if (!row) {
    return {
      configured: false,
      enabled: false,
      endpoint: "",
      region: "",
      bucket: "",
      pathStyle: true,
      prefix: "backups",
      accessKeyId: "",
      hasSecret: false,
      storageClass: "",
      serverSideEncryption: "",
      ssekmsKeyId: "",
      retentionDays: 0,
      effectiveRetentionDays: env.OBJECTSTORE_RETENTION_DAYS,
      lastVerifiedAt: null,
      lastVerifyStatus: null,
      lastVerifyMessage: null,
      lastVerifyWritable: null,
      updatedAt: null,
    };
  }
  return {
    configured: true,
    enabled: row.enabled,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    pathStyle: row.pathStyle,
    prefix: row.prefix,
    accessKeyId: row.accessKeyId,
    hasSecret: row.secretAccessKeyEnc !== "",
    storageClass: row.storageClass,
    serverSideEncryption: row.serverSideEncryption,
    ssekmsKeyId: row.ssekmsKeyId,
    retentionDays: row.retentionDays,
    effectiveRetentionDays: effectiveRetentionDays(row),
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastVerifyStatus: (row.lastVerifyStatus as ObjectStoreConfigDto["lastVerifyStatus"]) ?? null,
    lastVerifyMessage: row.lastVerifyMessage,
    lastVerifyWritable: row.lastVerifyWritable,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface ObjectStoreConfigInputValues {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  prefix: string;
  accessKeyId: string;
  secretAccessKey?: string | undefined;
  storageClass: string;
  serverSideEncryption: string;
  ssekmsKeyId: string;
  retentionDays: number;
}

/**
 * Save the singleton.
 *
 * `secretAccessKey` is optional on an update and means "keep the stored one"
 * when absent, which is what lets the UI edit a bucket without re-typing a key.
 * A secret is REQUIRED when there is nothing to keep, and required in order to
 * ENABLE shipping — turning the feature on with no credential would install a
 * nightly job whose every run fails, which is a worse outcome than refusing the
 * save. Same reasoning for the prefix: enabling without one is refused because
 * the prefix is the only thing standing between retention and a whole bucket.
 *
 * The audit `after` payload carries non-secret values plus
 * `secretAccessKey: "[changed]"` — named, never valued.
 */
export async function saveObjectStoreConfig(
  input: ObjectStoreConfigInputValues,
  ctx: AuditCtx,
  sessionToken?: string,
): Promise<ObjectStoreConfigDto> {
  const existing = await loadObjectStoreConfig();

  const sseError = sseCombinationError(input);
  if (sseError) throw validationError(`serverSideEncryption: ${sseError}`);

  const prefix = normalizePrefix(input.prefix);
  if (input.enabled && prefix === "") {
    throw validationError(
      'prefix: shipping cannot be enabled without one. A dedicated prefix (e.g. "backups") is what stops retention from ever being able to address the whole bucket.',
    );
  }

  const keepExistingSecret = input.secretAccessKey === undefined || input.secretAccessKey === "";
  if (keepExistingSecret && (!existing || existing.secretAccessKeyEnc === "")) {
    throw validationError(
      existing
        ? "secretAccessKey: enter the secret access key again to save this configuration."
        : "secretAccessKey: a secret access key is required.",
    );
  }

  const secretAccessKeyEnc = keepExistingSecret
    ? existing!.secretAccessKeyEnc
    : encryptPasswordWithVault(input.secretAccessKey!, sessionToken);

  const data = {
    endpoint: input.endpoint,
    region: input.region,
    bucket: input.bucket,
    pathStyle: input.pathStyle,
    prefix,
    accessKeyId: input.accessKeyId,
    secretAccessKeyEnc,
    storageClass: input.storageClass,
    serverSideEncryption: input.serverSideEncryption,
    ssekmsKeyId: input.ssekmsKeyId,
    enabled: input.enabled,
    retentionDays: input.retentionDays,
  };

  const row = await prisma.objectStoreConfig.upsert({
    where: { id: CONFIG_ID },
    create: { id: CONFIG_ID, ...data },
    // Enabling/disabling and every endpoint change RESET the verification
    // evidence: a "verified OK" from before the change would be a claim about a
    // destination that no longer exists.
    update: { ...data, lastVerifiedAt: null, lastVerifyStatus: null, lastVerifyMessage: null, lastVerifyWritable: null },
    select: configSelect,
  });

  const before: Record<string, unknown> | null = existing
    ? {
        endpoint: existing.endpoint,
        region: existing.region,
        bucket: existing.bucket,
        pathStyle: existing.pathStyle,
        prefix: existing.prefix,
        accessKeyId: existing.accessKeyId,
        storageClass: existing.storageClass,
        serverSideEncryption: existing.serverSideEncryption,
        ssekmsKeyId: existing.ssekmsKeyId,
        enabled: existing.enabled,
        retentionDays: existing.retentionDays,
        hasSecret: existing.secretAccessKeyEnc !== "",
      }
    : null;
  const after: Record<string, unknown> = {
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    pathStyle: row.pathStyle,
    prefix: row.prefix,
    accessKeyId: row.accessKeyId,
    storageClass: row.storageClass,
    serverSideEncryption: row.serverSideEncryption,
    ssekmsKeyId: row.ssekmsKeyId,
    enabled: row.enabled,
    retentionDays: row.retentionDays,
    hasSecret: row.secretAccessKeyEnc !== "",
    ...(keepExistingSecret ? {} : { secretAccessKey: "[changed]" }),
  };

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "object_store.config_update",
    entity: "object_store",
    entityId: String(CONFIG_ID),
    before,
    after,
  });

  return toObjectStoreDto(row);
}

/** Thrown when a store is needed but the configuration cannot serve one. */
export class ObjectStoreNotConfiguredError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "ObjectStoreNotConfiguredError";
    this.code = code;
  }
}

/**
 * Build the configured `ObjectStore`, decrypting the secret for this call only.
 *
 * With no enabled S3 row it returns a `FsObjectStore` over BACKUP_DIR, so
 * calling code has ONE destination path to reason about and a bucket-less install
 * keeps working. That copy is off-volume in name only — it is the same disk — so
 * every row it produces records `storeKind: "fs"`, which is what stops the UI (or
 * an operator reading a restore runbook at 3am) from mistaking it for a second
 * copy. Shipping is skipped entirely when BACKUP_DIR is unset.
 */
export async function buildObjectStore(row?: StoredObjectStoreConfig | null): Promise<ObjectStore> {
  const cfg = row === undefined ? await loadObjectStoreConfig() : row;
  if (!cfg || !cfg.enabled) {
    if (!env.BACKUP_DIR) {
      throw new ObjectStoreNotConfiguredError(
        "Object storage is not configured. Set an endpoint and bucket under Settings → Object storage (or BACKUP_DIR for local-only backups).",
        "NOT_CONFIGURED",
      );
    }
    return new FsObjectStore({ dir: env.BACKUP_DIR });
  }

  let secretAccessKey: string;
  try {
    const decrypted = await decryptPasswordWithVault(cfg.secretAccessKeyEnc);
    if (!decrypted) throw new Error("decrypt returned nothing");
    secretAccessKey = decrypted;
  } catch (err) {
    const locked = /locked/i.test(err instanceof Error ? err.message : String(err));
    throw new ObjectStoreNotConfiguredError(
      locked
        ? "The credential vault is locked, so RackMap cannot read the object-storage secret. Unlock the vault and retry."
        : "The stored object-storage secret could not be decrypted. Re-enter it under Settings → Object storage.",
      locked ? "VAULT_LOCKED" : "CREDENTIAL_UNDECRYPTABLE",
    );
  }

  return new S3ObjectStore({
    endpoint: cfg.endpoint,
    region: cfg.region,
    bucket: cfg.bucket,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey,
    pathStyle: cfg.pathStyle,
    prefix: cfg.prefix,
    storageClass: cfg.storageClass || null,
    serverSideEncryption: cfg.serverSideEncryption || null,
    ssekmsKeyId: cfg.ssekmsKeyId || null,
  });
}

/** The probe object name used by "test connection". Fixed, dot-prefixed, inside the prefix. */
export const CONNECTION_PROBE_KEY = ".rackmap-connection-test";
export const CONNECTION_PROBE_BODY = "rackmap connection test";

/**
 * "Test connection", which answers three questions rather than one:
 *
 *  1. Can we reach the endpoint, and does it accept our signature? (a LIST)
 *  2. Can we actually WRITE there? (put → read back → delete a probe object)
 *  3. Would retention be permitted on this prefix? (the bucket-wipe guard)
 *
 * Question 2 is the reason this is not just a `HEAD bucket`. A read-only key, or
 * a bucket policy that allows `s3:ListBucket` but not `s3:PutObject`, looks
 * perfectly healthy to any client that only lists — and then the nightly upload
 * fails, at night, every night, silently. The probe is deleted in a `finally`, so
 * a failed test leaves nothing behind.
 *
 * The endpoint's error BODY is never returned or stored: those documents carry
 * request ids, account ids and ARNs an operator has no use for.
 */
export async function testObjectStoreConnection(
  ctx: AuditCtx,
  opts: { probe?: boolean } = {},
): Promise<ObjectStoreTestResultDto> {
  const checkedAt = new Date().toISOString();
  const row = await loadObjectStoreConfig();
  const wantProbe = opts.probe !== false;

  const finish = async (
    ok: boolean,
    status: ObjectStoreTestResultDto["status"],
    code: string,
    message: string,
    writable: boolean | null,
    tls: boolean,
    latencyMs: number | null,
  ): Promise<ObjectStoreTestResultDto> => {
    if (row) {
      await prisma.objectStoreConfig
        .update({
          where: { id: CONFIG_ID },
          data: {
            lastVerifiedAt: new Date(),
            lastVerifyStatus: status,
            lastVerifyMessage: message.slice(0, 500),
            lastVerifyWritable: writable,
          },
        })
        .catch(() => undefined);
    }
    await writeAuditDirect({
      ctx,
      category: "security",
      action: status === "blocked" ? "object_store.target_blocked" : "object_store.test",
      entity: "object_store",
      entityId: String(CONFIG_ID),
      after: {
        ok,
        status,
        code,
        writable,
        tls,
        latencyMs,
        // Host + bucket + prefix only. Never the access key id, and no endpoint
        // userinfo: redactEndpoint drops any path/credentials it can parse.
        ...(row ? { bucket: row.bucket, endpoint: redactEndpoint(row.endpoint), prefix: row.prefix } : {}),
        message: message.slice(0, 500),
      },
    });
    return { ok, status, code, message, writable, tls, latencyMs, checkedAt };
  };

  if (!row) {
    return finish(false, "failed", "NOT_CONFIGURED", "No object storage is configured yet.", null, false, null);
  }
  const tls = /^https:/i.test(row.endpoint);

  let store: ObjectStore;
  try {
    store = await buildObjectStore(row);
  } catch (err) {
    const code = err instanceof ObjectStoreNotConfiguredError ? err.code : "BUILD_FAILED";
    return finish(false, "failed", code, messageFor(err, "Object storage could not be initialised."), null, tls, null);
  }

  // A filesystem "store" means no bucket is configured. That is a valid state and
  // not a connection, so it is reported as unconfigured rather than as a pass —
  // a green tick next to a local directory would be the exact lie this feature
  // must not tell.
  if (store.kind !== "s3") {
    return finish(false, "failed", "NOT_CONFIGURED", "No S3 endpoint is enabled; only the local backup directory is in use.", null, false, null);
  }

  const started = Date.now();
  try {
    // 1. Reachable + signature accepted + bucket exists + ListBucket allowed.
    await store.list(undefined, { limit: 1 });
  } catch (err) {
    const latencyMs = Date.now() - started;
    if (err instanceof ObjectStoreBlockedError) {
      return finish(false, "blocked", "OUTBOUND_BLOCKED", blockedMessage(err, row.endpoint), null, tls, latencyMs);
    }
    return finish(false, "failed", codeFor(err), messageFor(err, "Object storage could not be reached."), null, tls, latencyMs);
  }

  let writable: boolean | null = null;
  if (wantProbe) {
    try {
      // 2. Write, read back, delete. Failure here predicts the nightly failure.
      await store.put(CONNECTION_PROBE_KEY, Buffer.from(CONNECTION_PROBE_BODY, "utf8"), { contentType: "text/plain" });
      const back = await store.get(CONNECTION_PROBE_KEY);
      writable = back.toString("utf8") === CONNECTION_PROBE_BODY;
    } catch (err) {
      const latencyMs = Date.now() - started;
      if (err instanceof ObjectStoreBlockedError) {
        return finish(false, "blocked", "OUTBOUND_BLOCKED", blockedMessage(err, row.endpoint), null, tls, latencyMs);
      }
      return finish(
        false,
        "failed",
        "NOT_WRITABLE",
        `The bucket is reachable and readable, but RackMap could not write its probe object: ${messageFor(err, "the write was refused")}. Check that the bucket policy allows s3:PutObject${row.prefix ? ` on ${row.prefix}/*` : ""}.`,
        false,
        tls,
        latencyMs,
      );
    } finally {
      // Runs on the success path too, and on read-back failure: a test that
      // litters the bucket would be a feature pretending to be read-only.
      await store.remove(CONNECTION_PROBE_KEY).catch(() => undefined);
    }
  }

  // 3. Would retention be permitted here? A destination that passes 1+2 but whose
  //    prefix would be refused is worth saying now, not on the first prune run.
  const prefixProblem = prefixGuardMessage(store.prefix);

  const latencyMs = Date.now() - started;
  const message = tls
    ? `Reachable over TLS in ${latencyMs} ms; ${writable ? "writable" : "read-only"}.${prefixProblem ? ` WARNING: ${prefixProblem}` : ""}`
    : `Reachable in ${latencyMs} ms over PLAINTEXT; ${writable ? "writable" : "read-only"}. The database dump holds every credential RackMap stores (sealed, still) — prefer https, or a bucket you physically control.${prefixProblem ? ` WARNING: ${prefixProblem}` : ""}`;
  return finish(true, "ok", writable === false ? "OK_READ_ONLY" : "OK", message, writable, tls, latencyMs);
}

/** null when the prefix is prunable; the guard's own sentence when it is not. */
export function prefixGuardMessage(prefix: string): string | null {
  try {
    assertPrunablePrefix(prefix);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "the configured prefix is not safe to prune";
  }
}

/** Map a seam error onto a short, displayable, loggable code. */
export function codeFor(err: unknown): string {
  if (err instanceof ObjectStoreDeniedError) return "DENIED";
  if (err instanceof ObjectStoreUnavailableError) return "UNAVAILABLE";
  if (err instanceof ObjectStoreBlockedError) return "OUTBOUND_BLOCKED";
  return "ERROR";
}

/**
 * One operator-facing sentence. The seam messages are already written for humans
 * and never contain the secret, so they are passed through (length-capped)
 * instead of being re-wrapped into something vaguer.
 */
export function messageFor(err: unknown, fallback: string): string {
  const m = err instanceof Error ? err.message.trim() : String(err).trim();
  return (m || fallback).slice(0, 500);
}

/** Turn a guard refusal into the sentence an operator can act on. */
function blockedMessage(err: Error, endpoint: string): string {
  return `RackMap's outbound policy refuses this endpoint (${redactEndpoint(endpoint)}): ${err.message}`;
}

export { CONFIG_ID as OBJECT_STORE_CONFIG_ID };
