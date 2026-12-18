/**
 * Persisting the two resource series the forecast needs (T2-7).
 *
 * WHY THIS FILE EXISTS AT ALL — read before deleting it.
 *
 * The roadmap item says "prediction from history you already store". The audit
 * done before any code was written (see the comment above the forecast models in
 * prisma/schema.prisma) found that the premise is only true for GPU and for
 * up/down status:
 *
 *   StatusCheck      status + latency only. 30 d AND a 10 000-row global cap,
 *                    sampled to 1 row/15 min, pruned by whichever bites first.
 *                    No disk, no CPU.
 *   GpuMetricSample  GPU only, 14 d.
 *   InferenceSample  endpoint counters only, 14 d.
 *   ServerSnapshot   hashed drift blob, no numeric series.
 *   atop             retention belongs to the target host, and we do not install
 *                    it (agentless guarantee), so a forecast may not depend on it.
 *
 * `df -P` and /proc/loadavg ARE fetched today — by fetchMetrics(), every
 * METRICS_ALERT_INTERVAL_MS, by the metrics alert sweep that already SSHes every
 * host — and then thrown away. So this module does not add a collector: it stops
 * discarding what the product already paid an SSH round-trip for. That is what
 * keeps it inside the agentless guarantee and inside the product's own rule
 * against becoming a general APM: one row per mountpoint per
 * FORECAST_SAMPLE_INTERVAL_MS, pruned at FORECAST_SAMPLE_RETENTION_DAYS.
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import type { ServerMetricsDto } from "@inv/shared";

/**
 * In-process "last row written per key" map, for the same reason and with the
 * same caveat as lastRecordedAt in services/status.service.ts: the sweep is
 * lease-guarded so one replica runs it, and after a restart the first tick just
 * writes a fresh row. Keys are namespaced because disk and load are separate
 * series for the same server id.
 */
const lastSampleAt = new Map<string, number>();

/** Test hook: forget the sampling state. */
export function resetForecastSampling(): void {
  lastSampleAt.clear();
}

