import fs from "node:fs/promises";
import path from "node:path";
import type { RemoteBackupDto, RetentionPruneResultDto } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import {
  ObjectStorePrefixError,
  assertPrunablePrefix,
  normalizePrefix,
  unscopeKey,
  type ObjectInfo,
  type ObjectStore,
} from "../../lib/object-store.js";
import { withJobLock } from "../job-lock.service.js";
import {
  OBJECT_STORE_CONFIG_ID,
  ObjectStoreNotConfiguredError,
  buildObjectStore,
  codeFor,
  effectiveRetentionDays,
  loadObjectStoreConfig,
  messageFor,
  prefixGuardMessage,
  type StoredObjectStoreConfig,
} from "./config.service.js";

/**
 * Copying local dumps off the RackMap volume, and pruning what has expired.
 *
 * ── The claim this file is responsible for ───────────────────────────────────
 * The product sentence being earned here is "there is a copy of the database that
 * does not live on the same disk as the database". Two rules make that sentence
 * true rather than aspirational:
 *
 *  1. **A copy is `verified` only after a fresh read-back agrees.** `put()`
 *     returning 200 means the endpoint accepted bytes; it does not mean the object
 *     that exists now is the object we sent. So every successful upload is
 *     followed by a fresh `head()` and a size comparison (plus the ETag when the
 *     store supplied one). Anything less than agreement is recorded as `failed`
 *     with the mismatch spelled out. There is no code path that writes
 *     `verified` without having checked.
 *  2. **A failed or unverified upload never counts.** The rows are what the panel
 *     and /health read, so an operator sees "1 verified copy" and not "we tried".
 *     A record of the FAILURE is still kept — an unexplained gap in the shipping
 *     history is what an operator later Mistakes for a holiday.
 *
 * Checksums: `x-amz-content-sha256` carries the real SHA-256 of every body on
 * EVERY request, so the endpoint itself rejects a body that differs from what was
 * signed — corruption in transit is refused by the protocol, not detected after
 * the fact. An ETag comparison on top of that is only meaningful for
 * single-part uploads (a multipart ETag is a composite, not an MD5 of the body),
 * which is why size is the invariant and the ETag is the bonus.
 *
 * ── What is NOT shipped ─────────────────────────────────────────────────────
 * Database dumps only. Recorded terminal sessions are the most sensitive bytes
 * RackMap holds and the least useful off-volume; report artifacts are regenerable
 * from the database that is already being copied. Neither is uploaded.
 */

/** Actor for rows written by the scheduler, which has no request user. */
const SYSTEM_CTX: AuditCtx = { actorId: null, actorEmail: "system" };

/** Lock name for the shipping pass, so N replicas do not ship the same dump N times. */
const SHIP_LOCK = "object-store:ship";
/** Long: a first pass over an existing BACKUP_DIR can upload many files. */
const SHIP_LOCK_TTL_MS = 30 * 60 * 1000;
/** Lock name for retention. Its own lease: pruning must not overlap a shipping pass. */
const PRUNE_LOCK = "object-store:retention";
const PRUNE_LOCK_TTL_MS = 10 * 60 * 1000;

/** Ceiling on objects examined per prune run, so a huge bucket cannot run away. */
const PRUNE_SCAN_CAP = 1000;
/** Default ceiling on deletions per run. A misread age should cost a few objects, not a bucket. */
export const PRUNE_DEFAULT_MAX_DELETES = 50;
/** Never prune anything younger than this, whatever the configured age says. */
export const PRUNE_MIN_AGE_DAYS_FLOOR = 1;

export interface ShipOutcome {
  attempted: number;
  verified: number;
  failed: number;
  /** True when no S3 destination is enabled; nothing was attempted, and that is not a failure. */
  skipped: string | null;
  details: Array<{ fileName: string; ok: boolean; bytes: number; note: string }>;
}

function isDumpName(name: string): boolean {
  return /^rackmap-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.dump$/.test(name);
}

