import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ChevronRight,
  Download,
  File as FileIcon,
  FileText,
  Folder,
  FolderOpen,
  AlertTriangle,
  RefreshCw,
  EyeOff,
  Images,
  List,
  HardDrive,
  PencilLine,
  Archive,
  FileArchive,
  TextCursorInput,
  TerminalSquare,
  Save,
  ArrowLeft,
  ArrowRight,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n/LangProvider";
import { fmtBytes, fmtDateTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { cn } from "@/lib/utils";
import { fetchPreferences, updatePreferences } from "@/lib/queries";
import {
  browseList,
  browseSearch,
  browseDownloadUrl,
  browseDownloadArchivedUrl,
  filesKeys,
  fetchFileRoots,
  type FileRootDto,
  type VfsEntry,
} from "@/lib/files-api";
import {
  buildServerQuery,
  draftFromParams,
  EMPTY_DRAFT,
  filterCount,
  isSearchActive,
  paramsFromDraft,
  searchQueryKey,
  toVfsEntry,
  type FilesSearch,
  type SearchDraft,
} from "./search-core";
import { kindOf } from "./kinds";
import { JobFormDialog } from "./job-form";
import { Gallery } from "./gallery";
import { Lightbox } from "./lightbox";
import { MountsView } from "./mounts-view";
import { emptySelection, selectAllIn, selectionOf, toggleInSelection, type FileSelection } from "./selection";
import { EditorPane, type OpenedFile } from "./editor-pane";
import { MutateToolbar, MutateDialog, canMutate, type MutateCtx } from "./mutate-dialogs";
import type { Clipboard, MutateDialogKind } from "./mutate-core";
import { TransferDialog } from "./transfer-dialog";
import { PermissionsDialog } from "./permissions-dialog";
import { symbolicMode } from "./permissions-core";

/**
 * One-pane file browser over a single root.
 *
 * What it shows is deliberately literal about the backends:
 *  - a folder with a "?" badge is a SYNTHESIZED s3 prefix (virtualDir): size and
 *    date are unknown, never zero-unknown — the row says "—";
 *  - symlinks are listed as LINK rows (a shield badge explains they are not
 *    followed) with the raw target as a tooltip; a local root never serves
 *    their bytes here, by adapter design;
 *  - "Load more" exists because listings page (nextToken); deep walks are the
 *    tree endpoint's job (file map, wave 2), not this list's.
 *
 * Download links are plain <a href>: session rides the cookie, the response
 * carries an attachment disposition + CSP sandbox + nosniff, so no JS blob
 * round trip is needed and a middle click behaves.
 *
 * ── fm-nav: the URL IS the browser's location ───────────────────────────────
 * directory, open file and active search all live in /files?dir=…&file=…&q=…
 * (search-core.ts owns the codec). That is what makes browser/mouse/keyboard
 * back/forward walk DIRECTORY history instead of leaving the page, and what
 * keeps closing the editor in the folder you came from: ListPane stays MOUNTED
 * (hidden) behind EditorPane, and even a full remount restores the same dir
 * from ?dir=. The toolbar's own ←/→ move the SAME history stack the browser
 * controls move — one history, two access points, no second stack to desync.
 */
export function Browser({
  root,
  search,
  canWrite = false,
  canDownload = false,
  canCommand = false,
  canBackup = false,
  canSudo = false,
  onSelectRoot,
}: {
  root: FileRootDto;
  search: FilesSearch;
  canWrite?: boolean;
  canDownload?: boolean;
  canCommand?: boolean;
  canBackup?: boolean;
  canSudo?: boolean;
  onSelectRoot?: (slug: string) => void;
}) {
  const navigate = useNavigate();
  // The editor is a URL STATE (?file=), not component state: refresh/back/
  // forward all find the same file open. mimeType rides from the row that
  // opened it (?mime=) — kind inference has the extension anyway, the mime
  // only sharpens edge cases.
  const openFile: OpenedFile | null = search.file ? { path: search.file, name: leafOf(search.file), mimeType: search.mime ?? null } : null;
  // fm-transfer: ONE dialog host for the whole browser — the selection bar,
  // the lightbox and the editor's 413 hand-off all open the same instance with
  // different paths. null = closed; [] never happens (an open dialog always
  // names at least the root itself).
  const [transferPaths, setTransferPaths] = useState<string[] | null>(null);
  const queryClient = useQueryClient();
  return (
    <>
      {/* Hidden, NOT unmounted: list tokens/selection/view survive the editor
          round trip, so closing it lands on the same directory and scroll
          context instead of the root. */}
      <div className={cn("min-h-0 flex-1 flex-col", openFile ? "hidden" : "flex")}>
        <ListPane root={root} search={search} canWrite={canWrite} canCommand={canCommand} canBackup={canBackup} canSudo={canSudo} onSelectRoot={onSelectRoot} onTransfer={setTransferPaths} />
      </div>
      {openFile && (
        <EditorPane
          root={root}
          file={openFile}
          canWrite={canWrite}
          canCommand={canCommand}
          onTransfer={canCommand ? () => setTransferPaths([openFile.path]) : undefined}
          onClose={() => void navigate({ to: "/files", search: (prev) => ({ ...prev, file: undefined, mime: undefined }) })}
        />
      )}
      <TransferDialog
        open={transferPaths != null}
        onOpenChange={(v) => !v && setTransferPaths(null)}
        root={root}
        paths={transferPaths ?? []}
        canDownload={canDownload}
        canWrite={canWrite}
        onUploaded={() => void queryClient.invalidateQueries({ queryKey: filesKeys.all })}
      />
    </>
  );
}

function leafOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}

