/**
 * GPU sampling: the periodic agentless probe that fills `gpu_metric_sample`, the
 * retention prune, and the sustained-idle alert.
 *
 * Why RackMap stores this series at all, in a project that otherwise keeps no
 * time series: idle detection and right-sizing are *windowed* questions — "under
 * 5% for six hours" cannot be answered from a current snapshot, and answering it
 * by re-SSH-ing six hours of history is impossible. So this is the one series
 * with a history table, and `GPU_SAMPLE_RETENTION_DAYS` is what stops it from
 * becoming a TSDB by accident. Prometheus/Grafana users get the same numbers from
 * /api/v1/metrics and can keep their own retention there.
 *
 * Concurrency, leases and failure handling follow the existing sweep patterns
 * (patch-scheduler / alert.service): one DB lease across replicas, p-limit over
 * hosts, a failing host recorded and skipped, never a sweep abort.
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import { emitAlert } from "../alerting/emit.js";
import pLimit from "p-limit";
import type { GpuReading } from "@inv/shared";
import { collectGpus } from "./collect.service.js";
import { fleetTotals, meanUtil, sustainedLowUtil } from "./economics.js";

const SAMPLE_LOCK = "gpu:sample";
const ALERT_LOCK = "gpu:idle-alert";

/**
 * Which hosts get the GPU probe. "gpu" (default) restricts it to hosts the
 * inventory already believes have GPUs — `gpuCount > 0` or a GpuType set — which
 * keeps a large CPU-only fleet from paying an extra SSH round-trip per interval.
 * "all" probes everything, so a GPU added to a host without an inventory update
 * is found anyway (that is the discovery story the roadmap wants; it costs an
 * extra probe per host per interval).
 */
async function resolveSampleTargets(): Promise<number[]> {
  const where: Record<string, unknown> = { deletedAt: null };
  if (env.GPU_SAMPLE_TARGETS === "all") {
    const rows = await prisma.server.findMany({ where, select: { id: true }, orderBy: { id: "asc" } });
    return rows.map((r) => r.id);
  }
  where.OR = [{ gpuCount: { gt: 0 } }, { gpuTypeId: { not: null } }];
  const rows = await prisma.server.findMany({ where, select: { id: true }, orderBy: { id: "asc" } });
  return rows.map((r) => r.id);
}

/**
 * Persists one host's readings, indexed by GPU index with the vendor uuid
 * alongside. `procCount` is stored rather than the process list: process names
 * churn per second, and the fleet questions ("is anything running on this card,
 * and who owns it") need the count here and the live list from the on-demand
 * endpoint.
 */
export async function persistGpuSamples(serverId: number, gpus: GpuReading[], collectedAt: Date): Promise<number> {
  if (gpus.length === 0) return 0;
  const rows = gpus.map((g) => ({
    serverId,
    gpuIndex: g.index,
    gpuUuid: g.uuid ?? g.pci ?? g.serial,
    uuidSource: g.uuidSource,
    gpuName: g.name || `GPU ${g.index}`,
    vendor: g.vendor,
    source: g.source,
    utilPct: g.utilPct,
    memUsedMb: g.memUsedMb,
    memTotalMb: g.memTotalMb,
    tempC: g.tempC,
    powerWatts: g.powerWatts,
    powerLimitWatts: g.powerLimitWatts,
    eccUncorrectable: g.eccUncorrectable,
    eccCorrectable: g.eccCorrectable,
    xidCodes: g.xidErrors.length > 0 ? g.xidErrors : undefined,
    xidCount: g.healthAvailable ? g.xidErrors.length : null,
    nvlinkDown: g.healthAvailable && g.nvlinkSupported ? g.nvlink.filter((l) => l.state !== null && l.state !== "Up").length : null,
    nvlinkTotal: g.nvlinkSupported ? g.nvlink.length : null,
    performanceState: g.performanceState,
    procCount: g.processes.length,
    collectedAt,
  }));
  const res = await prisma.gpuMetricSample.createMany({ data: rows });
  return res.count;
}

/**
 * Samples one host. Returns false when the host produced nothing (no GPU, tool
 * missing, SSH failure) — the caller counts those separately, and an empty result
 * is deliberately NOT an error row.
 */
