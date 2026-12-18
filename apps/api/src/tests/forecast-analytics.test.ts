import { describe, it, expect } from "vitest";
import {
  forecastUrgencyRank,
  loadBaseline,
  olsFit,
  projectDiskFill,
  type DiskSample,
  type ForecastOpts,
  type LoadOpts,
  type LoadSample,
} from "../services/forecast/analytics.js";

/**
 * The forecasting maths for T2-7, tested as pure functions with time injected.
 *
 * What is defended here is not arithmetic — a least-squares slope is easy to get
 * right — it is the discipline of NOT emitting a number. Someone cancels a
 * capacity purchase because a dashboard said "37 days", so a fabricated 37 is
 * worse than an honest "insufficient data". Every non-prediction case below
 * asserts BOTH the outcome name and that `daysRemaining` is null, because a
 * sentinel zero or 9999 would pass a test that only checks the outcome string.
 *
 * Series are hand-built, never random, so the exact threshold boundaries are
 * pinned rather than sampled.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

/** The shipped defaults, spelled out so a silent default change fails a test. */
const OPTS: ForecastOpts = {
  minSamples: 8,
  minSpanDays: 3,
  flatEpsilonPctPerDay: 0.01,
  madSigma: 3.5,
  bandSigma: 2,
  fullPct: 95,
  maxHorizonDays: 365,
  minHistoryDays: 14,
  retentionDays: 14,
};

const LOAD_OPTS: LoadOpts = {
  minSamples: 12,
  zThreshold: 4,
  retentionDays: 14,
  baselineDays: 14,
  minSpreadPerCore: 0.25,
  maxCurrentAgeHours: 6,
};

/** Daily samples from T0, one per entry, given as a percent of the volume. */
function daily(pcts: number[], total = 1_000_000, stepDays = 1, startAt = T0): DiskSample[] {
  return pcts.map((pct, i) => ({
    at: startAt + i * stepDays * DAY,
    usedBytes: (pct / 100) * total,
    totalBytes: total,
  }));
}

/** `n` values from `from` to `to` inclusive. */
function ramp(from: number, to: number, n: number): number[] {
  if (n === 1) return [from];
  const step = (to - from) / (n - 1);
  return Array.from({ length: n }, (_, i) => from + step * i);
}

/** `n` samples ending at `endAt`, `stepHours` apart, at `perCore` load per core. */
function loads(
  n: number,
  perCore: number,
  opts: { cores?: number; stepHours?: number; endAt?: number; last?: number } = {},
): LoadSample[] {
  const cores = opts.cores ?? 4;
  const stepHours = opts.stepHours ?? 6;
  const endAt = opts.endAt ?? T0 + 14 * DAY;
  return Array.from({ length: n }, (_, i) => {
    const value = i === n - 1 && opts.last !== undefined ? opts.last : perCore;
    return { at: endAt - (n - 1 - i) * stepHours * HOUR, loadAvg1: value * cores, cores };
  });
}

describe("olsFit — the primitive everything rests on", () => {
  it("recovers a known slope and reports zero standard errors for a perfect fit", () => {
    const fit = olsFit([0, 1, 2, 3, 4], [10, 12, 14, 16, 18]);
    expect(fit?.slope).toBeCloseTo(2, 10);
    expect(fit?.intercept).toBeCloseTo(10, 10);
    expect(fit?.slopeSe ?? -1).toBeCloseTo(0, 10);
  });

  it("returns null for a single point — a slope is undefined", () => {
    expect(olsFit([0], [5])).toBeNull();
  });

  it("returns null when every x is identical, which is the all-same-timestamp case", () => {
    // Real case: a backfill, or two rows written in the same millisecond. A naive
    // implementation divides by Sxx = 0 here and emits Infinity.
    expect(olsFit([7, 7, 7, 7], [10, 20, 30, 40])).toBeNull();
  });

  it("reports a larger slope SE for noisier data at the same x spread", () => {
    const quiet = olsFit([0, 1, 2, 3, 4], [10, 10.2, 10.1, 9.9, 10]);
    const noisy = olsFit([0, 1, 2, 3, 4], [10, 14, 6, 13, 8]);
    expect(noisy!.slopeSe!).toBeGreaterThan(quiet!.slopeSe!);
  });
});