/**
 * Ship the dumps in BACKUP_DIR that have no verified copy yet.
 *
 * Called after the nightly rotate. It is deliberately INCREMENTAL and idempotent:
 * the first run on an install that already has 30 dumps ships all 30 (bounded by
 * the per-file size ceiling), and every later run ships one. Files are listed from
 * disk, which is the authority on what exists, and matched against
 * `backup_object_copy` for what is already off-volume.
 */
export async function shipLocalBackups(
  opts: { now?: Date; onlyFiles?: string[]; cfg?: StoredObjectStoreConfig | null; ctx?: AuditCtx } = {},
): Promise<ShipOutcome> {
  const now = opts.now ?? new Date();
  const cfg = opts.cfg === undefined ? await loadObjectStoreConfig() : opts.cfg;

  if (!cfg || !cfg.enabled) {
    return { attempted: 0, verified: 0, failed: 0, skipped: "object storage is not enabled", details: [] };
  }
  if (!env.BACKUP_DIR) {
    return { attempted: 0, verified: 0, failed: 0, skipped: "BACKUP_DIR is not set, so there are no local dumps", details: [] };
  }

  let store: ObjectStore;
  try {
    store = await buildObjectStore(cfg);
  } catch (err) {
    return { attempted: 0, verified: 0, failed: 0, skipped: messageFor(err, "object storage could not be initialised"), details: [] };
  }
  // `fs` here would mean "no bucket", i.e. a second copy on the SAME disk. That is
  // not shipping, and recording it as a copy would be a lie with a timestamp.
  if (store.kind === "fs") {
    return { attempted: 0, verified: 0, failed: 0, skipped: "no S3 destination is enabled (a local directory is not an off-volume copy)", details: [] };
  }

  const dir = env.BACKUP_DIR;
  let names: string[];
  try {
    names = opts.onlyFiles ?? (await fs.readdir(dir)).filter(isDumpName).sort();
  } catch (err) {
    return { attempted: 0, verified: 0, failed: 0, skipped: `BACKUP_DIR could not be listed (${(err as NodeJS.ErrnoException).code ?? "error"})`, details: [] };
  }

  const known = await prisma.backupObjectCopy.findMany({
    where: { fileName: { in: names } },
    select: { fileName: true, status: true },
  });
  // Only a VERIFIED copy is a reason to skip. A previous failure is retried —
  // that is the whole point of a nightly retry, and the row is updated in place
  // because `fileName` is unique (one dump, one record, current truth).
  const verified = new Set(known.filter((k) => k.status === "verified").map((k) => k.fileName));

  const out: ShipOutcome = { attempted: 0, verified: 0, failed: 0, skipped: null, details: [] };
  const maxUploadBytes = env.OBJECTSTORE_MAX_UPLOAD_MB * 1024 * 1024;

  for (const fileName of names) {
    if (verified.has(fileName)) continue;
    out.attempted++;
    const localPath = path.join(dir, fileName);

    let bytes = 0;
    try {
      const st = await fs.stat(localPath);
      if (!st.isFile()) throw new Error("not a regular file");
      bytes = st.size;
    } catch (err) {
      out.failed++;
      const note = messageFor(err, "the local dump could not be read");
      await recordFailure(fileName, fileName, store, 0, null, `local file unreadable: ${note}`);
      out.details.push({ fileName, ok: false, bytes: 0, note });
      continue;
    }

    // Buffered, so bounded. Refusing is a reported outcome, not a silent skip.
    if (bytes > maxUploadBytes) {
      out.failed++;
      const note =
        `dump is ${(bytes / 1024 / 1024).toFixed(1)} MB, above the OBJECTSTORE_MAX_UPLOAD_MB ceiling ` +
        `(${env.OBJECTSTORE_MAX_UPLOAD_MB} MB), so RackMap refused to buffer it in memory. ` +
        "See docs/deployment.md for uploading a large dump with an external client.";
      await recordFailure(fileName, fileName, store, bytes, null, note);
      out.details.push({ fileName, ok: false, bytes, note });
      continue;
    }

    try {
      const buf = await fs.readFile(localPath);
      if (buf.length !== bytes) throw new Error(`file changed while being read (${buf.length} != ${bytes})`);

      const putRes = await store.put(fileName, buf, { contentType: "application/octet-stream" });

      // Recorded as `uploaded` — explicitly NOT verified — the moment the endpoint
      // accepts it, before the check below. If the process dies in between, the
      // honest state is visible ("we wrote it, nobody confirmed it") instead of a
      // silent gap that the next pass would just retry without trace.
      await upsertCopyRow(cfg, store, fileName, {
        key: storageKeyFor(store, fileName),
        bytes,
        etag: putRes.etag,
        status: "uploaded",
        verifyNote: null,
        error: null,
        verifiedAt: null,
      });

      // ── VERIFY. A 2xx alone is not evidence the object is right. ──
      const head = await store.head(fileName);
      if (!head) throw new Error("the endpoint accepted the upload but reports the object does not exist");
      if (head.bytes !== bytes) {
        throw new Error(`size mismatch after upload: sent ${bytes} bytes, the endpoint reports ${head.bytes}`);
      }
      const etagComparable = Boolean(putRes.etag && head.etag && !putRes.etag.includes("-") && !head.etag.includes("-"));
      if (etagComparable && putRes.etag !== head.etag) {
        throw new Error(`etag changed between the upload response and a fresh HEAD (${putRes.etag} -> ${head.etag})`);
      }

      const verifyNote =
        `HEAD confirmed ${head.bytes} bytes${etagComparable ? ` and matching etag ${head.etag}` : putRes.etag?.includes("-") ? " (etag is a multipart composite, so size is the check)" : ""}`;

      await upsertCopyRow(cfg, store, fileName, {
        // `head.key` is the CALLER-relative key (the seam is prefix-bound), while
        // this column stores the FULL storage key — the schema's comment says a
        // restore must be able to read it back after a prefix rename. Taking
        // head.key here would record a key that does not exist in the bucket.
        key: head.key === fileName ? storageKeyFor(store, fileName) : head.key,
        bytes,
        etag: head.etag,
        status: "verified",
        verifyNote,
        error: null,
        verifiedAt: new Date(),
      });
      out.verified++;
      out.details.push({ fileName, ok: true, bytes, note: verifyNote });
    } catch (err) {
      out.failed++;
      const note = messageFor(err, "upload failed");
      await recordFailure(fileName, fileName, store, bytes, null, note);
      out.details.push({ fileName, ok: false, bytes, note });
    }
  }

  await writeAuditDirect({
    // A scheduled pass has no user; ctx defaults to "system" so the row always
    // has an honest actor rather than a null that looks like a bug.
    ctx: opts.ctx ?? SYSTEM_CTX,
    category: "security",
    action: "object_store.backup_copy",
    entity: "object_store",
    entityId: String(cfg.id),
    after: {
      attempted: out.attempted,
      verified: out.verified,
      failed: out.failed,
      store: store.label,
      at: now.toISOString(),
      // Only names and outcomes; no keys with prefixes beyond what the label shows.
      files: out.details.map((d) => ({ f: d.fileName, ok: d.ok, b: d.bytes })),
    },
  });

  return out;
}

