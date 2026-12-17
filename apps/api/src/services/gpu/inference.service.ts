/**
 * Inference endpoint probing (vLLM, Ollama, llama.cpp).
 *
 * RackMap is agentless for hosts, and it stays agentless for the inference
 * layer too: an operator who runs vLLM does not install anything for RackMap —
 * vLLM already exposes /metrics. Reading it over HTTP is the least invasive way
 * to know whether the GPUs are actually carrying tokens.
 *
 * Every request goes through lib/outbound-http.ts (rule `metrics`): the URL is
 * resolved HERE, every resolved address is checked, the socket is pinned to the
 * checked address (so DNS rebinding cannot swap in 169.254.169.254 after the
 * check), redirects are never followed, and the body is capped at
 * INFERENCE_MAX_RESPONSE_BYTES. There is no raw socket anywhere in this file.
 *
 * The four series the roadmap names, and where each backend keeps them:
 *
 *   queue depth          vLLM   vllm:num_requests_waiting (gauge)
 *                        llama  llama_server_queue_size (gauge)
 *                        Ollama — (no queue metric; left null)
 *   KV-cache utilisation vLLM   vllm:gpu_cache_usage_perc /
 *                              vllm:kv_cache_usage_perc (gauge, 0-1)
 *                        llama  llama_kv_cache_utilization (gauge, already %)
 *   tokens/sec           all    counter deltas between probes:
 *                                vllm:prompt_tokens_total +
 *                                vllm:generation_tokens_total
 *                                llama_tokens_total, ollama_tokens_total{}
 *   time-to-first-token  vLLM   vllm:time_to_first_token_seconds_histogram
 *                        llama  llama:time_to_first_token_seconds (summary)
 *                        Ollama ollama_request_time_seconds / per-request
 *                              gauges are absent, so null
 *
 * A series that is missing stays null. vLLM renamed
 * gpu_cache_usage_perc → kv_cache_usage_perc in v0.6, so both names are read;
 * that kind of drift is why the mapping is data-driven rather than inline.
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { decryptSecret } from "../../lib/crypto.js";
import { OutboundBlockedError, OutboundNetworkError, getBounded } from "../../lib/outbound-http.js";
import { counterRate, histogramMean, parseProm, samplesOf, sumOf, type PromSample } from "../../lib/prom-text.js";
import type { InferenceBackend, InferenceEndpointDto, InferenceMetrics, InferenceProbeResult } from "@inv/shared";

/** Counter snapshot persistence shape (`InferenceMetrics.counters`). */
type CounterSnapshot = InferenceMetrics["counters"];

interface BackendSpec {
  /** Metric names, newest vendor spelling first. */
  queue: string[];
  waiting: string[];
  running: string[];
  kvCache: { name: string; fraction: boolean }[];
  ttft: string[];
  promptTokens: string[];
  generatedTokens: string[];
  anySeries: string[];
}

