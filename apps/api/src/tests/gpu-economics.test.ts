import { describe, it, expect } from "vitest";
import {
  MIN_WINDOW_COVERAGE,
  costPerToken,
  fleetTotals,
  formatCostPerToken,
  idleFromAggregates,
  idleVerdict,
  maxOf,
  meanUtil,
  monthlyCost,
  rightSizeFleet,
  sustainedLowUtil,
  type UtilSample,
} from "../services/gpu/economics.js";

/**
 * The economics of T1-1, tested as pure functions with time injected.
 *
 * The invariants that matter are all about NOT lying: missing data is never
 * "idle", dollars are never $0 because a price is unknown, and a single busy
 * sample inside the window breaks a quiet run. A GPU billed by the hour is the
 * one place where a fabricated zero costs real money.
 */

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 2, 4, 12, 0, 0);

/** `n` samples ending at `endAt`, spaced `everyMinutes` apart, all at `util`. */
function series(n: number, util: number | null, everyMinutes = 5, endAt = NOW): UtilSample[] {
  return Array.from({ length: n }, (_, i) => ({
    at: endAt - (n - 1 - i) * everyMinutes * 60_000,
    utilPct: util,
  }));
}

const OPTS = { thresholdPct: 5, sustainedHours: 6, windowHours: 24, now: NOW };

describe("sustainedLowUtil — the 'under 5% for 6 hours' alert maths", () => {
  it("calls a GPU idle only after a contiguous quiet run reaching back 6h", () => {
    // 85 samples at the real 15-minute sampler cadence ≈ 21 h of quiet.
    const res = sustainedLowUtil(series(85, 2, 15), OPTS);
    expect(res.verdict).toBe("idle");
    expect(res.runHours).toBeGreaterThanOrEqual(6);
    expect(res.reason).toBeNull();
  });

  it("says busy — not unknown — when the quiet run is real but too short", () => {
    const res = sustainedLowUtil(series(20, 2, 15), OPTS);
    expect(res.verdict).toBe("busy");
    expect(res.runHours).toBeLessThan(6);
    expect(res.reason).toMatch(/less than the 6h window/);
  });

  it("one sample above the threshold breaks the run", () => {
    const quiet = series(85, 2, 15);
    // Loud once, five hours before now: the trailing quiet run is real but too
    // short, so this is "busy", not "idle with a blip".
    const spiked = [...quiet.slice(0, 65), { at: quiet[65]!.at, utilPct: 61 }, ...quiet.slice(66)];
    const res = sustainedLowUtil(spiked, OPTS);
    expect(res.verdict).toBe("busy");
    expect(res.runHours).toBeLessThan(6);
    // The earlier quiet stretch is still visible for reporting.
    expect(res.longestRunHours).toBeGreaterThan(res.runHours);
  });

  it("treats the threshold as 'at or below' (5% is idle at threshold 5)", () => {
    expect(sustainedLowUtil(series(85, 5, 15), OPTS).verdict).toBe("idle");
    expect(sustainedLowUtil(series(85, 5.01, 15), OPTS).verdict).toBe("busy");
  });

  /**
   * The single most important case in this file: a GPU whose vendor reports no
   * utilization is NOT idle. Reading null as 0 would tell the operator to sell a
   * card that may be pegged at 100% all day.
   */
  it("reports unknown — never idle — when the vendor reports no utilization", () => {
    const res = sustainedLowUtil(series(85, null, 5), OPTS);
    expect(res.verdict).toBe("unknown");
    expect(res.usableSamples).toBe(0);
    expect(res.reason).toMatch(/no utilization reported/);
    // And the same series read as 0% would have been reported idle — proving the
    // distinction is the null, not the low number.
    expect(sustainedLowUtil(series(85, 0, 15), OPTS).verdict).toBe("idle");
  });

  it("reports unknown when the newest sample is too old to describe now", () => {
    const old = series(85, 2, 15).map((s) => ({ ...s, at: s.at - 5 * HOUR }));
    const res = sustainedLowUtil(old, OPTS);
    expect(res.verdict).toBe("unknown");
    expect(res.reason).toMatch(/no sample for/);
  });

  it("reports unknown when the window is mostly empty", () => {
    const sparse: UtilSample[] = [
      { at: NOW - 3 * HOUR, utilPct: 1 },
      { at: NOW - 2 * HOUR, utilPct: 1 },
    ];
    const res = sustainedLowUtil(sparse, { ...OPTS, sustainedHours: 1 });
    expect(res.coverage).toBeLessThan(MIN_WINDOW_COVERAGE);
    expect(res.verdict).toBe("unknown");
    expect(res.reason).toMatch(/of the window has samples/);
  });

  it("ignores samples outside the window rather than counting them", () => {
    const ancient = series(50, 1, 15).map((s) => ({ ...s, at: s.at - 30 * HOUR }));
    const res = sustainedLowUtil([...ancient, ...series(85, 2, 15)], OPTS);
    expect(res.usableSamples).toBe(85);
    expect(res.verdict).toBe("idle");
  });

  it("returns unknown for an empty series", () => {
    const res = sustainedLowUtil([], OPTS);
    expect(res.verdict).toBe("unknown");
    expect(res.lastSeenAt).toBeNull();
    expect(res.reason).toBe("no samples in the window");
  });

  it("drops samples whose timestamp is unusable", () => {
    const res = sustainedLowUtil([{ at: NaN, utilPct: 1 }, { at: NOW, utilPct: 1 }], OPTS);
    expect(res.usableSamples).toBe(1);
  });
});

