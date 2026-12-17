import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ESCALATION_RUN_STATUSES, type EscalationPolicyDto } from "@inv/shared";
import { type EscalationRunStatus } from "@/lib/escalation-api";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { ArrowUpRight, Ban, CheckCircle2, Pencil, PhoneCall, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  acknowledgeEscalationRun,
  cancelEscalationRun,
  deleteEscalationPolicy,
  escalationKeys,
  fetchEscalationPolicies,
  fetchEscalationRuns,
  updateEscalationPolicy,
} from "@/lib/escalation-api";
import { EscalationPolicyFormDialog } from "@/components/maintenance/escalation-policy-form-dialog";
import { fmtDateTime, relTime, useMaintenancePermissions } from "@/components/maintenance/maintenance-shared";

/**
 * Escalation (T1-3): who gets paged, in what order, and what is happening right
 * now. Policies and live runs share a screen because the only time you want to
 * edit a chain is while watching one fail to be acknowledged.
 */

export const Route = createFileRoute("/_auth/escalation")({
  component: EscalationPage,
});

const RUN_BADGE: Record<EscalationRunStatus, "default" | "success" | "warning" | "destructive" | "secondary"> = {
  open: "destructive",
  acknowledged: "warning",
  resolved: "success",
  exhausted: "secondary",
  cancelled: "secondary",
};

