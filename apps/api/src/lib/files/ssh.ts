import path from "node:path";
import { Readable } from "node:stream";
import type { SFTPWrapper, Stats } from "ssh2";
import { SshError, sshErrorToHttp } from "../../services/ssh.service.js";
import { withFileSshSftp, SftpSubsystemUnavailable, type HoldConnection } from "./ssh-pool.js";
import {
  VfsConflictError,
  VfsDeniedError,
  VfsNotFoundError,
  VfsNotSupportedError,
  VfsQuotaError,
  VfsUnavailableError,
  safeErrorDetail,
  type Vfs,
  type VfsCapabilities,
  type VfsEntry,
  type VfsListOpts,
  type VfsListPage,
  type VfsOpenOpts,
  type VfsWriteOpts,
} from "./types.js";
import { joinRel, sanitizeRelativePath } from "./paths.js";
import { entryFromDir, entryFromFile, isHiddenName, namesFromLongname, posixOf, sortEntries } from "./mappers.js";

/**
 * `SshVfs` — a directory on a server RackMap ALREADY manages, over the SSH
 * **sftp subsystem** (`client.sftp()`), using the credentials `connectToServer()`
 * already resolves (vault, keys, host-key policy). Nothing is ever installed:
 * if sshd exports no sftp subsystem this adapter throws `VfsUnsupportedError`
 * ("SSH SFTP subsystem unavailable — this server allows exec only") which the
 * route maps to 409 with a hint. The agentless guarantee is the reason this
 * adapter does NOT degrade to `exec`-based listing in v1: inventing a
 * shell-parsing file browser is how you get a parser differential on someone
 * else's box, and the operator deserves a clear "no" over a clever maybe.
 *
 * ── The jail ─────────────────────────────────────────────────────────────
 * The root's base path is resolved ONCE per connection via sftp `realpath`, and
 * every operation then joins the sanitised relative path onto that absolute base
 * (paths.ts `sanitizeRelativePath` did the reject-based work; there is no
 * `..`/absolute/backslash NFD trick left to exploit). Before that join is used,
 * each component is `lstat`ed from the base down and ANY symlink component is
 * refused — the same L2 rule as the local adapter, expressed in sftp verbs.
 * `realpath` containment (L3) is checked against the resolved base. The final
 * open passes `flags: "r"` on a regular file the adapter just `lstat`ed; sftp has
 * no `O_NOFOLLOW` verb, which is stated as a residual risk in docs/files.md
 * (the same TOCTOU class the local adapter documents, in a remote filesystem
 * where a local attacker is needed anyway).
 *
 * ── Honesty table for this backend (`capabilities`) ──────────────────────
 *  - `ranges: true` — sftp reads take a (start, length) window natively.
 *  - `cas: false` — sftp has no conditional write. A caller wanting compare-and-set
 *    on an ssh root gets a refusal, not a silently ignored token.
 *  - `copy: false` — SSH FP copy is an OpenSSH extension RackMap could not
 *    detect or verify across vendors; a copy would be a GET+PUT through RackMap
 *    (bytes on the wire twice), which belongs in fm-ops' explicit copy flow.
 *  - Connections are pooled (see `ssh-pool.ts`): a warm browse reuses the
 *    authenticated client INSTEAD of paying a full handshake per call. That
 *    is safe only because the pool re-verifies the pinned host key, the
 *    Server row's `updatedAt`, and soft-deletion on EVERY reuse, destroys the
 *    entry when any of them moved, and never pools an endpoint without a
 *    host-key pin. New connections still go through `connectToServer()` in
 *    full. `FILES_SSH_POOL_ENABLED=false` restores the old fresh-connection
 *    behavior exactly.
 */

