import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle,
  AlertTriangle,
  Boxes,
  Container,
  Hexagon,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Server,
} from "lucide-react";
import type { ContainerRecordDto } from "@inv/shared";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { fetchMe, systemKeys } from "@/lib/queries";
import { containerKeys, fetchServerContainers, scanServerContainers } from "@/lib/containers-api";
import { relativeTime } from "@/components/patches/patch-bits";

/** Rendering thousands of rows at once is slow; the filter narrows it down. */
const MAX_ROWS = 500;

type StateFilter = "all" | "running" | "stopped";

function CenteredNote({ icon, text, children }: { icon: ReactNode; text: string; children?: ReactNode }) {
  return (
    <div className="py-12 flex flex-col items-center justify-center gap-2 text-muted-foreground text-xs rounded-xl border text-center px-4">
      {icon}
      <span>{text}</span>
      {children}
    </div>
  );
}

export function ContainerStateBadge({ state }: { state: string }) {
  const variant =
    state === "running"
      ? "success"
      : state === "paused" || state === "restarting" || state === "created"
        ? "warning"
        : "destructive";
  return (
    <Badge variant={variant} className="text-[10px] py-0 px-1.5 font-mono whitespace-nowrap">
      {state}
    </Badge>
  );
}

export function HealthBadge({ health }: { health: string | null }) {
  if (!health) return <span className="text-muted-foreground/60 text-[11px]">—</span>;
  const variant = health === "healthy" ? "success" : health === "starting" ? "warning" : "destructive";
  return (
    <Badge variant={variant} className="text-[10px] py-0 px-1.5 whitespace-nowrap">
      {health}
    </Badge>
  );
}

export function RuntimeIcon({ runtime }: { runtime: ContainerRecordDto["runtime"] }) {
  const Icon = runtime === "docker" ? Hexagon : runtime === "podman" ? Container : Boxes;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground font-mono" title={`${runtime} reported this container`}>
      <Icon className="h-3 w-3" />
      {runtime}
    </span>
  );
}

/**
 * Server detail "Containers" tab: the stored snapshot plus manual discovery.
 * Read-only by design — RackMap never starts, stops or removes a container.
 */
