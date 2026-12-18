import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, File as FileIcon, FileText, Folder, FolderOpen, AlertTriangle, RefreshCw, EyeOff, PencilLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/LangProvider";
import { fmtBytes, fmtDateTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { cn } from "@/lib/utils";
import { browseList, browseDownloadUrl, filesKeys, type FileRootDto, type VfsEntry } from "@/lib/files-api";
import { kindOf } from "./kinds";
import { EditorPane, type OpenedFile } from "./editor-pane";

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
export function Browser({ root, canWrite = false }: { root: FileRootDto; canWrite?: boolean }) {
  const [openFile, setOpenFile] = useState<OpenedFile | null>(null);
  if (openFile) {
    return <EditorPane root={root} file={openFile} canWrite={canWrite} onClose={() => setOpenFile(null)} />;
  }
  return <ListPane root={root} canWrite={canWrite} onOpen={setOpenFile} />;
}

function ListPane({ root, canWrite, onOpen }: { root: FileRootDto; canWrite: boolean; onOpen: (f: OpenedFile) => void }) {
  const t = useT();
  const locale = getActiveLocale();
  const [dir, setDir] = useState("");
  // dir -> continuation token already requested (empty string key present = no
  // more pages OR not loaded; the token value itself drives the second query).
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [hidden, setHidden] = useState(false);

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
        <Button variant="ghost" size="sm" onClick={() => setHidden((v) => !v)} title={t("files.list.toggle_hidden")}>
          <EyeOff className={cn("h-4 w-4", hidden && "text-amber-400")} />
        </Button>
        <Button variant="ghost" size="sm" onClick={refresh} title={t("common.btn_refresh")}>
          <RefreshCw className={cn("h-4 w-4", first.isFetching && "animate-spin")} />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-card/90 backdrop-blur text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-4 py-2 font-medium">{t("files.list.name")}</th>
              <th className="px-4 py-2 font-medium text-right">{t("files.list.size")}</th>
              <th className="px-4 py-2 font-medium text-right">{t("files.list.modified")}</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            {entries.length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-10 text-center text-muted-foreground">
                  {t("files.list.empty")}
                </td>
              </tr>
            )}
            {entries.map((e) => (
              <Row key={e.path} entry={e} root={root} locale={locale} onOpen={openDir} canWrite={canWrite} onOpenFile={onOpen} />
            ))}
          </tbody>
        </table>
        {merged?.first.nextToken && (
          <div className="p-3 text-center">
            <Button variant="outline" size="sm" onClick={loadMore} disabled={next.isFetching}>
              {next.isFetching ? t("common.btn_saving") : t("files.list.load_more")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({
  entry,
  root,
  locale,
  onOpen,
  canWrite,
  onOpenFile,
}: {
  entry: VfsEntry;
  root: FileRootDto;
  locale: string;
  onOpen: (p: string) => void;
  canWrite: boolean;
  onOpenFile: (f: OpenedFile) => void;
}) {
  const t = useT();
  const isDir = entry.type === "dir";
  const kind = useMemo(() => (isDir ? "dir" : kindOf(entry.name, entry.mimeType).kind), [isDir, entry.name, entry.mimeType]);
  const Icon = isDir ? (entry.virtualDir ? Folder : FolderOpen) : entry.symlink ? FileIcon : kind === "text" || kind === "code" ? FileText : FileIcon;

  return (
    <tr
      className={cn("border-t border-white/5 hover:bg-white/5", isDir && "cursor-pointer")}
      onClick={isDir ? () => onOpen(entry.path) : undefined}
    >
      <td className="px-4 py-1.5">
        <span className="flex items-center gap-2 min-w-0">
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate" dir="auto" title={entry.path}>
            {entry.name}
          </span>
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
        {!isDir && (
          <>
            {!entry.symlink && (kind === "text" || kind === "code") && (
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
          </>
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
      </td>
    </tr>
  );
}
