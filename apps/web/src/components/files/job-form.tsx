/**
 * T5-FM-JOBS create/edit form. One dialog serves both: `job` null = create.
 *
 * The promise this form exists to keep: what the "matches N files · X" preview
 * says is EXACTLY what the job will copy — the preview calls POST /jobs/preview
 * which runs the same compileFilter-identical enumerator the run walks
 * (previewMatch in services/files/backup-core.ts). This file holds no matching
 * logic of its own; it builds a FilterSpec draft and quotes the engine.
 *
 * Debounced on purpose: an operator typing a glob must not fire a directory
 * walk per keystroke (the scan is capped server-side, but a cap hit per
 * keystroke still spams the source volume's storage). "Recompute" is explicit.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n/LangProvider";
import { fmtBytes, fmtNumber, fmtDateTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { ApiError } from "@/lib/api";
import { describeCronSchedule } from "@/components/cron/cron-describe";
import {
  createBackupJob,
  filesKeys,
  previewBackupJob,
  updateBackupJob,
  validateBackupSchedule,
  type BackupArchiveFormat,
  type BackupJobDto,
  type BackupJobInput,
  type BackupPreviewResult,
  type FileRootDto,
} from "@/lib/files-api";
import { cn } from "@/lib/utils";
import { FilterEditor } from "./filter-editor";
import { buildSpec, emptyDraft, specToDraft, type FilterDraft } from "./filter-core";
import { stopReasonLabel } from "./jobs-status";

const FORMATS: BackupArchiveFormat[] = ["tar.gz", "tar", "zip", "tar.zst"];
const DEBOUNCE_MS = 900;

interface FormState {
  name: string;
  sourceRootId: string;
  /**
   * The selected paths, in pick order. One is the ordinary case; several is the reason
   * this screen exists: a selection in the Files browser is a SET, and the engine archives
   * that set as ONE tree rooted at the paths' common parent (paths that share no parent
   * are stored root-relative instead).
   */
  sourcePaths: string[];
  destRootId: string;
  destPath: string;
  mode: "compressed" | "copy";
  format: BackupArchiveFormat;
  keep: string;
  schedule: string;
  timezone: string;
  includeHidden: boolean;
  onConflict: "skip" | "overwrite";
  enabled: boolean;
}

function jobToForm(job: BackupJobDto): FormState {
  const opts = (job.options ?? {}) as Record<string, unknown>;
  return {
    name: job.name,
    sourceRootId: String(job.sourceRootId),
    sourcePaths: job.sourcePaths.length ? [...job.sourcePaths] : [job.sourcePath],
    destRootId: String(job.destRootId),
    destPath: job.destPath,
    mode: job.mode,
    format: job.format,
    keep: String(job.keep),
    schedule: job.schedule,
    timezone: job.timezone,
    includeHidden: opts.includeHidden === true,
    onConflict: opts.onConflict === "overwrite" ? "overwrite" : "skip",
    enabled: job.enabled,
  };
}

interface Props {
  job: BackupJobDto | null;
  roots: FileRootDto[];
  onClose: () => void;
  /**
   * "Backup these…": open the New-Job form already pointed at a root and the paths the
   * operator just ticked in the browser. Ignored while editing a job.
   */
  preset?: { sourceRootId: number; sourcePaths: string[] } | null;
}

