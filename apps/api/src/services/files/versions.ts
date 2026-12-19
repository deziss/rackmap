/**
 * T5-FM-EDIT: the version service — S3-style versioning for RackMap-editable
 * files (RESEARCH §3), with the blob store in `lib/file-blobs.ts` providing the
 * content-addressed half and these functions the pointer/sequencing half.
 *
 * The invariants everything else here is written around:
 *
 *  1. ROWS BEFORE BLOBS. One $transaction inserts the version row and moves the
 *     pointer; the blob claim happens AFTERWARDS. A crash between the two
 *     leaves an ORPHAN ROW whose blob the retry (or a client re-save) will
 *     create — never a dangling pointer to bytes that can no longer exist. The
 *     blob claim is idempotent (O_EXCL EEXIST == dedup hit) so "commit rows,
 *     then write blob" is safely retryable, and the GC grace window
 *     (FILES_GC_GRACE_MINUTES) is what makes the sweep safe against in-flight
 *     writers rather than requiring a global lock.
 *  2. THE POINTER IS THE LOCK. `FileEntry.contentHash` carries the token the
 *     client last saw; SELECT … FOR UPDATE serialises seq allocation, and the
 *     pointer update inside the transaction carries `WHERE contentHash =
 *     <base>` — 0 rows ⇒ 409 FILE_CONFLICT with {yourHash, currentHash,
 *     currentVerId} so the UI can show keep-mine / reload-theirs /
 *     download-mine. @@unique([rootId,pathHash,seq]) is the backstop.
 *  3. NO VERSION FOR IDENTICAL BYTES. sha256(new) == pointer.contentHash ⇒
 *     no-op ("unchanged"). This kills the re-save / autosave / touch churn that
 *     would otherwise bury the log in noise. (Same token semantics as
 *     cron.service.ts: the hash IS the compare-and-set token.)
 *
 * A remote (VFS) write failure AFTER the rows committed rolls the pointer back
 * to its previous state and deletes an orphan blob this call created (a dedup
 * hit is never deleted — someone else may reference it). The version row itself
 * SURVIVES (the log is append-only) and the response carries
 * `remoteWriteFailed: true`: the audit page records the honest attempt rather
 * than pretending the save never happened.
 *
 * Restore NEVER rewinds: it replays bytes as a NEW version with causeVerId, and
 * refuses s3 roots outright (the bucket has its own versioning; double-version-
 * ing an object store confuses both histories — RESEARCH §9).
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { writeAuditDirect } from "../../lib/audit.js";
import type { AuditCtx } from "../../lib/audit.js";
import { AppError } from "../../lib/errors.js";
import { pathKey, putBlob, readBlob, deleteBlob, sha256Hex } from "../../lib/version-store.js";
import { sanitizeRelativePath } from "../../lib/files/paths.js";
import { VfsConflictError, VfsNotSupportedError, VfsNotFoundError } from "../../lib/files/types.js";
import type { Vfs } from "../../lib/files/types.js";
import type { FileRoot, FileEntry, FileVersion } from "@prisma/client";

export const EMPTY_SHA256 = sha256Hex(Buffer.alloc(0));

/** 409 CAS rejection with the exact triple the editor's conflict dialog needs. */
export class FileVersionConflictError extends AppError {
  constructor(public readonly conflict: { yourHash: string | null; currentHash: string | null; currentVerId: number | null }) {
    super(
      "FILE_CONFLICT",
      "The file changed since you loaded it. Your save was refused without touching anything: reload to merge, or keep your copy deliberately.",
      409,
    );
    this.name = "FileVersionConflictError";
  }
}

export interface CommitActor {
  id: string;
  kind: "user" | "backup-job" | "restore";
}

export interface CommitArgs {
  root: FileRoot;
  vfs: Vfs;
  /** Raw root-relative path as the client sent it (sanitised inside). */
  path: string;
  content: Buffer;
  actor: CommitActor;
  /** The token the client last saw (If-Match). null/undefined = unconditional create. */
  expectedHash?: string | null;
  /** For restores: the version whose bytes are replayed. */
  causeVerId?: number | null;
  op?: "put" | "restore";
  ctx?: AuditCtx;
}