export interface SshVfsOptions {
  serverId: number;
  /** Absolute path registered for the root (validated at registration). */
  basePath: string;
  /** FILES_MAX_LIST. */
  maxList: number;
  /** FILES_MAX_DOWNLOAD_MB in bytes. */
  maxReadBytes: number;
  /** FILES_SSH_TIMEOUT_MS — connection ready timeout. */
  connectTimeoutMs?: number;
  /** FILES_READ_DIR_TIMEOUT_MS — per-operation timeout. */
  opTimeoutMs?: number;
}

/** sftp status codes we branch on (draft-ietf-secsh-filexfer-02 §9.3). */
const SFTP_EOF = 1;
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const SFTP_FAILURE = 4;
const SFTP_BAD_MESSAGE = 5;
const SFTP_NO_CONNECTION = 6;
const SFTP_OP_UNSUPPORTED = 8;

/** How often `writeSftpBuffer` checks whether the write is still flushing bytes. */
const SFTP_WRITE_POLL_MS = 500;

/**
 * How long an sftp write may stop making progress before it is called dead.
 * Generous on purpose: one `sftp.write()` covers a whole in-memory payload, so
 * "no progress" on a big upload over a slow link is normal for a while.
 */
const SFTP_WRITE_IDLE_MS = 60_000;

class SftpError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = "SftpError";
  }
}

/** Turn a wire error into the honest operator sentence (no path beyond the request's own). */
function sftpFailure(err: unknown): Error {
  if (err instanceof SftpError) {
    switch (err.code) {
      case SFTP_NO_SUCH_FILE:
        return new VfsNotFoundError();
      case SFTP_PERMISSION_DENIED:
        return new VfsDeniedError("The SSH user is not allowed to read or write that path on the server");
      case SFTP_OP_UNSUPPORTED:
        return new VfsNotSupportedError("The server's SFTP implementation refuses this operation");
      case SFTP_BAD_MESSAGE:
      case SFTP_FAILURE:
        return new VfsConflictError(safeErrorDetail(err, "The server refused the file operation"));
      default:
        return new VfsUnavailableError(safeErrorDetail(err, "The SSH connection to the server failed"));
    }
  }
  if (err instanceof SshError) {
    const mapped = sshErrorToHttp(err);
    return new VfsUnavailableError(mapped.message);
  }
  return new VfsUnavailableError(safeErrorDetail(err, "SSH file request failed"));
}

/** SFTP reports times in whole seconds, and may omit them; entries take milliseconds. */
const mtimeMsOf = (attrs: Stats): number | null => (attrs.mtime === undefined ? null : attrs.mtime * 1000);

/** A download nobody has read from for this long is abandoned, not slow. */
const READ_STALL_MS = 10 * 60_000;

/** Settles once `stream` has ended, failed or been cancelled; a stalled one is destroyed. */
export function readFinished(stream: Readable & { bytesRead?: number }, stallMs = READ_STALL_MS): Promise<void> {
  return new Promise((resolve) => {
    let last = -1;
    const timer = setInterval(() => {
      if (stream.bytesRead === last) stream.destroy(new Error("The download stalled"));
      last = stream.bytesRead ?? 0;
    }, stallMs);
    timer.unref();
    const done = () => {
      clearInterval(timer);
      resolve();
    };
    for (const event of ["end", "error", "close"]) stream.once(event, done);
  });
}

export class SshVfs implements Vfs {
  readonly kind = "ssh" as const;
  readonly capabilities: VfsCapabilities = {
    write: true,
    mkdir: true,
    rename: true,
    copy: false,
    delete: true,
    listRecursive: false,
    ranges: true,
    stat: true,
    virtualDirs: false,
    cas: false,
    external: [
      // The sftp SERVER on the far host is a real external requirement. RackMap
      // installs nothing: when it is missing the capability degrades with a
      // clear message (RESEARCH §1 — 'remote-host', never 'rackmap').
      { where: "remote-host", binary: "sftp-server (sshd sftp subsystem)", neededFor: "all file access" },
    ],
  };

  private readonly o: SshVfsOptions;

