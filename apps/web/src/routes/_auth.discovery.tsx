import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Radar, Play, Ban, X, ShieldAlert } from "lucide-react";
import type { DiscoveryResultDto, DiscoveryScanDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ApiError } from "@/lib/api";
import { fetchMe, systemKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import {
  cancelDiscoveryScan,
  discoveryKeys,
  fetchDiscoveryLimits,
  fetchDiscoveryResults,
  fetchDiscoveryScan,
  fetchDiscoveryScans,
  fetchIgnoredAddresses,
  ignoreDiscoveryResults,
  promoteDiscoveryResults,
  removeIgnoredAddress,
  startDiscoveryScan,
} from "@/lib/discovery-api";

export const Route = createFileRoute("/_auth/discovery")({
  component: DiscoveryPage,
});

/** Live scans are polled; finished ones are not. 2s feels live and is one small
 * query per scan, not a websocket, because a scan ends in seconds-to-minutes. */
const POLL_MS = 2_000;
const LIVE = new Set(["queued", "running"]);

/**
 * Fleet onboarding: scan a range, then decide what becomes inventory.
 *
 * The page is deliberately built around three separate questions, because
 * conflating them is how an onboarding tool ends up with 400 wrong servers in it:
 *
 *  1. WHAT WILL BE TOUCHED — the range, the port list, and this install's actual
 *     ceilings and allowlist, all shown before a scan can start. A connect scan
 *     is visible to the customer's firewall and IDS, so this is said out loud
 *     rather than implied; and the form refuses locally what the server would
 *     refuse anyway, instead of showing a mysterious error afterwards.
 *  2. WHAT ANSWERED — a triage table where "already in inventory" sits next to the
 *     address, so a host that someone added months ago is visible at decision
 *     time, not discovered afterwards as a duplicate.
 *  3. WHAT BECOMES INVENTORY — promotion is an explicit action on selected rows,
 *     and it creates a server with NO credential. Reachability is not a login.
 *     "Ignore" is not a filter on this page either: it is a durable per-(address,
 *     port) suppression that keeps the row out of every FUTURE scan's triage,
 *     which is why the ignore set is listed and removable here.
 */
function DiscoveryPage() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  const canScan = !!can["discovery.scan"];
  const canPromote = !!can["discovery.promote"];

  const limits = useQuery({ queryKey: discoveryKeys.limits, queryFn: fetchDiscoveryLimits });
  const scans = useQuery({ queryKey: discoveryKeys.scans, queryFn: fetchDiscoveryScans });

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const active = selectedId ?? scans.data?.items[0]?.id ?? null;
  const activeScan = scans.data?.items.find((s) => s.id === active) ?? null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Radar className="h-5 w-5 text-primary" /> Discovery
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            TCP connect scan of one range, then human triage into inventory.
          </p>
        </div>
        {limits.data && !limits.data.enabled && (
          <Badge className="bg-amber-500/15 text-amber-300">Disabled (DISCOVERY_ENABLED=false)</Badge>
        )}
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        {!canScan ? (
          <p className="text-sm text-muted-foreground">
            Subnet discovery is admin-only (discovery:scan). A scan sends real packets to the network, so it is not
            delegated by role.
          </p>
        ) : (
          <StartCard limits={limits.data} onStarted={(id) => setSelectedId(id)} />
        )}
        <LimitsNote limits={limits.data} />

        <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
          <ScanList
            scans={scans.data?.items ?? []}
            loading={scans.isLoading}
            active={active}
            onSelect={setSelectedId}
            canScan={canScan}
          />
          {active ? <ResultsPanel scanId={active} scan={activeScan} canPromote={canPromote} /> : null}
        </div>

        <IgnoredTable canIgnore={canScan} />
      </div>
    </div>
  );
}

/** The ceiling the server will actually enforce, plus the posture that decides
 * which ranges are refused. Without this, an operator's first experience is a
 * rejection they cannot predict. */
function LimitsNote({ limits }: { limits?: import("@inv/shared").DiscoveryLimitsDto }) {
  if (!limits) return null;
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 px-4 py-3 text-xs text-muted-foreground space-y-1">
      <p>
        <strong className="text-foreground">What this install will scan.</strong> Up to{" "}
        {limits.maxScanAddresses.toLocaleString()} addresses per scan (addresses &times; ports = probes),{" "}
        {limits.maxProbesPerSecond}/s at concurrency {limits.maxConcurrency}, {limits.probeTimeoutMs} ms per connect,{" "}
        {limits.maxPortsPerScan} ports max. Address-level{limits.reverseDns ? " reverse DNS is on" : " reverse DNS is off"}.
      </p>
      <p>
        {limits.allowedCidrs.length === 0
          ? "No allowlist is configured, so ONLY private ranges (RFC1918 / ULA) are scannable — public addresses are refused. Link-local and cloud metadata addresses (169.254.169.254, fd00:ec2::254) are refused even if an allowlist names them."
          : `Allowlisted ranges: ${limits.allowedCidrs.join(", ")}. With an allowlist configured, only those ranges are scannable.`}
      </p>
      <p className="text-amber-300/80">
        This is an active scan: a firewall, IDS or cloud security group on the path will see and may log it.
      </p>
    </div>
  );
}

