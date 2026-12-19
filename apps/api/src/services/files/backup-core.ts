/**
 * T5-FM-JOBS — the execution engine for scheduled file backups. HTTP-free and
 * (almost) DB-free on purpose: this file turns TWO Vfs handles plus one
 * `FilterSpec` into "the bytes landed in the destination, and here is the proof".
 *
 * ── ONE filter engine, three consumers (RESEARCH §8) ─────────────────────────
 * `compileFilter()` from `lib/file-filters.ts` is the single source of_truth for
 * what a filter means; this module is the Files "job" consumer (the transfer
 * command generators and the UI preview route are the others). Nothing here
 * matches a path itself: no glob, no regex, no mtime comparison. The result is
 * that the "matches 4,127 files · 3.2 GB" promise a preview makes and the set a
 * 03:00 run copies are produced by the SAME compiled object:
 *
 *   - `enumerateMatches()` (this file)             — the only enumerator.
 *   - `previewMatch()`                             — preview route, drains it.
 *   - `runBackup()`                                — the run path, streams it.
 *
 * ── Streaming, always ────────────────────────────────────────────────────────
 * 14 GB box, swap nearly full. Nothing here materialises a tree (page-by-page
 * `list()` following `nextToken`, one `open()` per matched file, `for await`'d
 * into `compressArchive()`/`vfs.write()`), so a 40 GB source costs the same
 * memory as a 40 MB one.
 *
 * ── "verified is a claim backed by a check, not an attempt" ──────────────────
 * Modelled on `BackupObjectCopy` (services/object-store/ship.ts, T3-B): a run
 * reaches `ok` ONLY after the destination has been re-stat'ed and the byte count
 * compared (and, for a temp-staged archive, after the staged file's own size and
 * sha256 matched what the packer claimed). Any other outcome is `partial` or
 * `failed`. RackMap will not tell an operator a backup exists because it asked
 * for one.
 *
 * ── No cross-backend atomicity claim ─────────────────────────────────────────
 * The brief's temp-write-then-rename is honoured wherever the BACKEND provides
 * it: the local VFS's `write()` already stages `.rackmap-tmp` + rename, and the
 * compressed path additionally stages a real temp FILE off-destination, hashes
 * it, and only then places it. There is no cross-backend atomicity to promise
 * (an s3 PUT is atomic per object, an sftp write is not): so per-item results are
 * reported in the ops envelope style (`copied`/`skipped`/`partial` + reason) and
 * `atomic` in the result mirrors `CompressStats.atomic` — the truth for THIS
 * destination, not a slogan.
 *
 * ── Rotation is prefix-guarded, always ───────────────────────────────────────
 * `assertJobPrunableKey()` refuses anything that is not directly under the JOB's
 * own destPath and does not carry the JOB's own stem, the way
 * `assertPrunablePrefix()` in `lib/object-store.ts` refuses to prune a bucket
 * root. One bug in a rotation loop is how a whole tree disappears; this function
 * is the single place the rule lives.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { env } from "../../env.js";
import {
  archiveCaps,
  compressArchive,
  type ArchiveFormat,
  type ArchiveSource,
} from "../../lib/files/archives.js";
import { compileFilter, type FilterSpec } from "../../lib/file-filters.js";
import { safeFileStem } from "../../lib/safe-storage-dir.js";
import { safeErrorDetail, VfsConflictError } from "../../lib/files/types.js";
import type { Vfs, VfsEntry } from "../../lib/files/types.js";

/* ── options / limits ──────────────────────────────────────────────────────── */

/** `optionsJson` as stored on a job. Every field optional; clamped on read. */
export interface JobOptions {
  includeHidden?: boolean;
  /** "skip" (default) | "overwrite" — an existing destination file per-item decision. */
  onConflict?: "skip" | "overwrite";
  /** Copy-mode only today: USTAR normalises modes anyway (archives.ts). */
  perms?: boolean;
  times?: boolean;
  /** Lower the env ceilings; can NEVER raise them. */
  maxFiles?: number;
  maxBytes?: number;
}

export interface ResolvedLimits {
  includeHidden: boolean;
  onConflict: "skip" | "overwrite";
  perms: boolean;
  times: boolean;
  maxFiles: number;
  maxBytes: number;
}

/**
 * Clamp the job's own options against the env ceilings. A per-job `maxFiles` may
 * only lower `FILES_BACKUP_MAX_FILES`: the env value is the tenant-protection
 * boundary an editor with `file.backup` must not be able to widen.
 */
export function resolveJobLimits(
  options: JobOptions | null | undefined,
): ResolvedLimits {
  const o = (options ?? {}) as JobOptions;
  const maxFiles = Math.min(
    Math.max(1, o.maxFiles ?? env.FILES_BACKUP_MAX_FILES),
    env.FILES_BACKUP_MAX_FILES,
  );
  // A 0 maxFiles/maxBytes is a typo, not "copy nothing" — 0 would produce a run
  // that silently matches nothing, so it clamps to the env ceiling instead.
  const maxBytes =
    o.maxBytes && o.maxBytes > 0
      ? Math.min(o.maxBytes, env.FILES_BACKUP_MAX_BYTES)
      : env.FILES_BACKUP_MAX_BYTES;
  return {
    includeHidden: o.includeHidden === true,
    onConflict: o.onConflict === "overwrite" ? "overwrite" : "skip",
    perms: o.perms !== false,
    times: o.times !== false,
    maxFiles,
    maxBytes,
  };
}

/* ── the enumerator (the ONE consumer of compileFilter for jobs) ───────────── */

export interface MatchItem {
  /** Root-relative source path. */
  path: string;
  bytes: number;
  mtimeMs: number | null;
}

export interface EnumState {
  scanned: number;
  matched: number;
  totalBytes: number;
  /** Directories the compiled filter's `prefixLive()` removed whole. */
  dirsPruned: number;
  /** Entries that could never be read (symlinks): reported, never fetched. */
  skipped: Array<{ name: string; reason: string }>;
  /** True when the walk stopped before the tree ended (a cap, not a completion). */
  truncated: boolean;
  stopReason: string | null;
  /** Configured source paths that no longer exist. Never silently dropped. */
  missing: Array<{ path: string; reason: string }>;
}

