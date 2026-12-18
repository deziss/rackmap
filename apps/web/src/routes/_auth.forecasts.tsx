import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { FORECAST_OUTCOME_LABELS, type ForecastOutcome } from "@inv/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { TrendingUp } from "lucide-react";
import { forecastKeys, fetchForecasts } from "@/lib/forecasts-api";
import { ForecastRow, useForecastPermissions } from "@/components/forecasts/forecast-ui";

export const Route = createFileRoute("/_auth/forecasts")({
  component: ForecastsPage,
});

const REFRESH_MS = 120_000;

/** Look-ahead for the "needing attention" preset. A policy knob, not a measurement. */
const ACTIONABLE_DAYS = 30;

/**
 * Capacity forecasts: when each volume is projected to fill, and which hosts are
 * outside their own load baseline.
 *
 * This page's central design decision is that it shows its own limits. The
 * roadmap's warning for this feature is that "a forecast over 7 days of data is
 * not a 90-day forecast", so the header quotes the retention the install actually
 * has (measured from the oldest stored sample, not the configured ceiling) and
 * every row carries the API's own caveat sentence. A row cannot render as a
 * confident number unless the data supports one; the outcomes that are not
 * predictions — insufficient data, not growing, shrinking, too noisy to say — are
 * each shown as themselves, because "we have no idea" and "it is not filling"
 * lead to different actions and a dash would conflate them.
 */
function ForecastsPage() {
  const perms = useForecastPermissions();
  const [kind, setKind] = useState<"all" | "disk" | "cpu">("all");
  const [outcome, setOutcome] = useState<"actionable" | "all" | ForecastOutcome>("actionable");

  const params = {
    ...(kind === "all" ? {} : { kind }),
    ...(outcome === "actionable" || outcome === "all" ? {} : { outcome }),
    limit: 500,
  };
  const q = useQuery({
    queryKey: forecastKeys.list(params),
    queryFn: () => fetchForecasts(params),
    enabled: perms.canRead,
    refetchInterval: REFRESH_MS,
  });

  if (!perms.canRead) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold flex items-center gap-2">
          <TrendingUp className="h-5 w-5 text-primary" /> Forecasts
        </h1>
        <p className="text-sm text-muted-foreground mt-2">
          You do not have permission to read forecasts (forecast:read).
        </p>
      </div>
    );
  }

  /*
   * "Needing attention" is narrowed in the client rather than with the API's
   * `within` parameter, because `within` filters on daysRemaining <= N and an
   * abnormal LOAD row has no daysRemaining at all — there is nothing to count down
   * to. Using it here would have hidden every abnormal-load host from the one view
   * whose copy promises to show them. Sorting is unchanged: the API already returns
   * projections ascending with the un-numbered rows last.
   */
  const all = q.data?.forecasts ?? [];
  const rows =
    outcome === "actionable"
      ? all.filter((f) => (f.kind === "cpu" ? f.outcome === "abnormal" : f.outcome === "projection" && f.daysRemaining !== null && f.daysRemaining <= ACTIONABLE_DAYS))
      : all;
  const ret = q.data?.retention;
  const actionable = rows.filter((f) => f.outcome === "projection" || f.outcome === "abnormal");

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <TrendingUp className="h-5 w-5 text-primary" /> Forecasts
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Disk-full projections and load baselines, fitted from the samples this install already keeps.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Select value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
            <SelectTrigger className="h-8 w-32 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Disk + load</SelectItem>
              <SelectItem value="disk">Disk only</SelectItem>
              <SelectItem value="cpu">Load only</SelectItem>
            </SelectContent>
          </Select>
          <Select value={outcome} onValueChange={(v) => setOutcome(v as typeof outcome)}>
            <SelectTrigger className="h-8 w-44 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="actionable">Needing attention (&le;30d)</SelectItem>
              <SelectItem value="all">Every outcome</SelectItem>
              {(Object.keys(FORECAST_OUTCOME_LABELS) as ForecastOutcome[]).map((o) => (
                <SelectItem key={o} value={o}>
                  {FORECAST_OUTCOME_LABELS[o]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        {/* Retention header: measured history, not the configured ceiling. A
            three-day-old install keeps 14 days in principle and 3 in practice, and
            the honest sentence has to be on the page before any number on it. */}
        {ret && (
          <div className="rounded-xl border border-white/10 bg-card/60 px-4 py-3 text-xs text-muted-foreground space-y-1">
            <p>
              <strong className="text-foreground">What this install can support.</strong>{" "}
              {ret.disk.rows === 0
                ? "No disk samples stored yet."
                : `Oldest retained disk sample: ${new Date(ret.disk.oldest!).toLocaleDateString()} (${ret.disk.servers} server${ret.disk.servers === 1 ? "" : "s"}, ${ret.disk.rows} rows).`}{" "}
              Retention is set to {ret.configured.retentionDays} days, and a projection is advertised as
              full-horizon only from {ret.configured.minHistoryDays} days of history onwards.
            </p>
            <p>
              That is a ceiling on the horizon, not a forecast window: a number computed here is extrapolation from
              at most {ret.configured.retentionDays} days of samples, and rows below the minimum say so in place of a
              number. Status history ({ret.configured.statusRetentionDays} days) cannot substitute for this — it
              stores availability and latency, not disk or CPU.
            </p>
            {ret.configured.sampleSourceActive === false && (
              <p className="text-amber-300">
                No new samples are being collected: the metrics alert sweep that records them is disabled
                (METRICS_ALERT_ENABLED=false). Existing forecasts will decay to &ldquo;insufficient data&rdquo;.
              </p>
            )}
          </div>
        )}

        {q.isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full rounded-lg" />
            ))}
          </div>
        ) : q.error ? (
          <p className="text-sm text-red-400">{(q.error as Error).message}</p>
        ) : rows.length === 0 ? (
          <div className="rounded-xl border border-white/10 bg-card/60 px-6 py-12 text-center text-sm text-muted-foreground">
            {outcome === "actionable"
              ? `Nothing is projected to fill inside ${ACTIONABLE_DAYS} days and no host is outside its load baseline. Switch to \u201cEvery outcome\u201d to see the volumes that were measured but did not produce a projection.`
              : "No forecasts yet. Samples are recorded by the metrics sweep; a volume needs history before it can be projected."}
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded-md bg-amber-500/15 px-2 py-1 text-amber-300">
                {actionable.length} actionable
              </span>
              <span className="text-muted-foreground">
                {rows.length} row{rows.length === 1 ? "" : "s"} shown, sorted by days remaining
              </span>
            </div>
            <div className="space-y-2">
              {rows.map((f) => (
                <ForecastRow key={`${f.kind}:${f.serverId}:${f.targetKey}`} f={f} />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
