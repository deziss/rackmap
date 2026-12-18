import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { FolderPlus, Upload, Copy, Scissors, ClipboardPaste, Trash2, Archive, PencilLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n/LangProvider";
import type { Translate } from "@/i18n/t";
import { fmtBytes } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  filesKeys,
  opsMkdir,
  opsRename,
  opsCopy,
  opsMove,
  opsDelete,
  opsCompress,
  opsExtract,
  opsUpload,
  type FileRootDto,
  type VfsEntry,
  type OpResult,
  type ExtractResult,
} from "@/lib/files-api";
import type { FileSelection } from "./selection";
import {
  summarizeSelection,
  deleteNeedsRecursive,
  joinPath,
  pasteDestinations,
  clipboardUsable,
  summarizeResults,
  typedConfirmOk,
  planUpload,
  guessArchiveFormat,
  defaultArchiveName,
  defaultExtractDir,
  ARCHIVE_FORMAT_CHOICES,
  type ArchiveChoice,
  type Clipboard,
  type MutateDialogKind,
} from "./mutate-core";

/**
 * T5-FM-OPS mutation UI. One dialog component whose CONTENT is chosen by
 * `kind` — the browser keeps a single mutation surface, so no two dialogs can
 * stack. Every decision (destinations, sizes, clashing names, typed-confirm)
 * comes from mutate-core's pure functions; this file renders and calls.
 *
 * Rules the JSX enforces:
 *  - a write action only appears when the root can do it (capabilities.write
 *    && !readOnly): an absent button beats a grey 409 (brief §3);
 *  - destructive confirms state EXACTLY what is hit (count, sizes, folders)
 *    and recursive deletes gate on a checkbox AND typing the word;
 *  - results repeat atomic/partial per item — an s3 prefix move that was 40
 *    hidden operations is reported as exactly that.
 */

export interface MutateCtx {
  root: FileRootDto;
  dir: string;
  entries: VfsEntry[];
  selection: FileSelection;
  onSelectionClear: () => void;
  clipboard: Clipboard | null;
  onClipboard: (c: Clipboard | null) => void;
  onDone: () => void;
}

export const canMutate = (root: FileRootDto): boolean =>
  root.capabilities.write && !root.readOnly && root.enabled;

/* ------------------------------------------------------------ toolbar row */

const iconBtn =
  "inline-flex items-center gap-1 px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-white/10 rounded";

export function MutateToolbar({ ctx, onOpen }: { ctx: MutateCtx; onOpen: (k: MutateDialogKind) => void }) {
  const t = useT();
  if (!canMutate(ctx.root)) {
    return ctx.root.readOnly ? <span className="text-muted-foreground text-xs">{t("files.ops.readonly")}</span> : null;
  }
  const one = ctx.selection.count === 1;
  const some = ctx.selection.count > 0;
  const pasteReady = clipboardUsable(ctx.clipboard, ctx.root.slug);
  return (
    <>
      {some && (
        <>
          {one && (
            <button type="button" className={iconBtn} onClick={() => onOpen("rename")} title={t("files.ops.rename")}>
              <PencilLine className="h-3.5 w-3.5" />
              {t("files.ops.rename")}
            </button>
          )}
          <button type="button" className={iconBtn} onClick={() => onOpen("copy")} title={t("files.ops.copy")}>
            <Copy className="h-3.5 w-3.5" />
            {t("files.ops.copy")}
          </button>
          <button type="button" className={iconBtn} onClick={() => onOpen("cut")} title={t("files.ops.cut")}>
            <Scissors className="h-3.5 w-3.5" />
            {t("files.ops.cut")}
          </button>
          <button type="button" className={iconBtn} onClick={() => onOpen("compress")} title={t("files.ops.compress")}>
            <Archive className="h-3.5 w-3.5" />
            {one ? t("files.ops.compress") : t("files.ops.compress_n", { vars: { count: ctx.selection.count } })}
          </button>
          <button type="button" className={cn(iconBtn, "text-destructive hover:text-destructive")} onClick={() => onOpen("delete")}>
            <Trash2 className="h-3.5 w-3.5" />
            {t("files.ops.delete")}
          </button>
        </>
      )}
      {pasteReady && (
        <button
          type="button"
          className={cn(iconBtn, "text-primary")}
          onClick={() => onOpen("paste")}
          title={t("files.ops.paste_hint", { vars: { mode: ctx.clipboard!.mode } })}
        >
          <ClipboardPaste className="h-3.5 w-3.5" />
          {t("files.ops.paste_n", { vars: { count: ctx.clipboard!.paths.length } })}
        </button>
      )}
      <button type="button" className={iconBtn} onClick={() => onOpen("mkdir")} title={t("files.ops.mkdir")}>
        <FolderPlus className="h-3.5 w-3.5" />
        {t("files.ops.mkdir")}
      </button>
      <button type="button" className={iconBtn} onClick={() => onOpen("upload")} title={t("files.ops.upload")}>
        <Upload className="h-3.5 w-3.5" />
        {t("files.ops.upload")}
      </button>
    </>
  );
}

