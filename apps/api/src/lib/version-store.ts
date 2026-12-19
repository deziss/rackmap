/**
 * T5-FM-EDIT: the version-store seam — WHERE version blobs live.
 *
 * `lib/file-blobs.ts` is the local content-addressed store (disk, O_EXCL,
 * 0400, read-time sha256 verification). This module is the ONLY thing the
 * version services import, and it dispatches on `FILES_VERSION_STORE`:
 *
 * `local` (DEFAULT) → the existing disk store, UNTOUCHED: every local call is
 *                     delegated to `file-blobs.js` (loaded lazily), so nothing
 *                     about today's behaviour changes when this variable is
 *                     unset.
 * `s3`              → the same objects in a self-hosted S3-compatible endpoint
 *                     (RustFS, MinIO, Ceph RGW) through `S3ObjectStore`
 *                     (services/object-store/s3.ts): hand-rolled SigV4, the
 *                     `objectstore` SSRF rule, no AWS SDK.
 *
 * ── The contract this file exists to keep ───────────────────────────────────
 *
 *  1. **Content addressing and integrity are not configurable.** A blob is
 *     still addressed by sha256 of its bytes, and every read re-hashes what it
 *     got and raises `BlobIntegrityError` on a mismatch. An operator choosing
 *     `s3` chooses a different medium, not a weaker guarantee — that is why
 *     `readBlob` (not the caller) owns verification here exactly as it does on
 *     disk, and why a wrong byte from the endpoint is corruption, never a
 *     "version" served to the editor or a diff.
 *  2. **The shapes stay identical.** `{hash, bytes, deduped}`, `{present,
 *     bytes, mtimeMs}`, `{stream, verified}`, `boolean` from delete, `{bytes,
 *     blobs, measuredAt}` from storeUsage, and "missing" means the same value
 *     (or the same `BlobIntegrityError` from readBlob) in both backends. The
 *     callers in services/files/{versions,prune,diff}.ts and the edit routes
 *     were written against the disk store and are not changed by this file
 *     beyond the import path — no `if (isS3)` anywhere above this line.
 *  3. **"Absent" and "unreachable" stay different.** A HEAD/GET miss maps to
 *     the local store's missing answer. A refusal or an unreachable endpoint
 *     (`ObjectStoreDenied/Blocked/Unavailable`) is NOT reported as "the blob is
 *     gone" from `statBlob` or `deleteBlob`, because a GC sweep that believes
 *     that on a transient 403 has the wrong information to act on. `readBlob`
 *     still funnels every failure into `BlobIntegrityError` like the disk store
 *     does, with the underlying reason in the message.
 *  4. **Switching backends is not a migration.** Existing local blobs stay on
 *     disk and become unreachable while `s3` is in effect (their rows report
 *     `blobPresent: false`); copying them across is an out-of-band operation,
 *     and the two layouts differ by one fan-out level — docs/files.md §12.1
 *     says both plainly rather than pretending a `sync` one-liner covers it.
 */
import { Readable } from "node:stream";
import { env } from "../env.js";
import {
  BlobIntegrityError,
  isBlobHash,
  pathKey,
  resetFileBlobsCache,
  sha256Hex,
  versionsRoot,
} from "./file-blobs.js";
import type { BlobStat, PutBlobResult } from "./file-blobs.js";
import { S3ObjectStore } from "../services/object-store/s3.js";
import { ObjectNotFoundError, ObjectStoreBlockedError } from "./object-store.js";
import type { OutboundPolicy } from "./outbound-http.js";

/* Shared primitives re-exported so callers have exactly one import site. */
export { BlobIntegrityError, isBlobHash, pathKey, sha256Hex };
export type { BlobStat, PutBlobResult };

/** Same value shape as file-blobs' cached usage record. */
export interface StoreUsage {
  bytes: number;
  blobs: number;
  measuredAt: number;
}

/** The streaming pair. Local hands back a `fs.ReadStream`; s3 a `Readable` over
 *  the already-verified buffer (see `blobStream`) — hence the wider type. */
export interface BlobReadStream {
  stream: NodeJS.ReadableStream;
  verified: Promise<void>;
}

/** Which medium is live right now. Read per call, so a test can repoint env. */
export function versionStoreKind(): "local" | "s3" {
  return env.FILES_VERSION_STORE === "s3" ? "s3" : "local";
}

/**
 * The local versions root. LOCAL ONLY: under `FILES_VERSION_STORE=s3` the
 * content does not live on this disk, and pretending otherwise (by creating and
 * returning an empty directory) would be worse than saying so — this is the
 * function ops and tests use to go look at blobs.
 */
