import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ALERT_SEVERITIES,
  ALERT_EVENT_TYPES,
  ALERT_EVENT_LABELS,
  type AlertChannelFilters,
  type AlertEventType,
  type AlertSeverity,
  type WebhookEndpointDto,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { AlertCircle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { fetchTagsList } from "@/lib/runbooks-api";
import { createEndpoint, updateEndpoint, webhookKeys } from "@/lib/webhooks-api";

/**
 * Create or edit an outbound webhook endpoint (T2-6).
 *
 * Two things this form has to get right that a normal CRUD form does not:
 *
 *  - The URL and HMAC secret are stored encrypted and never read back, so an
 *    edit CANNOT prefill them. Editing anything else must therefore omit the
 *    `secret` block entirely (omitted = keep). To change the destination you
 *    re-enter it; the field says so rather than showing a masked lie.
 *  - The URL is unvalidated here on purpose. The API runs it through the same
 *    SSRF guard as a live delivery (private/loopback refused unless
 *    WEBHOOK_DISPATCH allows it, link-local and metadata ranges always refused),
 *    and a browser cannot duplicate that. So a refused URL surfaces as an error
 *    on save instead of being second-guessed client-side.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  endpoint?: WebhookEndpointDto | null;
  /** Called with the plaintext HMAC secret, which create/rotate returns exactly once. */
  onSecret?: (secret: string, endpoint: WebhookEndpointDto) => void;
}

