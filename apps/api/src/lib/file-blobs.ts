/**
 * T5-FM-EDIT: the local content-addressed blob store (RESEARCH §3).
 *
 * Version CONTENT lives on disk, never in Postgres:
 *
 *   $FILES_PRIVATE_DIR/versions/
 *     blobs/<h[0:2]>/<h[2:4]>/<h>   the blobs themselves: mode 0400, created
 *                                   with O_EXCL, NEVER rewritten. Content
 *                                   addressing == the file name == sha256 of
 *                                   the bytes, so dedup is free (two paths with
 *                                   the same content share one blob) and
 *                                   tamper-detection is free (readBlob re-hashes
 *                                   and raises BlobIntegrityError — corruption
 *                                   or a silent edit can never masquerade as a
 *                                   version RackMap wrote).
 *     tmp/                          temp landing zone; putBlob writes here and
 *                                   rename(2)s into place, so a crash can never
 *                                   leave a half-written file that LOOKS like a
 *                                   blob (the name is only claimed last).
 *
 * The 2-level fan-out keeps any single directory from holding every blob on a
 * busy install (ext4 handles it, but `ls`/backup tools and inode caches do not).
 *
 * Write-before-rename + O_EXCL give the invariant the version service depends
 * on: putting the SAME bytes twice is a no-op, and "already exists" is the dedup
 * hit, not an error. Deleting is only ever the GC sweep's job (services/files/
 * versions.ts), never a route's.
 *
 * Sizes: FILES_VERSION_MAX_BYTES caps one blob at insert time; FILES_STORE_MAX_
 * BYTES caps the store, measured by a CACHED du-style walk (the prune job
 * refreshes it — no request path ever walks the tree, CWE-400).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolveSensitiveDir, ensurePrivateDir, resolveUnder } from "./safe-storage-dir.js";
import { env } from "../env.js";

/** Distinct error so the route layer can answer 500-integrity, never 500-generic. */
export class BlobIntegrityError extends Error {
  readonly code = "BLOB_INTEGRITY";
  constructor(message: string) {
    super(message);
    this.name = "BlobIntegrityError";
  }
}

/** A blob name is ONLY ever 64 lowercase hex chars (sha256). Anything else never touches the filesystem. */
const HASH_RE = /^[0-9a-f]{64}$/;
export function isBlobHash(s: string): boolean {
  return HASH_RE.test(s);
}

let cachedRoot: string | null = null;

/** Test hook: forget the resolved root so a test can repoint FILES_PRIVATE_DIR. */
export function resetFileBlobsCache(): void {
  cachedRoot = null;
  usageCache = null;
}

/**
 * The versions root, resolved exactly once per process. `resolveSensitiveDir`
 * is the house seam: refuses a configured path inside the checkout (a committed
 * blob store is a data leak), falls back to the OS temp dir, creates 0700.
 */
export function versionsRoot(): string {
  if (cachedRoot) return cachedRoot;
  cachedRoot = resolveSensitiveDir(env.FILES_PRIVATE_DIR, "rackmap-files-versions");
  ensurePrivateDir(path.join(cachedRoot, "blobs"));
  ensurePrivateDir(path.join(cachedRoot, "tmp"));
  return cachedRoot;
}

