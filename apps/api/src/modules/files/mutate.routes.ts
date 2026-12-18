/**
 * T5-FM-OPS: the mutation plane over a file root. Mounted (via files.routes.ts)
 * under /api/v1:
 *
 *   POST /files/r/:ident/mkdir      {path}                       file:write
 *   POST /files/r/:ident/rename     {path,to}  (same-dir rename) file:write
 *   POST /files/r/:ident/copy       {from,to,overwrite?}         file:write
 *   POST /files/r/:ident/move       {from,to,overwrite?}         file:write
 *   POST /files/r/:ident/delete     {paths[],recursive}          file:write
 *   POST /files/r/:ident/batch      {ops[]} atomic PER OP        file:write
 *   POST /files/r/:ident/upload     multipart dir= files[]       file:write
 *   POST /files/r/:ident/compress   {paths,dest,format?}         file:write
 *   POST /files/r/:ident/extract    {archive,dest,dryRun?,stripComponents?} file:write
 *   GET  /files/r/:ident/download?path=&as=dir.tar.gz            file:read
 *
 * Style notes (copied from edit.routes.ts deliberately):
 *  - `openFor(c,true)` turns the readOnly flag into a 409 (VfsConflictError),
 *    NOT openVfs's 403: the caller's permission is fine, the ROOT refuses.
 *  - Every mutation audits {rootId, op, path(s), bytes} — paths only, never
 *    content, never a credential (browse/edit planes established the rule).
 *  - Per-item failure keeps HTTP honest: a batch with any failure is 207 (all
 *    ok = 200); partial archive/multi-key results carry partial:true with 207
 *    so no client parses a half-done tree as success.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { env } from "../../env.js";
import { safeDownloadName } from "../../lib/files/paths.js";
import { VfsConflictError, type Vfs } from "../../lib/files/types.js";
import { openVfs, resolveRoot } from "../../services/files.service.js";
import {
  opMkdir,
  opRename,
  opCopy,
  opMove,
  opDelete,
  runBatch,
  walkToSources,
  cleanPath,
  type BatchOp,
  type OpResult,
} from "../../services/files/ops.js";
import {
  archiveCaps,
  compressArchive,
  planExtract,
  writeExtraction,
  formatFromName,
  ARCHIVE_FORMATS,
  type ArchiveFormat,
} from "../../lib/files/archives.js";
import { AppError } from "../../lib/errors.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";


/* ----------------------------------------------------------------- plumbing */

const identZ = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug");
const pathZ = z.string().min(0).max(4096); // "" is the root (mkdir/upload dir)
const pathsZ = z.array(z.string().min(1).max(4096)).min(1).max(500);

async function openFor(c: Context, forWrite: boolean) {
  const tenantId = await scopedTenantId(c);
  const ident = c.req.param("ident") ?? "";
  const row = await resolveRoot(ident, tenantId);
  // 409, not 403 — see edit.routes.ts for the reasoning (the caller's
  // permission is fine; the ROOT is what refuses).
  if (forWrite && row.readOnly) {
    throw new VfsConflictError("This file root is read-only (409): RackMap will not write to it, with any permission.");
  }
  const vfs = await openVfs(row, { forWrite });
  return { row, vfs, tenantId };
}

/** Audit ONE mutation. Paths only; sizes only; never content. */
async function auditOp(
  c: Context,
  row: { id: number },
  action: "file.mkdir" | "file.rename" | "file.copy" | "file.move" | "file.delete" | "file.upload" | "file.compress" | "file.extract" | "file.batch",
  after: Record<string, unknown>,
): Promise<void> {
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "security",
    action,
    entity: "file_root",
    entityId: String(row.id),
    after,
  });
}

/** The one HTTP-shape honest about per-item results. */
function multiStatus(results: { ok: boolean }[]): 200 | 207 {
  return results.every((r) => r.ok) ? 200 : 207;
}

