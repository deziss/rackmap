import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { NetBoxPreviewItemDto, NetBoxPreviewResponse, NetBoxSyncRunDto, NetBoxTargetDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MoreActionsMenu } from "@/components/more-actions-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Eye, Pencil, PlayCircle, Plus, RefreshCw, ShieldAlert, Square, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fetchMe, systemKeys } from "@/lib/queries";
import { relTime } from "@/components/maintenance/maintenance-shared";
import {
  cancelRun,
  createTarget,
  deleteTarget,
  fetchRunItems,
  fetchSyncs,
  fetchTargets,
  netboxKeys,
  previewTarget,
  startSync,
  testTarget,
  updateTarget,
} from "@/lib/netbox-api";

/**
 * Publish to NetBox (T3-A).
 *
 * Read-only by nature: this screen shows what RackMap WOULD write (preview) and
 * what a sync DID (run + per-item log). The API token exists in exactly one
 * place — the write that set it — so the form only ever replaces or clears it.
 * Deleting here forgets the mapping; it never deletes anything in NetBox, and
 * neither does a sync (delete-candidates are listed, never executed).
 */

export const Route = createFileRoute("/_auth/netbox")({
  component: NetBoxPage,
});

function useNetBoxPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return { read: !!can["netbox.read"], manage: !!can["netbox.manage"], sync: !!can["netbox.sync"] };
}

const PLANNED_STYLE: Record<string, string> = {
  create: "bg-emerald-100 text-emerald-800",
  update: "bg-amber-100 text-amber-800",
  "no-op": "bg-slate-100 text-slate-600",
  skip: "bg-orange-100 text-orange-800",
  "delete-candidate": "bg-red-100 text-red-800",
};

