/**
 * The Files VFS contract (T5 `fm-core`). This file is an API contract: the
 * wave-2/3 slices (fm-view, fm-edit, fm-ops, fm-jobs) import these exact types,
 * so changing a field means changing every worktree that quotes it.
 *
 * One interface, three backends (`local`, `s3`, `ssh`). Everything the Files
 * feature does — browsing, the editor, the gallery, backups, version history —
 * speaks this interface and nothing else. Paths are ALWAYS root-relative,
 * slash-separated, with no leading slash; the boundary translator and jail is
 * `paths.ts` (`assertRelativePath` + `resolveWithin`), and an adapter trusts
 * nothing else about its input.
 *
 * ── Three rules that shape the interface (see AGENT-BRIEF-T5-RESEARCH §2/§9) ──
 *  1. **Memory on this box is 14 GB with swap nearly full.** `open()` (streams)
 *     is the normal read path; `readBytes(path, max)` exists for the editor and
 *     is capped by the CALLER. `read(path)` is a documented convenience alias
 *     with a fixed 64 MB ceiling that throws rather than grow. Streaming writes
 *     (`write` accepts a ReadableStream) keep archive/backup paths from ever
 *     buffering a whole file.
 *  2. **A capability check is a value, not a `typeof`.** Callers branch on
 *     `capabilities` (plus the root's `readOnly` flag, enforced once in
 *     `context.ts`), never on `typeof vfs.write`, because the backends
 *     genuinely differ: S3 has no directories (`virtualDir` entries), no atomic
 *     rename, no mtime on synthesized prefixes.
 *  3. **No binary in RackMap's own container is ever required.** The API image
 *     is `node:24-alpine` + `postgresql18-client` + `openssh-keygen`: there is
 *     no tar/gzip/rsync/unzip inside it, and the core spawns nothing anyway
 *     (pure JS: `fs`, `ssh2`, the object-store seam). `capabilities.external`
 *     describes only binaries the REMOTE host must already have for the
 *     exec-fallback — it is operator-facing honesty, not an install list (the
 *     agentless guarantee: if a capability is missing that stays missing, with
 *     a clear message).
 */

export type VfsKind = "local" | "s3" | "ssh";

export interface VfsEntry {
  /**
   * Root-relative, slash separated, no leading slash. "" = the root itself.
   * ALWAYS NFC-normalised — hash/store this as the key (a version-store path
   * like `FileEntry.pathHash` is keyed on it). Do filesystem I/O with
   * `utf8Name`, because APFS/SMB hand back NFD and one file would otherwise
   * become two version rows. (RESEARCH §2.)
   */
  path: string;
  /** Raw name bytes as the backend reported them, for I/O and `Content-Disposition`. */
  utf8Name: string;
  /** NFC name — what the UI displays. Equal to `utf8Name` on normal filesystems. */
  name: string;
  type: "file" | "dir";
  /**
   * True for a SYNTHESIZED prefix (only possible on s3: S3 has no directories,
   * a "dir" is a `CommonPrefixes` entry). Such an entry has `bytes: null`,
   * `mtime: null`, `etag: null` — never a fabricated 0-byte "empty dir", and it
   * cannot be renamed, emptied, or restored onto (RESEARCH §9).
   */
  virtualDir: boolean;
  /** null = unknown (s3 synthesized dirs, backends that do not report size). */
  bytes: number | null;
  /** ISO-8601, null if the backend does not report it. */
  mtime: string | null;
  /**
   * Opaque compare-and-set token: `sha256:<hex>` for local, S3 ETag for s3.
   * NEVER compare an s3 ETag that contains "-" (multipart) against a local hash
   * to decide equality — a composite ETag is not an MD5 of the body
   * (RESEARCH §9; the object-store seam already encodes this).
   */
  etag: string | null;
  /** local/ssh only; true = a symlink. Refused as an I/O target, listed as metadata. */
  symlink: boolean;
  /**
   * `readlink` text for a symlink entry (never resolved, never followed — it is
   * metadata, in the same category as the read-only block-device view: an
   * operator may learn a link POINTS outside, and that is exactly the fact they
   * need). null for non-symlinks and for backends that do not report it.
   * A symlink entry is always reported with `type: "file"` and `bytes: null`,
   * because following the link to learn "is it a directory?" is precisely what
   * the jail forbids; the UI renders it as a shortcut.
   */
  symlinkTarget: string | null;
  mimeType: string | null;
  /**
   * Mode and ownership, on local and ssh entries. Names are null when the
   * backend reports only ids. Absent on s3, which has no such thing.
   */
  posix?: VfsPosix;
}

export interface VfsPosix {
  /** Four octal digits, e.g. "0755". */
  mode: string;
  uid: number;
  gid: number;
  owner: string | null;
  group: string | null;
}

