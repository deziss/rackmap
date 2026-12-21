import { useMemo, useState, type ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  Cpu,
  Download,
  Loader2,
  PauseCircle,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Wallet,
} from "lucide-react";
import type { GpuPriceDto, InferenceEndpointDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { gpuKeys, fetchGpuReport, fetchGpuIdle, fetchGpuPrices, fetchGpuEndpoints, upsertGpuPrice, deleteGpuPrice, deleteGpuEndpoint, probeGpuEndpoint, collectGpusNow, formatMoney, formatPct, formatCostPerToken } from "@/lib/gpu-api";
import { useGpuPermissions } from "@/components/gpu/gpu-bits";
import { relativeTime } from "@/components/patches/patch-bits";
import { EndpointFormDialog } from "@/components/gpu/endpoint-form-dialog";
import { MoreActionsMenu } from "@/components/more-actions-menu";
import {
  DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";

export const Route = createFileRoute("/_auth/gpu")({
  component: GpuPage,
});

const WINDOWS = [
  { value: "24", label: "Last 24 h" },
  { value: "48", label: "Last 48 h" },
  { value: "168", label: "Last 7 days" },
];

function GpuPage() {
  const qc = useQueryClient();
  const perms = useGpuPermissions();
  const [windowHours, setWindowHours] = useState(24);
  const [endpointDialog, setEndpointDialog] = useState<{ open: boolean; editing: InferenceEndpointDto | null }>({ open: false, editing: null });
  const [priceDialog, setPriceDialog] = useState<GpuPriceDto | "new" | null>(null);

  const report = useQuery({
    queryKey: gpuKeys.report({ windowHours }),
    queryFn: () => fetchGpuReport({ windowHours }),
    enabled: perms.canGpuRead,
    refetchInterval: 60_000,
  });
  const idle = useQuery({
    queryKey: gpuKeys.idle,
    queryFn: fetchGpuIdle,
    enabled: perms.canGpuRead,
    staleTime: 30_000,
  });
  const prices = useQuery({ queryKey: gpuKeys.prices, queryFn: fetchGpuPrices, enabled: perms.canGpuRead });
  const endpoints = useQuery({ queryKey: gpuKeys.endpoints, queryFn: fetchGpuEndpoints, enabled: perms.canGpuRead });

  const collect = useMutation({
    mutationFn: (serverId: number) => collectGpusNow(serverId),
    onSuccess: (res, serverId) => {
      qc.setQueryData(gpuKeys.server(serverId), res);
      qc.invalidateQueries({ queryKey: gpuKeys.all });
      if (res.gpus.length === 0) toast.info(`No GPUs read: ${res.noGpuReason ?? "unknown reason"}`);
      else toast.success(`${res.gpus.length} GPU${res.gpus.length === 1 ? "" : "s"} read via ${res.sources.join(", ")}`);
    },
    onError: (e: Error) => toast.error(`Collection failed: ${e.message}`),
  });

  const probe = useMutation({
    mutationFn: (id: number) => probeGpuEndpoint(id),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: gpuKeys.endpoints });
      if (res.status === "up") toast.success("Endpoint is up");
      else if (res.status === "blocked") toast.error(res.policyMessage ?? "Refused by the outbound policy");
      else toast.error(`Endpoint is down (${res.errorCode ?? "unknown"})`);
    },
    onError: (e: Error) => toast.error(`Probe failed: ${e.message}`),
  });

  const removeEndpoint = useMutation({
    mutationFn: (id: number) => deleteGpuEndpoint(id),
    onSuccess: () => {
      toast.success("Endpoint removed");
      qc.invalidateQueries({ queryKey: gpuKeys.endpoints });
      qc.invalidateQueries({ queryKey: gpuKeys.all });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const removePrice = useMutation({
    mutationFn: (id: number) => deleteGpuPrice(id),
    onSuccess: () => {
      toast.success("Price removed");
      qc.invalidateQueries({ queryKey: gpuKeys.prices });
      qc.invalidateQueries({ queryKey: gpuKeys.all });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const r = report.data;
  const idleItems = idle.data?.items ?? [];
  const idleGpus = useMemo(() => idleItems.filter((i) => i.verdict === "idle"), [idleItems]);
  const currency = prices.data?.currency ?? "USD";

  if (!perms.canGpuRead) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold flex items-center gap-2">
          <Cpu className="h-5 w-5 text-primary" /> GPU fleet
        </h1>
        <p className="text-sm text-muted-foreground mt-2">You do not have permission to read GPU data (gpu:read).</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Cpu className="h-5 w-5 text-primary" /> GPU fleet
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Utilisation, cost and inference throughput across every GPU RackMap can see. Collected agentlessly over SSH — nothing is installed on a host.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Select value={String(windowHours)} onValueChange={(v) => setWindowHours(Number(v))}>
            <SelectTrigger className="h-8 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WINDOWS.map((w) => (
                <SelectItem key={w.value} value={w.value} className="text-xs">
                  {w.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" className="gap-2 h-8" disabled={report.isFetching} onClick={() => qc.invalidateQueries({ queryKey: gpuKeys.all })}>
            <RefreshCw className={`h-4 w-4 ${report.isFetching ? "animate-spin" : ""}`} /> Refresh
          </Button>
          <MoreActionsMenu>
            <DropdownMenuLabel>Export</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                window.open(`/api/v1/gpu/utilization.csv?hours=${windowHours}`, "_blank", "noopener");
              }}
            >
              <Download className="mr-2 h-4 w-4" /> Download CSV
            </DropdownMenuItem>
          </MoreActionsMenu>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-5">
        {!r && <Skeleton className="h-24 w-full rounded-xl" />}
        {r && (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              <Tile icon={<Server className="h-4 w-4 text-primary" />} label="GPUs" value={String(r.totals.gpuCount)} sub={`${r.totals.serversWithGpu} server${r.totals.serversWithGpu === 1 ? "" : "s"} · ${r.totals.pricedGpuCount} priced / ${r.totals.unpricedGpuCount} unpriced`} />
              <Tile icon={<Cpu className="h-4 w-4 text-emerald-400" />} label="Mean utilisation" value={formatPct(r.totals.avgUtilPct)} sub={`window ${r.windowHours} h`} />
              <Tile icon={<PauseCircle className="h-4 w-4 text-amber-400" />} label="Idle GPUs" value={String(r.totals.idleGpuCount)} sub={`≤${r.idleUtilPct}% for ${r.idleHours} h`} />
              <Tile icon={<Wallet className="h-4 w-4 text-primary" />} label="Est. monthly cost" value={formatMoney(r.totals.estimatedMonthlyCost, currency)} sub={r.totals.unpricedGpuCount > 0 ? "priced GPUs only; no price index is fetched" : "from your price table"} />
              <Tile icon={<AlertTriangle className="h-4 w-4 text-destructive" />} label="Idle spend" value={formatMoney(r.totals.idleMonthlyCost, currency)} sub="what idling costs per month" />
            </div>

            <Card title="Right-sizing" note={r.rightSizing.note}>
              <div className="flex flex-wrap items-center gap-6">
                <Stat label="Recommended GPUs" value={String(r.rightSizing.recommendedGpuCount)} sub={`to carry today's load at ${r.rightSizing.targetUtilPct}%`} />
                <Stat label="Current priced GPUs" value={String(r.totals.pricedGpuCount)} />
                <Stat label="Potential saving" value={formatMoney(r.rightSizing.savingPerMonth, currency)} />
              </div>
              <p className="text-[11px] text-muted-foreground mt-3">
                RackMap has no price index and never fetches one. Dollar figures come only from the price table below — a GPU with no price entry contributes its
                utilisation but no money, so costs are never silently understated as $0.
              </p>
            </Card>

            {idleGpus.length > 0 && (
              <Card title={`Idle now (${idleGpus.length})`} note={`Rule: at or below ${idle.data?.thresholdPct ?? r.idleUtilPct}% for ${idle.data?.sustainedHours ?? r.idleHours} h sustained. ${idle.data?.alertingEnabled ? "Alerts on." : "Alerts off (GPU_IDLE_ALERT_ENABLED=false)."}`}>
                <div className="grid gap-1.5">
                  {idleGpus.slice(0, 12).map((g) => (
                    <div key={`${g.serverId}:${g.gpuIndex}`} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <Link to="/servers/$serverId" params={{ serverId: String(g.serverId) }} className="text-primary hover:underline">
                        server #{g.serverId} · GPU {g.gpuIndex}
                      </Link>
                      <span className="text-muted-foreground">
                        {formatPct(g.avgUtilPct)} mean · quiet {g.sustainedHours.toFixed(1)} h · last sample {relativeTime(g.lastSeenAt)}
                      </span>
                    </div>
                  ))}
                </div>
              </Card>
            )}

            <Card
              title="Fleet"
              note={`${r.fleet.length} server${r.fleet.length === 1 ? "" : "s"} with GPUs in this window`}
              action={
                perms.canGpuManage && (
                  <span className="text-[11px] text-muted-foreground">"Read" runs the read-only SSH probe on that host</span>
                )
              }
            >
              <div className="overflow-x-auto -mx-2">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                      <th className="px-2 py-2">Server</th>
                      <th className="px-2 py-2">GPU type</th>
                      <th className="px-2 py-2 text-right">GPUs</th>
                      <th className="px-2 py-2 text-right">Avg util</th>
                      <th className="px-2 py-2 text-right">Peak W</th>
                      <th className="px-2 py-2 text-right">$/GPU-h</th>
                      <th className="px-2 py-2 text-right">$/month</th>
                      <th className="px-2 py-2">Signals</th>
                      <th className="px-2 py-2">Source</th>
                      <th className="px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {r.fleet.map((f) => (
                      <tr key={f.serverId} className="border-t border-white/5">
                        <td className="px-2 py-2">
                          <Link to="/servers/$serverId" params={{ serverId: String(f.serverId) }} className="text-primary hover:underline">
                            {f.hostname}
                          </Link>
                          {f.allocatedTo && <div className="text-[10px] text-muted-foreground">{f.allocatedTo}</div>}
                        </td>
                        <td className="px-2 py-2">{f.gpuTypeName ?? <span className="text-muted-foreground">—</span>}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{f.gpuCount}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{formatPct(f.avgUtilPct)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{f.maxPowerWatts === null ? "—" : Math.round(f.maxPowerWatts)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{f.pricePerGpuHour === null ? "—" : formatMoney(f.pricePerGpuHour, currency)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{formatMoney(f.estimatedMonthlyCost, currency)}</td>
                        <td className="px-2 py-2">
                          <div className="flex flex-wrap gap-1">
                            {f.idle && <Badge variant="outline" className="text-[10px] border-amber-400/40 text-amber-400">idle</Badge>}
                            {f.xidErrorCount > 0 && <Badge variant="destructive" className="text-[10px]">XID ×{f.xidErrorCount}</Badge>}
                            {(f.eccUncorrectable ?? 0) > 0 && <Badge variant="destructive" className="text-[10px]">UCE {f.eccUncorrectable}</Badge>}
                            {f.nvlinkDown > 0 && <Badge variant="destructive" className="text-[10px]">NVLink ↓{f.nvlinkDown}</Badge>}
                          </div>
                        </td>
                        <td className="px-2 py-2 text-[10px] text-muted-foreground">
                          {f.source === "none" ? "—" : f.source}
                          <div>collected {relativeTime(f.collectedAt)}</div>
                        </td>
                        <td className="px-2 py-2 text-right">
                          {perms.canGpuManage && (
                            <Button size="sm" variant="ghost" className="h-6 text-[11px] gap-1" disabled={collect.isPending && collect.variables === f.serverId} onClick={() => collect.mutate(f.serverId)}>
                              {collect.isPending && collect.variables === f.serverId ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                              Read
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {r.fleet.length === 0 && (
                      <tr>
                        <td colSpan={10} className="px-2 py-6 text-center text-muted-foreground">
                          No GPU in this window. RackMap discovers GPUs by reading what an SSH user can already see; a host whose driver cannot be read appears as a
                          reason, not as a fake 0%.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Card>

            <Card
              title="Inference endpoints"
              note="Queue depth, KV-cache use, tokens/sec and time-to-first-token, polled from vLLM /metrics, Ollama /_/metrics and llama.cpp /metrics through the outbound-HTTP policy."
              action={
                perms.canGpuManage && (
                  <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => setEndpointDialog({ open: true, editing: null })}>
                    <Plus className="h-3.5 w-3.5" /> Add endpoint
                  </Button>
                )
              }
            >
              <div className="space-y-2">
                {(endpoints.data?.items ?? []).map((e) => (
                  <EndpointRow
                    key={e.id}
                    endpoint={e}
                    prices={prices.data?.items ?? []}
                    currency={currency}
                    canManage={perms.canGpuManage}
                    canDelete={perms.canGpuDelete}
                    probing={probe.isPending && probe.variables === e.id}
                    onProbe={() => probe.mutate(e.id)}
                    onEdit={() => setEndpointDialog({ open: true, editing: e })}
                    onDelete={() => removeEndpoint.mutate(e.id)}
                  />
                ))}
                {(endpoints.data?.items.length ?? 0) === 0 && (
                  <p className="text-xs text-muted-foreground">No endpoints yet. Add a vLLM, Ollama or llama.cpp base URL to track queue depth and tokens/sec.</p>
                )}
              </div>
            </Card>

            <Card
              title="Price table"
              note="Your own numbers, typed in from your invoice. RackMap ships no price index and never fetches one."
              action={
                perms.canGpuManage && (
                  <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => setPriceDialog("new")}>
                    <Plus className="h-3.5 w-3.5" /> Add price
                  </Button>
                )
              }
            >
              <div className="overflow-x-auto -mx-2">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                      <th className="px-2 py-2">GPU type</th>
                      <th className="px-2 py-2 text-right">Price / GPU-hour</th>
                      <th className="px-2 py-2">Source</th>
                      <th className="px-2 py-2">Updated</th>
                      <th className="px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {(prices.data?.items ?? []).map((p) => (
                      <tr key={p.id} className="border-t border-white/5">
                        <td className="px-2 py-2">{p.gpuTypeName}</td>
                        <td className="px-2 py-2 text-right tabular-nums">
                          {formatMoney(p.pricePerGpuHour, p.currency)} <span className="text-muted-foreground">({p.currency})</span>
                        </td>
                        <td className="px-2 py-2 text-muted-foreground">{p.source ?? "—"}</td>
                        <td className="px-2 py-2 text-muted-foreground">{relativeTime(p.updatedAt)}</td>
                        <td className="px-2 py-2 text-right">
                          <div className="flex justify-end gap-1">
                            {perms.canGpuManage && (
                              <Button size="sm" variant="ghost" className="h-6 text-[11px]" onClick={() => setPriceDialog(p)}>
                                Edit
                              </Button>
                            )}
                            {perms.canGpuDelete && (
                              <Button size="sm" variant="ghost" className="h-6 text-[11px] text-destructive" onClick={() => removePrice.mutate(p.id)}>
                                <Trash2 className="h-3 w-3" />
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {(prices.data?.items.length ?? 0) === 0 && (
                      <tr>
                        <td colSpan={5} className="px-2 py-6 text-center text-muted-foreground">
                          Empty on purpose. Until you add a price, dollar columns stay blank rather than claiming the fleet is free.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </>
        )}
      </div>

      <EndpointFormDialog
        open={endpointDialog.open}
        editing={endpointDialog.editing}
        onOpenChange={(o) => setEndpointDialog((s) => ({ ...s, open: o }))}
        onSaved={() => {
          qc.invalidateQueries({ queryKey: gpuKeys.endpoints });
          qc.invalidateQueries({ queryKey: gpuKeys.all });
        }}
      />
      {priceDialog !== null && (
        <PriceDialog
          existing={priceDialog === "new" ? null : priceDialog}
          onClose={() => setPriceDialog(null)}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: gpuKeys.prices });
            qc.invalidateQueries({ queryKey: gpuKeys.all });
          }}
        />
      )}
    </div>
  );
}

function EndpointRow({
  endpoint: e,
  prices,
  currency,
  canManage,
  canDelete,
  probing,
  onProbe,
  onEdit,
  onDelete,
}: {
  endpoint: InferenceEndpointDto;
  prices: GpuPriceDto[];
  currency: string;
  canManage: boolean;
  canDelete: boolean;
  probing: boolean;
  onProbe: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const m = e.lastMetrics;
  // $/token needs a price for the bound GPU type plus a measured throughput.
  // $/token divides the operator's $/GPU-hour by the measured throughput. It
  // assumes the endpoint occupies one GPU of the bound type, which the label says.
  const hourlyPrice = priceFor(prices, e.gpuTypeName);
  const costPerToken = m?.tokensPerSec != null && m.tokensPerSec > 0.001 && hourlyPrice != null ? hourlyPrice / (m.tokensPerSec * 3600) : null;
  return (
    <div className="rounded-lg border border-white/10 bg-white/[0.02] p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium">
          {e.name}
          <span className="ml-2 font-mono text-[10px] text-muted-foreground">{e.url}</span>
          <Badge variant="outline" className="ml-2 text-[10px]">
            {e.backend}
          </Badge>
          <StatusBadge status={e.lastStatus} code={e.lastErrorCode} />
          {!e.enabled && <Badge variant="secondary" className="ml-1 text-[10px]">disabled</Badge>}
        </div>
        <div className="flex items-center gap-1">
          {canManage && (
            <Button size="sm" variant="ghost" className="h-6 text-[11px] gap-1" disabled={probing} onClick={onProbe}>
              {probing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} Probe
            </Button>
          )}
          {canManage && (
            <Button size="sm" variant="ghost" className="h-6 text-[11px]" onClick={onEdit}>
              Edit
            </Button>
          )}
          {canDelete && (
            <Button size="sm" variant="ghost" className="h-6 text-[11px] text-destructive" onClick={onDelete}>
              <Trash2 className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
      <div className="mt-1.5 grid grid-cols-2 sm:grid-cols-6 gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span>queue {m?.queueDepth ?? "—"}</span>
        <span>KV cache {formatPct(m?.kvCacheUtilPct)}</span>
        <span>{m?.tokensPerSec ? `${Math.round(m.tokensPerSec)} tok/s` : "tok/s —"}</span>
        <span>TTFT {m?.timeToFirstTokenMs != null ? `${Math.round(m.timeToFirstTokenMs)} ms` : "—"}</span>
        <span>{m?.models?.length ? `${m.models.length} model${m.models.length === 1 ? "" : "s"}` : "models —"}</span>
        <span title="Assumes this endpoint occupies one GPU of the bound type. Derived only from your own price table and the measured throughput.">{formatCostPerToken(costPerToken)} /token{costPerToken !== null ? ` (${currency})` : ""}</span>
      </div>
      {(e.serverHostname || e.gpuTypeName) && (
        <div className="mt-1 text-[10px] text-muted-foreground">
          bound to {e.serverHostname ?? "no server"} {e.gpuTypeName ? `· ${e.gpuTypeName}` : ""} · probed {relativeTime(e.lastProbeAt)}
        </div>
      )}
    </div>
  );
}

function StatusBadge({ status, code }: { status: string; code: string | null }) {
  if (status === "up") return <Badge variant="outline" className="ml-1 text-[10px] border-emerald-400/40 text-emerald-400">up</Badge>;
  if (status === "blocked")
    return (
      <Badge variant="destructive" className="ml-1 text-[10px]" title={code ?? undefined}>
        refused by policy
      </Badge>
    );
  if (status === "down") return <Badge variant="destructive" className="ml-1 text-[10px]">{code ?? "down"}</Badge>;
  return <Badge variant="secondary" className="ml-1 text-[10px]">never probed</Badge>;
}

/** Same case-insensitive name match the report uses, so the two cannot disagree. */
function priceFor(prices: GpuPriceDto[], gpuTypeName: string | null | undefined): number | null {
  const name = (gpuTypeName ?? "").trim().toLowerCase();
  if (!name) return null;
  return prices.find((p) => p.gpuTypeName.trim().toLowerCase() === name)?.pricePerGpuHour ?? null;
}

function PriceDialog({ existing, onClose, onSaved }: { existing: GpuPriceDto | null; onClose: () => void; onSaved: () => void }) {
  const [gpuTypeName, setGpuTypeName] = useState(existing?.gpuTypeName ?? "");
  const [price, setPrice] = useState(existing ? String(existing.pricePerGpuHour) : "");
  const [source, setSource] = useState(existing?.source ?? "");
  const save = useMutation({
    mutationFn: () =>
      upsertGpuPrice({
        gpuTypeName: gpuTypeName.trim(),
        currency: existing?.currency ?? "USD",
        pricePerGpuHour: Number(price),
        source: source.trim() || null,
      }),
    onSuccess: () => {
      toast.success("Price saved");
      onSaved();
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{existing ? "Edit price" : "Add GPU price"}</DialogTitle>
          <DialogDescription>
            Matched against the GPU type name in the inventory, case-insensitively. RackMap never fetches a price from anywhere — this is your number.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">GPU type</span>
            <Input value={gpuTypeName} onChange={(e) => setGpuTypeName(e.target.value)} placeholder="H100" />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">Price per GPU-hour ({existing?.currency ?? "USD"})</span>
            <Input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="2.50" />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted-foreground">Where the number came from</span>
            <Input value={source} onChange={(e) => setSource(e.target.value)} placeholder="internal chargeback rate, 2026-01" />
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={save.isPending || !gpuTypeName.trim() || !Number.isFinite(Number(price))} onClick={() => save.mutate()}>
            {save.isPending && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
            {existing ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Card({ title, note, action, children }: { title: string; note?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {note && <p className="text-[11px] text-muted-foreground mt-0.5 mb-3 max-w-4xl">{note}</p>}
      <div className={note ? "" : "mt-3"}>{children}</div>
    </section>
  );
}

function Tile({ icon, label, value, sub }: { icon: ReactNode; label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md p-4">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-2xl font-bold tabular-nums">{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="text-xl font-bold tabular-nums">{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground">{sub}</div>}
    </div>
  );
}
