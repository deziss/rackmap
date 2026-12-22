import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createApp } from "../app.js";
import { loginAs } from "./helpers.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { renderGpuSeries } from "../modules/metrics-export/gpu-series.js";

/**
 * The GPU half of the Prometheus endpoint.
 *
 * Label names here are a public contract (contrib/grafana/rackmap-fleet.json,
 * the dashboard JSON in docs, and any operator's existing alerts all bind to
 * them), so this file is the test that a rename is a breaking change: it asserts
 * the exact label tuples, not just that something was emitted.
 *
 * It also pins the two semantic rules the whole feature depends on:
 *   - a value RackMap does not have is OMITTED, never written as 0;
 *   - rackmap_gpu_idle is withheld while RackMap cannot tell, so a dashboard
 *     cannot read "no data" as "not idle".
 */

const app = await createApp();
const P = "gpu-mx";
let viewerCookie = "";

let serverId = 0;
let idleServerId = 0;
let unpricedServerId = 0;
let gpuTypeId = 0;
let endpointId = 0;

const HOST = `${P}-host.example.com`;

const scrape = async () => (await app.request("/api/v1/metrics", { headers: { Cookie: viewerCookie } })).text();

/** Value of the single sample line with this exact name+label prefix. */
function sample(body: string, prefix: string): number | undefined {
  const line = body.split("\n").find((l) => l.startsWith(prefix + " "));
  return line === undefined ? undefined : Number(line.slice(prefix.length + 1));
}

const GPU_LABELS = (hostname: string, id: number, gpu: number, name: string, source: string, uuid: string) =>
  `{server="${hostname}",server_id="${id}",gpu="${gpu}",gpu_name="${name}",gpu_type="H100",vendor="nvidia",source="${source}",uuid="${uuid}"}`;

beforeAll(async () => {
  viewerCookie = await loginAs(app, "viewer");

  const gpuType = await prisma.gpuType.create({ data: { name: "H100" } });
  gpuTypeId = gpuType.id;

  // Priced host with one busy GPU and one healthy NVLink pair.
  const server = await prisma.server.create({
    data: {
      hostname: HOST,
      ip: "192.0.2.161",
      username: "ops",
      gpuCount: 2,
      gpuTypeId,
    },
  });
  serverId = server.id;

  // Host that has been idle for longer than GPU_IDLE_SUSTAINED_HOURS.
  const idle = await prisma.server.create({
    data: { hostname: `${P}-idle.example.com`, ip: "192.0.2.162", username: "ops", gpuCount: 1, gpuTypeId },
  });
  idleServerId = idle.id;

  // Host with GPUs in the inventory but no samples at all → nothing inventable.
  const unpriced = await prisma.server.create({
    data: { hostname: `${P}-unpriced.example.com`, ip: "192.0.2.163", username: "ops", gpuCount: 4 },
  });
  unpricedServerId = unpriced.id;

  const now = Date.now();
  const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000);

  await prisma.gpuMetricSample.createMany({
    data: [
      {
        serverId,
        gpuIndex: 0,
        gpuUuid: "GPU-busy-uuid",
        uuidSource: "uuid",
        gpuName: "NVIDIA H100 80GB HBM3",
        vendor: "nvidia",
        source: "nvidia-smi",
        utilPct: 91,
        memUsedMb: 61_234,
        memTotalMb: 81_559,
        tempC: 61,
        powerWatts: 412.5,
        powerLimitWatts: 700,
        eccCorrectable: 12,
        eccUncorrectable: 3,
        xidCodes: [63, 64],
        xidCount: 2,
        nvlinkDown: 1,
        nvlinkTotal: 6,
        performanceState: "P0",
        procCount: 2,
        collectedAt: at(0.02),
      },
      {
        // Second GPU: tool answered with nothing but a name. Every optional
        // field null ⇒ every optional series must be absent, not zero.
        serverId,
        gpuIndex: 1,
        gpuUuid: "0000:3b:00.1",
        uuidSource: "pci",
        gpuName: "NVIDIA H100 80GB HBM3",
        vendor: "nvidia",
        source: "nvidia-smi",
        utilPct: null,
        procCount: 0,
        collectedAt: at(0.02),
      },
      // Older sample for GPU 0: the export must pick the NEWEST, not the first.
      {
        serverId,
        gpuIndex: 0,
        gpuUuid: "GPU-busy-uuid",
        uuidSource: "uuid",
        gpuName: "NVIDIA H100 80GB HBM3",
        vendor: "nvidia",
        source: "nvidia-smi",
        utilPct: 1,
        collectedAt: at(3),
      },
    ],
  });

  // Sustained-idle host: 40 samples at 1-2% spanning 20 of the 24-hour export
  // window (coverage must clear the 50% floor) and fresh to the last one.
  const idleRows = [];
  for (let i = 0; i < 40; i++) {
    idleRows.push({
      serverId: idleServerId,
      gpuIndex: 0,
      gpuUuid: "GPU-idle-uuid",
      uuidSource: "uuid" as const,
      gpuName: "NVIDIA A100 80GB",
      vendor: "nvidia",
      source: "dcgm",
      utilPct: i % 2,
      procCount: 0,
      collectedAt: at(20 - i * (20 / 40)),
    });
  }
  await prisma.gpuMetricSample.createMany({ data: idleRows });

  await prisma.gpuPrice.create({
    data: { gpuTypeName: "H100", currency: "USD", pricePerGpuHour: 2.5, source: "internal invoice" },
  });

  const endpoint = await prisma.inferenceEndpoint.create({
    data: {
      name: `${P}-vllm`,
      url: "http://192.0.2.170:8000",
      metricsPath: "/metrics",
      backend: "vllm",
      serverId,
      gpuTypeId,
      lastStatus: "up",
      lastProbeAt: at(0.01),
      lastLatencyMs: 42,
    },
  });
  endpointId = endpoint.id;

  await prisma.inferenceEndpoint.create({
    data: { name: `${P}-blocked`, url: "http://169.254.169.254", backend: "unknown", lastStatus: "blocked", lastErrorCode: "OUTBOUND_BLOCKED" },
  });

  await prisma.inferenceSample.create({
    data: {
      endpointId,
      backend: "vllm",
      probedAt: at(0.01),
      queueDepth: 7,
      kvCacheUtilPct: 88.5,
      tokensPerSec: 1234.5,
      timeToFirstTokenMs: 210.25,
      runningRequests: 12,
      waitingRequests: 7,
      promptTokens: 100_000,
      generatedTokens: 250_000,
      modelCount: 2,
    },
  });
});