describe("idleVerdict — the single gate shared by both idle paths", () => {
  const base = { stalenessHours: 0, coverage: 1, sustainedHours: 6, windowHours: 24, everBusy: false };
  it("is idle when every gate passes", () => {
    expect(idleVerdict({ ...base, trailingRunHours: 6 })).toBe("idle");
  });
  it("is busy when not enough quiet time elapsed", () => {
    expect(idleVerdict({ ...base, trailingRunHours: 5.9, everBusy: true })).toBe("busy");
  });
  it("is unknown with no history at all rather than a confident 'busy'", () => {
    expect(idleVerdict({ ...base, trailingRunHours: 0, everBusy: false })).toBe("unknown");
  });
  it("is unknown when stale even after a long quiet run", () => {
    expect(idleVerdict({ ...base, trailingRunHours: 20, stalenessHours: 5 })).toBe("unknown");
  });
  it("is unknown when coverage is poor even after a long quiet run", () => {
    expect(idleVerdict({ ...base, trailingRunHours: 20, coverage: MIN_WINDOW_COVERAGE - 0.01 })).toBe("unknown");
  });
});

describe("idleFromAggregates — the SQL GROUP BY path must agree", () => {
  const agg = {
    usableSamples: 288,
    firstSeenAt: NOW - 24 * HOUR,
    lastSeenAt: NOW - 60_000,
    lastBusyAt: null as number | null,
  };
  it("says idle for a quiet window with no busy sample", () => {
    expect(idleFromAggregates(agg, OPTS).verdict).toBe("idle");
  });
  it("says busy when a busy sample sits inside the sustained window", () => {
    expect(idleFromAggregates({ ...agg, lastBusyAt: NOW - 2 * HOUR }, OPTS).verdict).toBe("busy");
  });
  it("still says idle when the only busy sample predates the sustained window", () => {
    expect(idleFromAggregates({ ...agg, lastBusyAt: NOW - 10 * HOUR }, OPTS).verdict).toBe("idle");
  });
  it("says unknown with no samples", () => {
    const res = idleFromAggregates({ ...agg, usableSamples: 0, firstSeenAt: null, lastSeenAt: null }, OPTS);
    expect(res.verdict).toBe("unknown");
    expect(res.reason).toBe("no samples in the window");
  });
  it("says unknown when the newest sample is stale", () => {
    expect(idleFromAggregates({ ...agg, lastSeenAt: NOW - 8 * HOUR }, OPTS).verdict).toBe("unknown");
  });
  /**
   * The two paths must not disagree: the alert uses the sample path and the
   * Prometheus export uses the aggregate path, so an operator would otherwise
   * see "idle" on a dashboard next to a resolved alert.
   */
  it("agrees with sustainedLowUtil on the same data", () => {
    for (const busyEndsAt of [8, 2]) {
      const samples = [...series(48, 80, 15, NOW - busyEndsAt * HOUR), ...series(85, 1, 15)];
      const bySamples = sustainedLowUtil(samples, OPTS);
      const lastBusyAt = samples.filter((s) => (s.utilPct ?? 0) > OPTS.thresholdPct).pop()!.at;
      const byAggregate = idleFromAggregates(
        {
          usableSamples: samples.length,
          firstSeenAt: samples[0]!.at,
          lastSeenAt: samples[samples.length - 1]!.at,
          lastBusyAt,
        },
        OPTS,
      );
      expect(byAggregate.verdict).toBe(bySamples.verdict);
      expect(bySamples.verdict).toBe(busyEndsAt === 8 ? "idle" : "busy");
    }
  });
});

