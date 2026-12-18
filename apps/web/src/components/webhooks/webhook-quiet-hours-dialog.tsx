import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertChannelQuietHoursInput, isValidMaintenanceTimeZone, type QuietHoursEntry, type WebhookEndpointDto } from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertCircle, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { putQuietHours, webhookKeys } from "@/lib/webhooks-api";

/**
 * Per-endpoint quiet hours (T2-6). Same schedule UI and the same semantics as
 * the alert-channel version: a delivery due inside quiet hours is DEFERRED, not
 * dropped - it goes out when the span ends.
 *
 * This is the per-receiver knob. Maintenance-window suppression is the
 * estate-wide one and applies to webhook deliveries regardless; the two are
 * documented separately in docs/CONFIGURATION.md on purpose.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  endpoint: WebhookEndpointDto | null;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function WebhookQuietHoursDialog({ open, onOpenChange, endpoint }: Props) {
  const qc = useQueryClient();
  const [entries, setEntries] = useState<QuietHoursEntry[]>([]);
  const [timezone, setTimezone] = useState(browserTimeZone);

  useEffect(() => {
    if (!open || !endpoint) return;
    setEntries(endpoint.quietHours ? endpoint.quietHours.map((e) => ({ ...e, days: e.days ? [...e.days] : undefined })) : []);
    setTimezone(endpoint.quietTimezone || browserTimeZone());
  }, [open, endpoint]);

  const timeZones = useMemo(() => {
    try {
      return Intl.supportedValuesOf("timeZone");
    } catch {
      return [] as string[];
    }
  }, []);

  const payload = { quietHours: entries.length ? entries : null, quietTimezone: timezone.trim() };

  const errors = (() => {
    const out: string[] = [];
    if (!isValidMaintenanceTimeZone(payload.quietTimezone)) out.push(`Unknown time zone "${payload.quietTimezone}"`);
    for (const e of entries) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(e.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(e.end)) out.push("Use HH:mm for every span");
      if (e.start === e.end) out.push("A span that starts and ends at the same time would be silent all day - remove it instead");
    }
    if (out.length === 0) {
      const parsed = AlertChannelQuietHoursInput.safeParse(payload);
      if (!parsed.success) out.push(parsed.error.issues[0]?.message ?? "Invalid input");
    }
    return out;
  })();

  const mutation = useMutation({
    mutationFn: () => {
      const input = AlertChannelQuietHoursInput.parse(payload);
      return putQuietHours(endpoint!.id, { quietHours: input.quietHours ?? null, quietTimezone: input.quietTimezone });
    },
    onSuccess: () => {
      toast.success(entries.length ? "Quiet hours saved" : "Quiet hours removed");
      qc.invalidateQueries({ queryKey: webhookKeys.endpoints() });
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleDay = (idx: number, span: number, on: boolean) =>
    setEntries((prev) =>
      prev.map((e, i) => {
        if (i !== span) return e;
        // Undefined days means "every day", so turning the last day off has to
        // materialise the complement rather than leave an empty array.
        const current = e.days ?? [0, 1, 2, 3, 4, 5, 6];
        const next = on ? [...new Set([...current, idx])].sort() : current.filter((d) => d !== idx);
        return { ...e, days: next.length === 7 ? undefined : next };
      }),
    );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Quiet hours - {endpoint?.name}</DialogTitle>
          <DialogDescription>Deliveries due inside quiet hours are held, not thrown away: they go out as soon as the span ends.</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label className="text-xs">Time zone</Label>
            <Input value={timezone} onChange={(e) => setTimezone(e.target.value)} list="webhook-quiet-timezones" />
            <datalist id="webhook-quiet-timezones">
              {timeZones.map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
            <p className="text-[11px] text-muted-foreground">Wall-clock times in this zone.</p>
          </div>

          {entries.map((e, i) => (
            <div key={i} className="rounded-md border border-border/60 p-3 space-y-2">
              <div className="flex items-center gap-2">
                <Input
                  className="w-28"
                  value={e.start}
                  onChange={(ev) => setEntries((prev) => prev.map((x, j) => (j === i ? { ...x, start: ev.target.value } : x)))}
                  placeholder="22:00"
                  aria-label="Quiet hours start"
                />
                <span className="text-xs text-muted-foreground">to</span>
                <Input
                  className="w-28"
                  value={e.end}
                  onChange={(ev) => setEntries((prev) => prev.map((x, j) => (j === i ? { ...x, end: ev.target.value } : x)))}
                  placeholder="07:00"
                  aria-label="Quiet hours end"
                />
                <span className="text-[11px] text-muted-foreground flex-1">{e.end <= e.start ? "Spans past midnight" : "Same day"}</span>
                <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Remove span" onClick={() => setEntries((prev) => prev.filter((_, j) => j !== i))}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5 pl-0.5">
                {DAY_NAMES.map((d, di) => {
                  const on = !e.days || e.days.includes(di);
                  return (
                    <label key={d} className="flex items-center gap-1 text-[11px] cursor-pointer">
                      <Checkbox checked={on} onCheckedChange={(v) => toggleDay(di, i, !!v)} className="h-3.5 w-3.5" />
                      {d}
                    </label>
                  );
                })}
              </div>
            </div>
          ))}

          {entries.length < 7 && (
            <Button size="sm" variant="outline" onClick={() => setEntries((prev) => [...prev, { start: "22:00", end: "07:00", days: [1, 2, 3, 4, 5] }])}>
              <Plus className="h-3.5 w-3.5 mr-1" /> Add span
            </Button>
          )}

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

        <DialogFooter className="gap-2 sm:gap-2">
          {entries.length > 0 && (
            <Button variant="ghost" onClick={() => setEntries([])}>
              Clear all
            </Button>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={errors.length > 0 || mutation.isPending}>
            {mutation.isPending ? "Saving..." : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
