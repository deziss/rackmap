/**
 * T5-FM-EDIT: the read/write plane for the editor and the version store.
 * Mounted (via files.routes.ts) under /api/v1/files:
 *
 *   GET    /r/:ident/text?path=                 file:read    editable text + etag (2 MB cap)
 *   PUT    /r/:ident/text?path=                 file:write   save with If-Match CAS (428/409)
 *   DELETE /r/:ident/text?path=                 file:write   S3-style delete marker
 *   GET    /r/:ident/versions?path=             file:read    version list (markers as rows)
 *   GET    /r/:ident/versions/diff?a=&b=        file:read    server-side structuredPatch
 *   GET    /r/:ident/versions/:verId            file:read    one version's metadata
 *   GET    /r/:ident/versions/:verId/raw        file:read    one version's bytes (verified)
 *   POST   /r/:ident/versions/:verId/restore    file:write   replay as a NEW version
 *   POST   /r/:ident/versions/pin               file:write   keepForever toggle
 *   POST   /r/:ident/versions/prune             file:manage  retention sweep now (admin)
 *
 * GET /text?versionId=<n> renders a HISTORICAL version through the same DTO the
 * editor already understands — zero extra client code for "open this version
 * read-only" (`stale: true` in the body says loudly: not the current pointer).
 *
 * Route order matters: /versions/diff is declared BEFORE /versions/:verId so
 * the literal wins (the positive-int validator would 400 on "diff").
 *
 * Every handler: session + permission + tenant-scoped root + BOTH feature
 * gates (FILES_ENABLED, then FILES_EDIT_ENABLED — a browse-only deployment must
 * not even acknowledge an editor exists) + the readOnly-root refusal (409)
 * inside the service. Mutations audit pathHash + stats — never content, never
 * real paths.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { env } from "../../env.js";
import { guessMimeType } from "../../lib/files/mappers.js";
import { safeDownloadName, assertRelativePath } from "../../lib/files/paths.js";
import { VfsConflictError, VfsNotFoundError } from "../../lib/files/types.js";
import { openVfs, resolveRoot } from "../../services/files.service.js";
import {
  commit,
  markDeleted,
  restore,
  listVersions,
  setPin,
  versionContent,
  currentVersionOf,
  pointerToken,
  FileVersionConflictError,
} from "../../services/files/versions.js";
import type { CommitActor, CommitResult } from "../../services/files/versions.js";
import { diffVersions } from "../../services/files/diff.js";
import { runPruneAndGc } from "../../services/files/prune.js";
import { statBlob, pathKey } from "../../lib/version-store.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";

const identZ = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug");
const pathZ = z.string().min(1).max(4096);
const verIdZ = z.coerce.number().int().positive();

/** FILES_ENABLED=true but FILES_EDIT_ENABLED=false must also 404 (browse-only deployment). */
function editOff(): boolean {
  return !isFilesEnabled() || !env.FILES_EDIT_ENABLED;
}

async function openFor(c: Context, forWrite: boolean) {
  const tenantId = await scopedTenantId(c);
  const ident = c.req.param("ident") ?? "";
  const row = await resolveRoot(ident, tenantId);
  // readOnly is a 409 here, NOT openVfs's 403: "forbidden" blames the caller,
  // but the caller's PERMISSION is fine — the ROOT refuses. The brief pins the
  // code; fm-core's browse plane never reaches this branch (it opens r/o).
  if (forWrite && row.readOnly) {
    throw new VfsConflictError("This file root is read-only (409): RackMap will not write to it, with any permission.");
  }
  const vfs = await openVfs(row, { forWrite });
  return { row, vfs };
}

function actor(c: Context): CommitActor {
  const u = c.get("user");
  return { id: u?.id ?? "system", kind: "user" };
}

function textBody(
  row: { id: number; slug: string; name: string },
  path: string,
  text: string,
  etag: string | null,
  bytes: number,
  opts: { stale: boolean; mtime: string | null },
) {
  return {
    root: { id: row.id, slug: row.slug, name: row.name },
    path,
    text,
    etag,
    bytes,
    truncated: false,
    stale: opts.stale,
    mtime: opts.mtime,
    maxBytes: env.FILES_TEXT_MAX_BYTES,
  };
}

