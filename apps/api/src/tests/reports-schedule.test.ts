import { describe, it, expect } from "vitest";
import {
  assertReportSchedulable,
  makeReportCron,
  nextReportRun,
  nextReportRuns,
  reportLockName,
} from "../services/reports/schedule.js";

/**
 * Report scheduling maths, including the DST behaviour the feature promises
 * operators (mirrors the style of maintenance-schedule.test.ts: every DST
 * assertion states BOTH the UTC instant and what a wall clock in the zone
 * says, because "02:00 nightly, my time" is the whole point of a timezone).
 *
 * The rules below were empirically verified against croner 11 on this machine,
 * matching its documented semantics:
 *  - spring-forward gap: a fixed-time schedule fires at the FIRST VALID
 *    INSTANT (2026-03-08 America/New_York: 02:00 does not exist, so it runs
 *    at 03:00 EDT) — not skipped, not doubled;
 *  - fall-back overlap: fires ONCE (the first of the two 01:00s), never twice
 *    in the same night;
 *  - after the shifted night, normal wall-clock time resumes (EST offsets).
 */

const TZ = "America/New_York";

describe("report schedule normalisation", () => {
  it("accepts @daily and pins it to midnight in the definition's zone", () => {
    const next = nextReportRun("@daily", TZ, new Date("2026-06-15T14:00:00Z"));
    expect(next).not.toBeNull();
    // Midnight EDT = 04:00 UTC.
    expect(next!.toISOString()).toBe("2026-06-16T04:00:00.000Z");
  });

  it("refuses an expression that never fires instead of arming a dead definition", () => {
    // Feb 30 — valid 5-field syntax, impossible date. vixie domAndDow:false
    // keeps day-of-month AND day-of-week ANDed, so nothing can ever match.
    expect(nextReportRun("0 0 30 2 *", "UTC", new Date("2026-01-01T00:00:00Z"))).toBeNull();
    expect(() => assertReportSchedulable("0 0 30 2 *", "UTC")).toThrow(/never fires/i);
  });

  it("rejects malformed expressions with the shared parser's message", () => {
    expect(() => makeReportCron("99 99 99 99 99", "UTC")).toThrow();
    expect(() => assertReportSchedulable("not a cron", TZ)).toThrow();
  });

  it("answers strictly-after, ascending, for the next-N helper", () => {
    const from = new Date("2026-06-15T14:00:00Z");
    const runs = nextReportRuns("0 9 * * *", "UTC", from, 3);
    expect(runs).toHaveLength(3);
    expect(runs.map((d) => d.toISOString())).toEqual([
      "2026-06-16T09:00:00.000Z",
      "2026-06-17T09:00:00.000Z",
      "2026-06-18T09:00:00.000Z",
    ]);
    // And the boundary: nextRun(N) is strictly after `from`, never equal.
    const exact = new Date("2026-06-15T09:00:00Z");
    expect(nextReportRun("0 9 * * *", "UTC", exact)!.toISOString()).not.toBe("2026-06-15T09:00:00.000Z");
  });
});

describe("DST behaviour (croner 11 semantics, pinned)", () => {
  it("spring-forward: a 02:00 nightly job fires at 03:00 EDT, once, that night", () => {
    // 2026-03-08 in America/New_York: clocks jump 02:00 EST → 03:00 EDT, so
    // 02:00 wall time never exists. croner 11 fires at the first valid instant.
    const runs = nextReportRuns("0 2 * * *", TZ, new Date("2026-03-07T07:30:00Z"), 2);
    expect(runs).toHaveLength(2);
    // Mar 8 03:00 EDT = 07:00Z — the first valid instant of the gap.
    expect(runs[0]!.toISOString()).toBe("2026-03-08T07:00:00.000Z");
    // Mar 9 is back to the normal wall time, now under EDT: 02:00 EDT = 06:00Z.
    expect(runs[1]!.toISOString()).toBe("2026-03-09T06:00:00.000Z");
    expect(new Date(runs[0]!).getTime()).not.toBe(new Date(runs[1]!).getTime());
  });

  it("fall-back: a 01:00 nightly job fires ONCE on the night clocks repeat 01:00", () => {
    // 2026-11-01: 01:00 EDT (05:00Z) happens, clocks go back, 01:00 EST (06:00Z)
    // would be the second occurrence. The operator wants one report per night.
    const eveningBefore = new Date("2026-11-01T04:59:00Z"); // 00:59 EDT Nov 1
    const runs = nextReportRuns("0 1 * * *", TZ, eveningBefore, 2);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.toISOString()).toBe("2026-11-01T05:00:00.000Z"); // first 01:00
    // Not 06:00Z (the repeated hour) — the next fire is the FOLLOWING night,
    // now under EST: 01:00 EST = 06:00Z on Nov 2.
    expect(runs[1]!.toISOString()).toBe("2026-11-02T06:00:00.000Z");
  });

  it("a job that misses its wall hour because of the shift is late by an hour, not skipped", () => {
    // Walking the gap day night-by-night: exactly one fire per calendar day.
    const fires = nextReportRuns("0 2 * * *", TZ, new Date("2026-03-05T07:30:00Z"), 4);
    const days = fires.map((d) => d.toISOString().slice(0, 10));
    expect(days).toEqual(["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]);
    expect(new Set(fires.map((d) => d.getTime())).size).toBe(4);
  });

  it("stays on wall-clock time across a zone boundary, unlike fixed-UTC arithmetic", () => {
    // The same expression in UTC does NOT shift — proving the shift comes from
    // the definition's zone being honoured, not from clock arithmetic mistakes.
    const ny = nextReportRun("0 2 * * *", TZ, new Date("2026-03-07T12:00:00Z"));
    const utc = nextReportRun("0 2 * * *", "UTC", new Date("2026-03-07T12:00:00Z"));
    expect(ny!.toISOString()).toBe("2026-03-08T07:00:00.000Z");
    expect(utc!.toISOString()).toBe("2026-03-08T02:00:00.000Z");
  });
});

describe("job-lock naming", () => {
  it("is fixed per definition, not per fire", () => {
    // A per-fire lock name would add a scheduler_lock row per scheduled run,
    // forever, and would let two replicas run the same report minutes apart.
    expect(reportLockName(7)).toBe("report:7");
    expect(reportLockName(7)).toBe(reportLockName(7));
    expect(reportLockName(7)).not.toBe(reportLockName(8));
  });
});
