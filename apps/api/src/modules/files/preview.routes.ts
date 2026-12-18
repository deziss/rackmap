/**
 * T5 `files` (fm-view) — the inline preview plane + the read-only mounts view.
 * Mounted (via files.routes.ts) INSIDE /api/v1/files:
 *
 *   GET|HEAD /r/:ident/preview   file:read     inline bytes (the ONLY route in
 *                              the product that answers Content-Disposition:
 *                              inline) — magic-byte sniffing, strict inline
 *                              allowlist, Range, ETag/304, 413-with-download.
 *   GET      /servers/:id/mounts  server:read  df -P -B1 + lsblk over the
 *                              existing SSH seam, cached 60 s, read-only (see
 *                              services/server-mounts.service.ts).
 *
 * ── Why this file is written the way it is (security contract) ────────────
 * A preview is bytes rendered inside RackMap's own origin. One wrong type —
 * text/html, an SVG with <script>, an XML with an XSLT — and every session
 * cookie an operator has is gone. So:
 *
 *  1. The type comes from MAGIC BYTES (first 8 KiB), cross-checked against the
 *     extension. Disagreement → application/octet-stream → refused inline.
 *     A stored/client-supplied type is never echoed (docs/files.md §Media).
 *  2. `INLINE_MIMES` is an explicit allowlist. NOT on the list = attachment or
 *     415. `text/html`, xhtml and xml are not on the list and never will be.
 *  3. `image/svg+xml` is on the list ONLY after a static scan (no <script>,
 *     on*=, <foreignObject>, DTD, javascript:, remote refs — see
 *     lib/files/sniff.ts `scanSvgDocument`) AND it is served under
 *     `Content-Security-Policy: default-src 'none'; sandbox` — a compromised
 *     scan still cannot script anything: CSP kills the script, and the web
 *     layer only mounts SVG through <img> (never innerHTML, never <object>).
 *     Decision recorded: refuse-unsafe-SVG (never rewrite), because a regex
 *     "scrubber" that silently edits operator files creates a lie; refusing
 *     with a reason is honest. (Also: we serve the bytes the operator has,
 *     byte-for-byte — important for checksums.)
 *  4. Every response carries: X-Content-Type-Options: nosniff,
 *     Content-Security-Policy: sandbox; default-src 'none' (inline responses
 *     get `default-src 'none'` additionally — a PDF's embedded links must not
 *     fetch), Cross-Origin-Resource-Policy: same-origin,
 *     Referrer-Policy: no-referrer, X-Frame-Options: SAMEORIGIN,
 *     Content-Disposition inline;filename*=utf8 with the VfsEntry utf8Name
 *     RFC 5987-encoded, ETag (opaque validator from the backend — never a hash
 *     we compute from a big body), Cache-Control: private, max-age=300,
 *     Accept-Ranges, and X-RackMap-Root: <slug> (never a host path).
 *  5. The whole read is bounded BEFORE it starts: entries over
 *     FILES_MAX_PREVIEW_MB answer 413 { download, reason } without opening the
 *     file. Range reads cap the window length at the same cap. The stream is
 *     cancelled on client abort (`c.req.raw.signal`), so a browser that
 *     abandons a 900 MB video does not leave RackMap's pipe draining.
 *  6. 304 on If-None-Match happens BEFORE any read at all.
 *
 * Virtual dirs (s3 CommonPrefixes) and symlink entries are refused (404/403
 * via the Vfs error mapping) — there is nothing to stream, and we never
 * preview through a link.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { env } from "../../env.js";
import { AppError } from "../../lib/errors.js";
import { guessMimeType } from "../../lib/files/mappers.js";
import { safeDownloadName } from "../../lib/files/paths.js";
import { MEDIA_SNIFF_PROBE_BYTES, scanSvgDocument, sniffLooksTextual, sniffMediaType } from "../../lib/files/sniff.js";
import { VfsDeniedError, safeErrorDetail, type Vfs, type VfsEntry } from "../../lib/files/types.js";
import { openVfs, resolveRoot } from "../../services/files.service.js";
import { getServerMounts, ServerNotFoundError } from "../../services/server-mounts.service.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";
import { parseRangeHeader } from "./browse.routes.js";

const identZ = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug");
const pathZ = z.string().max(4096).default("");

/**
 * The inline allowlist (T5-FM-VIEW §1, updated by the RESEARCH addendum:
 * audio/{flac,wav,aac,opus}, video/{quicktime} and text/csv are in; nothing
 * that can script is). Kept EXPLICIT — a `startsWith("image/")` rule is how
 * svg sneaks back in.
 */
const INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/tiff",
  "image/x-icon",
  "image/svg+xml", // extra-gated by scanSvgDocument + CSP: see header comment
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/ogg",
  "audio/flac",
  "audio/x-wav",
  "audio/wav",
  "audio/mp4",
  "audio/aac",
  "audio/opus",
  "audio/x-aiff",
  "application/pdf",
  // text family: resolved by sniffLooksTextual + extension, never by bytes-are-random
  "text/plain",
  "text/csv",
  "application/json",
]);

/** Extensions we are willing to serve as *text* even when sniffing found no signature. */
const TEXTUAL_EXTS = new Set([
  ".txt", ".md", ".log", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
  ".env", ".service", ".timer", ".socket", ".mount", ".crontab", ".sh", ".bash", ".zsh", ".awk", ".py",
  ".rb", ".pl", ".js", ".mjs", ".cjs", ".ts", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".java", ".sql",
  ".xml", ".html", ".htm", ".xhtml", ".svg",
]);
/** Never text-previewed even if the bytes "look textual": these render/execute elsewhere. */
const NEVER_INLINE_EXTS = new Set([".html", ".htm", ".xhtml", ".svg", ".xml"]);

interface PreviewDecision {
  /** Type to announce; null = refuse inline (attachment or 415 depending on the caller). */
  inlineType: string | null;
  /** Why we refused (goes into the 415 body + the console line). */
  reason?: string;
  /** Force Content-Disposition: attachment even if a type was decided. */
  asAttachment?: boolean;
  /** SVG scan ran and passed (drives the stricter CSP). */
  svgScanned?: boolean;
}

