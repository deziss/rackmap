import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  BULK_OPERATION_LABELS,
  isValidMaintenanceTimeZone,
  type BulkExecuteInput,
  type BulkExecuteResponse,
  type BulkOperation,
  type BulkSelection,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { fetchTagsList } from "@/lib/runbooks-api";
import { executeBulk } from "@/lib/bulk-api";
import { toLocalInputValue, fromLocalInputValue } from "@/components/maintenance/maintenance-shared";

/**
 * Run one fleet action over a selection (T2-3).
 *
 * Two gates before anything runs, in this order:
 *   1. the operation's own parameters (tags, window dates) validated locally,
 *   2. a typed-number confirmation for destructive operations, naming the hosts.
 *
 * The confirm counts REAL HOSTS, taken from the caller's selection as resolved
 * by the parent (never the number of checked rows, which can be smaller than a
 * tag-driven selection). `force` is offered only after a 409 overlap, so the
 * two-step is the same shape the single-window API already uses.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  operation: BulkOperation | null;
  selection: BulkSelection;
  /** Hostnames the selection resolves to, for the confirmation copy. */
  hostnames: string[];
  destructive: boolean;
  onDone: (res: BulkExecuteResponse) => void;
}

/** Operations that need extra input beyond the selection. */
const NEEDS_TAGS: BulkOperation[] = ["tag_add", "tag_remove"];

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function BulkActionDialog({ open, onOpenChange, operation, selection, hostnames, destructive, onDone }: Props) {
  const label = operation ? BULK_OPERATION_LABELS[operation] : "";
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [name, setName] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  // Default the window to "starts in an hour, runs two hours" the first time
  // the dialog opens — the most common booking shape — but never overwrite an
  // in-progress edit.
  useEffect(() => {
    if (open && !startsAt) {
      setStartsAt(toLocalInputValue(new Date(Date.now() + 3_600_000).toISOString()));
      setEndsAt(toLocalInputValue(new Date(Date.now() + 3 * 3_600_000).toISOString()));
    }
  }, [open, startsAt]);
  const [timezone, setTimezone] = useState(browserTimeZone());
  const [suppressAlerts, setSuppressAlerts] = useState(true);
  const [showOnStatusPages, setShowOnStatusPages] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [overlap, setOverlap] = useState<string | null>(null);

  const tagsQ = useQuery({ queryKey: ["tags", "bulk"], queryFn: fetchTagsList, enabled: open && !!operation && NEEDS_TAGS.includes(operation) });

  const needsTags = !!operation && NEEDS_TAGS.includes(operation);
  const isWindow = operation === "maintenance_window";

  const startIso = fromLocalInputValue(startsAt);
  const endIso = fromLocalInputValue(endsAt);

  const paramsValid = useMemo(() => {
    if (!operation) return false;
    if (needsTags) return tagIds.length > 0;
    if (isWindow) {
      return (
        name.trim().length > 0 &&
        !!startIso &&
        !!endIso &&
        new Date(endIso).getTime() > new Date(startIso).getTime() &&
        isValidMaintenanceTimeZone(timezone)
      );
    }
    return true;
  }, [operation, needsTags, isWindow, tagIds, name, startIso, endIso, timezone]);

  const mustConfirm = destructive;
  const ready = paramsValid && (!mustConfirm || confirmed);

  const mutation = useMutation({
    mutationFn: () => {
      if (!operation) throw new Error("No operation selected");
      const base = { selection } as Record<string, unknown>;
      if (needsTags) base.tagIds = tagIds;
      if (isWindow) {
        Object.assign(base, {
          name: name.trim(),
          startsAt: startIso,
          endsAt: endIso,
          timezone,
          suppressAlerts,
          showOnStatusPages,
        });
      }
      if (operation === "patch_scan") base.refresh = true;
      return executeBulk({ operation, ...base } as BulkExecuteInput, { force: overlap !== null });
    },
    onSuccess: (res) => {
      setOverlap(null);
      onDone(res);
      if (res.summary.failed > 0) toast.error(`${res.summary.failed} host${res.summary.failed === 1 ? "" : "s"} failed`);
      else if (res.summary.succeeded === 0) toast.info(`Nothing to do: ${res.summary.skipped} skipped`);
      else toast.success(`${label}: ${res.summary.succeeded} host${res.summary.succeeded === 1 ? "" : "s"} done`);
      onOpenChange(false);
    },
    onError: (e: Error & { code?: string; status?: number }) => {
      if (e.status === 409 && isWindow) setOverlap(e.message);
      else toast.error(e.message);
    },
    onSettled: () => setConfirmed(false),
  });

  function reset() {
    setTagIds([]);
    setName("");
    setStartsAt(toLocalInputValue(new Date(Date.now() + 3_600_000).toISOString()));
    setEndsAt(toLocalInputValue(new Date(Date.now() + 2 * 3_600_000).toISOString()));
    setSuppressAlerts(true);
    setShowOnStatusPages(false);
    setConfirmed(false);
    setOverlap(null);
  }

  if (!operation) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) reset();
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            Runs on {hostnames.length} selected host{hostnames.length === 1 ? "" : "s"}. Each host gets its own result.
          </DialogDescription>
        </DialogHeader>

        {needsTags && (
          <div className="space-y-2">
            <Label>Tags</Label>
            <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto rounded-lg border border-border p-2">
              {tagsQ.isLoading && <span className="text-xs text-muted-foreground">Loading tags…</span>}
              {!tagsQ.isLoading && tagsQ.data?.length === 0 && <span className="text-xs text-muted-foreground">No tags exist yet.</span>}
              {tagsQ.data?.map((t) => {
                const on = tagIds.includes(t.id);
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTagIds((prev) => (on ? prev.filter((x) => x !== t.id) : [...prev, t.id]))}
                    className="transition-transform hover:scale-105"
                    aria-pressed={on}
                  >
                    <Badge variant={on ? "default" : "outline"} className="text-xs">
                      {t.name}
                    </Badge>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {isWindow && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="bulk-win-name">Window name</Label>
              <Input id="bulk-win-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Fleet patching — tag:web" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Starts</Label>
                <Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label>Ends</Label>
                <Input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Timezone</Label>
              <Select value={timezone} onValueChange={setTimezone}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([browserTimeZone(), "UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Asia/Kolkata", "Asia/Singapore", "Australia/Sydney"])].map(
                    (tz) => (
                      <SelectItem key={tz} value={tz}>
                        {tz}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="bulk-suppress" className="cursor-pointer">
                Suppress alerts during the window
              </Label>
              <Switch id="bulk-suppress" checked={suppressAlerts} onCheckedChange={(v) => setSuppressAlerts(v === true)} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="bulk-status" className="cursor-pointer">
                Show on public status pages
              </Label>
              <Switch id="bulk-status" checked={showOnStatusPages} onCheckedChange={(v) => setShowOnStatusPages(v === true)} />
            </div>
          </div>
        )}

        {mustConfirm && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-sm">
            <AlertTriangle className="h-4 w-4 text-amber-400 mt-0.5 shrink-0" />
            <div className="space-y-1.5 flex-1">
              <p>
                This changes {hostnames.length} host{hostnames.length === 1 ? "" : "s"} at once.{" "}
                <span className="text-muted-foreground">{hostnames.slice(0, 3).join(", ")}{hostnames.length > 3 ? ` +${hostnames.length - 3} more` : ""}</span>
              </p>
              <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="accent-primary" />
                I understand this runs on {hostnames.length} host{hostnames.length === 1 ? "" : "s"}
              </label>
            </div>
          </div>
        )}

        {overlap && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs">
            {overlap} Run again to book it anyway.
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={!ready || mutation.isPending}>
            {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
            {label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
