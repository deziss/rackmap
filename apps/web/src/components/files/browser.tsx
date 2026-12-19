import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Download, File as FileIcon, FileText, Folder, FolderOpen, AlertTriangle, RefreshCw, EyeOff, Images, List, HardDrive, PencilLine, Archive, FileArchive, TextCursorInput, TerminalSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/LangProvider";
import { fmtBytes, fmtDateTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { cn } from "@/lib/utils";
import { fetchPreferences, updatePreferences } from "@/lib/queries";
import { browseList, browseDownloadUrl, browseDownloadArchivedUrl, filesKeys, type FileRootDto, type VfsEntry } from "@/lib/files-api";
import { kindOf } from "./kinds";
import { Gallery } from "./gallery";
import { Lightbox } from "./lightbox";
import { MountsView } from "./mounts-view";
import { emptySelection, selectAllIn, selectionOf, toggleInSelection, type FileSelection } from "./selection";
import { EditorPane, type OpenedFile } from "./editor-pane";
import { MutateToolbar, MutateDialog, canMutate, type MutateCtx } from "./mutate-dialogs";
import type { Clipboard, MutateDialogKind } from "./mutate-core";
import { TransferDialog } from "./transfer-dialog";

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
 */
/**
 * T5-FM-EDIT: opening a file REPLACES the list in this same pane (list state
 * lives in ListPane and survives behind <EditorPane>; closing returns to the
 * same directory). One pane, one focus — no modal-on-modal file UI. The split
 * into two components is hook-order discipline, not taste: EditorPane owns
 * its queries, so the list's hooks must retire with the list.
 */
export function Browser({
  root,
  canWrite = false,
  canDownload = false,
  canCommand = false,
  onSelectRoot,
}: {
  root: FileRootDto;
  canWrite?: boolean;
  canDownload?: boolean;
  canCommand?: boolean;
  onSelectRoot?: (slug: string) => void;
}) {
  const [openFile, setOpenFile] = useState<OpenedFile | null>(null);
  // fm-transfer: ONE dialog host for the whole browser — the selection bar,
  // the lightbox and the editor's 413 hand-off all open the same instance with
  // different paths. null = closed; [] never happens (an open dialog always
  // names at least the root itself).
  const [transferPaths, setTransferPaths] = useState<string[] | null>(null);
  const queryClient = useQueryClient();
  return (
    <>
      {openFile ? (
        <EditorPane
          root={root}
          file={openFile}
          canWrite={canWrite}
          canCommand={canCommand}
          onTransfer={canCommand ? () => setTransferPaths([openFile.path]) : undefined}
          onClose={() => setOpenFile(null)}
        />
      ) : (
        <ListPane root={root} canWrite={canWrite} canCommand={canCommand} onSelectRoot={onSelectRoot} onOpen={setOpenFile} onTransfer={setTransferPaths} />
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

function ListPane({ root, canWrite, canCommand, onSelectRoot, onOpen, onTransfer }: { root: FileRootDto; canWrite: boolean; canCommand: boolean; onSelectRoot?: (slug: string) => void; onOpen: (f: OpenedFile) => void; onTransfer: (paths: string[]) => void }) {
  const t = useT();
  const locale = getActiveLocale();
  const [dir, setDir] = useState("");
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

  const token = dir in tokens ? tokens[dir] : undefined;
  const first = useQuery({
    queryKey: filesKeys.list(root.slug, dir),
    queryFn: () => browseList(root.slug, dir, undefined, hidden),
  });
  const next = useQuery({
    queryKey: filesKeys.list(root.slug, dir, token),
    queryFn: () => browseList(root.slug, dir, token, hidden),
    enabled: !!token,
  });

  // Pages accumulate per directory; a dir refresh (refetch first page) drops
  // the accumulated tail so stale continuations cannot linger.
  const merged = useMemo(() => {
    if (!first.data) return null;
    let list = first.data.entries;
    if (next.data && token) list = [...list, ...next.data.entries];
    return { first: first.data, list };
  }, [first.data, next.data, token]);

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

  function openDir(path: string) {
    setDir(path);
  }
  function loadMore() {
    if (merged?.first.nextToken) setTokens((tk) => ({ ...tk, [dir]: tk[dir] ?? merged.first.nextToken! }));
  }
  function refresh() {
    setTokens((tk) => {
      const rest = { ...tk };
      delete rest[dir];
      return rest;
    });
    void first.refetch();
  }

  if (first.isPending) {
    return (
      <div className="space-y-2 p-4">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-9 w-full" />
        ))}
      </div>
    );
  }
  if (first.error) {
    return (
      <div className="p-6 text-sm text-destructive flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        {first.error instanceof Error ? first.error.message : String(first.error)}
      </div>
    );
  }

  const entries = merged?.list ?? [];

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
        <button className={cn("hover:underline", dir === "" && "font-semibold")} onClick={() => setDir("")}>
          {root.name}
        </button>
        {crumbs.map((c, i) => {
          const path = crumbs.slice(0, i + 1).join("/");
          return (
            <span key={path} className="flex items-center gap-1">
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
              <button className={cn("hover:underline", i === crumbs.length - 1 && "font-semibold")} onClick={() => setDir(path)}>
                {c}
              </button>
            </span>
          );
        })}
        <span className="flex-1" />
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
        <Button variant="ghost" size="sm" onClick={refresh} title={t("common.btn_refresh")}>
          <RefreshCw className={cn("h-4 w-4", first.isFetching && "animate-spin")} />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {view === "mounts" && root.kind === "ssh" ? (
          <MountsView root={root} onOpenRoot={onSelectRoot} />
        ) : view === "gallery" ? (
          <Gallery
            root={root}
            entries={entries}
            canRead
            featureOff={false}
            loading={false}
            hasMore={!!merged?.first.nextToken}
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
                <th className="px-4 py-2 font-medium text-right">{t("files.list.size")}</th>
                <th className="px-4 py-2 font-medium text-right">{t("files.list.modified")}</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center text-muted-foreground">
                    {t("files.list.empty")}
                  </td>
                </tr>
              )}
              {entries.map((e) => (
                <Row
                  key={e.path}
                  entry={e}
                  root={root}
                  locale={locale}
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
                  onOpenFile={onOpen}
                  onExtract={entryToDialog("extract")}
                  onRename={entryToDialog("rename")}
                />
              ))}
            </tbody>
          </table>
        )}
        {view !== "mounts" && merged?.first.nextToken && (
          <div className="p-3 text-center">
            <Button variant="outline" size="sm" onClick={loadMore} disabled={next.isFetching}>
              {next.isFetching ? t("common.btn_saving") : t("files.list.load_more")}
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
      <Lightbox root={root} entries={entries} openPath={openPath} onOpenPath={setOpenPath} canCommand={canCommand} onTransfer={(p) => onTransfer([p])} />
    </div>
  );
}

function Row({
  entry,
  root,
  locale,
  onOpen,
  selected,
  onToggle,
  onPreview,
  canWrite,
  onOpenFile,
  onExtract,
  onRename,
}: {
  entry: VfsEntry;
  root: FileRootDto;
  locale: string;
  onOpen: (p: string) => void;
  selected: boolean;
  onToggle?: (shift: boolean) => void;
  onPreview?: (e: VfsEntry) => void;
  canWrite: boolean;
  onOpenFile: (f: OpenedFile) => void;
  onExtract?: (e: VfsEntry) => void;
  onRename?: (e: VfsEntry) => void;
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