  constructor(opts: SshVfsOptions) {
    this.o = opts;
  }

  /**
   * THE ONLY WIRE-TOUCHING FUNCTION in this file: obtain an sftp session
   * (pooled keep-alive — see ssh-pool.ts for the reuse contract), run `fn`,
   * release. Everything below it is pure argument-mapping over an
   * `SFTPWrapper`, which is what makes the mapping code testable with a fake
   * wrapper and keeps "what is untested" to this one function (see the
   * report). With FILES_SSH_POOL_ENABLED=false this is byte-for-byte the old
   * "connect per call" behavior.
   */
  private async withSftp<T>(fn: (sftp: SFTPWrapper, hold: HoldConnection) => Promise<T>): Promise<T> {
    try {
      const { result } = await withFileSshSftp(
        this.o.serverId,
        this.o.opTimeoutMs ?? 15_000,
        fn,
      );
      return result;
    } catch (err) {
      if (err instanceof SftpSubsystemUnavailable) {
        throw new VfsNotSupportedError("SSH SFTP subsystem unavailable — this server allows exec only");
      }
      throw sftpFailure(err);
    }
  }

  /** `realpath` of the root base, once per operation-set (also proves it exists). */
  private async resolvedBase(sftp: SFTPWrapper): Promise<string> {
    const abs = await new Promise<string>((resolve, reject) => {
      sftp.realpath(this.o.basePath, (err, real) => (err ? reject(err) : resolve(real)));
    }).catch((err: unknown) => {
      throw sftpFailure(err);
    });
    const norm = path.posix.resolve(abs);
    const want = path.posix.resolve(this.o.basePath);
    if (norm !== want) {
      // The registered base resolved to something else (it is a symlink, or the
      // server's view moved). Refuse rather than browse a different directory
      // than the admin registered.
      throw new VfsDeniedError("The file root's base path resolves to a different directory than registered");
    }
    return want;
  }

  /** L2 over sftp: lstat every component under the base, refuse any symlink. */
  private async jail(sftp: SFTPWrapper, base: string, pathKey: string, mustExist: boolean): Promise<string> {
    if (pathKey === "") return base;
    const safe = sanitizeRelativePath(pathKey);
    let current = base;
    for (let i = 0; i < safe.segments.length; i++) {
      current = path.posix.join(current, safe.segments[i]!);
      const isFinal = i === safe.segments.length - 1;
      try {
        const st = await this.lstat(sftp, current);
        if (isSymbolicLinkMode(st)) {
          throw new VfsDeniedError("Symbolic links are never followed in a file root");
        }
      } catch (err) {
        if (err instanceof VfsDeniedError) throw err;
        if (err instanceof SftpError && err.code === SFTP_NO_SUCH_FILE) {
          if (isFinal && !mustExist) return current;
          if (isFinal) throw new VfsNotFoundError();
          throw new VfsNotFoundError(`Parent directory does not exist on the server: ${safe.segments.slice(0, i + 1).join("/")}`);
        }
        throw err;
      }
    }
    return current;
  }

  private lstat(sftp: SFTPWrapper, abs: string): Promise<Stats> {
    return new Promise((resolve, reject) => {
      sftp.lstat(abs, (err, stats) => (err ? reject(toSftpError(err)) : resolve(stats)));
    });
  }

  private async entryFor(
    sftp: SFTPWrapper,
    dirKey: string,
    rawName: string,
    abs: string,
    attrs: Stats,
    longname?: string,
  ): Promise<VfsEntry> {
    const entry = await this.entryFromAttrs(sftp, dirKey, rawName, abs, attrs);
    // Every sftp attribute is optional on the wire; say nothing rather than "0000 root".
    if (attrs.mode === undefined || attrs.uid === undefined || attrs.gid === undefined) return entry;
    return { ...entry, posix: posixOf(attrs.mode, attrs.uid, attrs.gid, namesFromLongname(longname)) };
  }

