import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X, Save, Trash2, FileWarning, Download, AlertTriangle, Clock, Check, Undo2, TerminalSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/LangProvider";
import { fmtDateTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { cn } from "@/lib/utils";
import { ApiError } from "@/lib/api";
import {
  editText,
  saveText,
  deleteFileText,
  browseDownloadUrl,
  versionHistoryKey,
  type SaveResponse,
} from "@/lib/files-api";
import type { FileRootDto } from "@/lib/files-api";
import { CodeEditor } from "./code-editor";
import { VersionsPanel } from "./versions-panel";

/**
 * T5-FM-EDIT §6: the whole editing workflow for ONE file.
 *
 * The CAS contract decides the UX, not the other way round:
 *  - GET /text hands back `etag` (our pointer token). Every save sends it as
 *    If-Match. 409 opens the three-way choice (keep mine / reload theirs /
 *    download mine), built from the payload {yourHash, currentHash}.
 *  - A 428 (token lost) heals transparently: refetch, retry ONCE with the
 *    fresh token. The user never sees a protocol error they cannot fix.
 *  - dirty ⇒ beforeunload + router blocker; while saving, both are disarmed.
 *  - `stale` (external edit detected) is a BADGE, never a block: RackMap is
 *    not the only writer on a local disk, and pretending otherwise would lie.
 *
 * `navVersion` renders a HISTORICAL version read-only in the same pane with a
 * loud banner; "back to current" is one click, restoring goes through the
 * versions panel (a NEW version, never a rewind).
 */

export interface OpenedFile {
  path: string;
  name: string;
  mimeType: string | null;
}

interface Props {
  root: FileRootDto;
  file: OpenedFile;
  canWrite: boolean;
  /** fm-transfer: the 413 hand-off offers "give me the command" only to file.command holders. */
  canCommand?: boolean;
  onTransfer?: () => void;
  onClose: () => void;
}

interface ConflictState {
  theirText: string | null;
  yourHash?: string | null;
  currentHash?: string | null;
}

interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    download?: string;
    command?: string;
    deleted?: boolean;
    currentHash?: string | null;
    currentVerId?: number | null;
    yourHash?: string | null;
  };
}