export function localVersionsRoot(): string {
  return versionsRoot();
}

/**
 * Test/ops escape for the local backend, and the reset for this module's own
 * caches. Named `resetVersionStoreCache` per the seam; `resetFileBlobsCache`
 * still exists on `file-blobs.ts` (its own tests use it).
 */
export function resetVersionStoreCache(): void {
  s3Store = null;
  usageCache = null;
  resetFileBlobsCache();
}

/* ── The S3 side ───────────────────────────────────────────────────────────── */

/**
 * The key layout, mirroring the local 2-level fan-out's INTENT (no single
 * prefix holding every object) rather than its shape:
 *
 *   `<prefix>/<hash[0:2]>/<hash>`   raw bytes, no metadata, no encoding
 *
 * Two chars of fan-out is plenty for S3 (keys are a sorted log, not inodes, and
 * 256 shards keeps any listing paginated anyway); keeping the hash as the last
 * segment is what makes `listBlobs` able to recognise OUR objects in a shared
 * bucket, which the prefix alone does not guarantee.
 */
function s3ObjectKey(hash: string): string {
  if (!isBlobHash(hash)) throw new BlobIntegrityError("Malformed blob hash");
  return `${hash.slice(0, 2)}/${hash}`;
}

let s3Store: S3ObjectStore | null = null;
/**
 * Test seam: replace the OUTBOUND POLICY used against the endpoint, so a spec
 * can point at a loopback fake S3 server without a network (same trick as
 * `S3ObjectStoreOptions.policy`). It cannot weaken TLS: `requestChecked`
 * refuses `tlsVerify: false` for the `objectstore` rule whatever is passed.
 */
let s3PolicyOverride: OutboundPolicy | null = null;

export function setVersionStoreS3PolicyForTests(policy: OutboundPolicy | null): void {
  s3PolicyOverride = policy;
  usageCache = null;
}

/**
 * Build (once) the store from env. Missing/malformed configuration is a startup
 * concern already caught by `versionStoreProblem` in env.ts for the required
 * five; a MALFORMED endpoint or bucket still only surfaces here, at first use,
 * as `ObjectStoreBlockedError` — that is `S3ObjectStore`'s own fail-fast, and
 * the version routes report it as a blob read failure rather than pretending
 * the content is gone.
 */
function getS3Store(): S3ObjectStore {
  if (s3Store) return s3Store;
  s3Store = new S3ObjectStore({
    endpoint: env.FILES_VERSION_S3_ENDPOINT,
    region: env.FILES_VERSION_S3_REGION,
    bucket: env.FILES_VERSION_S3_BUCKET,
    accessKeyId: env.FILES_VERSION_S3_ACCESS_KEY_ID,
    secretAccessKey: env.FILES_VERSION_S3_SECRET_ACCESS_KEY,
    pathStyle: env.FILES_VERSION_S3_FORCE_PATH_STYLE,
    // Never empty: "versions" by default, so a shared bucket is still scoped
    // and the GC sweep can never list objects that are not ours.
    prefix: env.FILES_VERSION_S3_PREFIX.trim() === "" ? "versions" : env.FILES_VERSION_S3_PREFIX,
    // One version blob is bounded by FILES_VERSION_MAX_BYTES; that is also the
    // ceiling on a buffered GET (the store reports an overflow rather than
    // handing back a short body, which would fail sha256 as "corruption").
    maxDownloadBytes: env.FILES_VERSION_MAX_BYTES,
    label: `version-store:s3:${env.FILES_VERSION_S3_BUCKET}`,
    ...(s3PolicyOverride ? { policy: s3PolicyOverride } : {}),
  });
  return s3Store;
}

/** Blob-hash-shaped last segment of a key, or null for anything else. */
function hashFromKey(key: string): string | null {
  const last = key.slice(key.lastIndexOf("/") + 1);
  return isBlobHash(last) ? last : null;
}

/**
 * Render an S3-layer failure as the blob-level message the disk store would
 * have produced, so the text a route/audit row carries looks like this module's
 * own vocabulary. It is only used where the failure is ALREADY folded into a
 * `BlobIntegrityError`; `statBlob`/`deleteBlob` deliberately re-throw instead,
 * keeping a refusal distinguishable from an absence (contract 3).
 */