export function EndpointFormDialog({ open, onOpenChange, endpoint: existing, onSecret }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [headerLines, setHeaderLines] = useState("");
  const [rewire, setRewire] = useState(false);
  const [events, setEvents] = useState<AlertEventType[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [maxAttempts, setMaxAttempts] = useState("4");
  // Routing filters, same shape and meaning as an alert channel's.
  const [filtersOn, setFiltersOn] = useState(false);
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [environments, setEnvironments] = useState("");
  const [minSeverity, setMinSeverity] = useState<AlertSeverity | "any">("any");
  const [includeUnscoped, setIncludeUnscoped] = useState(true);

  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? "");
    setDescription(existing?.description ?? "");
    setUrl("");
    setSecret("");
    setHeaderLines("");
    setRewire(false);
    setEvents(existing?.events ?? []);
    setEnabled(existing?.enabled ?? true);
    setMaxAttempts(String(existing?.maxAttempts ?? 4));
    const f = existing?.filters ?? null;
    setFiltersOn(!!f && ((f.tagIds?.length ?? 0) > 0 || (f.environments?.length ?? 0) > 0 || f.minSeverity !== undefined || f.includeUnscoped === false));
    setTagIds(f?.tagIds ?? []);
    setEnvironments((f?.environments ?? []).join(", "));
    setMinSeverity(f?.minSeverity ?? "any");
    setIncludeUnscoped(f?.includeUnscoped !== false);
  }, [open, existing]);

  const tagsQ = useQuery({ queryKey: ["tags", "webhook-filters"], queryFn: fetchTagsList, enabled: open && filtersOn });

  const filters = useMemo<AlertChannelFilters | null>(() => {
    if (!filtersOn) return null;
    const envs = environments.split(",").map((s) => s.trim()).filter(Boolean);
    return {
      ...(tagIds.length ? { tagIds } : {}),
      ...(envs.length ? { environments: envs } : {}),
      ...(minSeverity !== "any" ? { minSeverity } : {}),
      ...(includeUnscoped ? {} : { includeUnscoped: false }),
    };
  }, [filtersOn, tagIds, environments, minSeverity, includeUnscoped]);

  const parsedHeaders = useMemo(() => {
    const out: Record<string, string> = {};
    for (const line of headerLines.split("\n")) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }, [headerLines]);

  const errors = (() => {
    const out: string[] = [];
    if (!name.trim()) out.push("A name is required");
    if (!isEdit && url.trim().length < 8) out.push("The destination URL is required");
    if (isEdit && rewire && url.trim().length < 8) out.push("Enter the full new URL, or leave the destination unchanged");
    if (secret && secret.trim().length < 16) out.push("An HMAC secret must be at least 16 characters, or blank to send unsigned");
    if (+maxAttempts < 1 || +maxAttempts > 8) out.push("Max attempts is between 1 and 8");
    for (const k of Object.keys(parsedHeaders)) {
      if (k.toLowerCase().startsWith("x-rackmap-")) out.push(`Header "${k}" is reserved and would be dropped`);
    }
    return out;
  })();

  const mutation = useMutation({
    mutationFn: async () => {
      const shared = {
        name: name.trim(),
        events,
        filters,
        enabled,
        maxAttempts: +maxAttempts,
      };
      // The destination block is omitted entirely when unchanged: the stored URL
      // and secret cannot be read back, so a partial block could never be
      // assembled honestly. Create requires it, edit only takes it when re-wiring.
      const dest =
        rewire || !isEdit
          ? {
              url: url.trim(),
              ...(secret.trim() ? { secret: secret.trim() } : {}),
              ...(Object.keys(parsedHeaders).length ? { headers: parsedHeaders } : {}),
            }
          : null;

      if (isEdit) {
        return updateEndpoint(existing!.id, {
          ...shared,
          description: description.trim() || null,
          ...(dest ? { secret: dest } : {}),
        });
      }
      if (!dest) throw new Error("The destination URL is required");
      return createEndpoint({ ...shared, ...(description.trim() ? { description: description.trim() } : {}), secret: dest });
    },
    onSuccess: (dto) => {
      toast.success(isEdit ? "Endpoint saved" : "Endpoint created");
      const withSecret = dto as WebhookEndpointDto & { secret?: string };
      if (withSecret.secret) onSecret?.(withSecret.secret, dto);
      qc.invalidateQueries({ queryKey: webhookKeys.all });
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? `Edit endpoint - ${existing?.name}` : "New outbound endpoint"}</DialogTitle>
          <DialogDescription>RackMap POSTs your alerts to this URL, signed, with retries and backoff.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="wh-name">Name</Label>
              <Input id="wh-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Pager sink, ops bot, ticket system" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="wh-attempts">Max attempts</Label>
              <Input id="wh-attempts" type="number" min={1} max={8} value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} />
              <p className="text-[11px] text-muted-foreground">A new event gets this many tries in total, spread over about two hours.</p>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="wh-desc">Description</Label>
            <Textarea id="wh-desc" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="What consumes this, and who owns it" />
          </div>

          <div className="space-y-3 rounded-lg border border-white/10 p-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium">Destination</div>
                <p className="text-[11px] text-muted-foreground">
                  {isEdit
                    ? `Currently ${existing?.urlHint ?? "unknown"}. The URL and secret are stored encrypted and cannot be read back, so changing either means entering it again.`
                    : "HTTPS only unless the server is explicitly configured to allow private or plain-HTTP targets."}
                </p>
              </div>
              {isEdit && <Switch checked={rewire} onCheckedChange={setRewire} aria-label="Change destination" />}
            </div>

            {(!isEdit || rewire) && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="wh-url">URL</Label>
                  <Input id="wh-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.example.com/rackmap/abc123" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wh-secret">HMAC secret (optional)</Label>
                  <Input id="wh-secret" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="at least 16 characters" />
                  <p className="text-[11px] text-muted-foreground">
                    When set, every POST carries <code>X-RackMap-Signature: sha256=HMAC(secret, timestamp + "." + body)</code> and{" "}
                    <code>X-RackMap-Timestamp</code>. Blank sends unsigned. Once saved it is not readable again - rotate it if needed.
                  </p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wh-headers">Extra headers (optional)</Label>
                  <Textarea
                    id="wh-headers"
                    rows={3}
                    value={headerLines}
                    onChange={(e) => setHeaderLines(e.target.value)}
                    placeholder={"one per line, Name: value\nX-Customer-Key: ..."}
                  />
                  <p className="text-[11px] text-muted-foreground">X-RackMap-* names are reserved and dropped.</p>
                </div>
              </>
            )}
          </div>

          <div className="space-y-2">
            <Label>Events</Label>
            <p className="text-[11px] text-muted-foreground">Pick none to receive every event type.</p>
            <div className="flex flex-wrap gap-2">
              {ALERT_EVENT_TYPES.map((ev) => (
                <label key={ev} className="flex items-center gap-1.5 text-xs rounded border border-white/10 px-2 py-1 cursor-pointer">
                  <Checkbox checked={events.includes(ev)} onCheckedChange={(v) => setEvents((p) => (v === true ? [...p, ev] : p.filter((x) => x !== ev)))} />
                  {ALERT_EVENT_LABELS[ev] ?? ev}
                </label>
              ))}
            </div>
            {events.length === 0 && <p className="text-[11px] text-muted-foreground">Receiving all events.</p>}
          </div>

          <div className="space-y-2 rounded-lg border border-white/10 p-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-medium">Routing filters</div>
                <p className="text-[11px] text-muted-foreground">Only send alerts about matching servers, or above a severity.</p>
              </div>
              <Switch checked={filtersOn} onCheckedChange={setFiltersOn} />
            </div>
            {filtersOn && (
              <div className="space-y-3 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="wh-envs">Environments</Label>
                    <Input id="wh-envs" value={environments} onChange={(e) => setEnvironments(e.target.value)} placeholder="production, staging" />
                  </div>
                  <div className="space-y-1">
                    <Label>Minimum severity</Label>
                    <Select value={minSeverity} onValueChange={(v) => setMinSeverity(v as AlertSeverity | "any")}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">Any</SelectItem>
                        {[...ALERT_SEVERITIES].reverse().map((s) => (
                          <SelectItem key={s} value={s}>
                            {s}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label>Tags</Label>
                  <div className="flex flex-wrap gap-2">
                    {(tagsQ.data ?? []).map((t) => (
                      <label key={t.id} className="flex items-center gap-1.5 text-xs rounded border border-white/10 px-2 py-1 cursor-pointer">
                        <Checkbox checked={tagIds.includes(t.id)} onCheckedChange={(v) => setTagIds((ids) => (v === true ? [...ids, t.id] : ids.filter((x) => x !== t.id)))} />
                        {t.name}
                      </label>
                    ))}
                    {tagsQ.data?.length === 0 && <span className="text-[11px] text-muted-foreground">No tags defined.</span>}
                  </div>
                </div>
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox checked={includeUnscoped} onCheckedChange={(v) => setIncludeUnscoped(v === true)} />
                  Also send alerts that are not about a server (access requests, system notices)
                </label>
                <p className="text-[11px] text-muted-foreground">Filters combine with AND. Resolves always pass so incidents close on the other side too.</p>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between rounded-lg border border-white/10 p-3">
            <div className="text-sm">Enabled</div>
            <Switch checked={enabled} onCheckedChange={setEnabled} />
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

        <DialogFooter className="gap-2 sm:gap-2">
          <Badge variant="outline" className="mr-auto text-[10px]">
            Deliveries are paused during a covering maintenance window
          </Badge>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={errors.length > 0 || mutation.isPending}>
            {mutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
            {isEdit ? "Save" : "Create endpoint"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
