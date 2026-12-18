import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RackDto } from "@inv/shared";
import { apiFetch, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { systemKeys, fetchMe, lookupKeys } from "@/lib/queries";
import { deleteRack, fetchRacks, rackKeys } from "@/lib/racks-api";
import { Pencil, Plus, Search, ServerCog, Trash2 } from "lucide-react";
import { toast } from "sonner";

export const Route = createFileRoute("/_auth/racks/")({
  component: RacksPage,
});

interface LookupEntry { id: number; name: string }

function useRackPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return {
    canCreate: !!can["rack.create"],
    canUpdate: !!can["rack.update"],
    canDelete: !!can["rack.delete"],
  };
}

/** "24/42U used, longest contiguous free run 6U" with a quiet capacity bar. */
function CapacityBar({ rack }: { rack: RackDto }) {
  const pct = rack.heightU > 0 ? Math.min(100, Math.round((rack.usedU / rack.heightU) * 100)) : 0;
  const tone = pct >= 90 ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <div className="space-y-1">
      <div className="h-1.5 w-full max-w-[220px] overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        {rack.usedU}/{rack.heightU}U used, longest contiguous free run {rack.longestFreeRunU}U
      </p>
    </div>
  );
}

function RackFormDialog({ rack, onSaved }: { rack?: RackDto | null; onSaved?: () => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const isEdit = !!rack;
  const { data: locations = [] } = useQuery<LookupEntry[]>({
    queryKey: lookupKeys.list("locations"),
    queryFn: () => apiFetch("/api/v1/lookups/locations"),
  });
  const [name, setName] = useState(rack?.name ?? "");
  const [code, setCode] = useState(rack?.code ?? "");
  const [locationId, setLocationId] = useState<number | "">(rack?.locationId ?? "");
  const [heightU, setHeightU] = useState<number>(rack?.heightU ?? 42);

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        code: code.trim() || null,
        locationId: Number(locationId),
        heightU: Number(heightU),
      };
      return isEdit
        ? apiFetch(`/api/v1/racks/${rack!.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : apiFetch("/api/v1/racks", { method: "POST", body: JSON.stringify(body) });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: rackKeys.all });
      toast.success(isEdit ? "Rack updated" : "Rack created");
      setOpen(false);
      onSaved?.();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {isEdit ? (
          <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit rack">
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        ) : (
          <Button size="sm">
            <Plus className="h-4 w-4 mr-1" /> Add Rack
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Rack" : "Add Rack"}</DialogTitle>
        </DialogHeader>
        <form
          className="space-y-3 mt-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || locationId === "") {
              toast.error("Rack name and location are required");
              return;
            }
            save.mutate();
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>Rack name *</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Rack A1" />
            </div>
            <div className="space-y-1">
              <Label>Short code</Label>
              <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="e.g. R01" />
            </div>
            <div className="space-y-1">
              <Label>Location *</Label>
              <select
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                value={locationId}
                onChange={(e) => setLocationId(e.target.value ? Number(e.target.value) : "")}
              >
                <option value="">— Pick a location —</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <Label>Height (U)</Label>
              <Input type="number" min={4} max={60} value={heightU} onChange={(e) => setHeightU(Number(e.target.value))} />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Saving…" : isEdit ? "Update" : "Create"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RacksPage() {
  const qc = useQueryClient();
  const perms = useRackPermissions();
  const [search, setSearch] = useState("");
  const [deleting, setDeleting] = useState<RackDto | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: rackKeys.list(),
    queryFn: () => fetchRacks(),
  });
  // The list endpoint filters by location server-side; search is done client
  // side over the returned page because rack counts per site are small.
  const racks = (data?.items ?? []).filter(
    (r) =>
      !search ||
      r.name.toLowerCase().includes(search.toLowerCase()) ||
      (r.code ?? "").toLowerCase().includes(search.toLowerCase()) ||
      r.location.name.toLowerCase().includes(search.toLowerCase()),
  );

  const remove = useMutation({
    mutationFn: (id: number) => deleteRack(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: rackKeys.all });
      toast.success("Rack deleted");
      setDeleting(null);
    },
    // A rack with servers mounted answers 409 — that message is the point,
    // so surface it instead of a generic failure.
    onError: (e: Error) => toast.error(e instanceof ApiError ? e.message : "Failed to delete rack"),
  });

  return (
    <div className="space-y-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <ServerCog className="h-5 w-5" /> Racks
          </h1>
          <p className="text-sm text-muted-foreground">
            Where servers are mounted. Click a rack for its front/back elevation.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              className="pl-8 w-56"
              placeholder="Search racks…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {perms.canCreate && <RackFormDialog />}
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
        </div>
      ) : racks.length === 0 ? (
        <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">
          No racks yet. {perms.canCreate ? "Add one, then mount servers into it from the server form." : ""}
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {racks.map((rack) => (
            <div key={rack.id} className="rounded-lg border bg-card p-4 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <Link
                  to="/racks/$rackId"
                  params={{ rackId: String(rack.id) }}
                  className="font-medium hover:text-sky-400"
                >
                  {rack.name}
                  {rack.code && <span className="ml-2 text-xs text-muted-foreground font-mono">{rack.code}</span>}
                </Link>
                {(perms.canUpdate || perms.canDelete) && (
                  <div className="flex items-center">
                    {perms.canUpdate && <RackFormDialog rack={rack} />}
                    {perms.canDelete && (
                      <Button size="icon" variant="ghost" className="h-7 w-7" title="Delete rack" onClick={() => setDeleting(rack)}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <p className="text-xs text-muted-foreground">{rack.location.name}</p>
              <CapacityBar rack={rack} />
              <p className="text-xs text-muted-foreground">
                {rack.deviceCount} device{rack.deviceCount === 1 ? "" : "s"} mounted
              </p>
            </div>
          ))}
        </div>
      )}

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete rack "{deleting?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Only empty racks can be deleted — unmount its servers first. This is recorded in the audit log.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleting && remove.mutate(deleting.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
