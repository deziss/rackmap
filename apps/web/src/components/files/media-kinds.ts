/**
 * fm-view — media classification layered ON TOP of fm-core's `kinds.ts`.
 *
 * Additive contract only (T5-FM-VIEW §5): `kindOf()`'s return values are used
 * by fm-edit and fm-ops and are NEVER changed here. What fm-view adds:
 *
 *   lightboxKindOf()  what one lightbox slot renders (incl. the svg special
 *                     case: core marks .svg previewable:false — that verdict is
 *                     about RENDERING html-like content into the page; the
 *                     preview API serves a scanned-clean SVG under
 *                     `CSP: default-src 'none'; sandbox` specifically so the
 *                     lightbox can mount it in an <img>, where script cannot
 *                     run. fm-view never passes svg through innerHTML/object.)
 *   isDirectSrcMime() blob content-types a media element may receive (the
 *                     client-side half of the API's inline allowlist — a
 *                     caching proxy or plugin must not be able to make us
 *                     render something RackMap forbids)
 *   isTextMime()      text family rendered read-only in a <pre>
 *   CATEGORY_LABEL_KEY stable i18n badge keys for the gallery
 *
 * The API's stored/VfsEntry mimeType has already been sanitised by
 * guessMimeType (html/svg/xml → application/octet-stream), so a LIVE
 * image/svg+xml mime here can only come from our own scan-backed preview
 * response — which is exactly where the svg branch belongs.
 */
import { kindOf } from "./kinds";
import type { FileKind } from "./kinds";

export type LightboxKind = "none" | "image" | "svg" | "video" | "audio" | "pdf" | "text" | "fallback";

/** Gallery badge label key per kind (i18n: files.kind.* in all four locales). */
export const CATEGORY_LABEL_KEY: Record<string, string> = {
  image: "files.kind.image",
  video: "files.kind.video",
  audio: "files.kind.audio",
  pdf: "files.kind.pdf",
  text: "files.kind.text",
  code: "files.kind.text",
  sheet: "files.kind.sheet",
  doc: "files.kind.presentations",
  archive: "files.kind.archive",
  dir: "files.kind.other",
  binary: "files.kind.other",
};

/**
 * What the lightbox renders. `mime` is the CONTENT TYPE FROM THE PREVIEW
 * RESPONSE (post-scan, post-allowlist; pass null before fetching) — not
 * entry.mimeType — because the bytes won the sniffing argument server-side.
 */
/**
 * Client-side mirror of the API's `NEVER_INLINE_EXTS` / refused mime family.
 * The API already answers 415 for these, so this branch is reached only if a
 * cached or proxied response carries one anyway: the lightbox then shows the
 * download card instead of trusting the content type. Source text for these
 * files belongs in fm-edit's editor (escaped by construction); a preview slot
 * must never become the place where "did I escape this?" is load-bearing.
 */
const NEVER_INLINE_EXT = new Set(["html", "htm", "xhtml", "xml"]);
const NEVER_INLINE_MIME = new Set(["text/html", "application/xhtml+xml", "text/xml", "application/xml"]);

export function isNeverInline(name: string, mime: string | null): boolean {
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  if (name.includes(".") && NEVER_INLINE_EXT.has(ext)) return true;
  return NEVER_INLINE_MIME.has((mime ?? "").split(";")[0].trim().toLowerCase());
}

export function lightboxKindOf(mime: string | null, name: string): LightboxKind {
  const m = (mime ?? "").split(";")[0].trim().toLowerCase();
  // only ever true for our own scanned, CSP-sandboxed response
  if (m === "image/svg+xml" && mime !== null) return "svg";
  if (isNeverInline(name, mime)) return "fallback";
  const k = kindOf(name, mime).kind;
  if (k === "image") return "image";
  if (k === "video") return "video";
  if (k === "audio") return "audio";
  if (k === "pdf") return "pdf";
  if (k === "text" || k === "code") return "text";
  if (k === "dir") return "none";
  return "fallback";
}

/** Extension-only classification before any fetch (gallery badges, openability). */
export function entryKind(name: string, mimeType: string | null): FileKind {
  return kindOf(name, mimeType).kind;
}

/** Blob types our media elements accept — the mirror of the API's INLINE_MIMES. */
const DIRECT_SRC_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/tiff",
  "image/x-icon",
  "image/svg+xml", // mounted via <img> ONLY (see lightbox.tsx header)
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
]);

export function isDirectSrcMime(mime: string): boolean {
  return DIRECT_SRC_MIME.has(mime.split(";")[0].trim().toLowerCase());
}

/** Text family the lightbox may render inside a <pre> (string, never HTML). */
export function isTextMime(mime: string): boolean {
  const m = mime.split(";")[0].trim().toLowerCase();
  return m.startsWith("text/") || m === "application/json" || m === "application/yaml" || m === "application/x-yaml";
}

/** Max text lines the lightbox mounts (a 6 MB log in a <pre> freezes the tab). */
export const LIGHTBOX_TEXT_MAX_LINES = 2000;

/**
 * Seeking support by root kind. Every backend fm-view ships today advertises
 * ranges (sftp reads with offsets; local fs; s3), but the lightbox asks THIS
 * function rather than hardcoding, so a future backend without ranges only
 * edits this line — the UI copy ("seeking unavailable on this backend") already
 * ships in all four locales.
 */
export function rootAdvertisesRanges(_kind: "local" | "s3" | "ssh"): boolean {
  return true;
}