function blobPath(hash: string): string {
  if (!isBlobHash(hash)) throw new BlobIntegrityError("Malformed blob hash");
  return resolveUnder(versionsRoot(), "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
}

export interface PutBlobResult {
  hash: string;
  bytes: number;
  /** false = the blob already existed (dedup hit); true = this call created it. */
  deduped: boolean;
}

/**
 * Content-address a buffer (or the raw digest of a streamed write) into the store.
 *  1. sha256 IS the address; caller enforces FILES_VERSION_MAX_BYTES before handing
 *     bytes over, we re-check defensively;
 *  2. write to tmp/ with O_EXCL|O_NOFOLLOW mode 0600, fsync, then rename to the
 *     final path and chmod 0400 — the final name is claimed atomically and the
 *     stored file is not writable by this process afterwards (tamper must be a
 *     filesystem-permission story, not an application-code story);
 *  3. EEXIST anywhere = someone (this process or a raced one) already has the
 *     bytes: that is `deduped: true`, never an error.
 */
export async function putBlob(data: Buffer, hash = sha256Hex(data)): Promise<PutBlobResult> {
  if (!isBlobHash(hash)) throw new BlobIntegrityError("Malformed blob hash");
  if (data.byteLength > env.FILES_VERSION_MAX_BYTES) {
    throw new BlobIntegrityError(`Content exceeds FILES_VERSION_MAX_BYTES (${env.FILES_VERSION_MAX_BYTES})`);
  }
  const final = blobPath(hash);
  await fsp.mkdir(path.dirname(final), { recursive: true, mode: 0o700 });
  // Fast dedup check: overwriting an existing blob with its own bytes is a
  // no-op in content space BUT would reset mtime and hand the blob a fresh GC
  // grace window forever. Claimed is claimed — report the dedup, touch nothing.
  if (await fsp.stat(final).then((s) => s.isFile(), () => false)) {
    return { hash, bytes: data.byteLength, deduped: true };
  }
  const tmp = path.join(versionsRoot(), "tmp", `${hash}.${process.pid}.${Date.now()}`);
  let created = true;
  try {
    const fh = await fsp.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, final);
    await fsp.chmod(final, 0o400);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      // Final path already claimed: dedup hit. O_EXCL on tmp also racing its own
      // previous interrupted attempt is safe — the rename is the claim.
      created = false;
      await fsp.rm(tmp, { force: true }).catch(() => {});
    } else {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
  return { hash, bytes: data.byteLength, deduped: !created };
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** sha256 of a root-relative NFC path — the FileEntry key (RESEARCH §2: NFC before hashing). */
export function pathKey(nfcRootRelative: string): string {
  return sha256Hex(nfcRootRelative.normalize("NFC"));
}

export interface BlobStat {
  present: boolean;
  bytes: number | null;
  mtimeMs: number | null;
}

/** Cheap existence/size probe — no content read, no hash verification. */
export async function statBlob(hash: string): Promise<BlobStat> {
  if (!isBlobHash(hash)) return { present: false, bytes: null, mtimeMs: null };
  try {
    const st = await fsp.stat(blobPath(hash));
    return { present: st.isFile(), bytes: st.isFile() ? st.size : null, mtimeMs: st.mtimeMs };
  } catch {
    return { present: false, bytes: null, mtimeMs: null };
  }
}

/**
 * Read a blob back WITH verification. The hash-to-bytes mapping is the entire
 * trust story of a content-addressed store, so every read re-hashes: a flipped
 * byte is a BlobIntegrityError (visible corruption), never a silently wrong
 * version served to an editor or a diff.
 */
export async function readBlob(hash: string, max = env.FILES_VERSION_MAX_BYTES): Promise<Buffer> {
  const abs = blobPath(hash);
  let buf: Buffer;
  try {
    const fh = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new BlobIntegrityError("Blob path is not a regular file");
      if (st.size > max) throw new BlobIntegrityError(`Blob exceeds read cap (${max} bytes)`);
      buf = Buffer.allocUnsafe(st.size);
      let off = 0;
      while (off < st.size) {
        const { bytesRead } = await fh.read(buf, off, st.size - off, off);
        if (bytesRead <= 0) throw new BlobIntegrityError("Blob ended early");
        off += bytesRead;
      }
    } finally {
      // fh.sync() is deliberately NOT called on read: durability is a write-path
      // property; forcing it here would make every diff wait on the disk cache.
      await fh.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… is missing from the store`);
    }
    if (err instanceof BlobIntegrityError) throw err;
    throw new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… could not be read`);
  }
  if (sha256Hex(buf) !== hash) {
    throw new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… failed sha256 verification`);
  }
  return buf;
}

/**
 * Streaming variant for consumers that must not buffer the whole blob (none on
 * the v1 request path; kept for diff/export of large-ish versions). Integrity is
 * verified incrementally: the returned `verified` promise rejects with
 * BlobIntegrityError the moment the stream is known-bad.
 */
export function blobStream(hash: string): { stream: fs.ReadStream; verified: Promise<void> } {
  const abs = blobPath(hash);
  const stream = createReadStream(abs, { autoClose: true });
  const h = createHash("sha256");
  let failed: (err: Error) => void = () => {};
  let done: () => void = () => {};
  const verified = new Promise<void>((res, rej) => {
    done = res;
    failed = rej;
  });
  // The rejection from `verified` is handed to the CALLER via the returned
  // promise; attaching a noop catch here only prevents an unhandled rejection
  // when nobody consumes it (fire-and-forget callers), which GC does.
  verified.catch(() => {});
  stream.on("data", (chunk: string | Buffer) => h.update(chunk));
  stream.on("end", () => {
    if (h.digest("hex") !== hash) {
      failed(new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… failed sha256 verification (stream)`));
      stream.destroy();
    } else {
      done();
    }
  });
  stream.on("error", (err) => failed(err instanceof BlobIntegrityError ? err : new BlobIntegrityError(`Blob ${hash.slice(0, 12)}… stream failed`)));
  return { stream, verified };
}