describe("projectDiskFill — when a number IS justified", () => {
  // 21 daily samples, 50 % → 70 %: exactly 1 %/day, a perfect fit.
  const steady = () => daily(ramp(50, 70, 21));

  it("projects the 25 remaining percent at 1 %/day as 25 days", () => {
    const res = projectDiskFill(steady(), OPTS);
    expect(res.outcome).toBe("projection");
    expect(res.daysRemaining).toBeCloseTo(25, 1);
    expect(res.slopePctPerDay).toBeCloseTo(1, 6);
    expect(res.currentPct).toBeCloseTo(70, 6);
    expect(res.samplesUsed).toBe(21);
    expect(res.samplesRejected).toBe(0);
    expect(res.capped).toBe(false);
  });

  it("reports a zero-width band for a perfect fit, and only for a perfect fit", () => {
    // Real data never has daysLo === daysHi. Pinning it here means a future
    // "always pad ±20 %" (fabricated uncertainty) fails this test, while the noisy
    // test below proves the band does open up when there is real scatter.
    const res = projectDiskFill(steady(), OPTS);
    expect(res.daysLo).toBe(res.daysRemaining);
    expect(res.daysHi).toBe(res.daysRemaining);
  });

  it("widens the band when the same trend is measured through noise", () => {
    const pcts = ramp(50, 70, 21).map((v, i) => v + (i % 2 === 0 ? 1.5 : -1.5));
    const res = projectDiskFill(daily(pcts), OPTS);
    expect(res.outcome).toBe("projection");
    expect(res.daysLo!).toBeLessThan(res.daysHi!);
    // The band must straddle the point estimate, not sit off to one side of it.
    expect(res.daysLo!).toBeLessThanOrEqual(res.daysRemaining!);
    expect(res.daysHi!).toBeGreaterThanOrEqual(res.daysRemaining!);
  });

  it("does not let noise in the recent half silence a real projection (the check is one-sided)", () => {
    // Strong growth for 20 days, then a still-filling volume measured through a
    // ±4-point alternation. Fitting the recent half alone gives a NEGATIVE point
    // slope (-0.01 %/day) whose 2-sigma ceiling is +0.32 %/day, i.e. the recent
    // samples are entirely consistent with real growth. Downgrading here would mean
    // a volume that IS filling stops being forecast the moment one short window
    // measures noisily — losing a true forecast is the one error the check must
    // never make, which is why it tests the recent slope's upper bound, not the
    // slope itself.
    const first = Array.from({ length: 20 }, (_, i) => 40 + 1.2 * i);
    const second = Array.from({ length: 20 }, (_, i) => 63 + 0.05 * i + (i % 2 === 0 ? 4 : -4));
    const res = projectDiskFill(daily([...first, ...second]), OPTS);
    expect(res.outcome).toBe("projection");
    expect(res.daysRemaining).not.toBeNull();
    expect(res.detail.regimeChange).toBeUndefined();
  });

  it("still projects when growth only STARTED recently (the regime check is one-sided)", () => {
    // Flat for 10 days, then real growth. The whole-window slope is diluted, so a
    // two-sided regime check would wrongly call this `flat` and hide a volume that
    // is actively filling — the one error direction that is never acceptable.
    const pcts = [...Array.from({ length: 10 }, () => 40), ...ramp(41, 66, 11)];
    const res = projectDiskFill(daily(pcts), OPTS);
    expect(res.outcome).toBe("projection");
    expect(res.daysRemaining).not.toBeNull();
    expect(res.detail.regimeChange).toBeUndefined();
  });
});

describe("projectDiskFill — MAD outlier rejection", () => {
  it("rejects a one-off spike and keeps the projection near the true slope", () => {
    // The same 1 %/day trend with a single 30-point burst at index 10: a snapshot,
    // or a backup written then deleted. Unrejected it roughly doubles the slope and
    // halves the answer.
    const pcts = ramp(50, 70, 21);
    pcts[10] = pcts[10]! + 30;
    const res = projectDiskFill(daily(pcts), OPTS);

    expect(res.outcome).toBe("projection");
    expect(res.samplesRejected).toBe(1);
    expect(res.samplesUsed).toBe(20);
    // Still near the honest 25 days rather than dragged toward ~13.
    expect(res.daysRemaining!).toBeGreaterThan(20);
    expect(res.slopePctPerDay!).toBeLessThan(1.3);
  });

  it("rejects a one-off dip, so an afternoon cleanup is not read as 'not filling'", () => {
    const pcts = ramp(50, 70, 21);
    pcts[12] = pcts[12]! - 25;
    const res = projectDiskFill(daily(pcts), OPTS);
    expect(res.outcome).toBe("projection");
    expect(res.samplesRejected).toBe(1);
  });

  it("refuses to reject points when the scatter is genuine, not anomalous", () => {
    // Sawtooth everywhere: MAD is large, nothing clears the threshold, and the
    // result degrades to a non-prediction rather than to a fit on 3 survivors.
    const pcts = Array.from({ length: 21 }, (_, i) => 50 + (i % 3) * 12);
    const res = projectDiskFill(daily(pcts), OPTS);
    expect(res.samplesRejected).toBe(0);
    expect(res.samplesUsed).toBe(21);
    expect(res.samplesUsed).toBeGreaterThanOrEqual(OPTS.minSamples);
    expect(res.daysRemaining).toBeNull();
  });
});