export async function sampleServer(serverId: number): Promise<{ ok: boolean; gpus: number }> {
  try {
    const result = await collectGpus(serverId);
    const at = new Date(result.collectedAt);
    const written = await persistGpuSamples(serverId, result.gpus, at);
    // A host with GPUs whose inventory says otherwise should be corrected —
    // that is the agentless discovery half of the feature. Only ever raises the
    // count and never overwrites an operator's manual GpuType.
    if (result.gpus.length > 0) {
      await prisma
        .$transaction([
          prisma.server.updateMany({ where: { id: serverId, gpuCount: { lt: result.gpus.length } }, data: { gpuCount: result.gpus.length } }),
        ])
        .catch(() => {});
    }
    return { ok: written > 0, gpus: result.gpus.length };
  } catch (err) {
    // SSH errors are routine (host down, credentials rotated) and the TCP probe
    // already alerts on the host itself; log at low volume like alert.service.
    console.warn(`[gpu] sample failed for server ${serverId}: ${(err as Error).message}`);
    return { ok: false, gpus: 0 };
  }
}

export async function runGpuSampleSweep(): Promise<{ targets: number; ok: number; gpus: number }> {
  const ids = await resolveSampleTargets();
  const limit = pLimit(Math.max(1, env.PING_CONCURRENCY));
  let ok = 0;
  let gpus = 0;
  await Promise.allSettled(
    ids.map((id) =>
      limit(async () => {
        const res = await sampleServer(id);
        if (res.ok) ok++;
        gpus += res.gpus;
      }),
    ),
  );
  return { targets: ids.length, ok, gpus };
}

/** Drops history older than GPU_SAMPLE_RETENTION_DAYS. */
export async function pruneGpuSamples(): Promise<number> {
  const cutoff = new Date(Date.now() - env.GPU_SAMPLE_RETENTION_DAYS * 86_400_000);
  const res = await prisma.gpuMetricSample.deleteMany({ where: { collectedAt: { lt: cutoff } } });
  return res.count;
}

/**
 * GPU sample window for the idle rule. Must comfortably exceed the sustained
 * window, otherwise "6 hours below 5%" is unmeasurable and the rule reports
 * unknown instead of guessing.
 */
export function idleWindowHours(): number {
  return Math.max(env.GPU_IDLE_SUSTAINED_HOURS * 2, 6);
}

export interface GpuIdleStatus {
  serverId: number;
  gpuIndex: number;
  verdict: "idle" | "busy" | "unknown";
  sustainedHours: number;
  avgUtilPct: number | null;
  lastSeenAt: string | null;
  reason: string | null;
}

/** Latest sample per (server, gpu) inside the window, plus its history. */
async function loadWindow(windowHours: number) {
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const samples = await prisma.gpuMetricSample.findMany({
    where: { collectedAt: { gte: since } },
    select: {
      serverId: true,
      gpuIndex: true,
      utilPct: true,
      collectedAt: true,
      server: { select: { id: true, hostname: true, ip: true, environment: true } },
    },
    orderBy: { collectedAt: "asc" },
  });
  const grouped = new Map<string, typeof samples>();
  for (const s of samples) {
    const key = `${s.serverId}:${s.gpuIndex}`;
    const list = grouped.get(key) ?? [];
    list.push(s);
    grouped.set(key, list);
  }
  return grouped;
}

/**
 * Evaluates the sustained-idle rule for every GPU with history and emits
 * trigger/resolve alerts. The maths lives in economics.ts as a pure function;
 * this function only moves rows between the database and emitAlert.
 *
 * Dedup key per GPU means the alert incident opens once and closes when the GPU
 * goes back to work, rather than firing every interval.
 */
