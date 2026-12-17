/**
 * GPU economics — all pure functions over plain numbers, no database and no
 * clock, so the arithmetic the fleet report is built on can be unit-tested.
 *
 * Three ideas carry the weight:
 *
 *  1. Idle means *sustained* idle. A GPU that dips to 0% between two batches is
 *     not idle; one that has not broken `threshold` for `sustainedHours` is. Any
 *     sample ABOVE the threshold breaks the run — that is the whole difference
 *     between this and a plain average, and the reason a naive average-based
 *     rule fires on every bursty inference workload.
 *  2. Missing data is never idle. A GPU nobody has heard from (or whose vendor
 *     reported no utilization at all) is `unknown`, and must not be counted as
 *     idle or billed as saving money. Overlapping the window with a coverage
 *     requirement keeps a host that was off all week from generating a
 *     "right-size this fleet" recommendation.
 *  3. Money only exists where the operator typed a price. An unpriced GPU
 *     contributes to counts and utilisation but never to a dollar figure, and
 *     the totals distinguish "no GPUs are idle" from "we cannot cost this fleet"
 *     (null), because reporting $0 for an unpriced fleet would be a fabrication.
 */

/** Minimum share of the window that must actually have samples. */
export const MIN_WINDOW_COVERAGE = 0.5;

export interface UtilSample {
  /** Epoch milliseconds. */
  at: number;
  /** null = the vendor reported no utilization for this sample. */
  utilPct: number | null;
}

export type IdleVerdict = "idle" | "busy" | "unknown";

export interface SustainedLowResult {
  verdict: IdleVerdict;
  /** Hours the trailing run below the threshold has lasted. */
  runHours: number;
  /** Longest run below the threshold inside the window. */
  longestRunHours: number;
  /** Latest sample time, so a caller can say "quiet since …". */
  lastSeenAt: number | null;
  /** Share of the window covered by samples (0-1). */
  coverage: number;
  /** Samples inside the window with a usable utilization reading. */
  usableSamples: number;
  /** Why a non-idle verdict happened, for the report's explanation column. */
  reason: string | null;
}

/**
 * Is this GPU idle? `thresholdPct` = "at or below this is doing nothing" and
 * `sustainedHours` = "for at least this long, contiguously, ending now".
 *
 * `now` is a parameter, not `Date.now()`, so the test suite can pin time.
 */
export function sustainedLowUtil(
  samples: UtilSample[],
  opts: { thresholdPct: number; sustainedHours: number; windowHours: number; now: number },
): SustainedLowResult {
  const { thresholdPct, sustainedHours, windowHours, now } = opts;
  const windowStart = now - windowHours * 3_600_000;
  const inWindow = samples
    .filter((s) => Number.isFinite(s.at) && s.at >= windowStart && s.at <= now)
    .sort((a, b) => a.at - b.at);

  const usable = inWindow.filter((s) => s.utilPct !== null && s.utilPct !== undefined && Number.isFinite(s.utilPct));
  const lastSeenAt = inWindow.length > 0 ? inWindow[inWindow.length - 1]!.at : null;

  if (usable.length === 0) {
    return {
      verdict: "unknown",
      runHours: 0,
      longestRunHours: 0,
      lastSeenAt,
      coverage: 0,
      usableSamples: 0,
      reason: lastSeenAt === null ? "no samples in the window" : "no utilization reported by the vendor",
    };
  }

  // Coverage: how much of the window our samples can actually speak to, measured
  // from the first sample rather than the window start (a GPU added an hour ago
  // is not "uncovered", it is new).
  const spanStart = Math.max(windowStart, usable[0]!.at);
  const spanEnd = Math.max(spanStart, Math.min(now, usable[usable.length - 1]!.at));
  const coverage = Math.min(1, (spanEnd - spanStart) / (windowHours * 3_600_000));
  // A GPU whose newest sample is old is not covered either way.
  const stalenessHours = (now - usable[usable.length - 1]!.at) / 3_600_000;

  // Runs of consecutive at-or-below-threshold samples. A run's length is measured
  // between sample timestamps (not sample counts) because the sampler interval
  // drifts when a host is slow or SSH flaky.
  let longestRunHours = 0;
  let runStart: number | null = null;
  let currentRunHours = 0;
  let everBusy = false;
  for (const s of usable) {
    const low = (s.utilPct as number) <= thresholdPct;
    if (low) {
      if (runStart === null) runStart = s.at;
      currentRunHours = (s.at - runStart) / 3_600_000;
      if (currentRunHours > longestRunHours) longestRunHours = currentRunHours;
    } else {
      everBusy = true;
      runStart = null;
      currentRunHours = 0;
    }
  }

  // The trailing run must reach back far enough to cover `sustainedHours`, and
  // must still be running at the newest sample.
  let trailingRunHours = 0;
  if (runStart !== null) trailingRunHours = (now - runStart) / 3_600_000;

  const verdict = idleVerdict({
    trailingRunHours,
    stalenessHours,
    coverage,
    sustainedHours,
    windowHours,
    everBusy,
  });

  const reason =
    verdict === "idle"
      ? null
      : verdict === "unknown"
        ? stalenessHours > Math.max(1, windowHours * 0.1)
          ? `no sample for ${round(stalenessHours, 1)}h`
          : coverage < MIN_WINDOW_COVERAGE
            ? `only ${Math.round(coverage * 100)}% of the window has samples`
            : `only ${round(trailingRunHours, 1)}h of history below threshold`
        : `quiet for ${round(trailingRunHours, 1)}h, less than the ${sustainedHours}h window`;

  return {
    verdict,
    runHours: round(trailingRunHours, 3),
    longestRunHours: round(longestRunHours, 3),
    lastSeenAt,
    coverage: round(coverage, 3),
    usableSamples: usable.length,
    reason: reason || null,
  };
}

