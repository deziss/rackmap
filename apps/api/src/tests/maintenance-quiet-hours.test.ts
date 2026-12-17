import { describe, it, expect } from "vitest";
import { isQuietAt, nextAwakeInstant, parseHHMM, parseQuietHours, wallTime } from "../services/maintenance/quiet-hours.js";
import { applyQuietHours } from "../services/maintenance/store.js";

/**
 * Per-channel quiet hours (T1-3).
 *
 * Quiet hours are a statement about a PERSON's wall clock, so they are evaluated
 * in local wall time — the deliberate opposite of maintenance windows, whose
 * duration is elapsed time. Both choices are in service of the same thing: what
 * the operator wrote down is what happens. The consequence, stated in the module
 * and pinned here: on the spring-forward night a 22:00-07:00 quiet span is nine
 * hours of sleep, and on the fall-back night it is eleven.
 */

const NIGHT = [{ start: "22:00", end: "07:00" }];
const WEEKDAY_NIGHT = [{ start: "22:00", end: "07:00", days: [1, 2, 3, 4, 5] }];
const DAYTIME = [{ start: "09:00", end: "17:30" }];
const TZ = "Europe/Berlin";

describe("parseHHMM", () => {
  it("accepts the only format the input schema allows", () => {
    expect(parseHHMM("00:00")).toBe(0);
    expect(parseHHMM("07:05")).toBe(425);
    expect(parseHHMM("23:59")).toBe(1439);
  });

  it("rejects anything else instead of guessing a 12-hour clock", () => {
    const bad = ["24:00", "7:00", "07:60", "7pm", "", "07", "23:60", "-1:00", "0700", "07:00:00", " 07:00"];
    for (const v of bad) expect(() => parseHHMM(v), v).toThrow(/Invalid quiet-hours time/);
  });
});

describe("wallTime", () => {
  it("reads local time and weekday in the given zone", () => {
    // 2026-06-15T00:30:00Z is 02:30 on Monday the 15th in Berlin (CEST, UTC+2).
    const t = wallTime(new Date("2026-06-15T00:30:00Z"), TZ);
    expect(t.minutes).toBe(2 * 60 + 30);
    expect(t.weekday).toBe(1); // Monday — and the local day, not the UTC day, wins
  });

  it("agrees with Intl about a DST-shifted instant", () => {
    // 2026-01-15T00:30:00Z is 01:30 in Berlin (CET, UTC+1).
    expect(wallTime(new Date("2026-01-15T00:30:00Z"), TZ).minutes).toBe(90);
  });

  it("handles a zone whose local day differs from the UTC day", () => {
    // 2026-06-15T23:30:00Z is 08:30 on the 16th in Tokyo.
    const t = wallTime(new Date("2026-06-15T23:30:00Z"), "Asia/Tokyo");
    expect(t.minutes).toBe(8 * 60 + 30);
  });
});

describe("isQuietAt — midnight-crossing spans", () => {
  it("quiets the evening half on the day the span starts", () => {
    expect(isQuietAt(NIGHT, new Date("2026-06-15T21:00:00Z"), "UTC")).toBe(false); // 21:00
    expect(isQuietAt(NIGHT, new Date("2026-06-15T22:00:00Z"), "UTC")).toBe(true); // 22:00 inclusive
    expect(isQuietAt(NIGHT, new Date("2026-06-15T23:59:00Z"), "UTC")).toBe(true);
  });

  it("quiets the morning half, governed by the PREVIOUS day's entry list", () => {
    // Mon-Fri quiet nights: Tuesday 03:00 is quiet because MONDAY evening's span
    // carried into it…
    const tuesday3am = new Date("2026-06-16T03:00:00Z"); // Tuesday
    expect(isQuietAt(WEEKDAY_NIGHT, tuesday3am, "UTC")).toBe(true);
    // …and Monday 03:00 is quiet because SUNDAY is in `days`? No: Sunday is not
    // in [1..5], so it is NOT quiet. That asymmetry is the whole point of reading
    // the morning half against the previous day.
    const monday3am = new Date("2026-06-15T03:00:00Z"); // Monday
    expect(isQuietAt(WEEKDAY_NIGHT, monday3am, "UTC")).toBe(false);
    // Saturday 03:00 IS quiet: Friday evening's span ran into it.
    const saturday3am = new Date("2026-06-13T03:00:00Z"); // Saturday
    expect(isQuietAt(WEEKDAY_NIGHT, saturday3am, "UTC")).toBe(true);
    // Sunday 03:00 is not: Saturday is not in the list.
    const sunday3am = new Date("2026-06-14T03:00:00Z");
    expect(isQuietAt(WEEKDAY_NIGHT, sunday3am, "UTC")).toBe(false);
  });

  it("treats the span as half-open [start, end)", () => {
    expect(isQuietAt(NIGHT, new Date("2026-06-16T06:59:59Z"), "UTC")).toBe(true);
    expect(isQuietAt(NIGHT, new Date("2026-06-16T07:00:00Z"), "UTC")).toBe(false);
  });

  it("treats start === end as all day, not as no time at all", () => {
    expect(isQuietAt([{ start: "07:00", end: "07:00" }], new Date("2026-06-16T15:00:00Z"), "UTC")).toBe(true);
  });

  it("handles a same-day (non-crossing) span", () => {
    expect(isQuietAt(DAYTIME, new Date("2026-06-16T08:59:00Z"), "UTC")).toBe(false);
    expect(isQuietAt(DAYTIME, new Date("2026-06-16T09:00:00Z"), "UTC")).toBe(true);
    expect(isQuietAt(DAYTIME, new Date("2026-06-16T17:00:00Z"), "UTC")).toBe(true);
    expect(isQuietAt(DAYTIME, new Date("2026-06-16T17:30:00Z"), "UTC")).toBe(false);
  });

  it("quiets nothing when there are no entries", () => {
    const at = new Date("2026-06-16T03:00:00Z");
    expect(isQuietAt(null, at, "UTC")).toBe(false);
    expect(isQuietAt([], at, "UTC")).toBe(false);
    expect(isQuietAt(undefined, at, "UTC")).toBe(false);
  });

  it("honours the channel's timezone, not the server's", () => {
    // 22:30 in Berlin is 20:30 UTC in June. A UTC-only reading would say "not
    // quiet" and wake somebody up at half past nine their time.
    const instant = new Date("2026-06-16T20:30:00Z");
    expect(isQuietAt(NIGHT, instant, "UTC")).toBe(false);
    expect(isQuietAt(NIGHT, instant, TZ)).toBe(true);
  });

  it("keeps a 22:00-07:00 span honest across the spring-forward night", () => {
    // Berlin springs forward 2026-03-29: 02:00 → 03:00. The span is nine real
    // hours that night, and midnight local on the 30th (22:00 UTC) is still
    // inside the previous evening's span, as it must be.
    expect(isQuietAt(NIGHT, new Date("2026-03-29T22:00:00Z"), TZ)).toBe(true);
    // 06:30 Berlin on the 30th is 04:30 UTC, still inside the span.
    expect(isQuietAt(NIGHT, new Date("2026-03-30T04:30:00Z"), TZ)).toBe(true);
    // 07:00 Berlin is 05:00 UTC (CEST) — the span's end, exclusive.
    expect(isQuietAt(NIGHT, new Date("2026-03-30T05:00:00Z"), TZ)).toBe(false);
  });

  it("evaluates several spans as a union", () => {
    const entries = [{ start: "09:00", end: "12:00" }, { start: "14:00", end: "16:00" }];
    expect(isQuietAt(entries, new Date("2026-06-16T10:00:00Z"), "UTC")).toBe(true);
    expect(isQuietAt(entries, new Date("2026-06-16T13:00:00Z"), "UTC")).toBe(false);
    expect(isQuietAt(entries, new Date("2026-06-16T15:00:00Z"), "UTC")).toBe(true);
  });
});

