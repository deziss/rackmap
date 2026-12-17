import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { InferenceEndpointDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { createGpuEndpoint, updateGpuEndpoint } from "@/lib/gpu-api";
import { apiFetch } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";


interface NamedRef {
  id: number;
  name: string;
}

const BACKENDS = ["auto", "vllm", "ollama", "llama.cpp", "unknown"] as const;

/**
 * Add or edit an inference endpoint.
 *
 * The auth token is write-only, like a service token elsewhere in RackMap: the
 * API answers only `hasAuthToken`, and sending an empty string clears it. Binding
 * a server and GPU type is what makes $/token attributable to a card.
 */
export function EndpointFormDialog({
  open,
  editing,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  editing: InferenceEndpointDto | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [metricsPath, setMetricsPath] = useState("/metrics");
  const [backend, setBackend] = useState<(typeof BACKENDS)[number]>("auto");
  const [serverId, setServerId] = useState<string>("none");
  const [gpuTypeId, setGpuTypeId] = useState<string>("none");
  const [token, setToken] = useState("");

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? "");
    setUrl(editing?.url ?? "");
    setMetricsPath(editing?.metricsPath ?? "/metrics");
    setBackend(editing && editing.backend !== "unknown" ? editing.backend : "auto");
    setServerId(editing?.serverId ? String(editing.serverId) : "none");
    setGpuTypeId(editing?.gpuTypeId ? String(editing.gpuTypeId) : "none");
    setToken("");
  }, [open, editing]);

  const { data: servers } = useQuery({
    queryKey: ["gpu", "server-options"],
    queryFn: () => apiFetch<{ items: { id: number; hostname: string }[] }>("/api/v1/servers?limit=500"),
    enabled: open,
    staleTime: 60_000,
  });
  const { data: gpuTypes } = useQuery({
    queryKey: ["lookups", "gpu-types"],
    queryFn: () => apiFetch<NamedRef[]>("/api/v1/lookups/gpu-types"),
    enabled: open,
    staleTime: 60_000,
  });

  const save = useMutation({
    mutationFn: async () => {
      const body: Parameters<typeof createGpuEndpoint>[0] = {
        name: name.trim(),
        url: url.trim(),
        metricsPath: metricsPath.trim() || "/metrics",
        // "auto" leaves the backend to be detected from the first scrape, which
        // is what an operator who does not care should get.
        ...(backend === "auto" ? {} : { backend: backend === "llama.cpp" || backend === "vllm" || backend === "ollama" ? backend : "unknown" }),
        serverId: serverId === "none" ? null : Number(serverId),
        gpuTypeId: gpuTypeId === "none" ? null : Number(gpuTypeId),
        // Absent leaves the stored token alone, "" clears it, text replaces it —
        // so an edit that never touches the field cannot silently drop a token.
        ...(token !== "" ? { authToken: token } : {}),
      };
      return editing ? updateGpuEndpoint(editing.id, body) : createGpuEndpoint(body);
    },
    onSuccess: () => {
      toast.success(editing ? "Endpoint updated" : "Endpoint added");
      onSaved();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit inference endpoint" : "Add inference endpoint"}</DialogTitle>
          <DialogDescription>
            RackMap GETs this URL on a timer through the same outbound policy as alert webhooks: link-local and cloud-metadata addresses are always refused, and
            redirects are never followed.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">Name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="vllm-prod-1" />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">Base URL</span>
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.0.2.20:8000" />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">Metrics path</span>
            <Input value={metricsPath} onChange={(e) => setMetricsPath(e.target.value)} placeholder="/metrics or /_/metrics" />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="block text-xs space-y-1">
              <span className="text-muted-foreground">Backend</span>
              <Select value={backend} onValueChange={(v) => setBackend(v as (typeof BACKENDS)[number])}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BACKENDS.map((b) => (
                    <SelectItem key={b} value={b} className="text-xs">
                      {b === "auto" ? "detect" : b}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="block text-xs space-y-1">
              <span className="text-muted-foreground">Server</span>
              <Select value={serverId} onValueChange={setServerId}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none" className="text-xs">
                    — none —
                  </SelectItem>
                  {(servers?.items ?? []).map((s) => (
                    <SelectItem key={s.id} value={String(s.id)} className="text-xs">
                      {s.hostname}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="block text-xs space-y-1">
              <span className="text-muted-foreground">GPU type</span>
              <Select value={gpuTypeId} onValueChange={setGpuTypeId}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none" className="text-xs">
                    — none —
                  </SelectItem>
                  {(gpuTypes ?? []).map((g) => (
                    <SelectItem key={g.id} value={String(g.id)} className="text-xs">
                      {g.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">Bearer token {editing?.hasAuthToken ? "(set — type to replace, or leave blank to keep)" : "(optional)"}</span>
            <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={editing?.hasAuthToken ? "••••••••" : ""} />
          </label>
          {editing?.lastStatus === "blocked" && editing.lastErrorCode && (
            <p className="text-[11px] text-amber-400">
              Last probe was refused by the outbound policy ({editing.lastErrorCode}). A private LAN address needs INFERENCE_OUTBOUND_ALLOW_PRIVATE, or allowlist
              the host.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={save.isPending || !name.trim() || !url.trim()} onClick={() => save.mutate()}>
            {save.isPending && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
            {editing ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
