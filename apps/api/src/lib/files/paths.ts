import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { VfsConflictError, VfsDeniedError, VfsNotFoundError } from "./types.js";

/**
 * `paths.ts` — the jail. The single place that decides whether a client-supplied
 * path may be touched inside a FileRoot. Every route funnels `?path=` through
 * `assertRelativePath()` before an adapter sees it, and every filesystem
 * operation on a `local` root goes through `resolveWithin()`. If a security
 * review reads one file in this feature, it should be this one.
 *
 * ── Why `isSameOrInside()` is NOT sufficient (RESEARCH §2, correcting the brief) ──
 * `lib/safe-storage-dir.ts` `isSameOrInside()` is LEXICAL: `path.relative` on two
 * strings. It cannot see `jail/sub -> /etc`, because the string stays inside and
 * the kernel opens `/etc`. Joining and then checking does not close that. So
 * containment here is layered, and only the last layer is about strings:
 *
 *   L1 reject-based sanitiser (`sanitizeRelativePath`): NUL, control and bidi
 *      characters, backslash, absolute / drive / UNC shapes, percent-encoded
 *      separators, over-long and over-deep paths. REJECT, NEVER STRIP.
 *   L2 `lstat` EVERY component from the root down (`resolveWithin`): any symlink
 *      component between root and target is refused. v1 follows no links at all,
 *      so there is no hop budget to tune and no `followExternal` hatch to forget
 *      to turn off.
 *   L3 `realpath` the deepest existing ancestor and re-check it lexically against
 *      the root's realpath. Catches what L2 cannot see (an ancestor swapped for a
 *      link between syscalls) and a root whose own inode moved.
 *   L4 the caller opens the FINAL component `O_NOFOLLOW` (`openNoFollow()`) and
 *      must never `chmod`/`chown` a path it just validated — the final-window race
 *      needs no new fd to win.
 *
 * Residual risk, stated honestly: this is NOT TOCTOU-free. Node exposes no
 * `openat2(RESOLVE_BENEATH)`, so between L2/L3 and `open()` a local attacker who
 * can rename entries inside the root could re-point a component. Closing that
 * needs a per-root dirfd (or a bind-mounted root), which is out of scope for v1;
 * the practical exposure is bounded because `FILES_ROOT_ALLOW_DIRS` restricts
 * roots to directories the operator chose and only `file.manage` (admin) can
 * register them. Documented here and in docs/files.md, not hidden.
 *
 * Precedent, patterns only (no code copied): Filebrowser's `ScopedFs`
 * (`filebrowser/filebrowser/files/scoped.go`, Apache-2.0) wraps a base-path FS in
 * a TYPE instead of sprinkling checks, keeps an admin escape hatch off by
 * default, and bounds symlink hops at the kernel `MAXSYMLINKS`. rsync 3.4 ships
 * the same default-deny rule and names its opt-out loudly (`--insecure-links`).
 * CWE-22 (path traversal / zip-slip, cf. CVE-2018-1002200), CWE-59 (link
 * resolution before access), CWE-400 (uncontrolled resource consumption).
 *
 * ── Rejection corpus (pinned by tests; root = `/data/root`) ──
 *   `../../etc/passwd`   reject (over-escapes)
 *   `/etc/shadow`        reject (absolute)
 *   `..`                 reject (the root has no parent)
 *   `a/../../b`          reject (over-escapes)
 *   `C:/win/path`        reject (Windows-absolute)
 *   `ok/../ok.txt`       resolves to `ok.txt` — the author's intent, faithfully
 *   `weird/./fine.txt`   resolves to `weird/fine.txt`
 *   `sub -> /etc`, then `sub/passwd`   rejected at L2 (symlink component)
 *
 * "Reject, never strip": silently deleting `../` from `../../etc/passwd` yields
 * `etc/passwd` INSIDE the jail — a different file than the author meant, which
 * hides an attempt instead of surfacing it. A `..` that lands INSIDE the root is
 * therefore resolved honestly (the corpus rows above), and one that would leave
 * it is refused, not rewritten.
 *
 * ── Unicode ──
 * Paths are keyed in NFC (`VfsEntry.path`, and the version store's `pathHash`)
 * but filesystem I/O uses the ORIGINAL bytes, because APFS/SMB return NFD and
 * one file would otherwise become two version rows. `sanitizeRelativePath()`
 * returns both forms. Case sensitivity is decided ONCE, in the key layer: keys
 * are case-SENSITIVE (matching Linux ext4/xfs and s3), so a case-insensitive
 * backing filesystem may surface two keys for names that collide
 * case-insensitively — documented in docs/files.md, and the reason the version
 * store keys on the hash of the NFC path rather than a folded form.
 */

