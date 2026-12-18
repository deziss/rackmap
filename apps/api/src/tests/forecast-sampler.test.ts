import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { ServerMetricsDto } from "@inv/shared";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  excludedMounts,
  forecastRetentionReport,
  markSampleRecorded,
  recordResourceSamples,
  resetForecastSampling,
  pruneForecastSamples,
  shouldRecordSample,
} from "../services/forecast/sampler.service.js";

/**
 * The writer of the two series everything else in the feature reads.
 *
 * These cases matter because the sampler is the only thing that decides how much
 * history an install ever has, and the honesty of every forecast downstream is
 * bounded by it. The properties worth defending:
 *
 *  1. Thinning is per (series, server) and time-based, so a fast metrics sweep
 *     cannot grow the table without bound and a click-happy UI cannot flatten the
 *     measured slope by writing ten samples for one minute.
 *  2. Rows carry raw bytes and the host's own core count, so a percentage never
 *     has to be re-derived and a re-imaged host is not compared against its own
 *     past using the wrong divisor.
 *  3. Retention is age AND a row cap, and the report separates the configured
 *     ceiling from the measured history — because "14 days configured, 2 days
 *     actually kept" changes what the UI is allowed to promise.
 */

const P = "fcs";
const DAY = 86_400_000;
let serverId = 0;
let otherId = 0;

const savedEnv = {
  enabled: env.FORECAST_SAMPLE_ENABLED,
  exclude: env.FORECAST_DISK_EXCLUDE_PREFIXES,
  interval: env.FORECAST_SAMPLE_INTERVAL_MS,
  retention: env.FORECAST_SAMPLE_RETENTION_DAYS,
  maxRows: env.FORECAST_MAX_ROWS,
};

function metrics(
  disks: { mount: string; usedBytes: number; totalBytes: number }[],
  cpu = { loadAvg1: 2, loadAvg5: 2, loadAvg15: 2, cores: 4 },
): ServerMetricsDto {
  return {
    reachable: true,
    cpu,
    mem: { usedMb: 1000, totalMb: 4000 },
    topCpu: [],
    topMem: [],
    disks: disks.map((d) => ({ ...d, pct: Math.round((d.usedBytes / d.totalBytes) * 100) })),
    net: [],
    gpus: [],
    gpuProcs: [],
    hasGpu: false,
    collectedAt: new Date().toISOString(),
  } as ServerMetricsDto;
}

beforeAll(async () => {
  const a = await prisma.server.create({
    data: { hostname: `${P}-a.internal`, ip: "10.99.0.1", username: "ops", lastStatus: "up" },
    select: { id: true },
  });
  const b = await prisma.server.create({
    data: { hostname: `${P}-b.internal`, ip: "10.99.0.2", username: "ops", lastStatus: "up" },
    select: { id: true },
  });
  serverId = a.id;
  otherId = b.id;
});

afterAll(async () => {
  env.FORECAST_SAMPLE_ENABLED = savedEnv.enabled;
  env.FORECAST_DISK_EXCLUDE_PREFIXES = savedEnv.exclude;
  env.FORECAST_SAMPLE_INTERVAL_MS = savedEnv.interval;
  env.FORECAST_SAMPLE_RETENTION_DAYS = savedEnv.retention;
  env.FORECAST_MAX_ROWS = savedEnv.maxRows;
  await prisma.diskMetricSample.deleteMany({ where: { serverId: { in: [serverId, otherId] } } });
  await prisma.loadMetricSample.deleteMany({ where: { serverId: { in: [serverId, otherId] } } });
  await prisma.server.deleteMany({ where: { id: { in: [serverId, otherId] } } });
});

beforeEach(async () => {
  env.FORECAST_SAMPLE_ENABLED = true;
  env.FORECAST_DISK_EXCLUDE_PREFIXES = savedEnv.exclude;
  env.FORECAST_SAMPLE_INTERVAL_MS = 900_000;
  env.FORECAST_SAMPLE_RETENTION_DAYS = 14;
  env.FORECAST_MAX_ROWS = 500_000;
  resetForecastSampling();
  await prisma.diskMetricSample.deleteMany({ where: { serverId: { in: [serverId, otherId] } } });
  await prisma.loadMetricSample.deleteMany({ where: { serverId: { in: [serverId, otherId] } } });
});

