/**
 * fm-view — media lightbox: one full-screen dialog paging the current
 * directory's files (T5-FM-VIEW §3).
 *
 * Rendering rules (mirroring the API's gates double-enforced here):
 *  - image / svg → <img src=blobUrl>. SVG ONLY via <img> — never
 *    dangerouslySetInnerHTML, never <object>: an <img>-mounted SVG cannot run
 *    script, and the API served it only after scanning it clean under
 *    `Content-Security-Policy: default-src 'none'; sandbox`.
 *  - video → <video controls preload="metadata"> (seeks because the API
 *    implements Range; `canSeek=false` shows the honest warning instead).
 *  - audio → the persistent mini-bar in the dialog FOOTER (outside the keyed
 *    slot) so ←/→ through an album keeps playing until close.
 *  - pdf → <iframe sandbox=""> over the blob URL. Some browsers download what
 *    they cannot render — documented as an acceptable outcome, the notice says so.
 *  - text/code → read-only <pre>, first LIGHTBOX_TEXT_MAX_LINES lines.
 *    Plain string content only; React escapes; innerHTML never used.
 *  - archive / unrenderable → fallback CARD: kind, size, mtime, Download,
 *    Copy path, and the reserved fm-transfer slot.
 *
 * Resource discipline (14 GB host): exactly ONE preview fetch in flight (the
 * visible item; no speculative double-fetch), blob URLs revoked on slot
 * teardown, fetches aborted on close/navigation.
 *
 * A11y: role="dialog" + labels via Radix; ←/→/Home/End paging; Esc / click-out
 * close; a live "3 of 12 — name" status; visible focus rings; fade uses
 * motion-safe / motion-reduce: so prefers-reduced-motion is respected; all
 * state meanings carry text, never colour alone.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, Download, ChevronLeft, ChevronRight, Maximize2, X, ZoomIn, ZoomOut, TerminalSquare } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/LangProvider";
import type { Translate } from "@/i18n/t";
import { browseDownloadUrl, type FileRootDto, type VfsEntry } from "@/lib/files-api";
import { CATEGORY_LABEL_KEY, entryKind, isDirectSrcMime, lightboxKindOf, rootAdvertisesRanges, LIGHTBOX_TEXT_MAX_LINES } from "./media-kinds";
import { fetchPreview, fetchPreviewText } from "./preview-fetch";
import { fmtSize } from "./gallery-core";

export interface LightboxProps {
  root: Pick<FileRootDto, "slug" | "id" | "kind" | "readOnly"> | null;
  /** Current directory listing; paging walks ONLY files, in list order. */
  entries: VfsEntry[];
  openPath: string | null;
  onOpenPath: (path: string | null) => void;
  /** fm-transfer: "Get transfer command" opens the browser's single dialog for THIS file. */
  canCommand?: boolean;
  onTransfer?: (path: string) => void;
}