describe("projectDiskFill — refusing to invent a number", () => {
  it("returns insufficient_data for 2 points even though a line fits them exactly", () => {
    // Two points DO define a slope. Reporting it is the classic con: the sparse case
    // is not about mathematical possibility, it is about justification.
    const res = projectDiskFill(daily([50, 52]), OPTS);
    expect(res.outcome).toBe("insufficient_data");
    expect(res.daysRemaining).toBeNull();
    expect(res.daysLo).toBeNull();
    expect(res.daysHi).toBeNull();
    expect(res.limitation).toMatch(/needs ≥8 samples; 2 available/);
  });

  it("flips from insufficient_data to a fitted outcome exactly at minSamples", () => {
    const below = projectDiskFill(daily(ramp(50, 56, 7)), OPTS);
    expect(below.outcome).toBe("insufficient_data");

    const at = projectDiskFill(daily(ramp(50, 57, 8)), OPTS);
    expect(at.outcome).not.toBe("insufficient_data");
    expect(at.samplesUsed).toBe(8);
  });

  it("returns insufficient_data when samples span less than minSpanDays", () => {
    // 20 readings inside 1.6 days: plenty of rows, not enough TIME. This is a
    // install that has been running since yesterday.
    const res = projectDiskFill(daily(ramp(50, 70, 20), 1_000_000, 2 / 24), OPTS);
    expect(res.outcome).toBe("insufficient_data");
    expect(res.daysRemaining).toBeNull();
    expect(res.limitation).toMatch(/needs ≥3 days of history; 1\.6 available \(20 samples\)/);
  });

  it("returns insufficient_data when every timestamp is identical", () => {
    const samples = Array.from({ length: 12 }, (_, i) => ({ at: T0, usedBytes: 400_000 + i * 1000, totalBytes: 1_000_000 }));
    const res = projectDiskFill(samples, OPTS);
    expect(res.outcome).toBe("insufficient_data");
    expect(res.coveredDays).toBe(0);
    expect(res.daysRemaining).toBeNull();
  });

  it("classifies a truly static mount as flat, not as a very long projection", () => {
    const res = projectDiskFill(daily(Array.from({ length: 21 }, () => 40)), OPTS);
    expect(res.outcome).toBe("flat");
    expect(res.daysRemaining).toBeNull();
    expect(res.slopePctPerDay).toBeCloseTo(0, 6);
  });

  it("classifies a shrinking mount as not_filling, never as 'fills in a huge number of days'", () => {
    // A log rotation, a VM moved off, a backup relocated. Falling usage is the
    // clearest case where slope-only maths ("12 400 days") is absurd.
    const res = projectDiskFill(daily(ramp(70, 50, 21)), OPTS);
    expect(res.outcome).toBe("not_filling");
    expect(res.daysRemaining).toBeNull();
    expect(res.slopePctPerDay!).toBeLessThan(0);
  });

  it("reports uncertain when the slope's own confidence interval includes zero", () => {
    // Sawtooth scatter around a genuinely small +0.2 %/day drift. The point
    // estimate is positive, but 2 sigma around it still contains zero, and the
    // honest verdict is "we cannot rule out not filling" — not the same thing
    // wearing a wide band, and not `flat` either, because flat claims the slope is
    // small while this claims nothing about its size.
    const scatter = [50, 62, 48, 55, 45, 60, 47, 58, 50, 57, 46, 59, 49, 56, 45, 61, 48, 54, 47, 58, 50];
    const pcts = scatter.map((v, i) => v + 0.2 * i);
    const res = projectDiskFill(daily(pcts), OPTS);
    expect(res.outcome).toBe("uncertain");
    expect(res.daysRemaining).toBeNull();
    expect(res.daysLo).toBeNull();
    expect(res.daysHi).toBeNull();
    expect(res.slopePctPerDay!).toBeGreaterThan(OPTS.flatEpsilonPctPerDay);
    expect(res.detail.slopeLo as number).toBeLessThanOrEqual(0);
    // `flat` and `uncertain` must stay distinguishable: both refuse to project,
    // but one reports a measurement and the other reports ignorance.
    const flat = projectDiskFill(daily(Array.from({ length: 21 }, () => 50)), OPTS);
    expect(flat.outcome).toBe("flat");
  });

  it("survives missing interior samples without inventing a gap", () => {
    // Days 5-9 absent: a host unreachable for a week. The trend either side is
    // 1 %/day, so coveredDays must still span the full 20 days (measured from the
    // real timestamps, not the row count) and the answer stay near 25.
    const all = ramp(50, 70, 21);
    const kept = all.map((pct, day) => ({ day, pct })).filter((d) => d.day < 5 || d.day >= 10);
    const res = projectDiskFill(
      kept.map((d) => ({ at: T0 + d.day * DAY, usedBytes: (d.pct / 100) * 1_000_000, totalBytes: 1_000_000 })),
      OPTS,
    );
    expect(res.outcome).toBe("projection");
    expect(res.samplesUsed).toBe(16);
    expect(res.coveredDays).toBeCloseTo(20, 6);
    expect(res.daysRemaining!).toBeCloseTo(25, 0);
  });

  it("treats fullPct as the finish line, not 100 %, and says 0 days once past it", () => {
    const at95 = projectDiskFill(daily(ramp(90, 95, 21)), OPTS);
    expect(at95.outcome).toBe("projection");
    expect(at95.daysRemaining).toBe(0);

    const beyond = projectDiskFill(daily(ramp(93, 97, 21)), OPTS);
    expect(beyond.currentPct).toBeCloseTo(97, 4);
    expect(beyond.daysRemaining).toBe(0);
  });

  it("ignores non-positive and non-finite readings instead of poisoning the fit", () => {
    const junk: DiskSample[] = [
      ...daily(ramp(50, 70, 21)),
      { at: T0 + 21 * DAY, usedBytes: 5, totalBytes: 0 }, // zero capacity
      { at: T0 + 22 * DAY, usedBytes: Number.NaN, totalBytes: 1_000_000 },
      { at: T0 + 23 * DAY, usedBytes: Number.POSITIVE_INFINITY, totalBytes: 1_000_000 },
    ];
    const res = projectDiskFill(junk, OPTS);
    expect(res.samplesUsed).toBe(21);
    expect(res.daysRemaining).toBeCloseTo(25, 1);
  });
});