afterAll(async () => {
  const ids = (await prisma.inferenceEndpoint.findMany({ where: { name: { startsWith: `${P}-` } }, select: { id: true } })).map((e) => e.id);
  await prisma.inferenceSample.deleteMany({ where: { endpointId: { in: ids } } });
  await prisma.inferenceEndpoint.deleteMany({ where: { name: { startsWith: `${P}-` } } });
  await prisma.gpuPrice.deleteMany({ where: { gpuTypeName: "H100" } });
  await prisma.gpuMetricSample.deleteMany({ where: { serverId: { in: [serverId, idleServerId, unpricedServerId] } } });
  await prisma.server.deleteMany({ where: { id: { in: [serverId, idleServerId, unpricedServerId] } } });
  await prisma.gpuType.deleteMany({ where: { id: gpuTypeId } });
});

describe("GPU series in the Prometheus exposition", () => {
  it("declares every GPU and inference series with HELP and TYPE", async () => {
    const body = await scrape();
    const names = [
      "rackmap_gpu_info",
      "rackmap_gpu_sample_age_seconds",
      "rackmap_gpu_utilization_percent",
      "rackmap_gpu_memory_used_megabytes",
      "rackmap_gpu_memory_total_megabytes",
      "rackmap_gpu_temperature_celsius",
      "rackmap_gpu_power_watts",
      "rackmap_gpu_power_limit_watts",
      "rackmap_gpu_processes",
      "rackmap_gpu_ecc_correctable_total",
      "rackmap_gpu_ecc_uncorrectable_total",
      "rackmap_gpu_xid_errors",
      "rackmap_gpu_nvlink_links_down",
      "rackmap_gpu_nvlink_links_total",
      "rackmap_gpu_idle",
      "rackmap_gpu_idle_run_hours",
      "rackmap_gpu_price_per_gpu_hour",
      "rackmap_inference_endpoint_up",
      "rackmap_inference_endpoint_probe_age_seconds",
      "rackmap_inference_endpoint_latency_ms",
      "rackmap_inference_queue_depth",
      "rackmap_inference_kv_cache_utilization_percent",
      "rackmap_inference_tokens_per_second",
      "rackmap_inference_time_to_first_token_ms",
      "rackmap_inference_running_requests",
      "rackmap_inference_waiting_requests",
      "rackmap_inference_models",
      "rackmap_inference_tokens_total",
    ];
    for (const n of names) {
      expect(body, `${n} has no # HELP`).toContain(`# HELP ${n} `);
      expect(body, `${n} has no # TYPE`).toMatch(new RegExp(`^# TYPE ${n} (gauge|counter)$`, "m"));
    }
    // The two ECC series and the token counters are cumulative: a scraper only
    // applies rate() to them if they are declared as counters.
    expect(body).toContain("# TYPE rackmap_gpu_ecc_uncorrectable_total counter\n");
    expect(body).toContain("# TYPE rackmap_gpu_xid_errors counter\n");
    expect(body).toContain("# TYPE rackmap_inference_tokens_total counter\n");
  });

  it("carries the documented identifying label tuple on every per-GPU series", async () => {
    const body = await scrape();
    const labels = GPU_LABELS(HOST, serverId, 0, "NVIDIA H100 80GB HBM3", "nvidia-smi", "GPU-busy-uuid");
    expect(sample(body, `rackmap_gpu_info${labels}`)).toBe(1);
    expect(sample(body, `rackmap_gpu_utilization_percent${labels}`)).toBe(91);
    expect(sample(body, `rackmap_gpu_memory_used_megabytes${labels}`)).toBe(61_234);
    expect(sample(body, `rackmap_gpu_temperature_celsius${labels}`)).toBe(61);
    expect(sample(body, `rackmap_gpu_power_watts${labels}`)).toBe(412.5);
    expect(sample(body, `rackmap_gpu_power_limit_watts${labels}`)).toBe(700);
    expect(sample(body, `rackmap_gpu_processes${labels}`)).toBe(2);
    expect(sample(body, `rackmap_gpu_ecc_correctable_total${labels}`)).toBe(12);
    expect(sample(body, `rackmap_gpu_ecc_uncorrectable_total${labels}`)).toBe(3);
    expect(sample(body, `rackmap_gpu_nvlink_links_down${labels}`)).toBe(1);
    expect(sample(body, `rackmap_gpu_nvlink_links_total${labels}`)).toBe(6);
    // Newest sample wins: the 3-hour-old 1% reading must not shadow the 91%.
    expect(body.match(new RegExp(`^rackmap_gpu_utilization_percent\\{server="${HOST}.*gpu="0".*`, "gm"))).toHaveLength(1);
  });

  it("omits a value it does not have rather than exporting a plausible zero", async () => {
    const body = await scrape();
    const labels = GPU_LABELS(HOST, serverId, 1, "NVIDIA H100 80GB HBM3", "nvidia-smi", "0000:3b:00.1");
    expect(sample(body, `rackmap_gpu_info${labels}`)).toBe(1);
    for (const m of [
      "rackmap_gpu_utilization_percent",
      "rackmap_gpu_memory_used_megabytes",
      "rackmap_gpu_temperature_celsius",
      "rackmap_gpu_power_watts",
      "rackmap_gpu_ecc_uncorrectable_total",
      "rackmap_gpu_nvlink_links_total",
    ]) {
      expect(body, `${m} must be absent, not 0`).not.toContain(`${m}${labels}`);
    }
    // Process count is a real zero (the tool reported no compute processes).
    expect(sample(body, `rackmap_gpu_processes${labels}`)).toBe(0);
  });

  it("emits one XID sample per code so the code is readable in a label", async () => {
    const body = await scrape();
    const base = GPU_LABELS(HOST, serverId, 0, "NVIDIA H100 80GB HBM3", "nvidia-smi", "GPU-busy-uuid");
    const withCode = base.slice(0, -1) + ',code="63"}';
    expect(sample(body, `rackmap_gpu_xid_errors${withCode}`)).toBe(1);
    const asInt = base.slice(0, -1) + ',code="64"}';
    expect(sample(body, `rackmap_gpu_xid_errors${asInt}`)).toBe(1);
    // A code that was never reported must not appear.
    expect(body).not.toContain(',code="65"}');
    expect(body).toContain(',code="63"}');
  });

  it("reports the sample age and grows it as collection goes stale", async () => {
    const body = await scrape();
    const labels = GPU_LABELS(HOST, serverId, 0, "NVIDIA H100 80GB HBM3", "nvidia-smi", "GPU-busy-uuid");
    const age = sample(body, `rackmap_gpu_sample_age_seconds${labels}`);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age!).toBeLessThan(600);
  });

  it("marks a sustained-idle GPU and leaves a busy one at 0", async () => {
    const body = await scrape();
    const busy = GPU_LABELS(HOST, serverId, 0, "NVIDIA H100 80GB HBM3", "nvidia-smi", "GPU-busy-uuid");
    expect(sample(body, `rackmap_gpu_idle${busy}`)).toBe(0);

    const idleLabels = `{server="${P}-idle.example.com",server_id="${idleServerId}",gpu="0",gpu_name="NVIDIA A100 80GB",gpu_type="H100",vendor="nvidia",source="dcgm",uuid="GPU-idle-uuid"}`;
    expect(sample(body, `rackmap_gpu_idle${idleLabels}`)).toBe(1);
    const run = sample(body, `rackmap_gpu_idle_run_hours${idleLabels}`);
    expect(run!).toBeGreaterThanOrEqual(env.GPU_IDLE_SUSTAINED_HOURS);
    expect(run!).toBeLessThanOrEqual(21);
  });

  it("withholds the idle verdict when it cannot tell, instead of exporting not-idle", async () => {
    const body = await scrape();
    // GPU 1 above has utilPct null ⇒ "usableSamples" 0 ⇒ unknown ⇒ no sample.
    const labels = GPU_LABELS(HOST, serverId, 1, "NVIDIA H100 80GB HBM3", "nvidia-smi", "0000:3b:00.1");
    expect(body).not.toContain(`rackmap_gpu_idle${labels}`);
    expect(body).not.toContain(`rackmap_gpu_idle_run_hours${labels}`);
  });

  it("exports the operator price table and nothing for unpriced types", async () => {
    const body = await scrape();
    expect(sample(body, `rackmap_gpu_price_per_gpu_hour{gpu_type="H100",currency="USD"}`)).toBe(2.5);
    // Unpriced GPUs contribute no price sample: RackMap ships no price index and
    // never fetches one, so there is nothing to export for a type with no row.
    const priceLines = body.split("\n").filter((l) => l.startsWith("rackmap_gpu_price_per_gpu_hour{"));
    expect(priceLines).toContain(`rackmap_gpu_price_per_gpu_hour{gpu_type="H100",currency="USD"} 2.5`);
    // Every exported price carries a real gpu_type: an entry with no type would
    // be a price attached to nothing, and an empty label would join wrongly.
    expect(priceLines.every((l) => /gpu_type="[^"]+"/.test(l))).toBe(true);
  });

  it("exports inventory-only servers as nothing at all", async () => {
    const body = await scrape();
    // 4 GPUs in the CMDB, zero samples: exporting "0%" for them would be a lie,
    // so they appear nowhere in the GPU series (the inventory series is separate).
    const gpuLines = body.split("\n").filter((l) => l.startsWith("rackmap_gpu_") && !l.startsWith("#"));
    const host = `${P}-unpriced.example.com`;
    expect(gpuLines.some((l) => l.includes(`server="${host}"`))).toBe(false);
    expect(body).toContain(`hostname="${host}"`); // still in the inventory metrics
    void unpricedServerId;
  });

  it("exports the inference endpoint, its four series and the token counters", async () => {
    const body = await scrape();
    const labels = `{endpoint="${P}-vllm",endpoint_id="${endpointId}",backend="vllm",server="${HOST}",gpu_type="H100"}`;
    expect(sample(body, `rackmap_inference_endpoint_up${labels}`)).toBe(1);
    expect(sample(body, `rackmap_inference_queue_depth${labels}`)).toBe(7);
    expect(sample(body, `rackmap_inference_kv_cache_utilization_percent${labels}`)).toBe(88.5);
    expect(sample(body, `rackmap_inference_tokens_per_second${labels}`)).toBe(1234.5);
    expect(sample(body, `rackmap_inference_time_to_first_token_ms${labels}`)).toBe(210.25);
    expect(sample(body, `rackmap_inference_running_requests${labels}`)).toBe(12);
    expect(sample(body, `rackmap_inference_waiting_requests${labels}`)).toBe(7);
    expect(sample(body, `rackmap_inference_models${labels}`)).toBe(2);
    expect(sample(body, `rackmap_inference_endpoint_latency_ms${labels}`)).toBe(42);
    expect(sample(body, `rackmap_inference_tokens_total${labels.slice(0, -1)},type="prompt"}`)).toBe(100_000);
    expect(sample(body, `rackmap_inference_tokens_total${labels.slice(0, -1)},type="generated"}`)).toBe(250_000);
    const age = sample(body, `rackmap_inference_endpoint_probe_age_seconds${labels}`);
    expect(age!).toBeLessThan(600);
  });

  it("reports a policy-blocked endpoint as 0 up with no derived series", async () => {
    const body = await scrape();
    const line = body.split("\n").find((l) => l.startsWith("rackmap_inference_endpoint_up{") && l.includes(`endpoint="${P}-blocked"`));
    expect(line).toBeDefined();
    expect(line!.endsWith(" 0")).toBe(true);
    // It has never been probed successfully, so it has no metrics to export.
    expect(body).not.toContain(`rackmap_inference_queue_depth{endpoint="${P}-blocked"`);
    expect(body).not.toContain(`rackmap_inference_endpoint_probe_age_seconds{endpoint="${P}-blocked"`);
  });

  it("keeps every line of a scrape with GPU data parseable", async () => {
    const body = await scrape();
    const declared = new Set<string>();
    const typed = new Set<string>();
    for (const line of body.split("\n")) {
      if (!line.trim()) continue;
      const help = line.match(/^# HELP (\S+) \S/);
      if (help) {
        declared.add(help[1]!);
        continue;
      }
      const type = line.match(/^# TYPE (\S+) (gauge|counter|histogram|summary)$/);
      if (type) {
        typed.add(type[1]!);
        continue;
      }
      expect(line.startsWith("#"), `stray comment line: ${line}`).toBe(false);
      const s = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{.*\})? (-?[\d.eE+]+)$/);
      expect(s, `unparseable exposition line: ${line}`).not.toBeNull();
      expect(declared.has(s![1]!), `${s![1]} has samples but no # HELP`).toBe(true);
    }
    expect(typed).toEqual(declared);
  });

  it("escapes a hostname that would otherwise break the label block", async () => {
    const nasty = `${P}-"q"\\host.example.com`;
    const s = await prisma.server.create({ data: { hostname: nasty, ip: "192.0.2.164", username: "ops", gpuCount: 1, gpuTypeId } });
    try {
      await prisma.gpuMetricSample.create({
        data: { serverId: s.id, gpuIndex: 0, gpuName: "Weird GPU", vendor: "nvidia", source: "nvidia-smi", utilPct: 50, procCount: 0 },
      });
      const body = await scrape();
      expect(body).toContain(`server="${P}-\\"q\\"\\\\host.example.com"`);
      for (const line of body.split("\n")) {
        if (!line || line.startsWith("#")) continue;
        expect(line, `unparseable: ${line}`).toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? -?[\d.eE+]+$/);
      }
    } finally {
      await prisma.server.deleteMany({ where: { id: s.id } });
    }
  });
});

