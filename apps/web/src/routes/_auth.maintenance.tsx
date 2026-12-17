import { Fragment, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MaintenanceWindowDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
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
import { CheckCircle2, History, Pencil, Plus, Search, Trash2, Wrench } from "lucide-react";
import { toast } from "sonner";
import {
  acknowledgeMaintenance,
  deleteMaintenanceWindow,
  fetchMaintenanceOccurrences,
  fetchMaintenanceWindows,
  fetchMaintenanceAcks,
  maintenanceKeys,
  updateMaintenanceWindow,
} from "@/lib/maintenance-api";
import { MaintenanceWindowFormDialog } from "@/components/maintenance/maintenance-window-form-dialog";
import {
  ActiveMaintenanceBanner,
  WindowStateBadge,
  describeWindowSchedule,
  fmtDateTime,
  fmtDurationMinutes,
  relTime,
  useMaintenancePermissions,
} from "@/components/maintenance/maintenance-shared";

/**
 * Maintenance windows (T1-3): calendar and one-off suppression windows.
 *
 * The page deliberately states what a window does and does not do — suppression
 * covers alert delivery only, and every probe keeps running — because the
 * opposite assumption ("maintenance means we stopped looking") is how an outage
 * gets missed.
 */

export const Route = createFileRoute("/_auth/maintenance")({
  component: MaintenanceWindowsPage,
});

const SCOPE_SUMMARY: Record<MaintenanceWindowDto["scope"], string> = {
  server: "servers",
  service: "services",
  tag: "tagged",
  all: "everything",
};

function MaintenanceWindowsPage() {
  const qc = useQueryClient();
  const perms = useMaintenancePermissions();
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<MaintenanceWindowDto | null>(null);
  const [deleting, setDeleting] = useState<MaintenanceWindowDto | null>(null);
  const [expandOccurrences, setExpandOccurrences] = useState<number | null>(null);
  const [ackTarget, setAckTarget] = useState<MaintenanceWindowDto | null>(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: maintenanceKeys.list(),
    queryFn: fetchMaintenanceWindows,
    refetchInterval: 30_000,
  });

  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.items ?? [])
      .filter((w) => !q || w.name.toLowerCase().includes(q) || (w.description ?? "").toLowerCase().includes(q))
      // Active first, then soonest next: what matters right now is on top.
      .sort(
        (a, b) =>
          Number(b.currentlyActive) - Number(a.currentlyActive) ||
          (a.nextStartsAt ?? "9999").localeCompare(b.nextStartsAt ?? "9999") ||
          a.name.localeCompare(b.name),
      );
  }, [data?.items, search]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: maintenanceKeys.all });
  };

  const toggleEnabled = useMutation({
    mutationFn: (w: MaintenanceWindowDto) => updateMaintenanceWindow(w.id, { enabled: !w.enabled }),
    onSuccess: (w) => {
      toast.success(w.enabled ? "Window enabled" : "Window disabled");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: number) => deleteMaintenanceWindow(id),
    onSuccess: () => {
      toast.success("Maintenance window deleted");
      setDeleting(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const ack = useMutation({
    mutationFn: (w: MaintenanceWindowDto) => acknowledgeMaintenance({ windowId: w.id }),
    onSuccess: (r) => {
      toast.success(r.escalationRunId ? "Acknowledged — escalation stopped" : "Acknowledged");
      setAckTarget(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Wrench className="h-5 w-5 text-amber-500" /> Maintenance windows
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Suppress alert delivery for planned work. Probes keep running and downtime is still recorded — labelled as maintenance,
            never dropped.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="relative w-56">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
            <input
              placeholder="Search windows…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 w-full rounded-md border border-white/10 bg-white/5 pl-8 pr-2 text-xs outline-none focus:border-primary/50"
            />
          </div>
          {perms.canCreateWindow && (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4 mr-1" /> New window
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        <ActiveMaintenanceBanner />

        <Tabs defaultValue="windows">
          <TabsList>
            <TabsTrigger value="windows">Windows</TabsTrigger>
            <TabsTrigger value="acks">
              <History className="h-3.5 w-3.5" /> Acknowledgements
            </TabsTrigger>
          </TabsList>

          <TabsContent value="windows">
            <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/8 bg-white/3">
                    {["", "Window", "Scope", "Schedule", "Current occurrence", "Status", ""].map((h, i) => (
                      <th key={i} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {isLoading && (
                    <tr>
                      <td colSpan={7} className="px-3 py-8">
                        <Skeleton className="h-6 w-full" />
                      </td>
                    </tr>
                  )}
                  {isError && (
                    <tr>
                      <td colSpan={7} className="px-3 py-6 text-center text-destructive text-xs">
                        {(error as Error).message}
                      </td>
                    </tr>
                  )}
                  {!isLoading && !isError && items.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-3 py-8 text-center text-muted-foreground text-xs">
                        No maintenance windows yet. Create one to silence alerts for planned work without going blind.
                      </td>
                    </tr>
                  )}
                  {items.map((w) => (
                    <Fragment key={w.id}>
                      <tr className="border-b border-white/5 last:border-0 hover:bg-white/4 transition-colors align-top">
                        <td className="px-3 py-2.5">
                          <Switch
                            checked={w.enabled}
                            disabled={toggleEnabled.isPending || !perms.canUpdateWindow}
                            onCheckedChange={() => toggleEnabled.mutate(w)}
                            aria-label={`Enable ${w.name}`}
                          />
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-medium truncate max-w-[16rem]">{w.name}</div>
                          {w.description && <div className="text-[11px] text-muted-foreground truncate max-w-[16rem]">{w.description}</div>}
                          <div className="text-[11px] text-muted-foreground flex gap-1 mt-0.5 flex-wrap">
                            {w.suppressAlerts && <Badge variant="outline" className="text-[9px] px-1.5 py-0">alerts suppressed</Badge>}
                            {w.suppressDependents && <Badge variant="outline" className="text-[9px] px-1.5 py-0">+ dependents</Badge>}
                            {w.showOnStatusPages ? (
                              <Badge variant="outline" className="text-[9px] px-1.5 py-0">public banner</Badge>
                            ) : (
                              <Badge variant="secondary" className="text-[9px] px-1.5 py-0">internal</Badge>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-xs text-muted-foreground">
                          {SCOPE_SUMMARY[w.scope]}
                          {w.scope !== "all" && <span className="text-foreground/70"> · {w.targets.length}</span>}
                        </td>
                        <td className="px-3 py-2.5 text-xs text-muted-foreground">
                          <div>{describeWindowSchedule(w)}</div>
                          <div className="text-[11px]">{fmtDurationMinutes(w.durationMinutes)}</div>
                        </td>
                        <td className="px-3 py-2.5 text-xs">
                          {w.currentlyActive ? (
                            <span className="text-amber-300">
                              Until {fmtDateTime(w.activeUntil)}
                              <span className="block text-[11px] text-muted-foreground">since {fmtDateTime(w.activeSince)}</span>
                            </span>
                          ) : (
                            <span className="text-muted-foreground">{w.nextStartsAt ? fmtDateTime(w.nextStartsAt) : "—"}</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5">
                          <WindowStateBadge window={w} />
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex items-center justify-end gap-1">
                            {perms.canReadWindows && (
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7"
                                title="Upcoming occurrences"
                                onClick={() => setExpandOccurrences((id) => (id === w.id ? null : w.id))}
                              >
                                <History className="h-3.5 w-3.5" />
                              </Button>
                            )}
                            {perms.canAcknowledge && (
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7"
                                title="Acknowledge"
                                disabled={ack.isPending}
                                onClick={() => setAckTarget(w)}
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                            {perms.canUpdateWindow && (
                              <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => setEditing(w)}>
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                            )}
                            {perms.canDeleteWindow && (
                              <Button size="icon" variant="ghost" className="h-7 w-7" title="Delete" onClick={() => setDeleting(w)}>
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {expandOccurrences === w.id && (
                        <tr className="border-b border-white/5 bg-white/2">
                          <td colSpan={7} className="px-6 py-3">
                            <Occurrences windowId={w.id} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="text-[11px] text-muted-foreground mt-3">
              Escalation chains are configured separately under <span className="text-foreground/80">Escalation</span>. A window
              freezes a chain rather than cancelling it: an incident that started before your window still escalates when the window
              ends, if nobody has acknowledged it.
            </p>
          </TabsContent>

          <TabsContent value="acks">
            <AckList />
          </TabsContent>
        </Tabs>
      </div>

      <MaintenanceWindowFormDialog open={creating || !!editing} onOpenChange={(o) => {
          if (!o) {
            setCreating(false);
            setEditing(null);
          }
        }} window={editing} />

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{deleting?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Occurrences and acknowledgements go with it. Downtime already labelled as maintenance is kept — history records what
              happened, and suppressing alerts stops from now on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleting && remove.mutate(deleting.id)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!ackTarget} onOpenChange={(o) => !o && setAckTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Acknowledge "{ackTarget?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Records that you know this window is running. If an incident with the same target is escalating, acknowledging stops
              the chain.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => ackTarget && ack.mutate(ackTarget)}>Acknowledge</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Next few occurrences, so an operator can eyeball a cron + zone combination before trusting it. */
function Occurrences({ windowId }: { windowId: number }) {
  const { data, isLoading } = useQuery({
    queryKey: maintenanceKeys.occurrences(windowId),
    queryFn: () => fetchMaintenanceOccurrences(windowId, { limit: 8 }),
  });
  if (isLoading) return <Skeleton className="h-4 w-48" />;
  if (!data?.items.length) return <p className="text-xs text-muted-foreground">No upcoming occurrences materialised yet.</p>;
  return (
    <div className="flex flex-wrap gap-2">
      {data.items.map((o) => (
        <span
          key={o.id}
          className={`rounded-md border px-2 py-1 text-[11px] ${
            o.state === "active" ? "border-amber-500/40 bg-amber-500/10 text-amber-200" : "border-white/10 bg-white/5 text-muted-foreground"
          }`}
        >
          {fmtDateTime(o.startsAt)} → {fmtDateTime(o.endsAt)}
          {o.acknowledged && <span className="ml-1 text-emerald-400">· acked</span>}
        </span>
      ))}
    </div>
  );
}

function AckList() {
  const { data, isLoading } = useQuery({
    queryKey: maintenanceKeys.acks,
    queryFn: fetchMaintenanceAcks,
  });
  if (isLoading) return <Skeleton className="h-24 w-full" />;
  const items = data?.items ?? [];
  if (items.length === 0) {
    return <p className="text-xs text-muted-foreground p-6 text-center">Nothing acknowledged yet.</p>;
  }
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 overflow-hidden">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-white/8 bg-white/3">
            {["When", "Kind", "What", "By", "Note"].map((h) => (
              <th key={h} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((a) => (
            <tr key={a.id} className="border-b border-white/5 last:border-0">
              <td className="px-3 py-2 text-xs">
                {fmtDateTime(a.acknowledgedAt)}
                <span className="block text-[11px] text-muted-foreground">{relTime(a.acknowledgedAt)}</span>
              </td>
              <td className="px-3 py-2 text-xs text-muted-foreground">{a.kind}</td>
              <td className="px-3 py-2 text-xs">
                {a.windowId ? `window #${a.windowId}` : a.dedupKey ? <code className="text-[11px]">{a.dedupKey}</code> : "—"}
                {a.status !== "active" && <Badge variant="secondary" className="ml-2 text-[9px] px-1.5 py-0">{a.status}</Badge>}
              </td>
              <td className="px-3 py-2 text-xs">{a.acknowledgedBy}</td>
              <td className="px-3 py-2 text-xs text-muted-foreground max-w-md truncate">{a.note ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
