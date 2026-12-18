import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { REPORT_KIND_LABELS, type ReportDefinitionDto, type ReportRunDto } from "@inv/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Download, FileBarChart2, History, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fetchMe, systemKeys } from "@/lib/queries";
import {
  deleteReportDefinition,
  downloadReportArtifact,
  fetchReportDefinitions,
  fetchReportRuns,
  reportKeys,
  runReportDefinition,
  updateReportDefinition,
} from "@/lib/reports-api";
import { ReportFormDialog } from "@/components/reports/report-form-dialog";

export const Route = createFileRoute("/_auth/scheduled-reports")({
  component: ScheduledReportsPage,
});

/**
 * Scheduled reports (T2-5): the definitions, and the history of what actually
 * went out.
 *
 * `/reports` was taken long ago by the audit-log PDF generator, so this lives
 * at `/scheduled-reports`; the sidebar labels them "Audit Reports" and
 * "Reports" respectively. The page is readable by anyone with `report.read`
 * (a viewer can already see every row a report contains), but editing who gets
 * emailed fleet data is admin-only, and that split is why the buttons check
 * distinct permissions rather than the role.
 *
 * Run history answers the compliance question literally: status, row count,
 * delivery outcome AND the recipient snapshot are on every row, surviving the
 * definition's deletion — so "was the access review actually sent in March, to
 * whom, with what in it" stays answerable after the March definition is gone.
 */

function relTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  const min = Math.round(ms / 60_000);
  if (Math.abs(min) < 90) return `${min <= 0 ? "in " : ""}${Math.max(0, min)}m${min > 0 ? " ago" : ""}`;
  const h = Math.round(min / 60);
  if (Math.abs(h) < 48) return `${h}h ago`;
  return new Date(iso).toLocaleDateString();
}

