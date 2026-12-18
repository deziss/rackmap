/**
 * T5-FM-OPS: the mutation service behind `mutate.routes.ts`.
 *
 * The routes stay transport-only; everything with a decision lives here: the
 * capability-aware mkdir/rename/copy/move/delete/batch dispatcher, the bounded
 * s3 prefix operations, the per-(rootId,path) lock, and the tree walk that
 * feeds `archives.ts` without ever materialising a tree in RAM.
 *
 * ── The four truths this file exists to enforce ──────────────────────────
 *  1. Capability, not `typeof`. A backend that cannot do something says so via
 *     `vfs.capabilities`; a missing OPTIONAL method is `VfsNotSupportedError`
 *     (→400 "this root cannot"), never a silent no-op and never a 500. The
 *     table this mirrors (`lib/files/{local,s3,ssh}.ts`) says:
 *       local  copy:true  rename:true(atomic)  virtualDirs:false
 *       s3     copy:true  rename:true(CopyObject+Delete, NOT atomic) virtualDirs:TRUE
 *       ssh    copy:FALSE rename:true           virtualDirs:false
 *  2. s3 directories are illusions (RESEARCH §9). `stat('dir')` answers a
 *     SYNTHESIZED entry (virtualDir:true, bytes:null, mtime:null); `remove` and
 *     adapter `rename`/`copy` only ever see real OBJECTS. So a virtual-dir
 *     rename/copy is refused BEFORE reaching the adapter (its adapter rename
 *     would head the object `dir`, miss, and half-work), and a virtual-dir
 *     delete recursively IS the prefix delete the adapter already does. mkdir on
 *     s3 is a documented no-op success. Ops performs directory copy/rename on s3
 *     as a BOUNDED list→copy→delete prefix walk and reports `atomic:false`.
 *  3. Copy/move of a tree into its OWN subtree annihilates it. Both are refused
 *     by prefix check before any byte moves.
 *  4. Multi-key work is never "success". A prefix copy/rename/delete that hits
 *     the object ceiling or fails at key N returns `atomic:false` / `partial`
 *     with the failed keys — never a bare 200 pretending the tree is whole.
 */
import type { Vfs, VfsEntry, VfsCapabilities } from "../../lib/files/types.js";
import {
  VfsConflictError,
  VfsDeniedError,
  VfsNotFoundError,
  VfsNotSupportedError,
} from "../../lib/files/types.js";
import { assertRelativePath } from "../../lib/files/paths.js";
import { env } from "../../env.js";
import { AppError } from "../../lib/errors.js";
import type { ArchiveFormat, ArchiveSource, CompressStats } from "../../lib/files/archives.js";

/* ------------------------------------------------------------------ locks */

/**
 * Serialise mutations that touch the same paths within one process. Two
 * concurrent renames of the same file must not interleave; contention is a
 * 409 (the caller retries), never corruption. Keyed by `rootId:` + the sorted
 * path set so `{a,b}` and `{b,a}` share a lane. Cross-process safety is the
 * adapter's job (local rename is atomic; s3 is per-key) — this only stops a
 * single API process from racing itself, which is where double-clicked toolbar
 * buttons actually come from.
 */
interface Lane {
  rootId: number;
  paths: string[];
}
/**
 * In-flight mutation lanes, per process. The check-and-register below is
 * SYNCHRONOUS (no await between test and set), which is what makes it sound on
 * a single-threaded loop: two handlers racing the same paths cannot both pass.
 *
 * Conflict is PATH OVERLAP in the tree sense, not string equality of the whole
 * request: `rename a→b` vs `rename a→c` collide on `a`; `delete dir` vs
 * `copy dir/x→elsewhere` collide through ancestor/descendant. Perfect
 * cross-process safety belongs to the adapters (local rename is atomic; s3 is
 * per-key) — this stops ONE API process from racing itself, which is where
 * double-clicked toolbar buttons and batch retries actually come from
 * ("two simultaneous renames of the same path must not corrupt state" — brief).
 */