/** Mountpoints an operator declared uninteresting (snapshots, EFI, image caches). */
export function excludedMounts(): string[] {
  return env.FORECAST_DISK_EXCLUDE_PREFIXES.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function isExcluded(mount: string, prefixes: string[]): boolean {
  return prefixes.some((p) => mount === p || mount.startsWith(`${p}/`));
}

/**
 * Should this (server, series) get a row now? True when nothing is recorded yet
 * or the thinning interval has passed. `nowMs` is a parameter so the behaviour is
 * testable without waiting 15 minutes.
 */
export function shouldRecordSample(key: string, nowMs: number, intervalMs: number = env.FORECAST_SAMPLE_INTERVAL_MS): boolean {
  if (intervalMs <= 0) return true;
  const last = lastSampleAt.get(key);
  if (last === undefined) return true;
  // Negative elapsed means the clock moved backwards past the last timestamp we
  // recorded (an NTP step, or a host rebuilt with a wrong clock and later
  // corrected). Admitting the sample is the safe direction: thinning degrades to
  // the sweep's own cadence, which is a bounded amount of extra writing and
  // exactly what this feature cost before it existed. Refusing would keep the gate
  // shut until wall-clock time caught up with the stale future timestamp, i.e. the
  // series quietly stops growing and every forecast on that host decays to
  // insufficient_data with no error anywhere.
  return nowMs - last <= 0 || nowMs - last >= intervalMs;
}

/** Callers that write rows must stamp the sampler, or thinning never engages. */
export function markSampleRecorded(key: string, nowMs: number = Date.now()): void {
  lastSampleAt.set(key, nowMs);
}

export interface SampleWriteResult {
  diskRows: number;
  loadRows: number;
  mounts: string[];
}

/**
 * Writes the disk and load readings out of an ALREADY-COLLECTED metrics DTO.
 * Takes the DTO rather than a serverId on purpose: the caller is the metrics
 * alert sweep, which has just paid for the SSH round-trip, and forcing a second
 * fetch here would double the fleet's SSH load for no new information.
 *
 * Rows are written with the caller's timestamp for every row of one sweep, so a
 * mount's series is monotonic and a `df` that took half a second cannot create
 * two adjacent samples 500 ms apart and flatten the measured slope.
 */
export async function recordResourceSamples(serverId: number, metrics: ServerMetricsDto, collectedAt: Date = new Date()): Promise<SampleWriteResult> {
  if (!env.FORECAST_SAMPLE_ENABLED) return { diskRows: 0, loadRows: 0, mounts: [] };
  const nowMs = collectedAt.getTime();
  const prefixes = excludedMounts();

  const disks = metrics.disks.filter((d) => d.totalBytes > 0 && !isExcluded(d.mount, prefixes));
  // Deduplicate by mount: `df -P` can legitimately repeat a mount through a
  // bind, and two rows for the same (mount, timestamp) would double-weight that
  // point in the regression.
  const byMount = new Map<string, { usedBytes: number; totalBytes: number; pct: number }>();
  for (const d of disks) if (!byMount.has(d.mount)) byMount.set(d.mount, { usedBytes: d.usedBytes, totalBytes: d.totalBytes, pct: d.pct });

  let diskRows = 0;
  if (byMount.size > 0 && shouldRecordSample(`disk:${serverId}`, nowMs)) {
    const res = await prisma.diskMetricSample.createMany({
      data: [...byMount.entries()].map(([mount, d]) => ({
        serverId,
        mount,
        usedBytes: BigInt(Math.round(d.usedBytes)),
        totalBytes: BigInt(Math.round(d.totalBytes)),
        pct: d.pct,
        collectedAt,
      })),
    });
    diskRows = res.count;
    markSampleRecorded(`disk:${serverId}`, nowMs);
  }

  let loadRows = 0;
  if (shouldRecordSample(`load:${serverId}`, nowMs)) {
    await prisma.loadMetricSample.create({
      data: {
        serverId,
        loadAvg1: metrics.cpu.loadAvg1,
        loadAvg5: metrics.cpu.loadAvg5,
        loadAvg15: metrics.cpu.loadAvg15,
        cores: Math.max(1, metrics.cpu.cores),
        collectedAt,
      },
    });
    loadRows = 1;
    markSampleRecorded(`load:${serverId}`, nowMs);
  }

  return { diskRows, loadRows, mounts: [...byMount.keys()] };
}

/**
 * Retention for both series, following pruneStatusHistory(): age first, then a
 * global row cap that evicts the oldest rows by id (ids are assigned in insert
 * order, so "oldest" is "lowest id"). Age alone is not a bound — 10 000 hosts at
 * one row per 15 min is 2 M rows/day — and a cap alone silently shortens the
 * forecast horizon on a large fleet, which is exactly the failure this feature
 * is obliged to report rather than hide. That is why FORECAST_MAX_ROWS feeds the
 * `limitation` text the UI shows.
 */
export async function pruneForecastSamples(): Promise<{ disk: number; load: number }> {
  const cutoff = new Date(Date.now() - env.FORECAST_SAMPLE_RETENTION_DAYS * 86_400_000);
  let disk = (await prisma.diskMetricSample.deleteMany({ where: { collectedAt: { lt: cutoff } } })).count;
  let load = (await prisma.loadMetricSample.deleteMany({ where: { collectedAt: { lt: cutoff } } })).count;

  if (env.FORECAST_MAX_ROWS > 0) {
    disk += await capRows("disk", env.FORECAST_MAX_ROWS);
    load += await capRows("load", env.FORECAST_MAX_ROWS);
  }
  return { disk, load };
}

async function capRows(series: "disk" | "load", keepNewest: number): Promise<number> {
  if (keepNewest === 0) {
    return series === "disk"
      ? (await prisma.diskMetricSample.deleteMany({})).count
      : (await prisma.loadMetricSample.deleteMany({})).count;
  }
  // Ids come from a BIGSERIAL per table and are assigned in insert order, so the
  // (keepNewest)-th row counting backwards is the boundary between keep and drop.
  const boundary =
    series === "disk"
      ? await prisma.diskMetricSample.findMany({ orderBy: { id: "desc" }, skip: keepNewest - 1, take: 1, select: { id: true } })
      : await prisma.loadMetricSample.findMany({ orderBy: { id: "desc" }, skip: keepNewest - 1, take: 1, select: { id: true } });
  const row = boundary[0];
  if (!row) return 0;
  return series === "disk"
    ? (await prisma.diskMetricSample.deleteMany({ where: { id: { lt: row.id } } })).count
    : (await prisma.loadMetricSample.deleteMany({ where: { id: { lt: row.id } } })).count;
}

/**
 * What this install can actually support, for the UI header and for the report.
 * `oldestDiskSample` is the truth about how much history exists RIGHT NOW, as
 * opposed to the configured ceiling — a three-day-old install keeps 14 days in
 * principle and 3 in practice, and the UI must say the latter.
 */
export async function forecastRetentionReport() {
  const [diskAgg, loadAgg, diskCount, configured] = await Promise.all([
    prisma.diskMetricSample.aggregate({ _min: { collectedAt: true }, _max: { collectedAt: true }, _count: { _all: true } }),
    prisma.loadMetricSample.aggregate({ _min: { collectedAt: true }, _max: { collectedAt: true }, _count: { _all: true } }),
    prisma.diskMetricSample.groupBy({ by: ["serverId"], _count: { _all: true } }),
    Promise.resolve({
      retentionDays: env.FORECAST_SAMPLE_RETENTION_DAYS,
      sampleIntervalMs: env.FORECAST_SAMPLE_INTERVAL_MS,
      maxRows: env.FORECAST_MAX_ROWS,
      minHistoryDays: env.FORECAST_MIN_HISTORY_DAYS,
      minSpanDays: env.FORECAST_MIN_SPAN_DAYS,
      minSamples: env.FORECAST_MIN_SAMPLES,
      maxHorizonDays: env.FORECAST_MAX_HORIZON_DAYS,
      baselineDays: env.FORECAST_BASELINE_DAYS,
      /**
       * False when the sweep that feeds this series is switched off
       * (METRICS_ALERT_ENABLED=false). Without this the page would just be empty
       * and the operator would have no way to tell "young install" from
       * "misconfigured", which is precisely the kind of silence this feature is
       * not allowed to produce.
       */
      sampleSourceActive: env.METRICS_ALERT_ENABLED && env.FORECAST_SAMPLE_ENABLED,
      sampleSource: "metrics_alert_sweep",
      // The other histories this install keeps, quoted verbatim in the UI so an
      // operator can see why a 30-day status retention does not help here.
      statusRetentionDays: env.STATUS_RETENTION_DAYS,
      statusMaxRows: env.STATUS_MAX_ROWS,
      gpuRetentionDays: env.GPU_SAMPLE_RETENTION_DAYS,
    }),
  ]);
  return {
    configured,
    disk: {
      rows: diskAgg._count._all,
      oldest: diskAgg._min.collectedAt?.toISOString() ?? null,
      newest: diskAgg._max.collectedAt?.toISOString() ?? null,
      servers: diskCount.length,
    },
    load: {
      rows: loadAgg._count._all,
      oldest: loadAgg._min.collectedAt?.toISOString() ?? null,
      newest: loadAgg._max.collectedAt?.toISOString() ?? null,
    },
  };
}