/** The storage key, for rows written before a HEAD has told us the authoritative one. */
function storageKeyFor(store: ObjectStore, fileName: string): string {
  return [normalizePrefix(store.prefix), fileName].filter(Boolean).join("/");
}

/**
 * One place that writes `backup_object_copy`, so no call site can invent a status.
 * `verifiedAt` is set by exactly one caller — the one that just checked.
 */
async function upsertCopyRow(
  cfg: { id: number },
  store: ObjectStore,
  fileName: string,
  data: { key: string; bytes: number; etag: string | null; status: string; verifyNote: string | null; error: string | null; verifiedAt: Date | null },
): Promise<void> {
  await prisma.backupObjectCopy
    .upsert({
      where: { fileName },
      create: { configId: cfg.id, fileName, storeKind: store.kind, storeLabel: store.label, remoteDeletedAt: null, ...data },
      update: {
        configId: cfg.id,
        storeKind: store.kind,
        storeLabel: store.label,
        remoteDeletedAt: null,
        ...data,
      },
    })
    .catch(() => undefined);
}

/** Write/update a `failed` copy row. Never called on a verified path. */
async function recordFailure(
  fileName: string,
  keyHint: string,
  store: ObjectStore,
  bytes: number,
  etag: string | null,
  error: string,
): Promise<void> {
  const cfg = await loadObjectStoreConfig();
  const key = cfg && store.kind === "s3" ? [normalizePrefix(cfg.prefix), keyHint].filter(Boolean).join("/") : keyHint;
  const data = {
    storeKind: store.kind,
    storeLabel: store.label,
    bytes,
    etag,
    status: "failed",
    verifyNote: null,
    error: error.slice(0, 500),
    verifiedAt: null,
    key,
  };
  await prisma.backupObjectCopy
    .upsert({
      where: { fileName },
      create: {
        configId: cfg?.id ?? null,
        fileName,
        // `configId` null when the row was deleted; the history still says what happened.
        ...data,
      },
      update: data,
    })
    .catch(() => undefined);
}