/* ---------------------------------------------------------- dialog shell */

export function MutateDialog({ ctx, kind }: { ctx: MutateCtx; kind: MutateDialogKind }) {
  return (
    <Dialog open onOpenChange={(o) => !o && ctx.onDone()}>
      <DialogContent className="max-w-lg">
        {/* key=kind resets inner form state: a compress form never inherits a
            delete dialog's typed confirmation. */}
        <DialogBody key={kind} ctx={ctx} kind={kind} />
      </DialogContent>
    </Dialog>
  );
}

function DialogBody({ ctx, kind }: { ctx: MutateCtx; kind: MutateDialogKind }) {
  switch (kind) {
    case "mkdir":
      return <MkdirForm ctx={ctx} />;
    case "rename":
      return <RenameForm ctx={ctx} />;
    case "delete":
      return <DeleteForm ctx={ctx} />;
    case "copy":
      return <CopyForm ctx={ctx} />;
    case "cut":
      return <CutForm ctx={ctx} />;
    case "move":
      return <CopyForm ctx={ctx} mode="move" />;
    case "paste":
      return <PasteForm ctx={ctx} />;
    case "compress":
      return <CompressForm ctx={ctx} />;
    case "extract":
      return <ExtractForm ctx={ctx} />;
    case "upload":
      return <UploadForm ctx={ctx} />;
  }
  return null;
}

/* ------------------------------------------------------------- plumbing */

function useAsync() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

function useRefresh() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: filesKeys.all });
}

/* ------------------------------------------------------- results surface */

