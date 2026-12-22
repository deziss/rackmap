/**
 * T1-2 credential rotation — the WHEN.
 *
 * The engine (`rotation.service.ts`) decides WHAT happens on a host; routes let
 * an operator ask for it now; this file decides WHEN it happens by itself. Three
 * responsibilities, all under one lease so multiple replicas never double-rotate:
 *
 *  1. ROTATE  policies whose `nextRunAt` has passed. `force:false`, so a policy
 *     whose timestamp has already been advanced by a manual run is a no-op — the
 *     timestamp IS the idempotency key, which is why there is no run-row lock.
 *  2. SWEEP   keys whose GRACE window elapsed. A monthly policy with a 24-hour
 *     grace would otherwise keep an expired key in authorized_keys for a month,
 *     which is the opposite of what an operator installed rotation for.
 *  3. BACKFILL `nextRunAt` for enabled policies that lost it (a bad cron that has
 *     since been fixed, a policy enabled by an older release, a failed run whose
 *     retry window passed while the API was down).
 *
 * LICENCE: scheduled ROTATIONS are gated on `credential_rotation` — that is the
 * paid behaviour. The SWEEP is deliberately NOT: removing a key whose grace has
 * expired is a revocation, and revoking after a downgrade is exactly what the
 * access-grant sweeper does for the same reason (see access-grant-sweeper.ts).
 * An expired key is a live door; leaving it open because a licence lapsed would be
 * indefensible.
 */

import { prisma } from "../db.js";
import { env } from "../env.js";
import { INSTANCE_ID, withJobLock } from "./job-lock.service.js";
import { getLicenseStatus } from "./license.service.js";
import { computeNextRunAt, runRotation, sweepExpiredKeys } from "./rotation.service.js";

/** Policies rotated (or swept) per tick. Rotation is SSH-bound; a tick must not fan out unboundedly. */
const BATCH_SIZE = 20;
/** Hosts touched per sweep pass, for the same reason. */
const SWEEP_BATCH_SIZE = 20;
/** Grace-period backfill only looks at policies rotated within this window. */
const BACKFILL_WINDOW_DAYS = 400;

export interface RotationTickResult {
  due: number;
  rotated: number;
  failed: number;
  swept: number;
  sweepFailures: number;
  backfilled: number;
  licensed: boolean;
}

/**
 * One tick. Exported (and lock-free) so tests can drive it directly; the
 * scheduler wraps it in `withJobLock`.
 */
export async function runRotationTick(now: Date = new Date()): Promise<RotationTickResult> {
  const status = await getLicenseStatus();
  const licensed = status.features.credential_rotation === true;

  const result: RotationTickResult = {
    due: 0,
    rotated: 0,
    failed: 0,
    swept: 0,
    sweepFailures: 0,
    backfilled: 0,
    licensed,
  };

  // 1. Due policies.
  const due = await prisma.rotationPolicy.findMany({
    where: { enabled: true, nextRunAt: { not: null, lte: now } },
    orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
    select: { id: true, scheduleCron: true, timezone: true },
    take: BATCH_SIZE,
  });
  result.due = due.length;

  for (const policy of due) {
    if (!licensed) {
      // Keep the schedule honest instead of firing: the timestamp advances so the
      // tick does not re-read the same 20 policies forever, and the operator sees
      // the next real run when the licence comes back.
      await prisma.rotationPolicy.update({
        where: { id: policy.id },
        data: { nextRunAt: computeNextRunAt(policy.scheduleCron, policy.timezone, now) },
      });
      continue;
    }
    try {
      // Sequential on purpose: rotations open SSH sessions and edit sshd, and a
      // fleet-wide rotation storm at 02:00 is not what "rotate nightly" asked for.
      const run = await runRotation({
        policyId: policy.id,
        source: "scheduled",
        force: false,
        reason: `Scheduled rotation (${policy.scheduleCron} ${policy.timezone})`,
      });
      if (run.ok) result.rotated++;
      else result.failed++;
    } catch (err) {
      // `runRotation` already records failures; an exception here means the policy
      // row itself was unreadable (deleted mid-tick), which is not fatal.
      console.error(`[rotation] scheduled run failed for policy ${policy.id}:`, (err as Error).message);
      result.failed++;
    }
  }

  // 2. Expired keys whose grace has elapsed.
  const sweepTargets = await prisma.rotationKey.findMany({
    where: {
      status: { in: ["previous", "expired"] },
      graceExpiresAt: { not: null, lte: now },
      policy: { policyType: "deploy_keypair" },
    },
    orderBy: { graceExpiresAt: "asc" },
    select: { policyId: true },
    take: SWEEP_BATCH_SIZE,
    distinct: ["policyId"],
  });
  for (const target of sweepTargets) {
    try {
      const sweep = await sweepExpiredKeys(target.policyId);
      if (sweep.ok) result.swept++;
      else result.sweepFailures++;
    } catch (err) {
      console.error(`[rotation] grace sweep failed for policy ${target.policyId}:`, (err as Error).message);
      result.sweepFailures++;
    }
  }

  // 3. Backfill missing timestamps for enabled policies.
  const missing = await prisma.rotationPolicy.findMany({
    where: {
      enabled: true,
      nextRunAt: null,
      lastRotatedAt: { gte: new Date(now.getTime() - BACKFILL_WINDOW_DAYS * 86_400_000) },
    },
    orderBy: { id: "asc" },
    select: { id: true, scheduleCron: true, timezone: true },
    take: BATCH_SIZE,
  });
  for (const policy of missing) {
    const next = computeNextRunAt(policy.scheduleCron, policy.timezone, now);
    // A cron that yields no future run is left NULL rather than guessed at: the
    // policy page shows "next run: —", which is the truth, and it is fixable in
    // the UI. Silently falling back to "in a day" would hide a broken schedule.
    if (!next) continue;
    await prisma.rotationPolicy.update({ where: { id: policy.id }, data: { nextRunAt: next } });
    result.backfilled++;
  }

  return result;
}

// ── scheduler loop ─────────────────────────────────────────────────────────

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

async function tick(): Promise<void> {
  if (running) return; // overlap guard for THIS process; the lease covers replicas
  running = true;
  try {
    const r = await withJobLock("rotation:tick", env.JOB_LOCK_TTL_MS, () => runRotationTick());
    if (r.acquired) {
      const { rotated, failed, swept, sweepFailures, backfilled } = r.result;
      if (rotated || failed || swept || sweepFailures || backfilled) {
        console.log(
          `[rotation] tick: ${rotated} rotated, ${failed} failed, ${swept} swept${
            sweepFailures ? ` (${sweepFailures} sweep failures)` : ""
          }, ${backfilled} schedules backfilled`,
        );
      }
    }
  } catch (err) {
    console.error("[rotation] tick failed:", err);
  } finally {
    running = false;
    if (timer !== null) timer = setTimeout(tick, env.ROTATION_TICK_INTERVAL_MS);
  }
}

export function startRotationScheduler(): void {
  if (!env.SCHEDULER_ENABLED || timer !== null) return;
  console.log(`[rotation] scheduler starting — interval ${env.ROTATION_TICK_INTERVAL_MS}ms`);
  timer = setTimeout(tick, env.ROTATION_TICK_INTERVAL_MS);
}

export function stopRotationScheduler(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  running = false;
}