export interface CommitResult {
  status: "saved" | "unchanged" | "debounced";
  version?: FileVersion;
  entry?: FileEntry;
  /** Remote write failed after rows committed — pointer rolled back, honest failure report. */
  remoteWriteFailed?: boolean;
  remoteError?: string;
}

/** `sha256:<hex>` pointer form; the blob store keeps the bare hex. */
export function pointerToken(hashHex: string): string {
  return `sha256:${hashHex}`;
}
export function parsePointerHash(token: string | null | undefined): string | null {
  if (!token) return null;
  const m = /^sha256:([0-9a-f]{64})$/.exec(token);
  if (m) return m[1] ?? null;
  return /^[0-9a-f]{64}$/.test(token) ? token : null;
}

/** Tolerant of an HTTP-quoted ETag; sha256-shaped or opaque (s3) tokens pass through canonically. */
function normalizeExpected(raw: string): string {
  const t = raw.replace(/^"|"$/g, "").trim();
  const h = parsePointerHash(t);
  if (h) return pointerToken(h);
  return t;
}

/** The entry for (root, path) or null when the path was never versioned. */
export async function loadEntry(rootId: number, pathNfc: string): Promise<FileEntry | null> {
  return prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: rootId, pathHash: pathKey(pathNfc) } } });
}

export async function currentVersionOf(rootId: number, ph: string): Promise<FileVersion | null> {
  const e = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: rootId, pathHash: ph } }, select: { currentVerId: true } });
  if (!e?.currentVerId) return null;
  return prisma.fileVersion.findUnique({ where: { id: e.currentVerId } });
}

/**
 * The single write path: content in, pointer + version rows out, blob on disk,
 * remote VFS written last (header invariant 1). Returns `unchanged` WITHOUT a
 * version when the bytes already are current; `debounced` for machine writes
 * inside FILES_VERSION_MIN_INTERVAL_SEC.
 */