export const MAX_PATH_LENGTH = 4096;
export const MAX_PATH_DEPTH = 32;
export const MAX_SEGMENT_LENGTH = 255;

/** Zero-width and bidi controls: never wanted in an operator-visible path. */
const INVISIBLE_CHARS = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** A sanitised path in both required representations. */
export interface SafePath {
  /** NFC root-relative key — for comparing, storing and hashing. "" = the root. */
  key: string;
  /** Original-bytes root-relative path — for filesystem and sftp I/O. */
  io: string;
  /** Original-bytes segments of the resolved path (root = []). */
  segments: string[];
}

/**
 * Layer L1: the reject-based entry sanitiser. Throws `VfsConflictError` (→ 409 —
 * it is the caller that is wrong) with a message that is safe to show verbatim.
 */
export function sanitizeRelativePath(raw: unknown): SafePath {
  if (typeof raw !== "string") {
    throw new VfsConflictError("Path must be a string");
  }
  // A NUL anywhere (even after what looks like a valid path) is a truncation
  // attack: "notes.txt\0.png" or "../../etc/passwd\0".
  if (raw.includes("\0")) {
    throw new VfsConflictError("Path contains a null byte");
  }
  if (raw.length > MAX_PATH_LENGTH) {
    throw new VfsConflictError(`Path is longer than ${MAX_PATH_LENGTH} characters`);
  }
  // Structural checks run on BOTH representations: NFC composition could turn a
  // sequence into a separator or a dot, and decomposed form could hide one that
  // NFC would create. Both passes must be clean.
  for (const variant of [raw, raw.normalize("NFC")]) {
    if (CONTROL_CHARS.test(variant)) {
      throw new VfsConflictError("Path contains control characters");
    }
    if (INVISIBLE_CHARS.test(variant)) {
      throw new VfsConflictError("Path contains invisible formatting characters");
    }
    // Backslash refused outright: every root is POSIX (a local root is a Linux
    // directory, s3 keys use "/", ssh roots are POSIX), and `..\..\` is the
    // canonical evasion of naive `..` filters. A name that genuinely needs a
    // backslash is an operator's problem to solve by renaming, not a parser's.
    if (variant.includes("\\")) {
      throw new VfsConflictError("Backslashes are not allowed in paths");
    }
    if (variant.startsWith("/")) {
      throw new VfsConflictError("Paths are relative to the file root; absolute paths are refused");
    }
    if (/^[A-Za-z]:/.test(variant)) {
      throw new VfsConflictError("Drive-letter paths are refused");
    }
    // `..%2f`, `%2e%2e`: the URL parser already decoded the real ones, so a
    // surviving literal is a double-encoded probe a backend might decode again.
    if (/%2[ef]/i.test(variant)) {
      throw new VfsConflictError("Percent-encoded separators or dots are refused");
    }
  }
  const io = resolveSegments(raw);
  const nfc = resolveSegments(raw, raw.normalize("NFC"));
  // A composed/decomposed mismatch (the classic "two files, one name") is a stop.
  if (io.segments.length !== nfc.segments.length) {
    throw new VfsConflictError("Path normalisation check failed");
  }
  return { key: nfc.joined, io: io.joined, segments: io.segments };
}

/**
 * Split → validate → collapse `.`/`..`, rejecting any `..` that would leave the
 * root. Called twice per input: original bytes, then NFC.
 */
function resolveSegments(rawForMessage: string, variant?: string): { joined: string; segments: string[] } {
  const value = variant ?? rawForMessage;
  const trimmed = value.replace(/^\/+/g, "");
  const stack: string[] = [];
  for (const seg of trimmed.split("/")) {
    if (seg === "" || seg === ".") continue; // `a//b`, `./a`: harmless, collapse
    if (seg === "..") {
      if (stack.length === 0) {
        throw new VfsConflictError('Parent-directory references ("..") that leave the file root are refused');
      }
      stack.pop();
      continue;
    }
    if (seg.trim() === "") {
      throw new VfsConflictError("Path segments must not be blank");
    }
    if (seg.length > MAX_SEGMENT_LENGTH) {
      throw new VfsConflictError(`A path segment is longer than ${MAX_SEGMENT_LENGTH} characters`);
    }
    stack.push(seg);
  }
  if (stack.length > MAX_PATH_DEPTH) {
    throw new VfsConflictError(`Path is deeper than ${MAX_PATH_DEPTH} directories`);
  }
  const joined = stack.join("/");
  if (joined.length > MAX_PATH_LENGTH) {
    throw new VfsConflictError(`Path is longer than ${MAX_PATH_LENGTH} characters`);
  }
  // Belt: a resolved path must equal its own posix normalisation. If an engine
  // ever normalises differently, that is a stop, not a shrug.
  if (joined !== "" && path.posix.normalize(joined) !== joined) {
    throw new VfsConflictError("Path normalisation check failed");
  }
  if (joined !== "" && joined.trim() === "") {
    throw new VfsConflictError(`Path "${rawForMessage.slice(0, 80)}" is not valid`);
  }
  return { joined, segments: stack };
}