const BACKENDS: Record<Exclude<InferenceBackend, "unknown">, BackendSpec> = {
  vllm: {
    queue: ["vllm:num_requests_waiting", "vllm_waiting_requests"],
    waiting: ["vllm:num_requests_waiting", "vllm:num_requests_waiting_by_model_name"],
    running: ["vllm:num_requests_running"],
    kvCache: [
      // vLLM ≥0.6 renamed the gauge; the older name still ships on 0.4/0.5.
      { name: "vllm:kv_cache_usage_perc", fraction: true },
      { name: "vllm:gpu_cache_usage_perc", fraction: true },
      { name: "vllm:num_gpu_blocks_pending", fraction: false },
    ],
    ttft: ["vllm:time_to_first_token_seconds", "vllm:time_to_first_token_seconds_histogram"],
    promptTokens: ["vllm:prompt_tokens_total", "vllm:prompt_tokens"],
    // Real vLLM names both prompt and generation counters `_total`.
    generatedTokens: ["vllm:generation_tokens_total", "vllm:generation_tokens"],
    anySeries: ["vllm:num_requests_running", "vllm:prompt_tokens_total", "vllm:request_success_total"],
  },
  ollama: {
    // Ollama's /_/metrics exposes request and token counters, not a queue.
    queue: ["ollama:queue_length", "ollama_queue_length"],
    waiting: [],
    running: ["ollama:requests_active", "ollama_requests_active"],
    kvCache: [{ name: "ollama:vgpu_layers_in_vram_percent", fraction: false }],
    ttft: ["ollama:request_time_seconds", "ollama_request_time_seconds", "ollama:time_to_first_token_seconds"],
    promptTokens: ["ollama:prompt_eval_count_total", "ollama:eval_count_total"],
    generatedTokens: ["ollama:generation_eval_count_total", "ollama:eval_count_total"],
    anySeries: ["ollama:prompt_eval_count_total", "ollama_tokens_total", "ollama:requests_active", "ollama_app_uptime_seconds"],
  },
  "llama.cpp": {
    // llama.cpp's OpenAI server (- --metrics). Names gained the "llama:" prefix
    // in b4570; the older bare names are still what most images ship.
    queue: ["llama_server_queue_size", "llama_server_queue"],
    waiting: [],
    running: ["llama_server_active_requests", "llama_server_processing_slots", "llama_server_processing"],
    kvCache: [
      { name: "llama_kv_cache_utilization", fraction: false },
      { name: "llama:kv_cache_usage_perc", fraction: true },
    ],
    ttft: ["llama:time_to_first_token_seconds", "llama_decode_time_to_first_token", "llama_ms_to_first_token"],
    promptTokens: ["llama_prompt_tokens_total", "llama:n_prompt_tokens"],
    generatedTokens: ["llama_tokens_total", "llama_generation_tokens_total", "llama:n_gen_tokens"],
    anySeries: ["llama_tokens_total", "llama_prompt_tokens_total", "llama_server_bogsessions", "llama:http_requests_total"],
  },
};

/** Metrics every supported backend is expected to have at least one of. */
const BACKEND_ORDER: Exclude<InferenceBackend, "unknown">[] = ["vllm", "llama.cpp", "ollama"];

/**
 * Which backend produced this body? Detected from the metric names rather than
 * trusted from configuration, so an endpoint the operator filed under the wrong
 * backend still yields correct numbers. Ambiguity is resolved by counting hits.
 */
export function detectBackend(samples: PromSample[]): InferenceBackend {
  const names = new Set(samples.map((s) => s.name));
  let best: InferenceBackend = "unknown";
  let bestHits = 0;
  for (const backend of BACKEND_ORDER) {
    const hits = BACKENDS[backend].anySeries.filter((n) => names.has(n) || names.has(`${n}_total`) || names.has(`${n}_count`)).length;
    if (hits > bestHits) {
      bestHits = hits;
      best = backend;
    }
  }
  if (bestHits > 0) return best;
  // Every supported server namespaces its metric names, so a release that renamed
  // its families (vLLM and llama.cpp have both done this) is still identifiable
  // — and mislabelling the backend would apply the wrong unit conventions.
  for (const [prefix, backend] of [["vllm:", "vllm"], ["ollama:", "ollama"], ["ollama_", "ollama"], ["llama:", "llama.cpp"], ["llama_", "llama.cpp"]] as const) {
    if (samples.some((s) => s.name.startsWith(prefix))) return backend;
  }
  // A /metrics endpoint that answers but holds none of our series: still an
  // OpenAI-compatible server as far as the operator is concerned.
  return "unknown";
}

function firstGauge(samples: PromSample[], names: string[]): number | null {
  for (const name of names) {
    // Bucket and quantile series carry the same name as their histogram/summary.
    // Summing them would multiply the answer by the number of buckets, so they
    // are excluded here and read through `histogramMean` instead.
    const hits = samplesOf(samples, name).filter(
      (s) => Number.isFinite(s.value) && !("le" in s.labels) && !("quantile" in s.labels),
    );
    if (hits.length === 0) continue;
    // A per-model gauge must be summed, not first-picked: with
    // `--served-model-name` set twice, "first" would silently drop one model.
    if (hits.length > 1 || Object.keys(hits[0]!.labels).some((l) => l === "model_name" || l === "model")) {
      const sum = sumOf(samples, name);
      if (sum !== null) return sum;
    }
    return hits[0]!.value;
  }
  return null;
}

