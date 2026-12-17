import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RESERVED_SLUGS,
  STATUS_PAGE_SLUG_PATTERN,
  StatusPageCreateInput,
  type StatusComponentKind,
  type StatusPageComponentDto,
  type StatusPageCreateInput as CreateInput,
  type StatusPageDto,
  type StatusPageUpdateInput as UpdateInput,
} from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AlertCircle, ChevronDown, ChevronUp, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fetchServers, fetchServices, serverKeys, serviceKeys } from "@/lib/queries";
import { fetchHeartbeats, heartbeatKeys } from "@/lib/heartbeats-api";
import { createStatusPage, statusPageKeys, updateStatusPage } from "@/lib/status-pages-api";

/**
 * Create or edit a public status page (T1-4).
 *
 * Two things this form is deliberately explicit about:
 *  - the ONLY name a visitor ever sees is the component's `displayName`. The
 *    inventory hostname, IP and port stay private, so the editor shows both and
 *    makes the published name a separate field.
 *  - visibility. A token page's link IS the credential, so switching a page from
 *    public to token-protected generates one and shows it exactly once.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  page?: StatusPageDto | null;
  onSaved?: (p: StatusPageDto) => void;
  /** Called with the raw token when creating a token-protected page produces one. */
  onToken?: (token: string, page: StatusPageDto) => void;
}

type Kind = StatusComponentKind;

type DraftComponent = {
  kind: Kind;
  targetId: string;
  displayName: string;
  description: string;
  hidden: boolean;
};

const KIND_LABEL: Record<Kind, string> = { server: "Server", service: "Service", heartbeat: "Heartbeat" };

