/**
 * Forecast scheduler (T2-7) — the `startX`/`stopX` pair for index.ts.
 *
 * Pattern is copied from services/gpu/gpu-sampler.service.ts, because that is the
 * shape this repo settled on for periodic fleet work:
 *
 *  - an in-process `running` flag so a slow tick cannot overlap itself,
 *  - `withJobLock` so several API replicas elect one runner through the shared
 *    `scheduler_lock` table rather than every replica recomputing every host,
 *  - a delayed first run so boot does not pile a third fleet-wide SSH wave on top
 *    of the ping sweep and the metrics sweep,
 *  - a `.unref()`-free plain `setInterval` cleared in `stop…`, so shutdown stops
 *    cleanly and does not hold the process open.
 *
 * It has its OWN lease name ("forecast:compute"), not a shared one: like the
 * metrics sweep, this is an independent workload, and it is preferable for one
 * replica to own the ping sweep while another owns this.
 *
 * Sampling is NOT done here. The disk/load samples are written by the metrics
 * alert sweep that already SSHes every host every METRICS_ALERT_INTERVAL_MS
 * (see services/forecast/sampler.service.ts for why). This loop only derives:
 * read retained samples, fit, persist, reconcile alerts, prune. It performs no
 * SSH at all, which is what keeps forecasting from adding any new load on the
 * fleet — or on the agentless guarantee, which it does not touch.
 */
import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import { pruneForecastSamples } from "./sampler.service.js";
import { pruneStaleForecasts, runForecastSweep } from "./compute.service.js";

const LOCK_NAME = "forecast:compute";

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** One sweep + retention prune under the lease. Returns false if another replica owns it. */
export async function runScheduledForecastSweep(): Promise<boolean> {
  if (running || !env.FORECAST_ALERT_ENABLED) return false;
  running = true;
  try {
    const res = await withJobLock(LOCK_NAME, env.JOB_LOCK_TTL_MS, async () => {
      const sweep = await runForecastSweep();
      // Pruning in the same job means retention cannot be forgotten on a
      // deployment where only this loop runs. Failures are contained: a prune
      // error must not lose the sweep's results or stop the alerts.
      const samples = await pruneForecastSamples().catch((err: Error) => {
        console.error("[forecast] sample prune failed:", err.message);
        return { disk: 0, load: 0 };
      });
      const stale = await pruneStaleForecasts().catch((err: Error) => {
        console.error("[forecast] forecast prune failed:", err.message);
        return 0;
      });
      return { ...sweep, ...samples, stale };
    });
    if (res.acquired) {
      const r = res.result;
      console.log(
        `[forecast] ${r.computed} forecast(s) computed, ${r.triggered} triggered, ${r.resolved} resolved; ` +
          `pruned ${r.disk} disk + ${r.load} load sample(s), ${r.stale} stale forecast(s)`,
      );
    }
    return res.acquired;
  } finally {
    running = false;
  }
}

export function startForecastScheduler(): void {
  if (!env.SCHEDULER_ENABLED || !env.FORECAST_ALERT_ENABLED) return;
  console.log(`[forecast] recomputing every ${Math.round(env.FORECAST_INTERVAL_MS / 1000)}s`);
  // Loud, once, at boot: forecasting derives from a series written by the metrics
  // alert sweep, so if that is off there is nothing to derive from and every host
  // will read `insufficient_data` forever. Silence here would look like a broken
  // feature rather than a configuration choice.
  if (env.FORECAST_SAMPLE_ENABLED && !env.METRICS_ALERT_ENABLED) {
    console.warn(
      "[forecast] METRICS_ALERT_ENABLED=false, so no disk/load samples are being recorded and forecasts cannot build. " +
        "Enable METRICS_ALERT_ENABLED (no extra SSH traffic) or set FORECAST_ALERT_ENABLED=false.",
    );
  }
  // Deferred so a boot does not run a fleet-wide derive concurrently with the two
  // sweeps that are producing the data it reads.
  setTimeout(() => {
    void runScheduledForecastSweep().catch((err) => console.error("[forecast] sweep failed:", (err as Error).message));
    timer ??= setInterval(() => {
      void runScheduledForecastSweep().catch((err) => console.error("[forecast] sweep failed:", (err as Error).message));
    }, env.FORECAST_INTERVAL_MS);
  }, 30_000);
}

export function stopForecastScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
