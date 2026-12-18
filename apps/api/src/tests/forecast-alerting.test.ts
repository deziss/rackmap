import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  computeForecasts,
  persistForecasts,
  reconcileForecastAlerts,
  runForecastSweep,
  pruneStaleForecasts,
} from "../services/forecast/compute.service.js";
import { resetForecastSampling } from "../services/forecast/sampler.service.js";
import { materializeOccurrences } from "../services/maintenance/windows.service.js";
import { invalidateCoverageCache } from "../services/maintenance/store.js";

/**
 * Alerting behaviour for T2-7, against the REAL alert pipeline.
 *
 * The ticket's requirement is precise and this file exists to hold the line on
 * it: "a 'disk will fill in 6 days' alert fires once and clears". A forecasting
 * feature that notifies hourly for six days is worse than no forecasting
 * feature, because the operator mutes the channel and then misses the real one.
 *
 * So the sequence under test is a full sweep repeated several times, not a
 * single call: trigger once, dedup on the 2nd..Nth sweep, then resolve when the
 * volume recovers. Incident state is read back from AlertEvent rather than memory
 * (see compute.service.ts), which is the only reason a restart or a second
 * replica cannot re-alert or strand an open PagerDuty incident — and it is what
 * makes this testable at all: the second sweep is a fresh call with no shared
 * state to cheat with.
 *
 * Maintenance windows are tested rather than assumed. v1.3.0 put suppression in
 * alerting/emit.ts and gave `escalation` a deliberate exemption; `forecast_risk`
 * is an ordinary type, so it must be suppressible with zero changes to window
 * internals — and the FORECAST ROW must survive suppression, because a window
 * that hides "the disk is still filling" turns a maintenance window into the way
 * a full disk gets missed.
 */

const P = "fcal";
const DAY = 86_400_000;
const HOUR = 3_600_000;

let hostId = 0;
const windowIds: number[] = [];

const saved = {
  minSamples: env.FORECAST_MIN_SAMPLES,
  minSpan: env.FORECAST_MIN_SPAN_DAYS,
  minHistory: env.FORECAST_MIN_HISTORY_DAYS,
  retention: env.FORECAST_SAMPLE_RETENTION_DAYS,
  alertDays: env.FORECAST_ALERT_DAYS,
  alertEnabled: env.FORECAST_ALERT_ENABLED,
  loadMinSamples: env.FORECAST_LOAD_MIN_SAMPLES,
  zThreshold: env.FORECAST_LOAD_Z_THRESHOLD,
  baselineDays: env.FORECAST_BASELINE_DAYS,
  maxAgeHours: env.FORECAST_LOAD_MAX_AGE_HOURS,
};

/**
 * A volume growing at `pctPerDay` ending at `endPct` now. Written day-by-day so
 * the series spans a realistic window with the retention the code expects.
 */
async function seedDisk(id: number, mount: string, pctPerDay: number, endPct: number, days = 20, total = 1000n) {
  const rows = [];
  for (let i = 0; i < days; i++) {
    const pct = endPct - pctPerDay * (days - 1 - i);
    rows.push({
      serverId: id,
      mount,
      usedBytes: (total * BigInt(Math.round(pct * 100))) / 10000n,
      totalBytes: total,
      pct: Math.round(pct),
      collectedAt: new Date(Date.now() - (days - 1 - i) * DAY),
    });
  }
  await prisma.diskMetricSample.createMany({ data: rows });
}

async function seedLoad(id: number, perCore: number, spikePerCore: number | null, hours = 30, cores = 4, endOffsetHours = 0) {
  const rows = [];
  for (let i = 0; i < hours; i++) {
    const isLast = i === hours - 1;
    const value = isLast && spikePerCore !== null ? spikePerCore : perCore + (i % 3) * 0.1;
    rows.push({
      serverId: id,
      loadAvg1: value * cores,
      loadAvg5: value * cores,
      loadAvg15: value * cores,
      cores,
      collectedAt: new Date(Date.now() - endOffsetHours * HOUR - (hours - 1 - i) * HOUR),
    });
  }
  await prisma.loadMetricSample.createMany({ data: rows });
}