/* ───────────────────────────── listing / restore ──────────────────────────── */

/**
 * What is actually in the bucket, joined with what RackMap remembers about it.
 *
 * The bucket is the authority on existence (an operator may have uploaded dumps
 * by hand, or deleted some); the database row is the authority on whether WE
 * verified a copy. Both are shown, and a bucket object with no row is shown as
 * `copy: null` rather than hidden — a restore operator needs to see everything
 * that could be restored, including what a previous install put there.
 *
 * `sizeMatches` is a FRESH check per call: `null` when we have no record to
 * compare against, so "unverified" is never rendered as "wrong".
 */
export async function listRemoteBackups(opts: { limit?: number } = {}): Promise<RemoteBackupDto[]> {
  const cfg = await loadObjectStoreConfig();
  if (!cfg || !cfg.enabled) return [];
  const store = await buildObjectStore(cfg);
  if (store.kind === "fs") return [];

  const objects: ObjectInfo[] = await store.list("", { limit: Math.min(opts.limit ?? 200, 1000) });
  const fileNames = objects.map((o) => o.key).filter(isDumpName);
  const rows = fileNames.length
    ? await prisma.backupObjectCopy.findMany({
        where: { fileName: { in: fileNames } },
        select: { fileName: true, status: true, verifiedAt: true, bytes: true },
      })
    : [];
  const byName = new Map(rows.map((r) => [r.fileName, r]));

  return objects
    .filter((o) => o.key.endsWith(".dump"))
    .map((o) => {
      const row = byName.get(o.key) ?? null;
      return {
        key: [normalizePrefix(store.prefix), o.key].filter(Boolean).join("/"),
        fileName: o.key,
        bytes: o.bytes,
        etag: o.etag,
        lastModified: o.lastModified,
        copy: row
          ? {
              status: row.status,
              verifiedAt: row.verifiedAt?.toISOString() ?? null,
              sizeMatches: row.bytes === o.bytes,
            }
          : null,
      };
    });
}

/**
 * Stream-free download of one remote dump, bounded by OBJECTSTORE_MAX_DOWNLOAD_MB.
 *
 * The seam already refuses an oversized body rather than truncating it, so a
 * download is either complete or an error — never a partial dump that looks
 * restorable. This is the route a restore actually uses, which is why it exists
 * even though `pg_restore` from an external client is usually the better tool.
 */
export async function downloadRemoteBackup(fileName: string): Promise<{ buffer: Buffer; bytes: number; key: string }> {
  const cfg = await loadObjectStoreConfig();
  if (!cfg || !cfg.enabled) {
    throw new ObjectStoreNotConfiguredError(
      "Object storage is not enabled, so there are no remote backups to download.",
      "NOT_CONFIGURED",
    );
  }
  if (!isDumpName(fileName)) {
    throw new ObjectStorePrefixError("Only a RackMap database dump (rackmap-<timestamp>.dump) can be downloaded here.");
  }
  const store = await buildObjectStore(cfg);
  const buffer = await store.get(fileName);
  return { buffer, bytes: buffer.length, key: [normalizePrefix(store.prefix), fileName].filter(Boolean).join("/") };
}