/** Rounds for display; exported so the Prometheus export rounds identically. */
export function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export interface IdleGateInput {
  /** Hours the trailing at-or-below-threshold run has lasted, ending now. */
  trailingRunHours: number;
  /** Hours since the newest usable sample. */
  stalenessHours: number;
  /** Share of the window the samples can speak to (0-1). */
  coverage: number;
  sustainedHours: number;
  windowHours: number;
  /** Whether any sample in the window was above the threshold. */
  everBusy: boolean;
}

/**
 * The single place the idle verdict is decided, so the sample-by-sample path
 * (`sustainedLowUtil`) and the SQL-aggregate path (`idleFromAggregates`, used by
 * the Prometheus export where reading every sample per scrape is too expensive)
 * cannot drift apart and disagree with the alert.
 *
 * Order matters: not-enough-quiet-time is a *definitive* busy, whereas failing
 * the staleness/coverage gates means we genuinely do not know and must not
 * claim either answer.
 */
export function idleVerdict(i: IdleGateInput): IdleVerdict {
  if (i.trailingRunHours < i.sustainedHours) return i.everBusy || i.trailingRunHours > 0 ? "busy" : "unknown";
  if (i.stalenessHours > Math.max(1, i.windowHours * 0.1)) return "unknown";
  if (i.coverage < MIN_WINDOW_COVERAGE) return "unknown";
  return "idle";
}

/** What a GROUP BY over the sample table can produce for one GPU. */
export interface GpuIdleAggregate {
  /** Samples with a numeric utilization reading inside the window. */
  usableSamples: number;
  firstSeenAt: number | null;
  lastSeenAt: number | null;
  /** Newest sample in the window that was ABOVE the threshold, if any. */
  lastBusyAt: number | null;
}

/**
 * `sustainedLowUtil` from a grouped aggregate instead of the raw series.
 *
 * It cannot see the run *structure* inside the window (only "the newest busy
 * sample"), which is exactly the information the trailing-run test needs: the
 * quiet run starts at the newest busy sample, or at the first sample when the
 * window has none. Longest-run-within-window is therefore not available on this
 * path and is reported as the trailing run.
 */
export function idleFromAggregates(
  agg: GpuIdleAggregate,
  opts: { thresholdPct: number; sustainedHours: number; windowHours: number; now: number },
): SustainedLowResult {
  const { sustainedHours, windowHours, now } = opts;
  void opts.thresholdPct; // already applied by the caller's lastBusy filter
  const windowStart = now - windowHours * 3_600_000;

  if (agg.usableSamples <= 0 || agg.firstSeenAt === null || agg.lastSeenAt === null) {
    return {
      verdict: "unknown",
      runHours: 0,
      longestRunHours: 0,
      lastSeenAt: agg.lastSeenAt,
      coverage: 0,
      usableSamples: 0,
      reason: "no samples in the window",
    };
  }

  const runStart = agg.lastBusyAt !== null && agg.lastBusyAt >= agg.firstSeenAt ? agg.lastBusyAt : Math.max(windowStart, agg.firstSeenAt);
  const trailingRunHours = Math.max(0, (now - runStart) / 3_600_000);
  const spanEnd = Math.min(now, agg.lastSeenAt);
  const coverage = Math.min(1, (spanEnd - Math.max(windowStart, agg.firstSeenAt)) / (windowHours * 3_600_000));
  const stalenessHours = (now - agg.lastSeenAt) / 3_600_000;
  const everBusy = agg.lastBusyAt !== null;

  const verdict = idleVerdict({ trailingRunHours, stalenessHours, coverage, sustainedHours, windowHours, everBusy });
  const empty: SustainedLowResult = {
    verdict,
    runHours: round(trailingRunHours, 3),
    longestRunHours: round(trailingRunHours, 3),
    lastSeenAt: agg.lastSeenAt,
    coverage: round(coverage, 3),
    usableSamples: agg.usableSamples,
    reason: null,
  };
  if (verdict === "idle") return empty;
  empty.reason =
    verdict === "unknown"
      ? stalenessHours > Math.max(1, windowHours * 0.1)
        ? `no sample for ${round(stalenessHours, 1)}h`
        : coverage < MIN_WINDOW_COVERAGE
          ? `only ${Math.round(coverage * 100)}% of the window has samples`
          : `only ${round(trailingRunHours, 1)}h of history below threshold`
      : `quiet for ${round(trailingRunHours, 1)}h, less than the ${sustainedHours}h window`;
  return empty;
}

