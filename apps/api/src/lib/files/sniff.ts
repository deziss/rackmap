/**
 * T5 `files` (fm-view) — magic-byte type sniffing.
 *
 * A preview response is the ONE place RackMap returns bytes with
 * `Content-Disposition: inline`, so the type is derived from the bytes
 * themselves, never from a client header, a stored column or the file name
 * alone (the extension is only ever a cross-check). Anything unrecognised is
 * `application/octet-stream`, which the route refuses to inline.
 *
 * Signatures: https://en.wikipedia.org/wiki/List_of_file_signatures plus the
 * ISO/IEC 14481/14496 container rules (ISO BMFF: ftyp at offset 4; Matroska:
 * EBML v1 at offset 0; PDF: `%PDF-` in the FIRST kB; text: no NUL byte in the
 * probed window — the same "binary means no preview as text" rule the editor
 * uses, RESEARCH §4).
 *
 * This module has no I/O: route and tests feed it the head buffer.
 */

/** Bytes read before sniffing (route cap — the full file is never buffered). */
export const MEDIA_SNIFF_PROBE_BYTES = 8192;

interface Signature {
  mime: string;
  magic: number[];
  /** Byte offset of the magic (default 0). */
  at?: number;
  /** True when `magic` is a pattern with wildcards. */
  mask?: number[];
  /** Extra predicate over the head (e.g. `..ftyp` brand list for ISO BMFF). */
  check?: (head: Uint8Array) => boolean;
}

const ascii = (s: string) => [...s].map((ch) => ch.codePointAt(0) as number);

/**
 * Brands of the ISO BMFF family that really are MP4. Deliberately narrow:
 * `avif`, `M4A ` and `qt  ` are separate entries further down and MUST NOT be
 * claimed here, or a photo would be announced as `video/mp4` and a browser
 * would refuse to render it (see the header of this file: an announced type is
 * a promise, not a guess).
 */
const brandAllowed = (head: Uint8Array) => {
  const brand = String.fromCharCode(...head.slice(8, 12));
  if (brand === "isom" || brand === "iso2" || brand === "dash") return true;
  return brand.startsWith("mp4") || brand.startsWith("M4V") || brand === "msf1" || brand === "f4v ";
};

