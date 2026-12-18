import { Cron } from "croner";
import type { ReportKind, ReportScope, ReportFormat } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { writeAuditDirect } from "../../lib/audit.js";
import { withJobLock } from "../job-lock.service.js";
import { REPORT_RETENTION_JOB, executeReport, pruneReportArtifacts } from "./run.js";
import { normalizedReportSchedule, reportCronOptions, reportLockName } from "./schedule.js";

/**
 * Report scheduler (T2-5) — the `startReportScheduler`/`stopReportScheduler` pair
 * index.ts expects.
 *
 * ── Why per-definition croner objects instead of one tick loop ─────────────
 * Every other periodic job here is a single fixed interval ("sweep the fleet every
 * N"), so one `setInterval` is the right shape. A report's schedule belongs to
 * the DEFINITION, in the definition's own timezone, and there can be dozens —
 * "07:00 Europe/Berlin weekdays", "first of the month 06:00 Asia/Kolkata". Only a
 * cron engine evaluated per schedule in its own zone gets those right, and
 * croner 11 is already a dependency and already the thing the
 * heartbeat/maintenance features delegate DST questions to (see
 * services/maintenance/schedule.ts: a fixed time inside a spring-forward gap
 * fires at the FIRST VALID INSTANT, and once through a fall-back overlap — which
 * is what operators mean, so this feature does not reimplement it).
 *
 * ── Reconciliation ────────────────────────────────────────────────────────
 * Definitions are edited through the API at any moment, and every replica has to
 * agree on what is armed. So instead of arming on a mutation (which would live in
 * one process's memory and drift across replicas) the scheduler re-reads the
 * active definitions every REPORT_RECONCILE_INTERVAL_MS (default 60s) and re-arms
 * only what changed: `schedule|timezone` is the key, so an edit to recipients
 * does not churn timers and an edit to the cron does. Worst case an edit takes a
 * minute to take effect, which for a cron-scheduled email is not a bug.
 *
 * ── Multi-replica ─────────────────────────────────────────────────────────
 * All replicas arm the same schedules and therefore fire at the same instant.
 * The work is wrapped in `withJobLock(report:<id>, …, { holdUntilExpiry })` — the
 * `ssl:daily` pattern — so exactly one replica runs a given fire, and a replica
 * whose clock is a few seconds behind does not pick up a released lease and email
 * the same report twice. Losing the lease is normal and not logged.
 *
 * ── A definition that is overdue because the API was down ──────────────────
 * croner does not back-fill missed fires, and neither do we: an email that goes
 * out six hours late because the box was off is worse than the next scheduled
 * one, and "generate now" exists.
 */

interface ArmedEntry {
  cron: Cron;
  key: string;
}

const armed = new Map<number, ArmedEntry>();
let reconcileTimer: ReturnType<typeof setInterval> | null = null;
let retentionTimer: ReturnType<typeof setInterval> | null = null;
let inFlight = new Set<number>();

/** An hour between retention passes; the JobLock keeps the cost of losing one at one query. */
const RETENTION_INTERVAL_MS = 3_600_000;

/**
 * Artifact retention: delete bytes older than REPORT_RETENTION_DAYS (rows are
 * kept, marked — see pruneReportArtifacts). Audited when it actually removes
 * something: "the emailed access reviews from September are gone now" is a
 * records-retention fact an admin is entitled to read in the audit log.
 */
export async function runReportRetention(): Promise<void> {
  const lock = await withJobLock(REPORT_RETENTION_JOB, env.JOB_LOCK_TTL_MS, async () => {
    const result = await pruneReportArtifacts();
    if (result.artifactsDeleted > 0) {
      await writeAuditDirect({
        ctx: { actorId: null, actorEmail: "scheduler", ip: null },
        category: "data",
        action: "report.retention",
        entity: "ReportArtifact",
        after: { artifactsDeleted: result.artifactsDeleted, bytesFreed: result.bytesFreed, retentionDays: env.REPORT_RETENTION_DAYS },
      });
      console.log(`[reports] retention removed ${result.artifactsDeleted} artifact(s), ${result.bytesFreed} bytes`);
    }
    return result;
  });
  void lock;
}

/** The fields whose change requires re-arming croner. */
function armKey(def: { schedule: string; timezone: string }): string {
  return `${def.schedule}|${def.timezone}`;
}