describe("nextAwakeInstant", () => {
  it("returns `now` when it is already awake time", () => {
    const at = new Date("2026-06-16T12:00:00Z");
    expect(nextAwakeInstant(NIGHT, at, "UTC")).toEqual(at);
    expect(nextAwakeInstant(null, at, "UTC")).toEqual(at);
  });

  it("deferred to the end of the current quiet span", () => {
    const next = nextAwakeInstant(NIGHT, new Date("2026-06-16T03:00:00Z"), "UTC");
    expect(next?.toISOString()).toBe("2026-06-16T07:00:00.000Z");
  });

  it("returns null for a channel that is quiet every moment", () => {
    expect(nextAwakeInstant([{ start: "00:00", end: "00:00" }], new Date("2026-06-16T12:00:00Z"), "UTC")).toBeNull();
  });

  it("looks ahead past a weekend when only weekdays are quiet", () => {
    // Friday 23:00: quiet now, and Friday's span ends 07:00 Saturday.
    const fridayLate = new Date("2026-06-12T23:00:00Z"); // Friday
    expect(isQuietAt(WEEKDAY_NIGHT, fridayLate, "UTC")).toBe(true);
    const next = nextAwakeInstant(WEEKDAY_NIGHT, fridayLate, "UTC");
    expect(next?.toISOString()).toBe("2026-06-13T07:00:00.000Z");
  });
});

describe("parseQuietHours (stored jsonb)", () => {
  it("accepts a valid stored array", () => {
    expect(parseQuietHours([{ start: "22:00", end: "07:00", days: [1] }])).toEqual([{ start: "22:00", end: "07:00", days: [1] }]);
  });

  it("treats a malformed schedule as no quiet hours, never as a mute button", () => {
    expect(parseQuietHours(null)).toBeNull();
    expect(parseQuietHours([])).toBeNull();
    expect(parseQuietHours("22:00-07:00")).toBeNull();
    expect(parseQuietHours([{ start: "25:00", end: "07:00" }])).toBeNull();
    expect(parseQuietHours([{ start: "22:00" }])).toBeNull();
  });
});

describe("applyQuietHours (the dispatcher's gate)", () => {
  it("says send when the channel is not quiet", () => {
    expect(applyQuietHours(NIGHT, "UTC", new Date("2026-06-16T12:00:00Z")).send).toBe(true);
    expect(applyQuietHours(null, "UTC", new Date("2026-06-16T03:00:00Z")).send).toBe(true);
  });

  it("defers with a concrete next attempt rather than dropping", () => {
    const r = applyQuietHours(NIGHT, "UTC", new Date("2026-06-16T03:00:00Z"));
    expect(r.send).toBe(false);
    if (r.send) throw new Error("expected deferral");
    expect(r.nextAttemptAt.toISOString()).toBe("2026-06-16T07:00:00.000Z");
    expect(r.reason).toMatch(/quiet hours/i);
  });

  it("retries in 15 minutes for an always-quiet channel instead of suppressing forever", () => {
    const at = new Date("2026-06-16T12:00:00Z");
    const r = applyQuietHours([{ start: "00:00", end: "00:00" }], "UTC", at);
    if (r.send) throw new Error("expected deferral");
    expect(r.nextAttemptAt.getTime() - at.getTime()).toBe(15 * 60_000);
  });
});
