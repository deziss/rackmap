/**
 * Forecast computation and alerting (T2-7).
 *
 * The DB-facing half: load the retained samples, hand the arrays to the pure
 * functions in analytics.ts, persist the latest verdict per
 * (server, kind, target), and reconcile the alert events. All statistical
 * judgement lives in analytics.ts so it can be tested against hand-built series
 * without a database; nothing here re-derives a number.
 *
 * ── Alert state: the event log, not a Map ────────────────────────────────────
 *
 * "A disk will fill in 6 days" must fire ONCE and then clear, not every hour for
 * six days. Whether an incident is open is therefore read back from AlertEvent
 * (newest action per dedupKey) rather than held in memory, exactly as the GPU
 * idle rule does in services/gpu/gpu-sampler.service.ts. An in-memory map would
 * lose every open incident on restart and then either re-alert or never resolve,
 * and with several replicas each would hold a different opinion.
 *
 * Dedup keys: `rackmap:forecast:disk:<serverId>:<mount>` and
 * `rackmap:forecast:load:<serverId>`. A resolve is emitted only when the
 * last-seen action for that key is "trigger", so the pairs stay balanced and a
 * PagerDuty incident opened by the trigger closes itself.
 *
 * ── Maintenance windows ──────────────────────────────────────────────────────
 *
 * Nothing is done here, deliberately. `forecast_risk` is an ordinary,
 * non-"escalation" event type, so alerting/emit.ts already runs
 * decideAlertSuppression() on it and a covered host's delivery is written as
 * `suppressed` with the window named in the delivery log. That is the right
 * behaviour and it required no change to the window internals: a window hides
 * the SHOUT and never the DATA, so the forecast row is still written and still
 * visible in the UI. An operator scheduling a window must be able to see the disk
 * is still filling — otherwise a window becomes the mechanism by which a full
 * disk gets missed.
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { emitAlert } from "../alerting/emit.js";
import { forecastRetentionReport } from "./sampler.service.js";
import {
  loadBaseline,
  projectDiskFill,
  type DiskForecast,
  type ForecastOpts,
  type LoadBaseline,
  type LoadOpts,
} from "./analytics.js";
import type { ForecastDto } from "@inv/shared";

const DISK_PREFIX = "rackmap:forecast:disk:";
const LOAD_PREFIX = "rackmap:forecast:load:";

/** Forecast options straight from env. Extracted so a test can pin them. */
export function diskForecastOpts(): ForecastOpts {
  return {
    minSamples: env.FORECAST_MIN_SAMPLES,
    minSpanDays: env.FORECAST_MIN_SPAN_DAYS,
    flatEpsilonPctPerDay: env.FORECAST_FLAT_EPSILON_PCT_PER_DAY,
    madSigma: env.FORECAST_MAD_SIGMA,
    bandSigma: env.FORECAST_BAND_SIGMA,
    fullPct: env.FORECAST_FULL_PCT,
    maxHorizonDays: env.FORECAST_MAX_HORIZON_DAYS,
    minHistoryDays: env.FORECAST_MIN_HISTORY_DAYS,
    retentionDays: env.FORECAST_SAMPLE_RETENTION_DAYS,
  };
}

export function loadForecastOpts(): LoadOpts {
  return {
    minSamples: env.FORECAST_LOAD_MIN_SAMPLES,
    zThreshold: env.FORECAST_LOAD_Z_THRESHOLD,
    retentionDays: env.FORECAST_SAMPLE_RETENTION_DAYS,
    baselineDays: env.FORECAST_BASELINE_DAYS,
    minSpreadPerCore: env.FORECAST_LOAD_MIN_SPREAD,
    maxCurrentAgeHours: env.FORECAST_LOAD_MAX_AGE_HOURS,
  };
}

interface ServerIdent {
  id: number;
  hostname: string;
  ip: string;
  environment: string | null;
}