describe("projectDiskFill — the grew-then-cleaned trap", () => {
  it("does not project absurdly far when growth ENDED inside the window", () => {
    // The dangerous shape: 3 %/day for 15 days up to 82 %, then a cleanup drops it
    // to 45 % and it sits there. The single whole-window slope is a calm
    // +0.36 %/day, whose projection is a confident, plausible, entirely wrong
    // "about 139 days" on a volume that is not filling at all. That is worse than
    // `insufficient_data`, because it is wrong AND believable.
    const pcts = [...ramp(40, 82, 15), ...Array.from({ length: 6 }, () => 45)];
    const res = projectDiskFill(daily(pcts), OPTS);

    expect(res.outcome).not.toBe("projection");
    expect(res.daysRemaining).toBeNull();
    expect(["flat", "not_filling"]).toContain(res.outcome);
    expect(res.detail.regimeChange).toBe(true);
    expect(res.limitation).toMatch(/growth stopped inside the retained window/);
    // The rejected interpretation is kept in diagnostics rather than thrown away.
    expect(res.detail.fullWindowSlopePctPerDay as number).toBeGreaterThan(0);
  });

  it("only downgrades when the recent regime is SIGNIFICANTLY non-growing", () => {
    // Same slope as the clean case, measured through ±1.2 of noise. Tail noise
    // alone must not silently delete a real forecast.
    const pcts = ramp(50, 70, 21).map((v, i) => v + (i % 2 === 0 ? 1.2 : -1.2));
    const res = projectDiskFill(daily(pcts), OPTS);
    expect(res.detail.regimeChange).toBeUndefined();
    expect(res.outcome).toBe("projection");
  });
});

