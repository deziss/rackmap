import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Loader2, RefreshCw, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { ApiError } from "@/lib/api";
import { forecastKeys, fetchServerForecasts, recalculateForecasts } from "@/lib/forecasts-api";
import { ForecastRow, forecastAge, useForecastPermissions } from "./forecast-ui";

/**
 * Per-host forecast tab on the server detail page.
 *
 * Shown even when the host is unreachable, which is the point: the projection is
 * derived from rows already in the database, so "how long until this fills" keeps
 * working during the outage that made it interesting. A separate "Live Metrics"
 * read cannot answer that question because it needs SSH to succeed.
 */
export function ServerForecastTab({ serverId }: { serverId: number }) {
  const perms = useForecastPermissions();
  const qc = useQueryClient();

  const q = useQuery({
    queryKey: forecastKeys.server(serverId),
    queryFn: () => fetchServerForecasts(serverId),
    enabled: perms.canRead,
    refetchInterval: 120_000,
  });

  const recalc = useMutation({
    mutationFn: () => recalculateForecasts(serverId),
    onSuccess: (res) => {
      toast.success(`Recomputed ${res.computed} forecast${res.computed === 1 ? "" : "s"}`);
      qc.invalidateQueries({ queryKey: forecastKeys.all });
    },
    onError: (e: Error) =>
      // Surfaced verbatim: a host that could not be sampled must not look like a
      // successful recalculation.
      toast.error(e.message || "Recalculation failed", { duration: 8000 }),
  });

  if (!perms.canRead) {
    return <p className="text-sm text-muted-foreground">You do not have permission to read forecasts (forecast:read).</p>;
  }

  const rows = q.data?.forecasts ?? [];
  const disks = rows.filter((f) => f.kind === "disk");
  const loads = rows.filter((f) => f.kind === "cpu");
  const computedAt = rows[0]?.computedAt ?? null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground max-w-2xl">
          Fitted from the disk and load samples this install retains. Projections say how long a volume has at its
          measured rate; anything the data cannot support is labelled instead of numbered. Computed {forecastAge(computedAt)}.
        </p>
        {perms.canManage && (
          <Button size="sm" variant="outline" className="gap-1.5 text-xs" onClick={() => recalc.mutate()} disabled={recalc.isPending}>
            {recalc.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Sample and recompute now
          </Button>
        )}
      </div>

      {q.isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      ) : q.error ? (
        <p className="text-sm text-red-400">{(q.error as Error).message}</p>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-white/10 bg-card/60 px-6 py-10 text-center text-sm text-muted-foreground">
          <TrendingUp className="mx-auto mb-2 h-5 w-5 text-muted-foreground/60" />
          No forecast for this host yet. Samples are recorded by the metrics sweep every{" "}
          <code className="rounded bg-white/5 px-1">FORECAST_SAMPLE_INTERVAL_MS</code>; a volume needs at least 3 days of
          history before a slope is fitted at all.
        </div>
      ) : (
        <>
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Disk projections ({disks.length})
            </h3>
            {disks.length === 0 ? (
              <p className="text-xs text-muted-foreground">No mountpoint has enough retained history to be projected.</p>
            ) : (
              disks.map((f) => <ForecastRow key={f.targetKey} f={f} showServer={false} />)
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Load baseline</h3>
            {loads.map((f) => (
              <ForecastRow key="load" f={f} showServer={false} />
            ))}
          </section>

        </>
      )}

      {/* Outside the loading/empty branches on purpose: a failed recompute must be
          reported whether or not rows were rendered, since in both cases the
          operator needs to know what they are looking at is the previous run. */}
      {recalc.isError && (
        <p className="text-xs text-red-400">
          Last recalculation failed: {(recalc.error as ApiError)?.message ?? "unknown error"}. The rows above are from the
          previous run.
        </p>
      )}
    </div>
  );
}
