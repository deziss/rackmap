import { Cron, type CronOptions } from "croner";
import { normalizeHeartbeatSchedule } from "@inv/shared";

/**
 * Report scheduling maths (T2-5). Pure: no database, no timers — the scheduler
 * arms croner, this file answers "when is the next run" for the scheduler, the
 * API's `nextRunAt` field and the tests.
 *
 * ── croner 11 and DST ──────────────────────────────────────────────────────
 * croner 11 (the version this repo pins) resolves a fixed-time schedule through
 * a spring-forward gap by firing at the FIRST VALID INSTANT: a `0 2 * * *`
 * report in a zone whose clocks jump 02:00→03:00 runs once that night, at 03:00,
 * not twice and not not-at-all. Through the fall-back overlap it fires ONCE, not
 * twice. Both are deliberate, both match what an operator means by "every night
 * at two", and both are asserted in tests/reports-schedule.test.ts rather than
 * assumed.
 *
 * Because of that, every "when does it fire" question in this feature is
 * answered by croner evaluated in the DEFINITION's timezone — never by
 * arithmetic on UTC offsets. `timezone` exists on a report because delivery is a
 * human activity ("07:00 before the standup, my time"), and the only honest way
 * to honour that is to let the IANA database decide the instants.
 */

/** Normalized 5-field expression, or throws with the shared parser's message. */
export function normalizedReportSchedule(schedule: string): string {
  const normalized = normalizeHeartbeatSchedule(schedule);
  if (!normalized.ok) throw new Error(normalized.error);
  return normalized.expr;
}

/** croner options shared by every report job: vixie mode, never self-scheduling. */
export function reportCronOptions(timezone: string): CronOptions {
  return { timezone, mode: "5-part", domAndDow: false };
}

/** croner in vixie mode (5 fields, day-of-month OR day-of-week), never scheduling itself. */
export function makeReportCron(schedule: string, timezone: string): Cron {
  return new Cron(normalizedReportSchedule(schedule), { ...reportCronOptions(timezone), paused: true });
}

/** Next run strictly after `from`, or null when the expression can never fire again. */
export function nextReportRun(schedule: string, timezone: string, from: Date): Date | null {
  try {
    return makeReportCron(schedule, timezone).nextRun(from);
  } catch {
    return null;
  }
}

/** Next `count` runs after `from`, ascending. Used to pin DST behaviour in tests. */
export function nextReportRuns(schedule: string, timezone: string, from: Date, count = 2): Date[] {
  const out: Date[] = [];
  let cursor: Date;
  try {
    cursor = from;
    const cron = makeReportCron(schedule, timezone);
    while (out.length < count) {
      const next = cron.nextRun(cursor);
      // croner can hand back the same instant right after a DST jump; ask again
      // from just after it instead of looping forever.
      if (!next || next.getTime() <= cursor.getTime()) {
        if (!next) break;
        cursor = new Date(Math.max(cursor.getTime(), next.getTime()) + 60_000);
        continue;
      }
      out.push(next);
      cursor = next;
    }
  } catch {
    return out;
  }
  return out;
}

/** Throws a route-friendly message when a schedule/timezone pair is unusable. */
export function assertReportSchedulable(schedule: string, timezone: string, from = new Date()): void {
  // normalizeHeartbeatSchedule's error text is already a sentence operators read.
  const normalized = normalizeHeartbeatSchedule(schedule);
  if (!normalized.ok) throw new Error(normalized.error);
  if (!nextReportRun(schedule, timezone, from)) throw new Error("This schedule never fires (check the expression and the timezone)");
}

/**
 * Job-lock name for one definition's fires. Fixed per definition (not per
 * fire): the `scheduler_lock` row is the thing every replica shares, and a
 * name that included the fire's timestamp would add a row per scheduled run,
 * forever. Instead the winner takes the lease and HOLDS it until expiry
 * (`holdUntilExpiry`, the `ssl:daily` pattern), so the other replicas' fires of
 * the same minute — milliseconds apart, because they armed the same expression
 * in the same zone — find a live lease and skip.
 */
export function reportLockName(definitionId: number): string {
  return `report:${definitionId}`;
}
