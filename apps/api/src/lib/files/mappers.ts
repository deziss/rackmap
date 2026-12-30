import type { VfsEntry, VfsPosix } from "./types.js";
import { joinRel } from "./paths.js";

/**
 * Pure mapping helpers for the Files VFS (no I/O, no env — everything here is
 * unit-testable with canned structures, which is why `ssh2`'s `Stats` objects
 * and S3 listing rows are mapped here rather than inside an adapter).
 *
 * ── `guessMimeType` and the safety of the announced type ──────────────────
 * The download route proxies bytes from a root an operator registered and sets
 * `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff`, so the
 * type we announce IS part of the safety boundary. Anything that could execute
 * or script in the viewer's original context is deliberately downgraded to
 * `application/octet-stream` — including `text/html` and `image/svg+xml` (a
 * same-origin SVG can carry script; `nosniff` stops sniffing, not a truthful
 * type). Everything we do announce is a type the list view, the lightbox or the
 * editor legitimately needs (`image/png`, `video/mp4`, `text/plain`,
 * `application/pdf`, …).
 *
 * ── Unicode (RESEARCH §2) ────────────────────────────────────────────────
 * `entryFromFile`/`entryFromDir` take the backend's RAW name: control characters
 * are replaced (they would poison a `Content-Disposition` and a terminal), the
 * raw bytes go to `utf8Name`, and the NFC form becomes `name` plus every `path`.
 */

const MIME_EXACT: Record<string, string> = {
  ".aac": "audio/aac",
  ".avif": "image/avif",
  ".avi": "video/x-msvideo",
  ".awk": "text/plain",
  ".sh": "text/plain",
  ".bash": "text/plain",
  ".zsh": "text/plain",
  ".bat": "text/plain",
  ".cmd": "text/plain",
  ".wasm": "application/octet-stream",
  ".bmp": "image/bmp",
  ".conf": "text/plain",
  ".cpp": "text/plain",
  ".cs": "text/plain",
  ".css": "text/plain",
  ".csv": "text/csv",
  ".dart": "text/plain",
  ".dicom": "application/dicom",
  ".diff": "text/plain",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".env": "text/plain",
  ".eps": "application/postscript",
  ".flac": "audio/flac",
  ".flv": "video/x-flv",
  ".gif": "image/gif",
  ".go": "text/plain",
  ".gz": "application/gzip",
  ".h": "text/plain",
  ".hs": "text/plain",
  ".ini": "text/plain",
  ".ipynb": "application/json",
  ".java": "text/plain",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".jsonl": "application/ndjson",
  ".log": "text/plain",
  ".m4a": "audio/mp4",
  ".md": "text/plain",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".php": "text/plain",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ps": "application/postscript",
  ".ps1": "text/plain",
  ".py": "text/plain",
  ".rb": "text/plain",
  ".rs": "text/plain",
  ".rtf": "application/rtf",
  ".scss": "text/plain",
  ".service": "text/plain",
  ".crontab": "text/plain",
  ".sql": "text/plain",
  ".svg": "image/svg+xml",
  ".swift": "text/plain",
  ".tar": "application/x-tar",
  ".toml": "text/plain",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
  ".zip": "application/zip",
};

/** Types a browser may render or script in our origin — never announced. */
const DANGEROUS_TO_DISPLAY = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
]);

/** Two-part archive suffixes, checked before the single-extension table. */
const MIME_COMPOUND: Array<[string, string]> = [
  [".tar.gz", "application/gzip"],
  [".tgz", "application/gzip"],
  [".tar.bz2", "application/x-bzip2"],
  [".tar.xz", "application/x-xz"],
  [".tar.zst", "application/zstd"],
];

/** What we tell a browser. Safe by construction (see header comment). */
export function guessMimeType(fileName: string): string {
  const sniffed = sniffMimeType(fileName);
  return DANGEROUS_TO_DISPLAY.has(sniffed) ? "application/octet-stream" : sniffed;
}

/**
 * What we think a file IS, for list-view badges and the lightbox's routing
 * decision. Kept SEPARATE from `guessMimeType` so "what we announce" and "what
 * we believe" cannot silently drift; an .svg is `image/svg+xml` here and
 * `application/octet-stream` on the wire, and the UI must render it inside a
 * sandboxed frame or as a download, never as an inline `<img src>` from our origin.
 */
export function sniffMimeType(fileName: string): string {
  const lower = fileName.toLowerCase();
  for (const [needle, mime] of MIME_COMPOUND) {
    if (lower.endsWith(needle)) return mime;
  }
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  return (ext ? MIME_EXACT[ext] : undefined) ?? "application/octet-stream";
}

