/**
 * Forecasting math for T2-7. PURE: arrays in, results out — no Prisma, no env,
 * no Date.now(). Everything that reads configuration arrives in `opts`, so every
 * number below is reproducible from a synthetic series in a unit test and no
 * behaviour of this module depends on when it runs. `now` is an explicit
 * argument to loadBaseline() for the same reason.
 *
 * ── The method, and why it is this one ───────────────────────────────────────
 *
 * Least-squares slope over the retained samples, MAD-based outlier rejection,
 * and an uncertainty band from the ordinary-least-squares standard errors.
 * Deliberately not machine learning:
 *
 *  - A disk-full projection has one signal (a trend) and needs an *auditable*
 *    number. Someone about to buy a shelf of SSDs because a model said so is
 *    entitled to "slope 0.42 %/day, 14 samples, band 9-21 days".
 *  - RackMap fleets are tens to hundreds of hosts with weeks of history, not
 *    millions of series with years. Almost every learner needs more data than
 *    this product will ever have.
 *  - A dependency-free implementation is auditable by the people who run it,
 *    which is the point of AGPL self-hosted tooling.
 *
 * ── The honesty rules, which matter more than the maths ──────────────────────
 *
 *  1. MOST SERIES MUST PRODUCE NO NUMBER. `insufficient_data`, `flat`,
 *     `not_filling` and `uncertain` are outcomes, not failures, and are
 *     DISTINCT from `projection` by type as well as by name. A result never
 *     carries `daysRemaining` unless `outcome === "projection"`, because a
 *     default of 0 or 9999 is a number that people will read.
 *  2. THE BAND COMES FROM THE FIT, not from an invented ±20 %: the inverted
 *     confidence interval on the slope plus the standard error of the fitted
 *     value at the last sample. When that interval includes zero the growth is
 *     indistinguishable from flat and the outcome is `uncertain`, not a wide
 *     guess.
 *  3. RETENTION IS THE BINDING CONSTRAINT, NOT THE ALGORITHM. A 14-day window
 *     cannot support a 90-day forecast however clean it is, so
 *     `horizonSupported` is computed from the window the install actually keeps
 *     (docs/CONFIGURATION.md carries the real numbers) and `limitation` is a
 *     sentence the UI shows rather than a tooltip nobody opens.
 *  4. ABSURD NUMBERS ARE CAPPED AND FLAGGED. A projection past `maxHorizonDays`
 *     is clamped and marked `capped`: "4 812 days until full" claims a
 *     precision nobody has.
 *  5. SEASONALITY IS NOT MODELLED, AND THAT IS REPORTED. loadavg is sampled at
 *     most every FORECAST_SAMPLE_INTERVAL_MS and kept for
 *     FORECAST_SAMPLE_RETENTION_DAYS (default 14). A per-hour expected load
 *     needs several full weeks of representative weekdays and weekends; with two
 *     weeks you would be fitting noise. So a host with a legitimate 02:00 batch
 *     job WILL be flagged at 02:00 every morning, and `seasonalityModeled:
 *     false` plus `limitation` say exactly that instead of pretending the
 *     baseline is wiser than it is.
 *
 * ── Formula references ───────────────────────────────────────────────────────
 *
 * Standard OLS results (Montgomery & Peck, *Introduction to Linear Regression
 * Analysis*, ch. 2-3): slope standard error `sqrt(s²/Sxx)`, fitted-value
 * standard error `sqrt(s²(1/n + (x-x̄)²/Sxx))`. MAD as a robust scale estimator
 * with Hampel's consistency factor 1.4826 so it is comparable to a standard
 * deviation on Gaussian data; the rejection rule is the usual `|r| > k·σ̂`
 * outlier screen applied to regression residuals, with σ̂ taken from the MAD so a
 * handful of wild points cannot inflate the scale used to judge them.
 */

/** One disk observation. `at` is epoch ms, supplied by the caller. */
export interface DiskSample {
  at: number;
  usedBytes: number;
  totalBytes: number;
}

/** One load observation. `cores` travels with the row, not with the host. */
export interface LoadSample {
  at: number;
  loadAvg1: number;
  cores: number;
}

/**
 * What a disk projection concluded. Every member except `projection` means "do
 * not act on this", and the UI treats each differently so an operator can tell
 * "we have no idea" apart from "it is not growing".
 */