describe("shouldRecordSample - the thinning gate", () => {
  it("admits the first sample for a key and throttles inside the interval", () => {
    const t0 = Date.UTC(2026, 0, 1, 12);
    expect(shouldRecordSample("disk:1", t0, 900_000)).toBe(true);
    markSampleRecorded("disk:1", t0);
    expect(shouldRecordSample("disk:1", t0 + 1, 900_000)).toBe(false);
    expect(shouldRecordSample("disk:1", t0 + 899_000, 900_000)).toBe(false);
    expect(shouldRecordSample("disk:1", t0 + 900_000, 900_000)).toBe(true);
  });

  it("thins each series and each server independently", () => {
    const t0 = Date.UTC(2026, 0, 1, 12);
    markSampleRecorded("disk:7", t0);
    expect(shouldRecordSample("load:7", t0 + 1, 900_000)).toBe(true);
    expect(shouldRecordSample("disk:8", t0 + 1, 900_000)).toBe(true);
    expect(shouldRecordSample("disk:7", t0 + 1, 900_000)).toBe(false);
  });

  it("does not wedge shut when the clock steps backwards", () => {
    // NTP corrections and rebuilt hosts with a wrong clock happen. A gate that
    // only opens again once the clock passes the future timestamp it last saw is
    // a forecast feature that silently dies and keeps reporting an empty page.
    const t0 = Date.UTC(2026, 0, 1, 12);
    markSampleRecorded("disk:9", t0);
    expect(shouldRecordSample("disk:9", t0 - 5 * 60_000, 900_000)).toBe(true);
  });
});