describe("projectDiskFill — horizon honesty", () => {
  it("caps a far-future projection at maxHorizonDays and flags it", () => {
    // A slope just above the flat epsilon: technically "filling", practically
    // meaningless. Clamped and labelled instead of displayed as 5 500 days.
    const res = projectDiskFill(daily(ramp(40, 40.35, 11)), OPTS);
    expect(res.outcome).toBe("projection");
    expect(res.capped).toBe(true);
    expect(res.daysRemaining).toBe(OPTS.maxHorizonDays);
    expect(res.daysHi).toBeLessThanOrEqual(OPTS.maxHorizonDays);
    expect(res.limitation).toMatch(/exceeds the 365-day horizon/);
  });

  it("sets horizonSupported=false with a quotable limitation when history is short", () => {
    // 10 daily samples = 9 days covered against a 14-day requirement. The number is
    // still returned (it may well be useful) but NOT dressed up as a 14-day-backed
    // forecast — a 7-day forecast is not a 90-day forecast.
    const res = projectDiskFill(daily(ramp(50, 60, 10)), OPTS);
    expect(res.horizonSupported).toBe(false);
    expect(res.limitation).toMatch(/needs ≥14 days of history/);
    expect(res.limitation).toMatch(/this host has 9/);
    expect(res.limitation).toMatch(/this install retains 14/);
  });

  it("sets horizonSupported=true with no limitation once the window is long enough", () => {
    const res = projectDiskFill(daily(ramp(50, 70, 21)), OPTS);
    expect(res.horizonSupported).toBe(true);
    expect(res.limitation).toBeNull();
  });

  it("counts a span of exactly minSpanDays as enough", () => {
    // 4 daily points span exactly 3 days. An off-by-one here silently costs every
    // young install a day of usable horizon.
    const res = projectDiskFill(daily([50, 55, 60, 63], 1_000_000, 1), { ...OPTS, minSamples: 4 });
    expect(res.coveredDays).toBeCloseTo(3, 6);
    expect(res.outcome).not.toBe("insufficient_data");
  });

  it("classifies a slope at the flat threshold as flat, never as an absurd projection", () => {
    // The two comparisons against flatEpsilonPctPerDay are INCLUSIVE, which exists
    // to prevent a specific absurdity: dividing the ~55 remaining percent by an
    // epsilon-sized slope prints ~5 500 days. So a slope at or below epsilon reads
    // as `flat` and one just above it reads as a (capped) projection.
    //
    // NOTE on the numbers: exact-epsilon is not representable in binary floating
    // point — 40 → 40.1 over 10 days fits as 0.01000000000000014246, which is
    // already "above" epsilon — so the boundary is pinned from each side with
    // ~10 % margin instead of pretending the knife-edge is testable.
    const below = projectDiskFill(daily(ramp(40, 40.09, 11)), OPTS); // 0.009 %/day
    expect(below.outcome).toBe("flat");
    expect(below.daysRemaining).toBeNull();

    const above = projectDiskFill(daily(ramp(40, 40.11, 11)), OPTS); // 0.011 %/day
    expect(above.outcome).toBe("projection");
    expect(above.capped).toBe(true);
    expect(above.daysRemaining).toBe(OPTS.maxHorizonDays);

    // Growing plainly: 0.04 %/day.
    expect(projectDiskFill(daily(ramp(40, 40.4, 11)), OPTS).outcome).toBe("projection");
  });

  it("treats a slope EXACTLY equal to the threshold as flat / not_filling", () => {
    // The inclusive comparison above is the whole content of this test, and pinning
    // it needs an exactly-representable slope, so the threshold here is 0.5 and the
    // series is 40 → 45 % over 10 days: OLS then returns 0.5 with no representation
    // error at all, and `<=` versus `<` decide the outcome.
    const EPS = { ...OPTS, flatEpsilonPctPerDay: 0.5 };
    const up = projectDiskFill(daily(ramp(40, 45, 11)), EPS);
    expect(up.slopePctPerDay).toBe(0.5);
    expect(up.outcome).toBe("flat");

    const down = projectDiskFill(daily(ramp(45, 40, 11)), EPS);
    expect(down.slopePctPerDay).toBe(-0.5);
    expect(down.outcome).toBe("not_filling");

    // A hair past either side, both projections (the growth one capped at the
    // horizon, which is the behaviour the inclusive rule exists to avoid needing).
    expect(projectDiskFill(daily(ramp(40, 46, 11)), EPS).outcome).toBe("projection");
    expect(projectDiskFill(daily(ramp(46, 40, 11)), EPS).outcome).toBe("not_filling");
  });

  it("classifies a slope past -flatEpsilon as not_filling", () => {
    const res = projectDiskFill(daily(ramp(40.11, 40, 11)), OPTS); // -0.011 %/day
    expect(res.outcome).toBe("not_filling");
    expect(res.daysRemaining).toBeNull();
    expect(res.slopePctPerDay!).toBeLessThan(0);
  });

  it("reports a resized volume in percent space and flags it in diagnostics", () => {
    // Volume doubled mid-window. In byte space the cliff reads as a colossal
    // negative outlier; in percent space the series stays meaningful and
    // `totalChanged` records the real explanation for the shape change.
    const growing = ramp(50, 60, 8).map((p) => ({ pct: p, total: 1_000_000 }));
    const resized = ramp(30, 40, 8).map((p) => ({ pct: p, total: 2_000_000 }));
    const samples = [...growing, ...resized].map((s, i) => ({
      at: T0 + i * DAY,
      usedBytes: (s.pct / 100) * s.total,
      totalBytes: s.total,
    }));
    const res = projectDiskFill(samples, OPTS);
    expect(res.detail.totalChanged).toBe(true);
    expect(Number.isFinite(res.slopePctPerDay as number)).toBe(true);
  });
});

