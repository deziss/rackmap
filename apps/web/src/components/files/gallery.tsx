/**
 * fm-view — gallery grid for /files.
 *
 * Constraints this component exists to enforce (T5-FM-VIEW §2):
 *  - Cards render from VfsEntry ALONE: layout never waits on a media fetch.
 *  - Only IMAGES get fetched previews; video/audio/pdf show an icon+badge, so
 *    one page of a photo directory never fans out thousands of range requests.
 *  - Previews load lazily (IntersectionObserver when available) under a hard
 *    module-wide budget of ≤24 in flight, and every in-flight fetch is ABORTED
 *    on page change / unmount (14 GB shared box discipline).
 *  - Selection (checkbox, shift-range, ⌘A) flows through FileSelection so
 *    fm-ops's mutation dialogs consume the same model the list view will use.
 *  - Feature-off / no-permission / empty / "no media here" are real states
 *    with real copy, never a blank div.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Boxes,
  Download,
  FileQuestion,
  FileText,
  FileType,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Music,
  Presentation,
  ShieldAlert,
  Table2,
} from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/LangProvider";
import type { Translate } from "@/i18n/t";
import { browseDownloadUrl, type FileRootDto, type VfsEntry } from "@/lib/files-api";
import { CATEGORY_LABEL_KEY, entryKind } from "./media-kinds";
import { fetchPreview } from "./preview-fetch";
import { rangeInSelection, selectAllIn, toggleInSelection, type FileSelection } from "./selection";
import { cn } from "@/lib/utils";

/** Hard ceiling on simultaneous preview fetches per mounted page (§2). */
export const GALLERY_MAX_INFLIGHT = 24;

const KIND_ICON = {
  image: ImageIcon,
  video: Boxes,
  audio: Music,
  pdf: FileText,
  text: FileType,
  code: FileType,
  sheet: Table2,
  doc: Presentation,
  archive: Archive,
  dir: FolderOpen,
  binary: FileQuestion,
} as const;

export interface GalleryProps {
  root: Pick<FileRootDto, "slug" | "id" | "kind"> | null;
  entries: VfsEntry[];
  canRead: boolean;
  featureOff: boolean;
  loading: boolean;
  hasMore: boolean;
  selection: FileSelection;
  onSelectionChange: (sel: FileSelection) => void;
  onOpen: (entry: VfsEntry) => void;
  /** Directory identity: changing it cancels the previous page's fetches. */
  pageKey: string;
}

export function Gallery({ root, entries, canRead, featureOff, loading, hasMore, selection, onSelectionChange, onOpen, pageKey }: GalleryProps) {
  const t = useT();
  // shift-selection anchors on the most recent toggle of this directory.
  const lastAnchor = useRef<string | null>(null);

  const ident = root ? String(root.slug || root.id) : "";
  const kinds = useMemo(() => entries.map((e) => entryKind(e.name, e.mimeType)), [entries]);

  if (featureOff) {
    return <StatePanel title={t("files.disabled.title")} body={t("files.disabled.body")} />;
  }
  if (!canRead) {
    return <StatePanel title={t("files.gallery_no_access")} body="" />;
  }
  if (loading && entries.length === 0) {
    return (
      <div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" role="status" aria-busy="true">
        {Array.from({ length: 12 }).map((_, i) => (
          <Skeleton key={i} className="aspect-[4/3] w-full rounded-lg" />
        ))}
      </div>
    );
  }
  if (entries.length === 0) {
    return <StatePanel title={t("files.gallery_empty")} body="" />;
  }
  if (!kinds.some((k) => k === "image" || k === "video" || k === "audio" || k === "pdf")) {
    return <StatePanel title={t("files.gallery_empty_media")} body="" />;
  }

  const toggle = (path: string, shift: boolean) => {
    if (shift && lastAnchor.current) {
      onSelectionChange(rangeInSelection(selection, entries, lastAnchor.current, path));
    } else {
      onSelectionChange(toggleInSelection(selection, path));
      lastAnchor.current = path;
    }
  };

  return (
    <div
      className="min-h-0 flex-1 overflow-auto"
      onKeyDown={(e) => {
        // ⌘A / Ctrl+A selects everything currently listed — only inside the
        // grid, so a text field elsewhere keeps default behaviour.
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
          e.preventDefault();
          onSelectionChange(selectAllIn(entries));
        }
      }}
      tabIndex={-1}
    >
      <div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
        {entries.map((entry, i) => (
          <GalleryCard
            key={`${pageKey}:${entry.path}`}
            ident={ident}
            entry={entry}
            kind={kinds[i]}
            pageKey={pageKey}
            selected={selection.has(entry.path)}
            onToggle={toggle}
            onOpen={() => onOpen(entry)}
            t={t}
          />
        ))}
      </div>
      {hasMore && <div className="pb-4 text-center text-xs text-muted-foreground">{t("files.gallery_loading_more")}</div>}
    </div>
  );
}

function StatePanel({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-16 text-center" role="status">
      <ShieldAlert className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <p className="text-sm font-medium">{title}</p>
      {body ? <p className="max-w-md text-xs text-muted-foreground">{body}</p> : null}
    </div>
  );
}

interface CardProps {
  ident: string;
  entry: VfsEntry;
  kind: keyof typeof KIND_ICON;
  pageKey: string;
  selected: boolean;
  onToggle: (path: string, shift: boolean) => void;
  onOpen: () => void;
  t: Translate;
}