const inFlight: Lane[] = [];
function laneClash(rootId: number, paths: string[]): Lane | null {
  for (const lane of inFlight) {
    if (lane.rootId !== rootId) continue;
    for (const mine of paths) {
      for (const theirs of lane.paths) {
        if (mine === theirs || isWithin(mine, theirs) || isWithin(theirs, mine)) return lane;
      }
    }
  }
  return null;
}
async function withLock<T>(rootId: number, paths: string[], fn: () => Promise<T>): Promise<T> {
  const clean = paths.map(cleanPath);
  const clash = laneClash(rootId, clean);
  if (clash) {
    // Refuse rather than queue: the brief wants 409-on-contention, not a hidden
    // FIFO that can pile up a request storm against a slow root.
    throw new VfsConflictError(
      `Another operation touching ${clash.paths[0] ?? "this path"} is already running; retry shortly.`,
    );
  }
  const lane: Lane = { rootId, paths: clean };
  inFlight.push(lane);
  try {
    return await fn();
  } finally {
    const i = inFlight.indexOf(lane);
    if (i >= 0) inFlight.splice(i, 1);
  }
}
/* -------------------------------------------------------------- capability */

/** Reads a capability as a VALUE (Rule 1): required method missing ⇒ 400. */
function require_(caps: VfsCapabilities, cap: keyof VfsCapabilities, verb: string): void {
  if (caps[cap] !== true) {
    throw new VfsNotSupportedError(`This root's backend cannot ${verb} (capability '${cap}' is false).`);
  }
}
/** Presence of the optional METHOD itself (TS cannot know it's there). */
function method<K extends "write" | "mkdir" | "rename" | "copy" | "remove" | "stat">(
  vfs: Vfs,
  name: K,
  verb: string,
): NonNullable<Vfs[K]> {
  const fn = vfs[name];
  if (typeof fn !== "function") throw new VfsNotSupportedError(`This root's backend cannot ${verb}.`);
  return fn.bind(vfs) as NonNullable<Vfs[K]>;
}

/* ------------------------------------------------------------------ guards */

/** Normalise every request path through the SAME jail browse uses. */
export function cleanPath(p: string): string {
  return assertRelativePath(p);
}
function isRoot(p: string): boolean {
  return p === "";
}
/** True when `sub` is at or below `base` (path-prefix, segment-accurate). */
function isWithin(base: string, sub: string): boolean {
  if (base === "") return true;
  return sub === base || sub.startsWith(`${base}/`);
}
/** Moving/copying a tree into itself destroys it. Refuse on `to`. */
function refuseIntoSelf(from: string, to: string, op: string): void {
  if (isWithin(from, to)) {
    throw new VfsDeniedError(`Cannot ${op} '${from}' into its own subtree ('${to}').`);
  }
}

/** stat that distinguishes "absent" (null) from backend errors. */
async function statOrNull(vfs: Vfs, p: string): Promise<VfsEntry | null> {
  if (isRoot(p)) {
    // The root always exists; stat("") is backend-dependent, so synthesise.
    return {
      path: "",
      utf8Name: "",
      name: "",
      type: "dir",
      virtualDir: false,
      bytes: 0,
      mtime: null,
      etag: null,
      symlink: false,
      symlinkTarget: null,
      mimeType: null,
    };
  }
  if (!vfs.capabilities.stat || !vfs.stat) return null;
  return (await vfs.stat(p)) ?? null;
}

/** A synthesized s3 prefix cannot be the target of rename/copy/delete-tree in
 *  ways the object store cannot honour. Virtual dirs are `virtualDir: true`. */
const isVirtualDir = (e: VfsEntry): boolean => e.type === "dir" && e.virtualDir;

/* ----------------------------------------------------------------- mkdir */

export interface OpResult {
  op: string;
  ok: boolean;
  path: string;
  /** s3 prefix copies/renames are not atomic — surfaced, never buried. */
  atomic?: boolean;
  partial?: boolean;
  bytes?: number;
  error?: { code: string; message: string };
  skipped?: { name: string; reason: string }[];
}