export type DiskOutcome =
  /** A number is available and defensible. */
  | "projection"
  /** Too few samples, or they do not span enough time. */
  | "insufficient_data"
  /** Growing slower than `flatEpsilonPctPerDay`; effectively static. */
  | "flat"
  /** Usage is going DOWN (a cleanup job, log rotation). Nothing will fill. */
  | "not_filling"
  /** Growing, but the band on the slope includes zero: not told apart from flat. */
  | "uncertain";

export interface DiskForecast {
  outcome: DiskOutcome;
  /** Only ever set when `outcome === "projection"`. Days from the last sample. */
  daysRemaining: number | null;
  daysLo: number | null;
  daysHi: number | null;
  /** Fitted %/day of the mount's capacity. Signed. Set whenever a fit existed. */
  slopePctPerDay: number | null;
  /** Utilisation at the newest sample, percent. */
  currentPct: number | null;
  samplesUsed: number;
  samplesRejected: number;
  /** Span of the retained samples, days. 0 when every timestamp is identical. */
  coveredDays: number;
  /** Whether the retained window is long enough to advertise `maxHorizonDays`. */
  horizonSupported: boolean;
  /** One human sentence shown in the UI when the window is too short. */
  limitation: string | null;
  /** True when the band was clamped to `maxHorizonDays`. */
  capped: boolean;
  /** Diagnostics for the detail view: rejection indices, resize detection. */
  detail: Record<string, unknown>;
}

export interface ForecastOpts {
  /** Minimum surviving samples required to fit anything. */
  minSamples: number;
  /** Minimum span (days) the samples must cover to fit anything. */
  minSpanDays: number;
  /** |slope| below this (percent/day) counts as flat, not as growth. */
  flatEpsilonPctPerDay: number;
  /** Residual rejection threshold in robust sigma (`|r| > k·1.4826·MAD`). */
  madSigma: number;
  /** Width of the reported band, in standard errors. */
  bandSigma: number;
  /** Utilisation treated as "full", percent. ext4 reserves ~5 % for root. */
  fullPct: number;
  /** Projections beyond this many days are clamped and marked `capped`. */
  maxHorizonDays: number;
  /**
   * History a mount must actually have for a projection to be advertised, days.
   * This is the number the UI quotes in "needs ≥N days of history", and it is a
   * policy choice, not a property of the data.
   */
  minHistoryDays: number;
  /**
   * Window the install retains, days — for display only, so the UI can say
   * "this install keeps M". Distinct from `minHistoryDays`: a 30-day retention
   * on a host added yesterday still has no history to project from.
   */
  retentionDays: number;
}

/** One `df` reading that survived validation, in percent-of-capacity space. */
interface Point {
  x: number;
  y: number;
}

const DAY_MS = 86_400_000;
/** MAD → sigma conversion for Gaussian data (Hampel's consistency factor). */
const MAD_TO_SIGMA = 1.4826;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function medianAbsoluteDeviation(values: number[], centre: number): number {
  if (values.length === 0) return 0;
  return median(values.map((v) => Math.abs(v - centre)));
}

function round(v: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

interface Fit {
  slope: number;
  intercept: number;
  /** Standard error of the slope. `null` when n ≤ 2: no degrees of freedom. */
  slopeSe: number | null;
  /** Standard error of the fitted (mean) response at `xAt`. */
  fittedSeAt: (xAt: number) => number;
  sse: number;
  n: number;
}

/**
 * Ordinary least squares on (x, y) plus the standard errors a band needs.
 * Returns `null` with fewer than 2 points, or when x has no spread — all
 * identical timestamps is a real case here (a backfill burst, or two samples
 * written in the same millisecond), and there is no slope to report for it.
 */
export function olsFit(xs: number[], ys: number[]): Fit | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  const x = xs.slice(0, n);
  const y = ys.slice(0, n);
  const meanX = x.reduce((a, b) => a + b, 0) / n;
  const meanY = y.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - meanX;
    sxx += dx * dx;
    sxy += dx * (y[i]! - meanY);
  }
  if (!(sxx > 0)) return null;

  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const r = y[i]! - (intercept + slope * x[i]!);
    sse += r * r;
  }
  const dof = n - 2;
  const s2 = dof > 0 ? sse / dof : 0;

  return {
    slope,
    intercept,
    slopeSe: dof > 0 ? Math.sqrt(s2 / sxx) : null,
    // Classic SE of the mean response: sqrt(s²(1/n + (x-x̄)²/Sxx)).
    fittedSeAt: (xAt: number) => Math.sqrt(s2 * (1 / n + (xAt - meanX) ** 2 / sxx)),
    sse,
    n,
  };
}