  private async entryFromAttrs(sftp: SFTPWrapper, dirKey: string, rawName: string, abs: string, attrs: Stats): Promise<VfsEntry> {
    if (isSymbolicLinkMode(attrs)) {
      const target = await new Promise<string | null>((resolve) => {
        sftp.readlink(abs, (err, t) => resolve(err ? null : t.normalize("NFC")));
      });
      const e = entryFromFile(dirKey, rawName, null, mtimeMsOf(attrs), { symlink: true, symlinkTarget: target, sniff: false });
      e.mimeType = null;
      return e;
    }
    if (attrs.isDirectory()) return entryFromDir(dirKey, rawName, mtimeMsOf(attrs));
    if (!attrs.isFile()) return entryFromFile(dirKey, rawName, null, mtimeMsOf(attrs), { sniff: false });
    return entryFromFile(dirKey, rawName, attrs.size ?? null, mtimeMsOf(attrs));
  }

  async list(dirPath: string, opts?: VfsListOpts): Promise<VfsListPage> {
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const abs = await this.jail(sftp, base, dirPath, true);
      const dirStat = await this.lstat(sftp, abs).catch((err: unknown) => {
        if (err instanceof SftpError && err.code === SFTP_NO_SUCH_FILE) throw new VfsNotFoundError(`No such directory: /${dirPath}`);
        throw err;
      });
      if (isSymbolicLinkMode(dirStat)) throw new VfsDeniedError("Symbolic links are never followed in a file root");
      if (!dirStat.isDirectory()) throw new VfsConflictError("Not a directory");
      const rows = await new Promise<Array<{ filename: string; longname: string; attrs: Stats }>>((resolve, reject) => {
        sftp.readdir(abs, (err, list) =>
          err
            ? reject(toSftpError(err))
            : resolve(
                list.map((r) => ({
                  // readdir gives the RAW name and a parsed attrs; `longname`
                  // is read only for the owner and group names.
                  filename: r.filename,
                  longname: r.longname,
                  attrs: r.attrs,
                })),
              ),
        );
      });
      const includeHidden = opts?.includeHidden ?? false;
      let entries: VfsEntry[] = [];
      for (const row of rows) {
        if (row.filename === "." || row.filename === "..") continue;
        if (!includeHidden && isHiddenName(row.filename)) continue;
        entries.push(await this.entryFor(sftp, dirPath, row.filename, path.posix.join(abs, row.filename), row.attrs, row.longname));
      }
      // readdir has no server-side paging; `listRecursive: false` and the cap
      // below are the honest version of "we did not fetch forever".
      entries = sortEntries(entries);
      const limit = Math.max(1, Math.min(opts?.limit ?? this.o.maxList, this.o.maxList));
      const truncated = entries.length > limit;
      return { entries: entries.slice(0, limit), nextToken: truncated ? `t:${limit}` : null };
    });
  }

  async statFile(pathKey: string): Promise<VfsEntry | null> {
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const abs = await this.jail(sftp, base, pathKey, false);
      const attrs = await this.lstat(sftp, abs).catch((err: unknown) => {
        if (err instanceof SftpError && err.code === SFTP_NO_SUCH_FILE) return null;
        throw err;
      });
      if (!attrs) return null;
      const safe = sanitizeRelativePath(pathKey);
      const name = safe.segments[safe.segments.length - 1]!;
      const parentKey = safe.segments.slice(0, -1).join("/");
      return this.entryFor(sftp, parentKey, name, abs, attrs);
    });
  }

  /** Vfs.stat: the root itself is a directory that exists iff `realpath` answered. */
  async stat(pathKey: string): Promise<VfsEntry | null> {
    if (pathKey !== "") return this.statFile(pathKey);
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const st = await this.lstat(sftp, base);
      return {
        path: "",
        utf8Name: "/",
        name: "/",
        type: "dir" as const,
        virtualDir: false,
        bytes: 0,
        mtime: st.mtime ? new Date(st.mtime * 1000).toISOString() : null,
        etag: null,
        symlink: false,
        symlinkTarget: null,
        mimeType: null,
      };
    });
  }

  async readBytes(pathKey: string, max: number): Promise<Buffer> {
    const info = await this.statFile(pathKey);
    if (!info) throw new VfsNotFoundError();
    if (info.symlink) throw new VfsDeniedError("Symbolic links are never followed in a file root");
    if (info.type === "dir") throw new VfsConflictError("Cannot read a directory");
    if (info.bytes !== null && info.bytes > max) {
      throw new VfsQuotaError(`File is ${info.bytes} bytes, above the ${max}-byte limit for this kind of read`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const stream = await this.open(pathKey);
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new VfsQuotaError(`File grew past the ${max}-byte read limit mid-transfer`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }

  async read(pathKey: string): Promise<Buffer> {
    return this.readBytes(pathKey, this.o.maxReadBytes);
  }

  async open(pathKey: string, opts?: VfsOpenOpts): Promise<ReadableStream<Uint8Array>> {
    if (pathKey === "") throw new VfsConflictError("Cannot read a directory");
    return this.withSftp(async (sftp, hold) => {
      const base = await this.resolvedBase(sftp);
      const abs = await this.jail(sftp, base, pathKey, true);
      const st = await this.lstat(sftp, abs).catch((err: unknown) => {
        if (err instanceof SftpError && err.code === SFTP_NO_SUCH_FILE) throw new VfsNotFoundError();
        throw err;
      });
      if (isSymbolicLinkMode(st)) throw new VfsDeniedError("Symbolic links are never followed in a file root");
      if (st.isDirectory()) throw new VfsConflictError("Cannot read a directory");
      if (!st.isFile()) throw new VfsDeniedError("Special files (devices, sockets, FIFOs) cannot be read through Files");
      const range = opts?.range;
      const start = Math.max(0, range?.start ?? 0);
      const end = range?.end === null || range?.end === undefined ? null : Math.max(start, range.end);
      // ssh2's read stream honours {start,end}; end is INCLUSIVE, like the VFS contract.
      const nodeStream = sftp.createReadStream(abs, {
        start,
        ...(end !== null ? { end } : {}),
        highWaterMark: 64 * 1024,
      });
      nodeStream.on("error", () => {
        /* surfaced through the stream consumer */
      });
      // The bytes are read after this function returned: keep the connection until then.
      hold(readFinished(nodeStream));
      return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    });
  }

  async write(pathKey: string, data: Buffer | ReadableStream<Uint8Array>, opts?: VfsWriteOpts): Promise<VfsEntry> {
    if (pathKey === "") throw new VfsConflictError("Cannot overwrite the root itself");
    if (opts?.expectedHash) {
      throw new VfsNotSupportedError("SFTP cannot verify previous content before writing, so compare-and-set is refused rather than ignored");
    }
    const payload = Buffer.isBuffer(data) ? data : await bufferFromWebStream(data, this.o.maxReadBytes);
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const abs = await this.jail(sftp, base, pathKey, false);
      const existing = await this.lstat(sftp, abs).catch(() => null);
      if (existing && isSymbolicLinkMode(existing)) throw new VfsDeniedError("Symbolic links are never followed in a file root");
      if (existing?.isDirectory()) throw new VfsConflictError("A directory with that name already exists");
      // Plain overwrite is the contract when no `expectedHash` was supplied (a
      // compare-and-set request is refused above, since sftp has no conditional
      // write). 0644 matches what a shell redirect would create; RackMap never
      // chmods a path it just validated.
      await writeSftpBuffer(sftp, abs, payload);
      const safe = sanitizeRelativePath(pathKey);
      const name = safe.segments[safe.segments.length - 1]!;
      return entryFromFile(safe.segments.slice(0, -1).join("/"), name, payload.length, Date.now());
    });
  }

  async mkdir(pathKey: string): Promise<VfsEntry> {
    if (pathKey === "") throw new VfsConflictError("The root already exists");
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const abs = await this.jail(sftp, base, pathKey, false);
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(abs, { mode: 0o755 }, (err) => (err ? reject(toSftpError(err)) : resolve()));
      });
      const safe = sanitizeRelativePath(pathKey);
      return entryFromDir(safe.segments.slice(0, -1).join("/"), safe.segments[safe.segments.length - 1]!, Date.now());
    });
  }

  async rename(fromKey: string, toKey: string): Promise<void> {
    if (fromKey === "" || toKey === "") throw new VfsConflictError("The root itself cannot be renamed");
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const absFrom = await this.jail(sftp, base, fromKey, true);
      const absTo = await this.jail(sftp, base, toKey, false);
      const stFrom = await this.lstat(sftp, absFrom);
      if (isSymbolicLinkMode(stFrom)) throw new VfsDeniedError("Symbolic links cannot be renamed");
      const stTo = await this.lstat(sftp, absTo).catch(() => null);
      if (stTo) throw new VfsConflictError("A file or directory with that name already exists");
      await new Promise<void>((resolve, reject) => {
        sftp.rename(absFrom, absTo, (err) => (err ? reject(toSftpError(err)) : resolve()));
      });
    });
  }

  async copy(): Promise<void> {
    throw new VfsNotSupportedError(
      "Server-side copy is not available over SFTP — download and re-upload, or wait for the copy flow in a later Files release",
    );
  }

  async remove(pathKey: string, opts?: { recursive?: boolean }): Promise<void> {
    if (pathKey === "") throw new VfsConflictError("The root itself cannot be deleted");
    return this.withSftp(async (sftp) => {
      const base = await this.resolvedBase(sftp);
      const abs = await this.jail(sftp, base, pathKey, true);
      const st = await this.lstat(sftp, abs);
      if (isSymbolicLinkMode(st)) throw new VfsDeniedError("Symbolic links are not deleted through RackMap");
      if (st.isDirectory()) {
        const rows = await new Promise<Array<{ filename: string }>>((resolve, reject) => {
          sftp.readdir(abs, (err, list) => (err ? reject(toSftpError(err)) : resolve(list)));
        });
        const kids = rows.filter((r) => r.filename !== "." && r.filename !== "..");
        if (kids.length > 0 && !opts?.recursive) throw new VfsConflictError("Directory is not empty");
        if (kids.length > 0) {
          // Same rule as the local adapter: never recurse through a tree that
          // contains a link, or "delete a directory" becomes "delete elsewhere".
          for (const kid of kids) {
            const kidSt = await this.lstat(sftp, path.posix.join(abs, kid.filename)).catch(() => null);
            if (kidSt && isSymbolicLinkMode(kidSt)) {
              throw new VfsConflictError("A directory containing symbolic links must be emptied manually");
            }
          }
          throw new VfsConflictError("Recursive deletion of non-empty directories is not supported over SFTP yet");
        }
        await new Promise<void>((resolve, reject) => {
          sftp.rmdir(abs, (err) => (err ? reject(toSftpError(err)) : resolve()));
        });
        return;
      }
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(abs, (err) => (err ? reject(toSftpError(err)) : resolve()));
      });
    });
  }
}