/**
 * Mean utilization, ignoring nulls. null means "no data" — NOT 0, since 0 would
 * turn an unmonitored GPU into a cheap GPU.
 */
export function meanUtil(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  return round(nums.reduce((a, b) => a + b, 0) / nums.length, 2);
}

/** Peak of a series, ignoring nulls. */
export function maxOf(values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return nums.length === 0 ? null : Math.max(...nums);
}

/** $/GPU-hour → $/GPU-month at the given monthly basis (default 730 h). */
export function monthlyCost(pricePerGpuHour: number | null | undefined, gpuCount: number, hoursPerMonth = 730): number | null {
  if (pricePerGpuHour === null || pricePerGpuHour === undefined || !Number.isFinite(pricePerGpuHour)) return null;
  if (!Number.isFinite(gpuCount) || gpuCount <= 0) return null;
  return round(pricePerGpuHour * gpuCount * hoursPerMonth, 2);
}

/**
 * $/token. `tokensPerSec` comes from counter deltas, `pricePerGpuHour` from the
 * operator's price table; tokens/hour at full tilt is tokensPerSec × 3600, so
 * the cost of one token is the hourly price over the hourly token throughput.
 *
 * Returns null when either side is unknown. It also returns null for absurdly
 * small throughputs (a nearly-idle endpoint would print a spectacularly large
 * number that is really "this endpoint is idle", which the idle report says).
 */
export function costPerToken(pricePerGpuHour: number | null | undefined, tokensPerSec: number | null | undefined, gpuCount = 1): number | null {
  if (pricePerGpuHour === null || pricePerGpuHour === undefined || !Number.isFinite(pricePerGpuHour)) return null;
  if (tokensPerSec === null || tokensPerSec === undefined || !Number.isFinite(tokensPerSec)) return null;
  if (tokensPerSec < 0.001) return null;
  const gpus = gpuCount > 0 ? gpuCount : 1;
  const tokensPerHour = tokensPerSec * 3600;
  return pricePerGpuHour * gpus / tokensPerHour;
}

/**
 * Formats $/token for display. Sub-cent figures are the normal case (a token
 * costs fractions of a cent), so scientific notation is intentional rather than
 * rounding to $0.00.
 */
export function formatCostPerToken(value: number | null, currency = "USD"): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (value >= 0.01) return `${currency} ${value.toFixed(4)}`;
  return `${currency} ${value.toExponential(2)}`;
}

export interface RightSizingInput {
  /** Current fleet size, in GPUs. */
  gpuCount: number;
  /** Current mean utilization across those GPUs (percent). */
  avgUtilPct: number | null;
  /** Utilization a shrunken fleet should be running at. */
  targetUtilPct: number;
  /** Price per GPU-hour, or null when unpriced. */
  pricePerGpuHour: number | null;
  /** Minimum GPUs to keep regardless of the maths (redundancy, pinning). */
  minGpus?: number;
  /** Hours per month for the saving figure. */
  hoursPerMonth?: number;
}

export interface RightSizingRecommendation {
  recommendedGpuCount: number;
  removableGpuCount: number;
  savingPerMonth: number | null;
  note: string;
}

/**
 * "Right-size this fleet": hold today's busy capacity, run it at the target
 * utilisation, and see how many GPUs that needs.
 *
 *   needed = ceil(gpuCount × avgUtil / target)
 *
 * That is deliberately the simple, explainable form: an 8-GPU host averaging 20%
 * carries the same work as 2.3 GPUs at 70%. It does NOT model burstiness, spot
 * interruption, per-job parallelism or KV-cache memory pressure — which is why
 * the result is a suggestion with a note, not an automated action.
 */
