/**
 * Locale-aware formatting (T4-i18n).
 *
 * All of these take the active BCP-47 tag as their first argument and route
 * straight through to `Intl` — no dependencies. Two rules keep the console
 * honest:
 *
 *  - Tooltips keep ISO-8601 (`toIsoString`). A localised timestamp in a
 *    tooltip is a support-ticket generator ("02/03 14:00 — but I meant the
 *    3rd!"); the short display format may be regional, the truth is not.
 *  - Machine-facing numbers (byte sizes in tables that need stable widths)
 *    keep `useGrouping` behaviour from Intl; nothing here pads or truncates.
 *
 * The `t` parameter on the relative-time helper is the app's translate
 * function so the words come from the resource files (`time.mins_ago_other`)
 * while the *number* formatting stays Intl's job.
 */
import { resolveLocale, type I18nVars } from "@inv/shared";

function tag(locale: string): string {
  // Intl accepts "de-AT" directly; unknown-but-well-formed tags degrade to
  // root. resolveLocale folds to shipped tags; keep the full tag for
  // formatting so e.g. de-AT gets Austrian spelling where it matters.
  return locale || resolveLocale(locale);
}

export interface DateFmtOpts {
  dateStyle?: "short" | "medium" | "long" | "full";
  timeStyle?: "short" | "medium" | "long" | "full";
}

/** Localised date+time, e.g. "18.12.2026, 21:40" under de. */
export function fmtDateTime(locale: string, value: Date | number | string, opts: DateFmtOpts = {}): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat(tag(locale), {
    dateStyle: opts.dateStyle ?? "medium",
    timeStyle: opts.timeStyle ?? "short",
  }).format(d);
}

/** Localised date only, e.g. "18.12.2026" under de. */
export function fmtDate(locale: string, value: Date | number | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat(tag(locale), { dateStyle: "medium" }).format(d);
}

/** Localised clock time, e.g. "21:40" (de) / "9:40 PM" (en-US). */
export function fmtTime(
  locale: string,
  value: Date | number | string,
  timeStyle: DateFmtOpts["timeStyle"] = "short",
): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat(tag(locale), { timeStyle }).format(d);
}

/** ISO-8601 for tooltips — deliberately never localised. */
export function iso(value: Date | number | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString();
}

/**
 * Coarse relative time using the app's own `time.*_one/_other` keys:
 * "3 hours ago" / "vor 3 Stunden" / "3 घंटे पहले". Below a minute ->
 * `time.now`. Keeps the copy in the translation files (Intl
 * RelativeTimeFormat could not use them) while the numeral stays Intl-clean.
 */
export function fmtRelativeTime(
  locale: string,
  value: Date | number | string,
  t: (key: string, opts?: { count?: number; vars?: I18nVars }) => string,
  now: number = Date.now(),
): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const mins = Math.floor((now - d.getTime()) / 60_000);
  if (mins < 1) return t("time.now");
  if (mins < 60) return t("time.mins_ago", { count: mins, vars: { n: fmtNumber(locale, mins) } });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("time.hours_ago", { count: hours, vars: { n: fmtNumber(locale, hours) } });
  const days = Math.floor(hours / 24);
  return t("time.days_ago", { count: days, vars: { n: fmtNumber(locale, days) } });
}

/** Localised integer, e.g. 12345 -> "12.345" under de. */
export function fmtNumber(locale: string, n: number): string {
  return new Intl.NumberFormat(tag(locale)).format(n);
}

/** Localised decimal number with a fixed fraction range. */
export function fmtPercent(locale: string, fraction: number): string {
  return new Intl.NumberFormat(tag(locale), {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(fraction);
}

const BYTE_UNITS = ["B", "kB", "MB", "GB", "TB", "PB", "EB"] as const;

/**
 * Byte sizes as the console has always shown them: binary steps (1024) with
 * SI labels, grouped by locale ("1,5 GB" en / "1,5 GB" de). Kept as its own
 * function instead of Intl.NumberFormat ~unit:~ so en output stays byte-for
 * byte what today's hand-rolled formatter produced (guardrail: English
 * behaviour must be pixel-identical).
 */
export function fmtBytes(locale: string, bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "—";
  const neg = bytes < 0;
  let n = Math.abs(bytes);
  let unit: (typeof BYTE_UNITS)[number] = "B";
  for (const u of BYTE_UNITS) {
    if (n < 1024 || u === "EB") {
      unit = u;
      break;
    }
    n /= 1024;
  }
  const nf = new Intl.NumberFormat(tag(locale), {
    maximumFractionDigits: unit === "B" ? 0 : n < 10 ? 2 : 1,
  });
  return `${neg ? "-" : ""}${nf.format(n)} ${unit}`;
}
