import { describe, it, expect } from "vitest";
import { covers, localTime, makeWindowCron, nextOccurrence, occurrencesInRange, tzOffsetMs, type RecurrenceFields } from "../services/maintenance/schedule.js";

/**
 * Window scheduling, including the DST behaviour this feature lives or dies on.
 *
 * The rules being pinned down, from croner 11's documented semantics (verified
 * empirically rather than assumed when this was written):
 *  - a fixed-time schedule that falls into a spring-forward gap fires at the
 *    FIRST VALID INSTANT — it is not skipped;
 *  - a schedule inside a fall-back overlap fires ONCE, not twice;
 *  - an occurrence's DURATION is elapsed time, so a window that starts at a
 *    shifted instant ends durationMinutes later, not at the same wall time.
 *
 * All of that is only meaningful if the wall-clock reading agrees with an
 * operator's calendar, so every assertion below states both instants: the UTC
 * time the engine produced, and what a clock on the operator's wall says.
 */

const TZ = "America/New_York";
const DAY_MS = 86_400_000;

function fields(over: Partial<RecurrenceFields> = {}): RecurrenceFields {
  return {
    recurrence: "0 3 * * *",
    timezone: TZ,
    durationMinutes: 60,
    startsAt: new Date("2026-01-01T00:00:00Z"),
    endsAt: null,
    ...over,
  };
}

