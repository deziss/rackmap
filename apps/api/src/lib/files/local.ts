import fs from "node:fs/promises";
import { constants as fsConstants, createReadStream, type Stats } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  VfsConflictError,
  VfsDeniedError,
  VfsNotFoundError,
  VfsQuotaError,
  VfsUnavailableError,
  VFS_READ_DEFAULT_MAX_BYTES,
  type Vfs,
  type VfsCapabilities,
  type VfsEntry,
  type VfsListOpts,
  type VfsListPage,
  type VfsOpenOpts,
  type VfsWriteOpts,
} from "./types.js";
import { joinRel, resolveWithin, sanitizeRelativePath } from "./paths.js";
import { entryFromDir, entryFromFile, isHiddenName, posixOf, sortEntries } from "./mappers.js";

/**
 * `FsLocalVfs` — a registered directory on the RackMap host (a `local` root).
 *
 * Containment is `resolveWithin()` in `paths.ts`: reject-based sanitiser → `lstat`
 * of EVERY component refusing ANY symlink component (v1 follows no links at all)
 * → realpath containment of the deepest existing ancestor. The residual TOCTOU
 * (Node has no `openat2(RESOLVE_BENEATH)`) is documented there; layer L4 is
 * applied here too, because every open carries `O_NOFOLLOW`:
 *
 *   - reads: `open(abs, O_RDONLY | O_NOFOLLOW)`;
 *   - writes: `open(tmp, O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0o600)` + `rename`,
 *     so a plain `write` can never silently overwrite, a pre-planted symlink at
 *     the target is refused, and the mode is independent of `umask`
 *     (`safe-storage-dir.ts` `createPrivateFile` is the in-house precedent for
 *     exactly this shape);
 *   - destructive ops (`rename`/`copy`/`remove`) refuse a symlink SOURCE and
 *     refuse to recurse into a tree that contains one, so "delete the jail"
 *     cannot be turned into "delete what the jail's link points at".
 *
 * Symlinks are still VISIBLE: a directory listing `lstat`s each child and
 * reports the link as an inert entry (`symlink: true`, `symlinkTarget` from
 * `readlink`, `bytes: null`, `mimeType: null`). Refusing to SHOW a file would be
 * worse than refusing to open it — an operator needs to see the link to fix it,
 * which is the same philosophy as the read-only block-device view.
 *
 * ETags: `stat` only, and only for files ≤ 512 KB (`sha256:<hex>`, the local
 * convention `FsObjectStore` already uses). Never during a listing — hashing a
 * whole tree to answer `readdir` would DoS the host (CWE-400).
 *
 * Dotfiles are hidden per listing (`includeHidden`, default false): RackMap's own
 * storage dirs are full of `.partial` litter that only confuses a browser.
 */

export interface LocalVfsOptions {
  /** Absolute, already-validated base directory of the root. */
  basePath: string;
  /** Ceiling for `read()` when the caller passes no smaller max. */
  maxReadBytes?: number;
}

const CHEAP_ETAG_MAX_BYTES = 512 * 1024;

export class FsLocalVfs implements Vfs {
  readonly kind = "local" as const;
  readonly capabilities: VfsCapabilities = {
    write: true,
    mkdir: true,
    rename: true,
    copy: true,
    delete: true,
    listRecursive: true,
    ranges: true,
    stat: true,
    virtualDirs: false,
    cas: true,
    // Nothing is spawned: core requires no binary inside RackMap's own container
    // (the image is node:24-alpine + postgres client + ssh-keygen and would not
    // call tar/gzip anyway). RESEARCH §1.
    external: [],
  };
  private readonly base: string;
  private readonly maxReadBytes: number;

  constructor(opts: LocalVfsOptions) {
    this.base = path.resolve(opts.basePath);
    this.maxReadBytes = opts.maxReadBytes ?? VFS_READ_DEFAULT_MAX_BYTES;
  }

  get basePath(): string {
    return this.base;
  }