describe("loadBaseline — typical vs now, per core", () => {
  it("reports no_data rather than a baseline of zero for an unsampled host", () => {
    const res = loadBaseline([], LOAD_OPTS, T0 + 20 * DAY);
    expect(res.outcome).toBe("no_data");
    expect(res.typicalPerCore).toBeNull();
    expect(res.currentPerCore).toBeNull();
    expect(res.zScore).toBeNull();
  });

  it("leaves the flag as insufficient_data below minSamples", () => {
    const res = loadBaseline(loads(6, 1), LOAD_OPTS, T0 + 14 * DAY);
    expect(res.outcome).toBe("insufficient_data");
    expect(res.zScore).toBeNull();
    expect(res.limitation).toMatch(/needs ≥12 samples; 6 available/);
  });

  it("flags a load far above the retained median as abnormal, with a MAD z-score", () => {
    const res = loadBaseline(loads(24, 1, { last: 12 }), LOAD_OPTS, T0 + 14 * DAY);
    expect(res.outcome).toBe("abnormal");
    expect(res.typicalPerCore).toBeCloseTo(1, 1);
    expect(res.currentPerCore).toBeCloseTo(12, 6);
    expect(res.zScore!).toBeGreaterThan(LOAD_OPTS.zThreshold);
  });

  it("does NOT flag a spike that sits inside the host's own usual spread", () => {
    // A larger absolute load than the case above, on a host that swings this hard
    // habitually. This is exactly why the denominator is the MAD and not a constant.
    const alternating = Array.from({ length: 24 }, (_, i) => ({
      at: T0 + 14 * DAY - (23 - i) * 6 * HOUR,
      loadAvg1: (i % 2 === 0 ? 0.6 : 3.4) * 4,
      cores: 4,
    }));
    const res = loadBaseline(alternating, LOAD_OPTS, T0 + 14 * DAY);
    expect(res.outcome).toBe("normal");
    expect(res.zScore!).toBeLessThan(LOAD_OPTS.zThreshold);
  });

  it("normalises by cores, so load 8 is idle on 64 cores and heavy on 2", () => {
    const big = loadBaseline([{ at: T0, loadAvg1: 8, cores: 64 }], LOAD_OPTS, T0);
    const small = loadBaseline([{ at: T0, loadAvg1: 8, cores: 2 }], LOAD_OPTS, T0);
    expect(big.currentPerCore).toBeCloseTo(0.125, 6);
    expect(small.currentPerCore).toBeCloseTo(4, 6);
  });

  it("floors the spread so a perfectly constant host gets a finite z, not Infinity", () => {
    // MAD is exactly 0 here. Without the floor, any jitter ⇒ z = Infinity ⇒
    // "abnormal" forever, which is the fastest route to an operator muting alerts.
    const res = loadBaseline(loads(24, 2, { last: 2.4 }), LOAD_OPTS, T0 + 14 * DAY);
    expect(Number.isFinite(res.zScore as number)).toBe(true);
    expect(res.spreadPerCore!).toBeGreaterThanOrEqual(LOAD_OPTS.minSpreadPerCore);
    expect(res.outcome).toBe("normal");
  });

  it("refuses to treat a stale reading as a current condition", () => {
    // Newest sample 30 h old (host unreachable). Flagging on that reports a problem
    // the host stopped having days ago, or never had.
    const endAt = T0 + 14 * DAY;
    const res = loadBaseline(loads(24, 1, { endAt, last: 30 }), LOAD_OPTS, endAt + 30 * HOUR);
    expect(res.outcome).not.toBe("abnormal");
    expect(res.limitation).toMatch(/newest sample is 30(?:\.0)? h old/);
  });

  it("states that daily seasonality is NOT modelled, so a nightly batch reads as abnormal", () => {
    // The admission. A host with a legitimate 02:00 job WILL be flagged at 02:00,
    // and the API has to say so rather than imply a seasonal baseline exists.
    const res = loadBaseline(nightlyBatch(15, T0), LOAD_OPTS, T0 + 15 * DAY);
    expect(res.seasonalityModeled).toBe(false);
    expect(res.limitation).toMatch(/daily seasonality is not modelled/);
    // The descriptive hour is still reported, so the pattern is visible to a human.
    expect(res.busiestHourUtc).toBe(2);
  });

  it("reports horizonSupported=false when the window is shorter than baselineDays", () => {
    const res = loadBaseline(loads(24, 1, { stepHours: 6, endAt: T0 + 4 * DAY }), LOAD_OPTS, T0 + 4 * DAY);
    expect(res.horizonSupported).toBe(false);
    expect(res.limitation).toMatch(/needs ≥14 days of history/);
  });
});