/** Bare extension with the dot, lowercased ("" when no dot / dotfile-less edge). */
function extOf(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/**
 * One place decides "may these bytes render inline, and as what type".
 * `head` is the first ≤8 KiB of the file; `entry` carries the backend's idea.
 */
export function decideInlineType(entry: VfsEntry, head: Uint8Array): PreviewDecision {
  const name = entry.name || entry.utf8Name || "";
  const ext = extOf(name);
  const extKnown = TEXTUAL_EXTS.has(ext);

  // 1. signature wins
  const sniffed = sniffMediaType(head);
  if (sniffed === "application/octet-stream") {
    return { inlineType: null, reason: "container not previewable in a browser (RIFF/AVI-like)" };
  }
  if (sniffed) {
    if (!INLINE_MIMES.has(sniffed)) {
      return { inlineType: null, reason: `content type ${sniffed} is not previewable` };
    }
    // Hostile-extension guard even against a good sniff: a .html/.xml name that
    // sniffs as text/plain etc. still downloads; a file whose name promises
    // markup must not be silently rendered just because its first kB is clean.
    if (NEVER_INLINE_EXTS.has(ext)) {
      return { inlineType: null, reason: `.${ext.replace(".", "")} files are never rendered inline` };
    }
    return { inlineType: sniffed };
  }

  // 2. SVG: sniffing sees plain bytes — detect by extension + root element, scan,
  //    and only then inline. A truncated probe window can never be "clean".
  if (ext === ".svg") {
    const text = Buffer.from(head).toString("utf8");
    if (!/^\s*(?:<\?xml[\s\S]{0,200}?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:!DOCTYPE\s+svg\s|\?xml|svg[\s>])/i.test(text)) {
      return { inlineType: null, reason: "file ends in .svg but no SVG root element was found" };
    }
    const scan = scanSvgDocument(text);
    const sawClose = /<\/svg>\s*$/i.test(text.trimEnd());
    if (!scan.clean || !sawClose) {
      // Hostile or unverifiable SVG: refuse, never rewrite.
      return {
        inlineType: null,
        reason: scan.clean ? "SVG document could not be verified (truncated in the probe window)" : `SVG refused: ${scan.reasons.join(", ")}`,
      };
    }
    return { inlineType: "image/svg+xml", svgScanned: true };
  }

  // 3. XML (non-SVG) + html/xhtml: never inline anywhere (XSLT/XXE/script class).
  if (ext === ".xml" || NEVER_INLINE_EXTS.has(ext)) {
    return { inlineType: null, reason: "markup that can carry scripts is never rendered inline" };
  }

  // 4. textual fallback: extension on the textual list AND the bytes decode as
  //    clean UTF-8. Announced type is always a SAFE text type (never the
  //    extension's native markup dialect — those were refused above).
  if (extKnown && sniffLooksTextual(head)) {
    return { inlineType: ext === ".json" || ext === ".jsonc" ? "application/json" : ext === ".csv" ? "text/csv" : "text/plain" };
  }

  return { inlineType: null, reason: "unrecognised content" };
}

/** RFC 5987 encoded + ASCII-fallback Content-Disposition builder (mirrors browse.routes). */
function dispositionFor(mode: "inline" | "attachment", utf8Name: string): string {
  const safe = safeDownloadName(utf8Name);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_");
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

function etagHeader(raw: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith('"') || raw.startsWith('W/"')) return raw;
  // Opaque validator only — a multipart s3 ETag is NOT an MD5; we never inspect it.
  return `"${raw.replace(/["\u0000-\u001f]/g, "_").slice(0, 120)}"`;
}

function baseHeaders(c: Context, entry: VfsEntry, rootSlug: string, ranges: boolean, inline: boolean, svg: boolean): Headers {
  const h = new Headers();
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Frame-Options", "SAMEORIGIN");
  // Everything that can render gets `default-src 'none'`: for <img>/<video>
  // elements that is harmless (the bytes already arrived), for the sandboxed
  // PDF iframe it kills remote fetches, for a hypothetical mislabelled
  // document it is the last wall.
  h.set("Content-Security-Policy", inline ? "default-src 'none'; sandbox; form-action 'none'" : "sandbox; default-src 'none'");
  if (svg) h.set("Content-Security-Policy", "default-src 'none'; sandbox");
  h.set("Accept-Ranges", ranges ? "bytes" : "none");
  h.set("Cache-Control", "private, max-age=300");
  const etag = etagHeader(entry.etag);
  if (etag) h.set("ETag", etag);
  if (entry.mtime) h.set("Last-Modified", new Date(entry.mtime).toUTCString());
  h.set("X-RackMap-Root", rootSlug);
  return h;
}

function jsonError(c: Context, status: 400 | 403 | 404 | 409 | 413 | 415 | 500 | 503, code: string, message: string, extra: Record<string, unknown> = {}) {
  return c.json({ error: { code, message, ...extra } }, status);
}

/** Read the first ≤8 KiB for sniffing, through the VFS range seam (works on all three backends). */
async function readHead(vfs: Vfs, path: string, size: number | null, signal: AbortSignal | undefined): Promise<Uint8Array> {
  if (size === 0) return new Uint8Array(0); // empty file: nothing to sniff (previews as empty text)
  const want = Math.min(MEDIA_SNIFF_PROBE_BYTES, size ?? MEDIA_SNIFF_PROBE_BYTES);
  // Ranges when the backend has them (all three do); otherwise open whole and
  // read only the first chunk — the cancel below bounds the damage.
  const stream = await vfs.open(path, vfs.capabilities.ranges ? { range: { start: 0, end: want - 1 }, signal } : { signal });
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.length;
      if (total >= want) break;
    }
  } finally {
    // Abandon the rest of the window deterministically (backends implement
    // `.cancel` as "stop reading"; a local fd close, an sftp channel close).
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const ch of chunks) {
    out.set(ch.slice(0, Math.max(0, total - at)), at);
    at += ch.length;
  }
  return out.subarray(0, Math.min(total, want));
}