function ResultsView({ t, results }: { t: Translate; results: OpResult[] }) {
  const s = summarizeResults(results);
  return (
    <div className="space-y-1 text-sm" role="status">
      {s.failed === 0 ? (
        <p className="text-muted-foreground">{t("files.ops.results_ok", { vars: { n: s.total } })}</p>
      ) : (
        <p className="text-destructive">{t("files.ops.results_failed", { vars: { failed: s.failed, total: s.total } })}</p>
      )}
      {s.nonAtomic > 0 && <p className="text-amber-400">{t("files.ops.results_non_atomic", { vars: { n: s.nonAtomic } })}</p>}
      {s.partial > 0 && <p className="text-amber-400">{t("files.ops.results_partial")}</p>}
      <ul className="max-h-40 space-y-0.5 overflow-auto text-xs">
        {results.map((r, i) => (
          <li key={i} className={cn("flex gap-2", r.ok ? "text-muted-foreground" : "text-destructive")} dir="auto">
            <span>{r.ok ? "✓" : "✕"}</span>
            <span className="truncate" title={r.path}>
              {r.path}
            </span>
            {!r.ok && <span className="shrink-0">{r.error?.message ?? r.error?.code}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------------------------------------------------------------- mkdir */

function MkdirForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const [name, setName] = useState("");
  const [results, setResults] = useState<OpResult[] | null>(null);
  const target = joinPath(ctx.dir, name.trim());
  const submit = () =>
    run(async () => {
      const r = await opsMkdir(ctx.root.slug, target);
      setResults([r]);
      refresh();
    });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.mkdir_title")}</DialogTitle>
        <DialogDescription>{ctx.dir === "" ? ctx.root.name : `${ctx.root.name}/${ctx.dir}`}</DialogDescription>
      </DialogHeader>
      {results ? (
        <ResultsView t={t} results={results} />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="ops-mkdir-name">{t("files.ops.name_label")}</Label>
          <Input
            id="ops-mkdir-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
            onKeyDown={(e) => e.key === "Enter" && name.trim() && submit()}
          />
          <p className="text-xs text-muted-foreground" dir="auto">
            {t("files.ops.will_create")} <span className="font-mono">{target}</span>
          </p>
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button disabled={!name.trim() || busy || !!results} onClick={submit}>
          {t("files.ops.mkdir")}
        </Button>
      </DialogFooter>
    </>
  );
}

/* --------------------------------------------------------------- rename */

function RenameForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const from = ctx.selection.paths[0] ?? "";
  const parent = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const leaf = from.includes("/") ? from.slice(from.lastIndexOf("/") + 1) : from;
  const [to, setTo] = useState(leaf);
  const target = joinPath(parent, to.trim());
  const valid = to.trim().length > 0 && to.trim() !== leaf && !to.includes("/");
  const submit = () =>
    run(async () => {
      const r = await opsRename(ctx.root.slug, from, target);
      toast.success(t("files.ops.renamed", { vars: { from: r.from, to: r.to } }));
      if (r.atomic === false) toast.warning(t("files.ops.results_non_atomic", { vars: { n: 1 } }));
      ctx.onSelectionClear();
      refresh();
      ctx.onDone();
    });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.rename_title")}</DialogTitle>
        <DialogDescription dir="auto">{from}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="ops-rename-to">{t("files.ops.name_label")}</Label>
        <Input
          id="ops-rename-to"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          autoFocus
          onKeyDown={(e) => e.key === "Enter" && valid && submit()}
        />
        <p className="text-xs text-muted-foreground" dir="auto">
          {t("files.ops.will_create")} <span className="font-mono">{target}</span>
        </p>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button disabled={!valid || busy} onClick={submit}>
          {t("files.ops.rename")}
        </Button>
      </DialogFooter>
    </>
  );
}

/* --------------------------------------------------------------- delete */

function DeleteForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const locale = getActiveLocale();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const byId = useMemo(() => new Map(ctx.entries.map((e) => [e.path, e])), [ctx.entries]);
  const summary = useMemo(() => summarizeSelection(ctx.selection.paths, byId), [ctx.selection.paths, byId]);
  const hasDirs = deleteNeedsRecursive(ctx.selection.paths, byId);
  const word = t("files.ops.confirm_word");
  const [recursive, setRecursive] = useState(false);
  const [typed, setTyped] = useState("");
  const armed = !hasDirs || (recursive && typedConfirmOk(typed, word));
  const [results, setResults] = useState<OpResult[] | null>(null);
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.delete_title", { vars: { count: summary.count } })}</DialogTitle>
        <DialogDescription>
          {summary.bytes === null
            ? t("files.ops.delete_body_unknown", { vars: { files: summary.files, dirs: summary.dirs } })
            : t("files.ops.delete_body", { vars: { files: summary.files, dirs: summary.dirs, bytes: fmtBytes(locale, summary.bytes) } })}
          {summary.links > 0 && ` ${t("files.ops.delete_links_note", { vars: { n: summary.links } })}`}
        </DialogDescription>
      </DialogHeader>
      {results ? (
        <ResultsView t={t} results={results} />
      ) : (
        <div className="space-y-3">
          <ul className="max-h-32 space-y-0.5 overflow-auto text-xs text-muted-foreground" dir="auto">
            {ctx.selection.paths.slice(0, 50).map((p) => (
              <li key={p} className="truncate font-mono">
                {p}
              </li>
            ))}
            {ctx.selection.paths.length > 50 && <li>…</li>}
          </ul>
          {hasDirs && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1 accent-primary" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
              <span>{t("files.ops.delete_recursive_label")}</span>
            </label>
          )}
          {hasDirs && recursive && (
            <div className="space-y-1">
              <Label htmlFor="ops-del-word">{t("files.ops.delete_type", { vars: { word } })}</Label>
              <Input id="ops-del-word" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
            </div>
          )}
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button
          variant="destructive"
          disabled={!armed || busy || ctx.selection.count === 0}
          onClick={() =>
            run(async () => {
              const paths = ctx.selection.paths;
              const res = await opsDelete(ctx.root.slug, paths, recursive);
              setResults(res.results);
              ctx.onSelectionClear();
              refresh();
            })
          }
        >
          {t("files.ops.delete")}
        </Button>
      </DialogFooter>
    </>
  );
}

/* ------------------------------------------------------- copy / cut / move */

function CopyForm({ ctx, mode = "copy" }: { ctx: MutateCtx; mode?: "copy" | "move" }) {
  const t = useT();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const targets = useMemo(
    () => pasteDestinations({ paths: ctx.selection.paths }, ctx.dir, new Set(ctx.entries.map((e) => e.path))),
    [ctx.selection.paths, ctx.dir, ctx.entries],
  );
  const [overwrite, setOverwrite] = useState(false);
  const [results, setResults] = useState<OpResult[] | null>(null);
  const clash = targets.some((x) => x.clash);
  const label = mode === "copy" ? t("files.ops.copy") : t("files.ops.move");
  const submit = () =>
    run(async () => {
      // Sequential: the server's path lanes make a race answer 409, but the
      // operator reading a per-item list expects item 2 to see item 1's work.
      const out: OpResult[] = [];
      for (const tg of targets) {
        try {
          const r = mode === "copy" ? await opsCopy(ctx.root.slug, tg.from, tg.to, overwrite) : await opsMove(ctx.root.slug, tg.from, tg.to, overwrite);
          out.push(r);
        } catch (e) {
          out.push({ op: mode, ok: false, path: tg.to, error: { code: e instanceof ApiError ? e.code : "UNKNOWN", message: e instanceof ApiError ? e.message : String(e) } });
        }
      }
      setResults(out);
      if (mode === "move") ctx.onSelectionClear();
      else ctx.onClipboard({ mode: "copy", rootSlug: ctx.root.slug, paths: ctx.selection.paths });
      refresh();
    });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t(mode === "copy" ? "files.ops.copy_title" : "files.ops.move_title")}</DialogTitle>
        <DialogDescription>
          {t("files.ops.into", { vars: { dir: ctx.dir === "" ? ctx.root.name : `${ctx.root.name}/${ctx.dir}` } })}
        </DialogDescription>
      </DialogHeader>
      {results ? (
        <ResultsView t={t} results={results} />
      ) : (
        <div className="space-y-2">
          <ul className="space-y-1 text-xs" dir="auto">
            {targets.map((tg) => (
              <li key={tg.from} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-muted-foreground truncate">{tg.from}</span>
                <span>→</span>
                <span className="font-mono truncate">{tg.to}</span>
                {tg.clash && <span className="text-destructive">{t("files.ops.clash")}</span>}
              </li>
            ))}
          </ul>
          {clash && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1 accent-primary" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
              <span className="text-destructive">{t("files.ops.overwrite_label", { vars: { n: targets.filter((x) => x.clash).length } })}</span>
            </label>
          )}
          <p className="text-xs text-muted-foreground">{t("files.ops.non_atomic_hint")}</p>
          <p className="text-[11px] text-muted-foreground">{t("files.ops.big_tree_hint")}</p>
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button disabled={busy || ctx.selection.count === 0 || (clash && !overwrite) || !!results} onClick={submit}>
          {label}
        </Button>
      </DialogFooter>
    </>
  );
}

function CutForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  // No server call: cut is clipboard state. Paste (in the destination dir)
  // performs the move, so the operator always sees the destination first.
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.cut_title", { vars: { count: ctx.selection.count } })}</DialogTitle>
        <DialogDescription>{t("files.ops.cut_body")}</DialogDescription>
      </DialogHeader>
      <ul className="max-h-32 space-y-0.5 overflow-auto text-xs text-muted-foreground" dir="auto">
        {ctx.selection.paths.map((p) => (
          <li key={p} className="truncate font-mono">
            {p}
          </li>
        ))}
      </ul>
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button
          onClick={() => {
            ctx.onClipboard({ mode: "cut", rootSlug: ctx.root.slug, paths: ctx.selection.paths });
            ctx.onSelectionClear();
            toast.success(t("files.ops.cut_done"));
            ctx.onDone();
          }}
        >
          {t("files.ops.cut")}
        </Button>
      </DialogFooter>
    </>
  );
}

function PasteForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const cb = ctx.clipboard;
  const targets = useMemo(
    () => (cb ? pasteDestinations({ paths: cb.paths }, ctx.dir, new Set(ctx.entries.map((e) => e.path))) : []),
    [cb, ctx.dir, ctx.entries],
  );
  const [overwrite, setOverwrite] = useState(false);
  const [results, setResults] = useState<OpResult[] | null>(null);
  const clash = targets.some((x) => x.clash);
  if (!cb || !clipboardUsable(cb, ctx.root.slug)) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t("files.ops.paste_title")}</DialogTitle>
          <DialogDescription>{t("files.ops.paste_empty")}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={ctx.onDone}>
            {t("common.btn_cancel")}
          </Button>
        </DialogFooter>
      </>
    );
  }
  const submit = () =>
    run(async () => {
      const out: OpResult[] = [];
      for (const tg of targets) {
        try {
          const r = cb.mode === "copy" ? await opsCopy(ctx.root.slug, tg.from, tg.to, overwrite) : await opsMove(ctx.root.slug, tg.from, tg.to, overwrite);
          out.push(r);
        } catch (e) {
          out.push({ op: cb.mode, ok: false, path: tg.to, error: { code: e instanceof ApiError ? e.code : "UNKNOWN", message: e instanceof ApiError ? e.message : String(e) } });
        }
      }
      setResults(out);
      if (cb.mode === "cut") ctx.onClipboard(null);
      refresh();
    });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.paste_title")}</DialogTitle>
        <DialogDescription>
          {t("files.ops.into", { vars: { dir: ctx.dir === "" ? ctx.root.name : `${ctx.root.name}/${ctx.dir}` } })}
        </DialogDescription>
      </DialogHeader>
      {results ? (
        <ResultsView t={t} results={results} />
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {t(cb.mode === "copy" ? "files.ops.paste_copy" : "files.ops.paste_cut", { vars: { n: targets.length } })}
          </p>
          <ul className="space-y-1 text-xs" dir="auto">
            {targets.map((tg) => (
              <li key={tg.from} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-muted-foreground truncate">{tg.from}</span>
                <span>→</span>
                <span className="font-mono truncate">{tg.to}</span>
                {tg.clash && <span className="text-destructive">{t("files.ops.clash")}</span>}
              </li>
            ))}
          </ul>
          {clash && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1 accent-primary" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
              <span className="text-destructive">{t("files.ops.overwrite_label", { vars: { n: targets.filter((x) => x.clash).length } })}</span>
            </label>
          )}
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button disabled={busy || (clash && !overwrite) || !!results} onClick={submit}>
          {t("files.ops.paste")}
        </Button>
      </DialogFooter>
    </>
  );
}