describe("window occurrence expansion", () => {
  it("expands a nightly window into one span per night, in order", () => {
    const spans = occurrencesInRange(fields(), new Date("2026-03-01T00:00:00Z"), new Date("2026-03-05T00:00:00Z"));
    // 03:00 EST = 08:00 UTC in March 2026 (before the 8th).
    expect(spans.length).toBeGreaterThanOrEqual(4);
    expect(localTime(spans[0]!.startsAt, TZ)).toBe("2026-03-01 03:00");
    expect(spans[0]!.startsAt.toISOString()).toBe("2026-03-01T08:00:00.000Z");
    expect(spans[0]!.endsAt.getTime() - spans[0]!.startsAt.getTime()).toBe(60 * 60_000);
    for (let i = 1; i < spans.length; i += 1) {
      expect(spans[i]!.startsAt.getTime()).toBeGreaterThan(spans[i - 1]!.startsAt.getTime());
    }
  });

  it("keeps an occurrence that started before the range and is still running", () => {
    // "22:00 nightly, 4 hours" — a probe at 01:00 must be covered by an
    // occurrence that began the previous evening.
    const f = fields({ recurrence: "0 22 * * *", durationMinutes: 240 });
    const from = new Date("2026-06-10T05:00:00Z"); // 01:00 EDT on the 10th
    const to = new Date("2026-06-10T06:00:00Z");
    const spans = occurrencesInRange(f, from, to);
    expect(spans).toHaveLength(1);
    expect(localTime(spans[0]!.startsAt, TZ)).toBe("2026-06-09 22:00");
    expect(covers(spans, new Date("2026-06-10T05:30:00Z"))).not.toBeNull();
  });

  it("drops the still-running occurrence when the caller only wants future ones", () => {
    const f = fields({ recurrence: "0 22 * * *", durationMinutes: 240 });
    const from = new Date("2026-06-10T05:00:00Z");
    const spans = occurrencesInRange(f, from, new Date("2026-06-11T05:00:00Z"), 50, true);
    expect(localTime(spans[0]!.startsAt, TZ)).toBe("2026-06-10 22:00");
  });

  it("honours the schedule's own start and end dates", () => {
    const f = fields({
      startsAt: new Date("2026-03-02T12:00:00Z"),
      endsAt: new Date("2026-03-04T12:00:00Z"),
    });
    const spans = occurrencesInRange(f, new Date("2026-03-01T00:00:00Z"), new Date("2026-03-10T00:00:00Z"));
    expect(spans.map((s) => localTime(s.startsAt, TZ).slice(0, 10))).toEqual(["2026-03-03", "2026-03-04"]);
  });

  it("caps the number of rows a pathological expression can produce", () => {
    const f = fields({ recurrence: "* * * * *", durationMinutes: 1 });
    const spans = occurrencesInRange(f, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-30T00:00:00Z"), 25);
    expect(spans).toHaveLength(25);
  });

  it("returns nothing for a reversed or empty range", () => {
    const at = new Date("2026-06-01T00:00:00Z");
    expect(occurrencesInRange(fields(), at, at)).toEqual([]);
    expect(occurrencesInRange(fields(), at, new Date(at.getTime() - DAY_MS))).toEqual([]);
  });
});

describe("DST boundaries (croner 11 semantics)", () => {
  it("spring forward: 02:30 does not exist, so the window starts at the first valid instant", () => {
    // US spring-forward 2026: 2026-03-08, clocks 02:00 → 03:00 in New York.
    const f = fields({ recurrence: "30 2 * * *", durationMinutes: 60 });
    const spans = occurrencesInRange(f, new Date("2026-03-07T12:00:00Z"), new Date("2026-03-09T12:00:00Z"), 50, true);
    const onTheNight = spans.find((s) => s.startsAt.toISOString().startsWith("2026-03-08"));
    expect(onTheNight).toBeDefined();
    // First valid instant is 03:00 local (02:30 was skipped, NOT postponed to
    // the next day and NOT skipped entirely).
    expect(localTime(onTheNight!.startsAt, TZ)).toBe("2026-03-08 03:00");
    expect(localTime(onTheNight!.endsAt, TZ)).toBe("2026-03-08 04:00");
    // One hour of elapsed quiet, exactly as purchased.
    expect(onTheNight!.endsAt.getTime() - onTheNight!.startsAt.getTime()).toBe(60 * 60_000);
    // …and it fires that night, not twice and not on an adjacent day.
    expect(spans.filter((s) => s.startsAt.toISOString().startsWith("2026-03-08"))).toHaveLength(1);
  });

  it("spring forward: the nights either side keep their normal wall time", () => {
    const f = fields({ recurrence: "30 2 * * *", durationMinutes: 60 });
    // `from` is a day earlier so the 6th's own 02:30 (07:30 UTC) is inside range.
    const spans = occurrencesInRange(f, new Date("2026-03-05T12:00:00Z"), new Date("2026-03-10T00:00:00Z"), 50, true);
    expect(spans.filter((x) => x.startsAt.toISOString().startsWith("2026-03-05"))).toHaveLength(0);
    const byDay = new Map(spans.map((s) => [localTime(s.startsAt, TZ).slice(0, 10), localTime(s.startsAt, TZ).slice(11)]));
    expect(byDay.get("2026-03-06")).toBe("02:30");
    expect(byDay.get("2026-03-07")).toBe("02:30");
    expect(byDay.get("2026-03-08")).toBe("03:00"); // the shifted night
    expect(byDay.get("2026-03-09")).toBe("02:30"); // back to normal, now in EDT
  });

  it("fall back: the repeated 01:30 fires exactly once", () => {
    // US fall-back 2026: 2026-11-01, clocks 02:00 → 01:00 in New York, so the
    // wall time 01:30 happens twice that night.
    const f = fields({ recurrence: "30 1 * * *", durationMinutes: 60 });
    const spans = occurrencesInRange(f, new Date("2026-10-31T12:00:00Z"), new Date("2026-11-02T12:00:00Z"), 50, true);
    const onTheNight = spans.filter((s) => s.startsAt.toISOString().startsWith("2026-11-01"));
    expect(onTheNight).toHaveLength(1);
    // One hour of elapsed quiet, and the window is 60 real minutes long even
    // though the wall clock passed 01:30 twice.
    expect(onTheNight[0]!.endsAt.getTime() - onTheNight[0]!.startsAt.getTime()).toBe(60 * 60_000);
  });

  it("a window spanning the spring-forward gap is still 4 elapsed hours", () => {
    // 01:00 EST start, 4 hours long. Wall clock: 01:00 EST, +1h → 03:00 EDT
    // (02:00 EST does not exist), +2h → 04:00, +3h → 05:00, +4h → 06:00 EDT.
    // Because duration is ELAPSED time the window ends at 06:00 local, which is
    // four real hours. Reading duration off the wall clock ("four hours from 01:00
    // is 05:00") would silently cut an operator's purchased window short by an
    // hour on this one night a year.
    const f = fields({ recurrence: "0 1 * * *", durationMinutes: 240 });
    const spans = occurrencesInRange(f, new Date("2026-03-07T12:00:00Z"), new Date("2026-03-09T00:00:00Z"), 50, true);
    const theNight = spans.find((s) => s.startsAt.toISOString().startsWith("2026-03-08"))!;
    expect(theNight.startsAt.toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect(localTime(theNight.startsAt, TZ)).toBe("2026-03-08 01:00");
    expect(theNight.endsAt.toISOString()).toBe("2026-03-08T10:00:00.000Z");
    expect(localTime(theNight.endsAt, TZ)).toBe("2026-03-08 06:00");
    expect(theNight.endsAt.getTime() - theNight.startsAt.getTime()).toBe(240 * 60_000);
  });

  it("tzOffsetMs reports EST and EDT correctly across the transition", () => {
    const winter = new Date("2026-02-01T12:00:00Z");
    const summer = new Date("2026-07-01T12:00:00Z");
    expect(tzOffsetMs(winter, TZ)).toBe(-5 * 3_600_000);
    expect(tzOffsetMs(summer, TZ)).toBe(-4 * 3_600_000);
    expect(tzOffsetMs(winter, "UTC")).toBe(0);
  });

  it("a UTC window is unaffected by US DST", () => {
    const f = fields({ timezone: "UTC", recurrence: "30 2 * * *" });
    const spans = occurrencesInRange(f, new Date("2026-03-07T00:00:00Z"), new Date("2026-03-09T00:00:00Z"), 50, true);
    expect(spans[0]!.startsAt.toISOString()).toBe("2026-03-07T02:30:00.000Z");
    expect(spans[1]!.startsAt.toISOString()).toBe("2026-03-08T02:30:00.000Z");
  });
});

describe("window boundaries", () => {
  const spans = [
    { startsAt: new Date("2026-06-01T10:00:00Z"), endsAt: new Date("2026-06-01T11:00:00Z") },
  ];

  it("covers the first instant of the window", () => {
    expect(covers(spans, new Date("2026-06-01T10:00:00Z"))).not.toBeNull();
  });

  it("does not cover the last instant: [start, end) means an outage again at end", () => {
    expect(covers(spans, new Date("2026-06-01T10:59:59.999Z"))).not.toBeNull();
    expect(covers(spans, new Date("2026-06-01T11:00:00Z"))).toBeNull();
  });

  it("does not cover the instant before the window", () => {
    expect(covers(spans, new Date("2026-06-01T09:59:59.999Z"))).toBeNull();
  });

  it("returns the matching span so the caller can report which window it was", () => {
    expect(covers(spans, new Date("2026-06-01T10:30:00Z"))?.startsAt.toISOString()).toBe("2026-06-01T10:00:00.000Z");
  });
});

describe("nextOccurrence", () => {
  it("finds the next occurrence strictly after the given instant", () => {
    const span = nextOccurrence(fields(), new Date("2026-06-01T09:00:00Z"));
    expect(localTime(span!.startsAt, TZ)).toBe("2026-06-02 03:00");
  });

  it("returns null when the schedule has ended", () => {
    const f = fields({ startsAt: new Date("2026-01-01T00:00:00Z"), endsAt: new Date("2026-01-05T00:00:00Z") });
    expect(nextOccurrence(f, new Date("2026-06-01T00:00:00Z"))).toBeNull();
  });
});

describe("cron expression validation", () => {
  it("rejects an unknown timezone rather than silently falling back to UTC", () => {
    expect(() => makeWindowCron("0 3 * * *", "Not/AZone")).toThrow(/timezone/i);
  });

  it("rejects an unparseable expression", () => {
    expect(() => makeWindowCron("every tuesday", "UTC")).toThrow();
  });

  it("accepts a 5-field expression", () => {
    expect(() => makeWindowCron("30 2 * * 1-5", "Europe/Berlin")).not.toThrow();
  });
});