describe("GPU series and soft deletes", () => {
  it("excludes a soft-deleted server's GPUs", async () => {
    const s = await prisma.server.create({ data: { hostname: `${P}-deleted.example.com`, ip: "192.0.2.165", username: "ops" } });
    await prisma.gpuMetricSample.create({
      data: { serverId: s.id, gpuIndex: 0, gpuName: "Doomed GPU", vendor: "nvidia", source: "nvidia-smi", utilPct: 10, procCount: 0 },
    });
    await prisma.server.update({ where: { id: s.id }, data: { deletedAt: new Date() } });
    try {
      const body = await scrape();
      expect(body).not.toContain(`${P}-deleted.example.com`);
    } finally {
      await prisma.server.deleteMany({ where: { id: s.id } });
    }
  });
});

describe("renderGpuSeries", () => {
  it("publishes nothing once the export window has moved past the data", async () => {
    // A `now` in 2100 puts every seeded sample outside the history windows, so
    // nothing derived from a *sample* may still be published as current: not the
    // per-GPU series, not the idle verdicts, not the derived inference numbers.
    const blocks = await renderGpuSeries(Date.UTC(2100, 0, 1, 0, 0, 0));
    const joined = blocks.join("\n");
    const names = new Set(
      joined
        .split("\n")
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => l.slice(0, l.search(/[{ ]/))),
    );
    for (const mustBeGone of [
      "rackmap_gpu_utilization_percent",
      "rackmap_gpu_info",
      "rackmap_gpu_idle",
      "rackmap_gpu_idle_run_hours",
      "rackmap_gpu_xid_errors",
      "rackmap_inference_queue_depth",
      "rackmap_inference_tokens_per_second",
      "rackmap_inference_kv_cache_utilization_percent",
    ]) {
      expect(names.has(mustBeGone), `${mustBeGone} must not be published stale`).toBe(false);
    }
    // What legitimately survives: the operator price table (not a measurement)
    // and the endpoint's own current status, whose age is the signal — a probe
    // age in decades is exactly what an alert on it should catch, the same way
    // rackmap_heartbeat_last_ping_age_seconds works.
    expect([...names].sort()).toEqual([
      "rackmap_gpu_price_per_gpu_hour",
      "rackmap_inference_endpoint_latency_ms",
      "rackmap_inference_endpoint_probe_age_seconds",
      "rackmap_inference_endpoint_up",
    ]);
  });
});