export interface VfsListPage {
  entries: VfsEntry[];
  /** Opaque continuation token (s3 passes the backend token through verbatim). null = done. */
  nextToken: string | null;
}

/** An external binary a backend leans on. Only ever a REMOTE-host binary in core. */
export interface VfsExternalRequirement {
  /**
   * `rackmap` = must exist in RackMap's own container (core NEVER declares one —
   * the image has only the postgres client and ssh-keygen, so a non-empty list
   * here is a bug a reviewer should reject).
   * `remote-host` = the managed server is expected to already have it; when it
   * does not, the capability degrades with a clear message. Nothing is installed.
   */
  where: "rackmap" | "remote-host";
  binary: string;
  /** What breaks without it (UI copy source). "" = the core path itself. */
  neededFor: string;
}

export interface VfsCapabilities {
  write: boolean;
  mkdir: boolean;
  rename: boolean;
  copy: boolean;
  delete: boolean;
  listRecursive: boolean;
  /** Backend answers `open({ range })` with exactly the bytes asked for. */
  ranges: boolean;
  stat: boolean;
  /** true when the backend cannot represent a real directory (s3). */
  virtualDirs: boolean;
  /** Compare-and-set writes (`expectedHash`) are implemented and trustworthy. */
  cas: boolean;
  /** External binaries the backend may need; EMPTY for every core adapter in RackMap's container. */
  external: readonly VfsExternalRequirement[];
}

export interface VfsListOpts {
  signal?: AbortSignal;
  token?: string | null;
  limit?: number;
  /** Show dotfiles (UI toggle). Adapters without hierarchy semantics ignore it. */
  includeHidden?: boolean;
}

export interface VfsOpenOpts {
  signal?: AbortSignal;
  /** Inclusive byte window. `end: null` = to EOF. */
  range?: { start: number; end: number | null };
}

export interface VfsWriteOpts {
  signal?: AbortSignal;
  /**
   * Compare-and-set token: the `etag`/`contentHash` the caller last saw. The
   * backend refuses (VfsConflictError → 409) when the current content differs,
   * which is what the editor's `If-Match` save needs (RESEARCH §3). Backends
   * where `capabilities.cas === false` MUST throw VfsNotSupportedError rather
   * than silently ignore the token.
   */
  expectedHash?: string | null;
}

export interface Vfs {
  readonly kind: VfsKind;
  readonly capabilities: VfsCapabilities;
  /**
   * ONE level of `dirPath` (`""` = root). Entries carry ROOT-relative paths so
   * a UI can render a page without re-joining; `virtualDir` marks synthesized
   * prefixes. Adapters sort dirs-first, name-ascending (`numeric`,
   * `sensitivity: "base"`), so a paged list is stable across pages.
   */
  list(dirPath: string, opts?: VfsListOpts): Promise<VfsListPage>;
  /** null when the path does not exist; throws the typed errors for other failures. */
  stat(path: string, opts?: { signal?: AbortSignal }): Promise<VfsEntry | null>;
  /**
   * Whole-file bytes, capped: `readBytes(path, max)` is the ONLY buffered read
   * and `max` is enforced (over-cap → VfsQuotaError/413, never a truncated lie).
   * Anything on a request path that could see a large file must use `open()`
   * instead. `read()` = `readBytes(path, 64 MB)` and exists for small-file
   * convenience (editor glue, archives of fixtures) only.
   */
  readBytes(path: string, max: number, opts?: { signal?: AbortSignal }): Promise<Buffer>;
  read(path: string, opts?: { signal?: AbortSignal }): Promise<Buffer>;
  open(path: string, opts?: VfsOpenOpts): Promise<ReadableStream<Uint8Array>>;
  /**
   * Write whole content: Buffer for small payloads, ReadableStream when the
   * source is itself a stream (an uploaded archive, a version blob being
   * restored) so a 500 MB file never sits in memory twice.
   */
  write?(path: string, data: Buffer | ReadableStream<Uint8Array>, opts?: VfsWriteOpts): Promise<VfsEntry>;
  mkdir?(path: string, opts?: { signal?: AbortSignal }): Promise<VfsEntry>;
  rename?(from: string, to: string, opts?: { signal?: AbortSignal }): Promise<void>;
  /**
   * Separate from `rename` on purpose: on s3 rename is CopyObject + DeleteObject
   * and cannot be atomic (and fails above 5 GB without multipart copy), so a
   * caller that only needs "make another copy" must not be routed through the
   * destructive path (RESEARCH §9).
   */
  copy?(from: string, to: string, opts?: { signal?: AbortSignal }): Promise<void>;
  remove?(path: string, opts?: { signal?: AbortSignal; recursive?: boolean }): Promise<void>;
}

