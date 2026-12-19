/**
 * fm-search — URL ⇄ search-draft codec (pure, no React; the repo's *-core.ts
 * rule: every decision a toolbar renders lives in an importable module).
 *
 * The file browser's location and search state live in the URL (/files?root=…
 * &dir=…&q=…&type=…): browser/mouse/keyboard back-forward then walks real
 * directory history, closing the editor cannot drop you at the root (the pane
 * unmounts, the URL does not), and a listing+filters link is shareable.
 *
 * Defaults are NEVER encoded into the URL — the codec emits an explicit
 * `undefined` for defaults, which TanStack Router drops from the query string,
 * so clearing a filter actually shrinks the URL again instead of leaving
 * `?type=any&sort=path` litter behind.
 */
import type { SearchResultEntry, VfsEntry } from "@/lib/files-api";

/**
 * The full /files URL contract (route validateSearch + this codec share it).
 * Everything the browser pane shows is encoded here so browser back/forward
 * walks real location history instead of leaving the page.
 */
export interface FilesSearch {
  root?: string;
  dir?: string;
  file?: string;
  /** contentType of ?file=, carried from the row that opened it (editor hint only). */
  mime?: string;
  q?: string;
  type?: "any" | "files" | "dirs";
  ext?: string;
  mod?: "24h" | "7d" | "30d";
  size?: "lt1mb" | "gt100mb";
  sort?: "path" | "name" | "size" | "mtime";
  /** "sub" = search inside the current dir; absent = search the whole root. */
  scope?: "sub";
}

/** Everything the filter controls hold, defaults spelled out. dir/scope stay
 *  in the URL itself (they are LOCATION, not filter). */
export interface SearchDraft {
  q: string;
  type: "any" | "files" | "dirs";
  ext: string;
  mod: "" | "24h" | "7d" | "30d";
  size: "" | "lt1mb" | "gt100mb";
  sort: "path" | "name" | "size" | "mtime";
  /** true = stay inside the current dir; false = the whole root. */
  scopeSub: boolean;
}

export const EMPTY_DRAFT: SearchDraft = { q: "", type: "any", ext: "", mod: "", size: "", sort: "path", scopeSub: false };

const MOD_MS: Record<Exclude<SearchDraft["mod"], "">, number> = {
  "24h": 24 * 3_600_000,
  "7d": 7 * 24 * 3_600_000,
  "30d": 30 * 24 * 3_600_000,
};
const MB = 1_048_576;

/** URL params → draft (defaults filled). Junk values were rejected upstream by validateSearch. */
export function draftFromParams(p: FilesSearch): SearchDraft {
  return {
    q: p.q ?? "",
    type: p.type ?? "any",
    ext: p.ext ?? "",
    mod: p.mod ?? "",
    size: p.size ?? "",
    sort: p.sort ?? "path",
    scopeSub: p.scope === "sub",
  };
}

/**
 * Draft → URL patch. EVERY owned key is present (undefined = "remove").
 * Merge over the previous params and the URL is exactly the draft — that is
 * what makes "clear" and root-switches leak-free.
 */
export function paramsFromDraft(d: SearchDraft): Partial<Omit<FilesSearch, "root" | "dir" | "file" | "mime">> {
  return {
    q: d.q.trim() !== "" ? d.q.trim() : undefined,
    type: d.type !== "any" ? d.type : undefined,
    ext: d.ext.trim() !== "" ? d.ext.trim() : undefined,
    mod: d.mod !== "" ? d.mod : undefined,
    size: d.size !== "" ? d.size : undefined,
    sort: d.sort !== "path" ? d.sort : undefined,
    scope: d.scopeSub ? "sub" : undefined,
  };
}

/** A draft is "active" when anything departs from EMPTY_DRAFT: the pane then shows search results instead of the plain directory listing. */
export function isSearchActive(d: SearchDraft): boolean {
  return d.q.trim() !== "" || d.type !== "any" || d.ext.trim() !== "" || d.mod !== "" || d.size !== "" || d.sort !== "path" || d.scopeSub;
}

/** How many filter controls (not the text input) depart from defaults — the Filters button badge + button-emphasis source. */
export function filterCount(d: SearchDraft): number {
  let n = 0;
  if (d.type !== "any") n++;
  if (d.ext.trim() !== "") n++;
  if (d.mod !== "") n++;
  if (d.size !== "") n++;
  if (d.sort !== "path") n++;
  return n;
}

export interface ServerSearchQuery {
  dir: string;
  q?: string;
  type?: string;
  ext?: string;
  minBytes?: number;
  maxBytes?: number;
  mtimeAfter?: string;
  hidden?: boolean;
  sort?: string;
}

/** Draft + browse context → the GET /r/:ident/search query (names match the server's zod schema). */
export function buildServerQuery(d: SearchDraft, dir: string, hidden: boolean, now: number = Date.now()): ServerSearchQuery {
  const q: ServerSearchQuery = { dir, sort: d.sort };
  const trimmed = d.q.trim();
  if (trimmed !== "") q.q = trimmed;
  if (d.type !== "any") q.type = d.type;
  if (d.ext.trim() !== "") q.ext = d.ext.trim();
  if (d.mod !== "") q.mtimeAfter = new Date(now - MOD_MS[d.mod]).toISOString();
  if (d.size === "lt1mb") q.maxBytes = MB;
  if (d.size === "gt100mb") q.minBytes = 100 * MB;
  if (hidden) q.hidden = true;
  return q;
}

/** The search DTO carries a strict subset of VfsEntry; fill the rest with honest nulls, never invented etags. */
export function toVfsEntry(r: SearchResultEntry): VfsEntry {
  return {
    path: r.path,
    utf8Name: r.name,
    name: r.name,
    type: r.type,
    virtualDir: r.virtualDir,
    bytes: r.bytes,
    mtime: r.mtime,
    etag: null,
    symlink: r.symlink,
    symlinkTarget: null,
    mimeType: r.mimeType,
  };
}

/** Parent directory of a root-relative path ("" = root). Shown as the row subtitle in search mode. */
export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** Stable react-query key for one search request: every result-affecting input. */
export function searchQueryKey(slug: string, server: ServerSearchQuery): (string | number | boolean | null)[] {
  return [
    "files", "search", slug,
    server.dir, server.q ?? null, server.type ?? null, server.ext ?? null,
    server.minBytes ?? null, server.maxBytes ?? null, server.mtimeAfter ?? null,
    server.hidden ?? false, server.sort ?? "path",
  ];
}