function EscalationPage() {
  const qc = useQueryClient();
  const perms = useMaintenancePermissions();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<EscalationPolicyDto | null>(null);
  const [deleting, setDeleting] = useState<EscalationPolicyDto | null>(null);
  const [runStatus, setRunStatus] = useState<EscalationRunStatus | "all">("open");

  const policies = useQuery({
    queryKey: escalationKeys.policies(),
    queryFn: fetchEscalationPolicies,
    refetchInterval: 30_000,
  });

  const runs = useQuery({
    queryKey: escalationKeys.runs({ status: runStatus === "all" ? undefined : runStatus }),
    queryFn: () => fetchEscalationRuns({ status: runStatus === "all" ? undefined : runStatus, limit: 100 }),
    refetchInterval: 15_000,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: escalationKeys.all });

  const toggleEnabled = useMutation({
    mutationFn: (p: EscalationPolicyDto) => updateEscalationPolicy(p.id, { enabled: !p.enabled }),
    onSuccess: (p) => {
      toast.success(p.enabled ? "Policy enabled" : "Policy disabled");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: number) => deleteEscalationPolicy(id),
    onSuccess: () => {
      toast.success("Escalation policy deleted");
      setDeleting(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const ackRun = useMutation({
    mutationFn: (id: number) => acknowledgeEscalationRun(id),
    onSuccess: (r) => {
      toast.success(r.alreadyAcknowledged ? "Already acknowledged — nobody else is being paged" : "Acknowledged, escalation stopped");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const cancelRun = useMutation({
    mutationFn: (id: number) => cancelEscalationRun(id),
    onSuccess: () => {
      toast.success("Run cancelled");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openCount = useMemo(() => (policies.data?.items ?? []).reduce((n, p) => n + p.openRuns, 0), [policies.data?.items]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <PhoneCall className="h-5 w-5 text-primary" /> Escalation
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Person, then person, then channel. Anyone acknowledging an incident stops the chain; a maintenance window freezes it
            rather than cancelling it.
          </p>
        </div>
        {perms.canCreateEscalation && (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4 mr-1" /> New policy
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        {openCount > 0 && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-200">
            {openCount} escalation{openCount === 1 ? "" : "s"} in progress.
          </div>
        )}

        <Tabs defaultValue="policies">
          <TabsList>
            <TabsTrigger value="policies">Policies</TabsTrigger>
            <TabsTrigger value="runs">Runs</TabsTrigger>
          </TabsList>

          <TabsContent value="policies">
            <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/8 bg-white/3">
                    {["", "Policy", "Chain", "Triggers", "Open", ""].map((h, i) => (
                      <th key={i} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {policies.isLoading && (
                    <tr>
                      <td colSpan={6} className="px-3 py-8">
                        <Skeleton className="h-6 w-full" />
                      </td>
                    </tr>
                  )}
                  {!policies.isLoading && (policies.data?.items.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground text-xs">
                        No escalation policies. One that pages a person and then a channel is usually all a team needs.
                      </td>
                    </tr>
                  )}
                  {(policies.data?.items ?? []).map((p) => (
                    <tr key={p.id} className="border-b border-white/5 last:border-0 hover:bg-white/4">
                      <td className="px-3 py-2.5">
                        <Switch
                          checked={p.enabled}
                          disabled={toggleEnabled.isPending || !perms.canUpdateEscalation}
                          onCheckedChange={() => toggleEnabled.mutate(p)}
                          aria-label={`Enable ${p.name}`}
                        />
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-medium">{p.name}</div>
                        {p.description && <div className="text-[11px] text-muted-foreground max-w-xs truncate">{p.description}</div>}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-muted-foreground">
                        <ol className="space-y-0.5 list-none">
                          {p.steps.map((s) => (
                            <li key={s.id} className="flex items-center gap-1.5">
                              <span className="text-foreground/40 w-3">{s.position + 1}</span>
                              {s.label ?? (s.targetKind === "user" ? "Removed user" : "Removed channel")}
                              <span className="text-[10px]">{s.firesAt ? `· ${relTime(s.firesAt)}` : ""}</span>
                            </li>
                          ))}
                        </ol>
                        <div className="text-[10px] mt-1">
                          grace {p.initialDelayMinutes}m · timeout {p.stepTimeoutMinutes}m ·{" "}
                          {p.maxCycles === 0 ? "repeats forever" : `${p.maxCycles} cycle${p.maxCycles === 1 ? "" : "s"}`}
                          {!p.respectMaintenance && " · ignores maintenance"}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-muted-foreground">{p.eventTypes.join(", ")}</td>
                      <td className="px-3 py-2.5">
                        {p.openRuns > 0 ? <Badge variant="destructive">{p.openRuns} open</Badge> : <span className="text-xs text-muted-foreground">—</span>}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center justify-end gap-1">
                          {perms.canUpdateEscalation && (
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => setEditing(p)}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          {perms.canDeleteEscalation && (
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Delete" onClick={() => setDeleting(p)}>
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
          </TabsContent>

          <TabsContent value="runs">
            <div className="flex items-center gap-2 mb-3">
              <Select value={runStatus} onValueChange={(v) => setRunStatus(v as EscalationRunStatus | "all")}>
                <SelectTrigger className="h-8 w-44 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All runs</SelectItem>
                  {ESCALATION_RUN_STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s[0]!.toUpperCase() + s.slice(1)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="rounded-xl border border-white/10 bg-card/60 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/8 bg-white/3">
                    {["Started", "Incident", "Status", "Progress", "Next", ""].map((h) => (
                      <th key={h} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {runs.isLoading && (
                    <tr>
                      <td colSpan={6} className="px-3 py-8">
                        <Skeleton className="h-6 w-full" />
                      </td>
                    </tr>
                  )}
                  {!runs.isLoading && (runs.data?.items.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground text-xs">
                        No escalation runs {runStatus === "all" ? "" : `with status "${runStatus}"`}.
                      </td>
                    </tr>
                  )}
                  {(runs.data?.items ?? []).map((r) => (
                    <tr key={r.id} className="border-b border-white/5 last:border-0 hover:bg-white/4 align-top">
                      <td className="px-3 py-2.5 text-xs">
                        {fmtDateTime(r.startedAt)}
                        <span className="block text-[11px] text-muted-foreground">{relTime(r.startedAt)}</span>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="text-sm max-w-sm truncate" title={r.title}>
                          {r.title}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {r.policyName} · <code className="text-[10px]">{r.dedupKey}</code>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <Badge variant={RUN_BADGE[r.status]}>{r.status}</Badge>
                        {r.suppressedCount > 0 && (
                          <span className="block text-[10px] text-muted-foreground mt-1" title="Steps frozen by a maintenance window">
                            {r.suppressedCount} held by maintenance
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-muted-foreground space-y-0.5">
                        {r.steps.slice(-6).map((s, i) => (
                          <div key={`${s.cycle}-${s.position}-${i}`} className="flex items-center gap-1.5">
                            <span className={s.status === "sent" ? "text-red-400" : s.status === "suppressed" ? "text-amber-400" : "text-muted-foreground"}>
                              {s.status === "sent" ? "→" : s.status === "suppressed" ? "⏸" : "·"}
                            </span>
                            <span className="truncate max-w-[12rem]" title={s.reason ?? undefined}>
                              c{s.cycle + 1} · {s.label ?? s.targetKind}
                            </span>
                          </div>
                        ))}
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-muted-foreground">
                        {r.acknowledgedAt ? (
                          <span className="text-emerald-400">ack’d {relTime(r.acknowledgedAt)}</span>
                        ) : r.nextAt ? (
                          relTime(r.nextAt)
                        ) : (
                          "—"
                        )}
                        {r.acknowledgedBy && <span className="block">{r.acknowledgedBy}</span>}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center justify-end gap-1">
                          {(r.status === "open" || r.status === "acknowledged") && perms.canAcknowledge && (
                            <Button size="sm" variant="outline" className="h-7 text-xs" disabled={ackRun.isPending} onClick={() => ackRun.mutate(r.id)}>
                              <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Ack
                            </Button>
                          )}
                          {(r.status === "open" || r.status === "acknowledged") && perms.canUpdateEscalation && (
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Cancel without acknowledging" onClick={() => cancelRun.mutate(r.id)}>
                              <Ban className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          {r.serverId && (
                            <Link to="/servers/$serverId" params={{ serverId: String(r.serverId) }} className="text-muted-foreground hover:text-foreground" title="Open the server">
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </Link>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </TabsContent>
        </Tabs>
      </div>

      <EscalationPolicyFormDialog
        open={creating || !!editing}
        onOpenChange={(o) => {
          if (!o) {
            setCreating(false);
            setEditing(null);
          }
        }}
        policy={editing}
      />

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{deleting?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Runs already recorded stay in the log. Nothing new escalates through this policy once it is gone.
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