  /** The jail (L1+L2+L3). Takes the validated key; I/O uses the original-byte form. */
  private async jail(pathKey: string, opts: { mustExist?: boolean } = {}): Promise<string> {
    if (pathKey === "") return this.base;
    const safe = sanitizeRelativePath(pathKey);
    const { abs } = await resolveWithin(this.base, safe.io, { allowMissingFinal: opts.mustExist !== true });
    return abs;
  }

  /** lstat-based entry build: never `stat`, so a link stays a link. */
  private async entryFor(dirKey: string, rawName: string, abs: string): Promise<VfsEntry> {
    const st = await fs.lstat(abs);
    const entry = await this.entryFromStat(dirKey, rawName, abs, st);
    return { ...entry, posix: posixOf(st.mode, st.uid, st.gid) };
  }

  private async entryFromStat(dirKey: string, rawName: string, abs: string, st: Stats): Promise<VfsEntry> {
    if (st.isSymbolicLink()) {
      // Reported, never resolved. `bytes` is the link record's length, which reads
      // like a lie next to real sizes, so it stays null.
      const target = await fs.readlink(abs).catch(() => null);
      return entryFromFile(dirKey, rawName, null, st.mtimeMs, {
        symlink: true,
        symlinkTarget: target === null ? null : target.normalize("NFC"),
        sniff: false,
      });
    }
    if (st.isDirectory()) return entryFromDir(dirKey, rawName, st.mtimeMs);
    if (!st.isFile()) {
      // FIFO / socket / device: listed as inert metadata, unreadable by `openable()`.
      return entryFromFile(dirKey, rawName, null, st.mtimeMs, { sniff: false });
    }
    return entryFromFile(dirKey, rawName, st.size, st.mtimeMs);
  }