export function newEnumState(): EnumState {
  return {
    scanned: 0,
    matched: 0,
    totalBytes: 0,
    dirsPruned: 0,
    skipped: [],
    truncated: false,
    stopReason: null,
    missing: [],
  };
}

export interface EnumerateOpts {
  limits: ResolvedLimits;
  nowMs: number;
  /** Hard budget on ENTRIES EXAMINED (the preview route's honesty budget). */
  scanMax: number;
  signal?: AbortSignal;
}

function mtimeMsOf(e: VfsEntry): number | null {
  if (!e.mtime) return null;
  const t = Date.parse(e.mtime);
  return Number.isFinite(t) ? t : null;
}

/** A synthesized s3 prefix: descend it, but it is not a file and not a dir member. */
const isVirtualDir = (e: VfsEntry): boolean =>
  e.type === "dir" && e.virtualDir === true;

/**
 * Depth-first walk of EVERY path in `sourcePaths`, yielding exactly the files the
 * compiled filter says to copy. Directories are descended when `prefixLive()`
 * cannot rule out a match (rsync's own rule: an excluded directory is never
 * opened), pages are followed one at a time, and every limit stop sets
 * `state.stopReason` instead of ending silently — a truncated backup must SAY it
 * is truncated.
 *
 * A job names a SET of paths because that is what a selection in the Files
 * browser *is*: /etc/nginx and /etc/hosts belong in one archive. Each path is
 * resolved independently and in list order; a path that no longer exists is
 * recorded in `state.missing` and the walk continues with the others, because
 * the surviving paths are still worth backing up. A run in which NO path
 * resolved is turned into a hard failure by `runJob`, so a mistyped or deleted
 * source can never masquerade as a successful empty backup.
 */
export async function* enumerateMatches(
  vfs: Vfs,
  sourcePaths: readonly string[],
  cf: ReturnType<typeof compileFilter>,
  opts: EnumerateOpts,
  state: EnumState,
): AsyncGenerator<MatchItem> {
  if (sourcePaths.length === 0) {
    // Not "nothing matched" — the job is unusable. Thrown, not yielded-empty, so
    // no caller can mistake it for a legitimate empty result.
    state.stopReason = "no source path configured";
    throw Object.assign(new Error("This backup has no source path"), {
      code: "VFS_NOT_FOUND",
    });
  }
  for (const sourcePath of sourcePaths) {
    yield* oneSource(vfs, sourcePath, cf, opts, state);
  }
}

/**
 * One configured source path: stat'ed, then walked as a directory or filtered as
 * a single file. Declared after its caller (function declarations hoist) so the
 * walk body below stayed byte-identical to the old single-source version.
 */
async function* oneSource(
  vfs: Vfs,
  sourcePath: string,
  cf: ReturnType<typeof compileFilter>,
  opts: EnumerateOpts,
  state: EnumState,
): AsyncGenerator<MatchItem> {
  const { limits } = opts;
  const listLimit = Math.min(1000, Math.max(50, env.FILES_MAX_LIST));

  const stop = (reason: string): void => {
    state.truncated = true;
    state.stopReason ??= reason;
  };

  async function* walk(dir: string): AsyncGenerator<MatchItem> {
    let token: string | null = null;
    do {
      const page = await vfs.list(dir, {
        token,
        limit: listLimit,
        includeHidden: opts.limits.includeHidden,
        signal: opts.signal,
      });
      // One batch verdict per page: `testAll` is compileFilter's amortised form
      // (its ancestor-exclusion memo is exactly what a directory listing benefits
      // from), so the engine — not this file — still decides everything. The
      // verdict list is indexed by the FILE subset, and each entry carries its
      // own `i` so the loop below can never read a verdict belonging to a
      // different entry (a filtered-index mismatch here would copy the wrong set).
      const fileIdx: Array<{ i: number; entry: VfsEntry }> = [];
      page.entries.forEach((e, i) => {
        if (e.type !== "dir" && !isVirtualDir(e)) fileIdx.push({ i, entry: e });
      });
      const verdicts = cf.testAll(
        fileIdx.map(({ entry }) => ({
          path: entry.path,
          name: entry.name,
          type: (entry.symlink ? "symlink" : "file") as
            "file" | "dir" | "symlink",
          bytes: entry.bytes,
          mtimeMs: mtimeMsOf(entry),
        })),
      );
      const verdictByIndex = new Map<number, boolean>();
      fileIdx.forEach(({ i }, k) =>
        verdictByIndex.set(i, verdicts[k] ?? false),
      );
      for (let i = 0; i < page.entries.length; i++) {
        if (opts.signal?.aborted) {
          stop("deadline");
          return;
        }
        const e = page.entries[i]!;
        if (e.type === "dir" || isVirtualDir(e)) {
          // No stats needed for the prune question; `prefixLive()` answers it
          // with the engine's own "no stats: the honest answer" rule.
          if (!cf.prefixLive(e.path)) {
            state.dirsPruned += 1;
            continue;
          }
          if (state.scanned >= opts.scanMax) {
            stop("scan-budget");
            return;
          }
          state.scanned += 1;
          yield* walk(e.path);
          if (state.truncated) return;
          continue;
        }
        if (state.scanned >= opts.scanMax) {
          stop("scan-budget");
          return;
        }
        state.scanned += 1;
        if (e.symlink) {
          // A link is metadata, never a payload: following it is exactly the
          // escape the VFS jail forbids (RESEARCH §2, CWE-59). Reported, skipped.
          state.skipped.push({ name: e.path, reason: "symlink" });
          continue;
        }
        if (!verdictByIndex.get(i)) continue;
        state.matched += 1;
        const bytes = e.bytes ?? 0;
        state.totalBytes += bytes;
        yield { path: e.path, bytes, mtimeMs: mtimeMsOf(e) };
        if (state.matched >= limits.maxFiles) {
          stop("maxFiles");
          return;
        }
        if (state.totalBytes >= limits.maxBytes) {
          stop("maxBytes");
          return;
        }
      }
      token = page.nextToken;
    } while (token);
  }

  if (sourcePath === "") {
    yield* walk("");
    return;
  }
  // A single-file source still goes through the filter: a job whose filter
  // excludes its own source file copies nothing, and that is the honest answer
  // (the same verdict the preview showed), not a special case.
  const st: VfsEntry | null = await (async () => {
    try {
      return await vfs.stat(sourcePath, { signal: opts.signal });
    } catch (err) {
      if ((err as { code?: string })?.code === "VFS_NOT_FOUND") return null;
      throw err;
    }
  })();
  if (!st) {
    // Reported, not thrown: with several selected paths, one that has gone missing
    // must not cost the operator the others. `runJob` fails the run when the list
    // is empty AFTER this point, i.e. when nothing at all resolved.
    state.missing.push({
      path: sourcePath,
      reason: "not found on the source root",
    });
    return;
  }
  if (st.type === "dir" || isVirtualDir(st)) {
    yield* walk(sourcePath);
    return;
  }
  state.scanned += 1;
  if (st.symlink) {
    state.skipped.push({ name: st.path, reason: "symlink" });
    return;
  }
  const ok = cf.test({
    path: st.path,
    name: st.name,
    type: st.symlink ? "symlink" : "file",
    bytes: st.bytes,
    mtimeMs: mtimeMsOf(st),
  });
  if (!ok) return;
  state.matched += 1;
  state.totalBytes += st.bytes ?? 0;
  yield { path: st.path, bytes: st.bytes ?? 0, mtimeMs: mtimeMsOf(st) };
}

