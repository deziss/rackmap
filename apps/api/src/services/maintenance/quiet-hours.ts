import { QuietHours, type QuietHoursEntry } from "@inv/shared";

/**
 * Per-channel quiet hours (T1-3).
 *
 * Quiet hours are a statement about a person's wall clock — "do not wake me
 * between 22:00 and 07:00" — so they are evaluated in local wall time, not as
 * elapsed offsets. That has one consequence worth stating out loud: on the night
 * the clocks spring forward, a 22:00→07:00 quiet span is genuinely nine hours of
 * sleep, and on the fall-back night it is eleven. That is what the operator asked
 * for; an elapsed-time reading would silently shift their bedtime by an hour
 * twice a year.
 *
 * Window boundaries are half-open: [start, end). A quiet span that ends at
 * 07:00 lets a delivery through at exactly 07:00.
 */

/**
 * Read a channel's stored `quietHours` jsonb. Anything malformed is treated as
 * "no quiet hours": a broken schedule must never become a mute button on the
 * whole channel, which is the opposite of what the feature is for.
 */
export function parseQuietHours(raw: unknown): QuietHoursEntry[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parsed = QuietHours.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** "HH:mm" → minutes past local midnight. Throws on anything else. */
export function parseHHMM(v: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) throw new Error(`Invalid quiet-hours time "${v}" (expected HH:mm)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface LocalWallTime {
  /** Minutes past local midnight, 0-1439. */
  minutes: number;
  /** 0 = Sunday, matching cron and Date#getDay. */
  weekday: number;
}

/**
 * Wall-clock reading of `instant` in `tz`.
 *
 * Intl rather than offset arithmetic: Intl is the only thing in the runtime that
 * actually knows today's rules, and it cannot be wrong about whether 02:30
 * existed this morning. Cached per timezone — this runs once per delivery.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

export function wallTime(instant: Date, tz: string): LocalWallTime {
  let fmt = formatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(tz, fmt);
  }
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(instant)) if (p.type !== "literal") parts[p.type] = p.value;
  const weekday = WEEKDAYS.indexOf(parts.weekday as (typeof WEEKDAYS)[number]);
  return {
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: weekday < 0 ? 0 : weekday,
  };
}

/**
 * Is `instant` inside a quiet span, in timezone `tz`?
 *
 * `end` <= `start` means the span crosses midnight. Then the EVENING half belongs
 * to the day the span starts on and the MORNING half to the day it ends on, so
 * "quiet 22:00-07:00, days [1..5]" (Mon-Fri) quiets Monday morning 00:00-07:00
 * because Sunday's evening run carried into it… which it must NOT, since Sunday
 * is not in `days`. Hence: the morning half is governed by the PREVIOUS day's
 * entry list, exactly matching how cron users read a night-shift schedule.
 */
export function isQuietAt(
  entries: readonly QuietHoursEntry[] | null | undefined,
  instant: Date,
  tz: string,
): boolean {
  if (!entries || entries.length === 0) return false;
  const now = wallTime(instant, tz);
  const yesterday = (now.weekday + 6) % 7;

  for (const e of entries) {
    const start = parseHHMM(e.start);
    const end = parseHHMM(e.end);
    const applies = (w: number) => !e.days || e.days.length === 0 || e.days.includes(w);

    if (start < end) {
      if (applies(now.weekday) && now.minutes >= start && now.minutes < end) return true;
    } else if (start > end) {
      if (applies(now.weekday) && now.minutes >= start) return true;
      if (applies(yesterday) && now.minutes < end) return true;
    } else if (applies(now.weekday)) {
      // start === end reads as "all day", not "no time at all": a channel whose
      // quiet span swallowed itself should shut up, not chime.
      return true;
    }
  }
  return false;
}

/**
 * Next instant at or after `now` when quiet hours would allow a delivery, or null
 * when nothing within 8 days would (an always-quiet channel). Used to DEFER a
 * delivery rather than drop it — dropping a critical alert because of a schedule
 * is how you end up with an unnoticed outage.
 *
 * Stepped in wall-clock minutes over real instants, so DST stays honest.
 */
export function nextAwakeInstant(
  entries: readonly QuietHoursEntry[] | null | undefined,
  now: Date,
  tz: string,
  stepMinutes = 5,
): Date | null {
  if (!isQuietAt(entries, now, tz)) return now;
  const limit = now.getTime() + 8 * 24 * 3600_000;
  let cursor = new Date(now.getTime() + 60_000);
  while (cursor.getTime() < limit) {
    if (!isQuietAt(entries, cursor, tz)) return cursor;
    cursor = new Date(cursor.getTime() + stepMinutes * 60_000);
  }
  return null;
}