function describeStoreFailure(err: unknown, hash: string, verb: "read" | "write"): string {
  const short = hash.slice(0, 12);
  if (err instanceof ObjectStoreBlockedError) {
    return (
      `Blob ${short}… could not be ${verb === "read" ? "read" : "written"} ` +
      `(the endpoint was refused by RackMap's outbound policy: ${err.message})`
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `Blob ${short}… could not be ${verb === "read" ? "read" : "written"} (${msg})`;
}

/* ── putBlob ───────────────────────────────────────────────────────────────── */

/**
 * Store bytes under their own sha256.
 *
 * On disk this is tmp-file + fsync + rename under O_EXCL; here it is
 * "HEAD, and PUT only if absent", which preserves the two properties the
 * version service actually depends on — the same bytes twice are a no-op that
 * reports `deduped: true` (never a rewrite that would refresh the blob's GC
 * grace window forever), and a concurrent writer cannot corrupt the object
 * because the address determines the content.
 *
 * Write-time integrity: `x-amz-content-sha256` rides on every request, so the
 * endpoint itself rejects a body whose hash disagrees, and the HEAD after the
 * PUT proves the object is addressable at its own address with the expected
 * size. sha256 VERIFICATION of stored content stays on the read path — exactly
 * as on disk, where `putBlob` fsyncs but does not re-read.
 */
export async function putBlob(data: Buffer, hash = sha256Hex(data)): Promise<PutBlobResult> {
  if (!isBlobHash(hash)) throw new BlobIntegrityError("Malformed blob hash");
  const max = env.FILES_VERSION_MAX_BYTES;
  if (data.byteLength > max) {
    throw new BlobIntegrityError(`Content exceeds FILES_VERSION_MAX_BYTES (${max})`);
  }
  if (versionStoreKind() === "local") return (await localBlobs()).putBlob(data, hash);
  return s3Put(data, hash);
}

async function s3Put(data: Buffer, hash: string): Promise<PutBlobResult> {
  const store = getS3Store();
  const key = s3ObjectKey(hash);
  try {
    // Fast dedup check (same reasoning as the disk path): claimed is claimed.
    if (await store.head(key)) return { hash, bytes: data.byteLength, deduped: true };
    await store.put(key, data, { contentType: "application/octet-stream" });
  } catch (err) {
    if (err instanceof BlobIntegrityError) throw err;
    if (err instanceof ObjectNotFoundError) {
      throw new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… could not be written (the bucket refused to store it)`);
    }
    throw new BlobIntegrityError(describeStoreFailure(err, hash, "write"));
  }
  // The claim must be OBSERVABLE — this is the s3 stand-in for the disk path's
  // "rename into place, then chmod 0400": a PUT that answered 200 but left no
  // object at the address is corruption-by-absence, and the version service
  // (which commits rows BEFORE blobs, header invariant of versions.ts) would
  // otherwise leave a row pointing at bytes nobody can fetch. The extra HEAD
  // costs one small request per NEW blob (a dedup hit returns above, so the
  // common re-save pays nothing), and it cannot be dropped without weakening
  // that guarantee. Note the honest limit: it confirms addressability and size,
  // not sha256 — verification of stored content remains readBlob's job, exactly
  // as on disk, where putBlob fsyncs but never re-reads.
  let after;
  try {
    after = await store.head(key);
  } catch (err) {
    throw new BlobIntegrityError(
      `${describeStoreFailure(err, hash, "write")}; the write itself was accepted but could not be confirmed`,
    );
  }
  if (!after) {
    throw new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… was written but is not readable back`);
  }
  if (after.bytes !== data.byteLength) {
    throw new BlobIntegrityError(
      `Blob ${hash.slice(0, 12)}… stored ${after.bytes} bytes for ${data.byteLength} written (endpoint reported a different size)`,
    );
  }
  return { hash, bytes: data.byteLength, deduped: false };
}

/* ── statBlob ──────────────────────────────────────────────────────────────── */

/**
 * Existence + size + mtime, no content read and NO hash verification (cheap
 * probe; verification is `readBlob`'s job).
 *
 * s3: `Last-Modified` is the mtime, and it is what the GC grace window is
 * measured against. A HEAD miss is `{present: false}` exactly like a stat miss;
 * a refusal/unreachable endpoint THROWS (contract 3 — the routes report
 * `blobPresent: false`, which is a factual claim about the bytes, and a 403
 * does not license it).
 */
export async function statBlob(hash: string): Promise<BlobStat> {
  if (!isBlobHash(hash)) return { present: false, bytes: null, mtimeMs: null };
  if (versionStoreKind() === "local") return (await localBlobs()).statBlob(hash);
  const store = getS3Store();
  try {
    const info = await store.head(s3ObjectKey(hash));
    if (!info) return { present: false, bytes: null, mtimeMs: null };
    const ms = info.lastModified ? Date.parse(info.lastModified) : null;
    return { present: true, bytes: info.bytes, mtimeMs: Number.isNaN(ms as number) ? null : ms };
  } catch (err) {
    if (err instanceof ObjectNotFoundError) return { present: false, bytes: null, mtimeMs: null };
    throw err;
  }
}

/* ── readBlob / blobStream ─────────────────────────────────────────────────── */

/**
 * Read a blob back WITH sha256 verification. Identical guarantees to disk: the
 * object is fetched whole (bounded by `max`, default `FILES_VERSION_MAX_BYTES`),
 * re-hashed, and a mismatch is `BlobIntegrityError` — the same class, the same
 * "missing from the store" wording for an absent object, so nothing above this
 * file can tell the two backends apart.
 *
 * An s3 object that overflows the store's own download cap is reported by the
 * store as a refusal, never as a truncated body; here it becomes a
 * BlobIntegrityError, because a short body would otherwise look like
 * corruption.
 */
export async function readBlob(hash: string, max = env.FILES_VERSION_MAX_BYTES): Promise<Buffer> {
  if (versionStoreKind() === "local") return (await localBlobs()).readBlob(hash, max);
  const store = getS3Store();
  const short = hash.slice(0, 12);
  let buf: Buffer;
  try {
    const key = s3ObjectKey(hash);
    if (Number.isFinite(max)) {
      const info = await store.head(key);
      if (!info) throw new BlobIntegrityError(`Blob ${short}… is missing from the store`);
      if (info.bytes > max) throw new BlobIntegrityError(`Blob exceeds read cap (${max} bytes)`);
    }
    buf = await store.get(key);
  } catch (err) {
    if (err instanceof BlobIntegrityError) throw err;
    if (err instanceof ObjectNotFoundError) {
      throw new BlobIntegrityError(`Blob ${short}… is missing from the store`);
    }
    throw new BlobIntegrityError(describeStoreFailure(err, hash, "read"));
  }
  if (sha256Hex(buf) !== hash) {
    throw new BlobIntegrityError(`Blob ${short}… failed sha256 verification`);
  }
  return buf;
}

/**
 * Streaming variant.
 *
 * On disk it is a real `createReadStream` with an incremental hash. Over S3 it
 * BUFFERS: a version blob is capped at `FILES_VERSION_MAX_BYTES` and the
 * honest budget for a text file's history is a few megabytes (the editor
 * refuses `FILES_TEXT_MAX_BYTES` = 2 MB by default), so the object is fetched
 * once, verified, and then handed out as a readable over the verified buffer.
 * That is strictly safer than streaming a mid-air verification: the consumer
 * can never observe a byte that failed the hash, because none of them are
 * exposed until the hash has passed. The `{stream, verified}` pair keeps its
 * shape; `verified` is already settled when the stream exists.
 *
 * If version blobs ever grow past the buffered budget, the fix is a range-read
 * loop over `S3ObjectStore.getRange`, not a weakening of this contract.
 *
 * ASYNC, where the disk original is synchronous: the local implementation is
 * awaited first, so both backends answer the same way. No production caller
 * uses this today (only the local store's own tests), so the signature change
 * breaks nothing above this file.
 */
export async function blobStream(hash: string): Promise<BlobReadStream> {
  if (versionStoreKind() === "local") {
    const local = (await localBlobs()).blobStream(hash);
    // Widen the return type without changing the object the local store built.
    return { stream: local.stream, verified: local.verified };
  }
  let done: () => void = () => {};
  let failed: (err: Error) => void = () => {};
  const verified = new Promise<void>((res, rej) => {
    done = res;
    failed = rej;
  });
  verified.catch(() => {});
  let buf: Buffer;
  try {
    buf = await readBlob(hash);
  } catch (err) {
    const e = err instanceof BlobIntegrityError ? err : new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… stream failed`);
    failed(e);
    // An empty stream that has already errored: consumers must await `verified`.
    const empty = Readable.from([], { objectMode: false });
    return { stream: empty, verified };
  }
  done();
  return { stream: Readable.from([buf], { objectMode: false }), verified };
}

/* ── deleteBlob ────────────────────────────────────────────────────────────── */

/**
 * GC only (same rule as disk: never a route's). True = this call removed a
 * blob, false = there was nothing to remove. S3's DELETE answers 204 either
 * way, so the existence answer comes from a HEAD first: the GC bookkeeping
 * counts reclaimed bytes and must stay as honest as the disk store's
 * ENOENT-means-false. A refusal THROWS rather than reporting `false`, so the
 * sweep counts a transient failure as a failure and retries tonight.
 */
export async function deleteBlob(hash: string): Promise<boolean> {
  if (!isBlobHash(hash)) return false;
  if (versionStoreKind() === "local") return (await localBlobs()).deleteBlob(hash);
  const store = getS3Store();
  const key = s3ObjectKey(hash);
  try {
    if (!(await store.head(key))) return false;
    await store.remove(key);
    return true;
  } catch (err) {
    if (err instanceof ObjectNotFoundError) return false;
    throw err;
  }
}

/* ── listBlobs / storeUsage ────────────────────────────────────────────────── */

/**
 * Enumerate the store for the GC sweep, through `S3ObjectStore.list()`, which
 * IS the ListObjectsV2 paginator (continuation tokens, capped pages). Keys come
 * back PREFIX-RELATIVE from that store, so prefix stripping is already done; we
 * only accept keys that end in a blob hash under our own fan-out, which is what
 * keeps a shared bucket from handing someone else's objects to a deletor.
 *
 * Objects with no `LastModified` are SKIPPED: the GC grace window is measured
 * from that timestamp, and a blob whose age is unknown must never be collected
 * (the same rule the object-store retention code follows).
 */
export async function listBlobs(): Promise<Array<{ hash: string; bytes: number; mtimeMs: number }>> {
  if (versionStoreKind() === "local") return (await localBlobs()).listBlobs();
  const store = getS3Store();
  const out: Array<{ hash: string; bytes: number; mtimeMs: number }> = [];
  let objects;
  try {
    objects = await store.list("");
  } catch (err) {
    if (err instanceof ObjectNotFoundError) return out;
    throw err;
  }
  const seen = new Set<string>();
  for (const o of objects) {
    const hash = hashFromKey(o.key);
    if (!hash || seen.has(hash)) continue;
    // Re-check the fan-out segment: `ab/<hash>` is OURS; a bare `<hash>` or a
    // `xx/<hash>` for a different hash is not something we wrote.
    if (!o.key.endsWith(`${hash.slice(0, 2)}/${hash}`)) continue;
    if (!o.lastModified) continue;
    const ms = Date.parse(o.lastModified);
    if (Number.isNaN(ms)) continue;
    seen.add(hash);
    out.push({ hash, bytes: o.bytes, mtimeMs: ms });
  }
  return out;
}

interface UsageCache {
  bytes: number;
  blobs: number;
  measuredAt: number;
}
let usageCache: UsageCache | null = null;

/**
 * Store-wide totals for the budget report. Disk walks a cached two-level tree
 * (stat only); s3 counts one `ListObjectsV2` pass, which is the same O(#blobs)
 * without a single content read. Same cache semantics and the same honest
 * `measuredAt`: no request path walks a bucket.
 */
export async function storeUsage(opts: { force?: boolean; maxAgeMs?: number; nowMs?: number } = {}): Promise<StoreUsage> {
  // LOCAL: hand back the disk store's OWN function, cache and all — the default
  // backend's behaviour (including its own cached-du walk) is not reimplemented
  // here, so it cannot drift from what every install has always done.
  if (versionStoreKind() === "local") return (await localBlobs()).storeUsage(opts);
  const now = opts.nowMs ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 15 * 60_000;
  if (!opts.force && usageCache && now - usageCache.measuredAt < maxAge) return usageCache;
  const blobs = await listBlobs();
  let bytes = 0;
  for (const b of blobs) bytes += b.bytes;
  usageCache = { bytes, blobs: blobs.length, measuredAt: now };
  return usageCache;
}

/* ── local delegation ──────────────────────────────────────────────────────── */

/**
 * `file-blobs.ts` is imported dynamically rather than statically: it resolves
 * (and creates) `FILES_PRIVATE_DIR` on first use, and the version-store tests
 * for the s3 path must be able to point `FILES_VERSION_STORE=s3` without this
 * module ever touching the filesystem. Same module instance per fork, so this
 * is a promise memo, not repeated work.
 */
type LocalBlobs = typeof import("./file-blobs.js");
let localMod: Promise<LocalBlobs> | null = null;
function localBlobs(): Promise<LocalBlobs> {
  localMod ??= import("./file-blobs.js");
  return localMod;
}

/** Ops/test helper mirroring file-blobs' `clearVersionsRootForTests`. */
export async function clearVersionStoreForTests(): Promise<void> {
  usageCache = null;
  if (versionStoreKind() === "local") return (await localBlobs()).clearVersionsRootForTests();
}