/** Drain `enumerateMatches()` into counts + a capped sample: the preview route's body. */
export async function previewMatch(
  vfs: Vfs,
  sourcePaths: readonly string[],
  spec: FilterSpec,
  opts: {
    nowMs?: number;
    scanMax?: number;
    limits?: Partial<ResolvedLimits>;
    sampleMax?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{
  matched: number;
  totalBytes: number;
  scanned: number;
  sample: string[];
  truncated: boolean;
  dirsPruned: number;
  stopReason: string | null;
  /** Selected paths that do not exist right now — the preview must say so. */
  missing: Array<{ path: string; reason: string }>;
  describe: string[];
}> {
  const nowMs = opts.nowMs ?? Date.now();
  const cf = compileFilter(spec, { nowMs });
  const limits: ResolvedLimits = {
    includeHidden: opts.limits?.includeHidden ?? false,
    onConflict: "skip",
    perms: true,
    times: true,
    maxFiles: opts.limits?.maxFiles ?? env.FILES_BACKUP_MAX_FILES,
    maxBytes: opts.limits?.maxBytes ?? env.FILES_BACKUP_MAX_BYTES,
  };
  const state = newEnumState();
  const sampleMax = opts.sampleMax ?? 50;
  const sample: string[] = [];
  const it = enumerateMatches(
    vfs,
    sourcePaths,
    cf,
    {
      limits,
      nowMs,
      scanMax: opts.scanMax ?? env.FILES_BACKUP_PREVIEW_SCAN_MAX,
      signal: opts.signal,
    },
    state,
  );
  for (;;) {
    const next = await it.next();
    if (next.done) break;
    if (sample.length < sampleMax) sample.push(next.value.path);
  }
  return {
    matched: state.matched,
    totalBytes: state.totalBytes,
    scanned: state.scanned,
    sample,
    truncated: state.truncated,
    dirsPruned: state.dirsPruned,
    stopReason: state.stopReason,
    missing: state.missing,
    describe: cf.describe(),
  };
}

/* ── output naming ─────────────────────────────────────────────────────────── */

const FORMAT_EXT: Record<ArchiveFormat, string> = {
  tar: ".tar",
  "tar.gz": ".tar.gz",
  "tar.zst": ".tar.zst",
  zip: ".zip",
};

/** `20261219-014500` — UTC, sorts chronologically, no separators to confuse a stem. */
export function utcStamp(d: Date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/**
 * Output name: `<job stem>-<UTC yyyymmdd-HHMMSS><ext>` (or the same stem without
 * the extension for copy mode, where the stem names a DIRECTORY).
 * `safeFileStem` twice over: the stored stem already went through it at create,
 * and a name written into a destination must be safe at WRITE time too.
 */
export function jobOutputName(
  stem: string,
  mode: "compressed" | "copy",
  format: ArchiveFormat,
  at: Date,
): string {
  const s = safeFileStem(stem, 100);
  const stamp = utcStamp(at);
  if (mode === "copy") return `${s}-${stamp}`;
  return `${s}-${stamp}${FORMAT_EXT[format] ?? ".tar.gz"}`;
}

/* ── destination helpers ───────────────────────────────────────────────────── */

/** Segment-accurate "is `sub` under `base`?" on root-relative paths ("" = root). */
export function isWithinRel(base: string, sub: string): boolean {
  if (base === "") return true;
  return sub === base || sub.startsWith(`${base}/`);
}

/**
 * Prefix guard for rotation — the `assertPrunablePrefix()` rule applied to a
 * FILE instead of a bucket. A key may only be deleted when ALL of these hold:
 * it lives inside the job's declared destPath, its basename starts with the
 * job's own stem (so one job can never eat another job's archives), it is a file
 * inside destPath (never destPath itself, never a directory above it), and no
 * segment is `.`/`..`. The mistake that deletes a whole tree is the one this
 * function must make impossible, so it refuses rather than sanitises.
 */
export function assertJobPrunableKey(opts: {
  key: string;
  destPath: string;
  stem: string;
}): void {
  const { key, destPath, stem } = opts;
  const segs = key.split("/").filter((s) => s !== "");
  if (segs.length === 0)
    throw new VfsConflictError(
      "Refusing to delete the destination root itself.",
    );
  if (segs.some((s) => s === "." || s === "..")) {
    throw new VfsConflictError(
      "Rotation key contains a dot segment and is refused.",
    );
  }
  if (!isWithinRel(destPath, key)) {
    throw new VfsConflictError(
      `Rotation key "${key}" is outside the job's own destination "${destPath || "/"}" — refused.`,
    );
  }
  if (key === destPath)
    throw new VfsConflictError(
      "Refusing to delete the job's destination directory itself.",
    );
  const leaf = segs[segs.length - 1]!;
  if (!leaf.startsWith(`${stem}-`)) {
    throw new VfsConflictError(
      `"${leaf}" is not an output of this job (stem "${stem}") — rotation never deletes another job's files.`,
    );
  }
}

/**
 * Refuse a destination that would rotate into a root's base or swallow its own
 * source: "" (the root itself) is allowed by the UI for convenience and mapped
 * later, but `destPath === ""` + rotation would list the whole bucket root, so
 * rotation is disabled for it and the caller says so (see `runBackup`).
 */
export function assertDestUsable(destPath: string): void {
  if (destPath.includes("\0") || destPath.split("/").includes("..")) {
    throw new VfsConflictError("Destination path is not usable.");
  }
}

/**
 * `mkdir -p` through a VFS: walks the segments, ignoring "already exists".
 * Needed because copy mode writes arbitrary nested keys and no adapter creates
 * parents on `write()`. s3's mkdir is a documented no-op success (RESEARCH §9),
 * which is exactly right here.
 */
export async function ensureDir(
  vfs: Vfs,
  dir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (dir === "" || !vfs.mkdir) return;
  const segs = dir.split("/").filter(Boolean);
  let acc = "";
  for (const s of segs) {
    acc = acc === "" ? s : `${acc}/${s}`;
    try {
      await vfs.mkdir(acc, { signal });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      // Exists / no-op / backend without real dirs are all fine; anything else stops the run.
      if (code === "VFS_CONFLICT" || code === "VFS_NOT_SUPPORTED") continue;
      throw err;
    }
  }
}

/** Join a root-relative dir with root-relative rel parts (no jail work: the VFS does that). */
export function joinRelPath(dir: string, rel: string): string {
  return dir === "" ? rel : `${dir}/${rel}`;
}

/* ── the one run ───────────────────────────────────────────────────────────── */

export interface RunInput {
  sourceVfs: Vfs;
  destVfs: Vfs;
  /**
   * Every selected path, root-relative, in archive order ("" = the whole root).
   * At least one is required: `runJob` refuses an empty list rather than writing
   * an empty archive over a job whose paths were mistyped or moved.
   */
  sourcePaths: readonly string[];
  /** Root-relative destination DIRECTORY ("" = the destination root itself). */
  destPath: string;
  mode: "compressed" | "copy";
  format: ArchiveFormat;
  stem: string;
  spec: FilterSpec;
  options: JobOptions | null;
  nowMs?: number;
  /** Scratch file base (compressed runs). Absent ⇒ the final name is streamed directly. */
  tempFile?: string;
  signal?: AbortSignal;
  /** Called after each item so the caller can show progress / enforce a wall clock. */
  onProgress?: (done: number) => void;
}

export interface RunDetailItem {
  path: string;
  ok: boolean;
  reason?: string;
  bytes?: number;
}

export interface RunResult {
  status: "ok" | "partial" | "failed";
  stopReason: string | null;
  matched: number;
  copied: number;
  skipped: number;
  bytesIn: number;
  bytesOut: number;
  /** Destination key of the archive (compressed) or of the output directory (copy mode, informational). */
  output: string | null;
  error: string | null;
  /** True when every per-item write was individually verified (copy mode: all files ok and re-stat'ed). */
  atomic: boolean;
  detail: RunDetailItem[];
  detailTruncated: boolean;
  /** sha256 of a compressed output (proof that what we verified is what we packed). */
  sha256: string | null;
  /** Per-backend honesty note for the UI/docs; never a promise of cross-backend atomicity. */
  notes: string[];
}

function capDetail(
  list: RunDetailItem[],
  max = env.FILES_BACKUP_DETAIL_MAX_ITEMS,
): { detail: RunDetailItem[]; truncated: boolean } {
  if (list.length <= max) return { detail: list, truncated: false };
  return { detail: list.slice(0, max), truncated: true };
}

/**
 * A selected path that vanished mid-schedule is reported, never hidden: an
 * archive that simply omits it reads as a complete backup of the selection, and
 * `ok` would claim the whole selection was saved when part of it was not there
 * to read. Both modes phrase it identically, so a run's `notes` can be trusted.
 */
function missingSourceNote(state: EnumState): string | null {
  if (state.missing.length === 0) return null;
  return `missing-source(${state.missing.map((m) => m.path).join(",")})`;
}

function pushMissingSourceNote(notes: string[], state: EnumState): void {
  const note = missingSourceNote(state);
  if (note) notes.push(`${note} — not present on the source root.`);
}

function failureResult(
  err: unknown,
  state: EnumState,
  detail: RunDetailItem[],
  notes: string[],
): RunResult {
  const { detail: d, truncated } = capDetail(detail);
  const msg = safeErrorDetail(err, "backup run failed");
  return {
    status: "failed",
    stopReason: state.stopReason,
    matched: state.matched,
    copied: 0,
    skipped: state.skipped.length,
    bytesIn: state.totalBytes,
    bytesOut: 0,
    output: null,
    error: msg,
    atomic: false,
    detail: d,
    detailTruncated: truncated,
    sha256: null,
    notes,
  };
}

async function readableToAsync(
  rs: ReadableStream<Uint8Array>,
): Promise<AsyncIterable<Uint8Array>> {
  return {
    async *[Symbol.asyncIterator]() {
      const reader = rs.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

/**
 * One backup run. Never throws for "operational" failures (a missing source, an
 * over-cap archive, a truncating cap): those are RESULT STATUS, because the run
 * row and the audit row must exist either way. It throws only for programmer
 * errors (a VFS that cannot write at all is caught and reported too — see the
 * single top-level catch).
 */
export async function runBackup(input: RunInput): Promise<RunResult> {
  const nowMs = input.nowMs ?? Date.now();
  const started = new Date(nowMs);
  const limits = resolveJobLimits(input.options);
  const notes: string[] = [];
  const detail: RunDetailItem[] = [];
  const state = newEnumState();
  const cf = compileFilter(input.spec, { nowMs }); // THE engine, same as the preview

  if (!input.destVfs.write) {
    return failureResult(
      new VfsConflictError("The destination root's backend cannot write."),
      state,
      detail,
      notes,
    );
  }
  if (input.mode === "compressed" && input.destPath === "") {
    notes.push(
      "Destination is the destination root itself: output rotation is skipped for this job (rotating a bucket/volume root is refused by design).",
    );
  }
  const output = jobOutputName(input.stem, input.mode, input.format, started);
  const outputKey = joinRelPath(input.destPath, output);

  // The listing hides dotfiles unless the job (or its filter) asks for them, and
  // the engine separately decides hidden-ness — so a job CAN name a dotfile in
  // its filter and still require includeHidden to reach it. Both halves are on
  // purpose: the VFS decides visibility, the filter decides selection.
  // Scan budget vs copy budget: `scanned` counts ENTRIES EXAMINED, `maxFiles`
  // counts files to COPY, and a tree with a low match rate needs the first to be
  // much larger than the second. The run gets `max(FILES_BACKUP_PREVIEW_SCAN_MAX,
  // 20 × maxFiles)`; beyond that the walk stops with stopReason "scan-budget"
  // rather than roaming a huge volume forever (the wall clock in
  // backup-scheduler.ts is the second, coarser bound).
  const scanMax = Math.max(
    env.FILES_BACKUP_PREVIEW_SCAN_MAX,
    limits.maxFiles * 20,
  );
  const src = enumerateMatches(
    input.sourceVfs,
    input.sourcePaths,
    cf,
    {
      limits,
      nowMs,
      scanMax,
      signal: input.signal,
    },
    state,
  );

  const push = (
    pathKey: string,
    ok: boolean,
    reason?: string,
    bytes?: number,
  ): void => {
    if (detail.length < env.FILES_BACKUP_DETAIL_MAX_ITEMS * 2)
      detail.push({
        path: pathKey,
        ok,
        ...(reason ? { reason } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
      });
  };

  try {
    if (input.mode === "copy") {
      return await runCopy(
        input,
        src,
        state,
        outputKey,
        detail,
        push,
        notes,
        limits,
      );
    }
    return await runCompressed(
      input,
      src,
      state,
      outputKey,
      detail,
      push,
      notes,
      limits,
    );
  } catch (err) {
    return failureResult(err, state, detail, notes);
  }
}

/** Verification for one copied file: re-stat the destination and compare sizes. */
async function verifyFile(
  vfs: Vfs,
  key: string,
  expectedBytes: number,
): Promise<string | null> {
  try {
    const st = await vfs.stat(key);
    if (!st) return "not found after write";
    if (st.symlink) return "destination is a symlink (refused)";
    if (st.bytes !== null && st.bytes !== expectedBytes)
      return `size ${st.bytes} != ${expectedBytes} after write`;
    return null;
  } catch (err) {
    return `verify failed: ${safeErrorDetail(err)}`;
  }
}

async function runCopy(
  input: RunInput,
  src: AsyncGenerator<MatchItem>,
  state: EnumState,
  outputDir: string,
  detail: RunDetailItem[],
  push: (p: string, ok: boolean, r?: string, b?: number) => void,
  notes: string[],
  limits: ResolvedLimits,
): Promise<RunResult> {
  // Preserve the source tree's shape under the run's own output directory; copy
  // mode NEVER overwrites in place, so a re-run of the same job never destroys
  // an earlier run's files (rotation, not mutation, is how history shrinks).
  await ensureDir(input.destVfs, outputDir, input.signal);
  const copyBase = archiveBase(input.sourcePaths);
  let copied = 0;
  let skipped = 0;
  let bytesOut = 0;
  let verifyFailures = 0;
  for (;;) {
    const next = await src.next();
    if (next.done) {
      assertAnySourceResolved(state, input.sourcePaths);
      break;
    }
    const item = next.value;
    const rel = stripSourcePrefix(item.path, copyBase);
    const destKey = joinRelPath(outputDir, rel);
    if (limits.onConflict === "skip") {
      const existing = await input.destVfs.stat(destKey).catch(() => null);
      if (existing) {
        skipped += 1;
        push(destKey, false, "exists");
        continue;
      }
    }
    try {
      const parent = destKey.includes("/")
        ? destKey.slice(0, destKey.lastIndexOf("/"))
        : "";
      await ensureDir(input.destVfs, parent, input.signal);
      const stream = await input.sourceVfs.open(item.path, {
        signal: input.signal,
      });
      await input.destVfs.write!(destKey, stream);
      // Verified is a claim backed by a check (BackupObjectCopy discipline).
      const problem = await verifyFile(input.destVfs, destKey, item.bytes);
      if (problem) {
        verifyFailures += 1;
        skipped += 1;
        push(destKey, false, problem, item.bytes);
        continue;
      }
      copied += 1;
      bytesOut += item.bytes;
      push(destKey, true, undefined, item.bytes);
      input.onProgress?.(copied);
    } catch (err) {
      skipped += 1;
      push(destKey, false, safeErrorDetail(err));
    }
  }
  if (input.destPath === "") {
    notes.push(
      "Destination is the destination root itself: output rotation is skipped for this job by design.",
    );
  }
  const { detail: d, truncated } = capDetail(detail);
  // Status ladder, honestly:
  //   failed  — nothing copied while something was tried (matched>0 or attempted items)
  //   partial — a cap stopped the walk, or per-file problems left work undone
  //   ok      — every examined match copied AND every write verified, and there
  //             WAS at least one match (an empty backup is reported `partial` with
  //             stopReason "no-matches": a job that silently copies nothing for a
  //             month is the failure an operator must not discover at restore time)
  const anythingTried = state.matched > 0 || detail.length > 0;
  // A selected path that vanished is reported, never hidden: `ok` would claim
  // the whole selection was backed up when part of it was not there to read.
  const missingNote = missingSourceNote(state);
  const status: RunResult["status"] =
    copied === 0 && anythingTried
      ? "failed"
      : state.truncated ||
          verifyFailures > 0 ||
          skipped > 0 ||
          copied === 0 ||
          missingNote
        ? "partial"
        : "ok";
  const noMatches = state.matched === 0;
  const stopReason =
    state.stopReason ??
    (input.signal?.aborted
      ? "deadline"
      : missingNote
        ? "source-missing"
        : noMatches
          ? "no-matches"
          : verifyFailures > 0
            ? "per-file-errors"
            : skipped > 0
              ? "per-file-skips"
              : null);
  if (missingNote)
    notes.push(`${missingNote} — not present on the source root.`);
  notes.push(
    "Copy mode writes each file through the destination VFS; there is no cross-file atomicity (see docs/files.md §15).",
  );
  return {
    status,
    stopReason: status === "ok" ? null : stopReason,
    matched: state.matched,
    copied,
    skipped: skipped + state.skipped.length,
    bytesIn: state.totalBytes,
    bytesOut,
    output: outputDir,
    error:
      verifyFailures > 0
        ? `${verifyFailures} file(s) failed verification and were not counted`
        : null,
    atomic: false,
    detail: d,
    detailTruncated: truncated,
    sha256: null,
    notes,
  };
}

async function runCompressed(
  input: RunInput,
  src: AsyncGenerator<MatchItem>,
  state: EnumState,
  outputKey: string,
  detail: RunDetailItem[],
  push: (p: string, ok: boolean, r?: string, b?: number) => void,
  notes: string[],
  limits: ResolvedLimits,
): Promise<RunResult> {
  const caps = archiveCaps();
  async function* sources(): AsyncGenerator<ArchiveSource> {
    // A single-path job keeps its historical layout (contents rooted at the
    // archive's own name); a MULTI-selection is rooted at the deepest directory
    // the paths share — `tmp/rm-a/f1.txt` + `tmp/rm-b/f2.txt` come out as
    // `rm-a/f1.txt` + `rm-b/f2.txt`, which is both restorable and readable in a
    // tar listing. `commonParentDir` returns "" when nothing is shared, and
    // stripping nothing then stores the full root-relative paths.
    const base = archiveBase(input.sourcePaths);
    for (;;) {
      const next = await src.next();
      if (next.done) {
        assertAnySourceResolved(state, input.sourcePaths);
        break;
      }
      const item = next.value;
      const stream = await input.sourceVfs.open(item.path, {
        signal: input.signal,
      });
      yield {
        name: stripSourcePrefix(item.path, base),
        kind: "file",
        size: item.bytes,
        mtimeSec: item.mtimeMs === null ? 0 : Math.floor(item.mtimeMs / 1000),
        // Mode is advisory: archives.ts normalises to 0644/0755 and drops
        // setuid/setgid/sticky on purpose (a backup must not migrate an LPE).
        mode: limits.perms ? 0o644 : 0o600,
        body: await readableToAsync(stream),
      };
      input.onProgress?.(state.matched);
    }
  }

  const packed = compressArchive(input.format, sources(), caps);
  const tempFile = input.tempFile;

  // ── staged path: hash + size the archive OFF-DESTINATION, then place it ──
  // The final destination name is never written incrementally: a crashed run
  // must not leave a file that looks like a good backup (the same lesson the
  // object-store shipping feature learned).
  if (tempFile) {
    await fs
      .mkdir(path.dirname(tempFile), { recursive: true, mode: 0o700 })
      .catch(() => undefined);
    const hash = createHash("sha256");
    let bytes = 0;
    const fh = await fs.open(tempFile, "w", 0o600);
    try {
      const reader = packed.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        bytes += value.byteLength;
        hash.update(value);
        await fh.write(value);
      }
      await fh.sync().catch(() => undefined);
    } finally {
      await fh.close();
    }
    const sha256 = hash.digest("hex");
    const final = await packed.done;
    // Self-check of the staging itself before ANY destination claim.
    const st = await fs.stat(tempFile).catch(() => null);
    if (!st || st.size !== bytes || bytes !== final.bytes) {
      await fs.rm(tempFile, { force: true }).catch(() => undefined);
      throw new Error(
        `staged archive size mismatch (staged ${st?.size ?? "unreadable"}, streamed ${bytes}, packer ${final.bytes}) — output discarded`,
      );
    }
    await ensureDir(input.destVfs, input.destPath, input.signal);
    const fh2 = await fs.open(tempFile, "r");
    try {
      const nodeStream = fh2.createReadStream();
      await input.destVfs.write!(
        outputKey,
        Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>,
      );
    } finally {
      await fh2.close().catch(() => undefined);
    }
    // VERIFY at the destination, comparing against the staged proof.
    const dest = await input.destVfs.stat(outputKey).catch(() => null);
    const problem = !dest
      ? "archive not found at destination after write"
      : dest.symlink
        ? "destination key is a symlink (refused)"
        : dest.bytes !== null && dest.bytes !== bytes
          ? `destination size ${dest.bytes} != staged ${bytes}`
          : null;
    await fs.rm(tempFile, { force: true }).catch(() => undefined);
    if (problem) {
      // An unverified output is never reported as ok, and never left as the
      // final name if we can remove it: try, and say so if that failed.
      await input.destVfs.remove?.(outputKey).catch(() => undefined);
      throw new Error(problem);
    }
    push(outputKey, true, undefined, bytes);
    if (input.format === "tar.zst") {
      notes.push(
        "tar.zst uses Node's experimental zstd: never keep a .tar.zst as the only copy (docs/files.md §15).",
      );
    }
    const { detail: d, truncated } = capDetail(detail);
    pushMissingSourceNote(notes, state);
    // An archive of nothing verifies perfectly and saves nothing: report it as
    // `partial` + `no-matches`, never as a clean ok (see runCopy's status ladder).
    const status: RunResult["status"] =
      state.truncated || state.matched === 0 || state.missing.length > 0
        ? "partial"
        : "ok";
    return {
      status,
      stopReason:
        status === "ok"
          ? null
          : (state.stopReason ??
            (state.missing.length > 0 ? "source-missing" : "no-matches")),
      matched: state.matched,
      copied: state.matched - state.skipped.length,
      skipped: state.skipped.length,
      bytesIn: state.totalBytes,
      bytesOut: bytes,
      output: outputKey,
      error: state.truncated ? `stopped early: ${state.stopReason}` : null,
      atomic: packed.stats.atomic,
      detail: d,
      detailTruncated: truncated,
      sha256,
      notes,
    };
  }

  // ── direct path: stream into the destination VFS (no scratch volume) ──
  await ensureDir(input.destVfs, input.destPath, input.signal);
  const hash = createHash("sha256");
  const counter = { bytes: 0 };
  const tee = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      hash.update(chunk);
      counter.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const placed = packed.body.pipeThrough(tee);
  await input.destVfs.write!(outputKey, placed);
  const final = await packed.done;
  const sha256 = hash.digest("hex");
  const dest = await input.destVfs.stat(outputKey).catch(() => null);
  const problem = !dest
    ? "archive not found at destination after write"
    : dest.bytes !== null && dest.bytes !== counter.bytes
      ? `destination size ${dest.bytes} != streamed ${counter.bytes}`
      : counter.bytes !== final.bytes
        ? `streamed ${counter.bytes} != packer ${final.bytes}`
        : null;
  if (problem) {
    await input.destVfs.remove?.(outputKey).catch(() => undefined);
    throw new Error(problem);
  }
  push(outputKey, true, undefined, counter.bytes);
  if (input.format === "tar.zst") {
    notes.push(
      "tar.zst uses Node's experimental zstd: never keep a .tar.zst as the only copy (docs/files.md §15).",
    );
  }
  const { detail: d, truncated } = capDetail(detail);
  pushMissingSourceNote(notes, state);
  const directStatus: RunResult["status"] =
    state.truncated || state.matched === 0 || state.missing.length > 0
      ? "partial"
      : "ok";
  return {
    status: directStatus,
    stopReason:
      directStatus === "ok"
        ? null
        : (state.stopReason ??
          (state.missing.length > 0 ? "source-missing" : "no-matches")),
    matched: state.matched,
    copied: Math.max(0, state.matched - state.skipped.length),
    skipped: state.skipped.length,
    bytesIn: state.totalBytes,
    bytesOut: counter.bytes,
    output: outputKey,
    error: state.truncated ? `stopped early: ${state.stopReason}` : null,
    atomic: packed.stats.atomic,
    detail: d,
    detailTruncated: truncated,
    sha256,
    notes,
  };
}

/**
 * Prefix stripped off every member of an archive / copy output for this
 * selection. ONE rule shared by both modes, so a `copy` job and a `tar.gz` job
 * over the same selection produce the same tree:
 *
 *   • one path   → the path itself, i.e. byte-for-byte the historical layout
 *                  (`etc/nginx` selected ⇒ entries are `etc/nginx/…`), and
 *   • several    → the deepest directory the whole selection shares, so
 *                  `etc/nginx` + `etc/hosts` give `nginx/…` + `hosts`, and
 *   • none shared (`etc/nginx` + `var/log`) → "" ⇒ entries stay root-relative.
 *
 * Storing the tail relative to EACH source was the tempting alternative, and it
 * loses: `a/logs/x.log` + `b/logs/x.log` both collapse to `x.log` and overwrite
 * each other. Anything at or above the common parent keeps its position, so two
 * selected subtrees can never collide with each other.
 */
export function archiveBase(sourcePaths: readonly string[]): string {
  return commonParentDir(sourcePaths);
}

/**
 * The deepest directory every path in `paths` sits inside (a path counts as
 * sitting inside itself; "" = no shared parent, e.g. `etc/nginx` + `var/log`).
 * Compared SEGMENT by segment, so `a-b/c` + `a/c` share nothing even though the
 * strings share a prefix — a partial component is not a directory.
 */
export function commonParentDir(paths: readonly string[]): string {
  if (paths.length === 0 || paths.includes("")) return "";
  const split = paths.map((p) => p.split("/"));
  let common = split[0]!;
  for (const segs of split.slice(1)) {
    let i = 0;
    while (i < common.length && i < segs.length && common[i] === segs[i]) {
      i += 1;
    }
    common = common.slice(0, i);
    if (common.length === 0) return "";
  }
  return common.join("/");
}

/**
 * Fail loudly when NONE of the selected paths resolved. Without this, moving a
 * directory and forgetting the job produces a `partial` run every night, which
 * reads like a warning rather than a broken backup; a run where every path is
 * gone has no ambiguous reading, so it is a hard failure with the paths named.
 */
export function assertAnySourceResolved(
  state: EnumState,
  sourcePaths: readonly string[],
): void {
  if (state.matched > 0 || state.missing.length < sourcePaths.length) return;
  throw Object.assign(
    new Error(
      `None of the ${sourcePaths.length} selected source path(s) exist: ${state.missing.map((m) => m.path).join(", ")}`,
    ),
    { code: "VFS_NOT_FOUND", sourceMissing: state.missing.map((m) => m.path) },
  );
}

export function stripSourcePrefix(pathKey: string, sourcePath: string): string {
  if (sourcePath !== "" && pathKey.startsWith(`${sourcePath}/`))
    return pathKey.slice(sourcePath.length + 1);
  if (sourcePath !== "" && pathKey === sourcePath)
    return pathKey.slice(pathKey.lastIndexOf("/") + 1);
  return pathKey;
}

/* ── rotation ──────────────────────────────────────────────────────────────── */

export interface RotationResult {
  deleted: string[];
  failed: Array<{ key: string; error: string }>;
  kept: number;
  /** Set when rotation could not run at all (unreadable destination). */
  skippedReason: string | null;
}

/**
 * Keep the newest `keep` OUTPUTS OF THIS JOB inside destPath (0 = keep all).
 * `listOneLevel` is used, never a recursive walk: rotation deletes files, and a
 * recursive listing would put other people's nested content in scope.
 *
 * For copy mode a "run output" is a DIRECTORY (`<stem>-<stamp>/`); directories
 * are matched on the same stem rule and removed recursively, because an empty
 * directory from a deleted run would otherwise be indistinguishable from one the
 * operator made.
 */
/**
 * Depth-first empty of one OWN run directory, child keys re-guarded against the
 * same job rule (they are inside a key that passed the guard, so they can only
 * fail on the dot-segment/root rules — which is exactly the safety wanted).
 * Symlinks abort the subtree: adapters refuse to delete them, and rotation must
 * not half-delete around a link an operator should look at first.
 */
function assertInsideRunDir(key: string, dir: string): void {
  if (key.split("/").includes(".") || key.split("/").includes("..")) {
    throw new VfsConflictError(
      `Rotation key "${key}" contains a dot segment and is refused.`,
    );
  }
  if (!(key === dir || key.startsWith(`${dir}/`))) {
    throw new VfsConflictError(
      `Rotation key "${key}" escaped its own run directory "${dir}" — refused.`,
    );
  }
  if (!key.startsWith(dir)) {
    throw new VfsConflictError(
      `Rotation key "${key}" is not below "${dir}" — refused.`,
    );
  }
}

async function removeTreeBelow(
  vfs: Vfs,
  dir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!vfs.remove) throw new VfsConflictError("backend cannot delete");
  // The parent key already passed `assertJobPrunableKey`; everything below it is
  // in scope by construction (copy mode writes arbitrary file names under the
  // run dir, so a stem rule on leaves would be wrong). What still must hold at
  // every level: no dot segments, and the listing may never hand us a key
  // outside the run directory.
  let token: string | null = null;
  do {
    const page = await vfs.list(dir, {
      token,
      limit: 1000,
      includeHidden: true,
      signal,
    });
    for (const e of page.entries) {
      if (e.symlink)
        throw new VfsConflictError(
          `Symbolic links must be emptied manually: ${e.path}`,
        );
      assertInsideRunDir(e.path, dir);
      if (e.type === "dir") {
        await removeTreeBelow(vfs, e.path, signal);
        await vfs.remove(e.path, { signal });
      } else {
        await vfs.remove(e.path, { signal });
      }
    }
    token = page.nextToken;
  } while (token);
}

export async function rotateJobOutputs(opts: {
  vfs: Vfs;
  destPath: string;
  stem: string;
  keep: number;
  mode: "compressed" | "copy";
  signal?: AbortSignal;
}): Promise<RotationResult> {
  const { vfs, destPath, stem, keep, mode } = opts;
  if (keep <= 0)
    return { deleted: [], failed: [], kept: 0, skippedReason: null };
  if (destPath === "") {
    return {
      deleted: [],
      failed: [],
      kept: 0,
      skippedReason: "destination is the root itself (never rotated)",
    };
  }
  if (!vfs.remove)
    return {
      deleted: [],
      failed: [],
      kept: 0,
      skippedReason: "backend cannot delete",
    };
  const mine: Array<{ key: string; mtimeMs: number; isDir: boolean }> = [];
  let token: string | null = null;
  try {
    do {
      const page = await vfs.list(destPath, {
        token,
        limit: Math.min(1000, env.FILES_MAX_LIST),
        includeHidden: true,
        signal: opts.signal,
      });
      for (const e of page.entries) {
        const leaf = e.path.slice(e.path.lastIndexOf("/") + 1);
        if (!leaf.startsWith(`${stem}-`)) continue;
        const dirShape = mode === "copy" && e.type === "dir";
        const fileShape = mode === "compressed" && e.type === "file";
        if (!dirShape && !fileShape) continue;
        mine.push({
          key: e.path,
          mtimeMs: e.mtime ? Date.parse(e.mtime) || 0 : 0,
          isDir: e.type === "dir",
        });
      }
      token = page.nextToken;
    } while (token);
  } catch (err) {
    return {
      deleted: [],
      failed: [],
      kept: 0,
      skippedReason: `destination listing failed: ${safeErrorDetail(err)}`,
    };
  }
  // Newest first by name (stamps are fixed-width UTC, so lexical == temporal and
  // survives an mtime that a backend did not report) with mtime as a tiebreak.
  mine.sort((a, b) => {
    const an = a.key.slice(a.key.lastIndexOf("/") + 1);
    const bn = b.key.slice(b.key.lastIndexOf("/") + 1);
    if (an !== bn) return an < bn ? 1 : -1;
    return b.mtimeMs - a.mtimeMs;
  });
  const doomed = mine.slice(keep);
  const deleted: string[] = [];
  const failed: Array<{ key: string; error: string }> = [];
  for (const item of doomed) {
    try {
      // Re-derive the guard at delete time, from the values we are actually
      // holding — a caller that computed `doomed` under different values still
      // cannot get past it.
      assertJobPrunableKey({ key: item.key, destPath, stem });
      if (item.isDir) {
        // The VFS contract is "remove deletes one object; recursive:true means
        // 'an empty directory is allowed', not 'rm -rf'" (see ops.ts, which has
        // the same rule for the UI delete). So descend ourselves, files first
        // then dirs bottom-up; every nested key still passes the guard.
        await removeTreeBelow(vfs, item.key, opts.signal);
      }
      await vfs.remove(item.key, {
        recursive: item.isDir,
        signal: opts.signal,
      });
      deleted.push(item.key);
    } catch (err) {
      failed.push({ key: item.key, error: safeErrorDetail(err) });
    }
  }
  return {
    deleted,
    failed,
    kept: Math.min(keep, mine.length),
    skippedReason: null,
  };
}

/* ── temp scratch path (compressed runs) ───────────────────────────────────── */

/** Absolute scratch file for a job's archive; resolved from FILES_BACKUP_TEMP_DIR. */
export function jobTempFile(dir: string, stem: string, at: Date): string {
  const safe = safeFileStem(stem, 100);
  const name = `${safe}-${utcStamp(at)}-${process.pid}.tmp`;
  // `path.resolve` + a containment re-check: `dir` comes from env (operator
  // input) and the name from a DB row, and neither may escape the scratch root.
  const base = path.resolve(dir);
  const abs = path.resolve(base, name);
  if (!abs.startsWith(base + path.sep))
    throw new VfsConflictError(
      "Scratch file path escaped FILES_BACKUP_TEMP_DIR.",
    );
  return abs;
}