/** Map an op-level error code back onto a thrown AppError so failFiles picks the
 *  real status for single-item routes (the service layer stays HTTP-free). */
function opErrorToApp(code: string, message: string): AppError {
  const status: Record<string, 400 | 403 | 404 | 409 | 413> = {
    VFS_CONFLICT: 409,
    CONFLICT: 409,
    VFS_DENIED: 403,
    FORBIDDEN: 403,
    VFS_NOT_FOUND: 404,
    NOT_FOUND: 404,
    VFS_NOT_SUPPORTED: 400,
    ARCHIVE_LIMIT: 413,
    PAYLOAD_TOO_LARGE: 413,
  };
  const codes: Record<string, "CONFLICT" | "FORBIDDEN" | "NOT_FOUND" | "VALIDATION_ERROR" | "PAYLOAD_TOO_LARGE" | "ARCHIVE_LIMIT"> = {
    VFS_CONFLICT: "CONFLICT",
    CONFLICT: "CONFLICT",
    VFS_DENIED: "FORBIDDEN",
    FORBIDDEN: "FORBIDDEN",
    VFS_NOT_FOUND: "NOT_FOUND",
    NOT_FOUND: "NOT_FOUND",
    VFS_NOT_SUPPORTED: "VALIDATION_ERROR",
    ARCHIVE_LIMIT: "ARCHIVE_LIMIT",
    PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  };
  return new AppError(codes[code] ?? "CONFLICT", message, status[code] ?? 409);
}

/** Session for the whole sub-router (matches edit.routes.ts); permission is per route. */
export const mutateRoutes = new Hono().use(requireSession);
const W = requirePermission({ file: ["write"] });
const identV = zValidator("param", z.object({ ident: identZ }));

/* -------------------------------------------------------------------- mkdir */

mutateRoutes.post("/r/:ident/mkdir", W, identV, zValidator("json", z.object({ path: pathZ })), async (c) => {
  if (!isFilesEnabled()) return filesOff(c);
  try {
    const { row, vfs } = await openFor(c, true);
    const body = c.req.valid("json");
    const res = await opMkdir(vfs, { rootId: row.id, path: body.path });
    await auditOp(c, row, "file.mkdir", { path: res.path, ok: res.ok });
    return c.json(res, res.ok ? 201 : 207);
  } catch (err) {
    return failFiles(c, err, "mkdir");
  }
});

/* ------------------------------------------------------------------- rename */

mutateRoutes.post(
  "/r/:ident/rename",
  W,
  identV,
  zValidator("json", z.object({ from: pathZ, to: pathZ })),
  async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const { row, vfs } = await openFor(c, true);
      const body = c.req.valid("json");
      const res = await opRename(vfs, { rootId: row.id, from: body.from, to: body.to });
      await auditOp(c, row, "file.rename", { from: res.from, to: res.to, atomic: res.atomic, ok: res.ok });
      return c.json(res, res.ok ? 200 : 207);
    } catch (err) {
      return failFiles(c, err, "rename");
    }
  },
);

/* -------------------------------------------------------------- copy / move */

const moveBody = z.object({ from: pathZ, to: pathZ, overwrite: z.boolean().default(false) });

mutateRoutes.post("/r/:ident/copy", W, identV, zValidator("json", moveBody), async (c) => {
  if (!isFilesEnabled()) return filesOff(c);
  try {
    const { row, vfs } = await openFor(c, true);
    const body = c.req.valid("json");
    const res = await opCopy(vfs, { rootId: row.id, from: body.from, to: body.to, overwrite: body.overwrite });
    await auditOp(c, row, "file.copy", {
      from: res.from,
      to: res.to,
      bytes: res.bytes ?? null,
      atomic: res.atomic ?? null,
      partial: res.partial ?? false,
    });
    return c.json(res, res.partial ? 207 : 200);
  } catch (err) {
    return failFiles(c, err, "copy");
  }
});