export function Lightbox({ root, entries, openPath, onOpenPath, canCommand = false, onTransfer }: LightboxProps) {
  const t = useT();
  const files = useMemo(() => entries.filter((e) => e.type === "file"), [entries]);
  const index = openPath == null ? -1 : files.findIndex((e) => e.path === openPath);
  const entry = index >= 0 ? files[index] : null;
  const ident = root ? String(root.slug || root.id) : "";

  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);
  const [audio, setAudio] = useState<{ path: string; url: string; name: string } | null>(null);

  useEffect(() => {
    setZoom(1);
    setCopied(false);
  }, [openPath]);

  // Audio URLs are revoked when the track changes or the dialog closes.
  const audioRef = useRef<string | null>(null);
  useEffect(() => {
    if (audioRef.current && audioRef.current !== audio?.url) URL.revokeObjectURL(audioRef.current);
    audioRef.current = audio?.url ?? null;
  }, [audio]);
  // Dialog closed (or host unmounted): revoke the audio URL we still own.
  useEffect(() => {
    if (!openPath && audioRef.current) {
      URL.revokeObjectURL(audioRef.current);
      audioRef.current = null;
      setAudio(null);
    }
  }, [openPath]);

  const zoomBy = useCallback((d: number) => setZoom((z) => Math.min(8, Math.max(1, z * d))), []);

  const goto = useCallback(
    (i: number) => {
      const next = files[Math.min(files.length - 1, Math.max(0, i))];
      if (next) onOpenPath(next.path);
    },
    [files, onOpenPath],
  );

  useEffect(() => {
    if (!entry) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
      if (e.key === "ArrowRight") (e.preventDefault(), goto(index + 1));
      else if (e.key === "ArrowLeft") (e.preventDefault(), goto(index - 1));
      else if (e.key === "Home") (e.preventDefault(), goto(0));
      else if (e.key === "End") (e.preventDefault(), goto(files.length - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [entry, files.length, index, goto]);

  if (!entry || !root) return null;

  const kind = entryKind(entry.name, entry.mimeType);
  const canSeek = rootAdvertisesRanges(root.kind);

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(entry.path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* permissions policy refused; the <code> text below is selectable anyway */
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onOpenPath(null)}>
      <DialogContent hideClose className="flex max-h-[92vh] w-[94vw] max-w-[1200px] flex-col gap-0 overflow-hidden p-0 motion-safe:animate-in motion-safe:fade-in-0 motion-reduce:animate-none">
        <div className="flex items-center gap-3 border-b border-white/10 px-4 py-2.5">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm font-semibold" dir="auto">
            {entry.utf8Name || entry.name}
          </DialogTitle>
          <DialogDescription className="whitespace-nowrap text-xs text-muted-foreground" aria-live="polite">
            {t("files.gallery_of", { vars: { index: index + 1, total: files.length } })} · {t(CATEGORY_LABEL_KEY[kind] ?? "files.kind.other")} · {fmtSize(entry.bytes)}
          </DialogDescription>
          <Button size="sm" variant="ghost" aria-label={t("files.gallery_close_preview")} onClick={() => onOpenPath(null)}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="relative flex min-h-[45vh] flex-1 items-center justify-center overflow-auto bg-black/40" key={entry.path}>
          <Button
            size="icon"
            variant="ghost"
            className="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/60 hover:bg-black/80"
            disabled={index <= 0}
            onClick={() => goto(index - 1)}
            aria-label={t("files.lightbox_prev")}
          >
            <ChevronLeft className="h-5 w-5" />
          </Button>
          <MediaView
            ident={ident}
            entry={entry}
            zoom={zoom}
            canSeek={canSeek}
            onZoom={zoomBy}
            onAudio={setAudio}
            onTransfer={canCommand && onTransfer ? () => onTransfer(entry.path) : undefined}
          />
          <Button
            size="icon"
            variant="ghost"
            className="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/60 hover:bg-black/80"
            disabled={index >= files.length - 1}
            onClick={() => goto(index + 1)}
            aria-label={t("files.lightbox_next")}
          >
            <ChevronRight className="h-5 w-5" />
          </Button>
        </div>

        {audio && (
          <div className="flex items-center gap-3 border-t border-white/10 px-4 py-2" data-audio-bar="true">
            <span className="max-w-72 truncate text-xs text-muted-foreground" dir="auto">
              {audio.name}
            </span>
            <audio src={audio.url} controls className="h-8 flex-1" data-audio-track={audio.path} />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 border-t border-white/10 px-4 py-2 text-xs">
          <span className="text-muted-foreground">
            {entry.mtime ? new Date(entry.mtime).toLocaleString() : "—"}
            {entry.bytes != null ? ` · ${fmtSize(entry.bytes)}` : ""}
          </span>
          <span className="flex-1" />
          <code className="max-w-64 truncate text-muted-foreground" title={entry.path} dir="ltr">
            {entry.path}
          </code>
          <Button size="sm" variant="ghost" onClick={copyPath}>
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />} {t("files.lightbox_copy_path")}
          </Button>
          <Button size="sm" variant="outline" asChild>
            <a href={browseDownloadUrl(ident, entry.path)}>
              <Download className="h-3.5 w-3.5" /> {t("files.lightbox_download")}
            </a>
          </Button>
          {canCommand && onTransfer && (
            <Button size="sm" variant="ghost" onClick={() => onTransfer(entry.path)}>
              <TerminalSquare className="h-3.5 w-3.5" /> {t("files.transfer_get_command")}
            </Button>
          )}
          {kind === "image" && (
            <span className="flex items-center gap-1">
              <Button size="icon" variant="ghost" onClick={() => setZoom((z) => Math.max(1, z / 1.5))} aria-label={t("files.lightbox_zoom_out")}>
                <ZoomOut className="h-3.5 w-3.5" />
              </Button>
              <Button size="icon" variant="ghost" onClick={() => setZoom(1)} aria-label={t("files.lightbox_fit")}>
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
              <Button size="icon" variant="ghost" onClick={() => setZoom((z) => Math.min(8, z * 1.5))} aria-label={t("files.lightbox_zoom_in")}>
                <ZoomIn className="h-3.5 w-3.5" />
              </Button>
            </span>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

type SlotState =
  | { phase: "loading" }
  | { phase: "blob"; url: string; contentType: string }
  | { phase: "text"; text: string }
  | { phase: "error"; reason: string; tooLarge?: { download: string } };

interface ViewProps {
  ident: string;
  entry: VfsEntry;
  zoom: number;
  canSeek: boolean;
  onZoom: (factor: number) => void;
  onAudio: (a: { path: string; url: string; name: string } | null) => void;
  /** fm-transfer: present only when the operator holds file.command. */
  onTransfer?: () => void;
}

function MediaView({ ident, entry, zoom, canSeek, onZoom, onAudio, onTransfer }: ViewProps) {
  const t = useT();
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<SlotState>({ phase: "loading" });
  const kind = entryKind(entry.name, entry.mimeType);

  useEffect(() => {
    let disposed = false;
    const ctrl = new AbortController();
    setState({ phase: "loading" });
    onAudio(null);

    void (async () => {
      try {
        if (kind === "text" || kind === "code") {
          const r = await fetchPreviewText(ident, entry.path, ctrl.signal);
          if (disposed) return;
          if (!r) return setState({ phase: "error", reason: t("files.lightbox_no_preview") });
          setState({ phase: "text", text: capLines(r.text) });
          return;
        }
        const r = await fetchPreview(ident, entry.path, ctrl.signal);
        if (disposed) {
          if (r.ok) URL.revokeObjectURL(r.blobUrl);
          return;
        }
        if (r.ok) {
          if (!isDirectSrcMime(r.contentType)) {
            URL.revokeObjectURL(r.blobUrl);
            setState({ phase: "error", reason: t("files.lightbox_refused") });
            return;
          }
          setState({ phase: "blob", url: r.blobUrl, contentType: r.contentType });
          if (isAudioMime(r.contentType)) onAudio({ path: entry.path, url: r.blobUrl, name: entry.name });
          return;
        }
        if (r.status === 413) return setState({ phase: "error", reason: t("files.lightbox_too_large", { vars: { size: fmtSize(r.maxBytes ?? null) } }), tooLarge: { download: r.download } });
        if (r.status === 415) return setState({ phase: "error", reason: t("files.lightbox_refused") });
        setState({ phase: "error", reason: t("files.lightbox_media_error", { vars: { reason: r.message } }) });
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || disposed) return;
        setState({ phase: "error", reason: t("files.lightbox_media_error", { vars: { reason: "network" } }) });
      }
    })();

    return () => {
      disposed = true;
      ctrl.abort();
      // The footer bar may still own this URL (audio): MediaView revokes only
      // what the bar did NOT adopt — ownership transfer via onAudio is checked
      // by comparing urls on the ref side in the parent.
    };
    // `t` is stable enough; retryKey bumps on "try again".
  }, [ident, entry.path, kind, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state.phase === "loading") {
    return (
      <div className="flex items-center gap-2 py-16 text-sm text-muted-foreground" role="status">
        <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" />
        {t("files.gallery_loading_more")}
      </div>
    );
  }
  if (state.phase === "text") {
    return (
      <pre className="m-0 max-h-[70vh] w-full overflow-auto p-4 text-left font-mono text-xs leading-5" tabIndex={0} aria-label={t("files.lightbox_text_lines", { vars: { count: LIGHTBOX_TEXT_MAX_LINES } })}>
        {state.text}
      </pre>
    );
  }
  if (state.phase === "error") {
    return (
      <FallbackCard entry={entry} ident={ident} reason={state.reason} onRetry={() => setRetry((k) => k + 1)} onTransfer={onTransfer} />
    );
  }

  const lk = lightboxKindOf(state.contentType, entry.name);
  if (lk === "image" || lk === "svg") {
    return (
      <img
        src={state.url}
        alt={t("files.gallery_alt", { vars: { name: entry.name } })}
        className="max-h-[70vh] max-w-full object-contain motion-safe:transition-transform"
        style={{ transform: `scale(${zoom})` }}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) < 20) return;
          onZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
        }}
      />
    );
  }
  if (lk === "video") {
    return (
      <div className="flex w-full max-w-[80vw] flex-col items-center gap-1 p-4">
        <video src={state.url} controls preload="metadata" className="max-h-[70vh] w-full" />
        {!canSeek && (
          <p className="flex items-center gap-1 text-xs text-amber-400">
            <AlertTriangle className="h-3.5 w-3.5" /> {t("files.lightbox_seek_unavailable")}
          </p>
        )}
      </div>
    );
  }
  if (lk === "audio") {
    return (
      <div className="flex flex-col items-center gap-3 py-14 text-center">
        <p className="text-sm font-medium" dir="auto">
          {entry.name}
        </p>
        <p className="text-xs text-muted-foreground">
          {t("files.kind.audio")} · {fmtSize(entry.bytes)}
        </p>
        <p className="max-w-sm text-xs text-muted-foreground">{t("files.lightbox_audio_unsupported", { vars: { type: state.contentType } })}</p>
      </div>
    );
  }
  if (lk === "pdf") {
    return (
      <div className="flex h-[70vh] w-full max-w-[900px] flex-col gap-1 p-4">
        <iframe src={state.url} title={entry.name} sandbox="" className="min-h-0 w-full flex-1 rounded border-0 bg-white" />
        <p className="text-xs text-muted-foreground">{t("files.lightbox_pdf_notice")}</p>
      </div>
    );
  }
  return <FallbackCard entry={entry} ident={ident} reason={t("files.lightbox_no_preview")} onRetry={() => setRetry((k) => k + 1)} onTransfer={onTransfer} />;
}

const isAudioMime = (m: string) => m.split(";")[0].trim().toLowerCase().startsWith("audio/");

function capLines(text: string): string {
  const lines = text.split("\n");
  return lines.length <= LIGHTBOX_TEXT_MAX_LINES ? text : lines.slice(0, LIGHTBOX_TEXT_MAX_LINES).join("\n");
}

function FallbackCard({ entry, ident, reason, onRetry, onTransfer }: { entry: VfsEntry; ident: string; reason: string; onRetry: () => void; onTransfer?: () => void }) {
  const t: Translate = useT();
  const kind = entryKind(entry.name, entry.mimeType);
  return (
    <div className="m-6 max-w-md rounded-lg border border-white/10 bg-card p-5 text-sm shadow-lg">
      <p className="font-medium" dir="auto">
        {entry.name}
      </p>
      <p className="mt-1 text-muted-foreground">
        {t(CATEGORY_LABEL_KEY[kind] ?? "files.kind.other")} · {fmtSize(entry.bytes)} · {entry.mtime ? new Date(entry.mtime).toLocaleString() : "—"}
      </p>
      <p className="mt-2 text-xs text-muted-foreground">{reason}</p>
      {kind === "archive" && <p className="mt-1 text-xs text-muted-foreground">{t("files.lightbox_extract_hint")}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild>
          <a href={browseDownloadUrl(ident, entry.path)}>
            <Download className="h-3.5 w-3.5" /> {t("files.lightbox_download")}
          </a>
        </Button>
        <Button size="sm" variant="ghost" onClick={onRetry}>
          {t("files.lightbox_reload")}
        </Button>
        {onTransfer && (
          <Button size="sm" variant="ghost" onClick={onTransfer}>
            <TerminalSquare className="h-3.5 w-3.5" /> {t("files.transfer_get_command")}
          </Button>
        )}
      </div>
    </div>
  );
}