describe("recordResourceSamples - writing what the sweep already fetched", () => {
  it("writes one disk row per mount plus one load row per DTO", async () => {
    const t = new Date(Date.UTC(2026, 0, 1, 12));
    const res = await recordResourceSamples(
      serverId,
      metrics([
        { mount: "/", usedBytes: 40e9, totalBytes: 100e9 },
        { mount: "/srv", usedBytes: 700e9, totalBytes: 1000e9 },
      ]),
      t,
    );
    expect(res.diskRows).toBe(2);
    expect(res.loadRows).toBe(1);
    expect(res.mounts.sort()).toEqual(["/", "/srv"]);

    const rows = await prisma.diskMetricSample.findMany({ where: { serverId }, orderBy: { mount: "asc" } });
    expect(rows.map((r) => r.mount)).toEqual(["/", "/srv"]);
    expect(rows.map((r) => r.pct)).toEqual([40, 70]);
    // Raw bytes survive the BigInt round trip: the projection needs the real
    // numbers, and a rounded percentage cannot be re-derived from itself.
    expect(Number(rows[0]!.usedBytes)).toBe(40e9);
    expect(Number(rows[0]!.totalBytes)).toBe(100e9);
    expect(rows.every((r) => r.collectedAt.getTime() === t.getTime())).toBe(true);
  });

  it("stamps every row of one sweep with the SAME timestamp", async () => {
    // Two `df` rows half a second apart make two nearly-coincident points and drag
    // the fitted slope toward zero, which lengthens every projection on that host.
    await recordResourceSamples(
      serverId,
      metrics([
        { mount: "/a", usedBytes: 10e9, totalBytes: 100e9 },
        { mount: "/b", usedBytes: 20e9, totalBytes: 100e9 },
        { mount: "/c", usedBytes: 30e9, totalBytes: 100e9 },
      ]),
    );
    const rows = await prisma.diskMetricSample.findMany({ where: { serverId }, select: { collectedAt: true } });
    expect(new Set(rows.map((r) => r.collectedAt.getTime())).size).toBe(1);
  });

  it("drops zero-size pseudo-filesystems and configured prefixes, keeps real tmpfs", async () => {
    // Two different filters, and the distinction is deliberate: a mount with no
    // capacity can never fill and is dropped by definition, while an exclusion
    // PREFIX is a policy an operator owns (FORECAST_DISK_EXCLUDE_PREFIXES) and is
    // reported so a missing mount can be explained rather than guessed at.
    // /dev/shm and /run are real tmpfs with real ceilings, so they are kept: a
    // full /run breaks systemd, and silently dropping it would hide that.
    env.FORECAST_DISK_EXCLUDE_PREFIXES = "/snap,/boot/efi";
    const res = await recordResourceSamples(
      serverId,
      metrics([
        { mount: "/", usedBytes: 40e9, totalBytes: 100e9 },
        { mount: "/proc", usedBytes: 0, totalBytes: 0 },
        { mount: "/sys/fs/cgroup", usedBytes: 0, totalBytes: 0 },
        { mount: "/dev/shm", usedBytes: 1e6, totalBytes: 8e9 },
        { mount: "/run", usedBytes: 1e6, totalBytes: 8e9 },
        { mount: "/snap/foo/1", usedBytes: 1e6, totalBytes: 8e9 },
        { mount: "/boot/efi", usedBytes: 1e6, totalBytes: 8e9 },
      ]),
    );
    expect(res.mounts.sort()).toEqual(["/", "/dev/shm", "/run"]);
    const rows = await prisma.diskMetricSample.findMany({ where: { serverId }, orderBy: { mount: "asc" }, select: { mount: true } });
    expect(rows.map((r) => r.mount)).toEqual(["/", "/dev/shm", "/run"]);
    expect(excludedMounts()).toEqual(["/snap", "/boot/efi"]);
  });

  it("excludes by prefix AND by exact mount, but not by lookalike name", async () => {
    // `/snap` must not swallow `/snapshotdb`, and `/boot/efi` must not swallow
    // `/boot`. A naive startsWith(mount) would do exactly that and quietly drop a
    // real data volume whose name happens to begin with an excluded path.
    env.FORECAST_DISK_EXCLUDE_PREFIXES = "/snap,/boot/efi";
    const res = await recordResourceSamples(
      serverId,
      metrics([
        { mount: "/snapshotdb", usedBytes: 10e9, totalBytes: 100e9 },
        { mount: "/boot", usedBytes: 1e9, totalBytes: 2e9 },
        { mount: "/snap/app/12", usedBytes: 1e9, totalBytes: 2e9 },
        { mount: "/boot/efi", usedBytes: 1e9, totalBytes: 2e9 },
      ]),
    );
    expect(res.mounts.sort()).toEqual(["/boot", "/snapshotdb"]);
  });

  it("deduplicates a mount reported twice by a bind mount", async () => {
    // Two rows for the same (mount, timestamp) double-weight that point in the
    // least-squares fit, quietly biasing the slope toward whatever is bind-mounted.
    const res = await recordResourceSamples(
      serverId,
      metrics([
        { mount: "/data", usedBytes: 50e9, totalBytes: 100e9 },
        { mount: "/data", usedBytes: 51e9, totalBytes: 100e9 },
      ]),
    );
    expect(res.diskRows).toBe(1);
    expect((await prisma.diskMetricSample.findMany({ where: { serverId } })).length).toBe(1);
  });

  it("thins repeats for one server, so recalculate cannot be click-spammed", async () => {
    const t = new Date(Date.UTC(2026, 0, 1, 12));
    const one = await recordResourceSamples(serverId, metrics([{ mount: "/", usedBytes: 40e9, totalBytes: 100e9 }]), t);
    const two = await recordResourceSamples(serverId, metrics([{ mount: "/", usedBytes: 41e9, totalBytes: 100e9 }]), new Date(t.getTime() + 60_000));
    const three = await recordResourceSamples(serverId, metrics([{ mount: "/", usedBytes: 42e9, totalBytes: 100e9 }]), new Date(t.getTime() + 900_000));
    expect(one.diskRows).toBe(1);
    expect(two).toEqual({ diskRows: 0, loadRows: 0, mounts: ["/"] });
    expect(three.diskRows).toBe(1);
    expect((await prisma.diskMetricSample.findMany({ where: { serverId } })).length).toBe(2);
  });

  it("writes nothing at all when the feature is disabled", async () => {
    env.FORECAST_SAMPLE_ENABLED = false;
    const res = await recordResourceSamples(serverId, metrics([{ mount: "/", usedBytes: 40e9, totalBytes: 100e9 }]));
    expect(res).toEqual({ diskRows: 0, loadRows: 0, mounts: [] });
    expect(await prisma.diskMetricSample.count({ where: { serverId } })).toBe(0);
    expect(await prisma.loadMetricSample.count({ where: { serverId } })).toBe(0);
  });

  it("carries the core count with the load row", async () => {
    // A host re-imaged with a different CPU count must not have its old load-16
    // judged against its new core count and read as an overload.
    await recordResourceSamples(
      serverId,
      metrics([{ mount: "/", usedBytes: 1e9, totalBytes: 100e9 }], { loadAvg1: 8, loadAvg5: 7, loadAvg15: 6, cores: 16 }),
    );
    const row = await prisma.loadMetricSample.findFirstOrThrow({ where: { serverId } });
    expect(row.cores).toBe(16);
    expect(row.loadAvg1).toBe(8);
  });

  it("never stores a zero core count, which would divide by zero downstream", async () => {
    await recordResourceSamples(
      serverId,
      metrics([{ mount: "/", usedBytes: 1e9, totalBytes: 100e9 }], { loadAvg1: 1, loadAvg5: 1, loadAvg15: 1, cores: 0 }),
    );
    expect((await prisma.loadMetricSample.findFirstOrThrow({ where: { serverId } })).cores).toBe(1);
  });
});