mutateRoutes.post("/r/:ident/move", W, identV, zValidator("json", moveBody), async (c) => {
  if (!isFilesEnabled()) return filesOff(c);
  try {
    const { row, vfs } = await openFor(c, true);
    const body = c.req.valid("json");
    const res = await opMove(vfs, { rootId: row.id, from: body.from, to: body.to, overwrite: body.overwrite });
    await auditOp(c, row, "file.move", {
      from: res.from,
      to: res.to,
      atomic: res.atomic ?? null,
      partial: res.partial ?? false,
    });
    return c.json(res, res.partial ? 207 : 200);
  } catch (err) {
    return failFiles(c, err, "move");
  }
});

/* ------------------------------------------------------------------- delete */

mutateRoutes.post(
  "/r/:ident/delete",
  W,
  identV,
  zValidator("json", z.object({ paths: pathsZ, recursive: z.boolean().default(false) })),
  async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const { row, vfs } = await openFor(c, true);
      const body = c.req.valid("json");
      const results = await opDelete(vfs, { rootId: row.id, paths: body.paths, recursive: body.recursive });
      await auditOp(c, row, "file.delete", {
        count: results.length,
        failed: results.filter((r) => !r.ok).length,
        recursive: body.recursive,
        paths: results.map((r) => r.path),
      });
      // ONE path that failed has ONE error: give it its real status (409 for
      // 'needs recursive', 404-ish conflict for missing…), not a 207 envelope.
      // Multiple paths report per-item honestly as 200/207 like batch.
      if (results.length === 1 && !results[0]!.ok) {
        const code = results[0]!.error?.code ?? "CONFLICT";
        throw opErrorToApp(code, results[0]!.error?.message ?? "delete failed");
      }
      return c.json({ results }, multiStatus(results));
    } catch (err) {
      return failFiles(c, err, "delete");
    }
  },
);

/* -------------------------------------------------------------------- batch */

const batchOpZ = z.discriminatedUnion("op", [
  z.object({ op: z.literal("mkdir"), path: pathZ }),
  z.object({ op: z.literal("rename"), from: pathZ, to: pathZ }),
  z.object({ op: z.literal("copy"), from: pathZ, to: pathZ, overwrite: z.boolean().default(false) }),
  z.object({ op: z.literal("move"), from: pathZ, to: pathZ, overwrite: z.boolean().default(false) }),
  z.object({ op: z.literal("delete"), paths: pathsZ, recursive: z.boolean().default(false) }),
]);

mutateRoutes.post(
  "/r/:ident/batch",
  W,
  identV,
  zValidator("json", z.object({ ops: z.array(batchOpZ).min(1).max(200) })),
  async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const { row, vfs } = await openFor(c, true);
      const body = c.req.valid("json");
      const results = await runBatch(vfs, row.id, body.ops as BatchOp[]);
      await auditOp(c, row, "file.batch", {
        count: results.length,
        ok: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
      });
      return c.json({ results }, multiStatus(results));
    } catch (err) {
      return failFiles(c, err, "batch");
    }
  },
);

/* ------------------------------------------------------------------- upload */

/**
 * Multipart upload into `dir`. Files land through the adapter's write() — local
 * does `.part` + rename with O_EXCL — so an interrupted upload never leaves a
 * half file at the final name. The cap counts OBSERVED bytes while pumping the
 * body; a client-declared length (or an outrageous Content-Length) is refused
 * before the body is read at all. Filenames that sanitise to empty are refused,
 * never "cleaned" into something else. Client Content-Type is stored nowhere —
 * it is a claim, not a fact (downloads re-sniff or map by extension).
 */