const SIGNATURES: Signature[] = [
  { mime: "image/png", magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  {
    mime: "image/gif",
    magic: [0x47, 0x49, 0x46, 0x38],
    mask: [0xff, 0xff, 0xff, 0xff],
    // "GIF87a" / "GIF89a": magic covers "GIF8", so byte 4 is 7|9 and byte 5 is 'a'.
    check: (h) => h.length >= 6 && (h[4] === 0x37 || h[4] === 0x39) && h[5] === 0x61,
  },
  { mime: "video/webm", magic: [0x1a, 0x45, 0xdf, 0xa3] },
  { mime: "audio/ogg", magic: ascii("OggS") },
  { mime: "audio/flac", magic: ascii("fLaC") },
  {
    mime: "audio/mpeg",
    magic: [0x49, 0x44, 0x33], // "ID3"
    check: (h) => h[3] !== 0xff,
  },
  {
    // MPEG frame sync: 11 set bits, then a sane version/layer combination.
    mime: "audio/mpeg",
    magic: [0xff, 0xe0],
    mask: [0xff, 0xe0],
    check: (h) => h.length > 1 && (h[1]! & 0x18) !== 0 && (h[1]! & 0x06) !== 0,
  },
  { mime: "audio/aac", magic: [0xff, 0xf1], mask: [0xff, 0xf9] },
  { mime: "audio/aac", magic: [0xff, 0xf9], mask: [0xff, 0xf9] },
  { mime: "audio/x-aiff", magic: ascii("FORM"), check: (h) => String.fromCharCode(...h.slice(8, 12)) === "AIFF" },
  { mime: "audio/x-aiff", magic: ascii("FORM"), check: (h) => String.fromCharCode(...h.slice(8, 12)) === "AIFC" },
  { mime: "audio/x-wav", magic: ascii("RIFF"), check: (h) => String.fromCharCode(...h.slice(8, 12)) === "WAVE" },
  {
    // AVI containers usually carry mp3/wav streams we could decode, but we
    // cannot tell which without parsing — refuse inline rather than guess.
    mime: "application/octet-stream",
    magic: ascii("RIFF"),
    check: (h) => String.fromCharCode(...h.slice(8, 12)) === "AVI ",
  },
  { mime: "image/bmp", magic: ascii("BM") },
  { mime: "image/tiff", magic: [0x49, 0x49, 0x2a, 0x00], check: (h) => h.length > 3 },
  { mime: "image/tiff", magic: [0x4d, 0x4d, 0x00, 0x2a], check: (h) => h.length > 3 },
  { mime: "image/x-icon", magic: [0x00, 0x00, 0x01, 0x00] },
  { mime: "image/avif", magic: ascii("ftyp"), at: 4, check: (h) => ["avif", "avis"].includes(String.fromCharCode(...h.slice(8, 12))) },
  { mime: "image/heif", magic: ascii("ftyp"), at: 4, check: (h) => ["heic", "heix", "mif1"].includes(String.fromCharCode(...h.slice(8, 12))) },
  {
    mime: "video/mp4",
    magic: ascii("ftyp"),
    at: 4,
    check: brandAllowed,
  },
  { mime: "video/quicktime", magic: ascii("ftyp"), at: 4, check: (h) => String.fromCharCode(...h.slice(8, 12)) === "qt  " },
  { mime: "audio/mp4", magic: ascii("ftyp"), at: 4, check: (h) => String.fromCharCode(...h.slice(8, 12)) === "M4A " },
  { mime: "application/pdf", magic: ascii("%PDF-") },
  { mime: "application/zip", magic: ascii("PK\x03\x04") },
  { mime: "application/gzip", magic: [0x1f, 0x8b] },
  { mime: "application/x-tar", magic: ascii("ustar"), at: 257 },
  { mime: "application/x-zstd", magic: [0x28, 0xb5, 0x2f, 0xfd] },
];

/**
 * Best-effort media type from magic bytes. Only types RackMap is willing to
 * name are reported; everything unrecognised (including recognised-but-not
 * previewable containers such as AVI) comes back as `application/octet-stream`
 * or the honest container type for the ATTACHMENT path.
 */
export function sniffMediaType(head: Uint8Array): string | null {
  if (head.length === 0) return null;
  for (const sig of SIGNATURES) {
    const at = sig.at ?? 0;
    if (head.length < at + sig.magic.length) continue;
    let ok = true;
    for (let i = 0; i < sig.magic.length; i++) {
      const m = sig.mask?.[i] ?? 0xff;
      if (((head[at + i] ?? 0) & m) !== ((sig.magic[i] ?? 0) & m)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (sig.check && !sig.check(head)) continue;
    return sig.mime;
  }
  // PDF per RFC 8118: the header must appear within the first 1024 bytes
  // (leading junk is legal before it).
  const window = head.subarray(0, Math.min(head.length, 1024));
  const text = String.fromCharCode(...window);
  const pct = text.indexOf("%PDF-");
  if (pct !== -1 && !/[\u0000-\u0008\u000e-\u001f\u007f]/.test(text.slice(0, pct))) return "application/pdf";
  return null;
}

/** True when the head looks like UTF-8-ish text: no NUL/control noise in the probed window. */
export function sniffLooksTextual(head: Uint8Array): boolean {
  if (head.length === 0) return true; // empty files preview as empty text
  const window = head.subarray(0, Math.min(head.length, 512));
  for (const b of window) {
    if (b === 0) return false;
    if (b === 0x1b) return false; // escape sequences: terminal escapes in a "text" file are a hostilesignal
    if (b < 0x09 || (b > 0x0d && b < 0x20)) return false;
  }
  // Must decode as UTF-8 (fatal): mojibake in a <pre> is a lie about the file.
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head);
    return true;
  } catch {
    return false;
  }
}

export interface SvgScan {
  clean: boolean;
  reasons: string[];
}

const SAFE_SVG_MIME_P = /^image\/svg\+xml(;?.*)?$/i;

/**
 * Static scan of a decoded SVG document for anything that can script or
 * exfiltrate (RESEARCH: SVG is a real XSS vector — `<script>`, `on*`,
 * `foreignObject`, animation/fetch primitives, DOCTYPE entities, remote
 * `xlink:href`). A scan can never be airtight, which is why the route ALSO
 * serves SVG only under `Content-Security-Policy: default-src 'none';
 * sandbox` and the web layer only ever mounts it as an `<img>` (never
 * `dangerouslySetInnerHTML`, never `<object>`). Defence in depth, honestly
 * documented.
 */
export function scanSvgDocument(text: string): SvgScan {
  const reasons: string[] = [];
  if (/<script/i.test(text)) reasons.push("script element");
  if (/\son[a-z]+\s*=/i.test(text)) reasons.push("inline event handler");
  if (/<foreignObject/i.test(text)) reasons.push("foreignObject");
  if (/<iframe|<embed|<applet/i.test(text)) reasons.push("nested browsing context");
  if (/<!DOCTYPE/i.test(text)) reasons.push("DTD (entity risk)");
  if (/javascript\s*:/i.test(text)) reasons.push("javascript: url");
  if (/\b xlink:href\s*=/i.test(text) || /(^|[\s"'])href\s*=\s*["']?(?:https?:|\/\/|data:(?!image\/))/i.test(text))
    reasons.push("remote reference");
  // SMIL animation loading + the fetch primitives SVG ships for web fonts.
  if (/<set\s|values\s*=\s*["']\s*url|url\(\s*["']?https?:|<font/i.test(text)) reasons.push("remote resource");
  return { clean: reasons.length === 0, reasons };
}

/** True for `image/svg+xml` (optionally with parameters). */
export function isSvgMime(mime: string | null | undefined): boolean {
  return !!mime && SAFE_SVG_MIME_P.test(mime);
}