export async function evaluateIdleGpus(): Promise<{ checked: number; idle: number; triggered: number; resolved: number }> {
  const windowHours = idleWindowHours();
  const grouped = await loadWindow(windowHours);
  const now = Date.now();
  let triggered = 0;
  let resolved = 0;
  let idle = 0;

  // Which idle incidents are currently open, read back from the event log rather
  // than remembered in memory (an in-memory map would lose every open incident on
  // restart and then re-alert, or never resolve). Lookback is bounded by the GPU
  // retention window so the query stays cheap on a long-lived event table.
  const openKeys = await lastAlertActionsById("metric_alert", IDLE_DEDUP_PREFIX, alertLookbackHours());

  for (const [key, rows] of grouped) {
    const first = rows[0]!;
    const verdict = sustainedLowUtil(
      rows.map((r) => ({ at: r.collectedAt.getTime(), utilPct: r.utilPct })),
      { thresholdPct: env.GPU_IDLE_UTIL_PCT, sustainedHours: env.GPU_IDLE_SUSTAINED_HOURS, windowHours, now },
    );
    if (verdict.verdict === "idle") idle++;
    const dedupKey = `${IDLE_DEDUP_PREFIX}${key}`;
    const [serverId, gpuIndex] = key.split(":").map(Number);
    const hostname = first.server.hostname ?? first.server.ip ?? `server ${serverId}`;

    if (verdict.verdict === "idle" && openKeys.get(dedupKey) !== "trigger") {
      await emitAlert({
        type: "metric_alert",
        severity: "warning",
        action: "trigger",
        dedupKey,
        serverId,
        environment: first.server.environment,
        title: `GPU ${gpuIndex} on ${hostname} idle for ${Math.round(verdict.runHours)}h`,
        summary:
          `GPU ${gpuIndex} on ${hostname} has stayed at or below ${env.GPU_IDLE_UTIL_PCT}% utilization for ` +
          `${round(verdict.runHours, 1)}h (requires ${env.GPU_IDLE_SUSTAINED_HOURS}h). Average over the window: ` +
          `${verdict.runHours > 0 ? "≤" : ""}${env.GPU_IDLE_UTIL_PCT}%. This GPU is burning money: check whether it can be ` +
          `consolidated (Settings → GPU fleet shows $/GPU-hour and a right-sizing suggestion).`,
        payload: { gpuIndex, sustainedHours: round(verdict.runHours, 2), windowHours, coverage: verdict.coverage, serverId },
      });
      triggered++;
    } else if (verdict.verdict === "busy" && openKeys.get(dedupKey) === "trigger") {
      await emitAlert({
        type: "metric_alert",
        severity: "info",
        action: "resolve",
        dedupKey,
        serverId,
        environment: first.server.environment,
        title: `GPU ${gpuIndex} on ${hostname} is working again`,
        summary: `GPU ${gpuIndex} on ${hostname} exceeded ${env.GPU_IDLE_UTIL_PCT}% utilization, so the idle alert is resolved.`,
        payload: { gpuIndex, serverId },
      });
      resolved++;
    }
  }

  return { checked: grouped.size, idle, triggered, resolved };
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** Idle status per GPU, for the fleet report (no alerts emitted). */
export async function gpuIdleStatuses(): Promise<GpuIdleStatus[]> {
  const windowHours = idleWindowHours();
  const grouped = await loadWindow(windowHours);
  const now = Date.now();
  const out: GpuIdleStatus[] = [];
  for (const [key, rows] of grouped) {
    const [serverId, gpuIndex] = key.split(":").map(Number);
    const verdict = sustainedLowUtil(
      rows.map((r) => ({ at: r.collectedAt.getTime(), utilPct: r.utilPct })),
      { thresholdPct: env.GPU_IDLE_UTIL_PCT, sustainedHours: env.GPU_IDLE_SUSTAINED_HOURS, windowHours, now },
    );
    out.push({
      serverId: serverId!,
      gpuIndex: gpuIndex!,
      verdict: verdict.verdict,
      sustainedHours: verdict.runHours,
      avgUtilPct: meanUtil(rows.map((r) => r.utilPct)),
      lastSeenAt: verdict.lastSeenAt === null ? null : new Date(verdict.lastSeenAt).toISOString(),
      reason: verdict.reason,
    });
  }
  return out;
}

/** Dedup prefix for the idle incident; also the prefix the report filters on. */
const IDLE_DEDUP_PREFIX = "rackmap:gpu:idle:";

function alertLookbackHours(): number {
  return Math.min(Math.max(idleWindowHours() * 3, 24), 720);
}

/**
 * Last action ("trigger" | "resolve" | "info") per dedupKey for events whose key
 * starts with `prefix`. Used to decide whether an incident is open, since the
 * event log is the only durable alert state in RackMap.
 */
async function lastAlertActionsById(type: string, prefix: string, lookbackHours: number): Promise<Map<string, string>> {
  const since = new Date(Date.now() - lookbackHours * 3_600_000);
  const rows = await prisma.alertEvent.findMany({
    where: { type, createdAt: { gte: since } },
    select: { dedupKey: true, action: true },
    orderBy: { createdAt: "asc" },
  });
  const out = new Map<string, string>();
  for (const r of rows) {
    if (!r.dedupKey || !r.dedupKey.startsWith(prefix)) continue;
    out.set(r.dedupKey, r.action);
  }
  return out;
}

let sampleTimer: ReturnType<typeof setInterval> | null = null;
let alertTimer: ReturnType<typeof setInterval> | null = null;
let sweeping = false;
let alerting = false;

/**
 * One sweep under the shared lease: sample the fleet, then prune. Pruning in the
 * same job means retention cannot be forgotten on a deployment where only the
 * sampler runs.
 */
export async function runScheduledGpuSweep(): Promise<boolean> {
  if (sweeping) return false;
  sweeping = true;
  try {
    const res = await withJobLock(SAMPLE_LOCK, env.JOB_LOCK_TTL_MS, async () => {
      const sweep = await runGpuSampleSweep();
      const pruned = await pruneGpuSamples().catch((err: Error) => {
        console.error("[gpu] prune failed:", err.message);
        return 0;
      });
      return { ...sweep, pruned };
    });
    if (res.acquired) {
      const r = res.result;
      console.log(`[gpu] sampled ${r.ok}/${r.targets} host(s), ${r.gpus} GPU(s), pruned ${r.pruned} sample(s)`);
    }
    return res.acquired;
  } finally {
    sweeping = false;
  }
}

export async function runScheduledIdleAlerts(): Promise<boolean> {
  if (alerting || !env.GPU_IDLE_ALERT_ENABLED) return false;
  alerting = true;
  try {
    const res = await withJobLock(ALERT_LOCK, env.JOB_LOCK_TTL_MS, evaluateIdleGpus);
    if (res.acquired) {
      const r = res.result;
      if (r.triggered > 0 || r.resolved > 0) {
        console.log(`[gpu] idle check: ${r.idle}/${r.checked} GPU(s) idle, ${r.triggered} alert(s), ${r.resolved} resolved`);
      }
    }
    return res.acquired;
  } finally {
    alerting = false;
  }
}

export function startGpuScheduler(): void {
  if (!env.SCHEDULER_ENABLED) return;
  if (env.GPU_COLLECT_ENABLED) {
    console.log(`[gpu] sampling every ${env.GPU_SAMPLE_INTERVAL_MS / 1000}s (targets: ${env.GPU_SAMPLE_TARGETS})`);
    // Delayed so a boot does not SSH the whole fleet while it is also being
    // pinged; same reasoning as the metrics alert sweep.
    setTimeout(() => {
      void runScheduledGpuSweep()
        .catch((err) => console.error("[gpu] sweep failed:", (err as Error).message))
        .finally(() => {
          sampleTimer ??= setInterval(() => {
            void runScheduledGpuSweep().catch((err) => console.error("[gpu] sweep failed:", (err as Error).message));
          }, env.GPU_SAMPLE_INTERVAL_MS);
        });
    }, 20_000);
  }
  if (env.GPU_IDLE_ALERT_ENABLED) {
    alertTimer = setInterval(() => {
      void runScheduledIdleAlerts().catch((err) => console.error("[gpu] idle alert check failed:", (err as Error).message));
    }, Math.max(60_000, env.METRICS_ALERT_INTERVAL_MS));
  }
}

export function stopGpuScheduler(): void {
  if (sampleTimer) {
    clearInterval(sampleTimer);
    sampleTimer = null;
  }
  if (alertTimer) {
    clearInterval(alertTimer);
    alertTimer = null;
  }
}

/** Totals for the report header, shared by the report and Prometheus export. */
export async function gpuFleetTotals(windowHours: number) {
  const grouped = await gpuIdleStatuses();
  void windowHours;
  const idle = grouped.filter((g) => g.verdict === "idle").length;
  const unknown = grouped.filter((g) => g.verdict === "unknown").length;
  return { idleGpuCount: idle, unknownGpuCount: unknown, totalGpusTracked: grouped.length, avgUtilPct: meanUtil(grouped.map((g) => g.avgUtilPct)) };
}

export { fleetTotals };
