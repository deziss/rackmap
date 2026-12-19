/**
 * T5 `files` — name search + filters across a root (the "search wave" the
 * docs promised: indexed search stays future work; this is the honest
 * bounded-walk half, the same primitive `tree` already leans on).
 *
 * Why a walk and not a database index: a FileRoot points at LIVE storage
 * (someone's /etc over SSH); any index we stored would be wrong the moment
 * anyone touched the host, and wrong search results are worse than slow
 * ones. So every query walks the VFS with hard budgets, and a long search
 * continues where it stopped via an opaque cursor.
 *
 * Why the cursor carries the QUEUE, not an offset:
 *  - VFS listing is cursor-based (s3), not offset-based — there is no
 *    "skip N" to ask a backend for;
 *  - a BFS pending-queue is small (directories, not files) and its
 *    continuation tokens are opaque strings; base64(JSON) of the queue
 *    survives a page round-trip and makes paging O(work-not-yet-done).
 *    That is the standard live-crawl checkpoint, and it is WHY results can
 *    be deep-paged without re-listing the world on every click.
 *
 * Budgets are server-owned (env), never client-tunable, for the same reason
 * `tree` hard-codes its caps: an endpoint that lets the client pick the
 * crawl budget is a denial-of-service machine on any large root.
 *
 * Filters are applied HERE, while walking, not in the browser afterwards:
 * paginating and then filtering client-side silently hides entries ("20
 * results" that become 3). The type/ext/size/mtime filters shrink what the
 * walk returns AND what the continuation promises.
 */
import { Buffer } from "node:buffer";
import { z } from "zod";
import type { Vfs, VfsEntry } from "../../lib/files/types.js";
import { env } from "../../env.js";

// ── query contract ──────────────────────────────────────────────────────────

const EXT_Z = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._+-]{0,31}$/, "extension list: comma separated, alphanumeric-ish");

export const searchQuerySchema = z
  .object({
    /** Directory to search under (root-relative, same grammar as list/tree). "" = whole root. */
    dir: z
      .string()
      .max(1024)
      .optional()
      .default("")
      .refine((v) => v === "" || (!v.startsWith("/") && !v.split("/").some((s) => s === "" || s === "." || s === "..")), "root-relative path"),
    /** Substring (case-insensitive) matched against the ENTRY NAME. Empty = match all. */
    q: z.string().max(200).optional().default(""),
    type: z.enum(["any", "files", "dirs"]).optional().default("any"),
    /** Comma-separated extensions WITHOUT dots ("log,yml,tsx"). Files only; dirs never match ext. */
    ext: z
      .string()
      .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
      .pipe(z.array(EXT_Z).max(16))
      .optional(),
    minBytes: z.coerce.number().int().min(0).optional(),
    maxBytes: z.coerce.number().int().min(0).optional(),
    /** ISO date/datetime; compared against entry mtime (entries with null mtime fail any mtime filter). */
    mtimeAfter: z.coerce.date().optional(),
    mtimeBefore: z.coerce.date().optional(),
    /** Show dotfiles (mirrors ?hidden= on list). */
    hidden: z
      .enum(["0", "1", "true", "false"])
      .optional()
      .transform((v) => v === "1" || v === "true"),
    /** Hard ceiling on matches returned this page (server clamp below). */
    limit: z.coerce.number().int().min(1).max(500).optional(),
    /** Opaque continuation from a previous page. Omit for a fresh search. */
    cursor: z.string().max(32_768).optional(),
    sort: z.enum(["name", "size", "mtime", "path"]).optional().default("path"),
  })
  .strict();

export type SearchQuery = z.infer<typeof searchQuerySchema>;

export interface SearchResultEntry {
  path: string;
  name: string;
  type: "file" | "dir";
  bytes: number | null;
  mtime: string | null;
  symlink: boolean;
  virtualDir: boolean;
  mimeType: string | null;
}

export interface SearchResponse {
  root: string;
  dir: string;
  query: string;
  entries: SearchResultEntry[];
  /** Present while more of the tree is unexplored. null = search completed. */
  nextCursor: string | null;
  /** True when a BUDGET (scanned dirs/entries) stopped the walk — "not everything was searched". */
  budgetStopped: boolean;
  /** Directories listed so far this page+prior — cheap honesty about cost. */
  dirsScanned: number;
  filesScanned: number;
  /** Cap on entries per dir listing this walk (for the UI's "partial dir" note). */
  truncatedDirs: number;
}

// ── the cursor ──────────────────────────────────────────────────────────────

interface QueueItem {
  dir: string;
  token: string | null;
}
interface CursorState {
  /** BFS frontier: pending (dir, continuation-token) pairs, in order. */
  q: QueueItem[];
  dirs: number;
  files: number;
  truncDirs: number;
  budgetStopped: boolean;
}

const CURSOR_PREFIX = "s1:";

function encodeCursor(s: CursorState): string | null {
  if (s.q.length === 0) return null;
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(s), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorState {
  if (!raw.startsWith(CURSOR_PREFIX)) throw new SearchCursorError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new SearchCursorError();
  }
  const q = (parsed as CursorState)?.q;
  if (!Array.isArray(q) || q.some((x) => typeof x?.dir !== "string" || !(x.token === null || typeof x.token === "string"))) {
    throw new SearchCursorError();
  }
  const p = parsed as CursorState;
  if (typeof p.dirs !== "number" || typeof p.files !== "number") throw new SearchCursorError();
  return { q, dirs: p.dirs, files: p.files, truncDirs: p.truncDirs ?? 0, budgetStopped: !!p.budgetStopped };
}