/** A forecast plus the host identity the API and the alert wording both need. */
interface ForecastRow {
  serverId: number;
  hostname: string;
  ip: string;
  environment: string | null;
  kind: "disk" | "cpu";
  targetKey: string;
  outcome: string;
  daysRemaining: number | null;
  daysLo: number | null;
  daysHi: number | null;
  ratePerDay: number | null;
  currentPct: number | null;
  samplesUsed: number;
  coveredDays: number;
  horizonSupported: boolean;
  limitation: string | null;
  detail: Record<string, unknown>;
}

function diskRow(server: ServerIdent, mount: string, f: DiskForecast): ForecastRow {
  return {
    serverId: server.id,
    hostname: server.hostname,
    ip: server.ip,
    environment: server.environment,
    kind: "disk",
    targetKey: mount,
    outcome: f.outcome,
    daysRemaining: f.daysRemaining,
    daysLo: f.daysLo,
    daysHi: f.daysHi,
    // Reported as percent-of-capacity per day. A byte rate would look more
    // precise and be less comparable across volumes of different sizes.
    ratePerDay: f.slopePctPerDay,
    currentPct: f.currentPct,
    samplesUsed: f.samplesUsed,
    coveredDays: f.coveredDays,
    horizonSupported: f.horizonSupported,
    limitation: f.limitation,
    detail: f.detail,
  };
}

function loadRow(server: ServerIdent, b: LoadBaseline, opts: LoadOpts): ForecastRow {
  return {
    serverId: server.id,
    hostname: server.hostname,
    ip: server.ip,
    environment: server.environment,
    kind: "cpu",
    targetKey: "",
    outcome: b.outcome,
    // There is no "days until" for load, and inventing one would be the exact
    // kind of number this feature refuses to emit.
    daysRemaining: null,
    daysLo: null,
    daysHi: null,
    // `ratePerDay` carries the CURRENT load per core for cpu rows: there is no
    // growth rate to report, and the current level is the comparable quantity.
    ratePerDay: b.currentPerCore,
    currentPct: b.currentPerCore === null ? null : Math.round(b.currentPerCore * 100) / 100,
    samplesUsed: b.samplesUsed,
    coveredDays: b.coveredDays,
    horizonSupported: b.horizonSupported,
    // Even an unflagged host carries the seasonality caveat: "normal" measured
    // over two weeks is not a claim that this pattern is normal forever.
    limitation: b.limitation,
    detail: {
      typicalPerCore: b.typicalPerCore,
      spreadPerCore: b.spreadPerCore,
      zScore: b.zScore,
      zThreshold: opts.zThreshold,
      seasonalityModeled: b.seasonalityModeled,
      busiestHourUtc: b.busiestHourUtc,
      currentAgeHours: b.currentAgeHours,
    },
  };
}

const SERVER_SELECT = { id: true, hostname: true, ip: true, environment: true } as const;

/** Server↔mount separator that cannot appear in a mount point. */
const KEY_SEP = "\u0000";

/**
 * Samples inside the retention window for the given hosts, grouped server→mount.
 * One query per series for the whole sweep rather than one per host: on a
 * 500-host fleet that is the difference between two queries and a thousand.
 */
async function loadDiskSamples(serverIds: number[]): Promise<Map<string, { at: number; usedBytes: number; totalBytes: number }[]>> {
  const since = new Date(Date.now() - env.FORECAST_SAMPLE_RETENTION_DAYS * 86_400_000);
  const rows = await prisma.diskMetricSample.findMany({
    where: { serverId: { in: serverIds }, collectedAt: { gte: since } },
    select: { serverId: true, mount: true, usedBytes: true, totalBytes: true, collectedAt: true },
    orderBy: { collectedAt: "asc" },
  });
  const out = new Map<string, { at: number; usedBytes: number; totalBytes: number }[]>();
  for (const r of rows) {
    // BigInt → Number at this boundary so analytics.ts stays BigInt-free. Number
    // is exact far past any real volume (2^53 bytes ≈ 9 PB).
    const sample = { at: r.collectedAt.getTime(), usedBytes: Number(r.usedBytes), totalBytes: Number(r.totalBytes) };
    const key = `${r.serverId}${KEY_SEP}${r.mount}`;
    const arr = out.get(key);
    if (arr) arr.push(sample);
    else out.set(key, [sample]);
  }
  return out;
}