describe("pruneForecastSamples - age and row cap", () => {
  it("drops rows older than the retention window and keeps the rest", async () => {
    const now = Date.now();
    const old = new Date(now - 20 * DAY);
    const edge = new Date(now - 13 * DAY);
    await prisma.diskMetricSample.createMany({
      data: [1, 2].map((n) => ({ serverId, mount: "/", usedBytes: BigInt(n), totalBytes: BigInt(100), pct: 1, collectedAt: old })),
    });
    await prisma.diskMetricSample.create({ data: { serverId, mount: "/", usedBytes: 1n, totalBytes: 100n, pct: 1, collectedAt: edge } });
    await prisma.loadMetricSample.createMany({
      data: [old, edge].map((at) => ({ serverId, loadAvg1: 1, loadAvg5: 1, loadAvg15: 1, cores: 4, collectedAt: at })),
    });

    const removed = await pruneForecastSamples();
    expect(removed.disk).toBe(2);
    expect(removed.load).toBe(1);
    expect(await prisma.diskMetricSample.count({ where: { serverId } })).toBe(1);
    expect(await prisma.loadMetricSample.count({ where: { serverId } })).toBe(1);
  });

  it("evicts the OLDEST rows down to the cap, never the newest", async () => {
    env.FORECAST_SAMPLE_RETENTION_DAYS = 365; // so only the cap can bite
    env.FORECAST_MAX_ROWS = 3;
    const t0 = Date.UTC(2026, 0, 1);
    await prisma.diskMetricSample.createMany({
      data: Array.from({ length: 7 }, (_, i) => ({
        serverId,
        mount: "/",
        usedBytes: BigInt(i),
        totalBytes: BigInt(100),
        pct: i,
        collectedAt: new Date(t0 + i * DAY),
      })),
    });
    expect((await pruneForecastSamples()).disk).toBe(4);
    const left = await prisma.diskMetricSample.findMany({ where: { serverId }, orderBy: { collectedAt: "asc" }, select: { pct: true } });
    // Dropping the newest rows would shorten the horizon first, which is the exact
    // opposite of what a cap is for.
    expect(left.map((r) => r.pct)).toEqual([4, 5, 6]);
  });

  it("leaves a series alone while it is under the cap", async () => {
    env.FORECAST_MAX_ROWS = 100;
    await prisma.diskMetricSample.create({ data: { serverId, mount: "/", usedBytes: 1n, totalBytes: 100n, pct: 1, collectedAt: new Date() } });
    expect(await pruneForecastSamples()).toEqual({ disk: 0, load: 0 });
  });
});

describe("forecastRetentionReport - what the install can honestly promise", () => {
  it("reports measured history separately from configured retention", async () => {
    const old = new Date(Date.now() - 9 * DAY);
    await prisma.diskMetricSample.create({ data: { serverId, mount: "/", usedBytes: 1n, totalBytes: 100n, pct: 1, collectedAt: old } });
    await prisma.diskMetricSample.create({ data: { serverId, mount: "/srv", usedBytes: 1n, totalBytes: 100n, pct: 1, collectedAt: new Date() } });
    await prisma.loadMetricSample.create({ data: { serverId, loadAvg1: 1, loadAvg5: 1, loadAvg15: 1, cores: 4, collectedAt: old } });

    const r = await forecastRetentionReport();
    expect(r.configured.retentionDays).toBe(14);
    expect(r.disk.rows).toBe(2);
    expect(r.disk.servers).toBe(1);
    expect(r.disk.oldest).toBe(old.toISOString());
    expect(new Date(r.disk.newest!).getTime()).toBeGreaterThan(new Date(r.disk.oldest!).getTime());
    expect(r.load.rows).toBe(1);
    // The other histories, quoted verbatim in the UI, so an operator can see why a
    // 30-day status retention does nothing for a disk forecast.
    expect(r.configured.statusRetentionDays).toBe(30);
    expect(r.configured.gpuRetentionDays).toBe(14);
    expect(r.configured.sampleSource).toBe("metrics_alert_sweep");
  });

  it("reports null ages rather than epoch-zero when nothing has been sampled", async () => {
    const r = await forecastRetentionReport();
    expect(r.disk.oldest).toBeNull();
    expect(r.disk.rows).toBe(0);
    expect(r.load.oldest).toBeNull();
    // `sampleSourceActive` must be present either way: without it, an empty page
    // cannot be told apart from a misconfigured install.
    expect(typeof r.configured.sampleSourceActive).toBe("boolean");
  });
});