/**
 * Mean of a `<base>` summary/histogram, trying the vendor's suffix variants.
 *
 * Returns WHICH name produced the value, because the unit has to be read off the
 * metric that actually answered: a candidate list mixing `…_seconds` with an
 * `ms_to_…` alternative would otherwise take the seconds figure and label it
 * milliseconds (a 1000× error in the direction that looks like a fast server).
 */
function firstHistogramMean(samples: PromSample[], names: string[]): { value: number; name: string } | null {
  const suffixes = ["_sum", "_bucket", ""];
  for (const name of names) {
    for (const suffix of suffixes) {
      const base = suffix ? name.replace(new RegExp(`${suffix}$`), "") : name;
      const mean = histogramMean(samples, base);
      if (mean !== null) return { value: mean, name };
    }
    // Some builds publish a plain gauge instead of a histogram.
    const gauge = firstGauge(samples, [name]);
    if (gauge !== null) return { value: gauge, name };
  }
  return null;
}

/** Sum of all matching counters, across models and label sets. */
function firstCounter(samples: PromSample[], names: string[]): number | null {
  for (const name of names) {
    const total = sumOf(samples, name);
    if (total !== null) return total;
  }
  return null;
}

const PER_SECOND_SUFFIX = /_(seconds|s)$/;

/**
 * Turns one scraped body into the four numbers the UI and the alert want.
 *
 * `previousCounters` + `intervalSeconds` produce tokens/sec; without a previous
 * probe the rate is simply null (there is nothing to difference against) — this
 * is why the first probe of a healthy endpoint reports tokensPerSec: null and
 * that is not an error.
 *
 * Vendor fractions (0-1) are converted to percent; a value already >1 is taken
 * as a percent so a backend that changes units mid-upgrade cannot report 9000%.
 */
export function extractInferenceMetrics(body: string, opts: { previousCounters?: CounterSnapshot | null; intervalSeconds?: number; backendHint?: InferenceBackend } = {}): {
  metrics: InferenceMetrics;
  backend: InferenceBackend;
  skipped: number;
} {
  const parsed = parseProm(body);
  const detected = detectBackend(parsed.samples);
  const backend: InferenceBackend = detected !== "unknown" ? detected : opts.backendHint ?? "unknown";
  const spec = backend === "unknown" ? null : BACKENDS[backend];

  // `unknown` still gets what it can: the metric names below are common enough
  // across the three backends that a probe with no recognized family can yield
  // real numbers rather than nothing.
  const queueNames = spec?.queue ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].queue);
  const waitingNames = spec?.waiting ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].waiting);
  const runningNames = spec?.running ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].running);
  const kvSpec = spec?.kvCache ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].kvCache);
  const ttftNames = spec?.ttft ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].ttft);
  const promptNames = spec?.promptTokens ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].promptTokens);
  const genNames = spec?.generatedTokens ?? BACKEND_ORDER.flatMap((b) => BACKENDS[b].generatedTokens);

  let kvCacheUtilPct: number | null = null;
  for (const entry of kvSpec) {
    const raw = firstGauge(parsed.samples, [entry.name]);
    if (raw === null) continue;
    if (entry.fraction) {
      // 0-1 gauge. A value >1 means this build already reports percent.
      kvCacheUtilPct = raw <= 1.0001 ? Math.round(raw * 10_000) / 100 : Math.min(100, Math.max(0, raw));
    } else {
      kvCacheUtilPct = Math.min(100, Math.max(0, raw));
    }
    break;
  }

  const waiting = firstGauge(parsed.samples, waitingNames);
  const promptTokens = firstCounter(parsed.samples, promptNames);
  const generatedTokens = firstCounter(parsed.samples, genNames);

  // Tokens/sec from counter deltas. Generation tokens are the user-visible
  // throughput; prompt tokens are added because a prefill-heavy endpoint is
  // doing that work on the same GPUs.
  const totalNow = promptTokens === null && generatedTokens === null ? null : (promptTokens ?? 0) + (generatedTokens ?? 0);
  const prev = opts.previousCounters ?? [];
  const prevTotal = prev
    .filter((c) => promptNames.includes(c.name) || genNames.includes(c.name))
    .reduce((acc, c) => acc + (Number.isFinite(c.value) ? c.value : 0), 0);
  const hasPrev = prev.some((c) => promptNames.includes(c.name) || genNames.includes(c.name));
  const rate = counterRate(prevTotal, totalNow, opts.intervalSeconds ?? 0);
  const tokensPerSec = rate === null ? null : round(rate, 3);

  // Time-to-first-token: vLLM and llama.cpp publish it in SECONDS; convert to ms
  // for the UI. A metric without a seconds suffix is already ms.
  const ttft = firstHistogramMean(parsed.samples, ttftNames);
  let ttftMs: number | null = null;
  if (ttft !== null) {
    const unitIsSeconds = PER_SECOND_SUFFIX.test(ttft.name) || /_seconds$/.test(ttft.name);
    const looksLikeMs = /_ms$|ms_to_/.test(ttft.name);
    ttftMs = looksLikeMs ? ttft.value : unitIsSeconds ? ttft.value * 1000 : ttft.value;
    ttftMs = round(ttftMs, 2);
  }

  const models = [...new Set(parsed.samples.map((s) => s.labels.model_name ?? s.labels.model).filter((m): m is string => !!m))].slice(0, 32);

  const counters: CounterSnapshot = parsed.samples
    .filter((s) => promptNames.includes(s.name) || genNames.includes(s.name))
    .filter((s) => Number.isFinite(s.value))
    .slice(0, 64)
    .map((s) => ({ name: s.name, labels: canonicalLabels(s.labels), value: s.value }));

  return {
    metrics: {
      backend,
      queueDepth: firstGauge(parsed.samples, queueNames),
      kvCacheUtilPct,
      tokensPerSec,
      timeToFirstTokenMs: ttftMs,
      runningRequests: firstGauge(parsed.samples, runningNames),
      waitingRequests: waiting,
      models,
      counters,
    },
    backend,
    skipped: parsed.skipped,
  };
}