describe("money maths", () => {
  it("never invents a cost for an unpriced GPU", () => {
    expect(monthlyCost(null, 8)).toBeNull();
    expect(monthlyCost(undefined, 8)).toBeNull();
    expect(monthlyCost(NaN, 8)).toBeNull();
    expect(monthlyCost(2.5, 0)).toBeNull();
  });

  it("prices a month at 730h by default", () => {
    expect(monthlyCost(2.5, 4)).toBe(7300);
  });

  it("computes $/token from $/GPU-hour and measured throughput", () => {
    // 3600 tok/s is 12.96M tokens in the hour the GPU costs $2, so a token is
    // 2/12_960_000 ≈ $1.54e-7 — i.e. ~$0.15 per million tokens, which is the
    // order of magnitude an operator would actually recognise.
    const perToken = costPerToken(2, 3600)!;
    expect(perToken).toBeCloseTo(2 / 12_960_000, 15);
    expect(1_000_000 * perToken).toBeCloseTo(0.1543, 3);
  });

  it("splits $/token over the GPUs one endpoint occupies", () => {
    expect(costPerToken(2, 3600, 4)).toBeCloseTo(4 * costPerToken(2, 3600)!, 12);
  });

  it("returns null $/token rather than an absurd number for an idle endpoint", () => {
    expect(costPerToken(2, 0)).toBeNull();
    expect(costPerToken(2, 0.0001)).toBeNull();
    expect(costPerToken(null, 3600)).toBeNull();
    // First probe has no counter delta yet.
    expect(costPerToken(2, null)).toBeNull();
  });

  it("formats sub-cent token prices without rounding them to $0.00", () => {
    expect(formatCostPerToken(0.000556)).toBe("USD 5.56e-4");
    expect(formatCostPerToken(0.02)).toBe("USD 0.0200");
    expect(formatCostPerToken(null)).toBeNull();
    expect(formatCostPerToken(0.02, "EUR")).toBe("EUR 0.0200");
  });

  it("means utilization over real readings and returns null for no data", () => {
    expect(meanUtil([10, 20, null, 30])).toBe(20);
    expect(meanUtil([null, null])).toBeNull();
    expect(meanUtil([])).toBeNull();
    expect(maxOf([1, null, 9])).toBe(9);
    expect(maxOf([null])).toBeNull();
  });
});

