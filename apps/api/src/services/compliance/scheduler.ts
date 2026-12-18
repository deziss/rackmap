import { Cron } from "croner";
import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import { scanFleet } from "./service.js";

/**
 * Scheduled compliance fleet scan — OPT-IN, default OFF (COMPLIANCE_SCAN_ENABLED).
 *
 * Why default-off when drift's nightly scan defaults on: drift is a security
 * sensor quietly watching for an intruder's root key, and the value of that is
 * the record it leaves whether anyone watches or not. A compliance score with
 * nobody watching is a number nobody reads, while the sweep behind it is a
 * fresh SSH exec against every host on your infra. Default-off puts that cost
 * where the value is (operators who want a morning score turn on the 04:00
 * cron); default-on would tax every install for a page some never open.
 *
 * Lease discipline identical to the drift scheduler: every replica fires, only
 * the "compliance:scan" lease holder sweeps and holds it until expiry, so a
 * clock-lagged replica never double-scans the fleet.
 */

let job: Cron | null = null;

export async function runComplianceScan(): Promise<boolean> {
  const res = await withJobLock(
    "compliance:scan",
    env.JOB_LOCK_TTL_MS,
    async () => {
      const r = await scanFleet();
      return { scanned: r.scanned, failed: r.failed, skipped: r.skipped, newViolations: r.newViolations, resolvedViolations: r.resolvedViolations };
    },
    { holdUntilExpiry: true },
  );
  return res.acquired;
}

export function startComplianceScheduler(): void {
  if (!env.SCHEDULER_ENABLED || !env.COMPLIANCE_SCAN_ENABLED || job) return;
  try {
    job = new Cron(env.COMPLIANCE_SCAN_CRON, { mode: "5-part", domAndDow: false, protect: true, catch: true }, () => {
      void runComplianceScan().catch((err) => console.error("[compliance] scheduled scan failed:", (err as Error).message));
    });
    console.log(`[compliance] fleet scan scheduled (${env.COMPLIANCE_SCAN_CRON}); next ${job.nextRun()?.toISOString() ?? "never"}`);
  } catch (err) {
    console.error(`[compliance] COMPLIANCE_SCAN_CRON "${env.COMPLIANCE_SCAN_CRON}" is not a valid 5-field cron expression:`, (err as Error).message);
  }
}

export function stopComplianceScheduler(): void {
  job?.stop();
  job = null;
}
