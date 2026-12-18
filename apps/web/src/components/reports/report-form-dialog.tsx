import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { REPORT_KIND_LABELS, type ReportDefinitionDto, type ReportKind } from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fetchLocationsList, fetchTagsList } from "@/lib/runbooks-api";
import { createReportDefinition, reportKeys, updateReportDefinition } from "@/lib/reports-api";
import { toast } from "sonner";

/**
 * Create or edit a scheduled report (T2-5).
 *
 * Two honest disclosures live in this form because they are exactly what the
 * admin is deciding when they press Save:
 *  - recipients means the report LEAVES the box over the configured SMTP
 *    relay. The dialog says so next to the field, in the same breath.
 *  - what each kind contains is stated per kind, so whoever signs off an
 *    emailed access review knows its contents without opening one first.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  definition?: ReportDefinitionDto | null;
}

const KIND_HINT: Record<ReportKind, string> = {
  asset_inventory: "hostname, IP, environment, location, tags, status, OS/CPU/RAM",
  patch_status: "per-server security/upgradable counts, reboot flag, scan status",
  ssl_expiry: "domain, days left, expiry date, linked server/service, team",
  access_review: "who holds SSH access, why, expiry, approver, key fingerprint (no host usernames, no IPs)",
};

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/;

export function ReportFormDialog({ open, onOpenChange, definition: existing }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [name, setName] = useState("");
  const [kind, setKind] = useState<ReportKind>("asset_inventory");
  const [recipients, setRecipients] = useState("");
  const [pdf, setPdf] = useState(true);
  const [csv, setCsv] = useState(true);
  const [schedule, setSchedule] = useState("0 7 * * 1");
  const [timezone, setTimezone] = useState("UTC");
  const [active, setActive] = useState(true);
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [environment, setEnvironment] = useState<string>("");
  const [locationId, setLocationId] = useState<string>("");

  const { data: tags } = useQuery({ queryKey: ["tags", "list"], queryFn: fetchTagsList, enabled: open });
  const { data: locations } = useQuery({ queryKey: ["lookups", "locations"], queryFn: fetchLocationsList, enabled: open });

  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? "");
    setKind(existing?.kind ?? "asset_inventory");
    setRecipients((existing?.recipients ?? []).join(", "));
    setPdf(existing ? existing.formats.includes("pdf") : true);
    setCsv(existing ? existing.formats.includes("csv") : true);
    setSchedule(existing?.schedule ?? "0 7 * * 1");
    setTimezone(existing?.timezone ?? "UTC");
    setActive(existing?.active ?? true);
    setTagIds(existing?.scope.tagIds ?? []);
    setEnvironment(existing?.scope.environment ?? "");
    setLocationId(existing?.scope.locationId ? String(existing.scope.locationId) : "");
  }, [open, existing]);

  const parsedRecipients = useMemo(
    () => recipients.split(",").map((s) => s.trim()).filter(Boolean),
    [recipients],
  );
  const badRecipient = parsedRecipients.find((r) => !EMAIL_RE.test(r));
  const noFormat = !pdf && !csv;

  const save = useMutation({
    mutationFn: () => {
      const scope: Record<string, unknown> = {};
      if (tagIds.length) scope.tagIds = tagIds;
      if (environment) scope.environment = environment;
      if (locationId) scope.locationId = Number(locationId);
      const body = {
        name: name.trim(),
        kind,
        recipients: parsedRecipients,
        formats: [pdf ? ("pdf" as const) : null, csv ? ("csv" as const) : null].filter(Boolean) as ("pdf" | "csv")[],
        schedule: schedule.trim(),
        timezone: timezone.trim() || "UTC",
        active,
        scope,
      };
      return isEdit ? updateReportDefinition(existing.id, body) : createReportDefinition(body);
    },
    onSuccess: (dto) => {
      toast.success(isEdit ? "Report updated" : `Report "${dto.name}" created`);
      void qc.invalidateQueries({ queryKey: reportKeys.all });
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? `Edit "${existing.name}"` : "New scheduled report"}</DialogTitle>
          <DialogDescription>
            Reports are built from data RackMap already has and, with recipients set, emailed over your SMTP relay.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <div className="space-y-1.5">
            <Label htmlFor="rp-name">Name</Label>
            <Input id="rp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Weekly access review" />
          </div>

          <div className="space-y-1.5">
            <Label>Report</Label>
            <Select value={kind} onValueChange={(v) => setKind(v as ReportKind)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(REPORT_KIND_LABELS) as ReportKind[]).map((k) => (
                  <SelectItem key={k} value={k}>{REPORT_KIND_LABELS[k]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">Contains: {KIND_HINT[kind]}.</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="rp-recipients">Recipients (comma-separated)</Label>
            <Input id="rp-recipients" value={recipients} onChange={(e) => setRecipients(e.target.value)} placeholder="ciso@example.com, audit@example.com" />
            {badRecipient && <p className="text-xs text-destructive">Not an email address: {badRecipient}</p>}
            <p className="text-xs text-muted-foreground">
              With recipients set, every run emails this data off the box over the configured SMTP relay. Empty is a
              download-only report: history is kept, nothing is sent.
            </p>
          </div>

          <div className="flex items-end gap-6">
            <div>
              <Label>Formats</Label>
              <div className="flex items-center gap-3 mt-1.5">
                <label className="flex items-center gap-1.5"><Checkbox checked={pdf} onCheckedChange={(v) => setPdf(v === true)} /> PDF</label>
                <label className="flex items-center gap-1.5"><Checkbox checked={csv} onCheckedChange={(v) => setCsv(v === true)} /> CSV</label>
              </div>
            </div>
            <div className="ml-auto">
              <Label htmlFor="rp-active">Active</Label>
              <div className="mt-1"><Switch id="rp-active" checked={active} onCheckedChange={setActive} /></div>
            </div>
          </div>
          {noFormat && <p className="text-xs text-destructive">Pick at least one format.</p>}

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="rp-schedule">Schedule (cron, 5 fields)</Label>
              <Input id="rp-schedule" value={schedule} onChange={(e) => setSchedule(e.target.value)} placeholder="0 7 * * 1" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rp-tz">Timezone (IANA)</Label>
              <Input id="rp-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Europe/Berlin" />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Times are wall-clock in that timezone. A fixed time inside a spring-forward gap runs at the next valid
            instant; the fall-back night fires once.
          </p>

          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Scope filter (optional — default is the whole fleet)</summary>
            <div className="mt-3 space-y-3">
              {tags && tags.length > 0 && (
                <div className="space-y-1.5">
                  <Label>Tagged with any of</Label>
                  <div className="flex flex-wrap gap-2 max-h-24 overflow-y-auto">
                    {tags.map((t) => (
                      <label key={t.id} className="flex items-center gap-1 text-xs">
                        <Checkbox
                          checked={tagIds.includes(t.id)}
                          onCheckedChange={(v) => setTagIds((cur) => (v === true ? [...cur, t.id] : cur.filter((x) => x !== t.id)))}
                        />
                        {t.name}
                      </label>
                    ))}
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="rp-env">Environment</Label>
                  <Input id="rp-env" value={environment} onChange={(e) => setEnvironment(e.target.value)} placeholder="production" />
                </div>
                <div className="space-y-1.5">
                  <Label>Location</Label>
                  <Select value={locationId || "none"} onValueChange={(v) => setLocationId(v === "none" ? "" : v)}>
                    <SelectTrigger><SelectValue placeholder="Any location" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Any location</SelectItem>
                      {(locations ?? []).map((l) => <SelectItem key={l.id} value={String(l.id)}>{l.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>
          </details>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={!name.trim() || noFormat || !!badRecipient || save.isPending}>
            {save.isPending ? "Saving…" : isEdit ? "Save changes" : "Create report"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
