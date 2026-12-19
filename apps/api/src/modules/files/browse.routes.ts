/**
 * T5 `files` — the read plane: browse / stat / tree / download. Mounted (via
 * files.routes.ts) at /api/v1/files/r/:ident/:action where `:ident` is a root
 * id or slug:
 *
 *   GET /r/:ident/list     file:read     one directory level + continuation token
 *   GET /r/:ident/stat     file:read     one entry (path omitted = the root itself)
 *   GET /r/:ident/tree     file:read     bounded DFS (file-map sidebar), hard caps
 *   GET /r/:ident/search   file:read     bounded name search + filters (services/files/search.service.ts)
 *   GET /r/:ident/download file:download streamed bytes, single Range, size cap
 *
 * ── Response shapes (the wave-2 contract; see also lib/files/types.ts) ─────
 *   list   → { root, dir, entries: VfsEntry[], nextToken: string|null }
 *   stat   → { root, entry }                      (404 when absent)
 *   tree   → { root, path, entries: VfsEntry[], truncated: boolean }
 *   download → bytes; 200 or 206; headers: Content-Type (SAFE type only —
 *              guessMimeType downgrades html/svg/xml), Content-Disposition
 *              attachment with filename* (safeDownloadName), Content-Length,
 *              Content-Range on 206, Accept-Ranges: bytes, ETag when known,
 *              X-Content-Type-Options: nosniff, Content-Security-Policy:
 *              sandbox default-src 'none'.
 *
 * Every handler re-resolves the root through the tenant scope before touching
 * bytes, and downloads that trip VfsDeniedError are audited as file.read_denied
 * — a jail refusal is a security event, not a 404 footnote.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { env } from "../../env.js";
import { archiveDownloadResponse } from "./mutate.routes.js";
import { AppError, validationError } from "../../lib/errors.js";
import { guessMimeType } from "../../lib/files/mappers.js";
import { safeDownloadName } from "../../lib/files/paths.js";
import { VfsDeniedError, safeErrorDetail } from "../../lib/files/types.js";
import type { VfsEntry } from "../../lib/files/types.js";
import { openVfs, resolveRoot } from "../../services/files.service.js";
import { searchVfs, searchQuerySchema, SearchCursorError } from "../../services/files/search.service.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";
const identZ = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug");
const pathZ = z.string().max(4096).default("");
/** "false" must be false: z.coerce.boolean() would turn it into true. */
const boolQ = z
  .enum(["true", "false"])
  .optional()
  .transform((v) => v === "true");

/** Single-range HTTP parser (RFC 9110 §14.1, first range only; multi/part → ignore). */
export function parseRangeHeader(
  header: string | undefined | null,
  size: number,
): { start: number; end: number | null; unsatisfiable?: boolean } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multi-range / open-ended other forms: serve whole file
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;
  if (rawStart === "") {
    const n = Number(rawEnd);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    if (n >= size) return null; // suffix longer than the file → whole file is correct
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return { start: 0, end: null, unsatisfiable: true };
  if (rawEnd === "") return { start, end: null };
  const end = Math.min(Number(rawEnd), size - 1);
  if (end < start) return { start: 0, end: null, unsatisfiable: true };
  return { start, end };
}

function rootSummary(row: { id: number; slug: string; name: string; kind: string; readOnly: boolean; enabled: boolean }) {
  return { id: row.id, slug: row.slug, name: row.name, kind: row.kind, readOnly: row.readOnly, enabled: row.enabled };
}

/** Resolve root (tenant-scoped) + open a read-only Vfs or answer with the error response. */
async function openForRead(c: Context) {
  const tenantId = await scopedTenantId(c);
  // zValidator already REJECTED anything malformed; reading the raw param keeps
  // this helper free of per-route Hono validator generics.
  const ident = c.req.param("ident") ?? "";
  const row = await resolveRoot(ident, tenantId);
  const vfs = await openVfs(row, { forWrite: false });
  return { row, vfs };
}