/** Label set → a stable string, so snapshots can be compared across probes. */
function canonicalLabels(labels: Record<string, string>): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(",")
    .slice(0, 512);
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * `GET /v1/models` for the model list. The body is untrusted remote JSON, so it
 * is parsed inside a try and every element is re-validated; a server that
 * returns something else simply contributes no model names.
 */
export function parseModelsBody(body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const data = (parsed as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const names: string[] = [];
  for (const item of data.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const id = (item as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0 && id.length <= 300) names.push(id);
  }
  return [...new Set(names)];
}

/** Joins base + path without letting an operator's path escape the origin. */
export function joinUrl(base: string, path: string): string {
  const trimmed = path.startsWith("/") ? path : `/${path}`;
  const u = new URL(base);
  // Only the path from the endpoint URL is kept; a query in the base would be
  // a place to hide a token, and none of these endpoints need one.
  u.pathname = trimmed;
  u.search = "";
  u.hash = "";
  return u.toString();
}

async function decryptToken(enc: string | null): Promise<string | null> {
  if (!enc) return null;
  const plain = decryptSecret(enc);
  return plain && plain.length > 0 ? plain : null;
}

/** Probe one endpoint (already-loaded row). Never throws: failures are data. */
export async function probeEndpointRow(row: {
  id: number;
  url: string;
  metricsPath: string;
  modelsPath: string | null;
  backend: string;
  authTokenEnc: string | null;
  lastCounters: unknown;
  lastProbeAt: Date | null;
}): Promise<InferenceProbeResult> {
  const started = Date.now();
  const token = await decryptToken(row.authTokenEnc);
  const headers: Record<string, string> = { accept: "text/plain, application/openmetrics-text; version=1.0.0;q=0.9" };
  if (token) headers.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;

  const fail = (status: "down" | "blocked", errorCode: string, policyMessage: string | null): InferenceProbeResult => ({
    endpointId: row.id,
    status,
    errorCode,
    latencyMs: Date.now() - started,
    metrics: null,
    policyMessage,
  });

  let response;
  try {
    response = await getBounded(joinUrl(row.url, row.metricsPath), {
      rule: "metrics",
      headers,
      timeoutMs: env.INFERENCE_PROBE_TIMEOUT_MS,
      maxResponseBytes: env.INFERENCE_MAX_RESPONSE_BYTES,
    });
  } catch (err) {
    if (err instanceof OutboundBlockedError) return fail("blocked", err.code, err.message);
    if (err instanceof OutboundNetworkError) return fail("down", err.code, null);
    return fail("down", "PROBE_FAILED", null);
  }

  if (response.status >= 300 && response.status < 400) return fail("down", "REDIRECT_REFUSED", null);
  if (response.status < 200 || response.status >= 300) return fail("down", `HTTP_${response.status}`, null);

  const previous = Array.isArray(row.lastCounters) ? (row.lastCounters as CounterSnapshot) : [];
  const intervalSeconds = row.lastProbeAt ? (started - row.lastProbeAt.getTime()) / 1000 : 0;
  const { metrics, backend } = extractInferenceMetrics(response.body, {
    previousCounters: previous,
    intervalSeconds,
    backendHint: (row.backend as InferenceBackend) ?? "unknown",
  });

  // Model list, best effort: prefer the endpoint's own /v1/models when it is on
  // the same origin and the backend claims to be OpenAI-compatible.
  if (row.modelsPath && metrics.models.length === 0) {
    try {
      const models = await getBounded(joinUrl(row.url, row.modelsPath), {
        rule: "metrics",
        headers,
        timeoutMs: env.INFERENCE_PROBE_TIMEOUT_MS,
        maxResponseBytes: 262_144,
      });
      if (models.status >= 200 && models.status < 300) metrics.models = parseModelsBody(models.body);
    } catch {
      // A missing model list must not fail an otherwise good probe.
    }
  }
  if (metrics.models.length === 0 && !row.modelsPath && backend !== "ollama") {
    // The default for vLLM/llama.cpp is that /v1/models sits on the same origin.
    try {
      const models = await getBounded(joinUrl(row.url, "/v1/models"), {
        rule: "metrics",
        headers,
        timeoutMs: env.INFERENCE_PROBE_TIMEOUT_MS,
        maxResponseBytes: 262_144,
      });
      if (models.status >= 200 && models.status < 300) metrics.models = parseModelsBody(models.body);
    } catch {
      /* same: best effort */
    }
  }

  return {
    endpointId: row.id,
    status: "up",
    errorCode: null,
    latencyMs: Date.now() - started,
    metrics,
    policyMessage: null,
  };
}

type EndpointRow = Awaited<ReturnType<typeof loadEndpoint>>;

async function loadEndpoint(id: number) {
  return prisma.inferenceEndpoint.findFirst({ where: { id, deletedAt: null } });
}

/**
 * Probes an endpoint and persists the result: the denormalized last-probe
 * columns, the counter snapshot for the next round's rate maths, and one
 * InferenceSample row for the trend. Called by the scheduler and by
 * POST /gpu/endpoints/:id/probe.
 */
export async function probeAndRecord(id: number): Promise<InferenceProbeResult> {
  const row = await loadEndpoint(id);
  if (!row) throw new Error(`Inference endpoint ${id} not found`);
  const result = await probeEndpointRow(row);

  await prisma.$transaction([
    prisma.inferenceEndpoint.update({
      where: { id },
      data: {
        lastStatus: result.status,
        lastErrorCode: result.errorCode,
        lastProbeAt: new Date(),
        lastLatencyMs: result.latencyMs,
        lastMetrics: (result.metrics ?? undefined) as object | undefined,
        lastCounters: (result.metrics?.counters as object | undefined) ?? undefined,
        // Adoption: a probe that recognizes a better backend than the operator
        // configured updates the row, so the label contract stays truthful.
        ...(result.metrics && result.metrics.backend !== "unknown" && row.backend === "unknown" ? { backend: result.metrics.backend } : {}),
      },
    }),
    ...(result.metrics
      ? [
          prisma.inferenceSample.create({
            data: {
              endpointId: id,
              backend: result.metrics.backend,
              queueDepth: result.metrics.queueDepth,
              kvCacheUtilPct: result.metrics.kvCacheUtilPct,
              tokensPerSec: result.metrics.tokensPerSec,
              timeToFirstTokenMs: result.metrics.timeToFirstTokenMs,
              runningRequests: result.metrics.runningRequests,
              waitingRequests: result.metrics.waitingRequests,
              promptTokens: counterSum(result.metrics.counters, "prompt"),
              generatedTokens: counterSum(result.metrics.counters, "generation"),
              modelCount: result.metrics.models.length,
            },
          }),
        ]
      : []),
  ]);

  return result;
}

function counterSum(counters: CounterSnapshot | undefined, which: "prompt" | "generation"): number | null {
  if (!counters) return null;
  const needle = which === "prompt" ? "prompt" : "generation";
  let total: number | null = null;
  for (const c of counters) {
    if (!c.name.includes(needle) && !(which === "generation" && /eval_count/.test(c.name))) continue;
    total = (total ?? 0) + c.value;
  }
  return total;
}

/** Every enabled endpoint, probed `concurrency` at a time. Failures are silent. */
export async function probeAllEndpoints(concurrency = 4): Promise<{ total: number; up: number; down: number; blocked: number }> {
  const rows = await prisma.inferenceEndpoint.findMany({
    where: { deletedAt: null, enabled: true },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  let up = 0;
  let down = 0;
  let blocked = 0;
  for (let i = 0; i < rows.length; i += concurrency) {
    const batch = rows.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map((r) =>
        probeAndRecord(r.id).catch((err: Error) => {
          console.error(`[inference] probe of endpoint ${r.id} failed:`, err.message);
          return null;
        }),
      ),
    );
    for (const res of results) {
      if (!res) continue;
      if (res.status === "up") up++;
      else if (res.status === "blocked") blocked++;
      else down++;
    }
  }
  return { total: rows.length, up, down, blocked };
}

/** Prunes inference history alongside GPU samples. */
export async function pruneInferenceSamples(): Promise<number> {
  const cutoff = new Date(Date.now() - env.INFERENCE_SAMPLE_RETENTION_DAYS * 86_400_000);
  const res = await prisma.inferenceSample.deleteMany({ where: { probedAt: { lt: cutoff } } });
  return res.count;
}

/** Row → DTO. The token is never included; only whether one is set. */
export function toEndpointDto(row: {
  id: number;
  name: string;
  url: string;
  metricsPath: string;
  modelsPath: string | null;
  backend: string;
  serverId: number | null;
  gpuTypeId: number | null;
  enabled: boolean;
  authTokenEnc: string | null;
  lastStatus: string;
  lastErrorCode: string | null;
  lastProbeAt: Date | null;
  lastLatencyMs: number | null;
  lastMetrics: unknown;
  createdAt: Date;
  updatedAt: Date;
  server?: { hostname: string | null } | null;
  gpuType?: { name: string } | null;
}): InferenceEndpointDto {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    metricsPath: row.metricsPath,
    modelsPath: row.modelsPath,
    backend: (["vllm", "ollama", "llama.cpp"] as const).includes(row.backend as "vllm") ? (row.backend as InferenceBackend) : "unknown",
    serverId: row.serverId,
    serverHostname: row.server?.hostname ?? null,
    gpuTypeId: row.gpuTypeId,
    gpuTypeName: row.gpuType?.name ?? null,
    enabled: row.enabled,
    hasAuthToken: !!row.authTokenEnc,
    lastStatus: (["up", "down", "blocked", "unknown"] as const).includes(row.lastStatus as "up") ? (row.lastStatus as InferenceEndpointDto["lastStatus"]) : "unknown",
    lastErrorCode: row.lastErrorCode,
    lastProbeAt: row.lastProbeAt?.toISOString() ?? null,
    lastLatencyMs: row.lastLatencyMs,
    lastMetrics: (row.lastMetrics as InferenceMetrics | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export { BACKENDS as INFERENCE_BACKEND_SERIES };