mutateRoutes.post("/r/:ident/upload", W, identV, async (c) => {
  if (!isFilesEnabled()) return filesOff(c);
  try {
    const { row, vfs } = await openFor(c, true);
    const declared = Number(c.req.header("content-length") ?? "0");
    const maxBytes = env.FILES_MAX_UPLOAD_MB * 1024 * 1024;
    if (declared > maxBytes * 4) {
      // 4× slack lets chunked/overhead pass; a wildly over cap is refused
      // pre-body so the socket never pays for it.
      throw new AppError("PAYLOAD_TOO_LARGE", `Upload claims ${declared} bytes; the cap is ${maxBytes}`, 413);
    }
    const form = await c.req.formData();
    const dirRaw = String(form.get("dir") ?? "");
    const dir = cleanPath(dirRaw);
    const files = form.getAll("files").filter((f): f is File => f instanceof File);
    if (files.length === 0) throw new AppError("VALIDATION_ERROR", "upload needs at least one 'files' part", 400);
    const wr = vfs.write?.bind(vfs);
    if (!wr) throw new AppError("CONFLICT", "This root's backend cannot accept uploads (no write).", 400);
    const results: OpResult[] = [];
    let total = 0;
    for (const f of files) {
      const name = safeUploadName(f.name);
      if (name === null) {
        results.push({ op: "upload", ok: false, path: f.name, error: { code: "INVALID_NAME", message: "file name is empty after sanitising" } });
        continue;
      }
      const key = dir === "" ? name : `${dir}/${name}`;
      if (f.size > maxBytes || total + f.size > maxBytes) {
        total += 0; // refused pre-stream; no bytes counted
        results.push({ op: "upload", ok: false, path: key, error: { code: "PAYLOAD_TOO_LARGE", message: `over the ${env.FILES_MAX_UPLOAD_MB} MB cap (declared ${f.size})` } });
        continue;
      }
      try {
        // Pump through a bounded reader: observed bytes, not f.size, decide.
        const src = f.stream().getReader();
        let observed = 0;
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await src.read();
          if (done) break;
          if (!value) continue;
          observed += value.length;
          if (observed > maxBytes - total) {
            await src.cancel();
            results.push({ op: "upload", ok: false, path: key, error: { code: "PAYLOAD_TOO_LARGE", message: `exceeded the upload cap mid-stream (${observed} observed)` } });
            break;
          }
          chunks.push(value);
        }
        if (observed > maxBytes - total) continue; // already reported
        await wr(key, streamFromArray(chunks));
        total += observed;
        results.push({ op: "upload", ok: true, path: key, bytes: observed });
      } catch (err) {
        results.push({ op: "upload", ok: false, path: key, error: { code: "WRITE_FAILED", message: err instanceof Error ? err.message.slice(0, 200) : "write failed" } });
      }
    }
    await auditOp(c, row, "file.upload", { dir, count: results.length, failed: results.filter((r) => !r.ok).length, bytes: total });
    return c.json({ results }, multiStatus(results));
  } catch (err) {
    return failFiles(c, err, "upload");
  }
});

/** Feed already-capped chunks to the adapter without a second buffering copy. */
function streamFromArray(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (i < chunks.length) ctrl.enqueue(chunks[i++]!);
      else ctrl.close();
    },
  });
}