const forecastEvents = (serverId: number) =>
  prisma.alertEvent.findMany({
    where: { type: "forecast_risk", serverId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { action: true, dedupKey: true, severity: true, title: true, summary: true, payload: true },
  });

async function makeWindow(name: string, serverId: number, overrides: Record<string, unknown> = {}) {
  const w = await prisma.maintenanceWindow.create({
    data: {
      name,
      kind: "one_off",
      timezone: "UTC",
      durationMinutes: 120,
      startsAt: new Date(Date.now() - 5 * 60_000),
      endsAt: new Date(Date.now() + 115 * 60_000),
      scope: "server",
      targets: { createMany: { data: [{ kind: "server", targetId: serverId }] } },
      suppressAlerts: true,
      suppressDependents: true,
      enabled: true,
      ...overrides,
    },
  });
  windowIds.push(w.id);
  await materializeOccurrences(w.id);
  invalidateCoverageCache();
  return w;
}

beforeAll(async () => {
  const s = await prisma.server.create({
    data: { hostname: `${P}-a.internal`, ip: "10.97.0.1", username: "ops", lastStatus: "up" },
    select: { id: true },
  });
  hostId = s.id;
  // A channel that subscribes to forecast_risk, so "was it suppressed?" is
  // observable in AlertDelivery rather than being invisible by construction.
  await prisma.alertChannel.create({
    data: {
      name: `${P}-slack`,
      type: "slack",
      enabled: true,
      events: ["forecast_risk"],
    },
  });
});

afterAll(async () => {
  Object.assign(env, saved);
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
  await prisma.alertDelivery.deleteMany({ where: { event: { serverId: hostId } } });
  await prisma.alertEvent.deleteMany({ where: { serverId: hostId } });
  await prisma.serverForecast.deleteMany({ where: { serverId: hostId } });
  await prisma.diskMetricSample.deleteMany({ where: { serverId: hostId } });
  await prisma.loadMetricSample.deleteMany({ where: { serverId: hostId } });
  await prisma.alertChannel.deleteMany({ where: { name: `${P}-slack` } });
  await prisma.server.deleteMany({ where: { id: hostId } });
});

beforeEach(async () => {
  resetForecastSampling();
  await prisma.alertEvent.deleteMany({ where: { serverId: hostId } });
  await prisma.alertDelivery.deleteMany({ where: { event: { serverId: hostId } } });
  await prisma.serverForecast.deleteMany({ where: { serverId: hostId } });
  await prisma.diskMetricSample.deleteMany({ where: { serverId: hostId } });
  await prisma.loadMetricSample.deleteMany({ where: { serverId: hostId } });
});

afterEach(async () => {
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
  windowIds.length = 0;
  invalidateCoverageCache();
});

describe("disk forecast alerts", () => {
  it("fires once across repeated sweeps and clears when the volume recovers", async () => {
    // 89 % now, +3 %/day ⇒ ~2 days to the 95 % line.
    await seedDisk(hostId, "/var", 3, 89);

    const first = await runForecastSweep([hostId]);
    expect(first.computed).toBe(2); // /var plus the per-host load row
    expect(first.triggered).toBe(1);
    expect(first.resolved).toBe(0);

    let events = await forecastEvents(hostId);
    expect(events).toHaveLength(1);
    expect(events[0]!.action).toBe("trigger");
    expect(events[0]!.dedupKey).toBe(`rackmap:forecast:disk:${hostId}:/var`);
    expect(events[0]!.severity).toBe("critical"); // <= 3 days
    expect(events[0]!.title).toContain("/var");
    expect(events[0]!.title).toMatch(/projected full in \d+(\.\d+)? days/);

    // Sweeps 2-4: the state is read back from the event log, so identical input
    // must produce silence. This is the dedup requirement proper.
    for (let i = 0; i < 3; i++) {
      const again = await runForecastSweep([hostId]);
      expect(again.triggered).toBe(0);
      expect(again.resolved).toBe(0);
    }
    expect(await forecastEvents(hostId)).toHaveLength(1);

    // Recovery: the volume is cleaned and the trend flattens. The incident must
    // close itself with a resolve on the SAME dedup key, or a PagerDuty incident
    // opened by the trigger stays open forever.
    await prisma.diskMetricSample.deleteMany({ where: { serverId: hostId, mount: "/var" } });
    await seedDisk(hostId, "/var", 0, 40);
    const after = await runForecastSweep([hostId]);
    expect(after.resolved).toBe(1);
    expect(after.triggered).toBe(0);

    events = await forecastEvents(hostId);
    expect(events).toHaveLength(2);
    expect(events[1]!.action).toBe("resolve");
    expect(events[1]!.dedupKey).toBe(`rackmap:forecast:disk:${hostId}:/var`);
    expect(events[1]!.severity).toBe("info");
  });

  it("alerts only inside the alert window and keeps one incident per mount", async () => {
    // /fast: +5 %/day for 8 days up to 88 % ⇒ ~1.4 days to the 95 % line.
    // /slow: +2 %/day up to 60 % ⇒ ~17.5 days, a real forecast and NOT an alert.
    await seedDisk(hostId, "/fast", 5, 88, 8);
    await seedDisk(hostId, "/slow", 2, 60);
    const r = await runForecastSweep([hostId]);
    // Only /fast is inside FORECAST_ALERT_DAYS=14; /slow is a forecast row with no
    // alert. Alerting on every projection would notify about every healthy host.
    expect(r.triggered).toBe(1);
    const events = await forecastEvents(hostId);
    expect(events).toHaveLength(1);
    expect(events[0]!.dedupKey).toBe(`rackmap:forecast:disk:${hostId}:/fast`);
    expect(events[0]!.severity).toBe("critical");

    const rows = await prisma.serverForecast.findMany({ where: { serverId: hostId, kind: "disk" } });
    expect(rows.map((x) => x.targetKey).sort()).toEqual(["/fast", "/slow"]);
    expect(rows.find((x) => x.targetKey === "/slow")!.daysRemaining).toBeGreaterThan(env.FORECAST_ALERT_DAYS);
  });

  it.each([
    ["flat", 0, 70],
    ["shrinking", -3, 30],
  ])("never alerts on a %s volume", async (_label, pctPerDay, endPct) => {
    await seedDisk(hostId, "/data", pctPerDay, endPct);
    const r = await runForecastSweep([hostId]);
    expect(r.triggered).toBe(0);
    expect(await prisma.alertEvent.count({ where: { serverId: hostId } })).toBe(0);
    // The forecast row is still written: "not growing" is information, and it is
    // not the same information as "no forecast exists".
    const row = await prisma.serverForecast.findFirst({ where: { serverId: hostId, targetKey: "/data" } });
    expect(["flat", "not_filling"]).toContain(row!.outcome);
    expect(row!.daysRemaining).toBeNull();
  });

  it("never alerts on insufficient_data, which is every young install's normal state", async () => {
    // Two samples at 95 %+: the mathematically tempting answer is "0 days", and an
    // alert storm out of a freshly-installed agent pool is exactly what a
    // "fires once" guarantee has to survive.
    await prisma.diskMetricSample.createMany({
      data: [0, 1].map((i) => ({
        serverId: hostId,
        mount: "/new",
        usedBytes: 950n,
        totalBytes: 1000n,
        pct: 95,
        collectedAt: new Date(Date.now() - i * HOUR),
      })),
    });
    const r = await runForecastSweep([hostId]);
    expect(r.triggered).toBe(0);
    expect(await prisma.alertEvent.count({ where: { serverId: hostId } })).toBe(0);
    const row = await prisma.serverForecast.findFirst({ where: { serverId: hostId, targetKey: "/new" } });
    expect(row!.outcome).toBe("insufficient_data");
    expect(row!.limitation).toContain("needs");
  });

  it("alerts a short-window projection and carries the caveat into the summary", async () => {
    // 5 days of data cannot support the advertised 14-day outlook, but a 3-day
    // projection still merits the page — the caveat travels in the text instead of
    // being used as a reason to stay silent.
    // 8 samples is the minimum, and 7 covered days is less than
    // FORECAST_MIN_HISTORY_DAYS, so this is a valid projection on an inadmissible
    // window — the case where suppressing the number would hide the thing that
    // mattered and showing it bare would overstate the evidence.
    await seedDisk(hostId, "/short", 8, 70, 9);
    const r = await runForecastSweep([hostId]);
    expect(r.triggered).toBe(1);
    const e = (await forecastEvents(hostId))[0]!;
    const row = await prisma.serverForecast.findFirstOrThrow({ where: { serverId: hostId, targetKey: "/short" } });
    expect(row.horizonSupported).toBe(false);
    expect(e.summary).toContain("short-window extrapolation");
    expect(e.summary).toMatch(/needs \u226514 days of history/);
    expect(JSON.stringify(e.payload)).toContain("horizonSupported");
  });
});

describe("load forecast alerts", () => {
  it("flags abnormal load once and resolves it when load returns to baseline", async () => {
    await seedLoad(hostId, 0.5, 9); // median ~0.5/core, current 9/core
    const first = await runForecastSweep([hostId]);
    expect(first.triggered).toBe(1);

    let events = await forecastEvents(hostId);
    expect(events).toHaveLength(1);
    expect(events[0]!.dedupKey).toBe(`rackmap:forecast:load:${hostId}`);
    expect(events[0]!.title).toMatch(/load .* vs typical/);
    expect((events[0]!.payload as Record<string, unknown>).seasonalityModeled).toBe(false);

    await runForecastSweep([hostId]);
    expect(await forecastEvents(hostId)).toHaveLength(1);

    await prisma.loadMetricSample.deleteMany({ where: { serverId: hostId } });
    await seedLoad(hostId, 0.5, null);
    const after = await runForecastSweep([hostId]);
    expect(after.resolved).toBe(1);
    events = await forecastEvents(hostId);
    expect(events[1]!.action).toBe("resolve");
    expect(events[1]!.dedupKey).toBe(`rackmap:forecast:load:${hostId}`);
  });

  it("leaves steady load alone, and never calls a no-data host abnormal", async () => {
    await seedLoad(hostId, 0.5, null);
    expect((await runForecastSweep([hostId])).triggered).toBe(0);

    await prisma.loadMetricSample.deleteMany({ where: { serverId: hostId } });
    const r = await runForecastSweep([hostId]);
    expect(r.triggered).toBe(0);
    const row = await prisma.serverForecast.findFirstOrThrow({ where: { serverId: hostId, kind: "cpu" } });
    expect(row.outcome).toBe("no_data");
    expect(row.daysRemaining).toBeNull();
  });

  it("does not flag a host whose reading is older than the staleness window", async () => {
    // A host that stopped reporting is not a host under abnormal load; calling it
    // that turns an outage into a fake capacity incident. The series is generated
    // ending 12 h ago rather than being moved wholesale, since rows older than the
    // retention window are not even read and would report `no_data` instead of
    // proving the staleness guard. Newest row 12 h old > FORECAST_LOAD_MAX_AGE_HOURS.
    await seedLoad(hostId, 0.5, 9, 24, 4, 12);
    expect((await runForecastSweep([hostId])).triggered).toBe(0);
    const row = await prisma.serverForecast.findFirstOrThrow({ where: { serverId: hostId, kind: "cpu" } });
    expect(row.outcome).not.toBe("abnormal");
    expect(row.limitation).toMatch(/not a current reading/);
  });
});

describe("maintenance windows", () => {
  it("suppresses delivery inside a window while keeping the forecast visible", async () => {
    await seedDisk(hostId, "/var", 3, 89);
    const w = await makeWindow(`${P}-window`, hostId);

    const r = await runForecastSweep([hostId]);
    // The event and the forecast row are still written. Suppression hides the
    // SHOUT, never the DATA (v1.3.0 semantics), so a window cannot be used to
    // unknowingly hide a disk that is still filling.
    expect(r.triggered).toBe(1);
    expect(await prisma.alertEvent.count({ where: { serverId: hostId, type: "forecast_risk" } })).toBe(1);
    const row = await prisma.serverForecast.findFirst({ where: { serverId: hostId, targetKey: "/var" } });
    expect(row!.outcome).toBe("projection");
    expect(row!.daysRemaining).toBeLessThan(3);

    const deliveries = await prisma.alertDelivery.findMany({
      where: { event: { serverId: hostId } },
      select: { status: true, lastError: true },
    });
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.every((d) => d.status === "suppressed")).toBe(true);
    // The delivery log must answer "why did Slack not get this?" by itself.
    expect(deliveries[0]!.lastError).toContain(w.name);

    // And it must not re-fire every sweep just because it was suppressed.
    const before = await prisma.alertEvent.count({ where: { serverId: hostId } });
    await runForecastSweep([hostId]);
    expect(await prisma.alertEvent.count({ where: { serverId: hostId } })).toBe(before);
  });

  it("delivers normally once the window has been disabled", async () => {
    await seedDisk(hostId, "/var", 3, 89);
    const w = await makeWindow(`${P}-off`, hostId);
    await prisma.maintenanceWindow.update({ where: { id: w.id }, data: { enabled: false } });
    invalidateCoverageCache();

    await runForecastSweep([hostId]);
    // Asserted only on NOT being suppressed: the dispatcher runs concurrently and
    // may already have moved the row on (it fails against the bogus hook URL), so
    // the exact post-dispatch status is not this test's subject.
    const deliveries = await prisma.alertDelivery.findMany({ where: { event: { serverId: hostId } } });
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.every((d) => d.status !== "suppressed")).toBe(true);
  });
});