export function ContainersTab({ serverId }: { serverId: number }) {
  const queryClient = useQueryClient();
  const { data: me, isLoading: meLoading } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe });
  const canRead = me?.can?.["container.read"] === true;
  const canManage = me?.can?.["container.manage"] === true;

  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");

  const inventoryQuery = useQuery({
    queryKey: containerKeys.server(serverId),
    queryFn: () => fetchServerContainers(serverId),
    enabled: canRead,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });
  const data = inventoryQuery.data ?? null;

  const scan = useMutation({
    mutationFn: () => scanServerContainers(serverId),
    onSuccess: (inv) => {
      queryClient.setQueryData(containerKeys.server(serverId), inv);
      void queryClient.invalidateQueries({ queryKey: containerKeys.all });
      if (inv.containerCount > 0) {
        toast.success(`${inv.containerCount} container${inv.containerCount === 1 ? "" : "s"} (${inv.runningCount} running)`);
      } else if (inv.reason) {
        toast.warning(inv.reasonDetail || "The probe could not read any container runtime", { duration: 10_000 });
      } else {
        toast.info("Scan finished — no containers on this host.");
      }
    },
    onError: (err: { message?: string }) => {
      toast.error(err?.message || "Container discovery failed", { duration: 10_000 });
    },
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.containers ?? []).filter((c) => {
      if (stateFilter === "running" && c.state !== "running") return false;
      if (stateFilter === "stopped" && c.state === "running") return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        c.containerId.toLowerCase().includes(q) ||
        (c.composeProject ?? "").toLowerCase().includes(q)
      );
    });
  }, [data, search, stateFilter]);

  if (meLoading) {
    return <CenteredNote icon={<Loader2 className="h-5 w-5 animate-spin" />} text="Loading permissions…" />;
  }
  if (!canRead) {
    return (
      <CenteredNote
        icon={<Lock className="h-5 w-5" />}
        text="Viewing the container inventory requires the container:read permission."
      />
    );
  }

  const rows = filtered.slice(0, MAX_ROWS);
  const total = data?.containers.length ?? 0;
  const counts: Record<StateFilter, number> = {
    all: total,
    running: data?.runningCount ?? 0,
    stopped: total - (data?.runningCount ?? 0),
  };

  return (
    <div className="space-y-4">
      {/* Header card */}
      <div className="p-4 rounded-xl border bg-card/70 backdrop-blur space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-lg bg-cyan-500/10 text-cyan-500">
              <Container className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm font-semibold">Containers</h3>
              <p className="text-xs text-muted-foreground">
                What runs on this host according to its own container runtime (docker, podman, or a CRI runtime via crictl).
                RackMap only reads — it never starts, stops or removes a container.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {data?.scannedAt && (
              <span className="text-[11px] text-muted-foreground" title={data.scannedAt}>
                scanned {relativeTime(data.scannedAt)}
                {data.ranAsRoot ? " · as root" : ""}
              </span>
            )}
            {canManage && (
              <Button size="sm" variant="outline" className="h-8 text-xs gap-1.5" onClick={() => scan.mutate()} disabled={scan.isPending}>
                <RefreshCw className={cn("h-3.5 w-3.5", scan.isPending && "animate-spin")} />
                {data ? "Discover now" : "Discover containers"}
              </Button>
            )}
          </div>
        </div>

        {data && (data.notes.length > 0 || data.outputTruncated || data.storedTruncated) && (
          <div className="space-y-1">
            {data.outputTruncated && (
              <Note tone="amber" icon={<AlertTriangle className="h-3.5 w-3.5" />}>
                The probe output hit its byte cap — the container list and restart counts may be incomplete.
              </Note>
            )}
            {data.storedTruncated && (
              <Note tone="amber" icon={<AlertTriangle className="h-3.5 w-3.5" />}>
                The host reported more containers than RackMap stores; only the first batch is shown.
              </Note>
            )}
            {data.notes.map((n) => (
              <Note key={n} tone="muted" icon={<AlertCircle className="h-3.5 w-3.5" />}>
                {n}
              </Note>
            ))}
          </div>
        )}

        {data && total > 0 && (
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative flex-1 min-w-[180px] max-w-sm">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by name, image, id or compose project…"
                className="h-8 pl-7 text-xs"
              />
            </div>
            <div className="flex rounded-md border p-0.5">
              {(["all", "running", "stopped"] as const).map((s) => (
                <Button
                  key={s}
                  size="sm"
                  variant={stateFilter === s ? "secondary" : "ghost"}
                  className="h-7 text-[11px] px-2 gap-1 capitalize"
                  onClick={() => setStateFilter(s)}
                >
                  {s}
                  <span className="font-mono text-[10px] opacity-70">{counts[s]}</span>
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>

      {inventoryQuery.isLoading ? (
        <CenteredNote icon={<Loader2 className="h-5 w-5 animate-spin" />} text="Loading stored container inventory…" />
      ) : inventoryQuery.isError ? (
        <div className="py-10 text-center text-destructive text-xs space-y-2 rounded-xl border">
          <AlertCircle className="h-5 w-5 mx-auto" />
          <div>{(inventoryQuery.error as { message?: string })?.message || "Failed to load the container inventory"}</div>
          {(inventoryQuery.error as { code?: string })?.code === "VAULT_LOCKED" && (
            <div className="text-muted-foreground">Unlock the credential vault, then reload.</div>
          )}
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => inventoryQuery.refetch()}>
            Retry
          </Button>
        </div>
      ) : !data ? (
        <CenteredNote
          icon={<Server className="h-5 w-5" />}
          text="This server has never been scanned for containers. Discovery reads its container runtime over SSH; it is strictly read-only."
        >
          {canManage && (
            <Button size="sm" className="h-7 text-xs gap-1.5 mt-1" onClick={() => scan.mutate()} disabled={scan.isPending}>
              <RefreshCw className={cn("h-3.5 w-3.5", scan.isPending && "animate-spin")} />
              Discover containers now
            </Button>
          )}
        </CenteredNote>
      ) : data.reason ? (
        <CenteredNote
          icon={<AlertCircle className="h-5 w-5 text-amber-500" />}
          text={`No inventory — the probe could not ask (${data.reason.replace(/_/g, " ")}).`}
        >
          {data.reasonDetail && (
            <pre className="max-w-xl mt-1 whitespace-pre-wrap break-all rounded-md bg-muted/50 px-3 py-2 text-left text-[11px] font-mono text-muted-foreground">
              {data.reasonDetail}
            </pre>
          )}
          {canManage && (
            <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5 mt-1" onClick={() => scan.mutate()} disabled={scan.isPending}>
              <RefreshCw className={cn("h-3.5 w-3.5", scan.isPending && "animate-spin")} />
              Try again
            </Button>
          )}
        </CenteredNote>
      ) : total === 0 ? (
        <CenteredNote
          icon={<Container className="h-5 w-5" />}
          text={`No containers on this host${data.runtimes.length > 0 ? ` (${data.runtimes.join(", ")} reported zero)` : ""} as of ${relativeTime(data.scannedAt)}.`}
        >
          {canManage && (
            <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5 mt-1" onClick={() => scan.mutate()} disabled={scan.isPending}>
              <RefreshCw className={cn("h-3.5 w-3.5", scan.isPending && "animate-spin")} />
              Re-scan
            </Button>
          )}
        </CenteredNote>
      ) : (
        <Card>
          <CardContent className="p-0">
            {filtered.length === 0 ? (
              <div className="py-12 text-center text-muted-foreground text-xs">No containers match the filter.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b bg-muted/40 text-muted-foreground text-[10px]">
                      <th className="py-2.5 px-3 text-left font-medium">Name</th>
                      <th className="py-2.5 px-3 text-left font-medium">Image</th>
                      <th className="py-2.5 px-3 text-left font-medium">State</th>
                      <th className="py-2.5 px-3 text-left font-medium">Health</th>
                      <th className="py-2.5 px-3 text-right font-medium">Restarts</th>
                      <th className="py-2.5 px-3 text-left font-medium">Ports</th>
                      <th className="py-2.5 px-3 text-left font-medium">Runtime</th>
                      <th className="py-2.5 px-3 text-left font-medium">Project</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/30">
                    {rows.map((c) => (
                      <ContainerRow key={`${c.runtime}:${c.containerId}`} c={c} />
                    ))}
                  </tbody>
                </table>
                {filtered.length > MAX_ROWS && (
                  <div className="py-2 text-center text-[11px] text-muted-foreground border-t">
                    Showing {MAX_ROWS} of {filtered.length} containers — refine the filter to see the rest.
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ContainerRow({ c }: { c: ContainerRecordDto }) {
  const restartsWarn = c.restarts !== null && c.restarts > 0;
  return (
    <tr className="hover:bg-muted/30 align-top">
      <td className="py-2 px-3">
        <div className="font-mono text-[11px] truncate max-w-[220px]" title={c.name}>
          {c.name}
        </div>
        <div className="text-[10px] text-muted-foreground font-mono" title={c.status ? `${c.containerId} · ${c.status}` : c.containerId}>
          {c.containerId}
        </div>
      </td>
      <td className="py-2 px-3">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="block max-w-[260px] truncate font-mono text-[11px]">{c.image}</span>
          </TooltipTrigger>
          <TooltipContent className="max-w-[500px] break-all text-[11px]">{c.image}</TooltipContent>
        </Tooltip>
        {c.composeDir && (
          <div className="text-[10px] text-muted-foreground font-mono truncate max-w-[260px]" title={c.composeDir}>
            {c.composeDir}
          </div>
        )}
      </td>
      <td className="py-2 px-3">
        <ContainerStateBadge state={c.state} />
        {c.status && (
          <div className="mt-0.5 text-[10px] text-muted-foreground truncate max-w-[180px]" title={c.status}>
            {c.status}
          </div>
        )}
      </td>
      <td className="py-2 px-3">
        <HealthBadge health={c.health} />
      </td>
      <td className="py-2 px-3 text-right">
        {c.restarts === null ? (
          <span className="text-muted-foreground/60 text-[11px]">—</span>
        ) : restartsWarn ? (
          <span
            className="inline-flex items-center gap-1 font-mono text-amber-500 font-semibold"
            title={`${c.restarts} restart${c.restarts === 1 ? "" : "s"} since creation`}
          >
            <AlertTriangle className="h-3 w-3" />
            {c.restarts}
          </span>
        ) : (
          <span className="font-mono text-muted-foreground">0</span>
        )}
      </td>
      <td className="py-2 px-3">
        {c.ports.length === 0 ? (
          <span className="text-muted-foreground/60 text-[11px]">—</span>
        ) : (
          <div className="space-y-0.5">
            {c.ports.slice(0, 3).map((p) => (
              <div key={p} className="font-mono text-[10px] truncate max-w-[200px]" title={p}>
                {p}
              </div>
            ))}
            {c.ports.length > 3 && <div className="text-[10px] text-muted-foreground">+{c.ports.length - 3} more</div>}
          </div>
        )}
      </td>
      <td className="py-2 px-3">
        <RuntimeIcon runtime={c.runtime} />
      </td>
      <td className="py-2 px-3">
        {c.composeProject ? (
          <span className="font-mono text-[10px] truncate max-w-[140px] block" title={c.composeProject}>
            {c.composeProject}
          </span>
        ) : (
          <span className="text-muted-foreground/60 text-[11px]">—</span>
        )}
      </td>
    </tr>
  );
}

function Note({ tone, icon, children }: { tone: "amber" | "muted"; icon: ReactNode; children: ReactNode }) {
  return (
    <div className={cn("flex items-start gap-1.5 text-[11px]", tone === "amber" ? "text-amber-500" : "text-muted-foreground")}>
      <span className="mt-px shrink-0">{icon}</span>
      <span>{children}</span>
    </div>
  );
}