/** Buffered-read ceiling for `Vfs.read()`; callers with a real cap use readBytes(). */
export const VFS_READ_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/* ── Error kinds (mapped to HTTP once, in `vfsErrorToHttp`) ─────────────── */

/** The path resolved outside the root / a symlink component / policy refusal. */
export class VfsDeniedError extends Error {
  readonly code = "VFS_DENIED";
  constructor(message: string) {
    super(message);
    this.name = "VfsDeniedError";
  }
}

/** No such file or directory inside the root. */
export class VfsNotFoundError extends Error {
  readonly code = "VFS_NOT_FOUND";
  constructor(message = "Path not found") {
    super(message);
    this.name = "VfsNotFoundError";
  }
}

/** The backend cannot do this at all (sftp subsystem missing, no range reads, CAS unsupported). */
export class VfsNotSupportedError extends Error {
  readonly code = "VFS_NOT_SUPPORTED";
  constructor(message: string) {
    super(message);
    this.name = "VfsNotSupportedError";
  }
}

/**
 * Alias kept because the slice brief names it: an SSH root whose sshd exports no
 * `sftp` subsystem raises exactly this (mapped to 409 with a hint). One class,
 * two names — a single "the backend cannot" verdict, so no caller can branch
 * wrongly. Nothing is ever installed in response (the agentless guarantee).
 */
export const VfsUnsupportedError = VfsNotSupportedError;
export type VfsUnsupportedError = VfsNotSupportedError;

/** The backend refused the operation in a way the operator can fix (409: exists, not empty, CAS mismatch). */
export class VfsConflictError extends Error {
  readonly code = "VFS_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "VfsConflictError";
  }
}

/** The backend is unreachable or misbehaving (DNS, refused, timeout, vault locked). */
export class VfsUnavailableError extends Error {
  readonly code = "VFS_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "VfsUnavailableError";
  }
}

/** A byte cap was exceeded (download/response/buffered-read size). */
export class VfsQuotaError extends Error {
  readonly code = "VFS_QUOTA_EXCEEDED";
  constructor(message: string) {
    super(message);
    this.name = "VfsQuotaError";
  }
}

/**
 * Words that must never appear in a string we store (`lastProbeMessage`) or
 * return (HTTP `message`). Matched loosely on purpose: probe messages come from
 * ssh2, S3 XML and Node errno text, and any of them could interpolate whatever
 * an operator typed into a credential field.
 */
const UNSAFE_DETAIL =
  /(?:^|[\s/'])((?:ssh|db|app|vault|access|secret|api)[_-]?(?:password|passwd|secret|token|key|credential)s?|password|passwd|secret|token|credential|BEGIN [A-Z ]*PRIVATE KEY)(?:$|[\s=:'"])/i;

/**
 * Credential-free single-line excerpt of a backend error, safe for probe rows
 * and HTTP bodies. Absolute paths collapse to `<path>` (they can carry account
 * identifiers on shared hosts), over-long text is dropped, and anything that
 * smells like a secret falls back to the generic sentence.
 */
export function safeErrorDetail(err: unknown, fallback = "backend error"): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof (err as { message?: unknown })?.message === "string"
          ? String((err as { message: string }).message)
          : fallback;
  const oneLine = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/(?:\/[\w. @+-]+){2,}/g, "<path>")
    .trim();
  if (!oneLine || oneLine.length > 300 || UNSAFE_DETAIL.test(oneLine)) return fallback;
  return oneLine;
}

/**
 * The one error → HTTP mapping for every Files route. 404 not found, 403 denied,
 * 409 conflict/unsupported (a hint the UI can show), 413 over cap, 503
 * unreachable. Anything unrecognised is 503 with a generic message — an
 * unexpected backend failure must never leak its raw text to a client.
 */
export function vfsErrorToHttp(err: unknown): { status: 403 | 404 | 409 | 413 | 503; message: string; code: string } {
  if (err instanceof VfsDeniedError) return { status: 403, message: err.message, code: err.code };
  if (err instanceof VfsNotFoundError) return { status: 404, message: err.message, code: err.code };
  if (err instanceof VfsConflictError) return { status: 409, message: err.message, code: err.code };
  if (err instanceof VfsNotSupportedError) return { status: 409, message: err.message, code: err.code };
  if (err instanceof VfsQuotaError) return { status: 413, message: err.message, code: err.code };
  if (err instanceof VfsUnavailableError) return { status: 503, message: err.message, code: err.code };
  if ((err as { name?: string })?.name === "AbortError") {
    return { status: 503, message: "The operation timed out. Try a narrower directory.", code: "VFS_TIMEOUT" };
  }
  return { status: 503, message: "File backend request failed", code: "VFS_UNAVAILABLE" };
}