/** Client sent garbage in ?cursor=. Mapped to 400 by the route. */
export class SearchCursorError extends Error {
  constructor() {
    super("invalid search cursor");
    this.name = "SearchCursorError";
  }
}

// ── filters ─────────────────────────────────────────────────────────────────

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  // ".hidden" has no extension (it is a dotfile); "a.tar.gz" → "gz" (last wins,
  // which is what an operator typing "gz" expects; "tar" also works via `:`).
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function matchesFilters(e: VfsEntry, fq: SearchQuery): boolean {
  const needle = fq.q.trim().toLowerCase();
  if (needle && !e.name.toLowerCase().includes(needle)) return false;
  if (fq.type === "files" && e.type !== "file") return false;
  if (fq.type === "dirs" && e.type !== "dir") return false;
  if (fq.ext?.length) {
    if (e.type !== "file") return false;
    if (!fq.ext.includes(extOf(e.name))) return false;
  }
  if (e.type === "file" || e.bytes != null) {
    if (fq.minBytes != null && (e.bytes == null || e.bytes < fq.minBytes)) return false;
    if (fq.maxBytes != null && (e.bytes == null || e.bytes > fq.maxBytes)) return false;
  }
  if (fq.mtimeAfter || fq.mtimeBefore) {
    if (!e.mtime) return false;
    const m = Date.parse(e.mtime);
    if (Number.isNaN(m)) return false;
    if (fq.mtimeAfter && m < fq.mtimeAfter.getTime()) return false;
    if (fq.mtimeBefore && m > fq.mtimeBefore.getTime()) return false;
  }
  return true;
}

function toResult(e: VfsEntry): SearchResultEntry {
  return {
    path: e.path,
    name: e.name,
    type: e.type,
    bytes: e.bytes,
    mtime: e.mtime,
    symlink: e.symlink,
    virtualDir: e.virtualDir,
    mimeType: e.mimeType,
  };
}

const sorters: Record<SearchQuery["sort"], (a: SearchResultEntry, b: SearchResultEntry) => number> = {
  // BFS order (shallow first) is the "relevance" default.
  path: () => 0,
  name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  size: (a, b) => (b.bytes ?? -1) - (a.bytes ?? -1),
  mtime: (a, b) => Date.parse(b.mtime ?? "0") - Date.parse(a.mtime ?? "0"),
};

// ── the walk ────────────────────────────────────────────────────────────────

export async function searchVfs(vfs: Vfs, fq: SearchQuery, signal?: AbortSignal): Promise<SearchResponse> {
  const budgetDirs = env.FILES_SEARCH_MAX_DIRS;
  const budgetEntries = env.FILES_SEARCH_MAX_ENTRIES;
  const listLimit = Math.min(env.FILES_MAX_LIST, 2000);
  const state: CursorState = fq.cursor
    ? decodeCursor(fq.cursor)
    : { q: [{ dir: fq.dir, token: null }], dirs: 0, files: 0, truncDirs: 0, budgetStopped: false };

  const out: SearchResultEntry[] = [];
  const limit = fq.limit ?? env.FILES_SEARCH_PAGE_SIZE;
  let timedOut = false;
  const deadline = Date.now() + env.FILES_SEARCH_TIME_BUDGET_MS;

  while (state.q.length > 0 && out.length < limit && !state.budgetStopped) {
    const head = state.q[0]!;
    if (state.dirs >= budgetDirs) {
      state.budgetStopped = true;
      break;
    }
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    if (signal?.aborted) throw new Error("aborted");
    const page = await vfs.list(head.dir, {
      limit: listLimit,
      token: head.token ?? undefined,
      includeHidden: fq.hidden,
      signal,
    });
    state.dirs += 1;
    if (page.nextToken) state.truncDirs += 1;
    for (const e of page.entries) {
      state.files += 1;
      if (state.files > budgetEntries) {
        state.budgetStopped = true;
        break;
      }
      // The page is consumed ATOMICALLY: every entry is counted against the
      // budget AND matched, even after `out` passed `limit` — stopping
      // mid-page would silently discard matches (a VFS page cannot be
      // re-entered: s3 continuation is per-page, not per-entry). So a
      // response carries `limit` OR slightly more — never less than a full
      // page — and the resume cursor always points at the next UNLISTED page.
      if (matchesFilters(e, fq)) out.push(toResult(e));
    }
    // CONSUME the page unconditionally — this is what makes resume honest.
    // A paginated dir keeps its continuation at the head (so the next hop
    // lists page 2 of the SAME dir before descending); an exhausted dir is
    // replaced by its subdirs at the tail (breadth-first). Never enqueue
    // symlinks: following them would be exactly what the jail forbids.
    if (state.budgetStopped) break;
    if (page.nextToken) {
      state.q[0] = { dir: head.dir, token: page.nextToken };
    } else {
      state.q.shift();
      for (const e of page.entries) {
        if (e.type === "dir" && !e.symlink) state.q.push({ dir: e.path, token: null });
      }
    }
  }
  if (fq.sort !== "path") out.sort(sorters[fq.sort]);
  // A budget/time wall is final for THIS query (narrow it, don't page past
  // it); an alive frontier without a wall is resumable — and encodeCursor
  // returns null itself when the walk actually finished.
  const resumable = !state.budgetStopped && !timedOut;
  return {
    root: "",
    dir: fq.dir,
    query: fq.q,
    entries: out,
    nextCursor: resumable ? encodeCursor(state) : null,
    budgetStopped: state.budgetStopped || timedOut,
    dirsScanned: state.dirs,
    filesScanned: state.files,
    truncatedDirs: state.truncDirs,
  };
}