/**
 * Least-squares slope over the LATTER HALF of the covered time span (half of the
 * x-range, since x is already days-from-first-sample). Half, rather than a fixed
 * number of points, is deliberate: with a fixed count a burst of samples clustered
 * at the end would make a few minutes look like the recent regime. Taking half the
 * SPAN means the comparison is between two comparable lengths of time.
 *
 * Returns `null` when the recent half has too few points or no spread to fit —
 * in which case there is no evidence of a regime change and the caller keeps the
 * whole-window verdict. Absence of evidence must not silence a projection; only
 * contrary evidence may.
 */
function trailingSlope(points: Point[], minSamples: number): { slope: number; se: number | null } | null {
  if (points.length < minSamples * 2) {
    // Too thin to halve and still have two fits worth comparing.
    return null;
  }
  const xFirst = points[0]!.x;
  const xLast = points[points.length - 1]!.x;
  const mid = xFirst + (xLast - xFirst) / 2;
  const tail = points.filter((p) => p.x >= mid);
  if (tail.length < minSamples) return null;
  const fit = olsFit(tail.map((p) => p.x), tail.map((p) => p.y));
  return fit ? { slope: fit.slope, se: fit.slopeSe } : null;
}

function insuff(limitation: string, extra: Partial<DiskForecast> = {}): DiskForecast {
  return {
    outcome: "insufficient_data",
    daysRemaining: null,
    daysLo: null,
    daysHi: null,
    slopePctPerDay: null,
    currentPct: null,
    samplesUsed: 0,
    samplesRejected: 0,
    coveredDays: 0,
    horizonSupported: false,
    limitation,
    capped: false,
    detail: { reason: limitation },
    ...extra,
  };
}

/**
 * Project when a mountpoint reaches `opts.fullPct`.
 *
 * The maths runs in PERCENT-of-capacity rather than bytes, for two reasons that
 * both come from real hosts: a resized volume keeps a meaningful series (byte
 * space would show a cliff that reads as a huge negative outlier and would
 * change the slope without telling anyone), and mixed filesystem block sizes
 * stop mattering. A resize is still reported in `detail.totalChanged`, because a
 * resize is the honest explanation for most "the disk stopped filling" charts.
 *
 * Steps: validate → sort → span checks → percent space → OLS → robust rejection
 * of residual outliers at `madSigma` robust sigmas → refit → classify. Rejecting
 * and refitting once is what stops a single nightly backup that adds 40 GB for
 * an hour, or one `df` taken mid-snapshot, from moving the projection by weeks.
 */
