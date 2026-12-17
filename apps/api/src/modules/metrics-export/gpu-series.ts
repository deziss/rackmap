/**
 * GPU + inference series for the Prometheus exposition endpoint.
 *
 * ## Label contract — this is a public contract, treat changes as breaking
 *
 * Every per-GPU series carries the same identifying tuple, so one Grafana
 * variable or one `vector()` join works across all of them:
 *
 *   server     inventory hostname (hostnames are not unique — join on server_id)
 *   server_id  Server.id; joins `rackmap_server_id` attached by service discovery
 *   gpu        vendor GPU index ("0", "1", …)
 *   gpu_name   vendor product name, e.g. "NVIDIA H100 80GB HBM3"
 *   gpu_type   GpuType lookup name, e.g. "H100"; empty when unset
 *   vendor     nvidia | amd | intel | unknown
 *   source     collector that produced the reading: dcgm | nvidia-smi | rocm-smi
 *              | amd-sysfs | intel_gpu_top | xpu-smi. It is a label on purpose:
 *              it separates "0% because idle" from "0% because that is all the
 *              tool on this host can report"
 *   uuid       GPU uuid with its provenance prefix; empty when unknown
 *
 *   rackmap_gpu_info                       1 — identifying series
 *   rackmap_gpu_sample_age_seconds         age of the newest reading
 *   rackmap_gpu_utilization_percent
 *   rackmap_gpu_memory_used_megabytes
 *   rackmap_gpu_memory_total_megabytes
 *   rackmap_gpu_temperature_celsius
 *   rackmap_gpu_power_watts
 *   rackmap_gpu_power_limit_watts
 *   rackmap_gpu_processes                  compute processes attributed to the GPU
 *   rackmap_gpu_ecc_correctable_total      counter, since boot
 *   rackmap_gpu_ecc_uncorrectable_total    counter, since boot
 *   rackmap_gpu_xid_errors                 counter, one sample per `code` since boot
 *   rackmap_gpu_nvlink_links_down
 *   rackmap_gpu_nvlink_links_total
 *   rackmap_gpu_idle                       1 while sustained-idle; WITHHELD (not 0)
 *                                          when RackMap cannot tell
 *   rackmap_gpu_idle_run_hours             hours the quiet run has lasted
 *   rackmap_gpu_price_per_gpu_hour{gpu_type,currency}  operator-entered only
 *
 * Inference series, identifying labels:
 *
 *   endpoint    endpoint name as configured
 *   endpoint_id InferenceEndpoint.id
 *   backend     vllm | ollama | llama.cpp | unknown
 *   server      bound Server hostname; empty when unbound
 *   gpu_type    bound GpuType name; empty when unbound
 *
 *   rackmap_inference_endpoint_up
 *   rackmap_inference_endpoint_probe_age_seconds
 *   rackmap_inference_endpoint_latency_ms
 *   rackmap_inference_queue_depth
 *   rackmap_inference_kv_cache_utilization_percent
 *   rackmap_inference_tokens_per_second     derived from vendor counter deltas
 *   rackmap_inference_time_to_first_token_ms
 *   rackmap_inference_running_requests
 *   rackmap_inference_waiting_requests
 *   rackmap_inference_models
 *   rackmap_inference_tokens_total{type=prompt|generated}
 *
 * A value RackMap does not have is **omitted, never emitted as 0**. For the
 * inference series that distinction is the whole point: a zero queue depth and a
 * backend that has no queue metric say different things.
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { idleFromAggregates, round } from "../../services/gpu/economics.js";
import { renderMetric, type Sample } from "./prom-format.js";

interface GpuRow {
  serverId: number;
  hostname: string | null;
  gpuIndex: number;
  gpuUuid: string | null;
  gpuName: string;
  vendor: string;
  source: string;
  utilPct: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  tempC: number | null;
  powerWatts: number | null;
  powerLimitWatts: number | null;
  eccUncorrectable: number | null;
  eccCorrectable: number | null;
  xidCodes: unknown;
  nvlinkDown: number | null;
  nvlinkTotal: number | null;
  procCount: number;
  collectedAt: Date;
  gpuTypeName: string | null;
}

interface GpuIdleRow {
  serverId: number;
  gpuIndex: number;
  usableSamples: number;
  firstSeen: Date | null;
  lastSeen: Date | null;
  lastBusy: Date | null;
}

interface EndpointRow {
  id: number;
  name: string;
  backend: string;
  lastStatus: string;
  lastProbeAt: Date | null;
  lastLatencyMs: number | null;
  serverHostname: string | null;
  gpuTypeName: string | null;
}

interface InferenceRow {
  endpointId: number;
  queueDepth: number | null;
  kvCacheUtilPct: number | null;
  tokensPerSec: number | null;
  timeToFirstTokenMs: number | null;
  runningRequests: number | null;
  waitingRequests: number | null;
  promptTokens: number | null;
  generatedTokens: number | null;
  modelCount: number;
}

/** Hours of GPU history presented as "current" — long enough for the idle rule. */
export function gpuExportWindowHours(): number {
  return Math.max(env.GPU_IDLE_SUSTAINED_HOURS * 2, 24);
}

