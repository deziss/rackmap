import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertChannelQuietHoursInput, isValidMaintenanceTimeZone, type AlertChannelDto, type QuietHoursEntry } from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertCircle, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { alertsKeys } from "@/lib/alerts-api";
import { updateChannelQuietHours } from "@/lib/maintenance-api";

/**
 * Per-channel quiet hours (T1-3).
 *
 * Quiet hours DEFER a delivery — they do not drop it. An alert raised during
 * quiet hours is queued and sent as soon as quiet hours end, so the overnight
 * incident is still delivered and the 9am inbox is not. That is the whole
 * argument for having this be its own endpoint rather than a "muted" flag.
 *
 * Times are wall-clock in `quietTimezone`: "22:00" means 22:00 where on-call
 * is standing, before or after a DST change.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channel: AlertChannelDto | null;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function QuietHoursDialog({ open, onOpenChange, channel }: Props) {
  const qc = useQueryClient();
  const [entries, setEntries] = useState<QuietHoursEntry[]>([]);
  const [timezone, setTimezone] = useState(browserTimeZone);

  useEffect(() => {
    if (!open || !channel) return;
    setEntries(channel.quietHours ? channel.quietHours.map((e) => ({ ...e, days: e.days ? [...e.days] : undefined })) : []);
    setTimezone(channel.quietTimezone || browserTimeZone());
  }, [open, channel]);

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
      if (e.start === e.end) out.push("A span that starts and ends at the same time would be silent all day — remove it instead");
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
      return updateChannelQuietHours(channel!.id, input);
    },
    onSuccess: () => {
      toast.success(entries.length ? "Quiet hours saved" : "Quiet hours removed");
      qc.invalidateQueries({ queryKey: alertsKeys.all });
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
          <DialogTitle>Quiet hours — {channel?.name}</DialogTitle>
          <DialogDescription>
            Alerts raised inside quiet hours are held, not thrown away: they are delivered as soon as quiet hours end.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label className="text-xs">Time zone</Label>
            <Input value={timezone} onChange={(e) => setTimezone(e.target.value)} list="quiet-timezones" />
            <datalist id="quiet-timezones">
              {timeZones.map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
            <p className="text-[11px] text-muted-foreground">
              Wall-clock times in this zone. On the night the clocks change, a 22:00–07:00 span is simply one hour longer or shorter.
            </p>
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
                <span className="text-[11px] text-muted-foreground flex-1">
                  {e.end <= e.start ? "Spans past midnight" : "Same day"}
                </span>
                <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setEntries((prev) => prev.filter((_, j) => j !== i))}>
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
            <Button
              size="sm"
              variant="outline"
              onClick={() => setEntries((prev) => [...prev, { start: "22:00", end: "07:00", days: [1, 2, 3, 4, 5] }])}
            >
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
            {mutation.isPending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