/** Only images preview here: fetching mp4 bodies for thumbnails is the exact
 * failure mode §2 forbids. Everything else stays kind-icon + badge. */
const THUMBNAIL_KINDS: ReadonlySet<string> = new Set(["image"]);

const GalleryCard = memo(function GalleryCard({ ident, entry, kind, pageKey, selected, onToggle, onOpen, t }: CardProps) {
  const holder = useRef<HTMLDivElement | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const Icon = KIND_ICON[kind] ?? FileQuestion;
  const wantThumb = entry.type === "file" && THUMBNAIL_KINDS.has(kind) && !entry.virtualDir && !entry.symlink && !!ident;

  const load = useCallback(
    async (signal: AbortSignal) => {
      const r = await fetchPreview(ident, entry.path, signal);
      if (signal.aborted) {
        if (r.ok) URL.revokeObjectURL(r.blobUrl);
        return;
      }
      if (r.ok) setUrl(r.blobUrl);
      else setFailed(true);
    },
    [ident, entry.path],
  );

  useEffect(() => {
    setUrl(null);
    setFailed(false);
    if (!wantThumb) return;
    const ctrl = new AbortController();
    const el = holder.current;
    const start = () => {
      if (!budgetTry()) {
        // over the ≤24 budget: retry until a slot frees or we unmount/page-away.
        const timer = setInterval(() => {
          if (ctrl.signal.aborted) return clearInterval(timer);
          if (budgetTry()) {
            clearInterval(timer);
            void load(ctrl.signal).finally(budgetRelease);
          }
        }, 300);
        ctrl.signal.addEventListener("abort", () => clearInterval(timer));
        return;
      }
      void load(ctrl.signal).finally(budgetRelease);
    };
    if (typeof IntersectionObserver === "undefined") {
      start();
    } else if (el) {
      const io = new IntersectionObserver(
        (rows) => {
          if (rows.some((r) => r.isIntersecting)) {
            io.disconnect();
            start();
          }
        },
        { rootMargin: "600px 0px" },
      );
      io.observe(el);
      return () => {
        io.disconnect();
        ctrl.abort();
      };
    } else {
      start();
    }
    return () => ctrl.abort();
  }, [wantThumb, load, pageKey]);

  // Revoke the object URL the moment this card forgets it (unmount or page swap).
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);

  const sizeStr = fmtSize(entry.bytes, t);
  const dateStr = entry.mtime ? new Date(entry.mtime).toLocaleDateString() : "";
  const isDir = entry.type === "dir";

  return (
    <div
      ref={holder}
      data-gallery-card={entry.path}
      className={cn(
        "group relative flex flex-col overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]",
        selected && "ring-2 ring-primary",
      )}
    >
      <button
        type="button"
        className="flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-black/20"
        onClick={isDir ? undefined : onOpen}
        aria-label={t("files.gallery_open_preview")}
        title={entry.utf8Name || entry.name}
      >
        {url ? (
          <img src={url} alt={t("files.gallery_alt", { name: entry.name })} loading="lazy" className="h-full w-full object-cover" />
        ) : failed || !wantThumb ? (
          <Icon className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
        ) : (
          <Skeleton className="h-full w-full rounded-none" />
        )}
      </button>

      <div className="flex items-center gap-2 px-2 py-1.5 text-xs">
        {!isDir && (
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggle(entry.path, false)}
            onClick={(e) => {
              if ((e as unknown as MouseEvent).shiftKey) {
                e.preventDefault();
                onToggle(entry.path, true);
              }
            }}
            aria-label={t("files.gallery_select", { name: entry.name })}
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium" dir="auto" title={entry.path}>
            {entry.name}
          </p>
          <p className="truncate text-[11px] text-muted-foreground">
            {sizeStr}
            {dateStr ? ` · ${dateStr}` : ""}
          </p>
        </div>
      </div>

      {/* badges carry text, never colour alone: prefix / shortcut / kind */}
      <div className="pointer-events-none absolute right-1.5 top-1.5 flex max-w-[85%] flex-wrap justify-end gap-1">
        {entry.virtualDir && <Badge>{t("files.list.virtual")}</Badge>}
        {entry.symlink && (
          <span className="flex items-center gap-1" title={entry.symlinkTarget ?? ""}>
            <Badge>
              <Link2 className="h-3 w-3" aria-hidden="true" /> {t("files.list.link")}
            </Badge>
          </span>
        )}
        <Badge>{t(CATEGORY_LABEL_KEY[kind] ?? "files.kind.other")}</Badge>
      </div>

      {!isDir && (
        <a
          href={browseDownloadUrl(ident, entry.path)}
          className="absolute bottom-10 right-1.5 rounded bg-black/70 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          aria-label={t("files.list.download")}
          onClick={(e) => e.stopPropagation()}
        >
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      )}
    </div>
  );
});

function Badge({ children }: { children: React.ReactNode }) {
  return <span className="rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">{children}</span>;
}

/** IEC sizes for gallery/lightbox captions (browser.tsx uses fmtBytes; both stay honest). */
export function fmtSize(n: number | null, _t?: Translate): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  const u = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
}

/* ── module-wide in-flight budget: ≤24 concurrent previews across ALL cards ─ */
let inFlight = 0;
export function budgetTry(): boolean {
  if (inFlight >= GALLERY_MAX_INFLIGHT) return false;
  inFlight++;
  return true;
}
export function budgetRelease(): void {
  inFlight = Math.max(0, inFlight - 1);
}
/** test seam */
export function budgetReset(): void {
  inFlight = 0;
}
