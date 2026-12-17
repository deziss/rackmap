import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Cpu, RefreshCw, AlertTriangle, MemoryStick, Thermometer, Zap } from "lucide-react";
import { toast } from "sonner";
import { collectGpusNow, formatPct, gpuKeys } from "@/lib/gpu-api";
import { useGpuPermissions } from "./gpu-bits";
import { relativeTime } from "@/components/patches/patch-bits";

/** Turns the collector's no-GPU reason into something an operator can act on. */
export function gpuReasonMessage(reason: string | null | undefined): string {
  switch (reason) {
    case "no_gpu_tool_found":
      return "A display or accelerator function is on the PCI bus, but no vendor tool answered. The driver may be missing, or the SSH user may not be allowed to read it.";
    case "no_gpu_devices":
      return "No GPU or accelerator found on this host.";
    case "tool_error":
      return "The GPU probe could not run here (the probe script produced no output).";
    case "output_truncated":
      return "The vendor tool produced more output than RackMap accepts, so this result is incomplete.";
    case "unsupported_platform":
      return "This platform is not one RackMap reads GPUs on.";
    default:
      return "No GPUs were read.";
  }
}

/**
 * One host's GPUs, read agentlessly over SSH on demand.
 *
 * XID codes, ECC counts and NVLink state are shown exactly as the vendor
 * reported them. A field the host could not answer renders as "—", never 0:
 * "this card is healthy" and "we could not read this card" are different facts,
 * and a dashboard must be able to tell them apart.
 */
export function ServerGpuCard({ serverId }: { serverId: number }) {
  const qc = useQueryClient();
  const perms = useGpuPermissions();
  const { data } = useQuery({
    queryKey: gpuKeys.server(serverId),
    // Deliberately not enabled: this query runs an SSH probe, so it only fires
    // when the operator asks. The sampler keeps the history tables current.
    queryFn: () => collectGpusNow(serverId),
    enabled: false,
    staleTime: Infinity,
  });

  const collect = useMutation({
    mutationFn: () => collectGpusNow(serverId),
    onSuccess: (res) => {
      qc.setQueryData(gpuKeys.server(serverId), res);
      if (res.gpus.length === 0) toast.info(gpuReasonMessage(res.noGpuReason));
      else toast.success(`${res.gpus.length} GPU${res.gpus.length === 1 ? "" : "s"} read via ${res.sources.join(", ") || "no tool"}`);
    },
    onError: (err: Error) => toast.error(`GPU collection failed: ${err.message}`),
  });

  const gpus = data?.gpus ?? [];

  return (
    <Card>
      <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0 gap-2">
        <CardTitle className="text-sm font-semibold flex items-center gap-2">
          <Cpu className="h-4 w-4 text-violet-400" />
          GPUs
          {data && (
            <Badge variant="secondary" className="text-[10px] font-normal">
              {data.sources.length ? data.sources.join(", ") : "no vendor tool"}
            </Badge>
          )}
        </CardTitle>
        {perms.canGpuManage && (
          <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" disabled={collect.isPending} onClick={() => collect.mutate()}>
            <RefreshCw className={`h-3.5 w-3.5 ${collect.isPending ? "animate-spin" : ""}`} />
            {collect.isPending ? "Reading…" : "Read GPUs (SSH)"}
          </Button>
        )}
      </CardHeader>
      <CardContent className="p-4 pt-2 space-y-2">
        {!data && (
          <p className="text-xs text-muted-foreground">
            Nothing read yet. RackMap collects GPUs over SSH with read-only vendor commands and never installs anything on a host.
          </p>
        )}
        {data && gpus.length === 0 && <p className="text-xs text-muted-foreground">{gpuReasonMessage(data.noGpuReason)}</p>}
        {data && data.notes.length > 0 && (
          <ul className="space-y-0.5">
            {data.notes.slice(0, 6).map((n, i) => (
              <li key={i} className="text-[11px] text-amber-400/90 flex items-start gap-1.5">
                <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
                {n}
              </li>
            ))}
          </ul>
        )}
        {gpus.map((g) => {
          const xids = g.xidErrors ?? [];
          const linksDown = g.nvlink.filter((l) => l.state !== null && l.state !== "Up").length;
          return (
            <div key={g.index} className="rounded-lg border border-white/10 bg-white/[0.02] p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium">
                  GPU {g.index} · {g.name}
                  {g.pci && <span className="ml-1.5 text-[10px] text-muted-foreground font-mono">{g.pci}</span>}
                </div>
                <div className="flex items-center gap-1.5">
                  {xids.length > 0 && (
                    <Badge variant="destructive" className="text-[10px] gap-1" title={`XID codes since boot: ${xids.join(", ")}`}>
                      <AlertTriangle className="h-3 w-3" /> XID {xids.slice(-3).join(", ")}
                    </Badge>
                  )}
                  {(g.eccUncorrectable ?? 0) > 0 && <Badge variant="destructive" className="text-[10px]">ECC UCE {g.eccUncorrectable}</Badge>}
                  {(g.eccCorrectable ?? 0) > 0 && <Badge variant="outline" className="text-[10px]">ECC CCE {g.eccCorrectable}</Badge>}
                  {g.nvlinkSupported && linksDown > 0 && (
                    <Badge variant="destructive" className="text-[10px]">
                      NVLink down {linksDown}/{g.nvlink.length}
                    </Badge>
                  )}
                </div>
              </div>
              <div className="mt-1.5 grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <span className="tabular-nums">
                  <MemoryStick className="inline h-3 w-3 mr-1" />
                  {formatPct(g.utilPct)} util
                </span>
                <span className="tabular-nums">
                  {g.memUsedMb === null ? "—" : `${Math.round(g.memUsedMb / 1024)} GiB`} / {g.memTotalMb === null ? "—" : `${Math.round(g.memTotalMb / 1024)} GiB`}
                </span>
                <span className="tabular-nums">
                  <Thermometer className="inline h-3 w-3 mr-1" />
                  {g.tempC === null ? "—" : `${g.tempC}°C`}
                </span>
                <span className="tabular-nums">
                  <Zap className="inline h-3 w-3 mr-1" />
                  {g.powerWatts === null ? "—" : `${Math.round(g.powerWatts)} W`}
                  {g.powerLimitWatts !== null && g.powerWatts !== null ? ` / ${Math.round(g.powerLimitWatts)} W` : ""}
                </span>
              </div>
              {g.processes.length > 0 && (
                <div className="mt-1.5 text-[11px] text-muted-foreground">
                  {g.processes.length} compute process{g.processes.length === 1 ? "" : "es"}:{" "}
                  {g.processes
                    .slice(0, 3)
                    .map((p) => `${p.name} (${p.pid}${p.memMb !== null ? `, ${Math.round(p.memMb / 1024)} GiB` : ""})`)
                    .join(", ")}
                  {g.processes.length > 3 ? `, +${g.processes.length - 3} more` : ""}
                </div>
              )}
            </div>
          );
        })}
        {data && gpus.length > 0 && <div className="text-[11px] text-muted-foreground">Collected {relativeTime(data.collectedAt)}.</div>}
      </CardContent>
    </Card>
  );
}