/* ── pure helpers (unit-tested with canned Stats objects) ─────────────────── */

/**
 * `lstat` mode bits from an sftp `Stats`. ssh2 exposes `isSymbolicLink()` on a
 * `Stats` from `lstat`, but SFTP's ATTR itself has no type bits — so the check
 * is defensive against BOTH shapes (a shim/older server may hand back attrs with
 * S_IFLNK set in `mode`, and a fake wrapper in tests sets either).
 */
export function isSymbolicLinkMode(attrs: { isSymbolicLink?(): boolean; mode?: number }): boolean {
  if (typeof attrs.isSymbolicLink === "function" && attrs.isSymbolicLink()) return true;
  if (typeof attrs.mode !== "number") return false;
  // S_IFLNK = 0o120000; test the file-type nibble, not a bit test.
  return (attrs.mode & 0o170000) === 0o120000;
}

/**
 * Map a wire error onto a usable code. ssh2 gives SFTP status errors as
 * `Error` with a numeric `code` property for the status; anything string-coded
 * is a local/socket failure (unreachable), which stays UNAVAILABLE.
 */
/**
 * Write a buffer through an sftp WriteStream and resolve when the bytes are
 * durably handed to the server.
 *
 * This deliberately does NOT wait for `"finish"`. ssh2's `WriteStream._final()`
 * calls `destroy()` before invoking its callback
 * (`lib/protocol/SFTP.js`: `if (this.autoClose) this.destroy(); cb();`), and
 * Node >= 20 refuses to emit `"finish"` on a stream that was destroyed before
 * its ending finished — the callback runs, `writableFinished` stays `false`,
 * and a `finish`-only await NEVER settles. Observed in production on Node 24:
 * every successful SFTP write committed to the database, flushed every byte to
 * the far host (`bytesWritten === payload.length`) and then hung until the
 * nginx `proxy_read_timeout` returned 504 — while the DB row and blob said the
 * file was saved. `close` is what ssh2 actually emits, so `close` is what we
 * wait for, and we verify the flush instead of trusting the event.
 *
 * `error` still wins when both fire (ssh2 destroys before reporting a failed
 * write). A `close` that arrives before every byte left the socket is a
 * truncated write, so it rejects instead of silently reporting success.
 *
 * Exported for the unit test: it drives a canned stream rather than a live
 * sftp session, which is the same reason `isSymbolicLinkMode` is exported.
 */
