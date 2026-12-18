import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  ObjectNotFoundError,
  ObjectStorePrefixError,
  assertValidKey,
  normalizePrefix,
  scopedListPrefix,
  type ListOptions,
  type ObjectInfo,
  type ObjectStore,
  type PutOptions,
  unscopeKey,
} from "../../lib/object-store.js";

/**
 * `FsObjectStore` — the local-disk implementation of the object-store seam.
 *
 * Its second job is parity: a bucket-less install must keep behaving EXACTLY
 * like it does today, which means a store constructed with prefix "" over
 * `BACKUP_DIR` resolves `rackmap-….dump` to literally `BACKUP_DIR/rackmap-….dump`
 * with the same 0600 file mode `backup.service.ts` already `chmod`s. The
 * `object-store.test.ts` suite pins that against raw `node:fs` calls.
 *
 * Safety mirrors the S3 side rather than reinventing it: keys go through the
 * same `assertValidKey` (no `..`, no absolute paths), and every resolved path
 * is re-checked to be inside the root AFTER joining — belt-and-braces, because
 * a filesystem escape is worse than an out-of-prefix delete and symlinks are a
 * thing. Files are written via a `.<name>.partial` + rename, like the dump
 * itself: a killed write never leaves a half-file that looks stored.
 *
 * `etag` here is `sha256:<hex>` of the bytes. It is NOT an S3 etag (those are
 * MD5 or multipart composites); it is only ever compared to another value from
 * THE SAME store, which is exactly how the backup "verify" step uses it.
 */

export interface FsObjectStoreOptions {
  /** Absolute directory that acts as the store root. Created 0700 on demand. */
  dir: string;
  prefix?: string;
  label?: string;
}

export class FsObjectStore implements ObjectStore {
  readonly kind = "fs";
  readonly label: string;
  readonly prefix: string;
  readonly dir: string;

  constructor(opts: FsObjectStoreOptions) {
    this.dir = path.resolve(opts.dir);
    this.prefix = normalizePrefix(opts.prefix);
    this.label = opts.label ?? `fs:${this.dir}${this.prefix ? `/${this.prefix}` : ""}`;
  }

  /** Resolve a caller key to an absolute path, refusing any escape from `dir`. */
  private resolve(callerKey: string): string {
    const rel = scopedRelFor(this.prefix, callerKey);
    const abs = path.resolve(this.dir, rel);
    const relCheck = path.relative(this.dir, abs);
    if (relCheck === "" || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new ObjectStorePrefixError(`Refusing to touch "${callerKey}": it resolves outside the object store root.`);
    }
    return abs;
  }

  async put(key: string, data: Buffer, opts?: PutOptions): Promise<{ bytes: number; etag: string | null }> {
    const abs = this.resolve(key);
    await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
    const partial = path.join(path.dirname(abs), `.${path.basename(abs)}.partial`);
    try {
      await fs.writeFile(partial, data, { mode: 0o600 });
      await fs.rename(partial, abs);
    } catch (err) {
      // A failed write must not litter the store with a `.partial` that a later
      // `ls` mistakes for an interrupted-but-recoverable dump.
      await fs.rm(partial, { force: true }).catch(() => {});
      throw err;
    }
    void opts; // content type and storage class have no filesystem meaning
    return { bytes: data.length, etag: `sha256:${createHash("sha256").update(data).digest("hex")}` };
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await fs.readFile(this.resolve(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ObjectNotFoundError(key);
      throw err;
    }
  }

  async head(key: string): Promise<ObjectInfo | null> {
    try {
      const st = await fs.stat(this.resolve(key));
      if (!st.isFile()) return null;
      return { key: assertValidKey(key), bytes: st.size, etag: null, lastModified: st.mtime.toISOString() };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async list(prefix?: string, opts?: ListOptions): Promise<ObjectInfo[]> {
    // The listing namespace is the store prefix ∩ the call's prefix. A store
    // with no prefix lists from its root — which is exactly why retention
    // refuses to run against it (assertPrunablePrefix), separately.
    // Prefix semantics (a trailing "/" is meaningful), not key semantics.
    const scopeRel = scopedListPrefix(this.prefix, prefix ?? "");
    const root = path.resolve(this.dir, scopeRel);
    const out: ObjectInfo[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        // "Scope directory does not exist (yet)" is an empty listing, not a
        // failure — first run against a fresh BACKUP_DIR must not error.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(abs);
          continue;
        }
        if (!e.isFile()) continue; // never follow symlinks/devices/fifos
        const st = await fs.stat(abs);
        if (opts?.olderThan && st.mtime >= opts.olderThan) continue;
        const relFull = path.relative(this.dir, abs).split(path.sep).join("/");
        const key = unscopeKey(this.prefix, relFull);
        if (key === null) continue; // cannot happen for in-root files; kept as the invariant
        out.push({ key, bytes: st.size, etag: null, lastModified: st.mtime.toISOString() });
      }
    };
    await walk(root);
    out.sort((a, b) => ((a.lastModified ?? "") < (b.lastModified ?? "") ? -1 : 1));
    return opts?.limit ? out.slice(0, opts.limit) : out;
  }

  async remove(key: string): Promise<void> {
    try {
      await fs.unlink(this.resolve(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // idempotent
      throw err;
    }
  }
}

/**
 * prefix [(/ callPrefix)] as a relative path under the root. With
 * `allowEmpty`, an empty call prefix means "the store scope itself".
 */
function scopedRelFor(prefix: string, keyOrPrefix: string, allowEmpty = false): string {
  const p = normalizePrefix(prefix);
  if (allowEmpty && keyOrPrefix.trim() === "") return p;
  const rel = assertValidKey(keyOrPrefix);
  return p ? `${p}/${rel}` : rel;
}