describe("rightSizeFleet", () => {
  it("sizes an idle-heavy fleet down to the work it actually carries", () => {
    // 8 GPUs at 20% ⇒ 1.6 GPU-equivalents ⇒ 3 at ~53%, 5 released.
    const r = rightSizeFleet({ gpuCount: 8, avgUtilPct: 20, targetUtilPct: 70, pricePerGpuHour: 2 });
    expect(r.recommendedGpuCount).toBe(3);
    expect(r.removableGpuCount).toBe(5);
    expect(r.savingPerMonth).toBe(5 * 2 * 730);
    expect(r.note).toMatch(/3 GPU\(s\) keeps the current load/);
  });

  it("never recommends removing GPUs from a busy fleet", () => {
    const r = rightSizeFleet({ gpuCount: 4, avgUtilPct: 95, targetUtilPct: 70, pricePerGpuHour: 2 });
    expect(r.recommendedGpuCount).toBe(4);
    expect(r.removableGpuCount).toBe(0);
    expect(r.savingPerMonth).toBe(0);
    expect(r.note).toMatch(/at or above/);
  });

  it("refuses to size a fleet it has no data for", () => {
    const r = rightSizeFleet({ gpuCount: 8, avgUtilPct: null, targetUtilPct: 70, pricePerGpuHour: 2 });
    expect(r.recommendedGpuCount).toBe(8);
    expect(r.savingPerMonth).toBeNull();
    expect(r.note).toMatch(/no utilisation history/);
  });

  it("keeps the operator's redundancy floor", () => {
    const r = rightSizeFleet({ gpuCount: 8, avgUtilPct: 1, targetUtilPct: 90, pricePerGpuHour: 2, minGpus: 2 });
    expect(r.recommendedGpuCount).toBe(2);
    expect(r.removableGpuCount).toBe(6);
  });

  it("reports no saving when the fleet is unpriced", () => {
    const r = rightSizeFleet({ gpuCount: 8, avgUtilPct: 10, targetUtilPct: 80, pricePerGpuHour: null });
    expect(r.removableGpuCount).toBeGreaterThan(0);
    // $0 would read as "nothing to save"; null reads as "you told me no price".
    expect(r.savingPerMonth).toBeNull();
  });

  it("handles an empty scope and a nonsense target", () => {
    expect(rightSizeFleet({ gpuCount: 0, avgUtilPct: 50, targetUtilPct: 70, pricePerGpuHour: 1 }).note).toBe("no GPUs in scope");
    expect(rightSizeFleet({ gpuCount: 4, avgUtilPct: 50, targetUtilPct: 0, pricePerGpuHour: 1 }).note).toMatch(/invalid target/);
  });

  it("clamps absurd utilization rather than recommending an odd fleet size", () => {
    const r = rightSizeFleet({ gpuCount: 4, avgUtilPct: 5000, targetUtilPct: 70, pricePerGpuHour: 1 });
    expect(r.recommendedGpuCount).toBe(4);
    expect(r.removableGpuCount).toBe(0);
  });
});

describe("fleetTotals", () => {
  const pricedIdle = { gpuCount: 4, idleGpuCount: 2, avgUtilPct: 20, pricePerGpuHour: 2, estimatedMonthlyCost: 4 * 2 * 730 };
  const pricedBusy = { gpuCount: 2, idleGpuCount: 0, avgUtilPct: 80, pricePerGpuHour: 1, estimatedMonthlyCost: 2 * 1 * 730 };
  // Unpriced row: still counted in the fleet, excluded from the dollars.
  const unpriced = { gpuCount: 3, idleGpuCount: 1, avgUtilPct: null, pricePerGpuHour: null, estimatedMonthlyCost: null, unknownGpuCount: 3 };

  it("totals GPUs and dollars without pretending unpriced cards cost $0", () => {
    const t = fleetTotals({ rows: [pricedIdle, pricedBusy, unpriced] });
    expect(t.gpuCount).toBe(9);
    expect(t.idleGpuCount).toBe(3);
    expect(t.unknownGpuCount).toBe(3);
    expect(t.pricedGpuCount).toBe(6);
    expect(t.unpricedGpuCount).toBe(3);
    expect(t.partiallyPriced).toBe(true);
    expect(t.estimatedMonthlyCost).toBe((4 * 2 + 2 * 1) * 730);
    expect(t.idleMonthlyCost).toBe(2 * 2 * 730);
  });

  it("reports a null total when nothing is priced", () => {
    const t = fleetTotals({ rows: [unpriced] });
    expect(t.gpuCount).toBe(3);
    expect(t.estimatedMonthlyCost).toBeNull();
    expect(t.idleMonthlyCost).toBeNull();
    expect(t.partiallyPriced).toBe(false);
  });

  it("averages utilization GPU-weighted, ignoring GPUs with no data", () => {
    const t = fleetTotals({ rows: [pricedIdle, pricedBusy] });
    expect(t.partiallyPriced).toBe(false);
    expect(t.avgUtilPct).toBeCloseTo((4 * 20 + 2 * 80) / 6, 1);
    expect(t.avgUtilPct).not.toBe((20 + 80) / 2);
  });

  it("derives a monthly cost from a price when the caller supplied neither", () => {
    const t = fleetTotals({
      rows: [{ gpuCount: 2, idleGpuCount: 0, avgUtilPct: 10, pricePerGpuHour: 3, estimatedMonthlyCost: null }],
    });
    expect(t.estimatedMonthlyCost).toBe(2 * 3 * 730);
  });

  it("is unfazed by an empty fleet", () => {
    const t = fleetTotals({ rows: [] });
    expect(t.gpuCount).toBe(0);
    expect(t.avgUtilPct).toBeNull();
    expect(t.estimatedMonthlyCost).toBeNull();
  });
});