export function projectDiskFill(samples: DiskSample[], opts: ForecastOpts): DiskForecast {
  const usable = samples
    .filter((s) => Number.isFinite(s.at) && Number.isFinite(s.usedBytes) && Number.isFinite(s.totalBytes))
    .filter((s) => s.totalBytes > 0 && s.usedBytes >= 0)
    .sort((a, b) => a.at - b.at);

  if (usable.length < opts.minSamples) {
    return insuff(`needs ≥${opts.minSamples} samples; ${usable.length} available`);
  }

  const firstAt = usable[0]!.at;
  const lastAt = usable[usable.length - 1]!.at;
  const coveredDays = (lastAt - firstAt) / DAY_MS;
  // All-identical timestamps land here too (span 0), as does a series that has
  // enough ROWS but is clustered inside one burst.
  if (!(coveredDays >= opts.minSpanDays)) {
    return insuff(
      `needs ≥${opts.minSpanDays} days of history; ${round(coveredDays, 1)} available (${usable.length} samples)`,
      { coveredDays: round(coveredDays, 3), samplesUsed: usable.length },
    );
  }

  // Two different shortfalls, deliberately kept apart:
  //   coveredDays <  minSpanDays      → no fit at all (handled above).
  //   coveredDays <  minHistoryDays   → a fit exists but it is thinner than the
  //                                      outlook we advertise, so the number is
  //                                      shown WITH the caveat rather than
  //                                      withheld. Silently showing nothing is
  //                                      how an operator concludes the tool is
  //                                      broken and stops looking at it.
  const horizonSupported = coveredDays >= opts.minHistoryDays;
  const limitation = horizonSupported
    ? null
    : `needs ≥${opts.minHistoryDays} days of history for a ${opts.maxHorizonDays}-day outlook; this host has ${round(coveredDays, 1)} and this install retains ${opts.retentionDays}`;

  const points: Point[] = usable.map((s) => ({ x: (s.at - firstAt) / DAY_MS, y: (s.usedBytes / s.totalBytes) * 100 }));
  const currentPct = points[points.length - 1]!.y;

  const totals = usable.map((s) => s.totalBytes);
  const maxTotal = Math.max(...totals);
  const totalChanged = maxTotal - Math.min(...totals) > maxTotal * 0.01;

  const first = olsFit(points.map((p) => p.x), points.map((p) => p.y));
  if (!first) {
    return insuff("samples share timestamps, so no trend can be measured", {
      coveredDays: round(coveredDays, 3),
      samplesUsed: usable.length,
    });
  }

  // Robust rejection on residuals, then ONE refit.
  //
  // Screening measures each residual against the MEDIAN residual, not against
  // zero, and the scale is the MAD of those residuals so the points being judged
  // cannot inflate the yardstick used to judge them. Median centring matters as
  // soon as the fit is dragged by the very outliers being tested: OLS residuals
  // are zero-MEAN, not zero-MEDIAN, so one big spike leaves the honest plateau at
  // a negative offset (a 30-point burst on a 21-point 1 %/day trend puts the
  // other twenty residuals at -1.43 each) and a zero-centred comparison grades
  // the good points and the bad one by different rulers.
  const residuals = points.map((p) => p.y - (first.intercept + first.slope * p.x));
  const medResidual = median(residuals);
  const deviations = residuals.map((r) => Math.abs(r - medResidual));
  const robustSigma = median(deviations) * MAD_TO_SIGMA;

  // The MAD is zero whenever more than half the samples sit exactly on the fitted
  // line — the perfectly-linear and perfectly-static volumes, which are precisely
  // the series where one stray reading (a `df` taken mid-snapshot, a backup that
  // was later deleted) does the most damage. An `if (robustSigma > 0)` guard here
  // would switch rejection off exactly when it is needed and leave the spike to
  // halve the projection. With no spread to measure against, "measurably off the
  // line at all" IS the criterion, floored at one part in 10^9 of the series' own
  // range so that floating-point dust in the residuals is never read as an anomaly.
  const ySpread = Math.max(...points.map((p) => p.y)) - Math.min(...points.map((p) => p.y));
  const limit = robustSigma > 0 ? opts.madSigma * robustSigma : ySpread * 1e-9;

  const rejected = new Set<number>();
  {
    const candidate = deviations.map((d, i) => (d > limit ? i : -1)).filter((i) => i >= 0);
    const keep = points.length - candidate.length;
    // Two brakes on rejecting, both protecting against the same failure in
    // opposite directions:
    //
    //  - A MINORITY rule. Points that clear the threshold may never be more than
    //    a third of the series, because at that point the deviations ARE the
    //    series' scatter and not anomalies in it. The case that motivated this is
    //    a volume alternately written and cleaned, whose residuals come in exactly
    //    two values (+1.5 / -1.5 around the trend): its MAD is zero, so a naive
    //    "off the line at all" test would delete every low point, leaving a
    //    one-sided set that fits perfectly and reports a suspiciously certain
    //    projection. Two-thirds agreement on the fit is the least the word "outlier"
    //    is entitled to.
    //  - A FLOOR on what survives, so a thin series cannot be thinned below the
    //    point where a slope means anything.
    const maxRejections = Math.floor(points.length / 3);
    if (candidate.length > 0 && candidate.length <= maxRejections && keep >= Math.max(opts.minSamples, 3)) {
      for (const i of candidate) rejected.add(i);
    }
  }
  const kept = points.filter((_, i) => !rejected.has(i));
  const lastX = kept[kept.length - 1]!.x;
  const fit = olsFit(kept.map((p) => p.x), kept.map((p) => p.y)) ?? first;
  const slope = fit.slope;
  const rejectedIdx = [...rejected].sort((a, b) => a - b);

  const base: DiskForecast = {
    outcome: "insufficient_data",
    daysRemaining: null,
    daysLo: null,
    daysHi: null,
    slopePctPerDay: round(slope, 4),
    currentPct: round(currentPct, 2),
    samplesUsed: kept.length,
    samplesRejected: rejectedIdx.length,
    coveredDays: round(coveredDays, 2),
    horizonSupported,
    limitation,
    capped: false,
    detail: {
      robustSigmaPct: round(robustSigma, 4),
      rejected: rejectedIdx,
      totalChanged,
      retentionDays: opts.retentionDays,
      fullPct: opts.fullPct,
      // R² of the refit against the un-rejected scatter. 1 when the first fit
      // was perfect, since there is nothing left to explain.
      r2: first.sse > 0 ? round(1 - fit.sse / first.sse, 4) : 1,
    },
  };

  // Decreasing: a cleanup job, a rotatable log, a VM that moved off. Nothing
  // fills, so there is nothing to predict — and saying so beats a huge number.
  //
  // BOUNDARY, stated because it is tested: the two comparisons are INCLUSIVE, so a
  // slope of exactly ±flatEpsilon is classified as not-filling or flat rather than
  // as growth. An epsilon-sized slope is by construction a slope too small to
  // project — dividing the remaining percent by it yields a figure past
  // `maxHorizonDays` for essentially every host — and `flat` is the honest label
  // for "will not fill inside any window we can state". Crossing the boundary in
  // the other direction (epsilon + any amount) does produce a projection, capped.
  if (slope <= -opts.flatEpsilonPctPerDay) return { ...base, outcome: "not_filling" };
  if (slope <= opts.flatEpsilonPctPerDay) return { ...base, outcome: "flat" };

  const remaining = opts.fullPct - currentPct;
  // At or past the treated-as-full line. 0 days IS the answer, and it is a real
  // one, so it stays a projection rather than becoming a sixth outcome.
  if (remaining <= 0) return { ...base, outcome: "projection", daysRemaining: 0, daysLo: 0, daysHi: 0 };

  // ── Regime-change cross-check ───────────────────────────────────────────────
  // A single least-squares slope presumes the series is one regime. The series
  // that breaks that silently, and breaks it in the dangerous direction, is the
  // one that GREW and WAS THEN CLEANED: a log rotation, a freed VM, a backup moved
  // off-box. Over a 20-day window with 3 %/day growth for 15 days and a flat 45 %
  // after, the whole-window slope is a calm +0.36 %/day and the projection is a
  // confident "139 days" — while the volume is plainly not filling at all. Worse
  // than `insufficient_data`, because it is wrong AND plausible.
  //
  // So before calling anything a projection, re-fit the LATER HALF of the covered
  // span and require the two slopes to agree about whether it is growing. If the
  // recent regime is flat or shrinking, THIS INSTALL REPORTS THE RECENT REGIME,
  // because "will it fill" is a question about the future and the future inherits
  // the current state, not the averaged past. One-sided on purpose: a series that
  // was flat and has started growing must still project — the check may only
  // downgrade a projection, never manufacture one.
  // The downgrade must be SIGNIFICANT, not merely visible: noise in a short tail
  // can produce a small or even negative point slope on a disk that is genuinely
  // filling, and silently losing a real forecast is its own kind of wrong. So the
  // LOWER test is applied to the recent slope's UPPER confidence bound — the
  // regime is called non-growing only when even the most optimistic plausible
  // recent slope fails to clear the flat threshold.
  const recent = trailingSlope(kept, opts.minSamples);
  const recentCeiling = recent && recent.se !== null ? recent.slope + opts.bandSigma * recent.se : null;
  if (recent && recentCeiling !== null && recentCeiling <= opts.flatEpsilonPctPerDay) {
    const regime: DiskOutcome = recent.slope < -opts.flatEpsilonPctPerDay ? "not_filling" : "flat";
    return {
      ...base,
      outcome: regime,
      slopePctPerDay: round(recent.slope, 4),
      limitation: `growth stopped inside the retained window: ${round(slope, 2)} %/day across the full ${round(coveredDays, 1)} days but ${round(recent.slope, 2)} %/day over the most recent half, so this reads as "${regime}" rather than a projection`,
      detail: {
        ...base.detail,
        regimeChange: true,
        fullWindowSlopePctPerDay: round(slope, 4),
        recentSlopePctPerDay: round(recent.slope, 4),
        recentCeilingPctPerDay: round(recentCeiling, 4),
      },
    };
  }

  // No degrees of freedom ⇒ no honest band exists, and a point estimate without
  // a band is a guess with extra steps.
  if (fit.slopeSe === null) {
    return { ...base, outcome: "uncertain", detail: { ...base.detail, reason: "no degrees of freedom for an error estimate" } };
  }

  // Invert the slope's confidence interval. If the LOWER bound on the slope
  // touches zero the data cannot rule out "not filling", and the honest verdict
  // is `uncertain`, not a projection wearing a big ±.
  const slopeLo = slope - opts.bandSigma * fit.slopeSe;
  const slopeHi = slope + opts.bandSigma * fit.slopeSe;
  if (slopeLo <= 0) {
    return { ...base, outcome: "uncertain", detail: { ...base.detail, slopeLo: round(slopeLo, 4), slopeHi: round(slopeHi, 4) } };
  }

  // Days = remaining percent / slope. Conservative on both axes at once:
  // slowest plausible slope against the most remaining percent, and fastest
  // plausible slope against the least.
  const residSe = fit.fittedSeAt(lastX);
  const point = remaining / slope;
  const rawLo = (remaining - opts.bandSigma * residSe) / slopeHi;
  const rawHi = (remaining + opts.bandSigma * residSe) / slopeLo;

  const clamp = (v: number): number => Math.min(Math.max(v, 0), opts.maxHorizonDays);
  const daysLo = clamp(round(Math.min(rawLo, point), 1));
  const daysHi = clamp(round(Math.max(rawHi, point), 1));
  const capped = point > opts.maxHorizonDays;

  return {
    ...base,
    outcome: "projection",
    daysRemaining: clamp(round(point, 1)),
    daysLo,
    daysHi,
    capped,
    limitation: capped ? `projection exceeds the ${opts.maxHorizonDays}-day horizon this install supports; treat as "not soon"` : limitation,
  };
}