describe("reconcile without a sweep, and pruning", () => {
  it("reconciles an unmeasurable host to silence rather than to an alert", async () => {
    // computeForecasts always emits the per-host load row even with no samples
    // (outcome no_data), so this is the real "empty host" shape, not an empty list.
    const rows = await computeForecasts([hostId]);
    expect(rows.map((r) => r.outcome)).toEqual(["no_data"]);
    expect(await reconcileForecastAlerts(rows)).toEqual({ checked: 1, triggered: 0, resolved: 0 });
    expect(await reconcileForecastAlerts(rows)).toEqual({ checked: 1, triggered: 0, resolved: 0 });
    expect(await prisma.alertEvent.count({ where: { serverId: hostId } })).toBe(0);
  });

  it("forgets forecasts older than the retention window", async () => {
    await seedDisk(hostId, "/old", 3, 89);
    await persistForecasts(await computeForecasts([hostId]));
    expect(await prisma.serverForecast.count({ where: { serverId: hostId } })).toBe(2);
    await prisma.serverForecast.updateMany({ where: { serverId: hostId }, data: { computedAt: new Date(Date.now() - 60 * DAY) } });
    expect(await pruneStaleForecasts()).toBe(2);
    expect(await prisma.serverForecast.count({ where: { serverId: hostId } })).toBe(0);
  });

  it("persists one row per (server, kind, target) on repeated runs, never a second", async () => {
    await seedDisk(hostId, "/var", 3, 89);
    await persistForecasts(await computeForecasts([hostId]));
    await persistForecasts(await computeForecasts([hostId]));
    const rows = await prisma.serverForecast.findMany({ where: { serverId: hostId } });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => `${r.kind}:${r.targetKey}`)).size).toBe(2);
  });
});