export const browseRoutes = new Hono()
  .use(requireSession)

  .get("/r/:ident/list", requirePermission({ file: ["read"] }), zValidator("param", z.object({ ident: identZ })), zValidator("query", z.object({ dir: pathZ, token: z.string().max(2048).optional(), limit: z.coerce.number().int().min(1).max(2000).optional(), hidden: boolQ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const { row, vfs } = await openForRead(c);
      const q = c.req.valid("query");
      const page = await vfs.list(q.dir, {
        limit: Math.min(q.limit ?? env.FILES_MAX_LIST, env.FILES_MAX_LIST),
        token: q.token,
        includeHidden: q.hidden,
        signal: c.req.raw.signal,
      });
      return c.json({ root: rootSummary(row), dir: q.dir, entries: page.entries, nextToken: page.nextToken });
    } catch (err) {
      return failFiles(c, err, "browse list");
    }
  })

  .get("/r/:ident/stat", requirePermission({ file: ["read"] }), zValidator("param", z.object({ ident: identZ })), zValidator("query", z.object({ path: pathZ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const { row, vfs } = await openForRead(c);
      const { path } = c.req.valid("query");
      if (path === "") {
        // The root itself is a virtual directory entry — the UI breadcrumb needs it.
        return c.json({
          root: rootSummary(row),
          entry: {
            path: "",
            utf8Name: row.name,
            name: row.name,
            type: "dir",
            virtualDir: true,
            bytes: null,
            mtime: null,
            etag: null,
            symlink: false,
            symlinkTarget: null,
            mimeType: null,
          } satisfies VfsEntry,
        });
      }
      const entry = await vfs.stat(path, { signal: c.req.raw.signal });
      if (!entry) return c.json({ error: { code: "VFS_NOT_FOUND", message: "Path not found" } }, 404);
      return c.json({ root: rootSummary(row), entry });
    } catch (err) {
      return failFiles(c, err, "browse stat");
    }
  })

  // Bounded depth-first subtree for the file-map sidebar. Caps are hard-coded
  // minimums of cap-and-env because this endpoint is a denial-of-service
  // primitive on any large root (a home directory, a node_modules tree) if the
  // client controls the budget.
  .get("/r/:ident/tree", requirePermission({ file: ["read"] }), zValidator("param", z.object({ ident: identZ })), zValidator("query", z.object({ path: pathZ, depth: z.coerce.number().int().min(1).max(4).optional().default(2), entries: z.coerce.number().int().min(1).max(500).optional().default(200), hidden: boolQ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const { row, vfs } = await openForRead(c);
      const q = c.req.valid("query");
      const out: VfsEntry[] = [];
      let truncated = false;
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (truncated || depth > q.depth) return;
        // Every call here is a ONE-level list(); the walk itself is ours, so a
        // backend serves a bounded tree regardless of VfsCapabilities
        // .listRecursive (which describes a future single-call primitive).
        const page = await vfs.list(dir, { limit: Math.min(q.entries, env.FILES_MAX_LIST), includeHidden: q.hidden, signal: c.req.raw.signal });
        for (const e of page.entries) {
          if (out.length >= q.entries) {
            truncated = true;
            return;
          }
          out.push(e);
          if (e.type === "dir" && depth < q.depth) await walk(e.path, depth + 1);
        }
        if (page.nextToken) truncated = true;
      };
      await walk(q.path, 1);
      return c.json({ root: rootSummary(row), path: q.path, entries: out, truncated });
    } catch (err) {
      return failFiles(c, err, "browse tree");
    }
  })

  // Bounded name search + structured filters across a (sub)tree. A LIVE walk,
  // never an index — budgets are env-owned (FILES_SEARCH_*), a budget stop is
  // reported as budgetStopped rather than masquerading as "no more results",
  // and filters run server-side while walking so paging counts stay honest.
  // `?cursor=` resumes the exact frontier (see search.service.ts header).
  .get(
    "/r/:ident/search",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ ident: identZ })),
    zValidator("query", searchQuerySchema),
    async (c) => {
      if (!isFilesEnabled()) return filesOff(c);
      try {
        const { row, vfs } = await openForRead(c);
        const q = c.req.valid("query");
        const res = await searchVfs(vfs, q, c.req.raw.signal);
        return c.json({ ...res, root: rootSummary(row) });
      } catch (err) {
        if (err instanceof SearchCursorError) {
          throw validationError("search cursor was rejected; start a fresh search");
        }
        return failFiles(c, err, "browse search");
      }
    },
  )

  .get("/r/:ident/download", requirePermission({ file: ["download"] }), zValidator("param", z.object({ ident: identZ })), zValidator("query", z.object({ path: pathZ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    const audit = getAuditCtx(c);
    const path = c.req.valid("query").path;
    try {
      if (path === "") throw new AppError("VALIDATION_ERROR", "path is required", 400);
      const { row, vfs } = await openForRead(c);
      // ?as=dir.tar.gz → stream a GENERATED archive instead of the file (fm-ops
      // helper; same URL, same file:download permission, no temp file). Browse
      // owns /download and never calls next(), so the archive plane hooks HERE.
      const asName = c.req.query("as");
      // `return await`, not `return`: a bare returned promise escapes this
      // handler's try, and a jail refusal would reach the app error handler as
      // an unhandled 500 instead of failFiles' 409.
      if (asName) return await archiveDownloadResponse(c, row, vfs, path, asName);
      const entry = await vfs.stat(path, { signal: c.req.raw.signal });
      if (!entry || entry.type !== "file") {
        return c.json({ error: { code: "VFS_NOT_FOUND", message: "File not found" } }, 404);
      }
      const cap = env.FILES_MAX_DOWNLOAD_MB * 1024 * 1024;
      if (entry.bytes != null && entry.bytes > cap) {
        return c.json(
          { error: { code: "VFS_QUOTA", message: `File is larger than FILES_MAX_DOWNLOAD_MB (${env.FILES_MAX_DOWNLOAD_MB} MB)` } },
          413,
        );
      }

      const size = entry.bytes; // null on exotic backends → we stream without Content-Length
      let range: { start: number; end: number | null; unsatisfiable?: boolean } | null = null;
      if (size != null && vfs.capabilities.ranges) {
        range = parseRangeHeader(c.req.header("range"), size);
        if (range?.unsatisfiable) {
          return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
        }
      }

      const stream = await vfs.open(path, { range: range ? { start: range.start, end: range.end } : undefined, signal: c.req.raw.signal });

      const headers = new Headers();
      // SANITISED content type: guessMimeType downgrades html/xhtml/svg/xml to
      // octet-stream so a browsed file can never execute in this origin.
      headers.set("Content-Type", guessMimeType(entry.name));
      const dl = safeDownloadName(entry.utf8Name || entry.name);
      headers.set("Content-Disposition", `attachment; filename="${dl.replace(/["\u0000-\u001f]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(dl)}`);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
      headers.set("Accept-Ranges", vfs.capabilities.ranges ? "bytes" : "none");
      if (entry.etag) headers.set("ETag", entry.etag.startsWith('W/"') || entry.etag.startsWith('"') ? entry.etag : `"${entry.etag}"`);
      if (entry.mtime) headers.set("Last-Modified", new Date(entry.mtime).toUTCString());

      if (range && size != null && (range.start > 0 || range.end != null)) {
        const start = range.start;
        const end = range.end ?? size - 1;
        headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
        headers.set("Content-Length", String(end - start + 1));
        await auditDownload(audit, row.id, path, size, true);
        return new Response(stream as ReadableStream, { status: 206, headers });
      }
      if (size != null) headers.set("Content-Length", String(size));
      await auditDownload(audit, row.id, path, size, false);
      return new Response(stream as ReadableStream, { status: 200, headers });
    } catch (err) {
      if (err instanceof VfsDeniedError) {
        // Jail refusal on a download = attempted escape; audit it with the path.
        await writeAuditDirect({
          ctx: audit,
          category: "security",
          action: "file.read_denied",
          entity: "file_root",
          entityId: c.req.param("ident") ?? "unknown",
          after: { path, reason: safeErrorDetail(err).slice(0, 200) },
        }).catch(() => {});
      }
      return failFiles(c, err, "browse download");
    }
  });

async function auditDownload(
  ctx: ReturnType<typeof getAuditCtx>,
  rootId: number,
  path: string,
  size: number | null,
  partial: boolean,
) {
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.download",
    entity: "file_root",
    entityId: String(rootId),
    after: { path, bytes: size, partial },
  }).catch((err) => console.error("[files] download audit failed:", err));
}
