import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FORECAST_OUTCOME_LABELS, type ForecastDto, type ForecastOutcome } from "@inv/shared";
import { cn } from "@/lib/utils";
import { fetchMe, systemKeys } from "@/lib/queries";
import { formatDistanceToNow } from "date-fns";

/**
 * Forecast presentation shared by the Forecasts page and the server detail page.
 *
 * The one rule this file exists to enforce: the non-prediction outcomes are
 * rendered as their own distinct states, with the API's own sentence attached,
 * and NEVER as a number or a dash. "insufficient_data", "flat", "not_filling",
 * "uncertain" and "no_data" are different facts, and an operator who cannot tell
 * "this volume is not growing" apart from "we have no idea" will stop trusting the
 * page — which is the failure mode the roadmap calls out for this feature.
 */

export function useForecastPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return {
    canRead: !!can["forecast.read"],
    /** Gates "recompute now", which opens an SSH session against the host. */
    canManage: !!can["forecast.manage"],
  };
}

/** Tailwind classes per outcome. Deliberately not one grey bucket. */
const OUTCOME_STYLES: Record<ForecastOutcome, string> = {
  projection: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  insufficient_data: "bg-white/5 text-muted-foreground ring-white/10",
  no_data: "bg-white/5 text-muted-foreground ring-white/10",
  flat: "bg-sky-500/10 text-sky-300 ring-sky-500/25",
  not_filling: "bg-sky-500/10 text-sky-300 ring-sky-500/25",
  uncertain: "bg-violet-500/10 text-violet-300 ring-violet-500/25",
  normal: "bg-emerald-500/10 text-emerald-300 ring-emerald-500/25",
  abnormal: "bg-red-500/15 text-red-300 ring-red-500/30",
};

export function ForecastOutcomeBadge({ outcome }: { outcome: ForecastOutcome }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset",
        OUTCOME_STYLES[outcome] ?? OUTCOME_STYLES.insufficient_data,
      )}
    >
      {FORECAST_OUTCOME_LABELS[outcome] ?? outcome}
    </span>
  );
}

/**
 * The days-remaining figure with its uncertainty band, or the honest reason there
 * is no figure. `days` is only ever read from an outcome of `projection`; the
 * caller passes the whole row so a null can never be papered over.
 */
export function ForecastProjection({ f, className }: { f: ForecastDto; className?: string }) {
  if (f.outcome === "projection" && f.daysRemaining !== null) {
    const band = f.daysLo !== null && f.daysHi !== null && f.daysLo !== f.daysHi ? `${f.daysLo}\u2013${f.daysHi}` : null;
    return (
      <span className={cn("tabular-nums", className)}>
        <strong className="text-foreground">{f.daysRemaining}</strong> days
        {band && <span className="text-muted-foreground"> (band {band})</span>}
      </span>
    );
  }
  if (f.kind === "cpu") {
    // Load has no "days until", and inventing one would be the exact number this
    // feature refuses to emit. What is shown instead is the comparison the ticket
    // asks for: typical vs current, with the robust z that produced the flag.
    const typical = f.typicalPerCore ?? "—";
    const current = f.ratePerDay ?? "—";
    const z = f.zScore === null ? "" : ` \u00b7 z ${f.zScore}`;
    return (
      <span className={cn(f.outcome === "abnormal" ? "text-red-300" : "text-foreground", className)}>
        {current}/core vs typical {typical}
        <span className="text-muted-foreground">{z}</span>
      </span>
    );
  }
  return <span className={cn("text-muted-foreground", className)}>no projection</span>;
}

/**
 * Honest-state line, shown under every row. The API's `limitation` sentence is
 * printed as written \u2014 it already names the required days, the days available and
 * the retention this install keeps, which is the information an operator needs in
 * order to decide whether to wait or to raise FORECAST_SAMPLE_RETENTION_DAYS.
 */
export function ForecastCaveat({ f }: { f: ForecastDto }) {
  const parts: string[] = [];
  if (f.limitation) parts.push(f.limitation);
  if (!f.horizonSupported && f.outcome === "projection") {
    parts.push("short-window extrapolation, not a full-horizon forecast");
  }
  if (parts.length === 0) return null;
  return (
    <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground" title={parts.join(" \u2014 ")}>
      {parts.join(" \u2014 ")}
    </p>
  );
}

/** Utilisation bar. Reuses the thresholds the Live Metrics tab already uses. */
export function ForecastUsageBar({ pct }: { pct: number | null }) {
  if (pct === null) return null;
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
      <div
        className={cn("h-full rounded-full", pct > 90 ? "bg-red-500" : pct > 75 ? "bg-yellow-500" : "bg-emerald-500")}
        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
      />
    </div>
  );
}

export function forecastAge(iso: string | null | undefined): string {
  if (!iso) return "never";
  try {
    return formatDistanceToNow(new Date(iso), { addSuffix: true });
  } catch {
    return "\u2014";
  }
}

/** One forecast row: server, target, number-or-honest-state, caveat, evidence. */
export function ForecastRow({ f, showServer = true }: { f: ForecastDto; showServer?: boolean }) {
  return (
    <div className="rounded-lg border border-white/10 bg-card/40 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ForecastOutcomeBadge outcome={f.outcome} />
          {showServer ? (
            <Link to="/servers/$serverId" params={{ serverId: String(f.serverId) }} className="truncate text-sm font-medium hover:underline">
              {f.hostname}
            </Link>
          ) : null}
          <span className="font-mono text-xs text-muted-foreground">{f.kind === "disk" ? f.targetKey : "load average"}</span>
          {f.environment ? <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-muted-foreground">{f.environment}</span> : null}
        </div>
        <div className="flex items-center gap-3 text-xs">
          <ForecastProjection f={f} className="text-sm font-semibold" />
          <span className="whitespace-nowrap text-muted-foreground" title={`${f.samplesUsed} samples spanning ${f.coveredDays} days`}>
            {f.samplesUsed} samples / {f.coveredDays}d
          </span>
        </div>
      </div>
      {f.kind === "disk" && f.currentPct !== null && (
        <div className="mt-1.5 flex items-center gap-2">
          <div className="w-full max-w-xs">
            <ForecastUsageBar pct={f.currentPct} />
          </div>
          <span className="whitespace-nowrap text-[11px] text-muted-foreground tabular-nums">
            {f.currentPct}% used
            {f.ratePerDay !== null ? ` \u00b7 ${f.ratePerDay}%/day` : ""}
          </span>
        </div>
      )}
      <ForecastCaveat f={f} />
    </div>
  );
}