/* ------------------------------------------------------------- compress */

function CompressForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const locale = getActiveLocale();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const [dest, setDest] = useState(() => defaultArchiveName(ctx.selection.paths, ctx.dir));
  const [format, setFormat] = useState<ArchiveChoice>(() => guessArchiveName(ctx.selection.paths, ctx.dir));
  const [res, setRes] = useState<OpResult | null>(null);
  const guess = guessArchiveFormat(dest);
  const valid = dest.trim().length > 0 && !dest.startsWith("/") && !dest.includes("..");
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.compress_title", { vars: { count: ctx.selection.count } })}</DialogTitle>
        <DialogDescription>{t("files.ops.compress_hint", { vars: { dir: ctx.dir === "" ? ctx.root.name : `${ctx.root.name}/${ctx.dir}` } })}</DialogDescription>
      </DialogHeader>
      {res ? (
        <ResultsView t={t} results={[res]} />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="ops-dest">{t("files.ops.dest_label")}</Label>
          <Input id="ops-dest" value={dest} onChange={(e) => setDest(e.target.value)} autoFocus />
          <div className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">{t("files.ops.format_label")}</span>
            <select
              className="rounded border border-white/10 bg-transparent px-2 py-1"
              value={format}
              onChange={(e) => {
                const f = e.target.value as ArchiveChoice;
                setFormat(f);
                // keep the typed name and its suffix in step (brief: never a
                // .zip that is really a tar.gz).
                const stem = dest.trim().replace(/\.(tar\.gz|tar\.zst|tgz|tzst|zip|tar)$/i, "");
                setDest(`${stem || defaultArchiveName(ctx.selection.paths, ctx.dir).replace(/\.[^.]+$/, "")}.${EXT[f]}`);
              }}
            >
              {ARCHIVE_FORMAT_CHOICES.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
            {guess !== format && <span className="text-amber-400">{t("files.ops.format_mismatch")}</span>}
          </div>
          <ul className="max-h-24 space-y-0.5 overflow-auto text-xs text-muted-foreground" dir="auto">
            {ctx.selection.paths.map((p) => (
              <li key={p} className="truncate font-mono">
                {p}
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-muted-foreground">{t("files.ops.compress_caps_hint")}</p>
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button
          disabled={!valid || busy || !!res}
          onClick={() =>
            run(async () => {
              const r = await opsCompress(ctx.root.slug, ctx.selection.paths, joinPath(ctx.dir, dest.trim()), format);
              setRes({ op: "compress", ok: true, path: r.path, bytes: r.bytes, skipped: r.skipped });
              toast.success(t("files.ops.compress_done", { vars: { bytes: fmtBytes(locale, r.bytes), files: r.files } }));
              ctx.onSelectionClear();
              refresh();
            })
          }
        >
          {t("files.ops.compress")}
        </Button>
      </DialogFooter>
    </>
  );
}

const EXT: Record<ArchiveChoice, string> = { "tar.gz": "tar.gz", tar: "tar", zip: "zip", "tar.zst": "tar.zst" };
function guessArchiveName(paths: string[], dir: string): ArchiveChoice {
  return guessArchiveFormat(defaultArchiveName(paths, dir));
}

/* -------------------------------------------------------------- extract */

function ExtractForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const locale = getActiveLocale();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const archive = ctx.selection.paths[0] ?? "";
  const [dest, setDest] = useState(() => joinPath(archive.includes("/") ? archive.slice(0, archive.lastIndexOf("/")) : "", defaultExtractDir(archive)));
  const [preview, setPreview] = useState<ExtractResult | null>(null);
  const [res, setRes] = useState<OpResult | null>(null);
  const dry = () =>
    run(async () => setPreview(await opsExtract(ctx.root.slug, archive, joinPath("", dest.trim()), { dryRun: true })));
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.extract_title")}</DialogTitle>
        <DialogDescription dir="auto">{archive}</DialogDescription>
      </DialogHeader>
      {res ? (
        <ResultsView t={t} results={[res]} />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="ops-extract-dest">{t("files.ops.dest_label")}</Label>
          <Input id="ops-extract-dest" value={dest} onChange={(e) => setDest(e.target.value)} />
          {preview ? (
            <div className="space-y-1 rounded border border-white/10 p-2 text-xs">
              <p className="text-muted-foreground">
                {t("files.ops.extract_preview", { vars: { files: preview.entries, dirs: preview.dirs, bytes: fmtBytes(locale, preview.totalBytes), format: preview.format ?? "?" } })}
              </p>
              {preview.skipped.length > 0 && (
                <p className="text-amber-400">{t("files.ops.extract_skipped", { vars: { n: preview.skipped.length, reasons: preview.skipped.map((s) => `${s.name} (${s.reason})`).slice(0, 3).join(", ") } })}</p>
              )}
              {preview.duplicates.length > 0 && <p className="text-amber-400">{t("files.ops.extract_dupes", { vars: { n: preview.duplicates.length } })}</p>}
            </div>
          ) : (
            <Button variant="outline" size="sm" disabled={busy} onClick={dry}>
              {t("files.ops.extract_preview_btn")}
            </Button>
          )}
          <p className="text-[11px] text-muted-foreground">{t("files.ops.extract_safety_hint")}</p>
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button
          disabled={busy || !archive || !!res}
          onClick={() =>
            run(async () => {
              const r = await opsExtract(ctx.root.slug, archive, dest.trim());
              setRes({
                op: "extract",
                ok: r.ok,
                path: dest.trim(),
                bytes: r.totalBytes,
                partial: r.partial,
                skipped: r.skipped,
                error: r.ok ? undefined : { code: "PARTIAL", message: t("files.ops.results_partial") },
              });
              toast.success(t("files.ops.extract_done", { vars: { files: r.files ?? 0 } }));
              refresh();
            })
          }
        >
          {t("files.ops.extract")}
        </Button>
      </DialogFooter>
    </>
  );
}

/* --------------------------------------------------------------- upload */

function UploadForm({ ctx }: { ctx: MutateCtx }) {
  const t = useT();
  const locale = getActiveLocale();
  const refresh = useRefresh();
  const { busy, run } = useAsync();
  const inputRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<File[]>([]);
  const [results, setResults] = useState<OpResult[] | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const MAX_BYTES = 512 * 1024 * 1024; // KEEP-IN-STEP: FILES_MAX_UPLOAD_MB default (512)
  const plan = useMemo(() => planUpload(picked.map((f) => ({ name: f.name, size: f.size })), MAX_BYTES), [picked]);
  const acceptedCount = plan.filter((p) => p.accept).length;
  const totalBytes = picked.reduce((a, f) => a + f.size, 0);
  const onFiles = (list: FileList | null) => {
    if (!list) return;
    setPicked((prev) => [...prev, ...Array.from(list)]);
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("files.ops.upload_title")}</DialogTitle>
        <DialogDescription>{t("files.ops.into", { vars: { dir: ctx.dir === "" ? ctx.root.name : `${ctx.root.name}/${ctx.dir}` } })}</DialogDescription>
      </DialogHeader>
      {results ? (
        <ResultsView t={t} results={results} />
      ) : (
        <div className="space-y-2">
          <div
            className={cn("rounded-md border border-dashed p-6 text-center text-sm", dragOver ? "border-primary bg-primary/5" : "border-white/15")}
            onDragOver={(e) => (e.preventDefault(), setDragOver(true))}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => (e.preventDefault(), setDragOver(false), onFiles(e.dataTransfer.files))}
          >
            <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => inputRef.current?.click()}>
              {t("files.ops.upload_pick")}
            </button>
            <p className="mt-1 text-xs text-muted-foreground">{t("files.ops.upload_drop_hint")}</p>
            <input ref={inputRef} type="file" multiple className="hidden" onChange={(e) => onFiles(e.target.files)} aria-label={t("files.ops.upload")} />
          </div>
          {picked.length > 0 && (
            <>
              <p className="text-xs text-muted-foreground">
                {t("files.ops.upload_summary", { vars: { n: picked.length, bytes: fmtBytes(locale, totalBytes), accept: acceptedCount } })}
              </p>
              <ul className="max-h-32 space-y-0.5 overflow-auto text-xs" dir="auto">
                {plan.map((p, i) => (
                  <li key={i} className={cn("flex gap-2", p.accept ? "text-muted-foreground" : "text-destructive")}>
                    <span className="truncate font-mono">{p.name}</span>
                    <span className="ml-auto shrink-0 tabular-nums">{fmtBytes(locale, p.size)}</span>
                    {!p.accept && <span className="shrink-0">{t(`files.ops.upload_${p.reason}`)}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={ctx.onDone}>
          {t("common.btn_cancel")}
        </Button>
        <Button
          disabled={busy || acceptedCount === 0 || !!results}
          onClick={() =>
            run(async () => {
              const files = picked.filter((_, i) => plan[i]?.accept);
              const res = await opsUpload(ctx.root.slug, ctx.dir, files);
              setResults(res.results);
              refresh();
            })
          }
        >
          {t("files.ops.upload")}
        </Button>
      </DialogFooter>
    </>
  );
}