function ScheduledReportsPage() {
  const qc = useQueryClient();
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 5 * 60_000 });
  const can = (k: string) => Boolean(me?.can?.[k]);
  const canRead = can("report.read");

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ReportDefinitionDto | null>(null);
  const [deleting, setDeleting] = useState<ReportDefinitionDto | null>(null);
  const [historyOf, setHistoryOf] = useState<ReportDefinitionDto | null>(null);

  const defs = useQuery({ queryKey: reportKeys.list(), queryFn: fetchReportDefinitions, enabled: canRead });

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: reportKeys.all });
  };

  const runNow = useMutation({
    mutationFn: (id: number) => runReportDefinition(id),
    onSuccess: (run) => {
      if (run.status === "failed") toast.error(`Run failed: ${run.error ?? "build error"}`);
      else if (run.deliveryStatus === "failed") toast.warning(`Built (${run.rowCount ?? 0} rows) but email failed: ${run.deliveryError ?? ""}`);
      else toast.success(`Run #${run.id}: ${run.rowCount ?? 0} rows, ${run.artifacts.length} file(s) generated`);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleActive = useMutation({
    mutationFn: (d: ReportDefinitionDto) => updateReportDefinition(d.id, { active: !d.active }),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: number) => deleteReportDefinition(id),
    onSuccess: (r) => {
      toast.success(`Report deleted (${r.runsKept} run(s) kept in history)`);
      setDeleting(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!canRead) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold flex items-center gap-2">
          <FileBarChart2 className="h-5 w-5 text-primary" /> Reports
        </h1>
        <p className="text-sm text-muted-foreground mt-2">You do not have permission to read reports (report:read).</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <FileBarChart2 className="h-5 w-5 text-primary" /> Reports
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Inventory, patch, SSL-expiry and access-review reports on a schedule. An emailed report leaves this box
            over your SMTP relay — every generation, send and download is in the audit log.
          </p>
        </div>
        {can("report.create") && (
          <Button size="sm" onClick={() => { setEditing(null); setFormOpen(true); }}>
            <Plus className="h-4 w-4 mr-1" /> New report
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-6">
        <section>
          <h2 className="text-sm font-semibold text-muted-foreground mb-2">Definitions</h2>
          {defs.isLoading ? (
            <div className="space-y-2">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
          ) : (defs.data?.items.length ?? 0) === 0 ? (
            <p className="text-sm text-muted-foreground">No reports yet. Create one to start emailing a schedule, or use history + generate-now for on-demand files.</p>
          ) : (
            <div className="rounded-lg border border-white/10 overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-white/5 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Kind</th>
                    <th className="px-3 py-2 font-medium">Schedule</th>
                    <th className="px-3 py-2 font-medium">Recipients</th>
                    <th className="px-3 py-2 font-medium">Last run</th>
                    <th className="px-3 py-2 font-medium">Next run</th>
                    <th className="px-3 py-2 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {(defs.data?.items ?? []).map((d) => (
                    <tr key={d.id} className="border-t border-white/5 hover:bg-white/5">
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="font-medium">{d.name}</span>
                          {!d.active && <Badge variant="outline">paused</Badge>}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{REPORT_KIND_LABELS[d.kind]}</td>
                      <td className="px-3 py-2 font-mono text-xs">{d.schedule}<span className="text-muted-foreground"> · {d.timezone}</span></td>
                      <td className="px-3 py-2">{d.recipients.length > 0 ? `${d.recipients.length} address(es)` : <Badge variant="outline">download-only</Badge>}</td>
                      <td className="px-3 py-2">
                        {d.lastRunAt ? (
                          <span className={d.lastRunStatus === "failed" ? "text-rose-400" : "text-muted-foreground"}>
                            {relTime(d.lastRunAt)}{d.lastRunStatus === "failed" ? " · failed" : ""}
                          </span>
                        ) : <span className="text-muted-foreground">never</span>}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{d.active && d.nextRunAt ? relTime(d.nextRunAt) : "—"}</td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          {can("report.update") && (
                            <Switch
                              checked={d.active}
                              disabled={toggleActive.isPending}
                              onCheckedChange={() => toggleActive.mutate(d)}
                              aria-label={d.active ? "Pause" : "Activate"}
                            />
                          )}
                          {can("report.run") && (
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Generate now" disabled={runNow.isPending} onClick={() => runNow.mutate(d.id)}>
                              <Play className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          <Button size="icon" variant="ghost" className="h-7 w-7" title="Run history" onClick={() => setHistoryOf(d)}>
                            <History className="h-3.5 w-3.5" />
                          </Button>
                          {can("report.update") && (
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => { setEditing(d); setFormOpen(true); }}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          {can("report.delete") && (
                            <Button size="icon" variant="ghost" className="h-7 w-7 text-rose-400" title="Delete" onClick={() => setDeleting(d)}>
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <RunHistory definition={historyOf} onClose={() => setHistoryOf(null)} />
      </div>

      <ReportFormDialog open={formOpen} onOpenChange={setFormOpen} definition={editing} />

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{deleting?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Scheduled deliveries stop. The run history and generated files stay until normal retention removes
              them — they are the record of what was sent.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleting && remove.mutate(deleting.id)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Run history: the definition's, or (when none is selected) the fleet-wide list. */
function RunHistory({ definition, onClose }: { definition: ReportDefinitionDto | null; onClose: () => void }) {
  const runs = useQuery({
    queryKey: reportKeys.runs(definition?.id),
    queryFn: () => fetchReportRuns(definition?.id),
  });

  const items: ReportRunDto[] = runs.data?.items ?? [];
  return (
    <section>
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-semibold text-muted-foreground">
          Run history{definition ? ` — ${definition.name}` : ""}
          {definition && <span className="ml-1 font-normal">(other reports’ runs are on their own history view)</span>}
        </h2>
        {definition && <Button size="sm" variant="ghost" onClick={onClose}>Show all</Button>}
      </div>
      {runs.isLoading ? (
        <div className="space-y-2">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing has run yet.</p>
      ) : (
        <div className="rounded-lg border border-white/10 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-white/5 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Run</th>
                <th className="px-3 py-2 font-medium">Report</th>
                <th className="px-3 py-2 font-medium">Trigger</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Rows</th>
                <th className="px-3 py-2 font-medium">Delivery</th>
                <th className="px-3 py-2 font-medium">Artifacts</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} className="border-t border-white/5 align-top">
                  <td className="px-3 py-2 font-mono text-xs">#{r.id}<div className="text-muted-foreground">{relTime(r.startedAt)}</div></td>
                  <td className="px-3 py-2">{r.definitionName}<div className="text-xs text-muted-foreground">{REPORT_KIND_LABELS[r.kind]}</div></td>
                  <td className="px-3 py-2 text-muted-foreground">{r.trigger}</td>
                  <td className="px-3 py-2">
                    <Badge variant={r.status === "success" ? "outline" : "destructive"}>{r.status}</Badge>
                    {r.error && <div className="text-xs text-rose-400 mt-1 max-w-56 truncate" title={r.error}>{r.error}</div>}
                  </td>
                  <td className="px-3 py-2">{r.rowCount ?? "—"}</td>
                  <td className="px-3 py-2">
                    <Badge variant={r.deliveryStatus === "failed" ? "destructive" : "outline"}>{r.deliveryStatus ?? "—"}</Badge>
                    {r.recipients.length > 0 && <div className="text-xs text-muted-foreground mt-1 max-w-56 truncate" title={r.recipients.join(", ")}>{r.recipients.join(", ")}</div>}
                    {r.deliveryError && <div className="text-xs text-rose-400 mt-1 max-w-56 truncate" title={r.deliveryError}>{r.deliveryError}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {r.artifacts.map((a) =>
                        a.available ? (
                          <Button
                            key={a.id}
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs gap-1"
                            onClick={() => downloadReportArtifact(r.id, a.id, a.fileName).catch((e: Error) => toast.error(e.message))}
                          >
                            <Download className="h-3 w-3" /> {a.format} <span className="text-muted-foreground">({Math.max(1, Math.round(a.bytes / 1024))} KiB)</span>
                          </Button>
                        ) : (
                          <Badge key={a.id} variant="outline" className="text-xs font-normal opacity-60">{a.format} expired</Badge>
                        ),
                      )}
                      {r.artifacts.length === 0 && <span className="text-muted-foreground">—</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
