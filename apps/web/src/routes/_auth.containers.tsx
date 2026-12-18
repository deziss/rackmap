import { useState, type ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Container, Loader2, RefreshCw, RotateCcw, Search, ShieldAlert, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PaginationBar } from "@/components/pagination-bar";
import { useDebounce } from "@/hooks/use-debounce";
import { relativeTime } from "@/components/patches/patch-bits";
import { ContainerStateBadge, HealthBadge, RuntimeIcon } from "@/components/containers/containers-tab";
import {
  containerKeys,
  fetchContainerList,
  fetchContainerSummary,
  scanFleetContainers,
  scanServerContainers,
  type ContainerListParams,
} from "@/lib/containers-api";

export const Route = createFileRoute("/_auth/containers")({
  component: ContainersPage,
});

const SORT_KEYS = ["name", "image", "state", "restarts"] as const;
type SortKey = (typeof SORT_KEYS)[number];

const COLUMNS: { key: string; label: string; align?: "right"; sortable?: boolean }[] = [
  { key: "name", label: "Container", sortable: true },
  { key: "image", label: "Image", sortable: true },
  { key: "hostname", label: "Server" },
  { key: "state", label: "State", sortable: true },
  { key: "health", label: "Health" },
  { key: "restarts", label: "Restarts", align: "right", sortable: true },
  { key: "ports", label: "Ports" },
  { key: "project", label: "Project" },
  { key: "scannedAt", label: "Scanned" },
];