async function loadLoadSamples(serverIds: number[]): Promise<Map<number, { at: number; loadAvg1: number; cores: number }[]>> {
  const since = new Date(Date.now() - env.FORECAST_SAMPLE_RETENTION_DAYS * 86_400_000);
  const rows = await prisma.loadMetricSample.findMany({
    where: { serverId: { in: serverIds }, collectedAt: { gte: since } },
    select: { serverId: true, loadAvg1: true, cores: true, collectedAt: true },
    orderBy: { collectedAt: "asc" },
  });
  const out = new Map<number, { at: number; loadAvg1: number; cores: number }[]>();
  for (const r of rows) {
    const sample = { at: r.collectedAt.getTime(), loadAvg1: r.loadAvg1, cores: r.cores };
    const arr = out.get(r.serverId);
    if (arr) arr.push(sample);
    else out.set(r.serverId, [sample]);
  }
  return out;
}

/**
 * Runs the pure maths for a set of hosts. Read-only: writes nothing and alerts
 * on nothing, which is what lets the on-demand route and the sweep share it.
 */
export async function computeForecasts(serverIds: number[], now: number = Date.now()): Promise<ForecastRow[]> {
  if (serverIds.length === 0) return [];
  const servers = await prisma.server.findMany({
    where: { id: { in: serverIds }, deletedAt: null },
    select: SERVER_SELECT,
    orderBy: { id: "asc" },
  });
  const validIds = servers.map((s) => s.id);
  const [diskGrouped, loadGrouped] = await Promise.all([loadDiskSamples(validIds), loadLoadSamples(validIds)]);

  const rows: ForecastRow[] = [];
  for (const server of servers) {
    // Every mount seen at any point in the window, INCLUDING ones that have
    // stopped reporting. Quietly dropping a mount because it stopped appearing
    // is how a forecast forgets the one volume that mattered; the row stays with
    // its sample count and coveredDays so the gap is visible.
    const mounts = new Set<string>();
    for (const key of diskGrouped.keys()) {
      const [sid, mount] = key.split(KEY_SEP);
      if (Number(sid) === server.id && mount) mounts.add(mount);
    }
    for (const mount of [...mounts].sort()) {
      const samples = diskGrouped.get(`${server.id}${KEY_SEP}${mount}`) ?? [];
      rows.push(diskRow(server, mount, projectDiskFill(samples, diskForecastOpts())));
    }
    rows.push(loadRow(server, loadBaseline(loadGrouped.get(server.id) ?? [], loadForecastOpts(), now), loadForecastOpts()));
  }
  return rows;
}

/** Persists the latest verdict per (server, kind, target). Upsert, never insert. */
export async function persistForecasts(rows: ForecastRow[]): Promise<number> {
  const computedAt = new Date();
  for (const r of rows) {
    await prisma.serverForecast.upsert({
      where: { serverId_kind_targetKey: { serverId: r.serverId, kind: r.kind, targetKey: r.targetKey } },
      create: {
        serverId: r.serverId,
        kind: r.kind,
        targetKey: r.targetKey,
        outcome: r.outcome,
        daysRemaining: r.daysRemaining,
        daysLo: r.daysLo,
        daysHi: r.daysHi,
        ratePerDay: r.ratePerDay,
        currentPct: r.currentPct,
        samplesUsed: r.samplesUsed,
        coveredDays: r.coveredDays,
        horizonSupported: r.horizonSupported,
        limitation: r.limitation,
        detail: r.detail as object,
        computedAt,
      },
      update: {
        outcome: r.outcome,
        daysRemaining: r.daysRemaining,
        daysLo: r.daysLo,
        daysHi: r.daysHi,
        ratePerDay: r.ratePerDay,
        currentPct: r.currentPct,
        samplesUsed: r.samplesUsed,
        coveredDays: r.coveredDays,
        horizonSupported: r.horizonSupported,
        limitation: r.limitation,
        detail: r.detail as object,
        computedAt,
      },
    });
  }
  return rows.length;
}