export async function commit(args: CommitArgs): Promise<CommitResult> {
  const { root, vfs, content, actor } = args;
  const op = args.op ?? "put";
  if (root.readOnly) throw new VfsConflictError("This file root is read-only (409)");
  if (content.byteLength > env.FILES_VERSION_MAX_BYTES) {
    throw new AppError("PAYLOAD_TOO_LARGE", `Content exceeds FILES_VERSION_MAX_BYTES (${env.FILES_VERSION_MAX_BYTES})`, 413);
  }
  const safe = sanitizeRelativePath(args.path);
  if (safe.key === "") throw new AppError("VALIDATION_ERROR", "path must name a file inside the root", 400);
  const ph = pathKey(safe.key);

  // A symlink or synthesized-prefix target is never a versionable "file": a
  // symlink because writing through it escapes the jail the version log
  // promises; a virtualDir because it does not exist as bytes (RESEARCH §9).
  const pre = await vfs.stat(safe.key, {}).catch((err) => {
    if (err instanceof VfsNotFoundError) return null;
    throw err;
  });
  if (pre?.symlink) throw new VfsConflictError("Refusing to version a symbolic link — edit the target deliberately, not through a link");
  if (pre?.virtualDir) throw new VfsNotSupportedError("This is a synthesized prefix (S3 has no directories); nothing inside it can be versioned");
  if (pre && pre.type !== "file") throw new VfsConflictError("path is a directory");
  const remoteExists = pre != null;

  const newHex = sha256Hex(content);
  const newToken = pointerToken(newHex);

  // Debounce (backup-job storms only — an operator's save is never silently dropped).
  if (env.FILES_VERSION_MIN_INTERVAL_SEC > 0 && actor.kind === "backup-job") {
    const fresh = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } }, select: { updatedAt: true } });
    if (fresh && Date.now() - fresh.updatedAt.getTime() < env.FILES_VERSION_MIN_INTERVAL_SEC * 1000) {
      return { status: "debounced" };
    }
  }

  // Invariant 3: identical bytes ⇒ no version, no blob rewrite, no remote touch.
  const existing = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } } });
  const currentToken = existing?.contentHash ?? null;
  if (existing && currentToken === newToken && existing.currentVerId != null) {
    return { status: "unchanged", entry: existing };
  }

  const expected = args.expectedHash != null && args.expectedHash !== "" ? normalizeExpected(args.expectedHash) : null;
  // CAS pre-check outside the lock gives the fast, friendly error; the locked
  // re-check below is what actually decides (the pointer may move in between).
  if (expected !== null && expected !== currentToken) {
    throw new FileVersionConflictError({ yourHash: expected, currentHash: currentToken, currentVerId: existing?.currentVerId ?? null });
  }
  // An existing REAL current version + no If-Match = a blind overwrite of live
  // data; refuse it for INTERACTIVE editors (the route turns the "missing
  // header" case into 428). Machine writers (backup jobs) and the restore
  // replay are legitimate blind appends: their dedup/unchanged rule above
  // already kills no-op churn, and refusing them here would make every
  // uncooperative rsync-style job fail permanently after the first save.
  const currentIsMarker =
    existing?.currentVerId != null &&
    (await prisma.fileVersion
      .findUnique({ where: { id: existing.currentVerId }, select: { op: true } })
      .then((v) => v?.op === "delete-marker"));
  if (expected === null && currentToken != null && !currentIsMarker && actor.kind === "user") {
    throw new FileVersionConflictError({ yourHash: newToken, currentHash: currentToken, currentVerId: existing?.currentVerId ?? null });
  }

  // Ensure the pointer row exists BEFORE the tx so SELECT … FOR UPDATE has a
  // row to lock even on the first-ever save (upsert-then-lock is the standard
  // serialisation for per-key sequence allocation).
  await prisma.fileEntry.upsert({
    where: { rootId_pathHash: { rootId: root.id, pathHash: ph } },
    create: { rootId: root.id, pathHash: ph, displayPath: safe.key, tenantId: root.tenantId },
    update: {},
  });

  const { version, entry, casBase } = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT "rootId" FROM file_entry WHERE "rootId" = ${root.id} AND "pathHash" = ${ph} FOR UPDATE`;
      const locked = await tx.fileEntry.findUniqueOrThrow({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } } });
      const lockedCurrent = locked.contentHash ?? null;
      if ((expected ?? null) !== lockedCurrent) {
        throw new FileVersionConflictError({ yourHash: expected, currentHash: lockedCurrent, currentVerId: locked.currentVerId });
      }
      const top = await tx.fileVersion.findFirst({
        where: { rootId: root.id, pathHash: ph },
        orderBy: { seq: "desc" },
        select: { seq: true },
      });
      const seq = (top?.seq ?? 0) + 1;
      const created = await tx.fileVersion.create({
        data: {
          rootId: root.id,
          pathHash: ph,
          seq,
          blobHash: newHex,
          bytes: content.byteLength,
          op,
          blobRef: newHex,
          authorId: actor.id,
          authorKind: actor.kind,
          causeVerId: args.causeVerId ?? null,
        },
      });
      // Conditional pointer update: even if the FOR UPDATE were removed someday,
      // the WHERE keeps two conflicting saves from both landing (0 rows ⇒ 409).
      const upd = await tx.fileEntry.updateMany({
        where: { rootId: root.id, pathHash: ph, contentHash: lockedCurrent },
        data: {
          currentVerId: created.id,
          contentHash: newToken,
          bytes: content.byteLength,
          remoteMtime: pre?.mtime ? new Date(pre.mtime) : null,
          displayPath: safe.key,
        },
      });
      if (upd.count !== 1) {
        throw new FileVersionConflictError({ yourHash: expected, currentHash: lockedCurrent, currentVerId: locked.currentVerId });
      }
      const row = await tx.fileEntry.findUniqueOrThrow({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } } });
      return { version: created, entry: row, casBase: lockedCurrent };
    },
    { timeout: 15_000 },
  );

  // Blobs after rows (header invariant 1): idempotent; EEXIST == dedup.
  const blob = await putBlob(content, newHex);
  const weCreatedBlob = !blob.deduped;

  // The only operation that touches the TARGET host (product rule: versions are
  // local, the VFS write is the remote effect). CAS honesty per backend:
  //  - local (capabilities.cas): pass the DB pointer base — it IS the local
  //    sha256 etag by construction, so remote and DB agree;
  //  - s3/ssh (cas:false): NO token — they would throw VfsNotSupportedError.
  //    The DB-level CAS inside the lock already serialised writers; on an ssh
  //    root a same-instant write by some process OUTSIDE RackMap cannot be
  //    detected by anyone (no conditional write exists) — that limit is
  //    documented in docs/files.md rather than papered over.
  const remoteBase = vfs.capabilities.cas ? casBase : null;
  if (!vfs.capabilities.write || !vfs.write) {
    // Backend cannot accept the bytes at all: the rows already committed are
    // rolled back through the SAME honest path as a failed write.
    return rollbackRemoteFailure(root, ph, version, existing, weCreatedBlob, new VfsNotSupportedError("This backend cannot write files"), args.ctx);
  }
  const write = vfs.write.bind(vfs);
  try {
    await write(safe.key, Buffer.from(content), { expectedHash: remoteBase });
    if (args.ctx) await auditSave(args.ctx, root, ph, version, "saved");
    return { status: "saved", version, entry };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof VfsConflictError && /ceiling/i.test(message) && remoteBase) {
      // Local VFS hashes ≤ 512 KB files for CAS ("above the compare-and-set
      // ceiling"). The DB CAS already passed inside the lock, so retrying
      // WITHOUT the token weakens no in-transaction guarantee — it only skips a
      // second hash of a big file, which is exactly what the backend declined.
      try {
        await write(safe.key, Buffer.from(content), {});
        if (args.ctx) await auditSave(args.ctx, root, ph, version, "saved");
        return { status: "saved", version, entry };
      } catch (retryErr) {
        return rollbackRemoteFailure(root, ph, version, existing, weCreatedBlob, retryErr, args.ctx);
      }
    }
    return rollbackRemoteFailure(root, ph, version, existing, weCreatedBlob, err, args.ctx);
  }
}

async function rollbackRemoteFailure(
  root: FileRoot,
  ph: string,
  version: FileVersion,
  prior: FileEntry | null,
  weCreatedBlob: boolean,
  err: unknown,
  ctx?: AuditCtx,
): Promise<CommitResult> {
  const detail = err instanceof Error ? err.message.slice(0, 200) : "unknown";
  // Restore the pointer to exactly what it was before this call; the
  // `currentVerId = version.id` guard means a state that already moved on under
  // us is never clobbered by this rollback.
  await prisma.fileEntry
    .updateMany({
      where: { rootId: root.id, pathHash: ph, currentVerId: version.id },
      data: {
        currentVerId: prior?.currentVerId ?? null,
        contentHash: prior?.contentHash ?? null,
        bytes: prior?.bytes ?? null,
        remoteMtime: prior?.remoteMtime ?? null,
      },
    })
    .catch((e) => console.error("[files-versions] pointer rollback FAILED (manual fix required):", e));
  if (weCreatedBlob) {
    // Only a blob THIS call created is removed; dedup hits belong to the store.
    await deleteBlob(version.blobHash).catch((e) => console.error("[files-versions] orphan blob delete failed:", err));
  }
  if (ctx) await auditSave(ctx, root, ph, version, "failed", detail).catch(() => {});
  const e2 = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } } });
  return { status: "saved", version, entry: e2 ?? undefined, remoteWriteFailed: true, remoteError: detail };
}

async function auditSave(
  ctx: AuditCtx,
  root: FileRoot,
  ph: string,
  v: FileVersion,
  outcome: "saved" | "failed",
  detail?: string,
) {
  await writeAuditDirect({
    ctx,
    category: "security",
    action: outcome === "saved" ? "file.save" : "file.save_rejected",
    entity: "file_root",
    entityId: String(root.id),
    after: {
      // HASHES + stats only: audit payloads never carry file content, and
      // pathHash (not displayPath) keeps a reader without file:read from
      // learning the tree layout from the audit page.
      pathHash: ph,
      seq: v.seq,
      versionId: v.id,
      contentHash: pointerToken(v.blobHash),
      bytes: v.bytes,
      op: v.op,
      ...(detail ? { error: detail } : {}),
    },
  }).catch((err) => console.error("[files-versions] audit failed:", err));
}

/* ── delete marker ─────────────────────────────────────────────────────────── */

/**
 * Soft delete per S3 semantics: the REMOTE file is removed via the VFS (that is
 * the user-visible deletion), then a `delete-marker` row becomes current. The
 * GET text endpoint answers 404 on a marker; the version LIST still shows the
 * path (as deleted) with every earlier version restorable. True purge is the
 * admin prune/GC, never this function. CAS: a stale If-Match refuses BEFORE
 * anything destructive happens.
 */
export async function markDeleted(args: {
  root: FileRoot;
  vfs: Vfs;
  path: string;
  actor: CommitActor;
  expectedHash?: string | null;
  ctx: AuditCtx;
}): Promise<{ status: "marked" | "already"; version: FileVersion }> {
  const { root, vfs, actor } = args;
  if (root.readOnly) throw new VfsConflictError("This file root is read-only (409)");
  const safe = sanitizeRelativePath(args.path);
  if (safe.key === "") throw new AppError("VALIDATION_ERROR", "path must name a file inside the root", 400);
  const ph = pathKey(safe.key);
  const expected = args.expectedHash != null && args.expectedHash !== "" ? normalizeExpected(args.expectedHash) : null;

  await prisma.fileEntry.upsert({
    where: { rootId_pathHash: { rootId: root.id, pathHash: ph } },
    create: { rootId: root.id, pathHash: ph, displayPath: safe.key, tenantId: root.tenantId },
    update: {},
  });
  const before = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } } });
  if (expected !== null && expected !== (before?.contentHash ?? null)) {
    throw new FileVersionConflictError({ yourHash: expected, currentHash: before?.contentHash ?? null, currentVerId: before?.currentVerId ?? null });
  }

  // Destroy the remote bytes first (this is what the operator sees disappear).
  // Absent file: VfsNotFoundError surfaces honestly — deleting a twice-deleted
  // file is the route's job to treat as "already", not ours to guess.
  if (!vfs.remove) throw new VfsNotSupportedError("This backend cannot delete files");
  await vfs.remove(safe.key);

  const v = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "rootId" FROM file_entry WHERE "rootId" = ${root.id} AND "pathHash" = ${ph} FOR UPDATE`;
    const locked = await tx.fileEntry.findUniqueOrThrow({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } } });
    const cur = locked.currentVerId ? await tx.fileVersion.findUnique({ where: { id: locked.currentVerId }, select: { op: true } }) : null;
    if (cur?.op === "delete-marker") return null; // marker on marker = no-op, no pile-up
    const top = await tx.fileVersion.findFirst({ where: { rootId: root.id, pathHash: ph }, orderBy: { seq: "desc" }, select: { seq: true } });
    const created = await tx.fileVersion.create({
      data: {
        rootId: root.id,
        pathHash: ph,
        seq: (top?.seq ?? 0) + 1,
        blobHash: EMPTY_SHA256,
        bytes: 0,
        op: "delete-marker",
        blobRef: null,
        authorId: actor.id,
        authorKind: actor.kind === "backup-job" ? "backup-job" : "user",
      },
    });
    const upd = await tx.fileEntry.updateMany({
      where: { rootId: root.id, pathHash: ph },
      data: { currentVerId: created.id, contentHash: null, bytes: null, remoteMtime: null, displayPath: safe.key },
    });
    if (upd.count !== 1) throw new AppError("INTERNAL", "pointer update lost", 500);
    return created;
  });
  if (!v) {
    const cur = await currentVersionOf(root.id, ph);
    return { status: "already", version: cur! };
  }
  await writeAuditDirect({
    ctx: args.ctx,
    category: "security",
    action: "file.delete",
    entity: "file_root",
    entityId: String(root.id),
    after: { pathHash: ph, seq: v.seq, deleteMarker: true },
  });
  return { status: "marked", version: v };
}

