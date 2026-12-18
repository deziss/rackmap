/**
 * T5-FM-OPS — pure decision logic for the mutation dialogs.
 *
 * Everything the toolbar/dialogs must DECIDE lives here so it is testable
 * without a DOM (the repo's web vitest config is node-env by design — see
 * files-view.test.ts). JSX below the dialogs only renders what these return.
 *
 * The one rule worth reading twice is pasteDestination(): the API's copy/move
 * take the RESULTING path (`to`), like a rename, not a parent directory. The
 * UI speaks "these entries land IN that folder", so the join happens here —
 * and the dialog must show the result, never hide it (brief §3).
 */
import type { VfsEntry } from "@/lib/files-api";

export type MutateDialogKind =
  | "mkdir"
  | "rename"
  | "delete"
  | "copy"
  | "cut"
  | "move"
  /** Paste runs copy or move per clipboard entry — same result surface. */
  | "paste"
  | "compress"
  | "extract"
  | "upload";

export interface SelectionSummary {
  count: number;
  files: number;
  dirs: number;
  /** Sum of known sizes. Null when ANY dir is in the selection: listing a
   *  whole tree to price a delete is exactly the request the UI must not make
   *  synchronously (s3 prefix, ssh listing quota). */
  bytes: number | null;
  /** A symlink only appears on file rows; deleting one deletes no target, but
   *  the dialog must count it so "4 entries" matches the tickboxes. */
  links: number;
  /** Selection contains something whose size is unknown (dirs, s3 virtual). */
  unknownSize: boolean;
}

export function summarizeSelection(paths: string[], entriesById: Map<string, VfsEntry>): SelectionSummary {
  let files = 0;
  let dirs = 0;
  let links = 0;
  let bytes = 0;
  let unknownSize = false;
  for (const p of paths) {
    const e = entriesById.get(p);
    if (!e) continue; // a stale selection (entry vanished since the tick) is still COUNTED (count = paths.length) but sizes nothing
    if (e.type === "dir") {
      dirs += 1;
      unknownSize = true;
    } else {
      files += 1;
      if (e.symlink) links += 1;
      if (e.bytes == null) unknownSize = true;
      else bytes += e.bytes;
    }
  }
  return { count: paths.length, files, dirs, links, bytes: unknownSize ? null : bytes, unknownSize };
}

/** What delete will actually hit: any directory needs the recursive flag. */
export function deleteNeedsRecursive(paths: string[], entriesById: Map<string, VfsEntry>): boolean {
  return paths.some((p) => entriesById.get(p)?.type === "dir");
}

/** Join the browser's cwd with an entry name — the paste/copy-to destination. */
export function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

export interface PasteTarget {
  from: string;
  to: string;
  /** True when `to` already exists → the API refuses unless overwrite. */
  clash: boolean;
}

/**
 * Where each clipboard entry LANDS when pasted into `dir`. A trailing slash in
 * the typed target is stripped: users mean the folder, and the API's `to` is
 * the resulting path, so "proj/" would otherwise clone a path separator into
 * every destination name.
 */
export function pasteDestinations(
  clipboard: { paths: string[] },
  dir: string,
  existing: Set<string>,
): PasteTarget[] {
  const base = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  return clipboard.paths.map((from) => {
    const name = from.includes("/") ? from.slice(from.lastIndexOf("/") + 1) : from;
    const to = joinPath(base, name);
    return { from, to, clash: existing.has(to) };
  });
}

/* ── clipboard ─────────────────────────────────────────────────────────── */

export interface Clipboard {
  mode: "copy" | "cut";
  rootSlug: string;
  paths: string[];
}

/** Cut survives navigation but never roots: pasting s3 keys into a local root
 *  would be a per-entry 404 parade. The UI clears cut state on root change. */
export function clipboardUsable(cb: Clipboard | null, rootSlug: string): boolean {
  return cb !== null && cb.rootSlug === rootSlug && cb.paths.length > 0;
}

/* ── per-item results ──────────────────────────────────────────────────── */

export interface ItemResultLike {
  op: string;
  ok: boolean;
  path: string;
  error?: { code: string; message: string };
  atomic?: boolean;
  partial?: boolean;
}