/** Validate and return the NFC key. This is what every route calls. */
export function assertRelativePath(raw: unknown): string {
  return sanitizeRelativePath(raw).key;
}

/** Split a validated root-relative key into segments (root = []). */
export function splitPath(validated: string): string[] {
  return validated === "" ? [] : validated.split("/");
}

/** Parent of a validated key ("" for the root's children). Throws on the root. */
export function parentPath(validated: string): string {
  const idx = validated.lastIndexOf("/");
  if (idx < 0) {
    if (validated === "") throw new VfsConflictError("The file root has no parent");
    return "";
  }
  return validated.slice(0, idx);
}

/** Append a (backend-reported) NFC name to a validated root-relative key. */
export function joinRel(dirRel: string, name: string): string {
  return dirRel === "" ? name : `${dirRel}/${name}`;
}

/**
 * Lexical join + proof the result stayed inside `base` — the same contract as
 * `resolveUnder()` in `lib/safe-storage-dir.ts`, expressed in POSIX because
 * roots are POSIX. LAYER L1 ONLY: it stops string tricks. Anything that touches
 * a filesystem uses `resolveWithin()` (L1+L2+L3), never this alone.
 */
export function joinUnder(base: string, ...segments: string[]): string {
  const resolvedBase = path.posix.resolve(base);
  const rel = segments.join("/");
  const target = path.posix.resolve(resolvedBase, rel === "" ? "." : rel);
  const check = path.posix.relative(resolvedBase, target);
  if (check !== "" && (check.startsWith("..") || path.posix.isAbsolute(check))) {
    throw new VfsDeniedError(`Path "${rel}" escapes the file root`);
  }
  return target;
}

export interface ResolvedWithin {
  /** Absolute lexical path inside `rootDir`. */
  abs: string;
  /** True when the final component exists (ancestors were required either way). */
  exists: boolean;
  /** lstat of an existing final component, for the caller's type check. */
  stat: Awaited<ReturnType<typeof fs.lstat>> | null;
}

/**
 * Layers L1+L2+L3: sanitise, refuse ANY symlink component between root and
 * target, then realpath-contain the deepest existing ancestor.
 *
 * `rel` is the ORIGINAL-BYTES form (`SafePath.io`) — I/O uses original bytes.
 * `allowMissingFinal: false` makes a missing target a `VfsNotFoundError` (reads,
 * renames); writes keep the default so a new file is addressable while ALL its
 * ancestors are still required to exist and to be link-free.
 */
export async function resolveWithin(
  rootDir: string,
  rel: string,
  opts: { allowMissingFinal?: boolean } = {},
): Promise<ResolvedWithin> {
  const allowMissingFinal = opts.allowMissingFinal !== false;
  const safe = sanitizeRelativePath(rel); // L1 (never assume the caller validated)
  const rootAbs = path.resolve(rootDir);
  const parts = safe.segments;
  const abs = path.resolve(rootAbs, ...parts);
  // L1 again on the absolute shape (belt-and-braces after two joins).
  const lexical = path.relative(rootAbs, abs);
  if (lexical.startsWith("..") || path.isAbsolute(lexical)) {
    throw new VfsDeniedError("Path escapes the file root");
  }

  // The ROOT itself may be a symlink: that is the operator's registration
  // decision (`resolveAllowedBasePath` refuses a link base, but the dir could be
  // moved later), so containment is measured against the root's REALPATH and
  // only components BELOW it are suspect.
  const realRoot = await fs.realpath(rootAbs).catch(() => null);
  if (realRoot === null) {
    throw new VfsNotFoundError("The file root directory does not exist");
  }

  // L2: lstat every component.
  let current = rootAbs;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const isFinal = i === parts.length - 1;
    let st: Awaited<ReturnType<typeof fs.lstat>> | null;
    try {
      st = await fs.lstat(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        if (isFinal && allowMissingFinal) return { abs, exists: false, stat: null };
        if (isFinal) throw new VfsNotFoundError("Path not found");
        throw new VfsNotFoundError(`Parent directory does not exist: ${parts.slice(0, i + 1).join("/")}`);
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new VfsDeniedError("The operating-system user running RackMap cannot read part of this path");
      }
      if (code === "ELOOP") {
        throw new VfsDeniedError("Symbolic links are never followed in a file root");
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      // The L2 verdict: no link is followed, at any depth, ever, in v1. A
      // dangling link is still a link, and refusing it is the whole point of lstat.
      throw new VfsDeniedError("Symbolic links are never followed in a file root");
    }
  }

  // L3: realpath the target when it exists, else the deepest existing ancestor
  // (`current`, since the loop only reaches here when everything existed).
  const probe = await fs.realpath(abs).catch((err: NodeJS.ErrnoException) => {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  });
  const probePath = probe ?? (await fs.realpath(current).catch(() => null));
  if (probePath !== null) {
    const rel2 = path.relative(realRoot, probePath);
    if (rel2.startsWith("..") || path.isAbsolute(rel2)) {
      throw new VfsDeniedError("Path escapes the file root (resolved through a symlink)");
    }
  }
  const stat = await fs.lstat(abs).catch(() => null);
  return { abs, exists: stat !== null, stat };
}