/* ─────────────────────────────── retention ────────────────────────────────── */

export interface PruneArgs {
  dryRun: boolean;
  olderThanDays?: number;
  maxDeletes?: number;
}

/**
 * Delete remote objects older than the configured age, INSIDE the configured
 * prefix, after a dry run has been possible.
 *
 * The guard order is the point. Each step can stop the whole run, and each one is
 * a different mistake:
 *
 *  1. A destination that is not enabled cannot be pruned — disabling shipping must
 *     not leave a deleter behind.
 *  2. `assertPrunablePrefix` refuses an empty, placeholder or odd prefix. This is
 *     the anti-bucket-wipe guard and it reads the CONFIGURED prefix, never an
 *     argument from the caller: "prune everything older than N days" on a shared
 *     bucket with no prefix is a bucket wipe, and a bug in this feature must not
 *     be able to reach a customer's other data.
 *  3. The age has a floor (PRUNE_MIN_AGE_DAYS_FLOOR), so a typo of `0` days cannot
 *     delete today's objects.
 *  4. The store's own `list()` re-checks containment for both prefixes (see
 *     S3ObjectStore.list), so an over-eager server cannot widen the set.
 *  5. At most `maxDeletes` objects go, newest guard first: a misread configuration
 *     costs a handful of objects and an audit row, not a bucket.
 *  6. Objects with NO last-modified timestamp are never deleted. No timestamp
 *     means no age claim, and "unknown" must never be interpreted as "old".
 *
 * Dry run is the DEFAULT so an operator's first action is the safe one; deleting
 * needs `dryRun: false` explicitly, plus `objectStore:prune` (admin only) at the
 * route. A run always writes one audit row, including the refused ones.
 */