/* ── restore ───────────────────────────────────────────────────────────────── */

/** Replays version `versionId`'s bytes as a NEW version (never a rewind). */
export async function restore(args: {
  root: FileRoot;
  vfs: Vfs;
  path: string;
  versionId: number;
  actor: CommitActor;
  ctx: AuditCtx;
}): Promise<CommitResult> {
  const { root, vfs, versionId } = args;
  // RESEARCH §9: a bucket's versioning is the bucket's business. Restoring OUR
  // version onto an s3 root would superimpose two version histories on one key.
  if (root.kind === "s3") {
    throw new VfsNotSupportedError(
      "Restoring a RackMap version onto an S3 root is refused: the bucket has its own object versioning. Download the version and upload it as a new object instead.",
    );
  }
  const safe = sanitizeRelativePath(args.path);
  const ph = pathKey(safe.key);
  const src = await prisma.fileVersion.findFirst({ where: { id: versionId, rootId: root.id, pathHash: ph } });
  if (!src) throw new VfsNotFoundError("No such version for this root and path");
  if (src.op === "delete-marker" || !src.blobRef) {
    throw new VfsConflictError("A delete marker has no bytes to restore. Restore an earlier version instead.");
  }
  // readBlob re-verifies sha256 — a corrupt blob must never be RESTORED onto the target.
  const content = await readBlob(src.blobRef);
  // CAS base: a restore is a deliberate act against the CURRENT state, so it
  // pins on the current pointer token (concurrent saves lose exactly like a save).
  const cur = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } }, select: { contentHash: true } });
  return commit({
    root,
    vfs,
    path: safe.key,
    content,
    actor: { id: args.actor.id, kind: "restore" },
    causeVerId: src.id,
    op: "restore",
    expectedHash: cur?.contentHash ?? undefined,
    ctx: args.ctx,
  });
}