/**
 * Cancel the backend stream when the client goes away (14 GB box discipline:
 * a browser abandoning a 900 MB video must not leave RackMap draining the
 * pipe). Returns `true` when the caller should send nothing (already aborted).
 */
function guardAbort(c: Context, body: ReadableStream<Uint8Array>): boolean {
  const signal = c.req.raw.signal;
  if (signal?.aborted) {
    body.cancel("aborted").catch(() => {});
    return true;
  }
  if (signal) {
    signal.addEventListener("abort", () => body.cancel("client aborted").catch(() => {}), { once: true });
  }
  return false;
}

async function openForRead(c: Context) {
  const tenantId = await scopedTenantId(c);
  const ident = c.req.param("ident") ?? "";
  const row = await resolveRoot(ident, tenantId);
  const vfs = await openVfs(row, { forWrite: false });
  return { row, vfs };
}

function downloadUrl(ident: string, p: string): string {
  return `/api/v1/files/r/${encodeURIComponent(ident)}/download?path=${encodeURIComponent(p)}`;
}

/** Shared GET + HEAD body. `headOnly` skips the byte body but not the headers. */
async function previewHandler(c: Context) {
  if (!isFilesEnabled()) return filesOff(c);
  const ident = c.req.param("ident") ?? "";
  // Raw param read (fm-core does the same in openForRead): keeps this handler
  // free of per-route Hono validator generics. zValidator already REJECTED
  // anything malformed above.
  const path = c.req.query("path") ?? "";
  const headOnly = c.req.method === "HEAD";
  try {
    if (path === "") throw new AppError("VALIDATION_ERROR", "path is required", 400);
    const { row, vfs } = await openForRead(c);
    const entry = await vfs.stat(path, { signal: c.req.raw.signal });
    if (!entry || entry.type !== "file" || entry.virtualDir) {
      return jsonError(c, 404, "VFS_NOT_FOUND", "File not found");
    }
    if (entry.symlink) {
      return jsonError(c, 403, "VFS_DENIED", "Symlinks are never previewed");
    }

    // ETag first: a revalidation must not read a single backend byte.
    const etag = etagHeader(entry.etag);
    const inm = c.req.header("if-none-match");
    const etagMatches = !!etag && !!inm && (inm.trim() === "*" || inm.split(",").some((t) => t.trim() === etag || t.trim() === `W/${etag}` || `W/${t.trim()}` === etag));
    if (etagMatches && etag) {
      return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, max-age=300", "X-RackMap-Root": row.slug } });
    }

    const cap = env.FILES_MAX_PREVIEW_MB * 1024 * 1024;
    if (entry.bytes != null && entry.bytes > cap) {
      // 413 + a download URL: the lightbox renders "too large — download"
      // honestly instead of a broken media element.
      return jsonError(c, 413, "PREVIEW_TOO_LARGE", `File is larger than the ${env.FILES_MAX_PREVIEW_MB} MB inline-preview cap`, {
        download: downloadUrl(ident, path),
        maxBytes: cap,
        bytes: entry.bytes,
      });
    }

    // sniff head
    const head = await readHead(vfs, path, entry.bytes, c.req.raw.signal);
    const decision = decideInlineType(entry, head);

    // HEAD probe: report the type + headers without the body.
    if (headOnly) {
      const announced = decision.inlineType ?? guessMimeType(entry.name);
      const h = baseHeaders(c, entry, row.slug, vfs.capabilities.ranges, !!decision.inlineType, !!decision.svgScanned);
      h.set("Content-Type", announced);
      h.set("Content-Disposition", dispositionFor(decision.inlineType ? "inline" : "attachment", entry.utf8Name || entry.name));
      if (entry.bytes != null) h.set("Content-Length", String(entry.bytes));
      return new Response(null, { status: decision.inlineType ? 200 : 415, headers: h });
    }

    if (!decision.inlineType) {
      return jsonError(c, 415, "PREVIEW_UNSUPPORTED", decision.reason ?? "This file type cannot be previewed safely", {
        download: downloadUrl(ident, path),
      });
    }

    // Range handling (video seeking). Cap the window so a client cannot ask
    // for the "whole 900 MB" of something that sniffs as text either.
    const size = entry.bytes;
    let range: { start: number; end: number | null; unsatisfiable?: boolean } | null = null;
    if (size != null && vfs.capabilities.ranges) {
      range = parseRangeHeader(c.req.header("range"), size);
      if (range?.unsatisfiable) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    if (range) {
      const start = range.start;
      const end = Math.min(range.end ?? size ?? start + cap - 1, start + cap - 1);
      range = { start, end };
    }

    const stream = await vfs.open(path, { range: range ? { start: range.start, end: range.end } : undefined, signal: c.req.raw.signal });
    const headers = baseHeaders(c, entry, row.slug, vfs.capabilities.ranges, true, !!decision.svgScanned);
    headers.set("Content-Type", decision.inlineType);
    headers.set("Content-Disposition", dispositionFor("inline", entry.utf8Name || entry.name));

    if (range && size != null && (range.start > 0 || range.end != null)) {
      const end = range.end ?? size - 1;
      const len = Math.max(0, end - range.start + 1);
      headers.set("Content-Range", `bytes ${range.start}-${end}/${size}`);
      headers.set("Content-Length", String(Math.min(len, cap)));
      if (guardAbort(c, stream as ReadableStream<Uint8Array>)) return new Response(null, { status: 499 });
      return new Response(stream as ReadableStream<Uint8Array>, { status: 206, headers });
    }
    if (size != null) headers.set("Content-Length", String(Math.min(size, cap)));
    if (guardAbort(c, stream as ReadableStream<Uint8Array>)) return new Response(null, { status: 499 });
    return new Response(stream as ReadableStream<Uint8Array>, { status: 200, headers });
  } catch (err) {
    if (err instanceof VfsDeniedError) {
      // Jail refusal on a preview is a security event, same as download.
      const audit = getAuditCtx(c);
      await writeAuditDirect({
        ctx: audit,
        category: "security",
        action: "file.read_denied",
        entity: "file_root",
        entityId: ident || "unknown",
        after: { path, via: "preview", reason: safeErrorDetail(err).slice(0, 200) },
      }).catch(() => {});
    }
    return failFiles(c, err, "preview");
  }
}

const previewValidator = zValidator("param", z.object({ ident: identZ }));
const previewQuery = zValidator("query", z.object({ path: pathZ }));

export const previewRoutes = new Hono()
  .use(requireSession)

  .get("/r/:ident/preview", requirePermission({ file: ["read"] }), previewValidator, previewQuery, previewHandler)
  .on("head", "/r/:ident/preview", requirePermission({ file: ["read"] }), previewValidator, previewQuery, previewHandler)

  /**
   * Read-only mounts / block devices of the server behind an ssh root row,
   * addressed by SERVER id (one view per server, not per root).
   * GET /servers/:serverId/mounts → { …, canRegister, roots }
   * The "Browse this mount" action is client-side: it deep-links to the root
   * form pre-filled; registering still goes through the normal file:manage
   * POST /roots validation (which re-runs the /proc|/sys|/dev|/run|/boot
   * refusal server-side — this endpoint never browses anything).
   */
  .get("/servers/:serverId/mounts", requirePermission({ server: ["read"] }), zValidator("param", z.object({ serverId: z.coerce.number().int().positive() })), zValidator("query", z.object({ refresh: z.enum(["true", "false"]).optional() })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const { serverId } = c.req.valid("param");
      const refresh = c.req.valid("query").refresh === "true";
      const result = await getServerMounts(serverId, tenantId, { refresh });
      return c.json(result);
    } catch (err) {
      if (err instanceof ServerNotFoundError) return jsonError(c, 404, "SERVER_NOT_FOUND", "Server not found");
      return failFiles(c, err, "preview mounts");
    }
  });