function openFileUrl(f: OpenedFile): Partial<FilesSearch> {
  return { file: f.path, mime: f.mimeType ?? undefined };
}

function ListPane({
  root,
  search,
  canWrite,
  canCommand,
  canBackup,
  canSudo,
  onSelectRoot,
  onTransfer,
}: {
  root: FileRootDto;
  search: FilesSearch;
  canWrite: boolean;
  canCommand: boolean;
  canBackup: boolean;
  canSudo: boolean;
  onSelectRoot?: (slug: string) => void;
  onTransfer: (paths: string[]) => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const router = useRouter();
  const locale = getActiveLocale();
  const dir = search.dir ?? "";
  // "Backup these…": the ticked selection becomes a scheduled job. Only the prefill lives
  // here — the form, the preview and the schedule check are the Backups page's own
  // component, so a job made from a selection and one made by hand cannot drift apart.
  const [backupPaths, setBackupPaths] = useState<string[] | null>(null);
  // Entries whose permissions are open, frozen like the mutation dialogs' subjects.
  const [permEntries, setPermEntries] = useState<Pick<VfsEntry, "path" | "name" | "type">[] | null>(null);
  const hasPosix = root.kind !== "s3";

  /** Write location/search state into the URL. push = walkable history entry; replace never grows the stack. */
  const pushUrl = useCallback(
    (patch: Partial<FilesSearch>, replace = false) => {
      void navigate({ to: "/files", search: (prev) => ({ ...prev, ...patch }), replace });
    },
    [navigate],
  );
  // ── fm-nav back/forward buttons ───────────────────────────────────────────
  // router.history.subscribe fires on EVERY navigation (push, replace and
  // native back/forward), which is exactly the event that changes whether a
  // direction is available. canGoBack is real (TanStack stamps each entry with
  // its index); forward is inferred against the stack length, which the page
  // reload resets — an honest approximation, and the button only ever moves a
  // history entry that exists or does nothing.
  const [navTick, setNavTick] = useState(0);
  useEffect(() => router.history.subscribe(() => setNavTick((n) => n + 1)), [router]);
  const { canBack, canForward } = useMemo(() => {
    void navTick; // recomputed on every history event; the value itself is read from the platform
    const idx = (window.history.state as { __TSR_index?: number } | null)?.__TSR_index;
    return {
      canBack: router.history.canGoBack(),
      canForward: idx != null && idx + 1 < window.history.length,
    };
  }, [navTick, router]);

  // dir -> continuation token already requested (empty string key present = no
  // more pages OR not loaded; the token value itself drives the second query).
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [hidden, setHidden] = useState(false);
  // fm-view: view mode (list ⇄ gallery, per-user preference) + mounts panel +
  // lightbox target. Gallery is an OPERATOR PREFERENCE (files.viewMode), stored
  // through the existing /me/preferences seam like every other saved view —
  // never localStorage-only, per the slice brief.
  type ViewMode = "list" | "gallery" | "mounts";
  const [view, setView] = useState<ViewMode>("list");
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [selection, setSelection] = useState<FileSelection>(emptySelection);
  // fm-ops: one mutation dialog at a time + a same-root clipboard (cut). The
  // dialog operates on a FROZEN copy of {paths, entries}: list queries
  // invalidate the moment an action starts, and a refetch that drops or
  // renames rows must never silently steer the dialog mid-flight (the copy-
  // to dialog would otherwise recompute destinations against vanished rows).
  const [dialog, setDialog] = useState<MutateDialogKind | null>(null);
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [frozen, setFrozen] = useState<{ paths: string[]; entries: VfsEntry[] } | null>(null);
const prefs = useQuery({ queryKey: ["me", "preferences"], queryFn: fetchPreferences, staleTime: 300_000 });
  useEffect(() => {
    const v = prefs.data?.filesViewMode;
    if (v === "gallery" || v === "list") setView(v);
  }, [prefs.data]);
  function switchView(next: ViewMode) {
    setView(next);
    if (next !== "mounts") void updatePreferences({ filesViewMode: next }).catch(() => {});
  }

  // ── fm-search state ───────────────────────────────────────────────────────
  // The URL owns the filter (search-core codec); the popover's Selects push
  // instantly, the two text fields commit on Enter/blur. Draft patches merge
  // from the URL too, so browser-back over a filter change moves the controls.
  const draft = useMemo(() => draftFromParams(search), [search]);
  const searchActive = isSearchActive(draft);
  const applyDraft = useCallback(
    (patch: Partial<SearchDraft>) => pushUrl(paramsFromDraft({ ...draft, ...patch })),
    [draft, pushUrl],
  );
  const [popoverOpen, setPopoverOpen] = useState(false);
  const qDraft = useRef<string | null>(null); // "user is typing right now" guard
  const extDraft = useRef<string | null>(null);
  const [qInput, setQInput] = useState(search.q ?? "");
  const [extInput, setExtInput] = useState(search.ext ?? "");
  useEffect(() => {
    qDraft.current = null;
    setQInput(search.q ?? "");
  }, [search.q]);
  useEffect(() => {
    extDraft.current = null;
    setExtInput(search.ext ?? "");
  }, [search.ext]);
  function commitQ() {
    const v = qInput.trim();
    if (v !== (search.q ?? "")) applyDraft({ q: v });
  }
  function commitExt() {
    const v = extInput.trim().replace(/^\.+/, "");
    if (v !== (search.ext ?? "")) applyDraft({ ext: v });
  }
  function clearSearch() {
    qDraft.current = null;
    extDraft.current = null;
    pushUrl({ ...paramsFromDraft(EMPTY_DRAFT), file: undefined, mime: undefined });
  }

  // The server query is frozen (incl. the "modified within" anchor `now`) for
  // the life of one filter set — pagination re-sends the exact same query, and
  // react-query's cache key only changes when a filter genuinely moves.
  // scope=sub searches the current folder; the default searches the whole
  // root (dir=""), which is what a location-wide sweep means.
  const serverQuery = useMemo(() => buildServerQuery(draft, draft.scopeSub ? dir : "", hidden), [draft.q, draft.type, draft.ext, draft.mod, draft.size, draft.sort, draft.scopeSub, dir, hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  const [cursorTags, setCursorTags] = useState<{ anchor: string; cursor: string }[]>([]);

  const token = dir in tokens ? tokens[dir] : undefined;
  const baseKey = searchQueryKey(root.slug, serverQuery);
  const first = useQuery({
    queryKey: filesKeys.list(root.slug, dir, undefined, hidden),
    queryFn: () => browseList(root.slug, dir, undefined, hidden),
    enabled: !searchActive,
  });
  const next = useQuery({
    queryKey: filesKeys.list(root.slug, dir, token, hidden),
    queryFn: () => browseList(root.slug, dir, token, hidden),
    enabled: !!token && !searchActive,
  });

  // Pages accumulate per directory; a dir refresh (refetch first page) drops
  // the accumulated tail so stale continuations cannot linger.
  const merged = useMemo(() => {
    if (!first.data) return null;
    let list = first.data.entries;
    if (next.data && token) list = [...list, ...next.data.entries];
    return { first: first.data, list };
  }, [first.data, next.data, token]);

  // ── fm-search: the listing search replaces the dir listing while active ──
  // Results come from the walk-budgeted server endpoint (apps/api
  // search.service.ts) and accumulate through opaque cursors. Each fetched
  // cursor is TAGGED with the filter-set that requested it, so changing a
  // filter implicitly drops every page fetched under the old one — no reset
  // effect, nothing stale can render between keystrokes.
  const anchor = JSON.stringify(baseKey);
  const searchPages = cursorTags.filter((t) => t.anchor === anchor).map((t) => t.cursor);
  const searchQueries = useQueries({
    queries: [
      { queryKey: [...baseKey, null], queryFn: () => browseSearch(root.slug, serverQuery), enabled: searchActive },
      ...searchPages.map((cursor) => ({
        queryKey: [...baseKey, cursor],
        queryFn: () => browseSearch(root.slug, { ...serverQuery, cursor }),
      })),
    ],
  });
  const searchFirst = searchQueries[0];
  const searchEntries = useMemo(() => {
    const out: VfsEntry[] = [];
    for (const q of searchQueries) if (q.data) for (const e of q.data.entries) out.push(toVfsEntry(e));
    return out;
    // searchQueries' array identity changes every render; the data parts are what matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, searchQueries.map((q) => q.data));
  const searchStats = useMemo(() => {
    const pages = searchQueries.map((q) => q.data).filter((d): d is NonNullable<typeof d> => !!d);
    const last = pages[pages.length - 1];
    return {
      files: pages.reduce((n, p) => n + p.filesScanned, 0),
      dirs: pages.reduce((n, p) => n + p.dirsScanned, 0),
      truncated: pages.reduce((n, p) => Math.max(n, p.truncatedDirs), 0),
      budgetStopped: last?.budgetStopped ?? false,
      nextCursor: last?.nextCursor ?? null,
      done: pages.length > 0 && last != null && last.nextCursor === null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, searchQueries.map((q) => q.data));
  const searchBusy = searchQueries.some((q) => q.isFetching);

  // A different listing (dir change or any filter change) is a different
  // namespace: rows a user ticked cannot be re-interpreted against a result
  // set they never saw.
  const listKey = searchActive ? anchor : `${root.slug}:${dir}`;
  useEffect(() => setSelection(emptySelection()), [listKey]);

  const crumbs = dir === "" ? [] : dir.split("/");

  // MUST stay above the early returns below: a `useMemo` after
  // `if (first.isPending) return …` runs more hooks in the loaded render than
  // in the pending render, which is React error #310 ("rendered more hooks
  // than during the previous render") the moment a cold directory resolves.
  // It reads no `entries`, so nothing about it needs to be after the returns.
  // The snapshot stays FROZEN while the dialog is open: a refetch dropping a
  // row changes nothing mid-flight. `dir` still flows live, so navigating
  // before pressing Paste moves the frozen paths into the visible directory.
  const mutateCtx: MutateCtx | null = useMemo(
    () =>
      frozen
        ? {
            root,
            dir,
            entries: frozen.entries,
            selection: selectionOf(frozen.paths),
            onSelectionClear: () => setSelection(emptySelection()),
            clipboard,
            onClipboard: setClipboard,
            onDone: () => {
              setDialog(null);
              setFrozen(null);
            },
          }
        : null,
    // frozen.paths identity changes on every freeze; dir/clipboard changes must rebuild the ctx too.
    [frozen, root, dir, clipboard],
  );

  /** fm-nav: a directory change is a URL push, so it lands in browser history.
   *  Navigating leaves search mode (Explorer-like): results describe the old
   *  context, and keeping filters on would show rows the crumb bar contradicts. */
  function openDir(path: string) {
    pushUrl({ dir: path || undefined, ...paramsFromDraft(EMPTY_DRAFT), file: undefined, mime: undefined });
  }
  function loadMore() {
    if (searchActive) {
      if (searchStats.nextCursor) setCursorTags((tk) => [...tk, { anchor, cursor: searchStats.nextCursor! }]);
      return;
    }
    if (merged?.first.nextToken) setTokens((tk) => ({ ...tk, [dir]: tk[dir] ?? merged.first.nextToken! }));
  }
  function refresh() {
    setTokens((tk) => {
      const rest = { ...tk };
      delete rest[dir];
      return rest;
    });
    if (!searchActive) void first.refetch();
  }

  // The toolbar (and with it search + back/forward) must stay usable while a
  // listing loads — only the ROWS area skeletonises. Plain-listing errors keep
  // the old full-pane treatment; search errors render inside the rows area,
  // since the filters remain the user's escape hatch.
  if (!searchActive && first.isPending) {
    return (
      <div className="space-y-2 p-4">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-9 w-full" />
        ))}
      </div>
    );
  }
  if (!searchActive && first.error) {
    return (
      <div className="p-6 text-sm text-destructive flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        {first.error instanceof Error ? first.error.message : String(first.error)}
      </div>
    );
  }

  const entries = searchActive ? searchEntries : merged?.list ?? [];

  function openDialog(kind: MutateDialogKind, pathsOverride?: string[]) {
    const src = pathsOverride ?? selection.paths;
    // Freeze names as FULL root-relative paths: navigation while the dialog
    // is open cannot rename what is being deleted. Paste/upload select their
    // OWN subjects (clipboard / picked files), so they keep the LIVE row set
    // — that is their clash/pricing source, not a subject list.
    setFrozen({
      paths: [...src],
      entries: kind === "paste" || kind === "upload" ? entries : entries.filter((e) => src.includes(e.path)),
    });
    setDialog(kind);
  }
  /** Row-icon adapter: a per-entry button opens `kind` for exactly that row. */
  const entryToDialog = (kind: MutateDialogKind) => (e: VfsEntry) => openDialog(kind, [e.path]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1 border-b border-white/10 px-4 py-2 text-sm">
        {/* fm-nav: same history stack the mouse side-keys and Alt+←/→ move. */}
        <div className="mr-1 flex items-center" role="group" aria-label={t("files.nav.back")}>
          <Button variant="ghost" size="sm" className="h-7 w-7 p-0" disabled={!canBack} onClick={() => router.history.back()} title={t("files.nav.back")} aria-label={t("files.nav.back")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="sm" className="h-7 w-7 p-0" disabled={!canForward} onClick={() => router.history.forward()} title={t("files.nav.forward")} aria-label={t("files.nav.forward")}>
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
        <button className={cn("hover:underline", dir === "" && "font-semibold")} onClick={() => openDir("")}>
          {root.name}
        </button>
        {crumbs.map((c, i) => {
          const path = crumbs.slice(0, i + 1).join("/");
          return (
            <span key={path} className="flex items-center gap-1">
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
              <button className={cn("hover:underline", i === crumbs.length - 1 && "font-semibold")} onClick={() => openDir(path)}>
                {c}
              </button>
            </span>
          );
        })}
        <span className="flex-1" />
        {/* fm-search: one input (Enter commits, Esc/X clears) + a Filters
            popover for everything that is not a name. Both write the URL, so
            results, filters and the "am I searching?" mode all survive reload,
            sharing, and back/forward. */}
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={qInput}
            onChange={(e) => {
              qDraft.current = e.target.value;
              setQInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitQ();
              if (e.key === "Escape") {
                if (search.q !== undefined) applyDraft({ q: "" });
                else qDraft.current = null, setQInput("");
              }
            }}
            onBlur={() => {
              if (qDraft.current !== null) commitQ();
            }}
            placeholder={t("files.search.placeholder")}
            aria-label={t("files.search.placeholder")}
            className="h-8 w-40 pl-7 pr-7 text-sm lg:w-56"
          />
          {(qInput !== "" || search.q !== undefined) && (
            <button
              type="button"
              className="absolute right-1.5 p-1 text-muted-foreground hover:text-foreground"
              aria-label={t("files.search.clear")}
              onClick={() => {
                qDraft.current = null;
                setQInput("");
                if (search.q !== undefined) applyDraft({ q: "" });
              }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
          <PopoverTrigger asChild>
            <Button variant={filterCount(draft) > 0 || searchActive ? "secondary" : "ghost"} size="sm" className="gap-1.5" title={t("files.search.filters")}>
              <SlidersHorizontal className="h-4 w-4" />
              <span className="hidden lg:inline">{t("files.search.filters")}</span>
              {filterCount(draft) > 0 && <Badge variant="secondary" className="h-4 min-w-4 justify-center px-1 text-[10px]">{filterCount(draft)}</Badge>}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 space-y-3 p-3 text-sm">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="files-ext">{t("files.search.label_ext")}</label>
              <Input
                id="files-ext"
                value={extInput}
                onChange={(e) => {
                  extDraft.current = e.target.value;
                  setExtInput(e.target.value);
                }}
                onKeyDown={(e) => e.key === "Enter" && commitExt()}
                onBlur={() => extDraft.current !== null && commitExt()}
                placeholder={t("files.search.ext_placeholder")}
                className="h-8"
              />
            </div>
            <FilterSelect label={t("files.search.label_type")} value={draft.type} onChange={(v) => applyDraft({ type: v as SearchDraft["type"] })} options={[["any", t("files.search.type_any")], ["files", t("files.search.type_files")], ["dirs", t("files.search.type_dirs")]]} />
            <FilterSelect label={t("files.search.label_modified")} value={draft.mod || "any"} onChange={(v) => applyDraft({ mod: (v === "any" ? "" : v) as SearchDraft["mod"] })} options={[["any", t("files.search.mod_any")], ["24h", t("files.search.mod_24h")], ["7d", t("files.search.mod_7d")], ["30d", t("files.search.mod_30d")]]} />
            <FilterSelect label={t("files.search.label_size")} value={draft.size || "any"} onChange={(v) => applyDraft({ size: (v === "any" ? "" : v) as SearchDraft["size"] })} options={[["any", t("files.search.size_any")], ["lt1mb", t("files.search.size_lt1mb")], ["gt100mb", t("files.search.size_gt100mb")]]} />
            <FilterSelect label={t("files.search.label_sort")} value={draft.sort} onChange={(v) => applyDraft({ sort: v as SearchDraft["sort"] })} options={[["path", t("files.search.sort_path")], ["name", t("files.search.sort_name")], ["size", t("files.search.sort_size")], ["mtime", t("files.search.sort_mtime")]]} />
            <FilterSelect label={t("files.search.label_scope")} value={draft.scopeSub ? "sub" : "root"} onChange={(v) => applyDraft({ scopeSub: v === "sub" })} options={[["root", t("files.search.scope_root")], ["sub", t("files.search.scope_sub")]]} />
            {(searchActive || filterCount(draft) > 0) && (
              <Button variant="ghost" size="sm" className="w-full justify-center text-muted-foreground" onClick={() => { setPopoverOpen(false); clearSearch(); }}>
                <X className="mr-1 h-3.5 w-3.5" /> {t("files.search.clear_all")}
              </Button>
            )}
          </PopoverContent>
        </Popover>
        <div className="flex items-center rounded-md border border-white/10 p-0.5" role="group" aria-label={t("files.gallery_toggle")}>
          <Button variant={view === "list" ? "secondary" : "ghost"} size="sm" onClick={() => switchView("list")} title={t("files.gallery_back_to_list")} aria-pressed={view === "list"}>
            <List className={cn("h-4 w-4", view === "list" && "text-primary")} />
          </Button>
          <Button variant={view === "gallery" ? "secondary" : "ghost"} size="sm" onClick={() => switchView("gallery")} title={t("files.gallery_toggle")} aria-pressed={view === "gallery"}>
            <Images className={cn("h-4 w-4", view === "gallery" && "text-primary")} />
          </Button>
          {root.kind === "ssh" && root.serverId != null && (
            <Button variant={view === "mounts" ? "secondary" : "ghost"} size="sm" onClick={() => setView("mounts")} title={t("files.mounts_meta")} aria-pressed={view === "mounts"}>
              <HardDrive className={cn("h-4 w-4", view === "mounts" && "text-primary")} />
            </Button>
          )}
        </div>
        <Button variant="ghost" size="sm" onClick={() => setHidden((v) => !v)} title={t("files.list.toggle_hidden")}>
          <EyeOff className={cn("h-4 w-4", hidden && "text-amber-400")} />
        </Button>
        {canCommand && (
          /* Commands for the CURRENT DIRECTORY (selection [] would mean the root
             itself; "" here is the root only when dir is ""). */
          <Button variant="ghost" size="sm" onClick={() => onTransfer([dir])} title={t("files.transfer_open")}>
            <TerminalSquare className="h-4 w-4" />
          </Button>
        )}
        {hasPosix && (
          <Button variant="ghost" size="sm" onClick={() => setPermEntries([{ path: dir, name: dir ? leafOf(dir) : root.name, type: "dir" }])} title={t("files.perm.this_folder")} aria-label={t("files.perm.this_folder")}>
            <ShieldCheck className="h-4 w-4" />
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={refresh} title={t("common.btn_refresh")}>
          <RefreshCw className={cn("h-4 w-4", first.isFetching && "animate-spin")} />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {searchActive && (
          <div className="space-y-1 border-b border-white/5 bg-card/30 px-4 py-1.5 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                {search.q ? t("files.search.results_for", { vars: { q: search.q } }) : t("files.search.filters")}
              </span>
              {searchFirst.data && <span>{t("files.search.scanned", { vars: { files: searchStats.files, dirs: searchStats.dirs } })}</span>}
              {searchStats.truncated > 0 && <span title={t("files.search.truncated_dirs", { vars: { count: searchStats.truncated } })}>⚠ {t("files.search.truncated_dirs", { vars: { count: searchStats.truncated } })}</span>}
              <button type="button" className="underline-offset-2 hover:underline" onClick={clearSearch}>
                {t("files.search.clear_all")}
              </button>
            </div>
            {searchStats.budgetStopped && (
              <p className="flex items-center gap-1.5 text-amber-400/90">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> {t("files.search.budget_stopped")}
              </p>
            )}
          </div>
        )}
        {searchActive && searchFirst.error ? (
          <div className="p-6 text-sm text-destructive flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            {searchFirst.error instanceof Error ? searchFirst.error.message : String(searchFirst.error)}
          </div>
        ) : view === "mounts" && root.kind === "ssh" ? (
          <MountsView root={root} onOpenRoot={onSelectRoot} />
        ) : view === "gallery" ? (
          <Gallery
            root={root}
            entries={entries}
            canRead
            featureOff={false}
            loading={searchActive ? searchFirst.isPending && searchEntries.length === 0 : false}
            hasMore={searchActive ? searchStats.nextCursor !== null : !!merged?.first.nextToken}
            selection={selection}
            onSelectionChange={setSelection}
            onOpen={(e) => setOpenPath(e.path)}
            pageKey={`${root.slug}:${dir}`}
          />
        ) : (
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-card/90 backdrop-blur text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="w-8 px-4 py-2">
                  <button
                    type="button"
                    className="text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      const selectable = entries.filter((e) => !e.virtualDir);
                      setSelection((s) => (s.count >= selectable.length ? emptySelection() : selectAllIn(selectable)));
                    }}
                    title={t("files.gallery_select_all")}
                    aria-label={t("files.gallery_select_all")}
                  >
                    ☑
                  </button>
                </th>
                <th className="px-4 py-2 font-medium">{t("files.list.name")}</th>
                {hasPosix && <th className="hidden px-4 py-2 font-medium lg:table-cell">{t("files.perm.title")}</th>}
                <th className="px-4 py-2 font-medium text-right">{t("files.list.size")}</th>
                <th className="px-4 py-2 font-medium text-right">{t("files.list.modified")}</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 && searchActive && searchFirst.isPending &&
                Array.from({ length: 6 }).map((_, i) => (
                  <tr key={i}>
                    <td className="px-4 py-1.5" colSpan={hasPosix ? 6 : 5}><Skeleton className="h-6 w-full" /></td>
                  </tr>
                ))}
              {entries.length === 0 && !(searchActive && searchFirst.isPending) && (
                <tr>
                  <td colSpan={hasPosix ? 6 : 5} className="px-4 py-10 text-center text-muted-foreground">
                    {searchActive ? t("files.search.none") : t("files.list.empty")}
                  </td>
                </tr>
              )}
              {entries.map((e) => (
                <Row
                  key={e.path}
                  entry={e}
                  root={root}
                  locale={locale}
                  searchMode={searchActive}
                  onOpen={openDir}
                  selected={selection.has(e.path)}
                  onToggle={
                    e.virtualDir
                      ? undefined
                      : (shift) =>
                          setSelection((s) => {
                            void shift;
                            return toggleInSelection(s, e.path);
                          })
                  }
                  onPreview={(entry) => setOpenPath(entry.path)}
                  canWrite={canWrite}
                  onOpenFile={(f) => pushUrl(openFileUrl(f))}
                  onExtract={entryToDialog("extract")}
                  onRename={entryToDialog("rename")}
                  onPermissions={hasPosix ? (e) => setPermEntries([e]) : undefined}
                />
              ))}
            </tbody>
          </table>
        )}
        {view !== "mounts" && (searchActive ? searchStats.nextCursor !== null : merged?.first.nextToken) && (
          <div className="p-3 text-center">
            <Button variant="outline" size="sm" onClick={loadMore} disabled={searchActive ? searchBusy : next.isFetching}>
              {(searchActive ? searchBusy : next.isFetching) ? t("common.btn_saving") : searchActive ? t("files.search.load_more") : t("files.list.load_more")}
            </Button>
          </div>
        )}
      </div>
      {selection.count > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-white/10 bg-card/60 px-4 py-2 text-xs" role="status">
          {/* selection lives here so fm-ops's dialogs get one obvious mount point */}
          <span>{t("files.gallery_selected_n", { vars: { count: selection.count } })}</span>
          <MutateToolbar ctx={{ root, dir, entries, selection, onSelectionClear: () => setSelection(emptySelection()), clipboard, onClipboard: setClipboard, onDone: () => undefined }} onOpen={(k) => openDialog(k)} />
          {canCommand && (
            <Button size="sm" variant="outline" onClick={() => onTransfer(selection.paths)}>
              <TerminalSquare className="h-3.5 w-3.5" /> {t("files.transfer_open")}
            </Button>
          )}
          {hasPosix && canMutate(root) && canWrite && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setPermEntries(entries.filter((e) => selection.has(e.path) && !e.symlink))}
              disabled={selection.count > 50 || !entries.some((e) => selection.has(e.path) && !e.symlink)}
            >
              <ShieldCheck className="h-3.5 w-3.5" /> {t("files.perm.title")}
            </Button>
          )}
          {canBackup && (
            <Button size="sm" variant="outline" onClick={() => setBackupPaths(selection.paths)} title={t("files.jobs_backup_these_tip")}>
              <Save className="h-3.5 w-3.5" /> {t("files.jobs_backup_these")}
            </Button>
          )}
          <button type="button" className="text-muted-foreground underline-offset-2 hover:underline" onClick={() => setSelection(emptySelection())}>
            ✕
          </button>
        </div>
      )}
      {/* mkdir/upload work without a selection, so their entry points live
          OUTSIDE the selection bar whenever the root is writable (fm-ops). */}
      {selection.count === 0 && canMutate(root) && (
        <div className="flex flex-wrap items-center gap-1 border-t border-white/10 bg-card/40 px-4 py-1.5 text-xs">
          <MutateToolbar ctx={{ root, dir, entries, selection, onSelectionClear: () => setSelection(emptySelection()), clipboard, onClipboard: setClipboard, onDone: () => undefined }} onOpen={(k) => openDialog(k)} />
        </div>
      )}
      {dialog && mutateCtx && <MutateDialog ctx={mutateCtx} kind={dialog} />}
      {permEntries && <PermissionsDialog root={root} entries={permEntries} canWrite={canWrite} canSudo={canSudo} onClose={() => setPermEntries(null)} />}
      {backupPaths && <BackupPresetDialog root={root} paths={backupPaths} onClose={() => setBackupPaths(null)} />}
      <Lightbox root={root} entries={entries} openPath={openPath} onOpenPath={setOpenPath} canCommand={canCommand} onTransfer={(p) => onTransfer([p])} />
    </div>
  );
}

/** The selection→job bridge: fetch the roots the job form needs to offer a destination. */
function BackupPresetDialog({ root, paths, onClose }: { root: FileRootDto; paths: string[]; onClose: () => void }) {
  const roots = useQuery({ queryKey: filesKeys.roots(), queryFn: fetchFileRoots, staleTime: 15_000 });
  return <JobFormDialog job={null} roots={roots.data?.roots ?? []} preset={{ sourceRootId: root.id, sourcePaths: paths }} onClose={onClose} />;
}

function FilterSelect({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <div className="space-y-1.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-8">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([v, label2]) => (
            <SelectItem key={v} value={v}>
              {label2}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function Row({
  entry,
  root,
  locale,
  searchMode = false,
  onOpen,
  selected,
  onToggle,
  onPreview,
  canWrite,
  onOpenFile,
  onExtract,
  onRename,
  onPermissions,
}: {
  entry: VfsEntry;
  root: FileRootDto;
  locale: string;
  /** Search rows live anywhere under the root: the name tooltip carries the parent path so results are orientable. */
  searchMode?: boolean;
  onOpen: (p: string) => void;
  selected: boolean;
  onToggle?: (shift: boolean) => void;
  onPreview?: (e: VfsEntry) => void;
  canWrite: boolean;
  onOpenFile: (f: OpenedFile) => void;
  onExtract?: (e: VfsEntry) => void;
  onRename?: (e: VfsEntry) => void;
  /** Undefined where the backend has no Linux permissions (s3). */
  onPermissions?: (e: VfsEntry) => void;
}) {
  const t = useT();
  const isDir = entry.type === "dir";
  const kind = useMemo(() => (isDir ? "dir" : kindOf(entry.name, entry.mimeType).kind), [isDir, entry.name, entry.mimeType]);
  const Icon = isDir ? (entry.virtualDir ? Folder : FolderOpen) : entry.symlink ? FileIcon : kind === "text" || kind === "code" ? FileText : FileIcon;
  // A row is preview-openable when fm-view would even try: kinds core calls
  // previewable are the cheap ones; pdf/video/audio open in the lightbox too
  // (the lightbox decides render-vs-card from the API verdict), archives and
  // symlinks never.
  const previewable = !isDir && !entry.symlink && !entry.virtualDir && kind !== "archive" && kind !== "binary";

  return (
    <tr className={cn("border-t border-white/5 hover:bg-white/5", isDir && "cursor-pointer", selected && "bg-primary/10")} onClick={isDir ? () => onOpen(entry.path) : undefined}>
      <td className="w-8 px-4 py-1.5" onClick={(ev) => ev.stopPropagation()}>
        {/* checkbox column keeps selection symmetric with the gallery; fm-ops
            dialogs receive the identical FileSelection model from both views */}
        {/* fm-view: dirs are selectable too — copy/move/compress/delete all
            accept them (delete gates on a recursive confirm). Opening a dir
            stays a row click; the checkbox never navigates. */}
        {onToggle && (
          <input
            type="checkbox"
            checked={selected}
            onChange={(ev) => onToggle((ev.nativeEvent as MouseEvent).shiftKey)}
            aria-label={t("files.gallery_select", { vars: { name: entry.name } })}
            className="h-3.5 w-3.5 accent-primary"
          />
        )}
      </td>
      <td className="px-4 py-1.5">
        <span className="flex items-center gap-2 min-w-0">
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
          {previewable && onPreview ? (
            <button type="button" className="truncate text-left hover:underline" dir="auto" title={entry.path} onClick={(ev) => (ev.stopPropagation(), onPreview(entry))}>
              {entry.name}
            </button>
          ) : isDir && searchMode ? (
            // in search mode a dir row navigates on its name too (the whole
            // row click also works; this matches the file-name affordance)
            <button type="button" className="truncate text-left hover:underline" dir="auto" title={entry.path} onClick={(ev) => (ev.stopPropagation(), onOpen(entry.path))}>
              {entry.name}
            </button>
          ) : (
            <span className="truncate" dir="auto" title={entry.path}>
              {entry.name}
            </span>
          )}
          {entry.virtualDir && <Badge variant="outline" className="shrink-0 text-[10px]">{t("files.list.virtual")}</Badge>}
          {entry.symlink && (
            <Badge variant="outline" className="shrink-0 text-[10px]" title={entry.symlinkTarget ?? ""}>
              {t("files.list.link")}
            </Badge>
          )}
        </span>
      </td>
      {onPermissions && (
        <td className="hidden whitespace-nowrap px-4 py-1.5 font-mono text-xs text-muted-foreground lg:table-cell">
          {entry.posix && !entry.symlink ? (
            <span title={entry.posix.mode}>
              {symbolicMode(entry.posix.mode)} {entry.posix.owner ?? entry.posix.uid}:{entry.posix.group ?? entry.posix.gid}
            </span>
          ) : (
            "—"
          )}
        </td>
      )}
      <td className="px-4 py-1.5 text-right tabular-nums text-muted-foreground">
        {isDir ? "—" : entry.bytes == null ? "—" : fmtBytes(locale, entry.bytes)}
      </td>
      <td className="px-4 py-1.5 text-right tabular-nums text-muted-foreground whitespace-nowrap">
        {entry.mtime ? fmtDateTime(locale, entry.mtime) : "—"}
      </td>
      <td className="px-4 py-1.5 text-right whitespace-nowrap">
        {!isDir && !entry.symlink && (kind === "text" || kind === "code") && (
          <button
            className="inline-flex p-1.5 text-muted-foreground hover:text-foreground"
            title={t(canWrite ? "files.list.edit" : "files.list.view")}
            aria-label={t(canWrite ? "files.list.edit" : "files.list.view")}
            onClick={(ev) => {
              ev.stopPropagation();
              onOpenFile({ path: entry.path, name: entry.name, mimeType: entry.mimeType });
            }}
          >
            <PencilLine className="h-4 w-4" />
          </button>
        )}
        {!isDir && (
          <a
            href={browseDownloadUrl(root.slug, entry.path)}
            download={entry.utf8Name}
            onClick={(ev) => ev.stopPropagation()}
            className="inline-flex p-1.5 text-muted-foreground hover:text-foreground"
            aria-label={t("files.list.download")}
          >
            <Download className="h-4 w-4" />
          </a>
        )}
        {/* fm-ops row actions: archive download for dirs (streamed server-side
            via ?as=), extract for archive-named files. Both are file:write-free
            READ flows (extract is the write side), so they render for any root:
            dir download only needs read; extract is offered regardless and the
            route answers 409 on readOnly roots with a clear message. */}
        {isDir && !entry.virtualDir && (
          <a
            href={browseDownloadArchivedUrl(root.slug, entry.path, `${entry.name}.tar.gz`)}
            download={`${entry.name}.tar.gz`}
            onClick={(ev) => ev.stopPropagation()}
            className="inline-flex p-1.5 text-muted-foreground hover:text-foreground"
            aria-label={t("files.ops.dl_archive")}
            title={t("files.ops.dl_archive")}
          >
            <Archive className="h-4 w-4" />
          </a>
        )}
        {!isDir && /\.(tar|tar\.gz|tgz|tar\.zst|tzst|zip)$/i.test(entry.name) && onExtract && (
          <button
            className="inline-flex p-1.5 text-muted-foreground hover:text-foreground"
            title={t("files.ops.extract")}
            aria-label={t("files.ops.extract")}
            onClick={(ev) => {
              ev.stopPropagation();
              onExtract(entry);
            }}
          >
            <FileArchive className="h-4 w-4" />
          </button>
        )}
        {!entry.symlink && onPermissions && (
          <button
            className="inline-flex p-1.5 text-muted-foreground hover:text-foreground"
            title={t("files.perm.title")}
            aria-label={t("files.perm.title")}
            onClick={(ev) => {
              ev.stopPropagation();
              onPermissions(entry);
            }}
          >
            <ShieldCheck className="h-4 w-4" />
          </button>
        )}
        {!isDir && !entry.symlink && canWrite && onRename && (
          <button
            className="inline-flex p-1.5 text-muted-foreground hover:text-foreground"
            title={t("files.ops.rename")}
            aria-label={t("files.ops.rename")}
            onClick={(ev) => {
              ev.stopPropagation();
              onRename(entry);
            }}
          >
            <TextCursorInput className="h-4 w-4" />
          </button>
        )}
      </td>
    </tr>
  );
}