export interface BatchSummary {
  ok: number;
  failed: number;
  /** Non-atomic successes (s3 prefix ops) — the dialog says so out loud. */
  nonAtomic: number;
  partial: number;
  total: number;
}

export function summarizeResults(results: ItemResultLike[]): BatchSummary {
  let ok = 0;
  let failed = 0;
  let nonAtomic = 0;
  let partial = 0;
  for (const r of results) {
    if (r.ok) {
      ok += 1;
      if (r.atomic === false) nonAtomic += 1;
      if (r.partial) partial += 1;
    } else failed += 1;
  }
  return { ok, failed, nonAtomic, partial, total: results.length };
}

/**
 * The confirm dialog for destructive ops gates on the WORD, not an OK click
 * (brief: "one wrong Enter on /var is the incident"). Typed text must match
 * exactly, case- and space-sensitive; empty input never opens the button.
 */
export function typedConfirmOk(input: string, expected: string): boolean {
  const t = input.trim();
  return t.length > 0 && t === expected;
}

/* ── upload pre-check ──────────────────────────────────────────────────── */

export interface UploadPlanItem {
  name: string;
  size: number;
  /** Refuse client-side for the SAME reasons the API does, before wasting a
   *  request: names must survive sanitising unchanged. */
  accept: boolean;
  reason: "empty_name" | "too_large" | "total_exceeded" | null;
}

/**
 * Mirror of the server rules that are cheap to check early: leaf-only name,
 * no percent sequences, no dot names, per-file and running-total caps. The
 * server remains the authority; this only stops a 5 GB drag before the byte
 * pump starts. (KEEP-IN-STEP: mutate.routes.ts safeUploadName + the cap math.)
 */
export function planUpload(files: { name: string; size: number }[], maxBytes: number): UploadPlanItem[] {
  let total = 0;
  return files.map((f) => {
    const leaf = f.name.split(/[\\/]/).pop() ?? "";
    if (leaf === "" || leaf === "." || leaf === ".." || /%[0-9a-fA-F]{2}/.test(leaf)) {
      return { name: f.name, size: f.size, accept: false, reason: "empty_name" as const };
    }
    if (f.size > maxBytes) {
      return { name: f.name, size: f.size, accept: false, reason: "too_large" as const };
    }
    if (total + f.size > maxBytes) {
      return { name: f.name, size: f.size, accept: false, reason: "total_exceeded" as const };
    }
    total += f.size;
    return { name: f.name, size: f.size, accept: true, reason: null };
  });
}

/* ── archive naming ────────────────────────────────────────────────────── */

export const ARCHIVE_FORMAT_CHOICES = ["tar.gz", "tar", "zip", "tar.zst"] as const;
export type ArchiveChoice = (typeof ARCHIVE_FORMAT_CHOICES)[number];

/** Format suggested by the typed dest name; matches the API's own rule
 *  (formatFromName(dest) ?? tar.gz) so the chip shows what WILL happen. */
export function guessArchiveFormat(dest: string): ArchiveChoice {
  const lower = dest.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar.zst") || lower.endsWith(".tzst")) return "tar.zst";
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar")) return "tar";
  return "tar.gz";
}

/** A sensible default dest for a compress action: single-entry basenames win,
 *  otherwise the cwd name or `archive`. */
export function defaultArchiveName(paths: string[], dir: string): string {
  if (paths.length === 1) {
    const p = paths[0]!;
    const base = p.includes("/") ? p.slice(p.lastIndexOf("/") + 1) : p;
    return `${base}.tar.gz`;
  }
  const cwdName = dir.includes("/") ? dir.slice(dir.lastIndexOf("/") + 1) : dir;
  return `${cwdName || "archive"}.tar.gz`;
}

/** Where extract writes: next to the archive, named after it minus the
 *  container suffix (strip the double suffix for .tar.gz/.tar.zst). */
export function defaultExtractDir(archivePath: string): string {
  const base = archivePath.includes("/") ? archivePath.slice(archivePath.lastIndexOf("/") + 1) : archivePath;
  const stem = base
    .toLowerCase()
    .endsWith(".tar.gz") || base.toLowerCase().endsWith(".tar.zst")
    ? base.slice(0, base.lastIndexOf("."))
    : base.replace(/\.[^.]+$/, "");
  return stem || "extracted";
}