export function EditorPane({ root, file, canWrite, canCommand = false, onTransfer, onClose }: Props) {
  const t = useT();
  const locale = getActiveLocale();
  const qc = useQueryClient();
  const readOnlyRoot = root.readOnly;

  const [navVersion, setNavVersion] = useState<number | null>(null);
  const historical = navVersion != null;
  const editable = canWrite && !readOnlyRoot && !historical;

  const q = useQuery({
    queryKey: ["files", "text", root.slug, file.path, navVersion ?? "cur"],
    queryFn: () => editText(root.slug, file.path, navVersion ?? undefined),
    retry: (count, err) => !(err instanceof ApiError && [404, 409, 413, 415, 428].includes(err.status)) && count < 2,
  });

  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const serverText = q.data?.text;
  const dirty = !historical && draft != null && serverText != null && draft !== serverText;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  // Path switch resets everything transient (mount key covers root changes).
  useEffect(() => {
    setDraft(null);
    setConflict(null);
    setErrorMsg(null);
    setNavVersion(null);
  }, [file.path, root.slug]);

  const invalidate = useCallback(() => {
    void qc.invalidateQueries({ queryKey: versionHistoryKey(root.slug, file.path) });
    void qc.invalidateQueries({ queryKey: ["files", "list", root.slug] });
    void qc.invalidateQueries({ queryKey: ["files", "text", root.slug, file.path] });
  }, [qc, root.slug, file.path]);

  const doSave = useCallback(async (): Promise<boolean> => {
    if (!editable || !dirty || saving) return false;
    const content = draft ?? "";
    setSaving(true);
    setErrorMsg(null);
    const trySave = async (etag: string | null): Promise<SaveResponse> => saveText(root.slug, file.path, content, etag);
    try {
      await trySave(q.data?.etag ?? null);
      setDraft(null);
      invalidate();
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 2500);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = (err.body ?? {}) as ApiErrorBody;
        // Fetch THEIR current text so the dialog is never an informed-blind merge.
        let theirText: string | null = null;
        try {
          theirText = (await editText(root.slug, file.path)).text;
        } catch {
          theirText = null; // deleted meanwhile: the dialog still offers the other two exits
        }
        setConflict({ theirText, yourHash: body.error?.yourHash, currentHash: body.error?.currentHash ?? null });
        return false;
      }
      if (err instanceof ApiError && err.status === 428) {
        // Lost the token (rare). Re-read and re-apply OUR text exactly once.
        try {
          const fresh = await editText(root.slug, file.path);
          await trySave(fresh.etag);
          setDraft(null);
          invalidate();
          setSavedFlash(true);
          window.setTimeout(() => setSavedFlash(false), 2500);
          return true;
        } catch (err2) {
          setErrorMsg(err2 instanceof Error ? err2.message : String(err2));
          return false;
        }
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }, [editable, dirty, saving, draft, root.slug, file.path, q, invalidate]);

  // Ctrl/Cmd-S anywhere in the pane (CodeMirror's own keymap covers focus
  // inside the editor; both funnel into the same guarded save).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void doSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doSave]);

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  // In-app navigation must not silently discard unsaved bytes.
  useBlocker({
    shouldBlockFn: () => (dirtyRef.current ? !window.confirm(t("files.editor.block_nav")) : false),
    enableBeforeUnload: () => dirtyRef.current,
    disabled: !dirty,
  });

  const headError = useMemo(() => {
    const e = q.error;
    if (!e) return null;
    if (!(e instanceof ApiError)) return { status: 0, message: String(e), body: {} as ApiErrorBody };
    return { status: e.status, message: e.message, body: (e.body ?? {}) as ApiErrorBody };
  }, [q.error]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="editor-pane">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <span className="truncate font-medium" dir="auto" title={file.path}>
            {file.path}
          </span>
          {historical && (
            <Badge variant="outline" className="shrink-0 border-amber-400/40 text-[10px] text-amber-400">
              {t("files.editor.history_badge", { vars: { id: String(navVersion) } })}
            </Badge>
          )}
          {!historical && q.data?.stale && (
            <Badge variant="outline" className="shrink-0 text-[10px]" title={t("files.editor.stale_hint")}>
              <AlertTriangle className="mr-1 h-3 w-3" />
              {t("files.editor.stale")}
            </Badge>
          )}
          {dirty && <Badge variant="outline" className="shrink-0 text-[10px] text-amber-300">{t("files.editor.unsaved")}</Badge>}
          {savedFlash && !dirty && (
            <span className="flex shrink-0 items-center gap-1 text-[11px] text-emerald-400">
              <Check className="h-3 w-3" /> {t("files.editor.saved")}
            </span>
          )}
        </div>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {editable && (
            <Button size="sm" onClick={() => void doSave()} disabled={!dirty || saving}>
              <Save className="mr-1 h-3.5 w-3.5" />
              {saving ? t("common.btn_saving") : t("files.editor.save")}
            </Button>
          )}
          {canWrite && !readOnlyRoot && !historical && (
            <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)} title={t("files.editor.delete")} aria-label={t("files.editor.delete")}>
              <Trash2 className="h-3.5 w-3.5 text-destructive" />
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose} aria-label={t("files.editor.close")} title={t("files.editor.close")}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </span>
      </div>

      {errorMsg && <div className="border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{errorMsg}</div>}

      {q.isPending && (
        <div className="space-y-2 p-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      )}

      {headError && !q.isPending && (
        <div className="flex-1 overflow-auto p-6">
          <FileWarning className="mb-2 h-8 w-8 text-amber-400" />
          {headError.status === 413 ? (
            <div className="max-w-lg space-y-2 text-sm">
              <div>{t("files.editor.toolarge")}</div>
              <div className="text-muted-foreground">{headError.message}</div>
              {headError.body.error?.download && (
                <a className="inline-flex items-center gap-1 text-primary hover:underline" href={headError.body.error.download}>
                  <Download className="h-4 w-4" /> {t("files.editor.download_instead")}
                </a>
              )}
              {headError.body.error?.command && <div className="font-mono text-[11px] text-muted-foreground">{headError.body.error.command}</div>}
              {canCommand && onTransfer && (
                <div>
                  <Button size="sm" variant="outline" onClick={onTransfer}>
                    <TerminalSquare className="h-4 w-4" /> {t("files.transfer_get_command")}
                  </Button>
                  <p className="mt-1 text-xs text-muted-foreground">{t("files.transfer_too_large_hint")}</p>
                </div>
              )}
            </div>
          ) : headError.status === 415 ? (
            <div className="max-w-lg space-y-2 text-sm">
              <div>{t("files.editor.binary")}</div>
              <a className="inline-flex items-center gap-1 text-primary hover:underline" href={browseDownloadUrl(root.slug, file.path)}>
                <Download className="h-4 w-4" /> {t("files.editor.download_instead")}
              </a>
            </div>
          ) : headError.status === 404 && headError.body.error?.deleted ? (
            <div className="max-w-lg space-y-2 text-sm">
              <div>{t("files.editor.deleted")}</div>
              <div className="text-muted-foreground">{t("files.editor.deleted_hint")}</div>
            </div>
          ) : headError.status === 404 ? (
            <div className="text-sm">{t("files.editor.notfound")}</div>
          ) : (
            <div className="text-sm text-destructive">{headError.message}</div>
          )}
        </div>
      )}

      {q.data && !headError && (
        <>
          <div className="flex min-h-0 flex-1">
            <div className="flex min-w-0 flex-1 flex-col">
              {readOnlyRoot && !historical && <div className="border-b border-white/10 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-300">{t("files.editor.readonly_root")}</div>}
              <div className="min-h-0 flex-1">
                <CodeEditor
                  fileName={file.path}
                  mimeType={file.mimeType}
                  value={draft ?? serverText ?? ""}
                  onChange={editable ? (s) => setDraft(s) : undefined}
                  onSave={() => void doSave()}
                  readOnly={!editable}
                />
              </div>
              <div className="flex items-center gap-3 border-t border-white/10 px-3 py-1 text-[11px] text-muted-foreground">
                <span className="tabular-nums">{q.data.bytes} B</span>
                {q.data.mtime && (
                  <span className="flex items-center gap-1">
                    <Clock className="h-3 w-3" /> {fmtDateTime(locale, q.data.mtime)}
                  </span>
                )}
                {q.data.etag && (
                  <span className="truncate font-mono" title={q.data.etag}>
                    {q.data.etag.slice(0, 13)}…
                  </span>
                )}
                <span className="ml-auto">{t("files.editor.cas_hint")}</span>
              </div>
            </div>
            <div className="hidden w-72 shrink-0 border-l border-white/10 lg:flex lg:flex-col xl:w-80">
              <VersionsPanel
                ident={root.slug}
                path={file.path}
                rootReadOnly={readOnlyRoot}
                canWrite={canWrite}
                onOpenVersion={(vid) => {
                  setConflict(null);
                  setErrorMsg(null);
                  setDraft(null);
                  setNavVersion(vid);
                }}
                onRestored={() => {
                  setNavVersion(null);
                  void q.refetch();
                }}
              />
            </div>
          </div>
          {historical && (
            <div className="flex items-center gap-2 border-t border-primary/30 bg-primary/5 px-3 py-1.5 text-xs">
              <Clock className="h-3.5 w-3.5" /> {t("files.editor.history_body")}
              <button className="ml-auto flex items-center gap-1 text-primary hover:underline" onClick={() => setNavVersion(null)}>
                <Undo2 className="h-3.5 w-3.5" /> {t("files.editor.back_to_current")}
              </button>
            </div>
          )}
        </>
      )}

      <ConflictDialog
        conflict={conflict}
        mine={draft ?? ""}
        onClose={() => setConflict(null)}
        onKeepMine={async () => {
          if (!conflict) return;
          // Deliberate override: force OUR draft over THEIRS by CASing against
          // the token from the 409 payload (the CURRENT pointer). A null
          // currentHash means the pointer moved to a delete marker — the route
          // treats a write onto a marker as a legitimate new-version save.
          const base = conflict.currentHash;
          setConflict(null);
          setSaving(true);
          try {
            await saveText(root.slug, file.path, draft ?? "", base);
            setDraft(null);
            invalidate();
          } catch (err) {
            setErrorMsg(err instanceof Error ? err.message : String(err));
          } finally {
            setSaving(false);
          }
        }}
        onReloadTheirs={() => {
          setDraft(null);
          setConflict(null);
          void q.refetch();
        }}
      />

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("files.editor.delete_title")}</DialogTitle>
          </DialogHeader>
          <div className="text-sm text-muted-foreground">{t("files.editor.delete_body", { vars: { path: file.path } })}</div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              {t("common.btn_cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={async () => {
                try {
                  await deleteFileText(root.slug, file.path);
                  invalidate();
                  setConfirmDelete(false);
                  onClose();
                } catch (err) {
                  setErrorMsg(err instanceof Error ? err.message : String(err));
                  setConfirmDelete(false);
                }
              }}
            >
              {t("files.editor.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );

  function ConflictDialog({
    conflict,
    mine,
    onClose,
    onKeepMine,
    onReloadTheirs,
  }: {
    conflict: ConflictState | null;
    mine: string;
    onClose: () => void;
    onKeepMine: () => void;
    onReloadTheirs: () => void;
  }) {
    if (!conflict) return null;
    const downloadName = file.name || "mine.txt";
    return (
      <Dialog open onOpenChange={(o) => !o && onClose()}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("files.editor.conflict_title")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">{t("files.editor.conflict_body")}</p>
            <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-2">
              <div className="rounded border border-white/10 bg-black/20 p-2">
                <div className="mb-1 font-semibold text-amber-300">{t("files.editor.conflict_mine")}</div>
                <div className="max-h-40 overflow-auto whitespace-pre-wrap font-mono">{mine.slice(0, 4000)}</div>
              </div>
              <div className="rounded border border-white/10 bg-black/20 p-2">
                <div className="mb-1 font-semibold text-sky-300">{t("files.editor.conflict_theirs")}</div>
                <div className="max-h-40 overflow-auto whitespace-pre-wrap font-mono">{conflict.theirText?.slice(0, 4000) ?? "—"}</div>
              </div>
            </div>
            <div className="font-mono text-[10px] text-muted-foreground">
              {conflict.yourHash?.slice(0, 17)}… → {conflict.currentHash?.slice(0, 17)}…
            </div>
          </div>
          <DialogFooter className="flex-wrap gap-2">
            <a
              className={cn("inline-flex items-center gap-1 rounded-md border border-white/15 px-3 py-1.5 text-xs hover:bg-white/5")}
              href={`data:text/plain;charset=utf-8,${encodeURIComponent(mine)}`}
              download={downloadName}
            >
              <Download className="h-3.5 w-3.5" /> {t("files.editor.conflict_download")}
            </a>
            <Button variant="outline" onClick={onReloadTheirs}>
              {t("files.editor.conflict_reload")}
            </Button>
            <Button variant="destructive" onClick={onKeepMine}>
              {t("files.editor.conflict_keep")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
}