export async function pruneRemoteBackups(
  args: PruneArgs,
  ctx: AuditCtx,
): Promise<RetentionPruneResultDto> {
  const empty: RetentionPruneResultDto = {
    dryRun: args.dryRun,
    prefix: "",
    olderThan: new Date().toISOString(),
    candidates: [],
    deleted: [],
    failed: [],
    refused: null,
  };

  const cfg = await loadObjectStoreConfig();
  if (!cfg || !cfg.enabled) {
    const refused = "Object storage is not enabled, so nothing is pruned.";
    await refuse(ctx, refused, args.dryRun);
    return { ...empty, refused };
  }

  const prefixProblem = prefixGuardMessage(cfg.prefix);
  if (prefixProblem) {
    const refused = `Retention refused: ${prefixProblem}`;
    await refuse(ctx, refused, args.dryRun);
    return { ...empty, refused };
  }
  const prefix = assertPrunablePrefix(cfg.prefix);

  const requestedDays = args.olderThanDays ?? effectiveRetentionDays(cfg);
  const days = Math.max(PRUNE_MIN_AGE_DAYS_FLOOR, requestedDays);
  const cutoff = new Date(Date.now() - days * 86_400_000);
  const maxDeletes = Math.max(1, Math.min(args.maxDeletes ?? PRUNE_DEFAULT_MAX_DELETES, 1000));

  let store: ObjectStore;
  try {
    store = await buildObjectStore(cfg);
  } catch (err) {
    const refused = `Retention refused: ${messageFor(err, "object storage could not be initialised")}`;
    await refuse(ctx, refused, args.dryRun, prefix);
    return { ...empty, prefix, olderThan: cutoff.toISOString(), refused };
  }

  const scoped = (key: string) => [prefix, key].filter(Boolean).join("/");
  let objects: ObjectInfo[];
  try {
    objects = await store.list(undefined, { olderThan: cutoff, limit: PRUNE_SCAN_CAP });
  } catch (err) {
    const refused = `Retention refused: the listing failed (${messageFor(err, "no listing")}). Nothing was deleted.`;
    await refuse(ctx, refused, args.dryRun, prefix, cutoff);
    return { ...empty, prefix, olderThan: cutoff.toISOString(), refused };
  }

  // Belt and braces: nothing outside the prefix, whatever the store reported.
  const inScope = objects
    .filter((o) => {
      const rel = unscopeKey(prefix, scoped(o.key));
      return rel !== null && rel === o.key;
    })
    .filter((o) => o.lastModified !== null);

  const candidates = inScope.map((o) => ({ key: scoped(o.key), bytes: o.bytes, lastModified: o.lastModified }));
  const toDelete = inScope.slice(0, maxDeletes);

  const result: RetentionPruneResultDto = {
    dryRun: args.dryRun,
    prefix,
    olderThan: cutoff.toISOString(),
    candidates,
    deleted: [],
    failed: [],
    refused:
      !args.dryRun && inScope.length > maxDeletes
        ? `Only ${maxDeletes} of ${inScope.length} eligible objects were deleted in this run (maxDeletes). Raise maxDeletes or run again.`
        : null,
  };

  if (!args.dryRun) {
    for (const o of toDelete) {
      try {
        await store.remove(o.key);
        result.deleted.push(scoped(o.key));
        await prisma.backupObjectCopy
          .updateMany({ where: { fileName: o.key }, data: { remoteDeletedAt: new Date() } })
          .catch(() => undefined);
      } catch (err) {
        result.failed.push({ key: scoped(o.key), reason: messageFor(err, "delete failed") });
      }
    }
  }

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "object_store.retention_prune",
    entity: "object_store",
    entityId: String(cfg.id),
    after: {
      dryRun: args.dryRun,
      prefix,
      olderThanDays: days,
      configuredDays: requestedDays,
      effectiveFloorApplied: days !== requestedDays,
      cutoff: cutoff.toISOString(),
      store: store.label,
      examined: inScope.length,
      candidates: candidates.length,
      deleted: result.deleted,
      failed: result.failed.length,
      bytesReclaimed: inScope
        .filter((o) => result.deleted.includes(scoped(o.key)))
        .reduce((sum, o) => sum + o.bytes, 0),
      ...(result.refused ? { note: result.refused } : {}),
    },
  });

  return result;
}

/** One audit row for a refused run, so a no-op is a record, not silence. */
async function refuse(
  ctx: AuditCtx,
  reason: string,
  dryRun: boolean,
  prefix = "",
  cutoff = new Date(),
): Promise<void> {
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "object_store.retention_refused",
    entity: "object_store",
    entityId: String(OBJECT_STORE_CONFIG_ID),
    after: { reason, dryRun, prefix, cutoff: cutoff.toISOString() },
  });
}

/**
 * The nightly pass: ship, then (optionally) prune — one lease each, so replicas do
 * not double-upload or double-delete. Prune is NEVER part of this pass by default:
 * deleting remote objects is a separate decision an operator schedules or triggers
 * explicitly, and a bug in retention must not get to run on a timer the first week.
 */
export async function runShippingPass(
  ctx: AuditCtx = SYSTEM_CTX,
  opts: { holdLease?: boolean } = {},
): Promise<ShipOutcome> {
  // `holdLease` is for the SCHEDULED pass: every replica's nightly backup finishes
  // within the same minute, and a lease released the instant the first one finished
  // would be picked up by the next, shipping the same dump twice. A user pressing
  // "ship now" must NOT hold the lease for 30 minutes — a second click after a
  // failure would then be answered with "another instance is shipping", which is a
  // lie about the operator's own browser. That caller releases on return.
  const res = await withJobLock(SHIP_LOCK, SHIP_LOCK_TTL_MS, () => shipLocalBackups({ ctx }), {
    holdUntilExpiry: opts.holdLease === true,
  });
  if (!res.acquired) {
    return {
      attempted: 0,
      verified: 0,
      failed: 0,
      skipped: "another shipping pass is running (this one did not start; nothing was read or sent)",
      details: [],
    };
  }
  return res.result;
}