/** Keep the name the operator will type back; refuse, do not mangle. */
function safeUploadName(raw: string): string | null {
  // Browsers can send fake paths (IE legacy) — only the leaf is a name.
  const leaf = raw.split(/[\\/]/).pop() ?? "";
  if (leaf === "" || leaf === "." || leaf === ".." || leaf.includes("\0")) return null;
  if (/%[0-9a-fA-F]{2}/.test(leaf)) return null; // refuse decode-differentials outright
  try {
    const key = cleanPath(leaf); // full jail: control chars, bidi, separators…
    return key === leaf || key === "" ? key : null; // refuse renames-by-sanitiser
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- compress */

const compressBody = z.object({
  paths: pathsZ,
  dest: pathZ,
  format: z.enum(ARCHIVE_FORMATS as [ArchiveFormat, ...ArchiveFormat[]]).optional(),
});

mutateRoutes.post("/r/:ident/compress", W, identV, zValidator("json", compressBody), async (c) => {
  if (!isFilesEnabled()) return filesOff(c);
  try {
    const { row, vfs } = await openFor(c, true);
    const body = c.req.valid("json");
    const dest = cleanPath(body.dest);
    if (dest === "") throw new AppError("VALIDATION_ERROR", "compress needs a destination file name ('dest')", 400);
    const format: ArchiveFormat = body.format ?? formatFromName(dest) ?? "tar.gz";
    const skipped: { name: string; reason: string }[] = [];
    const { sources, stats } = walkToSources(vfs, body.paths, (name, reason) => skipped.push({ name, reason }));
    const packed = compressArchive(format, sources);
    // Write THROUGH the adapter (streamed: the adapter does .part+rename on
    // local). collect only after; a cap breach rejects `packed.done` AND throws
    // here, so nothing half-written is reported as success.
    const wr = vfs.write?.bind(vfs);
    if (!wr) throw new AppError("CONFLICT", "This root's backend cannot write archives (no write).", 400);
    try {
      await wr(dest, packed.body);
    } catch (err) {
      // Surface the archive cap as itself (413 ARCHIVE_LIMIT), not as its 400/500 wrapper.
      if (err instanceof AppError) throw err;
      throw err;
    }
    const final = await packed.done;
    const res = {
      op: "compress",
      ok: true,
      path: dest,
      format,
      bytes: final.bytes,
      files: final.files,
      dirs: final.dirs,
      atomic: packed.stats.atomic,
      skipped: [...packed.stats.skipped, ...skipped],
      sourceBytes: stats.bytes,
    };
    await auditOp(c, row, "file.compress", {
      path: dest, format, bytes: final.bytes, files: final.files, dirs: final.dirs,
      skipped: res.skipped.length, sources: body.paths.length,
    });
    return c.json(res, 201);
  } catch (err) {
    return failFiles(c, err, "compress");
  }
});

/* ------------------------------------------------------------------ extract */

const extractBody = z.object({
  archive: pathZ,
  dest: pathZ,
  /** List what WOULD be written; write nothing (the UI's confirm preview). */
  dryRun: z.boolean().default(false),
  stripComponents: z.number().int().min(0).max(16).optional(),
  /** Refuse symlink members outright instead of skipping them. */
  refuseLinks: z.boolean().default(false),
});

mutateRoutes.post("/r/:ident/extract", W, identV, zValidator("json", extractBody), async (c) => {
  if (!isFilesEnabled()) return filesOff(c);
  try {
    const { row, vfs } = await openFor(c, true);
    const body = c.req.valid("json");
    const archive = cleanPath(body.archive);
    const dest = cleanPath(body.dest);
    const caps = archiveCaps();
    // Refuse by DECLARED size first (cheap), then count OBSERVED bytes: read the
    // archive through a capped buffered read, never more than the archive cap.
    const st = await vfs.stat?.(archive);
    if (st && st.type !== "file") throw new AppError("ARCHIVE_UNSUPPORTED", "'archive' is not a file", 422);
    if (st?.bytes != null && st.bytes > caps.maxArchiveBytes) {
      throw new AppError("ARCHIVE_LIMIT", `archive is ${st.bytes} bytes > FILES_MAX_ARCHIVE_BYTES ${caps.maxArchiveBytes}`, 413, { cap: "archiveBytes" });
    }
    const bytes = new Uint8Array(await vfs.readBytes(archive, caps.maxArchiveBytes));
    const planned = planExtract({
      bytes,
      filename: archive.split("/").pop() ?? archive, // container comes from the NAME
      caps,
      stripComponents: body.stripComponents,
      refuseLinks: body.refuseLinks,
    });
    const listing = {
      op: "extract",
      archive,
      dest,
      dryRun: body.dryRun,
      format: planned.plan.format,
      container: planned.plan.container,
      entries: planned.plan.entries.length,
      dirs: planned.plan.dirs.length,
      totalBytes: planned.plan.totalBytes,
      skipped: planned.plan.skipped,
      duplicates: planned.plan.duplicates,
    };
    if (body.dryRun) {
      return c.json({ ...listing, ok: true, files: 0, written: false });
    }
    const wr = vfs.write?.bind(vfs);
    if (!wr) throw new AppError("CONFLICT", "This root's backend cannot extract (no write).", 400);
    // The destination dir itself must exist (or be creatable) before members go
    // in; writeExtraction creates dirs INSIDE dest, not dest itself.
    if (dest !== "" && vfs.capabilities.mkdir && !vfs.capabilities.virtualDirs) {
      const dst = await vfs.stat?.(dest);
      if (!dst) {
        try {
          await vfs.mkdir?.(dest);
        } catch (err) {
          if (!(err instanceof VfsConflictError)) throw err;
        }
      } else if (dst.type !== "dir") {
        throw new VfsConflictError(`A file named '${dest}' is in the way of the extract.`);
      }
    }
    const wrote = await writeExtraction(vfs, dest, planned);
    await auditOp(c, row, "file.extract", {
      archive, dest, files: wrote.files, dirs: wrote.dirs, bytes: wrote.bytes,
      skipped: wrote.skipped.length, duplicates: wrote.duplicates.length,
      failed: wrote.failed.length, partial: wrote.partial,
    });
    const results = { ...listing, ...wrote, ok: !wrote.partial && wrote.failed.length === 0 };
    return c.json(results, results.ok ? 201 : 207);
  } catch (err) {
    return failFiles(c, err, "extract");
  }
});

/* --------------------------------------------- download?as=<archive> helper */

/**
 * `GET /r/:ident/download?path=…&as=dir.tar.gz` — the SAME url as browse's
 * plain download, answered here when `as` names an archive container. It lives
 * as a helper (not a route) because browse.routes.ts registers /download first
 * and its handler never calls next(); a second registration on the same path
 * would be dead code. browse.routes.ts imports this and answers the `as` case
 * before its file-only logic — one URL, one permission (`file`:`download`),
 * honest fallthrough.
 *
 * The archive is generated WHILE streaming out (no temp file): sources are
 * listed lazily, members are read lazily, caps count observed bytes. There is
 * deliberately no Content-Length: claiming a size before counting is a lie the
 * client would believe. If a cap trips mid-stream the body aborts (fetch will
 * surface a network error) — an incomplete tar/zip cannot even be listed by
 * `tar -tf`, so truncation is self-evident on the far side.
 */
export async function archiveDownloadResponse(
  c: Context,
  row: { id: number },
  vfs: Vfs,
  path: string,
  asName: string,
): Promise<Response> {
  const format = formatFromName(asName);
  if (!format) {
    throw new AppError("ARCHIVE_UNSUPPORTED", "'as' must name a .tar/.tar.gz/.tgz/.tar.zst/.tzst/.zip container", 422);
  }
  // An empty path has no archive meaning; a HOSTILE path must surface the
  // jail's own 409 (VfsConflictError), not a generic 400 — the same difference
  // browse's plain download makes.
  if (path === "") throw new AppError("VALIDATION_ERROR", "path is required for an archive download", 400);
  const p = cleanPath(path);
  const skipped: { name: string; reason: string }[] = [];
  const { sources } = walkToSources(vfs, [p], (name, reason) => skipped.push({ name, reason }), c.req.raw.signal);
  const packed = compressArchive(format, sources);
  // Audit the REQUEST (counts are unknowable mid-stream); the response itself
  // carries what it is via headers. Paths only, per the files audit contract.
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "security",
    action: "file.download",
    entity: "file_root",
    entityId: String(row.id),
    after: { path: p, archive: asName, format, asArchive: true },
  });
  return new Response(packed.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${safeDownloadName(asName)}"`,
      "X-Archive-Format": format,
      "X-Archive-Skipped": String(skipped.length),
    },
  });
}