/**
 * Layer L4: open with `O_NOFOLLOW`, so the final component cannot be swapped for
 * a link in the window after validation. Use for every file open whose path was
 * built outside a `resolveWithin` walk-with-lstat (and even then: it is cheap).
 */
export async function openNoFollow(abs: string, flags: number): Promise<import("node:fs/promises").FileHandle> {
  const O_NOFOLLOW = fsSync.constants.O_NOFOLLOW;
  try {
    return await fs.open(abs, flags | O_NOFOLLOW);
  } catch (err) {
    // Linux reports ELOOP when O_NOFOLLOW refuses a link.
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new VfsDeniedError("Symbolic links are never followed in a file root");
    }
    throw err;
  }
}

/**
 * A `Content-Disposition` filename: keep the basename, drop control/invisible
 * characters and quote-unsafe ASCII, cap the length. Never throws, never returns
 * "" (falls back to "download"). Pair with `filename*=UTF-8''<percent-encoded>`.
 */
export function safeDownloadName(name: string): string {
  const base = (name.split("/").pop() ?? name).normalize("NFC");
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/["\\;\r\n]/g, "_")
    .replace(/^\.+$/, "")
    .trim();
  const capped = cleaned.slice(0, 200);
  return capped.length > 0 ? capped : "download";
}

/**
 * Validate an ABSOLUTE base path a root is being registered with, against the
 * allow-list of parent dirs (`FILES_ROOT_ALLOW_DIRS`). Refuses relative paths,
 * `~`, a base that IS a symlink, and a base that resolves outside every allowed
 * parent. Returns the realpath the adapter should use.
 */
export async function resolveAllowedBasePath(candidate: string, allowDirs: string[]): Promise<string> {
  const raw = (candidate ?? "").trim();
  if (raw === "") throw new VfsConflictError("A local file root needs an absolute base path");
  if (!path.isAbsolute(raw)) {
    throw new VfsConflictError("A local file root base path must be absolute");
  }
  if (raw.startsWith("~")) {
    throw new VfsConflictError("A local file root base path must not use tilde expansion");
  }
  if (CONTROL_CHARS.test(raw) || INVISIBLE_CHARS.test(raw)) {
    throw new VfsConflictError("Base path contains control or invisible characters");
  }
  if (allowDirs.length === 0) {
    throw new VfsConflictError(
      "No local file roots are permitted: FILES_ROOT_ALLOW_DIRS is empty. Set it to the directories RackMap may expose.",
    );
  }
  const lexical = path.resolve(raw);
  let real: string | null;
  try {
    real = await fs.realpath(lexical);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new VfsConflictError("The base path does not exist");
    }
    throw new VfsConflictError("The base path could not be resolved");
  }
  // A base that IS a symlink is refused even when its target is allowed: "the
  // admin pointed at this link" is not "the admin pointed at this directory", and
  // a link target can be swapped later.
  const st = await fs.lstat(lexical).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new VfsConflictError("A local file root base path may not be a symbolic link");
  }
  for (const dirRaw of allowDirs) {
    const dirAbs = path.resolve(dirRaw.trim());
    const dirReal = await fs.realpath(dirAbs).catch(() => null);
    if (dirReal === null) continue; // allow-list entry not mounted here: it authorizes nothing
    const rel = path.relative(dirReal, real);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return real;
    }
  }
  throw new VfsConflictError(
    "The base path is not inside a directory RackMap is allowed to expose. Add its parent to FILES_ROOT_ALLOW_DIRS.",
  );
}

/** Allow-list entries for the root-creation UI (`GET /roots/defaults`). */
export function listAllowDirs(allowDirs: string[]): Array<{ path: string; exists: boolean }> {
  return allowDirs
    .map((d) => d.trim())
    .filter((d) => d !== "" && path.isAbsolute(d))
    .map((d) => ({ path: d, exists: isDirReal(d) }));
}

/**
 * "Is this allow-list entry mounted?" — a question about the TARGET, so stat
 * (follows links) is the right verb here, unlike every request-time check above.
 */
function isDirReal(dir: string): boolean {
  try {
    return fsSync.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