/** Extension-less names that are always text and safe to open in the editor. */
const TEXT_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "readme",
  "license",
  "changelog",
  "gemfile",
  "rakefile",
  "justfile",
  ".bashrc",
  ".zshrc",
  ".profile",
  ".gitignore",
]);

export function guessIsPlainText(fileName: string, mimeType: string | null): boolean {
  if (mimeType === null || mimeType === "application/octet-stream") {
    return TEXT_BASENAMES.has(fileName.toLowerCase());
  }
  if (mimeType.startsWith("text/")) return true;
  return mimeType === "application/json" || mimeType === "application/ndjson";
}

/** Replace control characters a backend reported in a name (headers/terminals). */
function sanitiseName(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "\u2022");
}

/** Mode/ownership of a listing entry. `names` come from the backend when it knows them. */
export function posixOf(mode: number, uid: number, gid: number, names?: { owner: string; group: string } | null): VfsPosix {
  return {
    mode: (mode & 0o7777).toString(8).padStart(4, "0"),
    uid,
    gid,
    owner: names?.owner ?? null,
    group: names?.group ?? null,
  };
}

/**
 * Owner and group names from an sftp `longname` ("-rw-r--r--    1 root     adm  …").
 * sftp attributes carry only ids; OpenSSH's `ls -l` style line has the names. The
 * draft does not fix the format, so anything unexpected yields null.
 */
export function namesFromLongname(longname: string | undefined): { owner: string; group: string } | null {
  const m = /^[a-zA-Z-][rwxsStT-]{9}[+.@]?\s+[\d?]+\s+(\S+)\s+(\S+)\s+\d/.exec(longname ?? "");
  if (!m || /^\d+$/.test(m[1]!)) return null;
  return { owner: m[1]!, group: m[2]! };
}

export interface EntryFileOptions {
  etag?: string | null;
  symlink?: boolean;
  symlinkTarget?: string | null;
  /** True to store the believed type rather than the announceable one. */
  sniff?: boolean;
}

export function entryFromFile(
  dirRel: string,
  rawName: string,
  sizeBytes: number | null,
  mtimeMs: number | null,
  opts: EntryFileOptions = {},
): VfsEntry {
  const utf8Name = sanitiseName(rawName);
  const name = utf8Name.normalize("NFC");
  return {
    path: joinRel(dirRel, name),
    utf8Name,
    name,
    type: "file",
    virtualDir: false,
    bytes: sizeBytes,
    mtime: mtimeMs === null || !Number.isFinite(mtimeMs) ? null : new Date(mtimeMs).toISOString(),
    etag: opts.etag ?? null,
    symlink: opts.symlink ?? false,
    symlinkTarget: opts.symlinkTarget ?? null,
    mimeType: opts.sniff === true ? sniffMimeType(name) : guessMimeType(name),
  };
}

/** A real directory (local/ssh). */
export function entryFromDir(dirRel: string, rawName: string, mtimeMs: number | null): VfsEntry {
  const utf8Name = sanitiseName(rawName);
  const name = utf8Name.normalize("NFC");
  return {
    path: joinRel(dirRel, name),
    utf8Name,
    name,
    type: "dir",
    virtualDir: false,
    bytes: 0,
    mtime: mtimeMs === null || !Number.isFinite(mtimeMs) ? null : new Date(mtimeMs).toISOString(),
    etag: null,
    symlink: false,
    symlinkTarget: null,
    mimeType: null,
  };
}

/**
 * A SYNTHESIZED prefix (s3 only). `bytes: null` / `mtime: null` are load-bearing:
 * S3 reports neither for a `CommonPrefixes` entry, so we say "unknown" instead of
 * fabricating "0 bytes, just now" (RESEARCH §9). Such an entry cannot be renamed,
 * emptied, or restored onto; `virtualDir: true` is how every layer knows.
 */
export function entryFromCommonPrefix(dirRel: string, rawName: string): VfsEntry {
  const utf8Name = sanitiseName(rawName);
  const name = utf8Name.normalize("NFC");
  return {
    path: joinRel(dirRel, name),
    utf8Name,
    name,
    type: "dir",
    virtualDir: true,
    bytes: null,
    mtime: null,
    etag: null,
    symlink: false,
    symlinkTarget: null,
    mimeType: null,
  };
}

/** The one sort order every adapter uses: dirs first, then name (numeric, base). */
export function sortEntries(entries: VfsEntry[]): VfsEntry[] {
  return entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" });
  });
}

export function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}
