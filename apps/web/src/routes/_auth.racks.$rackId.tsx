import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { RackElevationDevice, RackFace } from "@inv/shared";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip, TooltipContent, TooltipProvider, TooltipTrigger,
} from "@/components/ui/tooltip";
import { fetchRackElevation, rackKeys } from "@/lib/racks-api";
import { ArrowLeft, ServerCog } from "lucide-react";

export const Route = createFileRoute("/_auth/racks/$rackId")({
  component: RackElevationPage,
});

const STATUS_STYLES: Record<string, string> = {
  up: "border-emerald-500/50 bg-emerald-500/10 hover:bg-emerald-500/20",
  down: "border-red-500/60 bg-red-500/15 hover:bg-red-500/25",
  unknown: "border-slate-500/40 bg-slate-500/10 hover:bg-slate-500/20",
};

function slotLabel(d: RackElevationDevice): string {
  return d.size > 1 ? `U${d.unitStart}–U${d.unitStart + d.size - 1} (${d.size}U)` : `U${d.unitStart}`;
}

/**
 * One elevation column. A device is drawn at its top U and spans `size` rows,
 * so heights sum exactly; free space is the remainder, listed top-down.
 */
function ElevationColumn({
  devices, heightU, free, face,
}: {
  devices: RackElevationDevice[]; heightU: number; free: number[]; face: RackFace;
}) {
  const occupied = useMemo(() => {
    const map = new Map<number, RackElevationDevice>(); // keyed by top U
    for (const d of devices) map.set(d.unitStart + d.size - 1, d);
    return map;
  }, [devices]);

  const rows = [];
  for (let u = heightU; u >= 1; u--) {
    const device = occupied.get(u);
    if (device) {
      rows.push(
        <Tooltip key={`d-${device.serverId}`}>
          <TooltipTrigger asChild>
            <Link
              to="/servers/$serverId"
              params={{ serverId: String(device.serverId) }}
              className={`flex items-center justify-between rounded border px-2 font-mono text-xs ${STATUS_STYLES[device.status] ?? STATUS_STYLES.unknown}`}
              style={{ height: `${device.size * 30 + (device.size - 1) * 2}px` }}
            >
              <span className="truncate">{device.hostname}</span>
              <span className="text-[10px] text-muted-foreground shrink-0 ml-2">
                {device.size}U{device.face === "both" ? " ·both" : ""}
              </span>
            </Link>
          </TooltipTrigger>
          <TooltipContent side="right">
            <p className="font-medium">{device.hostname}</p>
            <p className="text-xs text-muted-foreground">
              {slotLabel(device)} · {face} face · status: {device.status}
            </p>
          </TooltipContent>
        </Tooltip>,
      );
      u -= device.size - 1; // rows already emitted for the span
    } else if (free.includes(u)) {
      rows.push(
        <div key={`f-${u}`} className="flex items-center rounded border border-dashed border-muted-foreground/20 px-2 font-mono text-[10px] text-muted-foreground/50" style={{ height: "30px" }}>
          free
        </div>
      );
    } else {
      // Covered by a device whose top U we already rendered above — skip.
      continue;
    }
  }

  return <div className="flex flex-col gap-[2px]">{rows}</div>;
}

function RackElevationPage() {
  const { rackId } = Route.useParams();
  const id = Number(rackId);
  const [face, setFace] = useState<RackFace>("front");
  const { data, isLoading, error } = useQuery({
    queryKey: rackKeys.elevation(id),
    queryFn: () => fetchRackElevation(id),
  });

  if (isLoading) {
    return (
      <div className="space-y-3 p-6">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-[70vh] w-72" />
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="p-6 space-y-3">
        <Link to="/racks" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> Back to racks
        </Link>
        <p className="text-sm text-destructive">{(error as Error)?.message ?? "Rack not found."}</p>
      </div>
    );
  }

  const devices = face === "front" ? data.front : data.back;
  const free = face === "front" ? data.freeUnits.front : data.freeUnits.back;
  const longest = face === "front" ? data.longestFreeRunU.front : data.longestFreeRunU.back;

  return (
    <TooltipProvider delayDuration={150}>
      <div className="space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Link to="/racks" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
              <ArrowLeft className="h-4 w-4" /> Racks
            </Link>
            <h1 className="text-xl font-semibold flex items-center gap-2 mt-1">
              <ServerCog className="h-5 w-5" />
              {data.rack.name}
              {data.rack.code && <span className="font-mono text-sm text-muted-foreground">{data.rack.code}</span>}
            </h1>
            <p className="text-sm text-muted-foreground">
              {data.rack.location.name} · {data.rack.heightU}U · {data.rack.heightU - free.length}U used · longest free run {longest}U ({face})
            </p>
          </div>
          <Tabs value={face} onValueChange={(v) => setFace(v as RackFace)}>
            <TabsList>
              <TabsTrigger value="front">Front</TabsTrigger>
              <TabsTrigger value="back">Back</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex gap-2">
          {/* U rulers, top-down like a real elevation */}
          <div className="flex flex-col gap-[2px] font-mono text-[10px] text-muted-foreground text-right pt-0">
            {Array.from({ length: data.rack.heightU }, (_, i) => (
              <div key={i} className="flex h-[30px] items-center justify-end pr-1">{data.rack.heightU - i}</div>
            ))}
          </div>
          <ElevationColumn devices={devices} heightU={data.rack.heightU} free={free} face={face} />
        </div>

        <p className="text-xs text-muted-foreground max-w-prose">
          Read-only view. Hover a device for its status; click it to open the server. Manage placements in the
          server's edit form — mount positions are validated against this rack's height and other devices.
        </p>
      </div>
    </TooltipProvider>
  );
}