/** Load-baseline conclusion. Same rule as disk: only `abnormal` is an opinion. */
export type LoadOutcome =
  /** Current load sits inside the retained window's normal spread. */
  | "normal"
  /** Current load is `zThreshold` robust sigmas above typical. */
  | "abnormal"
  /** Samples exist but fewer than `minSamples`. */
  | "insufficient_data"
  /** Nothing retained for this host at all. */
  | "no_data";

export interface LoadBaseline {
  outcome: LoadOutcome;
  /** Load per core at the newest sample. */
  currentPerCore: number | null;
  /** Typical (median) load per core over the retained window. */
  typicalPerCore: number | null;
  /** Robust scale of the window; the denominator of `zScore`. */
  spreadPerCore: number | null;
  /** How many robust sigmas the newest sample sits above typical. */
  zScore: number | null;
  samplesUsed: number;
  coveredDays: number;
  horizonSupported: boolean;
  limitation: string | null;
  /** Always false here — see rule 5 in the header. */
  seasonalityModeled: boolean;
  /** UTC hour with the highest median load. Display only; never feeds the flag. */
  busiestHourUtc: number | null;
  /** Age of the newest sample in hours, so the UI can say "stale". */
  currentAgeHours: number | null;
}

export interface LoadOpts {
  minSamples: number;
  /** Robust z beyond which the current load is called abnormal. */
  zThreshold: number;
  /** Retention in days, for the honest `horizonSupported` answer. */
  retentionDays: number;
  /** Retention below which "baselines over 14 days" cannot be claimed. */
  baselineDays: number;
  /**
   * Floor for the robust spread. A host with a constant load has MAD exactly 0,
   * and dividing by 0 turns any jitter into infinite abnormality. A floor
   * proportional to the level, plus a small absolute term for idle hosts, keeps
   * the z-scale meaningful without inventing variance out of nothing.
   */
  minSpreadPerCore: number;
  /** A "current" reading older than this is not current; nothing is flagged. */
  maxCurrentAgeHours: number;
}