/** Inference readings older than this are too old to publish as current. */
export const INFERENCE_EXPORT_WINDOW_MS = 24 * 3_600_000;

/** Upper bound on GPUs exported; beyond it the oldest hosts are dropped first. */
const MAX_GPU_SERIES = 20_000;

const GPU_LABELS = (r: GpuRow): Record<string, string> => ({
  server: r.hostname ?? "",
  server_id: String(r.serverId),
  gpu: String(r.gpuIndex),
  gpu_name: r.gpuName ?? "",
  gpu_type: r.gpuTypeName ?? "",
  vendor: r.vendor ?? "unknown",
  source: r.source ?? "none",
  uuid: r.gpuUuid ?? "",
});

/**
 * Renders every GPU and inference series. `now` is a parameter so the maths is
 * testable. A deployment that has never sampled a GPU returns [] — an empty
 * section must never make a scrape fail.
 */
export async function renderGpuSeries(now: number): Promise<string[]> {
  const windowHours = gpuExportWindowHours();
  const since = new Date(now - windowHours * 3_600_000);
  const inferenceSince = new Date(now - INFERENCE_EXPORT_WINDOW_MS);

  // DISTINCT ON walks the (serverId, gpuIndex, collectedAt) index to get the
  // newest reading per GPU. GPU_IDLE_UTIL_PCT is passed as a bind value — it is
  // env-derived, never request-derived, but raw SQL takes no shortcuts here.
  const [rows, idleRows, prices, endpointRows, sampleRows] = await Promise.all([
    prisma.$queryRaw<GpuRow[]>`
      SELECT DISTINCT ON (g."serverId", g."gpuIndex")
             g."serverId", s."hostname", g."gpuIndex", g."gpuUuid", g."gpuName", g."vendor", g."source",
             g."utilPct", g."memUsedMb", g."memTotalMb", g."tempC", g."powerWatts", g."powerLimitWatts",
             g."eccUncorrectable", g."eccCorrectable", g."xidCodes", g."nvlinkDown", g."nvlinkTotal",
             g."procCount", g."collectedAt", t."name" AS "gpuTypeName"
      FROM "gpu_metric_sample" g
      JOIN "Server" s ON s."id" = g."serverId" AND s."deletedAt" IS NULL
      LEFT JOIN "GpuType" t ON t."id" = s."gpuTypeId"
      WHERE g."collectedAt" >= ${since}
      ORDER BY g."serverId", g."gpuIndex", g."collectedAt" DESC, g."id" DESC
      LIMIT ${MAX_GPU_SERIES}`,
    prisma.$queryRaw<GpuIdleRow[]>`
      SELECT g."serverId", g."gpuIndex",
             count(*) FILTER (WHERE g."utilPct" IS NOT NULL)::int AS "usableSamples",
             min(g."collectedAt") FILTER (WHERE g."utilPct" IS NOT NULL) AS "firstSeen",
             max(g."collectedAt") FILTER (WHERE g."utilPct" IS NOT NULL) AS "lastSeen",
             max(g."collectedAt") FILTER (WHERE g."utilPct" > ${env.GPU_IDLE_UTIL_PCT}) AS "lastBusy"
      FROM "gpu_metric_sample" g
      JOIN "Server" s ON s."id" = g."serverId" AND s."deletedAt" IS NULL
      WHERE g."collectedAt" >= ${since}
      GROUP BY g."serverId", g."gpuIndex"`,
    prisma.gpuPrice.findMany({
      select: { gpuTypeName: true, currency: true, pricePerGpuHour: true },
      orderBy: { gpuTypeName: "asc" },
    }),
    prisma.inferenceEndpoint.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        backend: true,
        lastStatus: true,
        lastProbeAt: true,
        lastLatencyMs: true,
        server: { select: { hostname: true } },
        gpuType: { select: { name: true } },
      },
      orderBy: { id: "asc" },
      take: 500,
    }),
    prisma.$queryRaw<InferenceRow[]>`
      SELECT DISTINCT ON (i."endpointId") i."endpointId", i."probedAt", i."queueDepth",
             i."kvCacheUtilPct", i."tokensPerSec", i."timeToFirstTokenMs", i."runningRequests",
             i."waitingRequests", i."promptTokens", i."generatedTokens", i."modelCount"
      FROM "inference_sample" i
      JOIN "inference_endpoint" e ON e."id" = i."endpointId" AND e."deletedAt" IS NULL
      WHERE i."probedAt" >= ${inferenceSince}
      ORDER BY i."endpointId", i."probedAt" DESC, i."id" DESC`,
  ]);

  const endpoints: EndpointRow[] = endpointRows.map((e) => ({
    id: e.id,
    name: e.name,
    backend: e.backend,
    lastStatus: e.lastStatus,
    lastProbeAt: e.lastProbeAt,
    lastLatencyMs: e.lastLatencyMs,
    serverHostname: e.server?.hostname ?? null,
    gpuTypeName: e.gpuType?.name ?? null,
  }));

  if (rows.length === 0 && prices.length === 0 && endpoints.length === 0) return [];

  const blocks: string[] = [];
  const identity = (serverId: number, gpuIndex: number) => `${serverId}:${gpuIndex}`;
  const labelsByIdentity = new Map<string, Record<string, string>>();
  for (const r of rows) labelsByIdentity.set(identity(r.serverId, r.gpuIndex), GPU_LABELS(r));

  const info: Sample[] = [];
  const age: Sample[] = [];
  const util: Sample[] = [];
  const memUsed: Sample[] = [];
  const memTotal: Sample[] = [];
  const temp: Sample[] = [];
  const power: Sample[] = [];
  const powerLimit: Sample[] = [];
  const procs: Sample[] = [];
  const eccCorr: Sample[] = [];
  const eccUncorr: Sample[] = [];
  const xid: Sample[] = [];
  const nvlinkDown: Sample[] = [];
  const nvlinkTotal: Sample[] = [];

  const push = (into: Sample[], labels: Record<string, string>, value: number | null) => {
    if (value !== null && Number.isFinite(value)) into.push({ labels, value });
  };

  for (const r of rows) {
    const labels = GPU_LABELS(r);
    info.push({ labels, value: 1 });
    age.push({ labels, value: Math.max(0, Math.round((now - r.collectedAt.getTime()) / 1000)) });
    push(util, labels, r.utilPct);
    push(memUsed, labels, r.memUsedMb);
    push(memTotal, labels, r.memTotalMb);
    push(temp, labels, r.tempC);
    push(power, labels, r.powerWatts);
    push(powerLimit, labels, r.powerLimitWatts);
    push(nvlinkDown, labels, r.nvlinkDown);
    push(nvlinkTotal, labels, r.nvlinkTotal);
    procs.push({ labels, value: r.procCount ?? 0 });
    push(eccCorr, labels, r.eccCorrectable);
    push(eccUncorr, labels, r.eccUncorrectable);

    // One sample per XID code: the code is what an operator looks up in
    // NVIDIA's XID reference, and a count of "3" tells them nothing.
    if (Array.isArray(r.xidCodes)) {
      const seen = new Set<number>();
      for (const code of r.xidCodes as unknown[]) {
        if (typeof code !== "number" || !Number.isInteger(code) || seen.has(code)) continue;
        seen.add(code);
        xid.push({ labels: { ...labels, code: String(code) }, value: 1 });
      }
    }
  }

  // Idle comes from the grouped aggregate rather than re-reading every sample on
  // each scrape. idleFromAggregates applies the same gates as the alerting path,
  // so the dashboard and the alert cannot disagree.
  const idle: Sample[] = [];
  const idleRun: Sample[] = [];
  for (const g of idleRows) {
    const key = identity(g.serverId, g.gpuIndex);
    const full = labelsByIdentity.get(key);
    // Same label set as the per-GPU series where the newest reading exists; the
    // fallback only fires for a GPU the export LIMIT dropped.
    const labels: Record<string, string> = full ?? {
      server: "",
      server_id: String(g.serverId),
      gpu: String(g.gpuIndex),
      gpu_name: "",
      gpu_type: "",
      vendor: "unknown",
      source: "none",
      uuid: "",
    };
    const verdict = idleFromAggregates(
      {
        usableSamples: g.usableSamples ?? 0,
        firstSeenAt: g.firstSeen ? g.firstSeen.getTime() : null,
        lastSeenAt: g.lastSeen ? g.lastSeen.getTime() : null,
        lastBusyAt: g.lastBusy ? g.lastBusy.getTime() : null,
      },
      { thresholdPct: env.GPU_IDLE_UTIL_PCT, sustainedHours: env.GPU_IDLE_SUSTAINED_HOURS, windowHours, now },
    );
    // Withheld while unknown, so a query cannot read "no data" as "not idle"
    // and quietly hide the very GPUs this series exists to find.
    if (verdict.verdict === "unknown") continue;
    idle.push({ labels, value: verdict.verdict === "idle" ? 1 : 0 });
    idleRun.push({ labels, value: round(verdict.runHours, 2) });
  }

  blocks.push(renderMetric("rackmap_gpu_info", "One sample per GPU with a recent agentless reading. Value is always 1; the labels are the point.", "gauge", info));
  blocks.push(
    renderMetric(
      "rackmap_gpu_sample_age_seconds",
      "Seconds since RackMap last collected this GPU over SSH. A growing value means the GPU probe stopped working on that host.",
      "gauge",
      age,
    ),
  );
  blocks.push(renderMetric("rackmap_gpu_utilization_percent", "GPU utilization percent from the newest agentless reading.", "gauge", util));
  blocks.push(renderMetric("rackmap_gpu_memory_used_megabytes", "Device memory in use, megabytes.", "gauge", memUsed));
  blocks.push(renderMetric("rackmap_gpu_memory_total_megabytes", "Device memory capacity, megabytes.", "gauge", memTotal));
  blocks.push(renderMetric("rackmap_gpu_temperature_celsius", "GPU temperature, degrees Celsius.", "gauge", temp));
  blocks.push(renderMetric("rackmap_gpu_power_watts", "Board power draw, watts.", "gauge", power));
  blocks.push(renderMetric("rackmap_gpu_power_limit_watts", "Enforced power limit, watts. Absent when the vendor does not report one.", "gauge", powerLimit));
  blocks.push(
    renderMetric(
      "rackmap_gpu_processes",
      "Compute processes the vendor attributes to this GPU. Owner/user names are in the API and UI, deliberately not in labels.",
      "gauge",
      procs,
    ),
  );
  blocks.push(
    renderMetric(
      "rackmap_gpu_ecc_correctable_total",
      "Correctable ECC errors accumulated since boot (volatile counters; AMD/Intel expose one block which is mapped here).",
      "counter",
      eccCorr,
    ),
  );
  blocks.push(
    renderMetric(
      "rackmap_gpu_ecc_uncorrectable_total",
      "Uncorrectable ECC errors accumulated since boot. Non-zero means memory pages were retired or a job hit bad memory.",
      "counter",
      eccUncorr,
    ),
  );
  blocks.push(
    renderMetric(
      "rackmap_gpu_xid_errors",
      `XID error codes read from the host kernel log (read-only journalctl/dmesg), one sample per code. Absent means no code observed — RackMap does not distinguish "none" from "kernel log unreadable" without the host-side tool.`,
      "counter",
      xid,
    ),
  );
  blocks.push(renderMetric("rackmap_gpu_nvlink_links_down", "NVLink links on this GPU not reporting Up.", "gauge", nvlinkDown));
  blocks.push(renderMetric("rackmap_gpu_nvlink_links_total", "NVLink links the vendor reports for this GPU. Absent means no NVLink.", "gauge", nvlinkTotal));
  blocks.push(
    renderMetric(
      "rackmap_gpu_idle",
      `1 while a GPU stays at or below ${env.GPU_IDLE_UTIL_PCT}% utilization for ${env.GPU_IDLE_SUSTAINED_HOURS}h. Samples are withheld while RackMap cannot tell (no data, stale, or an uncovered window).`,
      "gauge",
      idle,
    ),
  );
  blocks.push(renderMetric("rackmap_gpu_idle_run_hours", "Hours the current at-or-below-threshold run has lasted.", "gauge", idleRun));
  blocks.push(
    renderMetric(
      "rackmap_gpu_price_per_gpu_hour",
      "Operator-entered price per GPU-hour for a GPU type. RackMap ships no price index and never fetches one, so unpriced types have no sample.",
      "gauge",
      prices.map((p) => ({ labels: { gpu_type: p.gpuTypeName, currency: p.currency }, value: p.pricePerGpuHour })),
    ),
  );

  // ── Inference ──────────────────────────────────────────────────────────────
  const byId = new Map(endpoints.map((e) => [e.id, e]));
  const endpointLabels = (e: EndpointRow): Record<string, string> => ({
    endpoint: e.name,
    endpoint_id: String(e.id),
    backend: e.backend,
    server: e.serverHostname ?? "",
    gpu_type: e.gpuTypeName ?? "",
  });

  const seriesFor = (pick: (s: InferenceRow) => number | null, extra?: (s: InferenceRow) => Record<string, string>): Sample[] => {
    const out: Sample[] = [];
    for (const s of sampleRows) {
      const e = byId.get(s.endpointId);
      if (!e) continue;
      const v = pick(s);
      if (v === null || !Number.isFinite(v)) continue;
      out.push({ labels: { ...endpointLabels(e), ...(extra ? extra(s) : {}) }, value: v });
    }
    return out;
  };

  const up: Sample[] = [];
  const probeAge: Sample[] = [];
  const latency: Sample[] = [];
  for (const e of endpoints) {
    const labels = endpointLabels(e);
    // 0 covers down, blocked-by-policy and never-probed; the reason is in the
    // API (lastStatus / lastErrorCode), not in a Prometheus label.
    up.push({ labels, value: e.lastStatus === "up" ? 1 : 0 });
    if (e.lastProbeAt) probeAge.push({ labels, value: Math.max(0, Math.round((now - e.lastProbeAt.getTime()) / 1000)) });
    if (typeof e.lastLatencyMs === "number") latency.push({ labels, value: e.lastLatencyMs });
  }

  blocks.push(
    renderMetric(
      "rackmap_inference_endpoint_up",
      "Whether an inference endpoint answered its last metrics probe. 0 covers down, refused by the outbound policy, and never probed.",
      "gauge",
      up,
    ),
  );
  blocks.push(
    renderMetric("rackmap_inference_endpoint_probe_age_seconds", "Seconds since an inference endpoint was last probed. Absent until the first probe.", "gauge", probeAge),
  );
  blocks.push(renderMetric("rackmap_inference_endpoint_latency_ms", "Round-trip latency of the last successful probe, milliseconds.", "gauge", latency));
  blocks.push(renderMetric("rackmap_inference_queue_depth", "Requests waiting for a slot on the engine, from the last successful probe.", "gauge", seriesFor((s) => s.queueDepth)));
  blocks.push(
    renderMetric(
      "rackmap_inference_kv_cache_utilization_percent",
      "KV / prompt-cache utilisation percent. Near 100 means the engine is queueing or evicting — the memory-side saturation signal.",
      "gauge",
      seriesFor((s) => s.kvCacheUtilPct),
    ),
  );
  blocks.push(
    renderMetric(
      "rackmap_inference_tokens_per_second",
      "Tokens per second from vendor token counters between two probes. Absent until the second probe, and after a backend restart.",
      "gauge",
      seriesFor((s) => s.tokensPerSec),
    ),
  );
  blocks.push(
    renderMetric(
      "rackmap_inference_time_to_first_token_ms",
      "Time to first token, milliseconds: the backend's instantaneous gauge when it has one, otherwise the mean of its histogram or summary.",
      "gauge",
      seriesFor((s) => s.timeToFirstTokenMs),
    ),
  );
  blocks.push(renderMetric("rackmap_inference_running_requests", "Requests currently in flight on the engine.", "gauge", seriesFor((s) => s.runningRequests)));
  blocks.push(renderMetric("rackmap_inference_waiting_requests", "Requests queued and waiting on the engine.", "gauge", seriesFor((s) => s.waitingRequests)));
  blocks.push(renderMetric("rackmap_inference_models", "Models the endpoint reported, from its metrics text or /v1/models.", "gauge", seriesFor((s) => s.modelCount)));
  blocks.push(
    renderMetric(
      "rackmap_inference_tokens_total",
      "Cumulative token counters as reported by the backend at its last probe. Resets when the backend restarts.",
      "counter",
      [
        ...seriesFor((s) => s.promptTokens, () => ({ type: "prompt" })),
        ...seriesFor((s) => s.generatedTokens, () => ({ type: "generated" })),
      ],
    ),
  );

  return blocks;
}