function StartCard({ limits, onStarted }: { limits?: import("@inv/shared").DiscoveryLimitsDto; onStarted: (id: number) => void }) {
  const qc = useQueryClient();
  const [cidr, setCidr] = useState("");
  const [ports, setPorts] = useState("22");

  const parsedPorts = useMemo(
    () =>
      ports
        .split(",")
        .map((p) => Number(p.trim()))
        .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535),
    [ports],
  );

  // Local estimate only — the server is the authority. It exists so the form can
  // warn before the click, not so the UI can skip the check.
  const hostBits = cidr.includes("/") ? Number(cidr.split("/")[1]) : NaN;
  const sizeOk = Number.isFinite(hostBits);
  const est = sizeOk ? 2 ** Math.max(0, (cidr.includes(":") ? 128 : 32) - hostBits) : null;
  const overCeiling = est !== null && limits !== undefined && est * Math.max(1, parsedPorts.length) > limits.maxScanAddresses * Math.max(1, parsedPorts.length);

  const start = useMutation({
    mutationFn: () => startDiscoveryScan({ cidr: cidr.trim(), ports: parsedPorts.length ? parsedPorts : [22] }),
    onSuccess: (res) => {
      setCidr("");
      onStarted(res.scanId);
      void qc.invalidateQueries({ queryKey: discoveryKeys.scans });
    },
  });

  return (
    <div className="rounded-xl border border-white/10 bg-card/60 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1 space-y-1">
          <Label htmlFor="cidr">Range (CIDR)</Label>
          <Input
            id="cidr"
            placeholder="10.0.5.0/24"
            value={cidr}
            onChange={(e) => setCidr(e.target.value)}
            className="font-mono"
          />
        </div>
        <div className="min-w-40 space-y-1">
          <Label htmlFor="ports">Ports</Label>
          <Input id="ports" placeholder="22" value={ports} onChange={(e) => setPorts(e.target.value)} className="font-mono" />
        </div>
        <Button onClick={() => start.mutate()} disabled={!cidr.includes("/") || start.isPending || !!overCeiling}>
          <Play className="h-4 w-4 mr-1" /> {start.isPending ? "Starting…" : "Start scan"}
        </Button>
      </div>
      <div className="mt-2 text-xs text-muted-foreground">
        {est !== null && (
          <span>
            ≈{est.toLocaleString()} addresses &times; {Math.max(1, parsedPorts.length)} port
            {Math.max(1, parsedPorts.length) === 1 ? "" : "s"} = {(est * Math.max(1, parsedPorts.length)).toLocaleString()}{" "}
            probes.
            {overCeiling && (
              <span className="text-amber-300">
                {" "}
                Over this install's ceiling ({limits?.maxScanAddresses.toLocaleString()} addresses); a /
                {ceilPrefix(est, limits?.maxScanAddresses ?? 0)} or smaller is needed.
              </span>
            )}
          </span>
        )}
        {start.error ? (
          <p className="text-red-400 mt-1 flex items-start gap-1">
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
            {(start.error as ApiError).message}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Largest prefix (= biggest range) that still fits `max` addresses, for the
 * error message. Counts UP from /32 (or /128) because bigger ranges are smaller
 * prefix numbers. */
function ceilPrefix(estimated: number, max: number): number {
  if (max <= 0 || estimated <= max) return 0;
  const ratio = Math.ceil(estimated / Math.max(1, max));
  return Math.ceil(Math.log2(ratio)) + (estimated >= 2 ** 32 ? 96 : 0);
}

function ScanList({
  scans,
  loading,
  active,
  onSelect,
  canScan,
}: {
  scans: DiscoveryScanDto[];
  loading: boolean;
  active: number | null;
  onSelect: (id: number) => void;
  canScan: boolean;
}) {
  const qc = useQueryClient();
  const cancel = useMutation({
    mutationFn: (id: number) => cancelDiscoveryScan(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: discoveryKeys.scans }),
  });
  const hasLive = scans.some((s) => LIVE.has(s.status));

  const all = useQuery({
    queryKey: discoveryKeys.scans,
    queryFn: fetchDiscoveryScans,
    // Only poll while something is actually running. A finished scan is history.
    refetchInterval: hasLive ? POLL_MS : false,
  });
  const items = all.data?.items ?? scans;

  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold text-foreground">Scans</h2>
      {loading || (all.isLoading && !all.data) ? <Skeleton className="h-24 w-full rounded-lg" /> : null}
      {items.length === 0 && !loading ? (
        <p className="text-xs text-muted-foreground">No scans yet. The list stays empty until you start one.</p>
      ) : null}
      {items.map((s) => {
        const pct = s.totalProbes > 0 ? Math.round((s.probesDone / s.totalProbes) * 100) : 0;
        return (
          <button
            key={s.id}
            onClick={() => onSelect(s.id)}
            className={cn(
              "w-full rounded-lg border border-white/10 bg-card/60 p-3 text-left hover:border-white/20",
              active === s.id && "border-primary/50",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-sm text-foreground">{s.cidr}</span>
              <StatusBadge status={s.status} />
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              ports {s.ports.join(", ")} · {s.reachableCount} reachable of {s.totalProbes.toLocaleString()} probes
            </div>
            {LIVE.has(s.status) && (
              <>
                <div className="mt-2 h-1 w-full rounded bg-white/10">
                  <div className="h-1 rounded bg-primary transition-all" style={{ width: `${pct}%` }} />
                </div>
                {canScan && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-1 h-6 px-2 text-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      cancel.mutate(s.id);
                    }}
                  >
                    <Ban className="h-3 w-3 mr-1" /> Cancel
                  </Button>
                )}
              </>
            )}
            {s.error ? <p className="mt-1 text-xs text-red-400">{s.error}</p> : null}
          </button>
        );
      })}
    </div>
  );
}

