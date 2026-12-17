import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MAINTENANCE_SCOPES,
  MaintenanceWindowCreateInput,
  isValidMaintenanceTimeZone,
  type MaintenanceScope,
  type MaintenanceWindowCreateInput as CreateInput,
  type MaintenanceWindowDto,
  type MaintenanceWindowUpdateInput as UpdateInput,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { CronExpressionInput } from "@/components/cron/cron-expression-input";
import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { fetchServers, fetchServices, serverKeys, serviceKeys } from "@/lib/queries";
import { createMaintenanceWindow, maintenanceKeys, updateMaintenanceWindow } from "@/lib/maintenance-api";
import { fromLocalInputValue, toLocalInputValue } from "./maintenance-shared";

/**
 * Create or edit a maintenance window.
 *
 * The form validates against the SAME zod schemas the API uses, so a window
 * that saves here cannot be rejected there — with schedule + timezone + scope
 * cross-field rules, a second opinion at submit time is worth more than a
 * minimal form and a 400 toast.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  window?: MaintenanceWindowDto | null;
  onSaved?: (w: MaintenanceWindowDto) => void;
}

type Kind = "one_off" | "recurring";

const SCOPE_LABEL: Record<MaintenanceScope, string> = {
  server: "Chosen servers",
  service: "Chosen services",
  tag: "Everything with a tag",
  all: "Every server and service",
};

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function MaintenanceWindowFormDialog({ open, onOpenChange, window: existing, onSaved }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [kind, setKind] = useState<Kind>("one_off");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [timezone, setTimezone] = useState(browserTimeZone);
  const [scope, setScope] = useState<MaintenanceScope>("server");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [durationMinutes, setDurationMinutes] = useState("60");
  const [recurrence, setRecurrence] = useState("0 3 * * 0");
  const [suppressAlerts, setSuppressAlerts] = useState(true);
  const [suppressDependents, setSuppressDependents] = useState(true);
  const [showOnStatusPages, setShowOnStatusPages] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [targets, setTargets] = useState<{ kind: "server" | "service" | "tag"; targetId: number }[]>([]);

  useEffect(() => {
    if (!open) return;
    setKind((existing?.kind as Kind) ?? "one_off");
    setName(existing?.name ?? "");
    setDescription(existing?.description ?? "");
    setTimezone(existing?.timezone ?? browserTimeZone());
    setScope(existing?.scope ?? "server");
    setStartsAt(toLocalInputValue(existing?.startsAt));
    setEndsAt(toLocalInputValue(existing?.endsAt));
    setDurationMinutes(String(existing?.durationMinutes ?? 60));
    setRecurrence(existing?.recurrence ?? "0 3 * * 0");
    setSuppressAlerts(existing?.suppressAlerts ?? true);
    setSuppressDependents(existing?.suppressDependents ?? true);
    setShowOnStatusPages(existing?.showOnStatusPages ?? true);
    setEnabled(existing?.enabled ?? true);
    setTargets((existing?.targets ?? []).map((t) => ({ kind: t.kind, targetId: t.targetId })));
  }, [open, existing]);

  const timeZones = useMemo(() => {
    try {
      return Intl.supportedValuesOf("timeZone");
    } catch {
      return [] as string[];
    }
  }, []);

  // Target pickers reuse the inventory list endpoints — no new API surface.
  const servers = useQuery({
    queryKey: [...serverKeys.list({ limit: 1000 }), "maintenance-picker"],
    queryFn: () => fetchServers({ limit: 1000 }),
    enabled: open && scope === "server",
    staleTime: 60_000,
  });
  const services = useQuery({
    queryKey: [...serviceKeys.list({ limit: 1000 }), "maintenance-picker"],
    queryFn: () => fetchServices({ limit: 1000 }),
    enabled: open && scope === "service",
    staleTime: 60_000,
  });
  const tags = useQuery({
    queryKey: ["tags", "maintenance-picker"],
    queryFn: async () => (await fetch("/api/v1/tags", { credentials: "include" }).then((r) => r.json())) as { id: number; name: string }[],
    enabled: open && scope === "tag",
    staleTime: 60_000,
  });

  const options: { id: number; label: string; sub?: string }[] =
    scope === "server"
      ? (servers.data?.items ?? []).map((s: { id: number; hostname: string; ip?: string }) => ({ id: s.id, label: s.hostname, sub: s.ip }))
      : scope === "service"
        ? (services.data?.items ?? []).map((s: { id: number; serviceName: string; domain?: string | null }) => ({
            id: s.id,
            label: s.serviceName,
            sub: s.domain ?? undefined,
          }))
        : (tags.data ?? []).map((t) => ({ id: t.id, label: t.name }));

  const selected = new Set(targets.map((t) => t.targetId));

  const payload = {
    name: name.trim(),
    description: description.trim() || null,
    kind,
    timezone: timezone.trim(),
    scope,
    targets: scope === "all" ? [] : targets,
    startsAt: fromLocalInputValue(startsAt),
    endsAt: kind === "one_off" ? fromLocalInputValue(endsAt) : endsAt ? fromLocalInputValue(endsAt) : null,
    durationMinutes: Math.round(Number(durationMinutes)),
    recurrence: kind === "recurring" ? recurrence.trim() : null,
    suppressAlerts,
    suppressDependents,
    showOnStatusPages,
    enabled,
  };

  const errors = (() => {
    const out: string[] = [];
    if (!payload.startsAt) out.push("Pick when the window starts");
    if (kind === "one_off" && !payload.endsAt) out.push("A one-off window needs an end time");
    if (payload.startsAt && payload.endsAt && payload.endsAt <= payload.startsAt) out.push("The window must end after it starts");
    if (kind === "recurring" && !payload.recurrence) out.push("A recurring window needs a schedule");
    if (!isValidMaintenanceTimeZone(payload.timezone)) out.push(`Unknown time zone "${payload.timezone}"`);
    if (!Number.isFinite(payload.durationMinutes) || payload.durationMinutes < 1) out.push("Duration must be at least 1 minute");
    if (scope !== "all" && targets.length === 0) out.push(`Choose at least one ${scope} for the window to cover`);
    if (out.length === 0) {
      const parsed = MaintenanceWindowCreateInput.safeParse(payload);
      if (!parsed.success) out.push(parsed.error.issues[0]?.message ?? "Invalid input");
    }
    return out;
  })();

  const mutation = useMutation({
    mutationFn: async () => {
      const input = MaintenanceWindowCreateInput.parse(payload) as CreateInput;
      return isEdit && existing
        ? updateMaintenanceWindow(existing.id, input as unknown as UpdateInput)
        : createMaintenanceWindow(input);
    },
    onSuccess: (w) => {
      toast.success(isEdit ? "Maintenance window updated" : "Maintenance window created");
      qc.invalidateQueries({ queryKey: maintenanceKeys.all });
      onSaved?.(w);
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggle = (id: number) =>
    setTargets((prev) => {
      const has = prev.some((t) => t.targetId === id);
      // Scope changes invalidate the old rows: a "server" window holding service
      // ids would silently cover nothing.
      if (has) return prev.filter((t) => t.targetId !== id);
      const mine = scope as "server" | "service" | "tag";
      return [...prev.filter((t) => t.kind === mine), { kind: mine, targetId: id }];
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit maintenance window" : "New maintenance window"}</DialogTitle>
          <DialogDescription>
            Alerts are suppressed while the window is open. Probes keep running and downtime is still recorded — labelled as
            maintenance, never dropped.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Name</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Database failover drill" />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Type</Label>
              <Select value={kind} onValueChange={(v) => setKind(v as Kind)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="one_off">One-off</SelectItem>
                  <SelectItem value="recurring">Recurring (cron)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Description</Label>
            <Textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What is happening, and what your users should expect. This text can be published on a status page."
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">{kind === "recurring" ? "First occurrence" : "Starts"}</Label>
              <Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            </div>
            <div className="space-y-1">
              {kind === "one_off" ? (
                <>
                  <Label className="text-xs">Ends</Label>
                  <Input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
                </>
              ) : (
                <>
                  <Label className="text-xs">Duration per occurrence (minutes)</Label>
                  <Input type="number" min={1} value={durationMinutes} onChange={(e) => setDurationMinutes(e.target.value)} />
                </>
              )}
            </div>
          </div>

          {kind === "one_off" && (
            <p className="text-[11px] text-muted-foreground -mt-2">
              Duration is derived from start and end. Recurring windows take a duration instead, because the schedule decides when
              each one begins.
            </p>
          )}

          {kind === "recurring" && (
            <div className="space-y-2">
              <CronExpressionInput value={recurrence} onChange={setRecurrence} timezone={isValidMaintenanceTimeZone(timezone) ? timezone : "UTC"} />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Schedule stops after (optional)</Label>
                  <Input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
                  <p className="text-[11px] text-muted-foreground">Leave empty to repeat until you delete the window.</p>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Time zone</Label>
                  <Input value={timezone} onChange={(e) => setTimezone(e.target.value)} list="maintenance-timezones" />
                  <datalist id="maintenance-timezones">
                    {timeZones.map((tz) => (
                      <option key={tz} value={tz} />
                    ))}
                  </datalist>
                </div>
              </div>
            </div>
          )}

          {kind === "one_off" && (
            <div className="space-y-1">
              <Label className="text-xs">Time zone</Label>
              <Input value={timezone} onChange={(e) => setTimezone(e.target.value)} list="maintenance-timezones" />
              <p className="text-[11px] text-muted-foreground">
                Recorded for the audit trail. A one-off is an absolute instant, so the zone does not shift it.
              </p>
            </div>
          )}

          <div className="space-y-2">
            <Label className="text-xs">Scope</Label>
            <Select
              value={scope}
              onValueChange={(v) => {
                const next = v as MaintenanceScope;
                setScope(next);
                // Clear the picker when the kind of thing being targeted changes.
                if (next !== scope) setTargets([]);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(MAINTENANCE_SCOPES as readonly string[]).map((s) => (
                  <SelectItem key={s} value={s}>
                    {SCOPE_LABEL[s as MaintenanceScope]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {scope !== "all" && (
              <div className="rounded-md border border-border/60 max-h-52 overflow-y-auto p-2 space-y-1">
                {options.length === 0 ? (
                  <p className="text-xs text-muted-foreground p-2">Nothing to choose yet.</p>
                ) : (
                  options.map((o) => (
                    <label key={o.id} className="flex items-center gap-2 text-sm px-2 py-1 rounded hover:bg-muted/50 cursor-pointer">
                      <Checkbox checked={selected.has(o.id)} onCheckedChange={() => toggle(o.id)} />
                      <span className="truncate">{o.label}</span>
                      {o.sub && <span className="text-xs text-muted-foreground truncate">{o.sub}</span>}
                    </label>
                  ))
                )}
              </div>
            )}
            {scope === "all" && (
              <p className="text-[11px] text-muted-foreground">
                Covers every server and service, including ones added later. Use it for a site-wide freeze.
              </p>
            )}
          </div>

          <div className="space-y-2 rounded-md border border-border/60 p-3">
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={suppressAlerts} onCheckedChange={setSuppressAlerts} className="mt-0.5" />
              <span className="text-sm">
                Suppress alerts
                <span className="block text-[11px] text-muted-foreground">
                  Probes still run and history is still written. Only the sending is paused.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={suppressDependents} onCheckedChange={setSuppressDependents} className="mt-0.5" />
              <span className="text-sm">
                Include services on covered hosts
                <span className="block text-[11px] text-muted-foreground">
                  A host inside the window that goes down also silences the services running on it.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={showOnStatusPages} onCheckedChange={setShowOnStatusPages} className="mt-0.5" />
              <span className="text-sm">
                Publish on status pages
                <span className="block text-[11px] text-muted-foreground">
                  Off keeps the window internal: visitors see no banner, and downtime still reads as maintenance rather than an outage.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={enabled} onCheckedChange={setEnabled} className="mt-0.5" />
              <span className="text-sm">Enabled</span>
            </label>
          </div>

          {errors.length > 0 && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
              {errors.map((e) => (
                <p key={e} className="flex items-start gap-2">
                  <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  {e}
                </p>
              ))}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={errors.length > 0 || mutation.isPending}>
            {mutation.isPending ? "Saving…" : isEdit ? "Save" : "Create window"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