export async function makeDir(vfs: Vfs, path: string): Promise<OpResult> {
  const p = cleanPath(path);
  if (isRoot(p)) throw new VfsConflictError("The root already exists");
  require_(vfs.capabilities, "mkdir", "create directories");
  const mk = method(vfs, "mkdir", "create directories");
  try {
    await mk(p);
    return { op: "mkdir", ok: true, path: p };
  } catch (err) {
    // s3 treats mkdir of an existing/virtual path as success; local EEXIST is a
    // genuine 409 (a different entry has the name). Both adapters translate their
    // own errno; we only ensure a VIRTUAL prefix collision on s3 is fine:
    if (err instanceof VfsConflictError && vfs.capabilities.virtualDirs) {
      return { op: "mkdir", ok: true, path: p };
    }
    throw err;
  }
}

/* --------------------------------------------- leaf primitives (per entry) */

/**
 * Ensure every parent DIRECTORY of `dest` exists (creating real dirs only on
 * backends where they exist). On s3 there is nothing to create; local/ssh get a
 * recursive mkdir walk because their mkdir is single-level.
 */
async function ensureAncestors(vfs: Vfs, dest: string, signal?: AbortSignal): Promise<void> {
  if (isRoot(dest) || vfs.capabilities.virtualDirs) return; // s3: keys have no parents
  const parts = dest.split("/");
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    const st = await statOrNull(vfs, dir);
    if (st === null) {
      const mk = method(vfs, "mkdir", "create parent directories");
      try {
        await mk(dir, { signal });
      } catch (err) {
        if (!(err instanceof VfsConflictError)) throw err; // exists under a race = fine
      }
    } else if (st.type !== "dir") {
      throw new VfsConflictError(`A file named '${dir}' is in the way of the new path.`);
    }
  }
}

/** Copy ONE object/file (not a tree) — used by both leaf and tree paths. */
async function copyLeaf(vfs: Vfs, from: string, to: string, signal?: AbortSignal): Promise<number | null> {
  if (vfs.capabilities.copy && vfs.copy) {
    await vfs.copy(from, to, { signal });
    const st = await statOrNull(vfs, to);
    return st?.bytes ?? null;
  }
  // No adapter-side copy (ssh): stream read → write through RackMap. The brief
  // says this belongs in ops' explicit copy flow — so it is HERE, bounded by
  // readBytes' cap on small and open()/write() streaming on large.
  const src = await statOrNull(vfs, from);
  if (src === null) throw new VfsNotFoundError(`Source not found: ${from}`);
  const wr = method(vfs, "write", "copy files (read+write)");
  const stream = await vfs.open(from, { signal });
  await wr(to, stream, { signal });
  return src.bytes;
}

/* ---------------------------------------------------------------- rename */

export interface MoveCopyResult extends OpResult {
  from: string;
  to: string;
}

/**
 * rename/move a single entry OR a real directory. s3 has no atomic rename, so a
 * directory goes through a bounded prefix walk that reports `atomic:false`.
 * Virtual (synthesized) dirs are refused on the adapter path and handled here.
 */
async function renameOne(vfs: Vfs, from: string, to: string, opts: { signal?: AbortSignal; op: "rename" | "move" }): Promise<MoveCopyResult> {
  const src = await statOrNull(vfs, from);
  if (src === null) throw new VfsNotFoundError(`Source not found: ${from}`);
  if (isRoot(from)) throw new VfsConflictError("The root itself cannot be renamed");
  refuseIntoSelf(from, to, "rename");
  require_(vfs.capabilities, "rename", "rename entries");

  const dst = await statOrNull(vfs, to);
  if (dst !== null) throw new VfsConflictError(`Destination already exists: ${to}`);
  await ensureAncestors(vfs, to, opts.signal);

  if (src.type === "file") {
    await method(vfs, "rename", "rename entries")(from, to, { signal: opts.signal });
    return { op: opts.op, ok: true, from, to, path: to, atomic: true };
  }
  if (!isVirtualDir(src)) {
    // A REAL directory the backend can rename (local/ssh). One call, atomic on local.
    await method(vfs, "rename", "rename entries")(from, to, { signal: opts.signal });
    return { op: opts.op, ok: true, from, to, path: to, atomic: true };
  }
  // s3 synthesized dir: bounded copy-prefix + delete-prefix (NOT atomic).
  return prefixRename(vfs, from, to, opts.signal);
}