/**
 * Typical-vs-now load with a MAD z-score, expressed per core.
 *
 * Per core, because "load 4" is idle on a 64-core box and an outage on a 2-core
 * VM. Median rather than mean, because a two-week load series is dominated by
 * its own peaks: the mean of a busy-but-normal host sits far above what that
 * host is doing at any typical moment, which is precisely the quantity a
 * "typical load" figure has to be.
 *
 * `busiestHourUtc` is descriptive. It is computed because it answers the
 * operator's next question ("ok, and when is it normally busy?") without
 * pretending to feed the detector.
 */
export function loadBaseline(samples: LoadSample[], opts: LoadOpts, now: number): LoadBaseline {
  const usable = samples
    .filter((s) => Number.isFinite(s.at) && Number.isFinite(s.loadAvg1) && s.cores > 0)
    .sort((a, b) => a.at - b.at);

  if (usable.length === 0) {
    return {
      outcome: "no_data",
      currentPerCore: null,
      typicalPerCore: null,
      spreadPerCore: null,
      zScore: null,
      samplesUsed: 0,
      coveredDays: 0,
      horizonSupported: false,
      limitation: "no load samples retained for this host yet",
      seasonalityModeled: false,
      busiestHourUtc: null,
      currentAgeHours: null,
    };
  }

  const latest = usable[usable.length - 1]!;
  const coveredDays = (latest.at - usable[0]!.at) / DAY_MS;
  const perCore = usable.map((s) => s.loadAvg1 / s.cores);
  const centre = median(perCore);
  const spread = Math.max(medianAbsoluteDeviation(perCore, centre) * MAD_TO_SIGMA, opts.minSpreadPerCore, centre * 0.1);
  const current = latest.loadAvg1 / latest.cores;
  const currentAgeHours = (now - latest.at) / 3_600_000;

  const busiestHourUtc = peakHour(usable.map((s, i) => ({ hour: new Date(s.at).getUTCHours(), value: perCore[i]! })));

  const horizonSupported = coveredDays >= opts.baselineDays;
  const seasonalityNote =
    "daily seasonality is not modelled at this retention, so a legitimate nightly batch job reads as abnormal every night";
  const limitation = horizonSupported
    ? seasonalityNote
    : `needs ≥${opts.baselineDays} days of history for a 14-day baseline; this install keeps ${opts.retentionDays} days and this host has ${round(coveredDays, 1)}. ${seasonalityNote}`;

  const base: LoadBaseline = {
    outcome: "insufficient_data",
    currentPerCore: round(current, 3),
    typicalPerCore: round(centre, 3),
    spreadPerCore: round(spread, 3),
    zScore: null,
    samplesUsed: usable.length,
    coveredDays: round(coveredDays, 2),
    horizonSupported,
    limitation,
    seasonalityModeled: false,
    busiestHourUtc,
    currentAgeHours: round(currentAgeHours, 2),
  };

  if (usable.length < opts.minSamples) {
    return { ...base, limitation: `needs ≥${opts.minSamples} samples; ${usable.length} available` };
  }

  const z = (current - centre) / spread;
  // A stale "current" is not a current condition: a host unreachable for a week
  // must not be flagged on the strength of its last good sample.
  if (currentAgeHours > opts.maxCurrentAgeHours) {
    return { ...base, zScore: round(z, 2), limitation: `newest sample is ${round(currentAgeHours, 1)} h old, so this is not a current reading` };
  }
  return { ...base, outcome: z > opts.zThreshold ? "abnormal" : "normal", zScore: round(z, 2) };
}

