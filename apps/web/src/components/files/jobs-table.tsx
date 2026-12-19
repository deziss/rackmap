/**
 * T5-FM-JOBS list surface: one row per job + a runs drawer.
 *
 * Table style copies the repo's existing list pages (plain table, muted caps
 * header, mono for paths). Status is ALWAYS dot + text (jobs-status.ts).
 * "Run now" asks a confirm that names the source — the same rule every
 * expensive mutate dialog here follows, because the run reads and writes NOW.
 *
 * The 409 (already running) answer is NOT toasted red; it renders inline on
 * the row, because "a run is in progress" is information, not a catastrophe.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarClock, History, Pause, Pencil, Play, PlayCircle, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n/LangProvider";
import { fmtBytes, fmtDateTime, fmtNumber, fmtRelativeTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { Translate } from "@/i18n/t";
import {
  deleteBackupJob,
  fetchBackupRun,
  fetchBackupRuns,
  filesKeys,
  jobsKeys,
  runBackupJobNow,
  setBackupJobEnabled,
  type BackupJobDto,
  type BackupRunDetailDto,
} from "@/lib/files-api";
import { describeDraft, specToDraft } from "./filter-core";
import { DOT_CLASS, statusInfo, statusLabel, stopReasonLabel } from "./jobs-status";

export function StatusDot({ status, t }: { status: string | null | undefined; t: Translate }) {
  const info = statusInfo(status);
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className={cn("h-2 w-2 shrink-0 rounded-full", DOT_CLASS[info.tone])} aria-hidden />
      {statusLabel(t, status)}
    </span>
  );
}

interface Props {
  jobs: BackupJobDto[];
  loading: boolean;
  fetching: boolean;
  canManage: boolean;
  onEdit: (job: BackupJobDto | null) => void;
  onRefresh: () => void;
}

export function JobsTable({ jobs, loading, fetching, canManage, onEdit, onRefresh }: Props) {
  const t = useT();
  const locale = getActiveLocale();
  // fmtRelativeTime wants a (key, opts) callable; useT() already is one.
  const rel = (iso: string) => fmtRelativeTime(locale, iso, (k, o) => t(k, o));
  const qc = useQueryClient();
  const [confirmRun, setConfirmRun] = useState<BackupJobDto | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<BackupJobDto | null>(null);
  const [runsFor, setRunsFor] = useState<BackupJobDto | null>(null);
  const [overlap, setOverlap] = useState<Record<number, string>>({});

  const refresh = () => void qc.invalidateQueries({ queryKey: filesKeys.all });

  const enable = useMutation({
    mutationFn: (j: BackupJobDto) => setBackupJobEnabled(j.id, !j.enabled),
    onSuccess: () => refresh(),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : String(e)),
  });
  const del = useMutation({
    mutationFn: (j: BackupJobDto) => deleteBackupJob(j.id),
    onSuccess: () => {
      toast.success(t("files.jobs_deleted"));
      setConfirmDelete(null);
      refresh();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : String(e)),
  });
  const runNow = useMutation({
    mutationFn: (j: BackupJobDto) => runBackupJobNow(j.id),
    onSuccess: (res, j) => {
      setOverlap((p) => ({ ...p, [j.id]: "" }));
      // The VERDICT lives in the body (202 only says "a run happened"): repeat
      // it, do not translate 2xx into success.
      const label = statusLabel(t, res.run.status);
      (res.run.status === "ok" ? toast.success : toast.warning)(t("files.jobs_run_done", { vars: { status: label } }));
      setConfirmRun(null);
      refresh();
    },
    onError: (e, j) => {
      setConfirmRun(null);
      if (e instanceof ApiError && e.status === 409) {
        setOverlap((p) => ({ ...p, [j.id]: e.message }));
        refresh();
        return;
      }
      toast.error(e instanceof ApiError ? e.message : String(e));
    },
  });

  if (loading) {
    return <div className="p-6 text-sm text-muted-foreground">{t("common.state_loading")}</div>;
  }
  if (jobs.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 p-10 text-center text-sm text-muted-foreground">
        <CalendarClock className="h-8 w-8 opacity-60" />
        <p>{t("files.jobs_empty")}</p>
        {canManage && (
          <Button size="sm" onClick={() => onEdit(null)}>
            {t("files.jobs_new")}
          </Button>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="overflow-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/10 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
              <th className="px-3 py-2">{t("files.jobs_col_name")}</th>
              <th className="px-3 py-2">{t("files.jobs_col_source")}</th>
              <th className="px-3 py-2">{t("files.jobs_col_dest")}</th>
              <th className="px-3 py-2">{t("files.jobs_col_schedule")}</th>
              <th className="px-3 py-2">{t("files.jobs_col_last")}</th>
              <th className="px-3 py-2 text-right">{t("files.jobs_col_keep")}</th>
              {canManage && <th className="px-3 py-2 text-right">{t("files.jobs_col_actions")}</th>}
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} className={cn("border-b border-white/5 align-top", !j.enabled && "opacity-60")}>
                <td className="px-3 py-2">
                  <div className="font-semibold">{j.name}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {j.enabled ? t("files.jobs_enabled") : t("files.jobs_disabled")} ·{" "}
                    {j.mode === "compressed" ? `${t("files.jobs_mode_compressed")} · ${j.format}` : t("files.jobs_mode_copy")}
                    {j.consecutiveFailures > 1 ? ` · ${t("files.jobs_consecutive", { vars: { count: j.consecutiveFailures } })}` : ""}
                  </div>
                </td>
                <td className="px-3 py-2">
                  {/* Several selected paths is the normal case now; the cell
                      shows the first and sayss how many more there are. */}
                  <div className="font-mono text-xs" dir="ltr" title={sourceList(j)}>
                    {j.sourceRootName ?? `#${j.sourceRootId}`}:{(j.sourcePaths[0] || "/") + (j.sourcePaths.length > 1 ? ` +${j.sourcePaths.length - 1}` : "")}
                  </div>
                  <div className="max-w-[16rem] truncate text-[11px] text-muted-foreground" title={describeDraft(specToDraft(j.filters).draft)}>
                    {describeDraft(specToDraft(j.filters).draft)}
                  </div>
                </td>
                <td className="px-3 py-2">
                  <div className="font-mono text-xs" dir="ltr" title={j.destPath}>
                    {j.destRootName ?? `#${j.destRootId}`}:{j.destPath || "/"}
                  </div>
                  {j.lastOutput && (
                    <div className="max-w-[16rem] truncate font-mono text-[11px] text-muted-foreground" title={j.lastOutput}>
                      {j.lastOutput}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2">
                  <div className="font-mono text-xs" dir="ltr">
                    {j.schedule}
                    {j.timezone ? ` (${j.timezone})` : ""}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {j.nextRunAt ? t("files.jobs_next_at", { vars: { when: rel(j.nextRunAt) } }) : t("files.jobs_schedule_unparsable")}
                  </div>
                </td>
                <td className="px-3 py-2">
                  <StatusDot status={j.lastStatus} t={t} />
                  <div className="text-[11px] text-muted-foreground">{j.lastRunAt ? rel(j.lastRunAt) : t("files.jobs_never")}</div>
                  {j.lastError && (
                    <div className="max-w-[14rem] truncate text-[11px] text-red-400" title={j.lastError}>
                      {j.lastError}
                    </div>
                  )}
                  {overlap[j.id] && (
                    <div className="max-w-[14rem] truncate text-[11px] text-amber-400" title={overlap[j.id]}>
                      {overlap[j.id]}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2 text-right font-mono text-xs">{j.keep}</td>
                {canManage && (
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-end gap-0.5">
                      <Button variant="ghost" size="sm" className="h-7 px-1.5" title={t("files.jobs_run_now")} onClick={() => setConfirmRun(j)}>
                        <PlayCircle className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 px-1.5" title={t("files.jobs_history")} onClick={() => setRunsFor(j)}>
                        <History className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 px-1.5" title={j.enabled ? t("files.jobs_disable") : t("files.jobs_enable")} disabled={enable.isPending} onClick={() => enable.mutate(j)}>
                        {j.enabled ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 px-1.5" title={t("files.jobs_edit")} onClick={() => onEdit(j)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 px-1.5 text-destructive" title={t("files.jobs_delete")} onClick={() => setConfirmDelete(j)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="flex-1" />
        <Button variant="ghost" size="sm" onClick={onRefresh} title={t("common.btn_refresh")}>
          <RefreshCw className={cn("h-4 w-4", fetching && "animate-spin")} />
        </Button>
      </div>

      {/* Run-now confirm: names the source and destination it is about to write. */}
      {confirmRun && (
        <Dialog open onOpenChange={(o) => !o && setConfirmRun(null)}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t("files.jobs_run_confirm_title", { vars: { name: confirmRun.name } })}</DialogTitle>
              <DialogDescription>
                {t("files.jobs_run_confirm_body", {
                  vars: {
                    source: sourceList(confirmRun),
                    dest: `${confirmRun.destRootName ?? confirmRun.destRootId}:${confirmRun.destPath || "/"}`,
                  },
                })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirmRun(null)}>
                {t("common.btn_cancel")}
              </Button>
              <Button onClick={() => runNow.mutate(confirmRun)} disabled={runNow.isPending}>
                {runNow.isPending ? t("files.jobs_running") : t("files.jobs_run_now")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Delete confirm: the backups SURVIVE — said out loud (schema comment). */}
      {confirmDelete && (
        <Dialog open onOpenChange={(o) => !o && setConfirmDelete(null)}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t("files.jobs_delete_confirm_title", { vars: { name: confirmDelete.name } })}</DialogTitle>
              <DialogDescription>{t("files.jobs_delete_confirm_body")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirmDelete(null)}>
                {t("common.btn_cancel")}
              </Button>
              <Button variant="destructive" onClick={() => del.mutate(confirmDelete)} disabled={del.isPending}>
                {t("files.jobs_delete")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {runsFor && <RunsDrawer job={runsFor} onClose={() => setRunsFor(null)} />}
    </>
  );
}

/* ── runs drawer ─────────────────────────────────────────────────────────── */

const PAGE = 25;

/** `name:/a, /b, /c` — the source column and the run-confirm dialog share it. */
function sourceList(j: BackupJobDto): string {
  const paths = j.sourcePaths.length ? j.sourcePaths : [j.sourcePath];
  return `${j.sourceRootName ?? `#${j.sourceRootId}`}:${paths.map((p) => p || "/").join(", ")}`;
}

function RunsDrawer({ job, onClose }: { job: BackupJobDto; onClose: () => void }) {
  const t = useT();
  const locale = getActiveLocale();
  // Keyset paging through nextBefore, with a tiny stack so "newer" walks back.
  const [before, setBefore] = useState<number | null>(null);
  const [stack, setStack] = useState<(number | null)[]>([]);
  const [openRunId, setOpenRunId] = useState<number | null>(null);

  const runs = useQuery({
    queryKey: jobsKeys.runs(job.id, before),
    queryFn: () => fetchBackupRuns(job.id, { before, limit: PAGE }),
  });
  const detail = useQuery({
    queryKey: jobsKeys.run(openRunId ?? 0),
    queryFn: () => fetchBackupRun(openRunId as number),
    enabled: openRunId != null,
  });

  const bn = (s: string | null) => (s === null ? "—" : fmtBytes(locale, Number(s)));

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("files.jobs_history_title", { vars: { name: job.name } })}</DialogTitle>
          <DialogDescription>{t("files.jobs_history_intro")}</DialogDescription>
        </DialogHeader>

        {runs.isError && <p className="text-sm text-red-400">{String(runs.error)}</p>}
        {runs.data?.runs.length === 0 && <p className="text-sm text-muted-foreground">{t("files.jobs_history_empty")}</p>}
        {!!runs.data?.runs.length && (
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-white/10 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-1.5">{t("files.jobs_run_started")}</th>
                <th className="px-2 py-1.5">{t("files.jobs_run_status")}</th>
                <th className="px-2 py-1.5 text-right">{t("files.jobs_run_matched")}</th>
                <th className="px-2 py-1.5 text-right">{t("files.jobs_run_copied")}</th>
                <th className="px-2 py-1.5 text-right">{t("files.jobs_run_skipped")}</th>
                <th className="px-2 py-1.5 text-right">{t("files.jobs_run_bytes")}</th>
                <th className="px-2 py-1.5">{t("files.jobs_run_output")}</th>
              </tr>
            </thead>
            <tbody>
              {runs.data.runs.map((r) => (
                <tr key={r.id} className={"cursor-pointer border-b border-white/5 hover:bg-white/5" + (openRunId === r.id ? " bg-white/5" : "")} onClick={() => setOpenRunId(r.id)}>
                  <td className="whitespace-nowrap px-2 py-1.5">{fmtDateTime(locale, r.startedAt)}</td>
                  <td className="px-2 py-1.5">
                    <StatusDot status={r.status} t={t} />
                  </td>
                  <td className="px-2 py-1.5 text-right font-mono">{r.matched ?? "—"}</td>
                  <td className="px-2 py-1.5 text-right font-mono">{r.copied ?? "—"}</td>
                  <td className="px-2 py-1.5 text-right font-mono">{r.skipped ?? "—"}</td>
                  <td className="px-2 py-1.5 text-right font-mono" title={`${bn(r.bytesIn)} → ${bn(r.bytesOut)}`}>
                    {bn(r.bytesOut)}
                  </td>
                  <td className="max-w-[12rem] truncate px-2 py-1.5 font-mono text-[11px]" title={r.error ?? undefined}>
                    {r.error ?? r.archiveKey ?? ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="flex items-center gap-2">
          <span className="flex-1" />
          {stack.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const prev = stack[stack.length - 1];
                setStack(stack.slice(0, -1));
                setBefore(prev ?? null);
                setOpenRunId(null);
              }}
            >
              {t("files.jobs_history_newer")}
            </Button>
          )}
          {runs.data?.nextBefore != null && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setStack([...stack, before]);
                setBefore(runs.data!.nextBefore);
                setOpenRunId(null);
              }}
            >
              {t("files.jobs_history_older")}
            </Button>
          )}
        </div>

        {/* Run detail = bounded per-item table + the filters snapshot the run
            was created with. detailTruncated is shown verbatim: the list says
            when it is NOT the whole truth. */}
        {openRunId != null && (
          <div className="rounded-md border border-white/10 bg-white/5 p-3 text-xs" dir="ltr">
            {detail.isPending ? (
              <p className="text-muted-foreground">{t("common.state_loading")}</p>
            ) : detail.isError ? (
              <p className="text-red-400">{String(detail.error)}</p>
            ) : (
              (() => {
                const r: BackupRunDetailDto | undefined = detail.data?.run;
                if (!r) return null;
                const items = (r.detail ?? []) as Array<Record<string, unknown>>;
                const secs = r.finishedAt && r.startedAt ? Math.round((new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime()) / 1000) : null;
                return (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <StatusDot status={r.status} t={t} />
                      {r.stopReason && <span className="text-amber-400">{stopReasonLabel(t, r.stopReason)}</span>}
                      {secs !== null && <span className="text-muted-foreground">{secs}s</span>}
                    </div>
                    {r.error && <p className="text-red-400">{r.error}</p>}
                    {r.notes?.map((n, i) => (
                      <p key={i} className="text-amber-400">
                        {n}
                      </p>
                    ))}
                    <p className="font-semibold">{t("files.jobs_run_filters_snapshot")}</p>
                    <pre className="max-h-28 overflow-auto rounded bg-black/30 p-2 text-[10px]">{JSON.stringify(r.filtersSnapshot, null, 1)}</pre>
                    {items.length > 0 ? (
                      <>
                        <p className="font-semibold">
                          {t("files.jobs_run_items", { vars: { count: fmtNumber(locale, items.length) } })}
                          {r.detailTruncated ? ` · ${t("files.jobs_run_items_truncated")}` : ""}
                        </p>
                        <ul className="max-h-48 space-y-0.5 overflow-auto font-mono text-[11px]">
                          {items.map((it, i) => (
                            <li key={i} className="flex gap-2">
                              <span className="flex-1 truncate" title={String(it.name ?? "")}>
                                {String(it.name ?? "")}
                              </span>
                              {it.bytes != null && <span className="text-muted-foreground">{fmtBytes(locale, Number(it.bytes))}</span>}
                              {it.reason != null && <span className="text-muted-foreground">{String(it.reason)}</span>}
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <p className="text-muted-foreground">{t("files.jobs_run_no_items")}</p>
                    )}
                  </div>
                );
              })()
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