/**
 * Write a Buffer through an sftp WriteStream and settle only once the whole
 * payload is known to have reached the far host.
 *
 * Never await `"finish"` on an sftp stream. ssh2 constructs `WriteStream` with
 * `emitClose: false, autoDestroy: false` and its `_final()` calls `destroy()`
 * before running its own callback (`lib/protocol/SFTP.js`:
 * `if (this.autoClose) this.destroy(); cb();`). A Writable destroyed before its
 * ending completes does not emit `"finish"`, so such a promise NEVER settles.
 * This was live in production: bytes were written, the DB version row was
 * committed, and the HTTP response was never sent — nginx logged 499/504 while
 * the event loop stayed healthy.
 *
 * What ssh2 does emit is `"close"`, by hand, from `closeStream()` after the
 * server has acknowledged `close(handle)` — a genuinely durable signal. So this
 * resolves on `"finish"` (any other stream contract) or on `"close"` backed by
 * ssh2's acknowledged-byte count, and adds a stall guard because ssh2 reports a
 * dead channel on the SFTP wrapper rather than on the stream, leaving a write
 * with no terminal event at all.
 */
export async function writeSftpBuffer(
  sftp: Pick<SFTPWrapper, "createWriteStream">,
  absPath: string,
  payload: Buffer,
  opts: { mode?: number; idleTimeoutMs?: number } = {},
): Promise<void> {
  const nodeStream = sftp.createWriteStream(absPath, { flags: "w", mode: opts.mode ?? 0o644 });
  /**
   * ssh2 maintains `bytesWritten` on the WriteStream itself (`SFTP.js`: it is
   * initialised to 0 and incremented in the `sftp.write()` acknowledgement
   * callback), so it counts bytes the far side has ACKNOWLEDGED — stronger
   * evidence than any local counter. Node's `Writable` exposes no such property
   * and ssh2's type declaration omits it, hence the cast.
   */
  const acknowledgedBytes = (): number =>
    (nodeStream as unknown as { bytesWritten?: number }).bytesWritten ?? 0;
  let timer: NodeJS.Timeout | undefined;
  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  let failed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const settle = (fn: () => void) => {
        stopTimer();
        nodeStream.off("close", onClose).off("finish", onFinish);
        fn();
      };
      const fail = (err: Error) => settle(() => reject(err));
      // `"finish"` is Node's promise that every byte reached the sink, which is
      // sufficient on its own for any stream that gets that far.
      const onFinish = () => settle(resolve);
      /**
       * ssh2 reaches `"close"` WITHOUT ever emitting `"finish"` (see the note on
       * this function), so the close event alone proves nothing about the payload.
       * Trust it only when the acknowledged-byte count matches the payload.
       */
      const onClose = () => {
        if (failed) return; // the 'error' listener already rejected
        if (nodeStream.writableEnded && acknowledgedBytes() === payload.length) {
          settle(resolve);
          return;
        }
        fail(
          new SftpError(
            SFTP_NO_CONNECTION,
            `The SFTP connection closed after ${acknowledgedBytes()} of ${payload.length} bytes`,
          ),
        );
      };
      nodeStream.on("error", (err: Error) => {
        failed = true;
        fail(toSftpError(err));
      });
      nodeStream.on("close", onClose);
      nodeStream.on("finish", onFinish);
      // The stall guard: because a severed channel may produce no event here at
      // all, poll the acknowledged-byte count and fire only when progress
      // STOPS. A slow-but-alive upload is never cut off. The budget is its own
      // generous constant rather than `opTimeoutMs`, because ssh2 bumps
      // `bytesWritten` once per in-flight write request, so a large upload over
      // a slow link legitimately shows no progress for a long stretch.
      const budget = opts.idleTimeoutMs ?? SFTP_WRITE_IDLE_MS;
      if (budget > 0) {
        // Fine-grained enough to be useful for a short budget, coarse enough to
        // be free for the default one.
        const pollMs = Math.min(SFTP_WRITE_POLL_MS, Math.max(25, Math.ceil(budget / 4)));
        let lastBytes = -1;
        let idleMs = 0;
        timer = setInterval(() => {
          const written = acknowledgedBytes();
          if (written !== lastBytes) {
            lastBytes = written;
            idleMs = 0;
            return;
          }
          idleMs += pollMs;
          if (idleMs >= budget) fail(new SftpError(SFTP_NO_CONNECTION, "The SFTP write stalled"));
        }, pollMs);
        timer.unref?.();
      }
      nodeStream.end(payload);
    });
  } finally {
    stopTimer();
    // No-op when ssh2 already destroyed the stream (autoClose, the default).
    if (!nodeStream.destroyed) nodeStream.destroy();
  }
}

export function toSftpError(err: unknown): Error {
  if (err instanceof SftpError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") return new SftpError(code, safeErrorDetail(err, "SFTP request failed"));
  if (err instanceof Error) {
    // Older/newer ssh2 carries the status in the message ("No such file", …).
    const m = err.message.toLowerCase();
    if (m.includes("no such file")) return new SftpError(SFTP_NO_SUCH_FILE, err.message);
    if (m.includes("permission denied")) return new SftpError(SFTP_PERMISSION_DENIED, err.message);
    if (m.includes("end of file")) return new SftpError(SFTP_EOF, err.message);
    if (m.includes("unsupported")) return new SftpError(SFTP_OP_UNSUPPORTED, err.message);
    if (m.includes("connection")) return new SftpError(SFTP_NO_CONNECTION, err.message);
  }
  return new VfsUnavailableError(safeErrorDetail(err, "SSH file request failed"));
}

async function bufferFromWebStream(stream: ReadableStream<Uint8Array>, max: number): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new VfsQuotaError(`Payload is above the ${max}-byte limit for this backend`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export { joinRel as sshJoinRel };