/** Retention behind its own lease, for the route and for an explicit schedule. */
export async function runRetentionPass(args: PruneArgs, ctx: AuditCtx): Promise<RetentionPruneResultDto> {
  const res = await withJobLock(PRUNE_LOCK, PRUNE_LOCK_TTL_MS, () => pruneRemoteBackups(args, ctx));
  if (!res.acquired) {
    return {
      dryRun: args.dryRun,
      prefix: "",
      olderThan: new Date().toISOString(),
      candidates: [],
      deleted: [],
      failed: [],
      refused: "another retention run holds the lock; nothing was examined or deleted",
    };
  }
  return res.result;
}

/** Copy rows for the panel, newest first. Never exposes keys with credentials. */
export async function listCopyRecords(take = 50): Promise<
  Array<{
    fileName: string;
    key: string;
    storeKind: string;
    storeLabel: string;
    bytes: number;
    status: string;
    error: string | null;
    verifiedAt: string | null;
    createdAt: string;
    remoteDeletedAt: string | null;
  }>
> {
  const rows = await prisma.backupObjectCopy.findMany({
    orderBy: { createdAt: "desc" },
    take: Math.min(take, 200),
    select: {
      fileName: true,
      key: true,
      storeKind: true,
      storeLabel: true,
      bytes: true,
      status: true,
      error: true,
      verifiedAt: true,
      createdAt: true,
      remoteDeletedAt: true,
    },
  });
  return rows.map((r) => ({
    fileName: r.fileName,
    key: r.key,
    storeKind: r.storeKind,
    storeLabel: r.storeLabel,
    bytes: r.bytes,
    status: r.status,
    error: r.error,
    verifiedAt: r.verifiedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    remoteDeletedAt: r.remoteDeletedAt?.toISOString() ?? null,
  }));
}

/**
 * Compact, credential-free shipping summary. Goes into /health/ready output and
 * the panel: an operator must be able to see "backups are not leaving the box"
 * without opening the settings page.
 *
 * `offVolumeCopies` counts VERIFIED copies only. A failed attempt is counted
 * separately as `failed`, because "0 verified, 7 failed" is a different (and far
 * more urgent) message than "0 verified, 0 failed".
 */
export async function shippingSummary(): Promise<ShippingSummary> {
  const cfg = await loadObjectStoreConfig();
  const since = new Date(Date.now() - 7 * 86_400_000);
  const rows = await prisma.backupObjectCopy.groupBy({
    by: ["status"],
    where: { createdAt: { gte: since } },
    _count: { _all: true },
  });
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.status] = r._count._all;

  const last = await prisma.backupObjectCopy.findFirst({
    where: { status: "verified" },
    orderBy: { verifiedAt: "desc" },
    select: { fileName: true, verifiedAt: true, storeKind: true, storeLabel: true, bytes: true },
  });

  return {
    configured: Boolean(cfg),
    enabled: Boolean(cfg?.enabled),
    storeKind: cfg?.enabled ? "s3" : null,
    verifiedLast7d: counts["verified"] ?? 0,
    failedLast7d: counts["failed"] ?? 0,
    unverifiedLast7d: counts["uploaded"] ?? 0,
    lastVerifiedCopyAt: last?.verifiedAt?.toISOString() ?? null,
    lastVerifiedFile: last?.fileName ?? null,
  };
}

export interface ShippingSummary {
  configured: boolean;
  enabled: boolean;
  storeKind: "s3" | null;
  verifiedLast7d: number;
  failedLast7d: number;
  /** Copies written but not confirmed. Should be transient; non-zero means a crashed run. */
  unverifiedLast7d: number;
  lastVerifiedCopyAt: string | null;
  lastVerifiedFile: string | null;
}

/** The dump-name rule, exposed for tests and the route's validation message. */
export { isDumpName as isRackmapDumpName };