  async list(dirPath: string, opts?: VfsListOpts): Promise<VfsListPage> {
    const abs = await this.jail(dirPath, { mustExist: true });
    const dirStat = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new VfsNotFoundError(`No such directory: /${dirPath}`);
      throw err;
    });
    if (dirStat.isSymbolicLink()) throw new VfsDeniedError("Symbolic links are never followed in a file root");
    if (!dirStat.isDirectory()) throw new VfsConflictError("Not a directory");

    let names: string[];
    try {
      names = await fs.readdir(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM") {
        throw new VfsDeniedError("The operating-system user running RackMap cannot read this directory");
      }
      if (code === "ENOENT") throw new VfsNotFoundError(`No such directory: /${dirPath}`);
      throw new VfsUnavailableError("Directory listing failed");
    }
    if (opts?.signal?.aborted) throw new Error("Aborted");
    if (!opts?.includeHidden) names = names.filter((n) => !isHiddenName(n));
    names.sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }));

    const offset = parseToken(opts?.token);
    const limit = Math.max(1, Math.min(opts?.limit ?? 1000, 10_000));
    const page = names.slice(offset, offset + limit);
    const entries: VfsEntry[] = [];
    for (const raw of page) {
      // `raw` came from OUR readdir inside the jail, never from a client: it is
      // joined lexically and then lstat'd. A child whose name would sanitise to a
      // different key cannot reach this list (the entry would never resolve back).
      const childAbs = path.join(abs, raw);
      try {
        entries.push(await this.entryFor(dirPath, raw, childAbs));
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue; // raced with a delete
        throw err;
      }
    }
    const nextOffset = offset + page.length;
    return { entries: sortEntries(entries), nextToken: nextOffset < names.length ? `t:${nextOffset}` : null };
  }

  /**
   * Metadata jail: every ANCESTOR must exist and be link-free (same L1+L2+L3 as
   * `jail`), but the final component may BE a symlink — because this only ever
   * `lstat`s it. That is what makes `list` and `stat` agree: the UI can show a
   * link row from either entry point, while `openable()` (bytes!) still refuses.
   */
  private async jailForMeta(pathKey: string): Promise<string> {
    if (pathKey === "") return this.base;
    const safe = sanitizeRelativePath(pathKey);
    const ioSegs = safe.io === "" ? [] : safe.io.split("/");
    const finalRaw = ioSegs[ioSegs.length - 1]!;
    const parentIo = ioSegs.slice(0, -1).join("/");
    const parentAbs = await this.jail(parentIo, { mustExist: true });
    return path.join(parentAbs, finalRaw);
  }

  async stat(pathKey: string): Promise<VfsEntry | null> {
    if (pathKey === "") {
      const st = await fs.lstat(this.base).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (!st) return null;
      return {
        path: "",
        utf8Name: "/",
        name: "/",
        type: "dir",
        virtualDir: false,
        bytes: 0,
        mtime: st.mtime.toISOString(),
        etag: null,
        symlink: false,
        symlinkTarget: null,
        mimeType: null,
      };
    }
    const abs = await this.jailForMeta(pathKey);
    const st = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!st) return null;
    const key = sanitizeRelativePath(pathKey).key;
    const name = key.slice(key.lastIndexOf("/") + 1);
    const entry = await this.entryFor(parentOf(key), name, abs);
    if (st.isFile() && !st.isSymbolicLink() && st.size <= CHEAP_ETAG_MAX_BYTES) {
      entry.etag = await sha256Of(abs);
    }
    return entry;
  }

  /** Preconditions for any byte read: inside the jail, exists, not a link, regular file. */
  private async openable(pathKey: string): Promise<string> {
    if (pathKey === "") throw new VfsConflictError("Cannot read a directory");
    const abs = await this.jail(pathKey, { mustExist: true });
    const st = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new VfsNotFoundError();
      throw err;
    });
    if (st.isSymbolicLink()) throw new VfsDeniedError("Symbolic links are never followed in a file root");
    if (st.isDirectory()) throw new VfsConflictError("Cannot read a directory");
    if (!st.isFile()) throw new VfsDeniedError("Special files (devices, sockets, FIFOs) cannot be read through Files");
    return abs;
  }

  async readBytes(pathKey: string, max: number): Promise<Buffer> {
    const abs = await this.openable(pathKey);
    const st = await fs.stat(abs);
    if (!Number.isFinite(max) || max < 0) throw new VfsConflictError("A positive maximum is required");
    if (st.size > max) {
      throw new VfsQuotaError(
        `File is ${st.size} bytes, above the ${max}-byte limit for this kind of read — use the download stream instead`,
      );
    }
    try {
      const fh = await fs.open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        return await fh.readFile();
      } finally {
        await fh.close();
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") throw new VfsNotFoundError();
      if (code === "EACCES" || code === "EPERM") {
        throw new VfsDeniedError("The operating-system user running RackMap cannot read this file");
      }
      if (code === "ELOOP") throw new VfsDeniedError("Symbolic links are never followed in a file root");
      throw err;
    }
  }

  async read(pathKey: string): Promise<Buffer> {
    return this.readBytes(pathKey, this.maxReadBytes);
  }

  async open(pathKey: string, opts?: VfsOpenOpts): Promise<ReadableStream<Uint8Array>> {
    const abs = await this.openable(pathKey);
    const range = opts?.range;
    const start = Math.max(0, range?.start ?? 0);
    const end = range?.end === null || range?.end === undefined ? undefined : Math.max(start, range.end);
    const nodeStream = createReadStream(abs, {
      start,
      ...(end !== undefined ? { end } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    nodeStream.on("error", () => {
      /* surfaced through the stream consumer; keeps Node from throwing on EACCES */
    });
    return Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  }

  async write(
    pathKey: string,
    data: Buffer | ReadableStream<Uint8Array>,
    opts?: VfsWriteOpts,
  ): Promise<VfsEntry> {
    if (pathKey === "") throw new VfsConflictError("Cannot overwrite the root itself");
    const abs = await this.jail(pathKey);
    try {
      if (opts?.expectedHash) await this.assertCas(pathKey, opts.expectedHash);
      const tmp = `${abs}.${process.pid}.${Date.now()}.rackmap-tmp`;
      try {
        const fh = await fs.open(
          tmp,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
          0o600,
        );
        try {
          if (Buffer.isBuffer(data)) {
            await fh.writeFile(data);
          } else {
            // Streamed to disk: an uploaded archive or a restored version blob
            // never has to sit in memory whole (14 GB box, RESEARCH §2).
            await pipeline(Readable.fromWeb(data as WebReadableStream<Uint8Array>), fh.createWriteStream());
          }
        } finally {
          await fh.close();
        }
        // The final target must be absent or a plain file: a pre-planted link
        // here would make the rename plant bytes outside the jail.
        await refuseSymlinkTarget(abs);
        await fs.rename(tmp, abs);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    } catch (err) {
      if (err instanceof VfsConflictError || err instanceof VfsDeniedError || err instanceof VfsQuotaError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") throw new VfsConflictError("A file or directory with that name already exists");
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new VfsDeniedError("The filesystem or its permissions refused the write");
      }
      if (code === "ENOSPC") throw new VfsQuotaError("No space left on the device");
      if (code === "ENOENT") throw new VfsNotFoundError("Parent directory does not exist");
      if (code === "ELOOP") throw new VfsDeniedError("Symbolic links are never followed in a file root");
      throw err;
    }
    return (await this.stat(pathKey))!;
  }

  async mkdir(pathKey: string): Promise<VfsEntry> {
    if (pathKey === "") throw new VfsConflictError("The root already exists");
    const abs = await this.jail(pathKey);
    try {
      await fs.mkdir(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") throw new VfsConflictError("A file or directory with that name already exists");
      if (code === "ENOENT") throw new VfsNotFoundError("Parent directory does not exist");
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new VfsDeniedError("The filesystem or its permissions refused the directory creation");
      }
      throw err;
    }
    return (await this.stat(pathKey))!;
  }

  async rename(from: string, to: string): Promise<void> {
    if (from === "" || to === "") throw new VfsConflictError("The root itself cannot be renamed");
    const absFrom = await this.jail(from, { mustExist: true });
    const absTo = await this.jail(to);
    const stFrom = await fs.lstat(absFrom).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new VfsNotFoundError();
      throw err;
    });
    if (stFrom.isSymbolicLink()) throw new VfsDeniedError("Symbolic links cannot be renamed");
    const stTo = await fs.lstat(absTo).catch(() => null);
    if (stTo) throw new VfsConflictError("A file or directory with that name already exists");
    try {
      await fs.rename(absFrom, absTo);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
        throw new VfsConflictError("Cross-device rename is not supported — copy to another root and delete instead");
      }
      throw err;
    }
  }

  async copy(from: string, to: string): Promise<void> {
    if (from === "" || to === "") throw new VfsConflictError("Cannot copy the root itself");
    const absFrom = await this.jail(from, { mustExist: true });
    const absTo = await this.jail(to);
    const st = await fs.lstat(absFrom).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new VfsNotFoundError();
      throw err;
    });
    if (st.isSymbolicLink()) throw new VfsDeniedError("Symbolic links cannot be copied");
    const stTo = await fs.lstat(absTo).catch(() => null);
    if (stTo) throw new VfsConflictError("A file or directory with that name already exists");
    if (st.isDirectory()) {
      // Refuse a tree that contains a link: copying it either follows the link
      // (escape) or silently changes what the operator copied. Neither is honest.
      const links = await findSymlinksInside(absFrom);
      if (links.length > 0) throw new VfsConflictError("A directory containing symbolic links cannot be copied");
      await fs.cp(absFrom, absTo, { recursive: true, errorOnExist: true, force: false, dereference: false });
      return;
    }
    if (!st.isFile()) throw new VfsDeniedError("Special files cannot be copied");
    await fs.copyFile(absFrom, absTo, fsConstants.COPYFILE_EXCL);
  }

  async remove(pathKey: string, opts?: { recursive?: boolean }): Promise<void> {
    if (pathKey === "") throw new VfsConflictError("The root itself cannot be deleted");
    const abs = await this.jail(pathKey, { mustExist: true });
    const st = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new VfsNotFoundError();
      throw err;
    });
    if (st.isSymbolicLink()) throw new VfsDeniedError("Symbolic links are not deleted through RackMap");
    if (!st.isDirectory()) {
      try {
        await fs.unlink(abs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EACCES" || code === "EPERM") {
          throw new VfsDeniedError("The filesystem or its permissions refused the deletion");
        }
        throw err;
      }
      return;
    }
    const kids = await fs.readdir(abs);
    if (kids.length > 0 && !opts?.recursive) throw new VfsConflictError("Directory is not empty");
    if (kids.length > 0) {
      const links = await findSymlinksInside(abs);
      if (links.length > 0) {
        throw new VfsConflictError("A directory containing symbolic links must be emptied manually");
      }
    }
    await fs.rmdir(abs);
    // rmdir only succeeds when empty, which is the whole point of the checks above.
  }

  /** CAS: the cheap etag of the current content must equal the caller's token. */
  private async assertCas(pathKey: string, expectedHash: string): Promise<void> {
    const changed = new VfsConflictError(
      "The file changed since you read it. Reload to merge, or keep your copy (409).",
    );
    const abs = await this.jail(pathKey, { mustExist: true }).catch(() => null);
    if (abs === null) throw changed;
    const st = await fs.lstat(abs).catch(() => null);
    if (!st?.isFile()) throw changed;
    if (st.size > CHEAP_ETAG_MAX_BYTES) {
      throw new VfsConflictError("This file is above the compare-and-set ceiling — delete and re-create it instead");
    }
    const current = await sha256Of(abs);
    if (current === null || current !== expectedHash) throw changed;
  }
}