/**
 * Newest alert action per dedupKey for a prefix, from the durable event log.
 * Same technique and rationale as gpu-sampler's lastAlertActionsById: the event
 * table is the only alert state that survives a restart or spans replicas.
 */
async function lastActions(prefix: string): Promise<Map<string, string>> {
  const lookbackDays = Math.min(Math.max(env.FORECAST_SAMPLE_RETENTION_DAYS * 2, 7), 365);
  const since = new Date(Date.now() - lookbackDays * 86_400_000);
  const events = await prisma.alertEvent.findMany({
    where: { type: "forecast_risk", createdAt: { gte: since } },
    select: { dedupKey: true, action: true },
    orderBy: { createdAt: "asc" },
  });
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.dedupKey?.startsWith(prefix)) out.set(e.dedupKey, e.action);
  }
  return out;
}

function fmtBand(days: number | null, lo: number | null, hi: number | null): string {
  if (days === null) return "unknown";
  if (lo === null || hi === null || lo === hi) return `${days} days`;
  return `${days} days (band ${lo}-${hi})`;
}

export interface ForecastAlertReport {
  checked: number;
  triggered: number;
  resolved: number;
}

/**
 * Reconciles computed rows against the alert log.
 *
 * What does NOT alert: `uncertain`, `flat`, `not_filling`, `insufficient_data`,
 * `no_data`, `normal`. A host we cannot measure is not an incident — it is the
 * expected state of every young install, and alerting on it would notify once
 * per host per hour until the operator switched the feature off.
 *
 * What DOES alert even when `horizonSupported` is false: a 3-day projection
 * built from 5 days of history. Withholding it because the window is shorter
 * than the advertised outlook would suppress the one alert that mattered. The
 * caveat travels inside the summary instead.
 */