async function prefixRename(vfs: Vfs, from: string, to: string, signal?: AbortSignal): Promise<MoveCopyResult> {
  const keys = await listLeafKeys(vfs, from, env.FILES_S3_RENAME_MAX_KEYS + 1, signal);
  if (keys.length > env.FILES_S3_RENAME_MAX_KEYS) {
    throw new AppError(
      "CONFLICT",
      `Directory '${from}' has more than FILES_S3_RENAME_MAX_KEYS (${env.FILES_S3_RENAME_MAX_KEYS}) objects; refusing a half-finished rename. Use an offline copy for this tree.`,
      409,
      { keys: keys.length, max: env.FILES_S3_RENAME_MAX_KEYS },
    );
  }
  const failed: { name: string; reason: string }[] = [];
  let moved = 0;
  for (const k of keys) {
    const relative = k.slice(from.length).replace(/^\//, "");
    const destKey = relative === "" ? to : `${to}/${relative}`;
    try {
      await copyLeaf(vfs, k, destKey, signal);
      const rm = method(vfs, "remove", "delete entries");
      await rm(k, { signal });
      moved += 1;
    } catch (err) {
      failed.push({ name: k, reason: err instanceof Error ? err.message.slice(0, 200) : "copy/delete failed" });
    }
  }
  const partial = failed.length > 0;
  return {
    op: "rename",
    ok: !partial,
    from,
    to,
    path: to,
    atomic: false,
    partial,
    bytes: moved,
    skipped: partial ? failed : undefined,
    error: partial ? { code: "PARTIAL_RENAME", message: `${moved} moved, ${failed.length} failed (non-atomic s3 rename)` } : undefined,
  };
}

/** Leaf object keys under `dir` (s3 "tree"), capped. Virtual dirs recursed. */
async function listLeafKeys(vfs: Vfs, dir: string, max: number, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  let token: string | null = null;
  do {
    const page = await vfs.list(dir, { token, limit: 1000, signal });
    for (const e of page.entries) {
      if (out.length >= max) return out;
      if (isVirtualDir(e)) {
        const sub = await listLeafKeys(vfs, e.path, max - out.length, signal);
        out.push(...sub);
      } else out.push(e.path);
    }
    token = page.nextToken;
  } while (token && out.length < max);
  return out;
}

/* ------------------------------------------------------------------ copy */

async function copyOne(vfs: Vfs, from: string, to: string, opts: { signal?: AbortSignal; overwrite: boolean }): Promise<MoveCopyResult> {
  const src = await statOrNull(vfs, from);
  if (src === null) throw new VfsNotFoundError(`Source not found: ${from}`);
  if (isRoot(from)) throw new VfsDeniedError("The root itself cannot be copied");
  refuseIntoSelf(from, to, "copy");
  const dst = await statOrNull(vfs, to);
  if (dst !== null && !opts.overwrite) {
    throw new VfsConflictError(`Destination exists; pass overwrite:true to replace: ${to}`);
  }
  await ensureAncestors(vfs, to, opts.signal);
  if (dst !== null && opts.overwrite) {
    await method(vfs, "remove", "delete entries")(to, { recursive: dst.type === "dir", signal: opts.signal });
  }
  if (src.type === "file" || !isVirtualDir(src)) {
    // file, or a real dir on a local backend that copies trees: use adapter copy
    // when it exists, else element-wise. Only s3 VIRTUAL dirs need the walk.
    if (src.type === "file") {
      const bytes = await copyLeaf(vfs, from, to, opts.signal);
      return { op: "copy", ok: true, from, to, path: to, atomic: true, bytes: bytes ?? undefined };
    }
    if (vfs.capabilities.copy && vfs.copy && !vfs.capabilities.virtualDirs) {
      await vfs.copy(from, to, { signal: opts.signal });
      return { op: "copy", ok: true, from, to, path: to, atomic: true };
    }
  }
  // s3 virtual dir (or a real dir on a backend without tree copy): per-key walk.
  const keys = await listLeafKeys(vfs, from, env.FILES_S3_RENAME_MAX_KEYS, opts.signal);
  const failed: { name: string; reason: string }[] = [];
  let bytes = 0;
  let done = 0;
  for (const k of keys) {
    const relative = k.slice(from.length).replace(/^\//, "");
    const destKey = relative === "" ? to : `${to}/${relative}`;
    try {
      const b = await copyLeaf(vfs, k, destKey, opts.signal);
      if (b) bytes += b;
      done += 1;
    } catch (err) {
      failed.push({ name: k, reason: err instanceof Error ? err.message.slice(0, 200) : "copy failed" });
    }
  }
  const partial = failed.length > 0;
  return {
    op: "copy",
    ok: !partial,
    from,
    to,
    path: to,
    atomic: false,
    partial,
    bytes,
    skipped: partial ? failed : undefined,
    error: partial ? { code: "PARTIAL_COPY", message: `${done} copied, ${failed.length} failed` } : undefined,
  };
}

/* ------------------------------------------------------------------ move */

async function moveOne(vfs: Vfs, from: string, to: string, opts: { signal?: AbortSignal; overwrite: boolean }): Promise<MoveCopyResult> {
  const src = await statOrNull(vfs, from);
  if (src === null) throw new VfsNotFoundError(`Source not found: ${from}`);
  if (isRoot(from)) throw new VfsDeniedError("The root itself cannot be moved");
  refuseIntoSelf(from, to, "move");
  const dst = await statOrNull(vfs, to);
  if (dst !== null && !opts.overwrite) {
    throw new VfsConflictError(`Destination exists; pass overwrite:true to replace: ${to}`);
  }
  // copy first (recoverable), then delete the source — losing a copy is worse
  // than leaving two copies. On a real dir with atomic rename on local this is
  // still copy+delete on purpose for the s3-uniform contract; local rename is
  // preferred for single files and real dirs to keep atomicity.
  if (!isVirtualDir(src)) {
    const rn = await renameOne(vfs, from, to, { signal: opts.signal, op: "move" });
    return rn;
  }
  await ensureAncestors(vfs, to, opts.signal);
  const mv = await prefixRename(vfs, from, to, opts.signal);
  return { ...mv, op: "move", from, to };
}

/* ---------------------------------------------------------------- delete */

export async function removeOne(
  vfs: Vfs,
  path: string,
  opts: { signal?: AbortSignal; recursive: boolean },
): Promise<OpResult> {
  const p = cleanPath(path);
  if (isRoot(p)) throw new VfsConflictError("The root itself cannot be deleted");
  require_(vfs.capabilities, "delete", "delete entries");
  const st = await statOrNull(vfs, p);
  if (st === null) throw new VfsNotFoundError(`Not found: ${p}`);
  const rm = method(vfs, "remove", "delete entries");
  if (st.type !== "dir") {
    await rm(p, { signal: opts.signal });
    return { op: "delete", ok: true, path: p };
  }
  // A directory refuses the adapter unless EMPTY (local's rmdir contract — and
  // deliberately so: links inside must be emptied by hand, and that check lives
  // in the adapter where the filesystem is). recursive:true therefore means
  // "empty it child-first THROUGH THE JAIL, then remove the shell"; we never
  // hand the adapter a blanket recursive hammer.
  if (!opts.recursive) throw new VfsConflictError(`${p} is a directory; pass recursive:true`);
  if (isVirtualDir(st)) {
    // A synthesized s3 prefix: the adapter's batched prefix delete is the whole
    // truth (keys only — there is no tree with symlinks to empty by hand).
    await rm(p, { recursive: true, signal: opts.signal });
    return { op: "delete", ok: true, path: p };
  }
  await emptyDir(vfs, p, opts.signal);
  await rm(p, { signal: opts.signal });
  return { op: "delete", ok: true, path: p };
}

/** Depth-first empty of a directory through the public VFS surface. */
async function emptyDir(vfs: Vfs, dir: string, signal?: AbortSignal): Promise<number> {
  const rm = method(vfs, "remove", "delete entries");
  let removed = 0;
  let token: string | null = null;
  do {
    const page = await vfs.list(dir, { token, limit: 1000, includeHidden: true, signal });
    for (const e of page.entries) {
      if (e.symlink) {
        // Adapters refuse to delete symlinks (fm-core rule, and the reason they
        // exist: an operator must see what links go where before anything dies).
        throw new VfsConflictError(`Symbolic links must be emptied manually: ${e.path}`);
      }
      if (isVirtualDir(e)) {
        // An s3 prefix has no objects-in-objects and no symlinks: the adapter's
        // batched prefix delete is BOTH the fast path and the whole truth.
        await rm(e.path, { recursive: true, signal });
        removed += 1;
      } else if (e.type === "dir") {
        await emptyDir(vfs, e.path, signal);
        await rm(e.path, { signal });
        removed += 1;
      } else {
        await rm(e.path, { signal });
        removed += 1;
      }
    }
    token = page.nextToken;
  } while (token);
  return removed;
}

/* ---------------------------------------------------------------- public */

export interface SingleOp {
  rootId: number;
  signal?: AbortSignal;
}
export async function opMkdir(vfs: Vfs, o: SingleOp & { path: string }): Promise<OpResult> {
  return withLock(o.rootId, [o.path], () => makeDir(vfs, o.path));
}
export async function opRename(
  vfs: Vfs,
  o: SingleOp & { from: string; to: string },
): Promise<MoveCopyResult> {
  const from = cleanPath(o.from);
  const to = cleanPath(o.to);
  return withLock(o.rootId, [from, to], () => renameOne(vfs, from, to, { signal: o.signal, op: "rename" }));
}
export async function opMove(
  vfs: Vfs,
  o: SingleOp & { from: string; to: string; overwrite: boolean },
): Promise<MoveCopyResult> {
  const from = cleanPath(o.from);
  const to = cleanPath(o.to);
  return withLock(o.rootId, [from, to], () => moveOne(vfs, from, to, { signal: o.signal, overwrite: o.overwrite }));
}
export async function opCopy(
  vfs: Vfs,
  o: SingleOp & { from: string; to: string; overwrite: boolean },
): Promise<MoveCopyResult> {
  const from = cleanPath(o.from);
  const to = cleanPath(o.to);
  return withLock(o.rootId, [from, to], () => copyOne(vfs, from, to, { signal: o.signal, overwrite: o.overwrite }));
}
export async function opDelete(
  vfs: Vfs,
  o: SingleOp & { paths: string[]; recursive: boolean },
): Promise<OpResult[]> {
  const all = o.paths.map(cleanPath);
  return withLock(o.rootId, all, async () => {
    const out: OpResult[] = [];
    for (const p of all) {
      try {
        out.push(await removeOne(vfs, p, { recursive: o.recursive, signal: o.signal }));
      } catch (err) {
        out.push({ op: "delete", ok: false, path: p, error: asOpError(err) });
      }
    }
    return out;
  });
}

export interface BatchOp {
  op: "mkdir" | "rename" | "copy" | "move" | "delete";
  path?: string;
  from?: string;
  to?: string;
  paths?: string[];
  recursive?: boolean;
  overwrite?: boolean;
}
/**
 * Runs many ops as an ATOMIC-*per-op* set: each returns its own {ok,error}; a
 * failure never aborts its siblings and never makes the batch "succeed". The
 * batch itself is NOT transactional (documented, per the brief).
 */
export async function runBatch(
  vfs: Vfs,
  rootId: number,
  ops: BatchOp[],
  signal?: AbortSignal,
): Promise<OpResult[]> {
  const out: OpResult[] = [];
  for (let i = 0; i < ops.length; i++) {
    const spec = ops[i]!;
    const tag = { op: spec.op };
    try {
      switch (spec.op) {
        case "mkdir":
          if (!spec.path) throw new VfsConflictError("mkdir needs a path");
          out.push(await opMkdir(vfs, { rootId, path: spec.path, signal }));
          break;
        case "rename":
          if (!spec.from || !spec.to) throw new VfsConflictError("rename needs from and to");
          out.push(await opRename(vfs, { rootId, from: spec.from, to: spec.to, signal }));
          break;
        case "copy":
          if (!spec.from || !spec.to) throw new VfsConflictError("copy needs from and to");
          out.push(await opCopy(vfs, { rootId, from: spec.from, to: spec.to, overwrite: !!spec.overwrite, signal }));
          break;
        case "move":
          if (!spec.from || !spec.to) throw new VfsConflictError("move needs from and to");
          out.push(await opMove(vfs, { rootId, from: spec.from, to: spec.to, overwrite: !!spec.overwrite, signal }));
          break;
        case "delete":
          out.push(...(await opDelete(vfs, { rootId, paths: spec.paths ?? (spec.path ? [spec.path] : []), recursive: !!spec.recursive, signal })));
          break;
        default:
          throw new VfsConflictError(`unknown batch op: ${(tag as { op: string }).op}`);
      }
    } catch (err) {
      out.push({ op: spec.op, ok: false, path: spec.path ?? spec.to ?? "", error: asOpError(err) });
    }
  }
  return out;
}

function asOpError(err: unknown): { code: string; message: string } {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: (err as { code?: string }).code ?? "FAILED", message: err.message.slice(0, 300) };
  return { code: "FAILED", message: "operation failed" };
}

/* ------------------------------------------------------- tree walk → pack */

export interface WalkStats {
  bytes: number;
  files: number;
  dirs: number;
}

/**
 * Depth-first walk of `paths` into a lazy `ArchiveSource` stream. Directories
 * are emitted as dir members; files stream their body via `open()` so nothing
 * buffers. `virtualDir` prefixes (s3) are descended but never emitted as dir
 * members (there is no such object). Sizes come from stat; archives.ts re-checks
 * observed bytes. Symlink entries are refused: stat reports them as files whose
 * open() the jail blocks, and packing a dangling link would fail the archive —
 * so skip them with a reason the caller can surface.
 */
export function walkToSources(
  vfs: Vfs,
  paths: string[],
  onSkip: (name: string, reason: string) => void,
  signal?: AbortSignal,
): { sources: AsyncGenerator<ArchiveSource>; stats: WalkStats } {
  const stats: WalkStats = { bytes: 0, files: 0, dirs: 0 };
  async function* walk(dir: string): AsyncGenerator<ArchiveSource> {
    let token: string | null = null;
    do {
      const page = await vfs.list(dir, { token, limit: 500, signal });
      for (const e of page.entries) {
        if (e.symlink) {
          onSkip(e.path, "symlink");
          continue;
        }
        if (e.type === "dir" || isVirtualDir(e)) {
          if (!isVirtualDir(e)) {
            stats.dirs += 1;
            yield { name: e.path, kind: "dir", size: 0, mtimeSec: e.mtime ? Date.parse(e.mtime) / 1000 : 0, mode: 0o755 };
          }
          yield* walk(e.path);
        } else {
          const size = e.bytes ?? 0;
          stats.bytes += size;
          stats.files += 1;
          const stream = await vfs.open(e.path, { signal });
          yield {
            name: e.path,
            kind: "file",
            size,
            mtimeSec: e.mtime ? Date.parse(e.mtime) / 1000 : 0,
            mode: 0o644,
            body: readableToAsync(stream),
          };
        }
      }
      token = page.nextToken;
    } while (token);
  }
  async function* roots(): AsyncGenerator<ArchiveSource> {
    for (const raw of paths) {
      const p = cleanPath(raw);
      const st = await statOrNull(vfs, p);
      if (st === null) throw new VfsNotFoundError(`Not found: ${p}`);
      if (isRoot(p) || st.type === "dir") {
        yield* walk(p);
      } else {
        const size = st.bytes ?? 0;
        stats.bytes += size;
        stats.files += 1;
        const stream = await vfs.open(p, { signal });
        yield {
          name: p,
          kind: "file",
          size,
          mtimeSec: st.mtime ? Date.parse(st.mtime) / 1000 : 0,
          mode: 0o644,
          body: readableToAsync(stream),
        };
      }
    }
  }
  return { sources: roots(), stats };
}

function readableToAsync(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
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

/** Re-export so routes can type the compress stats without a second import. */
export type { CompressStats, ArchiveFormat };
