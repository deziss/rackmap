/**
 * Periodic inference-endpoint probing.
 *
 * Separate module (and separate DB lease) from the GPU sampler on purpose: the
 * sampler talks to hosts over SSH and is gated by GPU_COLLECT_ENABLED, while
 * this one makes outbound HTTP calls gated by INFERENCE_ENABLED. An operator can
 * run either without the other, and a hung vLLM endpoint must not delay a GPU
 * sweep (or hold its lease).
 *
 * Tokens/sec is a counter *delta*, so the probe interval is part of the
 * measurement: it must stay roughly constant, which is why this uses a fixed
 * interval rather than a cron.
 */
import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import { probeAllEndpoints, pruneInferenceSamples } from "./inference.service.js";

const PROBE_LOCK = "inference:probe";

let probeTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

export async function runScheduledInferenceProbe(): Promise<boolean> {
  const res = await withJobLock(PROBE_LOCK, env.JOB_LOCK_TTL_MS, async () => {
    const sweep = await probeAllEndpoints();
    const pruned = await pruneInferenceSamples().catch((err: Error) => {
      console.error("[inference] prune failed:", err.message);
      return 0;
    });
    return { ...sweep, pruned };
  });
  if (res.acquired) {
    const r = res.result;
    console.log(`[inference] probed ${r.total} endpoint(s): ${r.up} up, ${r.down} down, ${r.blocked} blocked, pruned ${r.pruned}`);
  }
  return res.acquired;
}

export function startInferenceScheduler(): void {
  if (!env.SCHEDULER_ENABLED || !env.INFERENCE_ENABLED || running) return;
  running = true;
  console.log(`[inference] probing endpoints every ${env.INFERENCE_PROBE_INTERVAL_MS / 1000}s`);
  // First probe shortly after boot so the fleet page has data, then on interval.
  setTimeout(() => {
    if (!running) return; // stopped while we waited
    void runScheduledInferenceProbe().catch((err) => console.error("[inference] probe failed:", (err as Error).message));
    probeTimer = setInterval(() => {
      void runScheduledInferenceProbe().catch((err) => console.error("[inference] probe failed:", (err as Error).message));
    }, env.INFERENCE_PROBE_INTERVAL_MS);
  }, 25_000);
}

export function stopInferenceScheduler(): void {
  running = false;
  if (probeTimer) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
}