export async function reconcileForecastAlerts(rows: ForecastRow[]): Promise<ForecastAlertReport> {
  const openDisk = await lastActions(DISK_PREFIX);
  const openLoad = await lastActions(LOAD_PREFIX);
  let triggered = 0;
  let resolved = 0;

  for (const f of rows) {
    const isDisk = f.kind === "disk";
    const dedupKey = isDisk ? `${DISK_PREFIX}${f.serverId}:${f.targetKey}` : `${LOAD_PREFIX}${f.serverId}`;
    const last = (isDisk ? openDisk : openLoad).get(dedupKey);

    const shouldAlert =
      f.kind === "disk"
        ? f.outcome === "projection" && f.daysRemaining !== null && f.daysRemaining <= env.FORECAST_ALERT_DAYS
        : f.outcome === "abnormal";

    if (shouldAlert && last !== "trigger") {
      const payload = basePayload(f);
      if (isDisk) {
        const days = f.daysRemaining!;
        await emitAlert({
          type: "forecast_risk",
          severity: days <= 3 ? "critical" : days <= 7 ? "error" : "warning",
          action: "trigger",
          dedupKey,
          serverId: f.serverId,
          environment: f.environment,
          title: `${f.hostname}: ${f.targetKey} projected full in ${fmtBand(f.daysRemaining, f.daysLo, f.daysHi)}`,
          summary: diskSummary(f),
          payload: { ...payload, metric: "disk", mount: f.targetKey, daysLo: f.daysLo, daysHi: f.daysHi, slopePctPerDay: f.ratePerDay },
        });
      } else {
        const z = f.detail.zScore as number | null;
        const typical = f.detail.typicalPerCore as number | null;
        await emitAlert({
          type: "forecast_risk",
          severity: "warning",
          action: "trigger",
          dedupKey,
          serverId: f.serverId,
          environment: f.environment,
          title: `${f.hostname}: load ${f.ratePerDay}/core vs typical ${typical ?? "?"}/core`,
          summary:
            `Load on ${f.hostname} is ${f.ratePerDay} per core against a retained-window median of ${typical ?? "?"} per core — ` +
            `${z ?? "?"} robust sigmas above typical, against a threshold of ${env.FORECAST_LOAD_Z_THRESHOLD} — over ${f.coveredDays} days of history.` +
            (f.limitation ? ` Caveat: ${f.limitation}` : ""),
          payload: {
            ...payload,
            metric: "load",
            currentPerCore: f.ratePerDay,
            typicalPerCore: typical,
            zScore: z,
            busiestHourUtc: f.detail.busiestHourUtc,
            seasonalityModeled: false,
          },
        });
      }
      (isDisk ? openDisk : openLoad).set(dedupKey, "trigger");
      triggered++;
    } else if (!shouldAlert && last === "trigger") {
      await emitAlert({
        type: "forecast_risk",
        severity: "info",
        action: "resolve",
        dedupKey,
        serverId: f.serverId,
        environment: f.environment,
        title: isDisk
          ? `${f.hostname}: ${f.targetKey} no longer projected to fill within ${env.FORECAST_ALERT_DAYS} days`
          : `${f.hostname}: load back inside its usual range`,
        summary: isDisk
          ? `Growth on ${f.targetKey} now measures "${f.outcome}"${f.currentPct !== null ? ` at ${f.currentPct}% used` : ""}. Either the trend changed, space was freed, or the retained history no longer supports a projection.`
          : `Load on ${f.hostname} is ${String(f.detail.zScore ?? "?")} robust sigmas from its retained median, under the ${env.FORECAST_LOAD_Z_THRESHOLD} threshold.`,
        payload: { ...basePayload(f), metric: isDisk ? "disk" : "load", mount: isDisk ? f.targetKey : undefined, zScore: f.detail.zScore },
      });
      (isDisk ? openDisk : openLoad).set(dedupKey, "resolve");
      resolved++;
    }
  }
  return { checked: rows.length, triggered, resolved };
}

/** Keys the formatters already understand (`hostname`, `environment`, `metric`). */
function basePayload(f: ForecastRow): Record<string, unknown> {
  return {
    hostname: f.hostname,
    environment: f.environment,
    outcome: f.outcome,
    currentPct: f.currentPct,
    samplesUsed: f.samplesUsed,
    coveredDays: f.coveredDays,
    horizonSupported: f.horizonSupported,
    limitation: f.limitation,
  };
}

function diskSummary(f: ForecastRow): string {
  const parts = [
    `${f.targetKey} on ${f.hostname} is ${f.currentPct}% used and growing at ${f.ratePerDay}% of capacity per day.`,
    `On that trend it reaches ${env.FORECAST_FULL_PCT}% (treated as full; filesystems also reserve space for root) in ${fmtBand(f.daysRemaining, f.daysLo, f.daysHi)}.`,
    `Based on ${f.samplesUsed} samples spanning ${f.coveredDays} days, after rejecting points more than ${env.FORECAST_MAD_SIGMA} robust sigmas off the fit.`,
  ];
  if (!f.horizonSupported) {
    parts.push(`Treat this as a short-window extrapolation, not a ${env.FORECAST_MAX_HORIZON_DAYS}-day forecast: ${f.limitation}`);
  }
  parts.push("Projection, not measurement — a snapshot burst or a log rotation can move it. Confirm on the host before acting.");
  return parts.join(" ");
}

/** Sweep entry point: compute + persist + alert for every live host. */
export async function runForecastSweep(serverIds?: number[]): Promise<{ computed: number } & ForecastAlertReport> {
  const ids =
    serverIds ??
    (await prisma.server.findMany({ where: { deletedAt: null }, select: { id: true }, orderBy: { id: "asc" } })).map((s) => s.id);
  const rows = await computeForecasts(ids);
  const computed = await persistForecasts(rows);
  return { computed, ...(await reconcileForecastAlerts(rows)) };
}