function NetBoxPage() {
  const qc = useQueryClient();
  const can = useNetBoxPermissions();
  const [editing, setEditing] = useState<NetBoxTargetDto | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<NetBoxTargetDto | null>(null);
  const [preview, setPreview] = useState<{ target: NetBoxTargetDto; data: NetBoxPreviewResponse | null } | null>(null);

  const targets = useQuery({ queryKey: netboxKeys.targets(), queryFn: fetchTargets, enabled: can.read });

  if (!can.read) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        <ShieldAlert className="mb-2 h-5 w-5" /> You do not have permission to view NetBox targets.
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Publish to NetBox</h1>
          <p className="text-sm text-muted-foreground">
            RackMap pushes inventory into NetBox (plan of record). Nothing is read back, and nothing is ever deleted in NetBox.
          </p>
        </div>
        {can.manage && (
          <Button onClick={() => setCreating(true)}>
            <Plus className="mr-1 h-4 w-4" /> Add target
          </Button>
        )}
      </div>

      {targets.isLoading && <Skeleton className="h-24 w-full" />}
      {targets.data && targets.data.items.length === 0 && (
        <p className="text-sm text-muted-foreground">No NetBox targets yet. A target needs a base URL from NETBOX_ALLOWED_CIDRS and an API token.</p>
      )}

      {targets.data?.items.map((t) => (
        <TargetCard
          key={t.id}
          target={t}
          can={can}
          onEdit={() => setEditing(t)}
          onDelete={() => setDeleting(t)}
          onPreviewed={(data) => setPreview({ target: t, data })}
        />
      ))}

      {(creating || editing) && (
        <TargetFormDialog
          target={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSaved={() => {
            setCreating(false);
            setEditing(null);
            void qc.invalidateQueries({ queryKey: netboxKeys.targets() });
          }}
        />
      )}

      {deleting && (
        <AlertDialog open onOpenChange={() => setDeleting(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete target “{deleting.name}”?</AlertDialogTitle>
              <AlertDialogDescription>
                RackMap forgets this target and its id mappings (so a future re-add would re-create objects). Nothing is deleted IN NetBox.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={async () => {
                  try {
                    await deleteTarget(deleting.id);
                    toast.success("Target deleted");
                    setDeleting(null);
                    void qc.invalidateQueries({ queryKey: netboxKeys.targets() });
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : "Delete failed");
                  }
                }}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {preview && <PreviewDialog target={preview.target} data={preview.data} onClose={() => setPreview(null)} />}
    </div>
  );
}

function TargetCard({
  target,
  can,
  onEdit,
  onDelete,
  onPreviewed,
}: {
  target: NetBoxTargetDto;
  can: { read: boolean; manage: boolean; sync: boolean };
  onEdit: () => void;
  onDelete: () => void;
  onPreviewed: (d: NetBoxPreviewResponse) => void;
}) {
  const qc = useQueryClient();
  const [testing, setTesting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const syncs = useQuery({
    queryKey: netboxKeys.syncs(target.id),
    queryFn: () => fetchSyncs(target.id, { limit: 5 }),
    enabled: can.read,
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.status === "running") ? 3000 : false),
  });

  const test = useMutation({
    mutationFn: () => testTarget(target.id),
    onMutate: () => setTesting(true),
    onSettled: () => setTesting(false),
    onSuccess: (r) => {
      if (r.ok) toast.success(`Reachable${r.version ? ` — NetBox ${r.version}` : ""}`);
      else toast.error(`${r.errorCode ?? "ERROR"}: ${r.reason ?? "unreachable"}`);
      void qc.invalidateQueries({ queryKey: netboxKeys.targets() });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Test failed"),
  });

  const doPreview = useMutation({
    mutationFn: () => previewTarget(target.id),
    onMutate: () => setPreviewing(true),
    onSettled: () => setPreviewing(false),
    onSuccess: (d) => onPreviewed(d),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Preview failed"),
  });

  const sync = useMutation({
    mutationFn: () => startSync(target.id),
    onMutate: () => setSyncing(true),
    onSettled: () => setSyncing(false),
    onSuccess: (r) => {
      toast.success(`Sync started (run ${r.runId})`);
      void qc.invalidateQueries({ queryKey: netboxKeys.syncs(target.id) });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Sync failed to start"),
  });

  const cancel = useMutation({
    mutationFn: (runId: number) => cancelRun(runId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: netboxKeys.syncs(target.id) }),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Cancel failed"),
  });

  return (
    <div className="rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{target.name}</span>
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{target.baseUrl}</code>
          {!target.hasToken && <Badge variant="destructive">no token</Badge>}
          {!target.enabled && <Badge variant="secondary">disabled</Badge>}
          {target.netboxVersion && <Badge variant="outline">NetBox {target.netboxVersion}</Badge>}
          {target.lastCheckOk === false && <Badge variant="destructive">last check failed</Badge>}
        </div>
        <div className="flex flex-wrap gap-2">
          <MoreActionsMenu triggerClassName="h-8 w-8">
            <DropdownMenuItem onClick={() => test.mutate()} disabled={testing}>
              <RefreshCw className={`mr-2 h-4 w-4 ${testing ? "animate-spin" : ""}`} /> Test connection
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => doPreview.mutate()} disabled={previewing || !target.hasToken}>
              <Eye className="mr-2 h-4 w-4" /> {previewing ? "Computing…" : "Preview changes"}
            </DropdownMenuItem>
          </MoreActionsMenu>
          {can.sync && (
            <Button size="sm" onClick={() => sync.mutate()} disabled={syncing || !target.enabled || !target.hasToken}>
              <PlayCircle className="mr-1 h-3.5 w-3.5" /> Sync now
            </Button>
          )}
          {can.manage && (
            <>
              <Button size="sm" variant="ghost" onClick={onEdit}>
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button size="sm" variant="ghost" onClick={onDelete}>
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
        </div>
      </div>

      {target.lastCheckAt && (
        <p className="mt-1 text-xs text-muted-foreground">
          Last check {relTime(target.lastCheckAt)}
          {target.lastCheckNote ? ` — ${target.lastCheckNote}` : ""}
        </p>
      )}

      {syncs.data && syncs.data.items.length > 0 && (
        <table className="mt-3 w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1 pr-3 font-medium">Run</th>
              <th className="py-1 pr-3 font-medium">Status</th>
              <th className="py-1 pr-3 font-medium">Created</th>
              <th className="py-1 pr-3 font-medium">Updated</th>
              <th className="py-1 pr-3 font-medium">No-ops</th>
              <th className="py-1 pr-3 font-medium">Skipped</th>
              <th className="py-1 pr-3 font-medium">Failed</th>
              <th className="py-1 pr-3 font-medium">Delete candidates</th>
              <th className="py-1 font-medium">Started</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {syncs.data.items.map((r) => (
              <RunRow key={r.id} run={r} canSync={can.sync} onCancel={(id) => cancel.mutate(id)} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function RunRow({ run, canSync, onCancel }: { run: NetBoxSyncRunDto; canSync: boolean; onCancel: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const items = useQuery({
    queryKey: netboxKeys.items(run.id),
    queryFn: () => fetchRunItems(run.id),
    enabled: open,
  });
  return (
    <>
      <tr className="border-t cursor-pointer" onClick={() => setOpen((v) => !v)}>
        <td className="py-1 pr-3">#{run.id}</td>
        <td className="py-1 pr-3">
          <Badge variant={run.status === "completed" ? "secondary" : run.status === "running" ? "default" : run.status === "cancelled" ? "outline" : "destructive"}>
            {run.cancelRequested && run.status === "running" ? "cancelling…" : run.status}
          </Badge>
          {run.error && <div className="text-xs text-red-700">{run.error}</div>}
        </td>
        <td className="py-1 pr-3">{run.created}</td>
        <td className="py-1 pr-3">{run.updated}</td>
        <td className="py-1 pr-3">{run.noops}</td>
        <td className="py-1 pr-3">{run.skipped}</td>
        <td className="py-1 pr-3">{run.failed}</td>
        <td className="py-1 pr-3">{run.deleteCandidates}</td>
        <td className="py-1 pr-3 text-xs text-muted-foreground">{relTime(run.startedAt)}</td>
        <td className="py-1 text-right">
          {canSync && run.status === "running" && (
            <Button
              size="sm"
              variant="ghost"
              onClick={(e) => {
                e.stopPropagation();
                onCancel(run.id);
              }}
            >
              <Square className="h-3.5 w-3.5" />
            </Button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="border-t">
          <td colSpan={10} className="bg-muted/40 p-2">
            {items.isLoading && <div className="text-xs text-muted-foreground">Loading per-object results…</div>}
            {items.data && (
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="py-0.5 pr-2 font-medium">Type</th>
                    <th className="py-0.5 pr-2 font-medium">Object</th>
                    <th className="py-0.5 pr-2 font-medium">Planned</th>
                    <th className="py-0.5 pr-2 font-medium">Result</th>
                    <th className="py-0.5 pr-2 font-medium">Remote id</th>
                    <th className="py-0.5 font-medium">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {items.data.items.map((i) => (
                    <tr key={i.id} className="border-t border-border/50">
                      <td className="py-0.5 pr-2">{i.objectType}</td>
                      <td className="py-0.5 pr-2">{i.localLabel}</td>
                      <td className="py-0.5 pr-2">{i.planned}</td>
                      <td className="py-0.5 pr-2">{i.status}</td>
                      <td className="py-0.5 pr-2">{i.remoteId ?? "—"}</td>
                      <td className="py-0.5 text-muted-foreground">{i.reason ?? ""}</td>
                    </tr>
                  ))}
                  {items.data.items.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-1 text-muted-foreground">
                        No items recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function PreviewDialog({ target, data, onClose }: { target: NetBoxTargetDto; data: NetBoxPreviewResponse | null; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Preview — {target.name}</DialogTitle>
          <DialogDescription>
            What a sync against this target would do right now. Nothing has been written. NetBox deletions are never performed — candidates are listed only.
          </DialogDescription>
        </DialogHeader>
        {data?.degraded && (
          <div className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">
            Plan degraded — a sync now would refuse to run. {data.reason}
          </div>
        )}
        {data && (
          <>
            <div className="flex flex-wrap gap-2 text-sm">
              <Badge className={PLANNED_STYLE.create}>{data.counts.create} create</Badge>
              <Badge className={PLANNED_STYLE.update}>{data.counts.update} update</Badge>
              <Badge className={PLANNED_STYLE["no-op"]}>{data.counts.noop} no-op</Badge>
              <Badge className={PLANNED_STYLE.skip}>{data.counts.skip} skip</Badge>
              <Badge className={PLANNED_STYLE["delete-candidate"]}>{data.counts.deleteCandidate} delete candidates</Badge>
            </div>
            {data.warnings.map((w, i) => (
              <p key={i} className="text-xs text-amber-700">
                {w}
              </p>
            ))}
            <div className="max-h-[50vh] overflow-auto rounded border">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-background">
                  <tr className="text-left text-muted-foreground">
                    <th className="p-1.5 pr-2 font-medium">Type</th>
                    <th className="p-1.5 pr-2 font-medium">Object</th>
                    <th className="p-1.5 pr-2 font-medium">Planned</th>
                    <th className="p-1.5 pr-2 font-medium">Reason / payload</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((it: NetBoxPreviewItemDto) => (
                    <tr key={`${it.objectType}:${it.localKey}`} className="border-t">
                      <td className="p-1.5 pr-2">{it.objectType}</td>
                      <td className="p-1.5 pr-2">{it.localLabel}</td>
                      <td className="p-1.5 pr-2">
                        <span className={`rounded px-1 ${PLANNED_STYLE[it.planned] ?? ""}`}>{it.planned}</span>
                      </td>
                      <td className="p-1.5 text-muted-foreground">
                        {it.reason ?? (it.payload ? <code className="break-all">{JSON.stringify(it.payload)}</code> : "")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {!data && <p className="text-sm text-muted-foreground">The preview is computed when this dialog opens…</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TargetFormDialog({ target, onClose, onSaved }: { target: NetBoxTargetDto | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(target?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(target?.baseUrl ?? "https://");
  const [token, setToken] = useState("");
  const [deviceRoleName, setDeviceRoleName] = useState(target?.deviceRoleName ?? "");
  const [enabled, setEnabled] = useState(target?.enabled ?? true);
  const [clearToken, setClearToken] = useState(false);

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        deviceRoleName: deviceRoleName.trim() ? deviceRoleName.trim() : null,
        enabled,
        ...(token.trim() ? { token: token.trim() } : clearToken ? { token: null } : {}),
      };
      if (target) return updateTarget(target.id, body);
      return createTarget({ ...body, siteMapping: null });
    },
    onSuccess: () => {
      toast.success(target ? "Target updated" : "Target created");
      onSaved();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Save failed"),
  });

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{target ? `Edit target — ${target.name}` : "New NetBox target"}</DialogTitle>
          <DialogDescription>
            The URL must be reachable under NETBOX_ALLOWED_CIDRS (the outbound guard checks it on save and on every request). The token is stored encrypted and
            can never be read back — set a new one to replace it.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="nb-name">Name</Label>
            <Input id="nb-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="prod-cmdb" />
          </div>
          <div>
            <Label htmlFor="nb-url">Base URL</Label>
            <Input id="nb-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://netbox.example.com" />
          </div>
          <div>
            <Label htmlFor="nb-token">{target ? "Replace token (optional)" : "API token"}</Label>
            <Input id="nb-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={target?.hasToken ? "unchanged unless you type a new one" : "NetBox API token"} />
            {target?.hasToken && (
              <label className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                <input type="checkbox" checked={clearToken} onChange={(e) => setClearToken(e.target.checked)} /> Clear the stored token
              </label>
            )}
          </div>
          <div>
            <Label htmlFor="nb-role">Device role name (looked up, never created)</Label>
            <Input id="nb-role" value={deviceRoleName} onChange={(e) => setDeviceRoleName(e.target.value)} placeholder="Server (default)" />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={enabled} onCheckedChange={setEnabled} /> Enabled
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} disabled={!name.trim() || !baseUrl.trim()}>
            {target ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