function ContainersPage() {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const q = useDebounce(search, 300);
  const [restartedOnly, setRestartedOnly] = useState(false);
  const [state, setState] = useState<string>("all");
  const [runtime, setRuntime] = useState<string>("all");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(50);
  const [sortBy, setSortBy] = useState<string | undefined>(undefined);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [scanning, setScanning] = useState<Set<number>>(new Set());

  const summary = useQuery({
    queryKey: containerKeys.summary,
    queryFn: fetchContainerSummary,
    refetchInterval: 60_000,
  });

  const params: ContainerListParams = {
    page,
    limit,
    sortBy,
    sortDir: sortBy ? sortDir : undefined,
    q: q || undefined,
    restartedOnly,
    state: state === "all" ? undefined : state,
    runtime: runtime === "all" ? undefined : (runtime as ContainerListParams["runtime"]),
  };
  const list = useQuery({
    queryKey: containerKeys.list(params),
    queryFn: () => fetchContainerList(params),
    refetchInterval: scanning.size > 0 ? 3_000 : 60_000,
  });
  const items = list.data?.items ?? [];

  const scanAll = useMutation({
    mutationFn: () => scanFleetContainers(),
    onSuccess: (res) => {
      toast.success(res.queued > 0 ? `Queued ${res.queued} scan${res.queued === 1 ? "" : "s"}` : "Every server is already being scanned");
      qc.invalidateQueries({ queryKey: containerKeys.all });
    },
    onError: (e: Error) => toast.error(`Could not start the scan: ${e.message}`),
  });

  const scanOne = useMutation({
    mutationFn: (serverId: number) => scanServerContainers(serverId),
    onMutate: (serverId) => setScanning((s) => new Set(s).add(serverId)),
    onSuccess: (inv, serverId) => {
      const host = items.find((i) => i.serverId === serverId)?.server.hostname ?? "Server";
      if (inv.containerCount > 0) toast.success(`${host}: ${inv.containerCount} container${inv.containerCount === 1 ? "" : "s"} (${inv.runningCount} running)`);
      else if (inv.reason) toast.warning(`${host}: ${inv.reasonDetail || inv.reason}`, { duration: 10_000 });
      else toast.info(`${host}: no containers.`);
      qc.setQueryData(containerKeys.server(serverId), inv);
    },
    onError: (e: Error) => toast.error(`Scan failed: ${e.message}`, { duration: 10_000 }),
    onSettled: (_res, _err, serverId) => {
      setScanning((s) => {
        const next = new Set(s);
        next.delete(serverId);
        return next;
      });
      qc.invalidateQueries({ queryKey: containerKeys.all });
      qc.invalidateQueries({ queryKey: containerKeys.server(serverId) });
    },
  });

  const handleSort = (key: string) => {
    if (!SORT_KEYS.includes(key as SortKey)) return;
    if (sortBy === key) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else {
      setSortBy(key);
      setSortDir(key === "restarts" ? "desc" : "asc");
    }
    setPage(1);
  };

  const s = summary.data;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Container className="h-5 w-5 text-primary" /> Containers
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            What runs on each server, according to its own container runtime. Read-only — RackMap never touches a container lifecycle.
            {s?.lastScannedAt && <> Last discovery {relativeTime(s.lastScannedAt)}.</>}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="gap-2"
          disabled={scanAll.isPending}
          onClick={() => scanAll.mutate()}
        >
          <RefreshCw className={`h-4 w-4 ${scanAll.isPending ? "animate-spin" : ""}`} />
          {scanAll.isPending ? "Queuing…" : "Discover all"}
        </Button>
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Tile
            icon={<Container className="h-4 w-4 text-primary" />}
            label="Containers stored"
            value={s ? s.totalContainers : null}
            sub={s ? `${s.runningContainers} running · ${s.scannedServers}/${s.totalServers} servers scanned` : undefined}
          />
          <Tile
            icon={<AlertTriangle className="h-4 w-4 text-amber-400" />}
            label="Restart-flagged"
            value={s ? s.restartFlagged : null}
            sub="Containers whose runtime reported restarts"
            active={restartedOnly}
            onClick={() => {
              setRestartedOnly((v) => !v);
              setPage(1);
            }}
          />
          <Tile
            icon={<ShieldAlert className="h-4 w-4 text-destructive" />}
            label="Unhealthy"
            value={s ? s.unhealthyContainers : null}
            sub="Health checks reporting unhealthy"
          />
          <Tile
            icon={<XCircle className="h-4 w-4 text-muted-foreground" />}
            label="Never scanned"
            value={s ? s.neverScanned : null}
            sub="Servers with no stored inventory yet"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-80">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
            <Input
              placeholder="Search name, image or compose project…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className="h-8 pl-8 pr-2 text-xs"
            />
          </div>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
            <input
              type="checkbox"
              className="accent-primary"
              checked={restartedOnly}
              onChange={(e) => {
                setRestartedOnly(e.target.checked);
                setPage(1);
              }}
            />
            Restarts only
          </label>
          <Select
            value={state}
            onValueChange={(v) => {
              setState(v);
              setPage(1);
            }}
          >
            <SelectTrigger className="h-8 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All states</SelectItem>
              <SelectItem value="running">running</SelectItem>
              <SelectItem value="exited">exited</SelectItem>
              <SelectItem value="created">created</SelectItem>
              <SelectItem value="paused">paused</SelectItem>
              <SelectItem value="dead">dead</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={runtime}
            onValueChange={(v) => {
              setRuntime(v);
              setPage(1);
            }}
          >
            <SelectTrigger className="h-8 w-32 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All runtimes</SelectItem>
              <SelectItem value="docker">docker</SelectItem>
              <SelectItem value="podman">podman</SelectItem>
              <SelectItem value="cri">cri (crictl)</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/8 bg-white/3">
                {COLUMNS.map((col) => (
                  <th
                    key={col.key}
                    className={`px-3 py-2.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider transition-colors ${
                      col.sortable ? "cursor-pointer hover:bg-white/5" : ""
                    } ${col.align === "right" ? "text-right" : "text-left"}`}
                    onClick={() => col.sortable && handleSort(col.key)}
                  >
                    <div className={`flex items-center gap-1 ${col.align === "right" ? "justify-end" : ""}`}>
                      {col.label}
                      {sortBy === col.key && <span className="text-[10px]">{sortDir === "asc" ? "▲" : "▼"}</span>}
                    </div>
                  </th>
                ))}
                <th className="px-3 py-2.5 text-right text-xs font-semibold text-muted-foreground uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody>
              {list.isLoading &&
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i} className="border-b border-white/5">
                    {Array.from({ length: COLUMNS.length + 1 }).map((__, j) => (
                      <td key={j} className="px-3 py-3">
                        <Skeleton className="h-4 w-full" />
                      </td>
                    ))}
                  </tr>
                ))}
              {!list.isLoading && items.length === 0 && (
                <tr>
                  <td colSpan={COLUMNS.length + 1} className="px-3 py-12 text-center text-muted-foreground text-sm">
                    {list.isError
                      ? (list.error as Error).message
                      : s && s.neverScanned === s.totalServers
                        ? "No container inventory stored yet — run Discover on a server (or Discover all) to read its container runtime over SSH."
                        : "No containers match these filters."}
                  </td>
                </tr>
              )}
              {items.map((row) => {
                const rowScanning = scanning.has(row.serverId);
                return (
                  <tr key={row.id} className="border-b border-white/5 last:border-0 hover:bg-white/4 align-top">
                    <td className="px-3 py-2.5">
                      <div className="font-mono text-xs truncate max-w-[220px]" title={row.name}>
                        {row.name}
                      </div>
                      <div className="text-[11px] text-muted-foreground font-mono">{row.containerId}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-mono text-xs truncate max-w-[280px]" title={row.image}>
                        {row.image}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <Link
                        to="/servers/$serverId"
                        params={{ serverId: String(row.server.id) }}
                        className="font-mono font-medium hover:underline text-sm"
                      >
                        {row.server.hostname}
                      </Link>
                      <div className="text-[11px] text-muted-foreground">
                        {row.server.ip}
                        {row.server.environment ? ` · ${row.server.environment}` : ""}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <ContainerStateBadge state={row.state} />
                      {row.status && (
                        <div className="mt-0.5 text-[10px] text-muted-foreground truncate max-w-[160px]" title={row.status}>
                          {row.status}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <HealthBadge health={row.health} />
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {row.restarts === null ? (
                        <span className="text-muted-foreground/60 text-xs">—</span>
                      ) : row.restarts > 0 ? (
                        <span className="inline-flex items-center gap-1 font-mono text-xs text-amber-400 font-semibold" title={`${row.restarts} restart${row.restarts === 1 ? "" : "s"} since creation`}>
                          <AlertTriangle className="h-3 w-3" />
                          {row.restarts}
                        </span>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">0</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      {row.ports.length === 0 ? (
                        <span className="text-muted-foreground/60 text-xs">—</span>
                      ) : (
                        <div className="space-y-0.5">
                          <div className="font-mono text-[10px] truncate max-w-[180px]" title={row.ports.join(", ")}>
                            {row.ports[0]}
                          </div>
                          {row.ports.length > 1 && <div className="text-[10px] text-muted-foreground">+{row.ports.length - 1} more</div>}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-mono text-[10px] truncate max-w-[140px]" title={row.composeProject ?? undefined}>
                        {row.composeProject ?? "—"}
                      </div>
                      <div className="mt-0.5">
                        <RuntimeIcon runtime={row.runtime} />
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap" title={row.scannedAt}>
                      {relativeTime(row.scannedAt)}
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs gap-1"
                        disabled={rowScanning || scanAll.isPending}
                        onClick={() => scanOne.mutate(row.serverId)}
                        title={`Re-discover containers on ${row.server.hostname}`}
                      >
                        {rowScanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                        Scan
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {list.data && list.data.total > 0 && (
          <PaginationBar
            page={page}
            totalPages={list.data.totalPages}
            totalItems={list.data.total}
            pageSize={limit}
            onPageChange={(n: number) => setPage(n)}
            onPageSizeChange={(n: number) => {
              setLimit(n);
              setPage(1);
            }}
            pageSizeOptions={[25, 50, 100, 250]}
          />
        )}

        <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
          <RotateCcw className="h-3 w-3" />
          Inventory is the runtime&apos;s own current state as of the last discovery; it does not include containers that were removed in between.
        </p>
      </div>
    </div>
  );
}

function Tile({
  icon,
  label,
  value,
  sub,
  active,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value: number | null;
  sub?: string;
  active?: boolean;
  onClick?: () => void;
}) {
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      onClick={onClick}
      className={`text-left rounded-xl border bg-card/60 backdrop-blur-md p-4 transition-colors ${
        active ? "border-primary/50 ring-1 ring-primary/30" : "border-white/10"
      } ${onClick ? "hover:bg-white/5 cursor-pointer" : ""}`}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-2xl font-bold tabular-nums">{value === null ? <Skeleton className="h-7 w-12" /> : value}</div>
      {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
    </Comp>
  );
}