export function rightSizeFleet(input: RightSizingInput): RightSizingRecommendation {
  const minGpus = input.minGpus ?? 1;
  const hours = input.hoursPerMonth ?? 730;
  const gpuCount = Math.max(0, Math.trunc(input.gpuCount));
  const avg = input.avgUtilPct;

  if (gpuCount === 0) {
    return { recommendedGpuCount: 0, removableGpuCount: 0, savingPerMonth: null, note: "no GPUs in scope" };
  }
  if (input.targetUtilPct <= 0) {
    return { recommendedGpuCount: gpuCount, removableGpuCount: 0, savingPerMonth: null, note: "invalid target utilisation" };
  }
  if (avg === null || avg === undefined || !Number.isFinite(avg)) {
    return {
      recommendedGpuCount: gpuCount,
      removableGpuCount: 0,
      savingPerMonth: null,
      note: "no utilisation history; cannot size the fleet",
    };
  }

  const raw = Math.ceil((gpuCount * Math.min(avg, 100)) / Math.min(input.targetUtilPct, 100));
  const recommended = Math.max(minGpus, Math.min(gpuCount, raw));
  const removable = gpuCount - recommended;
  const saving = removable > 0 ? monthlyCost(input.pricePerGpuHour, removable, hours) : removable === 0 ? 0 : null;

  const note =
    removable === 0
      ? avg >= input.targetUtilPct
        ? `already at or above the ${Math.round(input.targetUtilPct)}% target`
        : `head-room kept: ${gpuCount} GPU(s) cannot shrink further`
      : `${gpuCount} → ${recommended} GPU(s) keeps the current load at ~${round((avg * gpuCount) / recommended, 0)}% average`;

  return { recommendedGpuCount: recommended, removableGpuCount: removable, savingPerMonth: saving, note };
}

/**
 * Aggregates per-GPU idle verdicts into fleet totals, keeping priced and
 * unpriced GPUs apart so a partially-costed fleet reports honestly.
 */
export interface FleetTotalsInput {
  rows: Array<{
    gpuCount: number;
    idleGpuCount: number;
    avgUtilPct: number | null;
    pricePerGpuHour: number | null;
    estimatedMonthlyCost: number | null;
    /** GPUs the probe could not read utilization for. */
    unknownGpuCount?: number;
  }>;
  hoursPerMonth?: number;
}

export interface FleetTotals {
  gpuCount: number;
  idleGpuCount: number;
  unknownGpuCount: number;
  pricedGpuCount: number;
  unpricedGpuCount: number;
  avgUtilPct: number | null;
  estimatedMonthlyCost: number | null;
  idleMonthlyCost: number | null;
  /** True when at least one GPU had no price, so a total is incomplete. */
  partiallyPriced: boolean;
}

export function fleetTotals(input: FleetTotalsInput): FleetTotals {
  const hours = input.hoursPerMonth ?? 730;
  let gpuCount = 0;
  let idleGpuCount = 0;
  let unknownGpuCount = 0;
  let pricedGpuCount = 0;
  let unpricedGpuCount = 0;
  let cost: number | null = null;
  let idleCost: number | null = null;
  const utils: number[] = [];

  for (const r of input.rows) {
    const n = Math.max(0, Math.trunc(r.gpuCount));
    gpuCount += n;
    idleGpuCount += Math.max(0, Math.trunc(r.idleGpuCount));
    unknownGpuCount += Math.max(0, Math.trunc(r.unknownGpuCount ?? 0));
    if (r.avgUtilPct !== null && Number.isFinite(r.avgUtilPct)) utils.push(...Array<number>(n).fill(r.avgUtilPct));

    if (r.pricePerGpuHour === null || !Number.isFinite(r.pricePerGpuHour)) {
      unpricedGpuCount += n;
      continue;
    }
    pricedGpuCount += n;
    // Prefer the caller's figure (it may already prorate a partial window);
    // otherwise derive it, so a caller with only a price still gets a total.
    const rowCost = r.estimatedMonthlyCost ?? monthlyCost(r.pricePerGpuHour, n, hours);
    if (rowCost !== null) cost = (cost ?? 0) + rowCost;
    const idleRow = monthlyCost(r.pricePerGpuHour, r.idleGpuCount, hours);
    if (idleRow !== null && r.idleGpuCount > 0) idleCost = (idleCost ?? 0) + idleRow;
  }

  return {
    gpuCount,
    idleGpuCount,
    unknownGpuCount,
    pricedGpuCount,
    unpricedGpuCount,
    avgUtilPct: meanUtil(utils),
    estimatedMonthlyCost: cost === null ? null : round(cost, 2),
    idleMonthlyCost: idleCost === null ? null : round(idleCost, 2),
    partiallyPriced: unpricedGpuCount > 0 && pricedGpuCount > 0,
  };
}