/** The editor's binary gate: NUL in the first 8 kB — the same rule git uses (diff.ts mirrors it). */
function isBinarySnippet(buf: Buffer): boolean {
  const n = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function conflictJson(c: Context, err: FileVersionConflictError) {
  return c.json({ error: { code: err.code, message: err.message, ...err.conflict } }, 409);
}

/** CommitResult → response, with the honest partial-failure shape (503). */
function commitResponse(c: Context, res: CommitResult, contentBytes: number, restoredFrom?: number) {
  if (res.remoteWriteFailed) {
    return c.json(
      {
        error: {
          code: "VFS_UNAVAILABLE",
          message: `The version was recorded but the target refused the bytes; the pointer was rolled back. ${(res.remoteError ?? "").slice(0, 200)}`,
          versionId: res.version?.id ?? null,
        },
      },
      503,
    );
  }
  return c.json({
    status: res.status,
    versionId: res.version?.id ?? null,
    seq: res.version?.seq ?? null,
    etag: res.entry?.contentHash ?? (res.version ? pointerToken(res.version.blobHash) : null),
    bytes: contentBytes,
    ...(restoredFrom != null ? { restoredFrom } : {}),
  });
}

/** Metadata-only lookup for baseVersionId (no bytes read: the row IS the token). */
function versionMeta(rootId: number, key: string, versionId: number) {
  return listVersions(rootId, key, 500).then(({ versions }) => versions.find((v) => v.id === versionId) ?? null);
}

export const editRoutes = new Hono()
  .use(requireSession)

  .get(
    "/r/:ident/text",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("query", z.object({ path: pathZ, versionId: z.union([verIdZ, z.literal("current")]).optional() })),
    async (c) => {
      if (editOff()) return filesOff(c);
      try {
        const { row, vfs } = await openFor(c, false);
        const q = c.req.valid("query");
        const key = assertRelativePath(q.path);
        const cap = env.FILES_TEXT_MAX_BYTES;

        if (q.versionId && q.versionId !== "current") {
          const vc = await versionContent(row.id, key, q.versionId as number);
          if (!vc) return c.json({ error: { code: "VFS_NOT_FOUND", message: "No such version" } }, 404);
          if (isBinarySnippet(vc.content)) {
            return c.json({ error: { code: "BINARY_CONTENT", message: "This version is binary; download it instead of opening the editor." } }, 415);
          }
          return c.json(
            textBody(row, key, vc.content.toString("utf8"), pointerToken(vc.version.blobHash), vc.content.byteLength, {
              stale: true, // a historical version is by definition not the pointer
              mtime: vc.version.createdAt.toISOString(),
            }),
          );
        }

        // Current content is read through the VFS so an EXTERNAL edit is seen
        // immediately; the CAS etag stays OUR pointer token (what a save
        // compares against) and `stale` flags visible drift between the two.
        const entry = await vfs.stat(key, {});
        if (!entry || entry.type !== "file") {
          // Marker-aware 404: "deleted via RackMap, restore from history" beats
          // a bare not-found whenever WE are the one who deleted it.
          const cur = await currentVersionOf(row.id, pathKey(key));
          if (cur?.op === "delete-marker") {
            return c.json(
              { error: { code: "VFS_NOT_FOUND", message: "This file was deleted (RackMap delete marker). Restore an earlier version from the history panel.", deleted: true, markerVerId: cur.id } },
              404,
            );
          }
          return c.json({ error: { code: "VFS_NOT_FOUND", message: "File not found" } }, 404);
        }
        if (entry.symlink) throw new VfsConflictError("Refusing to open a symbolic link for editing");
        if (entry.virtualDir) return c.json({ error: { code: "VFS_NOT_FOUND", message: "A synthesized prefix has no content" } }, 404);
        // A marker may be current while the file EXISTS (externally re-created
        // after our delete): that is an ordinary edit — save writes a new
        // version on top of the marker, exactly like a PUT after a DeleteMarker.
        const cur = await currentVersionOf(row.id, pathKey(key));
        if (entry.bytes != null && entry.bytes > cap) {
          // THE single cap that removes the whole large-file class from scope
          // (RESEARCH §10): offer the honest alternatives, never a truncated lie.
          return c.json(
            {
              error: {
                code: "EDITOR_TOO_LARGE",
                message: `File is larger than FILES_TEXT_MAX_BYTES (${cap} bytes); the editor refuses it.`,
                download: `/api/v1/files/r/${row.slug}/download?path=${encodeURIComponent(key)}`,
                command: "Ask the transfer command generator for an rsync/scp fetch command.",
                bytes: entry.bytes,
              },
            },
            413,
          );
        }
        const buf = await vfs.readBytes(key, cap, { signal: c.req.raw.signal });
        if (isBinarySnippet(buf)) {
          return c.json({ error: { code: "BINARY_CONTENT", message: "This file looks binary (NUL in the first 8 kB); use Download instead." } }, 415);
        }
        const etag = cur && cur.op !== "delete-marker" ? pointerToken(cur.blobHash) : null;
        // STALE = the backend's own etag and our pointer BOTH exist and differ.
        // local roots: the remote etag IS sha256:<hex> (≤512 KB files) so this
        // is an exact "edited outside RackMap" signal. ssh/s3 vend opaque
        // tokens that never match our grammar, so `stale` stays false there by
        // construction unless a local-style token appears. UI shows a badge,
        // never blocks (docs/files.md: "detect where the backend allows it").
        const remoteEtag = entry.etag ?? null;
        const stale = !!(etag && remoteEtag && remoteEtag !== etag);
        return c.json(textBody(row, key, buf.toString("utf8"), etag, buf.byteLength, { stale, mtime: entry.mtime }));
      } catch (err) {
        return failFiles(c, err, "edit text get");
      }
    },
  )

  .put(
    "/r/:ident/text",
    requirePermission({ file: ["write"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("query", z.object({ path: pathZ })),
    zValidator("json", z.object({ content: z.string().max(64 * 1024 * 1024), baseVersionId: z.number().int().positive().optional() })),
    async (c) => {
      if (editOff()) return filesOff(c);
      const audit = getAuditCtx(c);
      try {
        const { row, vfs } = await openFor(c, true);
        const q = c.req.valid("query");
        const body = c.req.valid("json");
        const key = assertRelativePath(q.path);
        const content = Buffer.from(body.content, "utf8");
        const cap = env.FILES_TEXT_MAX_BYTES;
        if (content.byteLength > cap) {
          return c.json({ error: { code: "EDITOR_TOO_LARGE", message: `Content exceeds FILES_TEXT_MAX_BYTES (${cap})` } }, 413);
        }
        // The editor is a TEXT plane. The service itself happily versions
        // binary bytes (a backup job may legitimately snapshot them), but a
        // save that CAME FROM the editor carrying NULs is a bug or an attack —
        // refuse it with the same 415 the GET side gives.
        if (isBinarySnippet(content)) {
          return c.json({ error: { code: "BINARY_CONTENT", message: "Editor content contains NUL bytes; this file is not text." } }, 415);
        }
        const cur = await currentVersionOf(row.id, pathKey(key));
        const existsReal = cur != null && cur.op !== "delete-marker";
        const ifMatch = c.req.header("if-match");
        if (existsReal && content.byteLength > 0 && !ifMatch && body.baseVersionId == null) {
          // A non-empty save onto an existing file MUST be conditional
          // (RESEARCH §3): 428, so a client that forgot CAS cannot silently
          // clobber — the body carries the freshest token for the retry.
          return c.json(
            {
              error: {
                code: "PRECONDITION_REQUIRED",
                message: "PUT to an existing non-empty file requires If-Match (or baseVersionId). Re-read, merge, save.",
                currentHash: cur ? pointerToken(cur.blobHash) : null,
                currentVerId: cur?.id ?? null,
              },
            },
            428,
          );
        }
        // Token priority: If-Match > baseVersionId > none (blind CREATE only —
        // onto an existing file that path was just refused with 428; the
        // service independently refuses a blind overwrite of live data).
        let expected: string | null = null;
        if (ifMatch) expected = ifMatch;
        else if (body.baseVersionId != null) {
          const baseV = await versionMeta(row.id, key, body.baseVersionId);
          if (!baseV) return c.json({ error: { code: "VFS_NOT_FOUND", message: "baseVersionId does not belong to this root/path" } }, 404);
          expected = pointerToken(baseV.blobHash);
        }
        const res = await commit({ root: row, vfs, path: key, content, actor: actor(c), expectedHash: expected, ctx: audit });
        return commitResponse(c, res, content.byteLength);
      } catch (err) {
        if (err instanceof FileVersionConflictError) return conflictJson(c, err);
        return failFiles(c, err, "edit text put");
      }
    },
  )

  .delete(
    "/r/:ident/text",
    requirePermission({ file: ["write"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("query", z.object({ path: pathZ })),
    async (c) => {
      if (editOff()) return filesOff(c);
      const audit = getAuditCtx(c);
      let rowId = -1;
      let key = "";
      try {
        const { row, vfs } = await openFor(c, true);
        rowId = row.id;
        key = assertRelativePath(c.req.valid("query").path);
        const res = await markDeleted({ root: row, vfs, path: key, actor: actor(c), expectedHash: c.req.header("if-match"), ctx: audit });
        return c.json({ status: res.status, versionId: res.version.id, seq: res.version.seq, deleteMarker: true });
      } catch (err) {
        if (err instanceof VfsNotFoundError && rowId > 0 && key) {
          // S3-flavoured idempotent delete: the remote bytes are already gone;
          // if OUR marker is already current, that is success, not a 404.
          const cur = await currentVersionOf(rowId, pathKey(key)).catch(() => null);
          if (cur?.op === "delete-marker") return c.json({ status: "already", versionId: cur.id, seq: cur.seq, deleteMarker: true });
        }
        if (err instanceof FileVersionConflictError) return conflictJson(c, err);
        return failFiles(c, err, "edit text delete");
      }
    },
  )

  .get(
    "/r/:ident/versions",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("query", z.object({ path: pathZ, limit: z.coerce.number().int().min(1).max(500).optional() })),
    async (c) => {
      if (editOff()) return filesOff(c);
      try {
        const { row } = await openFor(c, false);
        const q = c.req.valid("query");
        const key = assertRelativePath(q.path);
        const { entry, versions } = await listVersions(row.id, key, q.limit ?? 100);
        return c.json({
          entry: entry
            ? {
                currentVerId: entry.currentVerId,
                contentHash: entry.contentHash,
                bytes: entry.bytes,
                remoteMtime: entry.remoteMtime,
                displayPath: entry.displayPath,
                updatedAt: entry.updatedAt,
              }
            : null,
          versions: versions.map((v) => ({
            id: v.id,
            seq: v.seq,
            op: v.op,
            bytes: v.bytes,
            contentHash: v.op === "delete-marker" ? null : pointerToken(v.blobHash),
            authorId: v.authorId,
            authorKind: v.authorKind,
            causeVerId: v.causeVerId,
            keepForever: v.keepForever,
            createdAt: v.createdAt,
            current: entry?.currentVerId === v.id,
            deleted: v.op === "delete-marker",
          })),
        });
      } catch (err) {
        return failFiles(c, err, "versions list");
      }
    },
  )

  // An immutable pair of content-addressed versions ⇒ immutable answer: cache it
  // privately and forever (RESEARCH §4). No shared cache: auth-gated content.
  .get(
    "/r/:ident/versions/diff",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("query", z.object({ path: pathZ, a: verIdZ, b: verIdZ })),
    async (c) => {
      if (editOff()) return filesOff(c);
      const audit = getAuditCtx(c);
      try {
        const { row } = await openFor(c, false);
        const q = c.req.valid("query");
        const key = assertRelativePath(q.path);
        const res = await diffVersions(row, key, q.a, q.b, audit);
        return c.json(res, 200, { "Cache-Control": "private, immutable, max-age=31536000" });
      } catch (err) {
        if (err instanceof FileVersionConflictError) return conflictJson(c, err);
        return failFiles(c, err, "versions diff");
      }
    },
  )

  .get(
    "/r/:ident/versions/:verId",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ ident: identZ, verId: verIdZ })),
    zValidator("query", z.object({ path: pathZ })),
    async (c) => {
      if (editOff()) return filesOff(c);
      try {
        const { row } = await openFor(c, false);
        const { verId } = c.req.valid("param");
        const key = assertRelativePath(c.req.valid("query").path);
        const { entry, versions } = await listVersions(row.id, key, 500);
        const v = versions.find((x) => x.id === verId);
        if (!v) return c.json({ error: { code: "VFS_NOT_FOUND", message: "No such version" } }, 404);
        const blob = v.blobRef ? await statBlob(v.blobRef) : { present: false, bytes: null, mtimeMs: null };
        return c.json({
          version: {
            id: v.id,
            seq: v.seq,
            op: v.op,
            bytes: v.bytes,
            contentHash: v.op === "delete-marker" ? null : pointerToken(v.blobHash),
            authorId: v.authorId,
            authorKind: v.authorKind,
            causeVerId: v.causeVerId,
            keepForever: v.keepForever,
            createdAt: v.createdAt,
            current: entry?.currentVerId === v.id,
          },
          // Honest lifecycle state: retention un-protected this blob and GC
          // collected it — the row remains listed, the bytes are gone.
          blobPresent: blob.present,
          blobBytes: blob.bytes,
        });
      } catch (err) {
        return failFiles(c, err, "versions get");
      }
    },
  )

  // Version bytes, sha256-VERIFIED at read (file-blobs readBlob). Download-style
  // inert headers — a version of an html file must not execute in this origin.
  .get(
    "/r/:ident/versions/:verId/raw",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ ident: identZ, verId: verIdZ })),
    zValidator("query", z.object({ path: pathZ })),
    async (c) => {
      if (editOff()) return filesOff(c);
      try {
        const { row } = await openFor(c, false);
        const { verId } = c.req.valid("param");
        const key = assertRelativePath(c.req.valid("query").path);
        const vc = await versionContent(row.id, key, verId);
        if (!vc) return c.json({ error: { code: "VFS_NOT_FOUND", message: "No such version" } }, 404);
        const name = key.split("/").pop() ?? "file";
        const stem = safeDownloadName(name);
        const fname = `v${vc.version.seq}-${stem}`;
        const headers = new Headers();
        headers.set("Content-Type", guessMimeType(name));
        headers.set(
          "Content-Disposition",
          `attachment; filename="${fname.replace(/["\u0000-\u001f]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
        );
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
        headers.set("Content-Length", String(vc.content.byteLength));
        headers.set("ETag", `"${pointerToken(vc.version.blobHash)}"`);
        headers.set("Cache-Control", "private, immutable, max-age=31536000");
        return new Response(new Blob([new Uint8Array(vc.content)]), { status: 200, headers });
      } catch (err) {
        return failFiles(c, err, "versions raw");
      }
    },
  )

  .post(
    "/r/:ident/versions/:verId/restore",
    requirePermission({ file: ["write"] }),
    zValidator("param", z.object({ ident: identZ, verId: verIdZ })),
    zValidator("query", z.object({ path: pathZ })),
    async (c) => {
      if (editOff()) return filesOff(c);
      const audit = getAuditCtx(c);
      try {
        const { row, vfs } = await openFor(c, true);
        const { verId } = c.req.valid("param");
        const key = assertRelativePath(c.req.valid("query").path);
        const res = await restore({ root: row, vfs, path: key, versionId: verId, actor: actor(c), ctx: audit });
        return commitResponse(c, res, res.version?.bytes ?? 0, verId);
      } catch (err) {
        if (err instanceof FileVersionConflictError) return conflictJson(c, err);
        return failFiles(c, err, "versions restore");
      }
    },
  )

  .post(
    "/r/:ident/versions/pin",
    requirePermission({ file: ["write"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("json", z.object({ path: pathZ, versionId: verIdZ, keepForever: z.boolean() })),
    async (c) => {
      if (editOff()) return filesOff(c);
      const audit = getAuditCtx(c);
      try {
        const { row } = await openFor(c, true);
        const body = c.req.valid("json");
        const v = await setPin({ root: row, path: body.path, versionId: body.versionId, keepForever: body.keepForever, ctx: audit });
        return c.json({ id: v.id, keepForever: v.keepForever });
      } catch (err) {
        return failFiles(c, err, "versions pin");
      }
    },
  )

  // On-demand retention sweep: the cron runs the SAME function. file:manage
  // because it can delete blobs — operator-triggered lifecycle, not a read.
  .post("/r/:ident/versions/prune", requirePermission({ file: ["manage"] }), zValidator("param", z.object({ ident: identZ })), async (c) => {
    if (editOff()) return filesOff(c);
    const audit = getAuditCtx(c);
    try {
      const { row } = await openFor(c, true);
      const res = await runPruneAndGc();
      await writeAuditDirect({
        ctx: audit,
        category: "security",
        action: "file.version_prune",
        entity: "file_root",
        entityId: String(row.id),
        after: { ...res },
      }).catch(() => {});
      return c.json(res);
    } catch (err) {
      return failFiles(c, err, "versions prune");
    }
  });