/* ── listing helpers ───────────────────────────────────────────────────────── */

export async function listVersions(
  rootId: number,
  pathNfc: string,
  limit = 100,
): Promise<{ entry: FileEntry | null; versions: FileVersion[] }> {
  const ph = pathKey(pathNfc);
  const entry = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: rootId, pathHash: ph } } });
  const versions = await prisma.fileVersion.findMany({
    where: { rootId, pathHash: ph },
    orderBy: { seq: "desc" },
    take: Math.min(limit, 500),
  });
  return { entry, versions };
}

/** The version bytes (markers have none). Verified by readBlob's sha256 recheck. */
export async function versionContent(rootId: number, pathNfc: string, versionId: number): Promise<{ version: FileVersion; content: Buffer } | null> {
  const ph = pathKey(pathNfc);
  const version = await prisma.fileVersion.findFirst({ where: { id: versionId, rootId, pathHash: ph } });
  if (!version) return null;
  if (version.op === "delete-marker" || !version.blobRef) {
    throw new VfsConflictError("This version is a delete marker; it has no bytes. Download an earlier version instead.");
  }
  return { version, content: await readBlob(version.blobRef) };
}

/** Pin toggle — the ONE sanctioned UPDATE on FileVersion in the whole app. */
export async function setPin(args: {
  root: FileRoot;
  path: string;
  versionId: number;
  keepForever: boolean;
  ctx: AuditCtx;
}): Promise<FileVersion> {
  const safe = sanitizeRelativePath(args.path);
  const ph = pathKey(safe.key);
  const v = await prisma.fileVersion.findFirst({ where: { id: args.versionId, rootId: args.root.id, pathHash: ph } });
  if (!v) throw new VfsNotFoundError("No such version for this root and path");
  const upd = await prisma.fileVersion.update({ where: { id: v.id }, data: { keepForever: args.keepForever } });
  await writeAuditDirect({
    ctx: args.ctx,
    category: "security",
    action: "file.version_pin",
    entity: "file_root",
    entityId: String(args.root.id),
    after: { pathHash: ph, versionId: v.id, seq: v.seq, keepForever: args.keepForever },
  });
  return upd;
}