/**
 * GC only. Unlinks a blob; ENOENT is success (the sweep is idempotent and may
 * race itself across replicas sharing the volume — last-writer-wins on unlink
 * is exactly the semantics we want).
 */
export async function deleteBlob(hash: string): Promise<boolean> {
  if (!isBlobHash(hash)) return false;
  try {
    await fsp.unlink(blobPath(hash));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

/* ── Store-wide usage (cached walk; never on a request path) ───────────────── */

interface UsageCache {
  bytes: number;
  blobs: number;
  measuredAt: number;
}
let usageCache: UsageCache | null = null;

/**
 * Sum blob sizes by walking the two-level tree. O(#blobs) with zero content
 * reads (stat only). `force` recomputes; otherwise a cache younger than
 * `maxAgeMs` is returned as-is. The prune job refreshes it at a known-good
 * moment; routes read the cached number and honestly label it `measuredAt`.
 */
export async function storeUsage(opts: { force?: boolean; maxAgeMs?: number; nowMs?: number } = {}): Promise<UsageCache> {
  const now = opts.nowMs ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 15 * 60_000;
  if (!opts.force && usageCache && now - usageCache.measuredAt < maxAge) return usageCache;
  let bytes = 0;
  let blobs = 0;
  const blobsRoot = path.join(versionsRoot(), "blobs");
  const levels = await fsp.readdir(blobsRoot, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const l1 of levels) {
    if (!l1.isDirectory()) continue;
    const d1 = path.join(blobsRoot, l1.name);
    const l2s = await fsp.readdir(d1, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    for (const l2 of l2s) {
      if (!l2.isDirectory()) continue;
      const d2 = path.join(d1, l2.name);
      const files = await fsp.readdir(d2, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      for (const f of files) {
        if (!f.isFile()) continue;
        const st = await fsp.stat(path.join(d2, f.name)).catch(() => null);
        if (st) {
          bytes += st.size;
          blobs += 1;
        }
      }
    }
  }
  usageCache = { bytes, blobs, measuredAt: now };
  return usageCache;
}

/**
 * Enumerate every blob on disk with its size + mtimeMs. The GC sweep's ONLY
 * disk view (and the only place that walks the blob tree besides storeUsage):
 * the 2-level fan-out means this is bounded per directory and does no content
 * reads. Returns [] if the store does not exist yet (fresh install).
 */
export async function listBlobs(): Promise<Array<{ hash: string; bytes: number; mtimeMs: number }>> {
  const out: Array<{ hash: string; bytes: number; mtimeMs: number }> = [];
  const blobsRoot = path.join(versionsRoot(), "blobs");
  const levels = await fsp.readdir(blobsRoot, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const l1 of levels) {
    if (!l1.isDirectory()) continue;
    const d1 = path.join(blobsRoot, l1.name);
    const l2s = await fsp.readdir(d1, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    for (const l2 of l2s) {
      if (!l2.isDirectory()) continue;
      const d2 = path.join(d1, l2.name);
      const files = await fsp.readdir(d2, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      for (const f of files) {
        if (!f.isFile() || !isBlobHash(f.name)) continue;
        const st = await fsp.stat(path.join(d2, f.name)).catch(() => null);
        if (st) out.push({ hash: f.name, bytes: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  return out;
}

/** Unit-test / ops escape: remove everything (the sweep test needs a clean store). */
export async function clearVersionsRootForTests(): Promise<void> {
  await fsp.rm(path.join(versionsRoot(), "blobs"), { recursive: true, force: true });
  await fsp.rm(path.join(versionsRoot(), "tmp"), { recursive: true, force: true });
  ensurePrivateDir(path.join(versionsRoot(), "blobs"));
  ensurePrivateDir(path.join(versionsRoot(), "tmp"));
  usageCache = null;
}