/* ── small helpers ────────────────────────────────────────────────────────── */

function parentOf(key: string): string {
  const idx = key.lastIndexOf("/");
  return idx < 0 ? "" : key.slice(0, idx);
}

function parseToken(token?: string | null): number {
  if (!token) return 0;
  const m = /^t:(\d+)$/.exec(token);
  return m ? Math.max(0, Math.min(Number(m[1]), 1e9)) : 0;
}

async function sha256Of(abs: string): Promise<string | null> {
  try {
    const h = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
      const rs = createReadStream(abs);
      rs.on("data", (chunk) => h.update(chunk));
      rs.on("end", () => resolve());
      rs.on("error", () => reject(new Error("hash failed")));
    });
    return `sha256:${h.digest("hex")}`;
  } catch {
    return null;
  }
}

async function refuseSymlinkTarget(abs: string): Promise<void> {
  const st = await fs.lstat(abs).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (st?.isSymbolicLink()) throw new VfsDeniedError("Symbolic links are never followed in a file root");
}

/** BFS for symlink descendants, hop-bounded (used by the destructive paths). */
export async function findSymlinksInside(dir: string, budget = 5_000): Promise<string[]> {
  const queue = [dir];
  let seen = 0;
  while (queue.length > 0 && seen < budget) {
    const d = queue.shift()!;
    seen++;
    let names: string[];
    try {
      names = await fs.readdir(d);
    } catch {
      continue;
    }
    for (const name of names) {
      const abs = path.join(d, name);
      const st = await fs.lstat(abs).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) return [abs];
      if (st.isDirectory()) queue.push(abs);
    }
  }
  return [];
}

/** Re-exported for the browse route's `tree` builder (same jail, bounded depth). */
export async function walkWithinJail(
  vfs: FsLocalVfs,
  dirPath: string,
  depth: number,
  budget: number,
): Promise<Array<{ entry: VfsEntry; depth: number }>> {
  const out: Array<{ entry: VfsEntry; depth: number }> = [];
  const queue: Array<{ path: string; depth: number }> = [{ path: dirPath, depth: 0 }];
  while (queue.length > 0 && out.length < budget) {
    const item = queue.shift()!;
    const page = await vfs.list(item.path, { limit: Math.min(500, budget - out.length) });
    for (const entry of page.entries) {
      if (entry.symlink) continue;
      out.push({ entry, depth: item.depth });
      if (out.length >= budget) return out;
      if (entry.type === "dir" && item.depth + 1 < depth) queue.push({ path: entry.path, depth: item.depth + 1 });
    }
  }
  return out;
}

export { joinRel };