export function StatusPageFormDialog({ open, onOpenChange, page: existing, onSaved, onToken }: Props) {
  const qc = useQueryClient();
  const isEdit = !!existing;

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [headline, setHeadline] = useState("");
  const [description, setDescription] = useState("");
  const [accentColor, setAccentColor] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [visibility, setVisibility] = useState<"public" | "token">("public");
  const [showUptime, setShowUptime] = useState(true);
  const [showHistory, setShowHistory] = useState(true);
  const [showSsl, setShowSsl] = useState(true);
  const [showHeartbeats, setShowHeartbeats] = useState(true);
  const [historyDays, setHistoryDays] = useState("90");
  const [enabled, setEnabled] = useState(true);
  const [components, setComponents] = useState<DraftComponent[]>([]);
  const [pick, setPick] = useState<Kind>("service");
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? "");
    setSlug(existing?.slug ?? "");
    setHeadline(existing?.headline ?? "");
    setDescription(existing?.description ?? "");
    setAccentColor(existing?.accentColor ?? "");
    setLogoUrl(existing?.logoUrl ?? "");
    setVisibility(existing?.visibility ?? "public");
    setShowUptime(existing?.showUptime ?? true);
    setShowHistory(existing?.showHistory ?? true);
    setShowSsl(existing?.showSsl ?? true);
    setShowHeartbeats(existing?.showHeartbeats ?? true);
    setHistoryDays(String(existing?.historyDays ?? 90));
    setEnabled(existing?.enabled ?? true);
    setComponents(
      (existing?.components ?? []).map((c: StatusPageComponentDto) => ({
        kind: c.kind,
        targetId: String(c.serverId ?? c.serviceId ?? c.heartbeatId ?? ""),
        displayName: c.displayName,
        description: c.description ?? "",
        hidden: c.hidden,
      })),
    );
  }, [open, existing]);

  const servers = useQuery({
    queryKey: [...serverKeys.list({ limit: 1000 }), "status-picker"],
    queryFn: () => fetchServers({ limit: 1000 }),
    enabled: open,
    staleTime: 60_000,
  });
  const services = useQuery({
    queryKey: [...serviceKeys.list({ limit: 1000 }), "status-picker"],
    queryFn: () => fetchServices({ limit: 1000 }),
    enabled: open,
    staleTime: 60_000,
  });
  const heartbeats = useQuery({
    queryKey: [...heartbeatKeys.all, "status-picker"],
    queryFn: () => fetchHeartbeats(),
    enabled: open,
    staleTime: 60_000,
  });

  const candidates = useMemo<{ kind: Kind; id: string; label: string }[]>(() => {
    const used = new Set(components.map((c) => `${c.kind}:${c.targetId}`));
    const keep = (c: { kind: Kind; id: string }) => !used.has(`${c.kind}:${c.id}`);
    if (pick === "server") {
      const rows = (servers.data?.items ?? []) as { id: number; hostname: string }[];
      return rows.map((s) => ({ kind: "server" as Kind, id: String(s.id), label: s.hostname })).filter(keep);
    }
    if (pick === "service") {
      // fetchServices is loosely typed upstream, so the row shape is asserted here.
      const rows = (services.data?.items ?? []) as { id: number; serviceName: string; domain?: string | null }[];
      return rows
        .map((s) => ({
          kind: "service" as Kind,
          id: String(s.id),
          label: s.domain ? `${s.serviceName} · ${s.domain}` : s.serviceName,
        }))
        .filter(keep);
    }
    const rows = (heartbeats.data?.items ?? []) as { id: number; name: string }[];
    return rows.map((h) => ({ kind: "heartbeat" as Kind, id: String(h.id), label: h.name })).filter(keep);
  }, [pick, components, servers.data, services.data, heartbeats.data]);

  const payload = {
    name: name.trim(),
    slug: slug.trim(),
    headline: headline.trim() || null,
    description: description.trim() || null,
    accentColor: accentColor.trim() || null,
    logoUrl: logoUrl.trim() || null,
    visibility,
    showUptime,
    showHistory,
    showSsl,
    showHeartbeats,
    historyDays: Math.round(Number(historyDays) || 90),
    enabled,
    components: components.map((c) => ({
      kind: c.kind,
      [c.kind === "server" ? "serverId" : c.kind === "service" ? "serviceId" : "heartbeatId"]: Number(c.targetId),
      displayName: c.displayName.trim(),
      description: c.description.trim() || null,
      hidden: c.hidden,
    })),
  };

  const errors = (() => {
    const out: string[] = [];
    if (!STATUS_PAGE_SLUG_PATTERN.test(payload.slug)) out.push("Slug must be lowercase letters, numbers and dashes");
    if ((RESERVED_SLUGS as readonly string[]).includes(payload.slug)) out.push(`"${payload.slug}" is reserved`);
    if (components.length === 0) out.push("Add at least one component — an empty page publishes nothing");
    if (components.some((c) => !c.displayName.trim())) out.push("Every component needs the name visitors should see");
    if (accentColor && !/^#[0-9a-fA-F]{6}$/.test(accentColor)) out.push("Accent colour must be #rrggbb");
    if (out.length === 0) {
      const parsed = StatusPageCreateInput.safeParse(payload);
      if (!parsed.success) out.push(parsed.error.issues[0]?.message ?? "Invalid input");
    }
    return out;
  })();

  const mutation = useMutation({
    mutationFn: async () => {
      const input = StatusPageCreateInput.parse(payload) as CreateInput;
      return isEdit && existing
        ? updateStatusPage(existing.id, input as unknown as UpdateInput)
        : createStatusPage(input);
    },
    onSuccess: (p) => {
      toast.success(isEdit ? "Status page updated" : "Status page created");
      if (p.accessToken) onToken?.(p.accessToken, p);
      qc.invalidateQueries({ queryKey: statusPageKeys.all });
      onSaved?.(p);
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const add = (c: { kind: Kind; id: string; label: string }) =>
    setComponents((prev) => [...prev, { kind: c.kind, targetId: c.id, displayName: c.label.split(" · ")[0] ?? c.label, description: "", hidden: false }]);

  const move = (i: number, dir: -1 | 1) =>
    setComponents((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit status page" : "New status page"}</DialogTitle>
          <DialogDescription>
            Built entirely from probes, services and heartbeats RackMap already stores. Nothing is installed anywhere to power it.
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="basics">
          <TabsList>
            <TabsTrigger value="basics">Basics</TabsTrigger>
            <TabsTrigger value="components">Components ({components.length})</TabsTrigger>
            <TabsTrigger value="options">Options</TabsTrigger>
          </TabsList>

          <TabsContent value="basics" className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">Page name</Label>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Cloud Status" />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Slug (URL)</Label>
                <div className="flex items-center gap-1">
                  <span className="text-xs text-muted-foreground">/status/</span>
                  <Input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="acme" className="flex-1" />
                </div>
              </div>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Headline</Label>
              <Input value={headline} onChange={(e) => setHeadline(e.target.value)} placeholder="All systems operational" />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Description</Label>
              <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">Accent colour</Label>
                <Input value={accentColor} onChange={(e) => setAccentColor(e.target.value)} placeholder="#0ea5e9" />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Logo URL (https)</Label>
                <Input value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)} placeholder="https://…/logo.png" />
              </div>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Visibility</Label>
              <Select value={visibility} onValueChange={(v) => setVisibility(v as "public" | "token")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="public">Public — anyone with the link</SelectItem>
                  <SelectItem value="token">Token-protected — link includes a secret</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                {visibility === "token"
                  ? isEdit
                    ? "Changing this does not issue a new token. Use Rotate to cut off a link that got out."
                    : "A token is generated when the page is created and shown once. The link is the credential: treat it like one."
                  : "Anyone who guesses the slug can see the page. Nothing but what you compose here is published."}
              </p>
            </div>
          </TabsContent>

          <TabsContent value="components" className="space-y-3">
            <div className="flex flex-wrap items-end gap-2">
              <div className="space-y-1">
                <Label className="text-xs">Add</Label>
                <Select value={pick} onValueChange={(v) => setPick(v as Kind)}>
                  <SelectTrigger className="w-36 h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
                      <SelectItem key={k} value={k}>
                        {KIND_LABEL[k]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1 flex-1 min-w-[16rem]">
                <Label className="text-xs">From inventory</Label>
                <Select onValueChange={(v) => {
                  const c = candidates.find((x) => x.id === v);
                  if (c) add(c);
                }}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder={candidates.length ? "Choose…" : "Nothing left to add"} />
                  </SelectTrigger>
                  <SelectContent>
                    {(showAll ? candidates : candidates.slice(0, 50)).map((c) => (
                      <SelectItem key={`${c.kind}:${c.id}`} value={c.id}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {candidates.length > 50 && (
                <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? "Show fewer" : `Show all ${candidates.length}`}
                </Button>
              )}
              {pick === "heartbeat" && !showHeartbeats && (
                <span className="text-[11px] text-amber-400">Heartbeats are hidden by Options.</span>
              )}
            </div>

            <div className="space-y-2">
              {components.length === 0 && <p className="text-xs text-muted-foreground">Nothing published yet.</p>}
              {components.map((c, i) => (
                <div key={`${c.kind}:${c.targetId}`} className="rounded-md border border-border/60 p-2.5 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground w-20">{KIND_LABEL[c.kind]}</span>
                    <Input
                      className="flex-1 h-8 text-xs"
                      value={c.displayName}
                      onChange={(e) => setComponents((prev) => prev.map((x, j) => (j === i ? { ...x, displayName: e.target.value } : x)))}
                      placeholder="What visitors call it"
                    />
                    <label className="flex items-center gap-1 text-[11px] text-muted-foreground whitespace-nowrap">
                      <Checkbox
                        checked={!c.hidden}
                        onCheckedChange={(v) => setComponents((prev) => prev.map((x, j) => (j === i ? { ...x, hidden: !v } : x)))}
                      />
                      visible
                    </label>
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => move(i, -1)} title="Move up">
                      <ChevronUp className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => move(i, 1)} title="Move down">
                      <ChevronDown className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setComponents((prev) => prev.filter((_, j) => j !== i))}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <Input
                    className="h-7 text-[11px]"
                    value={c.description}
                    onChange={(e) => setComponents((prev) => prev.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))}
                    placeholder="Optional one-line description shown to visitors"
                  />
                  <p className="text-[10px] text-muted-foreground">
                    Visitors see only the name above — never the hostname, address or port.
                  </p>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="options" className="space-y-2 rounded-md border border-border/60 p-3">
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={showUptime} onCheckedChange={setShowUptime} className="mt-0.5" />
              <span className="text-sm">
                Show uptime percentages
                <span className="block text-[11px] text-muted-foreground">Maintenance minutes are excluded from downtime, not counted as up.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={showHistory} onCheckedChange={setShowHistory} className="mt-0.5" />
              <span className="text-sm">Show the daily history bars</span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={showSsl} onCheckedChange={setShowSsl} className="mt-0.5" />
              <span className="text-sm">
                Show SSL expiry
                <span className="block text-[11px] text-muted-foreground">Only for certificates you already track. Shows days left, never the certificate.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <Switch checked={showHeartbeats} onCheckedChange={setShowHeartbeats} className="mt-0.5" />
              <span className="text-sm">Show heartbeat components</span>
            </label>
            <div className="space-y-1 pt-1">
              <Label className="text-xs">History window (days)</Label>
              <Input type="number" min={1} max={365} className="w-32 h-8" value={historyDays} onChange={(e) => setHistoryDays(e.target.value)} />
            </div>
            <label className="flex items-start gap-3 cursor-pointer pt-1">
              <Switch checked={enabled} onCheckedChange={setEnabled} className="mt-0.5" />
              <span className="text-sm">
                Enabled
                <span className="block text-[11px] text-muted-foreground">A disabled page answers "not found", not an error page.</span>
              </span>
            </label>
          </TabsContent>
        </Tabs>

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

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={errors.length > 0 || mutation.isPending}>
            {mutation.isPending ? "Saving…" : isEdit ? "Save" : "Create page"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