/** Hour of day (UTC) whose median value is highest. Ties resolve to the earliest. */
function peakHour(series: { hour: number; value: number }[]): number | null {
  if (series.length === 0) return null;
  const byHour = new Map<number, number[]>();
  for (const p of series) {
    const arr = byHour.get(p.hour);
    if (arr) arr.push(p.value);
    else byHour.set(p.hour, [p.value]);
  }
  let best: number | null = null;
  let bestMedian = -Infinity;
  for (const hour of [...byHour.keys()].sort((a, b) => a - b)) {
    const m = median(byHour.get(hour)!);
    if (m > bestMedian) {
      bestMedian = m;
      best = hour;
    }
  }
  return best;
}

/**
 * Urgency ordering for the list view. A real projection sorts by ascending days;
 * everything merely-unmeasurable sorts below it; non-predictions sort last. A
 * `flat` mount must never outrank one projected to fill in 3 days, and a `null`
 * daysRemaining must not sort as 0 and hijack the top of the page.
 */
export function forecastUrgencyRank(f: { outcome: string; daysRemaining: number | null }): number {
  if (f.outcome === "projection") return f.daysRemaining === null ? Number.MAX_SAFE_INTEGER : f.daysRemaining;
  if (f.outcome === "abnormal") return Number.MAX_SAFE_INTEGER - 1;
  if (f.outcome === "uncertain") return Number.MAX_SAFE_INTEGER - 2;
  if (f.outcome === "insufficient_data" || f.outcome === "no_data") return Number.MAX_SAFE_INTEGER - 3;
  return Number.MAX_SAFE_INTEGER - 4;
}
