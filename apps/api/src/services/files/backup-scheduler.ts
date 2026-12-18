/**
 * T5-FM-JOBS: the scheduler — per-job croner objects, reconciled from the DB.
 * `backup-jobs.ts` runs a job; this file decides WHEN, and it is a thin, honest
 * translation of the reports scheduler (services/reports/scheduler.ts), whose
 * reasoning about DST, multi-replica arming and missed fires is reproduced in
 * that file's header and not re-argued here. The parts specific to backups:
 *
 * ── No back-fill, and it matters more here than for a report ────────────────
 * croner never re-fires missed ticks and neither do we. But a BACKUP is the
 * feature where an operator will ask "it didn't run at 03:00 because the box was
 * down — will it run at 03:07 when I come back?". No: a copy taken six hours
 * later is not the copy the schedule asked for, and a fleet of jobs all firing
 * at container-start would put a disk wall-clock spike exactly where the platform
 * is already busy (and would be indistinguishable, in the run history, from an
 * intentional immediate run). "Run now" exists and is auditable with a human in
 * it; a missed fire is visible in `lastRunAt`/`nextRunAt` and in the run history,
 * which is where an operator looks.
 *
 * ── Arming is reconcile-based, never mutation-based ─────────────────────────
 * Editing a job through the API cannot reach this process's timers directly (a
 * second replica would never hear about it), so the armed set is re-derived from
 * the rows on a fixed interval. `schedule|timezone|enabled` is the arm key: a
 * filter or path edit does not churn timers, a schedule edit does, and a
 * disabled job is unarmed within a reconcile tick.
 *
 * ── A job that cannot be armed is loud and stays unarmed ────────────────────
 * A schedule that was valid when saved can stop arming later (a bad tzdatabase
 * upgrade, an expression that can never fire again). An error line per reconcile
 * and the job is skipped; the loop never dies, because one broken row must not
 * stop every other tenant's backups.
 */
import { Cron } from "croner";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { runBackupJob, type BackupTrigger } from "./backup-jobs.js";
import { normalizeHeartbeatSchedule } from "@inv/shared";

interface ArmedEntry {
  cron: Cron;
  key: string;
}

const armed = new Map<number, ArmedEntry>();
let reconcileTimer: ReturnType<typeof setInterval> | null = null;
let firstTick: ReturnType<typeof setTimeout> | null = null;

/** Nothing here is armed while the feature or the scheduler is off. */
export function backupSchedulerEnabled(): boolean {
  return env.SCHEDULER_ENABLED && env.FILES_ENABLED && env.FILES_BACKUP_ENABLED;
}

function armKey(job: { schedule: string; timezone: string; enabled: boolean }): string {
  return `${job.schedule}|${job.timezone}|${job.enabled ? "on" : "off"}`;
}

/** Fire one job. Exported for tests, the manual tick, and (informative) logging. */
export async function fireBackupJob(job: { id: number; name: string; trigger?: BackupTrigger }): Promise<void> {
  // A scheduled fire has no human actor: the audit row says "scheduler", so a
  // reader never mistakes it for someone's click (same convention as reports).
  const row = await prisma.fileBackupJob.findUnique({ where: { id: job.id } });
  if (!row) return; // deleted between tick and fire: the reconcile will drop the timer
  if (!row.enabled) return; // disabled in the last few milliseconds
  const ctx = { actorId: null, actorEmail: "scheduler", ip: null, tenantId: row.tenantId };
  try {
    await runBackupJob(row, job.trigger ?? "schedule", ctx);
  } catch (err) {
    // runBackupJob records operational failure in its run row; a throw here is a
    // database or programmer error and must not kill the croner object.
    console.error(`[files-backup] scheduled run of "${job.name}" threw:`, (err as Error).message);
  }
}

/**
 * Make the armed set match the rows. Safe to call as often as you like; exported
 * for the manual tick and the tests.
 */
export async function reconcileBackupSchedules(): Promise<{ armed: number; rearmed: number; removed: number }> {
  const jobs = await prisma.fileBackupJob.findMany({
    select: { id: true, name: true, schedule: true, timezone: true, enabled: true },
    orderBy: { id: "asc" },
  });
  const live = new Map(jobs.filter((j) => j.enabled).map((j) => [j.id, j]));
  let rearmed = 0;
  let removed = 0;

  for (const [id, entry] of armed) {
    const job = live.get(id);
    if (!job || armKey(job) !== entry.key) {
      entry.cron.stop();
      armed.delete(id);
      removed++;
    }
  }

  for (const job of live.values()) {
    if (armed.has(job.id)) continue;
    try {
      const normalized = normalizeHeartbeatSchedule(job.schedule);
      if (!normalized.ok) throw new Error(normalized.error);
      // protect: a slow backup skips the next tick instead of stacking a second
      //   copy of itself (and the run row records the refusal as
      //   skipped-overlap when a MANUAL trigger arrives meanwhile).
      // catch:      a throw inside the fire must never take the process down.
      // timezone:   "" = this machine's zone (see backup-jobs.ts `cronZone`).
      const cron = new Cron(
        normalized.expr,
        {
          ...(job.timezone === "" ? {} : { timezone: job.timezone }),
          mode: "5-part",
          domAndDow: false,
          protect: true,
          catch: true,
        },
        // Returning the promise is what makes `protect` mean something: croner
        // only knows a previous fire is still running if it can see it.
        () => fireBackupJob({ id: job.id, name: job.name }),
      );
      armed.set(job.id, { key: armKey(job), cron });
      rearmed++;
    } catch (err) {
      console.error(`[files-backup] job ${job.id} "${job.name}" cannot be armed:`, (err as Error).message);
    }
  }
  return { armed: armed.size, rearmed, removed };
}

export function startBackupScheduler(): void {
  if (!backupSchedulerEnabled() || reconcileTimer) return;
  const tick = () =>
    void reconcileBackupSchedules().catch((err) => console.error("[files-backup] schedule reconcile failed:", (err as Error).message));
  // Deferred, like reports: boot has migrations and seeds to finish, and arming
  // a backup 5 seconds later costs nothing.
  firstTick = setTimeout(() => {
    firstTick = null;
    tick();
    reconcileTimer ??= setInterval(tick, env.FILES_BACKUP_RECONCILE_INTERVAL_MS);
    reconcileTimer.unref?.();
    console.log(
      `[files-backup] ${armed.size} scheduled job(s), reconciling every ${Math.round(env.FILES_BACKUP_RECONCILE_INTERVAL_MS / 1000)}s`,
    );
  }, 5_000);
  firstTick.unref?.();
}

export function stopBackupScheduler(): void {
  if (firstTick) clearTimeout(firstTick);
  firstTick = null;
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = null;
  for (const entry of armed.values()) entry.cron.stop();
  armed.clear();
}

/** Test hook: which jobs are armed right now. */
export function armedBackupJobIds(): number[] {
  return [...armed.keys()].sort((a, b) => a - b);
}