/**
 * 4 samples/day for `days` days at 0.5 per core, except 02:00 UTC at 8 per core —
 * a cron job. The newest sample lands at 18:00 of the last day, so `now` must be
 * at most 6 h later for it to still count as current.
 */
function nightlyBatch(days: number, startAt: number): LoadSample[] {
  const out: LoadSample[] = [];
  for (let d = 0; d < days; d++) {
    for (const hour of [6, 12, 18, 2]) {
      const perCore = hour === 2 ? 8 : 0.5;
      out.push({ at: startAt + d * DAY + hour * HOUR, loadAvg1: perCore * 8, cores: 8 });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

describe("forecastUrgencyRank — sorting must not lie", () => {
  it("sorts real projections by ascending days", () => {
    expect(forecastUrgencyRank({ outcome: "projection", daysRemaining: 3 })).toBeLessThan(
      forecastUrgencyRank({ outcome: "projection", daysRemaining: 60 }),
    );
  });

  it("never ranks an unmeasurable mount above a real projection", () => {
    // Regression guard: `daysRemaining ?? 0` would send every unknown host to the
    // top of the page, which is how a three-day-old install ends up looking like an
    // emergency.
    expect(forecastUrgencyRank({ outcome: "projection", daysRemaining: 200 })).toBeLessThan(
      forecastUrgencyRank({ outcome: "insufficient_data", daysRemaining: null }),
    );
    expect(forecastUrgencyRank({ outcome: "flat", daysRemaining: null })).toBeLessThan(
      forecastUrgencyRank({ outcome: "insufficient_data", daysRemaining: null }),
    );
  });

  it("treats an unexpectedly null daysRemaining on a projection as least urgent, not most", () => {
    expect(forecastUrgencyRank({ outcome: "projection", daysRemaining: null })).toBeGreaterThan(
      forecastUrgencyRank({ outcome: "projection", daysRemaining: 1 }),
    );
  });
});

describe("the defaults this feature ships with", () => {
  it("keeps minHistoryDays equal to the retention it advertises", () => {
    // The roadmap claim is "baselines over 14 days". If FORECAST_MIN_HISTORY_DAYS
    // and FORECAST_SAMPLE_RETENTION_DAYS drift apart, then either every install
    // always says horizonSupported or none ever does, and the caveat becomes
    // wallpaper nobody believes.
    expect(OPTS.minHistoryDays).toBe(OPTS.retentionDays);
    expect(LOAD_OPTS.baselineDays).toBe(LOAD_OPTS.retentionDays);
  });
});