function StatusBadge({ status }: { status: DiscoveryScanDto["status"] }) {
  const styles: Record<DiscoveryScanDto["status"], string> = {
    queued: "bg-white/10 text-muted-foreground",
    running: "bg-sky-500/15 text-sky-300",
    completed: "bg-emerald-500/15 text-emerald-300",
    cancelled: "bg-amber-500/15 text-amber-300",
    timeout: "bg-amber-500/15 text-amber-300",
    failed: "bg-red-500/15 text-red-300",
  };
  return <span className={cn("rounded px-1.5 py-0.5 text-[11px]", styles[status])}>{status}</span>;
}

function ResultsPanel({ scanId, scan, canPromote }: { scanId: number; scan: DiscoveryScanDto | null; canPromote: boolean }) {
  const qc = useQueryClient();
  const [reachableOnly, setReachableOnly] = useState(true);
  const [state, setState] = useState<"all" | "new" | "promoted" | "ignored">("new");
  const [picked, setPicked] = useState<Set<number>>(new Set());

  const live = LIVE.has(scan?.status ?? "");
  const results = useQuery({
    queryKey: discoveryKeys.results(scanId, reachableOnly),
    queryFn: () =>
      fetchDiscoveryResults(scanId, {
        reachableOnly,
        ...(state === "all" ? {} : { promotionState: state }),
        limit: 500,
      }),
    refetchInterval: live ? POLL_MS : false,
  });

  const promote = useMutation({
    mutationFn: (ids: number[]) => promoteDiscoveryResults({ resultIds: ids }),
    onSuccess: (res) => {
      setPicked(new Set());
      void qc.invalidateQueries({ queryKey: discoveryKeys.results(scanId) });
      void qc.invalidateQueries({ queryKey: ["servers"] });
      window.alert(
        `Created ${res.created.length} server${res.created.length === 1 ? "" : "s"} with no credential.` +
          (res.skipped.length ? `\nSkipped ${res.skipped.length}: ${res.skipped[0]?.reason}` : ""),
      );
    },
  });
  const ignore = useMutation({
    mutationFn: (ids: number[]) => ignoreDiscoveryResults(ids, "ignored from discovery triage"),
    onSuccess: () => {
      setPicked(new Set());
      void qc.invalidateQueries({ queryKey: discoveryKeys.results(scanId) });
      void qc.invalidateQueries({ queryKey: discoveryKeys.ignored });
    },
  });

  const rows = results.data?.items ?? [];
  const ids = [...picked];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-foreground">
          Results <span className="font-mono text-muted-foreground">#{scanId}</span>
        </h2>
        <Select value={state} onValueChange={(v) => setState(v as typeof state)}>
          <SelectTrigger className="h-7 w-36 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Every state</SelectItem>
            <SelectItem value="new">Not in inventory</SelectItem>
            <SelectItem value="promoted">Promoted</SelectItem>
            <SelectItem value="ignored">Ignored</SelectItem>
          </SelectContent>
        </Select>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={reachableOnly} onCheckedChange={(v) => setReachableOnly(v === true)} />
          reachable only
        </label>
        {canPromote && (
          <>
            <Button size="sm" className="h-7 text-xs" disabled={ids.length === 0 || promote.isPending} onClick={() => promote.mutate(ids)}>
              Promote {ids.length || ""}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={ids.length === 0 || ignore.isPending} onClick={() => ignore.mutate(ids)}>
              Ignore {ids.length || ""}
            </Button>
          </>
        )}
      </div>

      {promote.error || ignore.error ? (
        <p className="text-xs text-red-400">{((promote.error ?? ignore.error) as Error).message}</p>
      ) : null}

      {results.isLoading ? (
        <Skeleton className="h-40 w-full rounded-lg" />
      ) : rows.length === 0 ? (
        <p className="rounded-lg border border-white/10 bg-card/60 px-4 py-8 text-center text-xs text-muted-foreground">
          Nothing matches this filter.{state === "new" ? " Hosts already in inventory are grouped under “Not in inventory” only when they are absent." : ""}
        </p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-white/10">
          <table className="w-full text-xs">
            <thead className="bg-white/5 text-muted-foreground">
              <tr>
                <th className="w-8" />
                <th className="px-3 py-2 text-left font-medium">Address</th>
                <th className="px-2 py-2 text-left font-medium">Port</th>
                <th className="px-2 py-2 text-left font-medium">Latency</th>
                <th className="px-2 py-2 text-left font-medium">Banner / DNS</th>
                <th className="px-2 py-2 text-left font-medium">Inventory</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <ResultRow key={r.id} r={r} picked={picked.has(r.id)} onPick={(v) => setPicked(pick(picked, r.id, v))} canPromote={canPromote} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        A promoted server is created with username <span className="font-mono">root</span> and NO saved password: an
        open port is not evidence a login works. Add credentials on the server page after you have verified them.
      </p>
    </div>
  );
}

const pick = (s: Set<number>, id: number, on: boolean) => {
  const next = new Set(s);
  if (on) next.add(id);
  else next.delete(id);
  return next;
};

function ResultRow({ r, picked, onPick, canPromote }: { r: DiscoveryResultDto; picked: boolean; onPick: (v: boolean) => void; canPromote: boolean }) {
  return (
    <tr className="border-t border-white/5">
      <td className="pl-3">
        {canPromote && r.promotionState === "new" && r.reachable ? (
          <Checkbox checked={picked} onCheckedChange={(v) => onPick(v === true)} aria-label={`select ${r.address}:${r.port}`} />
        ) : null}
      </td>
      <td className="px-3 py-1.5 font-mono text-foreground">{r.address}</td>
      <td className="px-2 py-1.5 font-mono">{r.port}</td>
      <td className="px-2 py-1.5">
        {r.reachable ? (
          <span className="text-emerald-300">{r.latencyMs ?? 0} ms</span>
        ) : (
          <span className="text-muted-foreground">{r.errorCode ?? "closed"}</span>
        )}
      </td>
      <td className="px-2 py-1.5 text-muted-foreground">
        <div className="max-w-64 truncate font-mono" title={r.sshBanner ?? r.reverseDns ?? ""}>
          {r.sshBanner ?? r.reverseDns ?? "—"}
        </div>
      </td>
      <td className="px-2 py-1.5">
        {r.knownServerId ? (
          <span className="text-amber-300">
            known · <span className="text-muted-foreground">{r.knownServerHostname}</span>
          </span>
        ) : r.promotedServerId ? (
          <span className="text-emerald-300">promoted #{r.promotedServerId}</span>
        ) : r.promotionState === "ignored" ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            ignored <X className="h-3 w-3" />
          </span>
        ) : (
          <span className="text-muted-foreground">new</span>
        )}
      </td>
    </tr>
  );
}