export function JobFormDialog({ job, roots, onClose, preset }: Props) {
  const t = useT();
  const locale = getActiveLocale();
  const qc = useQueryClient();
  const writable = roots.filter((r) => r.enabled && r.capabilities.write && !r.readOnly);
  const readable = roots.filter((r) => r.enabled);

  const [f, setF] = useState<FormState>(() =>
    job
      ? jobToForm(job)
      : {
          name: "",
          sourceRootId: String(preset?.sourceRootId ?? readable[0]?.id ?? ""),
          sourcePaths: preset?.sourcePaths?.length ? [...preset.sourcePaths] : [""],
          // Local S3 first when one exists: unlike a path on this same box, it survives
          // the loss of the box, which is the entire point of a backup.
          destRootId: String(writable.find((r) => r.kind === "s3")?.id ?? writable[0]?.id ?? ""),
          destPath: "backups",
          mode: "compressed",
          format: "tar.gz",
          keep: "14",
          schedule: "0 3 * * *",
          timezone: "",
          includeHidden: false,
          onConflict: "skip",
          enabled: true,
        },
  );
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((prev) => ({ ...prev, [k]: v }));
  const setPathAt = (idx: number, v: string) => setF((prev) => ({ ...prev, sourcePaths: prev.sourcePaths.map((p, i) => (i === idx ? v : p)) }));
  const removePathAt = (idx: number) => setF((prev) => ({ ...prev, sourcePaths: prev.sourcePaths.filter((_, i) => i !== idx) }));
  const addPath = () => setF((prev) => ({ ...prev, sourcePaths: [...prev.sourcePaths, ""] }));

  const [draft, setDraft] = useState<FilterDraft>(() => (job ? specToDraft(job.filters).draft : emptyDraft()));
  const [lossy, setLossy] = useState(() => (job ? specToDraft(job.filters).lossy : false));

  /* ── preview (debounced + explicit) ─────────────────────────────────────── */
  const [preview, setPreview] = useState<BackupPreviewResult | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const seq = useRef(0);

  const sourceRootId = Number(f.sourceRootId);
  /** Trimmed, blanks dropped: an empty row is an unfinished row, not a path. */
  const paths = useMemo(() => f.sourcePaths.map((p) => p.trim()).filter((p) => p !== ""), [f.sourcePaths]);
  const spec = useMemo(() => buildSpec(draft), [draft]);
  const baseOptions = useMemo(
    () => ({ includeHidden: f.includeHidden, onConflict: f.onConflict }),
    [f.includeHidden, f.onConflict],
  );

  const doPreview = useCallback(async () => {
    if (!Number.isInteger(sourceRootId) || sourceRootId <= 0) return;
    const my = ++seq.current;
    setPreviewBusy(true);
    setPreviewErr(null);
    try {
      const res = await previewBackupJob({ sourceRootId, sourcePaths: paths, filters: spec, options: baseOptions });
      if (my === seq.current) setPreview(res); // a late answer for an old glob never overwrites a new one
    } catch (err) {
      if (my === seq.current) {
        setPreview(null);
        setPreviewErr(err instanceof ApiError ? err.message : String(err));
      }
    } finally {
      if (my === seq.current) setPreviewBusy(false);
    }
  }, [sourceRootId, paths, spec, baseOptions]);

  useEffect(() => {
    const h = setTimeout(() => void doPreview(), DEBOUNCE_MS);
    return () => clearTimeout(h);
  }, [doPreview]);

  /* ── schedule echo: cronstrue locally + server's next-fires + floor verdict ─ */
  const sched = useQuery({
    queryKey: ["files", "jobs", "sched", f.schedule, f.timezone],
    queryFn: () => validateBackupSchedule(f.schedule, f.timezone || undefined, 5),
    enabled: f.schedule.trim().length > 0,
    staleTime: 60_000,
  });
  const human = useMemo(() => describeCronSchedule(f.schedule), [f.schedule]);

  /* ── submit ─────────────────────────────────────────────────────────────── */
  const body = useMemo<BackupJobInput>(() => {
    const options: Record<string, unknown> = {};
    if (f.includeHidden) options.includeHidden = true;
    if (f.onConflict !== "skip") options.onConflict = f.onConflict;
    return {
      name: f.name.trim(),
      sourceRootId,
      sourcePaths: paths,
      destRootId: Number(f.destRootId),
      destPath: f.destPath,
      mode: f.mode,
      format: f.format,
      // "" or garbage keeps the server default; 0 is a REAL value (rotate
      // nothing) and must survive, so a plain || would be a lie.
      keep: f.keep.trim() === "" ? undefined : Math.max(0, Math.floor(Number(f.keep)) || 0),
      filters: spec,
      schedule: f.schedule.trim(),
      ...(f.timezone.trim() ? { timezone: f.timezone.trim() } : {}),
      options: Object.keys(options).length ? options : null,
      enabled: f.enabled,
    };
  }, [f, sourceRootId, spec]);

  const mut = useMutation({
    mutationFn: () => (job ? updateBackupJob(job.id, body) : createBackupJob(body)),
    onSuccess: () => {
      toast.success(t(job ? "files.jobs_saved" : "files.jobs_created"));
      void qc.invalidateQueries({ queryKey: filesKeys.all });
      onClose();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : String(e)),
  });

  const nameOk = f.name.trim().length > 0;
  const rootsOk = sourceRootId > 0 && Number(f.destRootId) > 0 && paths.length > 0;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{job ? t("files.jobs_edit_title", { vars: { name: job.name } }) : t("files.jobs_new_title")}</DialogTitle>
          {/* Honest scope note: name picks the OUTPUT PREFIX, so renaming never
              moves files — the stem lives on the row. */}
          <DialogDescription>
            {t("files.jobs_form_intro")}
            {job ? ` · ${t("files.jobs_stem")}: ${job.stem}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 md:grid-cols-2">
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_col_name")}</span>
            <Input value={f.name} onChange={(e) => set("name", e.target.value)} maxLength={120} />
          </label>
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_col_schedule")}</span>
            <Input dir="ltr" className="font-mono" value={f.schedule} onChange={(e) => set("schedule", e.target.value)} placeholder="0 3 * * *" maxLength={120} />
          </label>
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_filter_source")}</span>
            <Select value={f.sourceRootId} onValueChange={(v) => set("sourceRootId", v)}>
              <SelectTrigger className="h-9"><SelectValue placeholder={t("files.jobs_pick_root")} /></SelectTrigger>
              <SelectContent>
                {readable.map((r) => (
                  <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          {/* One row per selected path, all relative to the source root — the same
              language the browser uses, so "etc/nginx" here is that folder there. */}
          <div className="grid gap-1 md:col-span-2">
            <span className="text-xs font-semibold">{t("files.jobs_form_source_paths")}</span>
            <div className="grid gap-1.5">
              {f.sourcePaths.map((p, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <Input dir="ltr" className="h-9 font-mono" value={p} onChange={(e) => setPathAt(i, e.target.value)} placeholder={i === 0 ? "etc/nginx" : "var/log/nginx"} aria-label={t("files.jobs_form_source_paths")} />
                  {f.sourcePaths.length > 1 && (
                    <button type="button" className="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-white/10 hover:text-foreground" onClick={() => removePathAt(i)} aria-label={t("files.jobs_path_remove")}>
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" className="inline-flex items-center gap-1 text-xs text-primary hover:underline" onClick={addPath}>
                <Plus className="h-3.5 w-3.5" /> {t("files.jobs_path_add")}
              </button>
              <span className="text-[11px] text-muted-foreground">{t("files.jobs_paths_note")}</span>
            </div>
          </div>
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_filter_dest")}</span>
            <Select value={f.destRootId} onValueChange={(v) => set("destRootId", v)}>
              <SelectTrigger className="h-9"><SelectValue placeholder={t("files.jobs_pick_root")} /></SelectTrigger>
              <SelectContent>
                {writable.map((r) => (
                  <SelectItem key={r.id} value={String(r.id)}>{r.name}{r.kind === "s3" ? ` · ${t("files.jobs_dest_s3_note")}` : ""}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_form_dest_path")}</span>
            <Input dir="ltr" className="font-mono" value={f.destPath} onChange={(e) => set("destPath", e.target.value)} placeholder="backups/etc" />
          </label>
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_col_mode")}</span>
            <Select value={f.mode} onValueChange={(v) => set("mode", v as FormState["mode"])}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="compressed">{t("files.jobs_mode_compressed")}</SelectItem>
                <SelectItem value="copy">{t("files.jobs_mode_copy")}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          {f.mode === "compressed" && (
            <label className="grid gap-1">
              <span className="text-xs font-semibold">{t("files.jobs_col_format")}</span>
              <Select value={f.format} onValueChange={(v) => set("format", v as BackupArchiveFormat)}>
                <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {FORMATS.map((fm) => (
                    <SelectItem key={fm} value={fm}>{fm}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_form_keep")}</span>
            <Input type="number" min={0} max={10000} value={f.keep} onChange={(e) => set("keep", e.target.value)} />
            <span className="text-[11px] text-muted-foreground">{t("files.jobs_form_keep_note")}</span>
          </label>
          <label className="grid gap-1">
            <span className="text-xs font-semibold">{t("files.jobs_form_timezone")}</span>
            <Input dir="ltr" className="font-mono" value={f.timezone} onChange={(e) => set("timezone", e.target.value)} placeholder={t("files.jobs_tz_placeholder")} maxLength={64} />
          </label>
        </div>

        {f.mode === "compressed" && f.format === "tar.zst" && (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-300">{t("files.jobs_zstd_caveat")}</p>
        )}

        {/* options: the two decisions the engine takes per job */}
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="flex items-center gap-1.5">
            <Checkbox checked={f.includeHidden} onCheckedChange={(v) => set("includeHidden", v === true)} />
            {t("files.jobs_opt_hidden")}
          </label>
          <label className="flex items-center gap-1.5">
            <Checkbox checked={f.onConflict === "overwrite"} onCheckedChange={(v) => set("onConflict", v === true ? "overwrite" : "skip")} />
            {t("files.jobs_opt_overwrite")}
          </label>
          <label className="ml-auto flex items-center gap-1.5">
            <Checkbox checked={f.enabled} onCheckedChange={(v) => set("enabled", v === true)} />
            {t("files.jobs_form_enabled")}
          </label>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold">{t("files.jobs_filter_heading")}</span>
            {lossy && <span className="text-[11px] text-amber-400">{t("files.jobs_filter_lossy")}</span>}
          </div>
          <p className="text-[11px] text-muted-foreground">{t("files.jobs_filter_note")}</p>
          <FilterEditor draft={draft} onChange={(d) => { setDraft(d); if (lossy) setLossy(true); }} />
        </div>

        {/* live preview — the engine's own numbers, never a client-side guess */}
        <div className="rounded-md border border-white/10 bg-white/5 px-3 py-2 text-xs" aria-live="polite">
          <div className="flex items-center gap-2">
            <span className="font-semibold">{t("files.jobs_preview_heading")}</span>
            <span className="flex-1" />
            <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void doPreview()} disabled={previewBusy || !rootsOk}>
              <RefreshCw className={cn("mr-1 h-3.5 w-3.5", previewBusy && "animate-spin")} />
              {t("files.jobs_preview_recompute")}
            </Button>
          </div>
          {previewErr ? (
            <p className="mt-1 text-red-400">{previewErr}</p>
          ) : preview ? (
            <>
              <p className="mt-1">
                {t("files.jobs_preview_summary", {
                  vars: {
                    files: fmtNumber(locale, preview.matched),
                    bytes: fmtBytes(locale, preview.totalBytes),
                  },
                })}
                {preview.truncated ? ` · ${t("files.jobs_preview_truncated")}` : ""}
                {preview.stopReason ? ` · ${stopReasonLabel(t, preview.stopReason)}` : ""}
              </p>
              {/* A run over a selection whose paths have since gone away ends `partial`
                  with no error text, so the form says it here, before the save. */}
              {preview.missing?.length ? (
                <p className="mt-1 text-amber-400">
                  {t("files.jobs_preview_missing", { vars: { count: fmtNumber(locale, preview.missing.length) } })}
                  <span className="mt-0.5 block whitespace-pre-line font-mono text-[11px]" dir="ltr">
                    {preview.missing.map((m) => `${m.path || "/"} — ${m.reason}`).join("\n")}
                  </span>
                </p>
              ) : null}
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {t("files.jobs_preview_scanned", { vars: { scanned: fmtNumber(locale, preview.scanned), pruned: fmtNumber(locale, preview.dirsPruned) } })}
              </p>
              <ul className="mt-1 max-h-32 overflow-auto rounded bg-black/20 p-2 font-mono text-[11px]" dir="ltr">
                {preview.sample.length === 0 && <li className="text-muted-foreground">{t("files.jobs_preview_none")}</li>}
                {preview.sample.map((p) => (
                  <li key={p} className="truncate" title={p}>{p}</li>
                ))}
              </ul>
              {preview.describe.length > 0 && (
                <pre dir="ltr" className="mt-1 whitespace-pre-wrap text-[10px] text-muted-foreground">{preview.describe.join("\n")}</pre>
              )}
            </>
          ) : (
            <p className="mt-1 text-muted-foreground">{previewBusy ? t("files.jobs_preview_working") : t("files.jobs_preview_idle")}</p>
          )}
        </div>

        {/* schedule echo: local cronstrue for the sentence, server next-fires
            for the TRUTH (the server applies tz + the interval floor). */}
        <div className="rounded-md border border-white/10 bg-white/5 px-3 py-2 text-xs">
          <span className="font-semibold">{t("files.jobs_schedule_heading")}</span>
          <p className="mt-1">{human ?? t("files.jobs_schedule_unparsable")}</p>
          {sched.data?.error && <p className="mt-1 text-amber-400">{sched.data.error}</p>}
          {sched.data?.nextRuns?.length ? (
            <ul className="mt-1 font-mono text-[11px] text-muted-foreground">
              {sched.data.nextRuns.map((iso) => (
                <li key={iso}>{fmtDateTime(locale, iso)}</li>
              ))}
            </ul>
          ) : sched.isFetching ? null : (
            <p className="mt-1 text-muted-foreground">{t("files.jobs_schedule_no_runs")}</p>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>{t("common.btn_cancel")}</Button>
          {/* Save is blocked when the SERVER says the schedule is unusable or
              below the interval floor — the same verdict POST/PATCH will give,
              so this button cannot tease with a 400. An unloaded verdict does
              NOT block: the server re-checks anyway. */}
          <Button onClick={() => mut.mutate()} disabled={!nameOk || !rootsOk || mut.isPending || (sched.data ? !sched.data.ok : false)}>
            {mut.isPending ? t("common.btn_saving") : job ? t("common.btn_save") : t("files.jobs_create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
