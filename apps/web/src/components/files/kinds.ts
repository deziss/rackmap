/**
 * File-kind classification for the browser — and, by import, for the wave-2
 * viewer/editor ("can I open this, and with what"). Pure and unit-tested:
 * no React, no api imports; the wave-2 slices depend on exactly this contract:
 *
 *   kindOf(name, mimeType) -> { kind, previewable, editable }
 *
 * Safety inheritance (do not re-litigate here): the API's guessMimeType() has
 * ALREADY downgraded text/html, xhtml, svg and xml to application/octet-stream
 * on every entry, so what arrives here is safe to TALK ABOUT but a still-live
 * `image/svg+xml` / `text/html` mime can only have come from a metadata sniff
 * path — those are treated as untrusted and never previewable. SVG is not
 * previewable even with a clean-looking mime: same-origin SVG can execute when
 * any proxy in front of RackMap ever drops our CSP header. Extension decides
 * the icon/editor family; it never re-enables a rejected preview.
 */

export type FileKind =
  | "dir"
  | "text"
  | "code"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "archive"
  | "sheet"
  | "doc"
  | "binary";

export interface KindInfo {
  kind: FileKind;
  /** May the UI render a PREVIEW of the bytes at all (wave 2; always inside CSP sandbox). */
  previewable: boolean;
  /** Should the wave-2 text editor offer this file (subject to size caps). */
  editable: boolean;
}

const TEXT = new Set(["txt", "md", "markdown", "rst", "log", "csv", "tsv", "ini", "cfg", "conf", "env", "properties", "json", "jsonc", "yaml", "yml", "toml"]);
const CODE = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cc", "cpp", "hpp",
  "cs", "swift", "sh", "bash", "zsh", "fish", "ps1", "pl", "php", "lua", "r", "tf", "hcl", "diff", "patch",
  // text dialects the sanitiser delivered as octet-stream — safe as plaintext:
  "xml", "html", "htm", "css", "scss", "sql", "graphql",
]);
const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "tiff"]);
const VIDEO = new Set(["mp4", "webm", "mkv", "mov", "avi", "ogv"]);
const AUDIO = new Set(["mp3", "flac", "ogg", "oga", "wav", "m4a", "aac", "opus"]);
const ARCHIVE = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "jar", "war", "iso"]);
const SHEET = new Set(["xlsx", "xls", "ods", "numbers"]);
const DOC = new Set(["doc", "docx", "odt", "rtf", "pages", "epub"]);

function extOf(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** The never-previewable set regardless of mime (see header comment). */
const NEVER_PREVIEW = new Set(["svg", "html", "htm", "xhtml"]);

export function kindOf(name: string, mimeType: string | null): KindInfo {
  const ext = extOf(name ?? "");
  const mt = (mimeType ?? "").toLowerCase();

  if (mt === "inode/directory") return { kind: "dir", previewable: false, editable: false };
  if (NEVER_PREVIEW.has(ext) || mt === "image/svg+xml" || mt.startsWith("text/html")) {
    // Editable as SOURCE TEXT only (escaped), never rendered. svg excluded even
    // there: a crafted SVG opened in a new tab is a phishing surface, and the
    // editor wave must not be tempted to "just show it".
    const asCode = ext === "html" || ext === "htm";
    return { kind: asCode ? "code" : "binary", previewable: false, editable: asCode };
  }
  if (IMAGE.has(ext) || mt.startsWith("image/")) return { kind: "image", previewable: true, editable: false };
  if (VIDEO.has(ext) || mt.startsWith("video/")) return { kind: "video", previewable: false, editable: false };
  if (AUDIO.has(ext) || mt.startsWith("audio/")) return { kind: "audio", previewable: false, editable: false };
  if (ext === "pdf" || mt === "application/pdf") return { kind: "pdf", previewable: false, editable: false };
  if (ARCHIVE.has(ext) || mt === "application/zip" || mt === "application/gzip" || mt === "application/x-tar")
    return { kind: "archive", previewable: false, editable: false };
  if (SHEET.has(ext)) return { kind: "sheet", previewable: false, editable: false };
  if (DOC.has(ext)) return { kind: "doc", previewable: false, editable: false };
  if (CODE.has(ext)) return { kind: "code", previewable: true, editable: true };
  if (TEXT.has(ext)) return { kind: "text", previewable: true, editable: true };
  if (mt.startsWith("text/")) return { kind: "text", previewable: true, editable: true };
  return { kind: "binary", previewable: false, editable: false };
}