function IgnoredTable({ canIgnore }: { canIgnore: boolean }) {
  const qc = useQueryClient();
  const ignored = useQuery({ queryKey: discoveryKeys.ignored, queryFn: fetchIgnoredAddresses, enabled: canIgnore });
  const remove = useMutation({
    mutationFn: (v: { address: string; port: number }) => removeIgnoredAddress(v.address, v.port),
    onSuccess: () => void qc.invalidateQueries({ queryKey: discoveryKeys.ignored }),
  });
  const items = ignored.data?.items ?? [];
  if (!canIgnore || items.length === 0) return null;
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold text-foreground">Ignore set</h2>
      <p className="text-xs text-muted-foreground">
        Suppressed pairs, applied when a result is WRITTEN — so an ignored host stays out of every later scan too, not
        just this view.
      </p>
      <div className="flex flex-wrap gap-2">
        {items.map((i) => (
          <span key={i.id} className="inline-flex items-center gap-2 rounded-md border border-white/10 bg-card/60 px-2 py-1 text-xs">
            <span className="font-mono">
              {i.address}:{i.port}
            </span>
            {i.reason ? <span className="text-muted-foreground">{i.reason}</span> : null}
            <button onClick={() => remove.mutate({ address: i.address, port: i.port })} className="text-muted-foreground hover:text-foreground" aria-label="remove">
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}
