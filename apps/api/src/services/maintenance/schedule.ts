import { Cron } from "croner";
import { isValidMaintenanceTimeZone, normalizeHeartbeatSchedule } from "@inv/shared";
import { env } from "../../env.js";
import { validationError } from "../../lib/errors.js";

/**
 * Maintenance window scheduling — pure maths, no clock and no I/O except the one
 * shared croner instance cache.
 *
 * ── Why occurrences are materialised ───────────────────────────────────────
 * The hot path is the probe loop: every server, every PING_INTERVAL_MS, asking
 * "am I covered?". Evaluating cron per probe would mean running a cron engine
 * thousands of times an hour. So a sweep expands each window into concrete
 * [startsAt, endsAt] occurrence rows ahead of time, and the probe answers with
 * one indexed range query. The functions below are what that expansion (and the
 * UI's previews) use; they are exported for the tests.
 *
 * ── DST, and croner 11 ─────────────────────────────────────────────────────
 * croner 11 runs a fixed-time schedule through a spring-forward gap by firing at
 * the FIRST VALID INSTANT: a "30 2 * * *" job on the night 02:00→03:00 happens,
 * at 03:00, once and not at all. Through a fall-back overlap it fires once, not
 * twice. Both are deliberate, and they are what operators mean, so we schedule
 * through croner in the window's own zone rather than hand-rolling offsets.
 *
 * Occurrence DURATION, however, is elapsed time (`startsAt + durationMinutes`),
 * not "the same wall time N hours later". A 4-hour window that begins at the
 * shifted 03:00 ends at 07:00 local: the operator bought four hours of quiet, and
 * that is what they get. `tzOffsetMs` is exported so the tests can pin this down.
 */

export interface RecurrenceFields {
  /** Normalised 5-field cron expression. */
  recurrence: string;
  timezone: string;
  durationMinutes: number;
  /** First instant the schedule may fire at. */
  startsAt: Date;
  /** Last instant the schedule may fire at (null = open-ended). */
  endsAt: Date | null;
}

export interface OccurrenceSpan {
  startsAt: Date;
  endsAt: Date;
}

/** croner in vixie mode, paused, evaluated in `timezone` — as heartbeat-schedule does. */
export function makeWindowCron(recurrence: string, timezone: string): Cron {
  const normalized = normalizeHeartbeatSchedule(recurrence);
  if (!normalized.ok) throw new Error(normalized.error);
  if (!isValidMaintenanceTimeZone(timezone)) throw new Error(`Unknown timezone "${timezone}"`);
  // domAndDow:false keeps vixie semantics; paused because nothing here schedules anything.
  return new Cron(normalized.expr, { timezone, mode: "5-part", domAndDow: false, paused: true });
}

/**
 * Every occurrence of a recurring window overlapping [from, to].
 *
 * "Overlapping", not "starting within": an occurrence that began before `from`
 * and has not finished is exactly the case a running sweep must not miss, so the
 * caller passes a `from` a little in the past and gets it back.
 *
 * At most `maxOccurrences` rows, oldest first — a pathological expression
 * (`* * * * *` over a year) cannot spin forever.
 */
export function occurrencesInRange(
  fields: RecurrenceFields,
  from: Date,
  to: Date,
  maxOccurrences = 5000,
  /**
   * False (default) returns occurrences that OVERLAP the range, so one that
   * started before `from` and is still running comes back — that is the case a
   * live sweep must not miss. True returns only occurrences starting after `from`,
   * which is what the "next window" preview wants.
   */
  startsAfterOnly = false,
): OccurrenceSpan[] {
  if (to.getTime() <= from.getTime()) return [];

  const scheduleStart = fields.startsAt;
  const scheduleEnd = fields.endsAt;
  if (scheduleEnd && scheduleEnd.getTime() < scheduleStart.getTime()) return [];

  const cron = makeWindowCron(fields.recurrence, fields.timezone);
  const out: OccurrenceSpan[] = [];

  // Seek from well before `from`: an occurrence can start before the range and
  // still be running inside it ("22:00 nightly, 4 hours" covers 01:00), and
  // missing that is precisely the bug that makes a 01:00 probe page the on-call.
  // The extra day also absorbs a DST-shifted start.
  const seekFrom = startsAfterOnly
    ? from
    : new Date(Math.floor(from.getTime() - (fields.durationMinutes + 1440) * 60_000));
  let fire: Date | null = cron.nextRun(seekFrom);
  while (fire && out.length < maxOccurrences) {
    const start = fire;
    if (start.getTime() > to.getTime()) break;
    if (start.getTime() < scheduleStart.getTime()) {
      fire = cron.nextRun(start);
      continue;
    }
    if (scheduleEnd && start.getTime() > scheduleEnd.getTime()) break;

    const end = new Date(start.getTime() + fields.durationMinutes * 60_000);
    // Overlapping semantics: keep anything that has not already finished.
    if (end.getTime() > from.getTime()) out.push({ startsAt: start, endsAt: end });
    fire = cron.nextRun(start);
  }
  return out;
}

/** The next occurrence starting strictly after `after`, or null when the schedule is done. */
export function nextOccurrence(fields: RecurrenceFields, after: Date): OccurrenceSpan | null {
  const far = new Date(after.getTime() + 400 * 24 * 3600_000);
  const spans = occurrencesInRange(fields, new Date(after.getTime() + 1000), far, 1, true);
  return spans[0] ?? null;
}

/** True when `instant` falls inside [startsAt, endsAt) of any span. */
export function covers(spans: readonly OccurrenceSpan[], instant: Date): OccurrenceSpan | null {
  const t = instant.getTime();
  for (const s of spans) {
    if (t >= s.startsAt.getTime() && t < s.endsAt.getTime()) return s;
  }
  return null;
}

/**
 * A recurring window with no past end date is expanded this far ahead. Bounded
 * so a one-year open-ended daily window stays a bounded number of rows, and so
 * the operator can still see the future occurrences in the UI.
 */
export function occurrenceHorizon(from: Date): Date {
  return new Date(from.getTime() + env.MAINTENANCE_OCCURRENCE_HORIZON_HOURS * 3600_000);
}

/** A one-off window cannot span more than MAINTENANCE_MAX_WINDOW_SPAN_DAYS. */
export function assertSpanAllowed(startsAt: Date, endsAt: Date | null): void {
  if (!endsAt) return;
  // validationError, not a bare Error: these are wrong-form responses (400),
  // and the bulk router has the same policy — a form error must never surface
  // as a 500. (The direct window POST already catches the span error the same
  // way through its Zod superRefine; this path had no such catch.)
  if (endsAt.getTime() <= startsAt.getTime()) throw validationError("A window must end after it starts");
  const days = (endsAt.getTime() - startsAt.getTime()) / 86_400_000;
  if (days > env.MAINTENANCE_MAX_WINDOW_SPAN_DAYS) {
    throw validationError(`A window may not be longer than ${env.MAINTENANCE_MAX_WINDOW_SPAN_DAYS} days`);
  }
}

/** UTC offset of `tz` at `d`, in ms. Exported for the DST tests. */
export function tzOffsetMs(d: Date, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, number> = {};
  for (const p of fmt.formatToParts(d)) if (p.type !== "literal") parts[p.type] = Number(p.value);
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** Wall-clock reading of `d` in `tz`, as an operator would write it down. */
export function localTime(d: Date, tz: string): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(d)) if (p.type !== "literal") parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
