/**
 * Intl formatting (T4-i18n). Fixed reference instants so output is stable
 * regardless of the machine's timezone: tests assert locale-shaped patterns,
 * not one canonical string, except where en must be exact (pixel-identical
 * guarantee for the default language).
 */
import { describe, expect, it } from "vitest";
import {
  fmtBytes,
  fmtDate,
  fmtDateTime,
  fmtNumber,
  fmtPercent,
  fmtRelativeTime,
  fmtTime,
  iso,
} from "../format";

/** 2026-12-18T21:40:05Z — mid-week, unambiguous date. */
const REF = Date.UTC(2026, 11, 18, 21, 40, 5);

describe("date/time", () => {
  it("returns an em dash for invalid dates instead of 'Invalid Date'", () => {
    for (const f of [fmtDateTime, fmtDate, fmtTime] as const) {
      expect(f("en", "not-a-date")).toBe("—");
    }
    expect(fmtRelativeTime("en", "nope", (k) => k)).toBe("—");
  });

  it("en uses month-name style, de uses numeric D.M.Y (Intl is doing the work)", () => {
    expect(fmtDateTime("en", REF)).toMatch(/Dec 18, 2026/);
    expect(fmtDateTime("de", REF)).toMatch(/18\.12\.2026/);
    expect(fmtDate("fr", REF)).toMatch(/18/);
    expect(fmtDate("fr", REF)).toContain("2026");
  });

  it("accepts Date, epoch millis and ISO strings alike", () => {
    const a = fmtDate("en", new Date(REF));
    expect(fmtDate("en", REF)).toBe(a);
    expect(fmtDate("en", new Date(REF).toISOString())).toBe(a);
  });

  it("iso() is never localised and is empty for junk", () => {
    expect(iso(REF)).toBe("2026-12-18T21:40:05.000Z");
    expect(iso("garbage")).toBe("");
  });

  it("time-only format produces something clock-shaped in both locales", () => {
    expect(fmtTime("en", REF)).toMatch(/(9|21):40/);
    expect(fmtTime("de", REF)).toMatch(/21:40/);
  });
});

describe("numbers", () => {
  it("groups by locale (en comma, de dot)", () => {
    expect(fmtNumber("en", 12345)).toBe("12,345");
    expect(fmtNumber("de", 12345)).toBe("12.345");
  });

  it("percent keeps at most one fraction digit, locale-separated", () => {
    expect(fmtPercent("en", 0.5)).toBe("50%");
    expect(fmtPercent("de", 0.125).replace(/\u00a0/g, " ")).toBe("12,5 %");
  });
});

describe("bytes", () => {
  it("keeps the historical en rendering exactly (binary steps, SI labels)", () => {
    expect(fmtBytes("en", 0)).toBe("0 B");
    expect(fmtBytes("en", 999)).toBe("999 B");
    expect(fmtBytes("en", 1024)).toBe("1 kB");
    expect(fmtBytes("en", 1536)).toBe("1.5 kB");
    expect(fmtBytes("en", 5 * 1024 ** 3)).toBe("5 GB");
    expect(fmtBytes("en", 1225 * 1024 ** 2)).toBe("1.2 GB");
  });

  it("localises the decimal separator but not the unit", () => {
    expect(fmtBytes("de", 1536)).toBe("1,5 kB");
    expect(fmtBytes("fr", 1536)).toContain("kB");
  });

  it("handles null/undefined/NaN and negatives", () => {
    expect(fmtBytes("en", null)).toBe("—");
    expect(fmtBytes("en", undefined)).toBe("—");
    expect(fmtBytes("en", Number.NaN)).toBe("—");
    expect(fmtBytes("en", -2048)).toBe("-2 kB");
  });

  it("clamps at EB instead of running off the array", () => {
    expect(fmtBytes("en", 2 ** 70)).toBe("1,024 EB");
  });
});

describe("relative time", () => {
  const t = (
    key: string,
    opts?: { count?: number; vars?: Record<string, string | number | boolean | null | undefined> },
  ) => `${key}${opts?.count !== undefined ? `#${opts.count}` : ""}${opts?.vars?.n ?? ""}`;
  const now = REF;

  it("buckets minutes → hours → days and passes count through for plurals", () => {
    expect(fmtRelativeTime("en", now - 30_000, t, now)).toBe("time.now");
    expect(fmtRelativeTime("en", now - 60_000, t, now)).toBe("time.mins_ago#11");
    expect(fmtRelativeTime("en", now - 5 * 60_000, t, now)).toBe("time.mins_ago#55");
    expect(fmtRelativeTime("en", now - 3 * 3_600_000, t, now)).toBe("time.hours_ago#33");
    expect(fmtRelativeTime("en", now - 2 * 86_400_000, t, now)).toBe("time.days_ago#22");
  });

  it("formats the numeral with the active locale", () => {
    // 59 minutes: the `n` var carries the Intl-grouped numeral into the copy
    expect(fmtRelativeTime("de", now - 59 * 60_000, t, now)).toBe("time.mins_ago#5959");
  });

  it("renders real copy through the en resource set", async () => {
    const { createTranslate } = await import("@inv/shared");
    const { resources } = await import("../registry");
    const tr = createTranslate(resources, { locale: "en" });
    expect(fmtRelativeTime("en", now - 3_600_000 * 3, tr, now)).toBe("3 hours ago");
    expect(fmtRelativeTime("en", now - 3_600_000, tr, now)).toBe("1 hour ago");
    const de = createTranslate(resources, { locale: "de" });
    expect(fmtRelativeTime("de", now - 3_600_000 * 3, de, now)).toBe("vor 3 Stunden");
  });
});
