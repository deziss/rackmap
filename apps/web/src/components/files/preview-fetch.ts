/**
 * fm-view — inline-preview plumbing shared by gallery + lightbox.
 *
 * The API side is the security boundary (magic-byte sniffing, inline MIME
 * allowlist, sandbox/CSP headers, Range, 413-with-download body); this module
 * only fetches results and turns failures into data the UI can render. The
 * client-side double-check (`isDirectSrcMime`, media-kinds.ts) exists so
 * neither the server, a caching proxy, nor a browser plugin can hand a media
 * element a content type RackMap never allows inline.
 */
import { isTextMime } from "./media-kinds";

/** Longest text preview we mount (the API caps first — this is only a backstop). */
export const MAX_PREVIEW_TEXT_CHARS = 512 * 1024;

export interface PreviewBlobOk {
  ok: true;
  blobUrl: string;
  contentType: string;
}
export interface PreviewBlobFail {
  ok: false;
  status: number;
  code: string;
  message: string;
  download: string;
  /** 413 only: the byte cap that was exceeded. */
  maxBytes?: number;
}
export type PreviewBlobResult = PreviewBlobOk | PreviewBlobFail;

/** Kept local so this module has no dependency on lib/api (test-env friendliness). */
export function browsePreviewUrl(ident: string, path: string): string {
  return `/api/v1/files/r/${encodeURIComponent(ident)}/preview?path=${encodeURIComponent(path)}`;
}

const downloadFor = (ident: string, p: string) =>
  `/api/v1/files/r/${encodeURIComponent(ident)}/download?path=${encodeURIComponent(p)}`;

/**
 * Fetch a preview as an object URL (for media elements). Never throws except
 * on AbortError; every HTTP failure becomes a typed failure the lightbox
 * renders as a real state ("too large — download" / "refused" / retry).
 * Callers own the returned object URL and MUST `URL.revokeObjectURL` it.
 */
export async function fetchPreview(ident: string, path: string, signal?: AbortSignal): Promise<PreviewBlobResult> {
  const res = await fetch(browsePreviewUrl(ident, path), { credentials: "same-origin", signal });
  if (res.ok) {
    const contentType = res.headers.get("Content-Type") ?? "application/octet-stream";
    const buf = await res.arrayBuffer();
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const blob = new Blob([buf], { type: contentType });
    return { ok: true, blobUrl: URL.createObjectURL(blob), contentType };
  }
  let code = `HTTP_${res.status}`;
  let message = res.statusText || "preview failed";
  let maxBytes: number | undefined;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string; maxBytes?: number } };
    if (body?.error?.code) code = body.error.code;
    if (body?.error?.message) message = body.error.message;
    if (typeof body?.error?.maxBytes === "number") maxBytes = body.error.maxBytes;
  } catch {
    /* non-JSON error body — keep the status-derived values */
  }
  return { ok: false, status: res.status, code, message, download: downloadFor(ident, path), ...(maxBytes != null ? { maxBytes } : {}) };
}

/** Text preview as a plain string (rendered inside a <pre> — never as HTML). */
export async function fetchPreviewText(
  ident: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ text: string; contentType: string } | null> {
  const res = await fetch(browsePreviewUrl(ident, path), { credentials: "same-origin", signal });
  if (!res.ok) return null;
  const contentType = res.headers.get("Content-Type") ?? "text/plain";
  if (!isTextMime(contentType)) return null;
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let text = "";
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    text += decoder.decode(value, { stream: true });
    if (text.length > MAX_PREVIEW_TEXT_CHARS) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  if (!truncated) text += decoder.decode();
  return { text: text.slice(0, MAX_PREVIEW_TEXT_CHARS), contentType };
}