/** Forgets forecasts that have not been recomputed for a whole retention window. */
export async function pruneStaleForecasts(): Promise<number> {
  const cutoff = new Date(Date.now() - env.FORECAST_SAMPLE_RETENTION_DAYS * 86_400_000);
  const { count } = await prisma.serverForecast.deleteMany({ where: { computedAt: { lt: cutoff } } });
  return count;
}

// ─── Read side (used by the routes) ──────────────────────────────────────────

type ForecastDbRow = {
  id: number;
  serverId: number;
  kind: string;
  targetKey: string;
  outcome: string;
  daysRemaining: number | null;
  daysLo: number | null;
  daysHi: number | null;
  ratePerDay: number | null;
  currentPct: number | null;
  samplesUsed: number;
  coveredDays: number;
  horizonSupported: boolean;
  limitation: string | null;
  computedAt: Date;
  /** jsonb, so Prisma hands back JsonValue; read through `numOrNull`. */
  detail: unknown;
  server: { hostname: string; ip: string; environment: string | null };
};

function toDto(r: ForecastDbRow): ForecastDto {
  return {
    id: r.id,
    serverId: r.serverId,
    hostname: r.server.hostname,
    ip: r.server.ip,
    environment: r.server.environment,
    kind: r.kind as ForecastDto["kind"],
    targetKey: r.targetKey,
    outcome: r.outcome as ForecastDto["outcome"],
    daysRemaining: r.daysRemaining,
    daysLo: r.daysLo,
    daysHi: r.daysHi,
    ratePerDay: r.ratePerDay,
    currentPct: r.currentPct,
    samplesUsed: r.samplesUsed,
    coveredDays: r.coveredDays,
    horizonSupported: r.horizonSupported,
    limitation: r.limitation,
    // Lifted out of `detail` rather than shipped wholesale: these two are what the
    // list and the detail page render, and a raw jsonb blob in a public contract
    // would make every future internal diagnostic key a breaking API change.
    typicalPerCore: numFromDetail(r.detail, "typicalPerCore"),
    zScore: numFromDetail(r.detail, "zScore"),
    computedAt: r.computedAt.toISOString(),
  };
}

/** Reads one numeric key out of a jsonb `detail` blob. Absent/wrong type = null. */
function numFromDetail(detail: unknown, key: string): number | null {
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) return null;
  const v = (detail as Record<string, unknown>)[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const forecastInclude = { server: { select: { hostname: true, ip: true, environment: true } } } as const;

/**
 * Urgency order: projections ascending by days first (nulls last, so an
 * unmeasurable mount can never hijack the top of the page by sorting as 0), then
 * the rest, with id as a stable tiebreak for pagination.
 */
const ORDER_BY = [{ daysRemaining: { sort: "asc" as const, nulls: "last" as const } }, { id: "asc" as const }];

export async function listForecasts(query: {
  kind?: "disk" | "cpu";
  outcome?: string;
  serverId?: number;
  within?: number;
  limit: number;
}): Promise<{ forecasts: ForecastDto[]; retention: Awaited<ReturnType<typeof forecastRetentionReport>> }> {
  const rows = await prisma.serverForecast.findMany({
    where: {
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.serverId ? { serverId: query.serverId } : {}),
      ...(query.within ? { daysRemaining: { lte: query.within } } : {}),
      server: { deletedAt: null },
    },
    include: forecastInclude,
    orderBy: ORDER_BY,
    take: query.limit,
  });
  return { forecasts: rows.map(toDto), retention: await forecastRetentionReport() };
}

export async function forecastsForServer(serverId: number): Promise<ForecastDto[]> {
  const rows = await prisma.serverForecast.findMany({
    where: { serverId },
    include: forecastInclude,
    orderBy: ORDER_BY,
  });
  return rows.map(toDto);
}
