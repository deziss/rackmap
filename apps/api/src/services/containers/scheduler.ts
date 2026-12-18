import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import { resolveContainerScanTargets, scanContainersBatch } from "./collect.service.js";

/**
 * Periodic fleet container sweep — OPT-IN, default OFF (CONTAINER_SCAN_ENABLED).
 *
 * Decision and reasoning, since the nightly patch/drift crons DO default on:
 * a container sweep costs a fresh SSH exec per host (the probe runs several
 * CLI calls under a per-tool budget, 2–6 s per host), and container
 * inventories change when someone deploys, not on a clock. The product
 * position this feature follows is that the answer must be available the
 * moment it is ASKED ("discover now", and the fleet view quotes the scan
 * time), not that it is pre-computed for every host on a timer. A periodic
 * full-fleet SSH sweep is a meaningful new background burden, so it ships
 * disabled and operators who want guaranteed freshness every N minutes turn
 * it on; at the default 6 h interval one sweep per host per shift.
 *
 * Same lease discipline as every scheduler here: every replica fires, only
 * the "containers:scan" lease holder sweeps, and the lease is held until it
 * expires so a slow replica cannot sweep twice.
 */

let timer: NodeJS.Timeout | null = null;
let sweeping = false;

export async function runScheduledContainerSweep(): Promise<boolean> {
  if (sweeping) return false;
  sweeping = true;
  try {
    const res = await withJobLock(
      "containers:scan",
      env.JOB_LOCK_TTL_MS,
      async () => {
        const ids = await resolveContainerScanTargets();
        const { ok, failed } = await scanContainersBatch(ids);
        return { total: ids.length, ok, failed };
      },
      { holdUntilExpiry: true },
    );
    if (res.acquired) {
      const { total, ok, failed } = res.result;
      console.log(`[containers] scheduled sweep: ${total} server(s), ${ok} scanned, ${failed} failed`);
    }
    return res.acquired;
  } finally {
    sweeping = false;
  }
}

let startTimeout: NodeJS.Timeout | null = null;

export function startContainerScheduler(): void {
  if (!env.SCHEDULER_ENABLED || !env.CONTAINER_SCAN_ENABLED || timer) return;
  console.log(`[containers] fleet sweep every ${Math.round(env.CONTAINER_SCAN_INTERVAL_MS / 60_000)} min`);
  // Same delayed first run as the GPU sampler: a boot must not SSH the whole
  // fleet while it is also being pinged, but an operator who turned the sweep
  // on should see data well before one full interval passes.
  startTimeout = setTimeout(() => {
    void runScheduledContainerSweep()
      .catch((err) => console.error("[containers] scheduled sweep failed:", (err as Error).message))
      .finally(() => {
        timer = setInterval(() => {
          void runScheduledContainerSweep().catch((err) => console.error("[containers] scheduled sweep failed:", (err as Error).message));
        }, env.CONTAINER_SCAN_INTERVAL_MS);
      });
  }, 20_000);
  startTimeout.unref?.();
}

export function stopContainerScheduler(): void {
  if (startTimeout) {
    clearTimeout(startTimeout);
    startTimeout = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