/** Runs one definition's fire: lease, build, store, deliver, audit. */
export async function fireDefinition(def: {
  id: number;
  name: string;
  kind: string;
  recipients: string[];
  formats: string[];
  scope: unknown;
}): Promise<boolean> {
  if (inFlight.has(def.id)) return false;
  inFlight.add(def.id);
  try {
    const res = await withJobLock(
      reportLockName(def.id),
      env.JOB_LOCK_TTL_MS,
      async () =>
        executeReport(
          {
            id: def.id,
            name: def.name,
            kind: def.kind as ReportKind,
            recipients: def.recipients,
            formats: def.formats as ReportFormat[],
            scope: (def.scope ?? {}) as ReportScope,
          },
          "schedule",
          // A scheduled run has no human actor. `actorEmail` says which, so an
          // audit reader never mistakes it for an anonymous user's click.
          { actorId: null, actorEmail: "scheduler", ip: null },
        ),
      { holdUntilExpiry: true },
    );
    if (res.acquired) {
      const r = res.result;
      console.log(
        `[reports] "${def.name}" (${def.kind}) run #${r.runId} ${r.status}: ${r.rowCount ?? 0} row(s), delivery ${r.delivery ?? "-"}${r.deliveryError ? ` (${r.deliveryError})` : ""}${r.error ? ` — build error: ${r.error}` : ""}`,
      );
    }
    return res.acquired;
  } finally {
    inFlight.delete(def.id);
  }
}

/**
 * Re-reads definitions and makes the armed set match them. Exported for tests
 * and for the manual tick; safe to call as often as you like.
 */
export async function reconcileReportSchedules(now = new Date()): Promise<{ armed: number; rearmed: number; removed: number }> {
  const defs = await prisma.reportDefinition.findMany({
    where: { active: true },
    select: { id: true, name: true, kind: true, schedule: true, timezone: true, recipients: true, formats: true, scope: true },
    orderBy: { id: "asc" },
  });
  const live = new Map(defs.map((d) => [d.id, d]));
  let rearmed = 0;
  let removed = 0;

  // Stop what is gone or changed.
  for (const [id, entry] of armed) {
    const def = live.get(id);
    if (!def || armKey(def) !== entry.key) {
      entry.cron.stop();
      armed.delete(id);
      removed++;
    }
  }

  for (const def of defs) {
    if (armed.has(def.id)) continue;
    let cron: Cron;
    try {
      // protect: skip a tick rather than stack one if a report is still running.
      // catch: a throw inside the callback must not take the process with it.
      // (Same constructor-option form as ssl-daily-scan / patch-scheduler.)
      cron = new Cron(normalizedReportSchedule(def.schedule), { ...reportCronOptions(def.timezone), protect: true, catch: true }, () => {
        void fireDefinition(def).catch((err) => console.error(`[reports] scheduled run of "${def.name}" failed:`, (err as Error).message));
      });
    } catch (err) {
      // A definition can only be saved with a valid schedule, so reaching here
      // means the TZ database or the expression moved under us. Loud, and the
      // definition stays unarmed rather than killing the loop.
      console.error(`[reports] "${def.name}" (${def.id}) cannot be armed:`, (err as Error).message);
      continue;
    }
    const entry: ArmedEntry = { key: armKey(def), cron };
    armed.set(def.id, entry);
    rearmed++;
  }

  return { armed: armed.size, rearmed, removed };
}

export function scheduledReportCount(): number {
  return armed.size;
}

export function startReportScheduler(): void {
  if (!env.SCHEDULER_ENABLED || !env.REPORT_ENABLED || reconcileTimer) return;
  const tick = () =>
    void reconcileReportSchedules().catch((err) => console.error("[reports] schedule reconcile failed:", (err as Error).message));
  // Deferred so a restart does not race the migration/seed work at boot; the
  // first reconcile arms everything within a few seconds either way.
  setTimeout(() => {
    tick();
    reconcileTimer ??= setInterval(tick, env.REPORT_RECONCILE_INTERVAL_MS);
    console.log(`[reports] ${armed.size} scheduled report(s), reconciling every ${Math.round(env.REPORT_RECONCILE_INTERVAL_MS / 1000)}s`);
  }, 5_000);
  // Same shape as the SSH recording retention: an hourly pass behind a job
  // lock, so N replicas prune once and a restarted replica prunes immediately.
  retentionTimer ??= setInterval(() => void runReportRetention().catch((err) => console.error("[reports] retention failed:", err)), RETENTION_INTERVAL_MS);
  retentionTimer.unref?.();
  void runReportRetention().catch((err) => console.error("[reports] initial retention failed:", err));
}

export function stopReportScheduler(): void {
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = null;
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = null;
  for (const entry of armed.values()) entry.cron.stop();
  armed.clear();
}

/** Test hook: the armed set, for asserting reconcile behaviour. */
export function armedReportIds(): number[] {
  return [...armed.keys()].sort((a, b) => a - b);
}
