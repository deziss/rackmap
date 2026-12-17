import { describe, it, expect } from "vitest";
import {
  detectBackend,
  extractInferenceMetrics,
  joinUrl,
  parseModelsBody,
} from "../services/gpu/inference.service.js";
import { counterRate, histogramMean, parseProm, samplesOf, scalarOf, sumOf } from "../lib/prom-text.js";

/**
 * Prometheus text-format parsing and the four numbers the roadmap names:
 * queue depth, KV-cache utilisation, tokens/sec and time-to-first-token.
 *
 * Fixtures are real `# TYPE` exposition bodies in the shape vLLM, Ollama and
 * llama.cpp actually print. Every backend is exercised with its series MISSING
 * and with `NaN` / `+Inf` values, because an endpoint that has served nothing
 * yet reports exactly those, and RackMap must say "unknown", not "0 ms TTFT".
 */

const VLLM = `# HELP vllm:num_requests_running Number of requests currently running on GPU.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{model_name="meta-llama/Llama-3.1-8B-Instruct"} 3.0
# HELP vllm:num_requests_waiting Number of requests waiting to be processed.
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{model_name="meta-llama/Llama-3.1-8B-Instruct"} 7.0
# HELP vllm:kv_cache_usage_perc KV-cache usage. 1 means 100 percent usage.
# TYPE vllm:kv_cache_usage_perc gauge
vllm:kv_cache_usage_perc{model_name="meta-llama/Llama-3.1-8B-Instruct"} 0.82
# HELP vllm:prompt_tokens_total Number of prompt tokens processed.
# TYPE vllm:prompt_tokens_total counter
vllm:prompt_tokens_total{model_name="meta-llama/Llama-3.1-8B-Instruct"} 12000.0
# HELP vllm:generation_tokens_total Number of generation tokens processed.
# TYPE vllm:generation_tokens_total counter
vllm:generation_tokens_total{model_name="meta-llama/Llama-3.1-8B-Instruct"} 48000.0
# HELP vllm:time_to_first_token_seconds Histogram of time to first token.
# TYPE vllm:time_to_first_token_seconds histogram
vllm:time_to_first_token_seconds_bucket{le="0.001"} 0.0
vllm:time_to_first_token_seconds_bucket{le="0.005"} 4.0
vllm:time_to_first_token_seconds_bucket{le="+Inf"} 20.0
vllm:time_to_first_token_seconds_sum 6.4
vllm:time_to_first_token_seconds_count 20.0
`;

const VLLM_OLD = VLLM.replace("vllm:kv_cache_usage_perc", "vllm:gpu_cache_usage_perc");

const OLLAMA = `# HELP ollama:requests_active Number of active requests
# TYPE ollama:requests_active gauge
ollama:requests_active 2
# TYPE ollama:prompt_eval_count_total counter
ollama:prompt_eval_count_total 5000
# TYPE ollama:generation_eval_count_total counter
ollama:generation_eval_count_total 15000
# TYPE ollama:request_time_seconds summary
ollama:request_time_seconds_sum 44.0
ollama:request_time_seconds_count 8
# TYPE ollama:vgpu_layers_in_vram_percent gauge
ollama:vgpu_layers_in_vram_percent 62
`;

const LLAMACPP = `# TYPE llama_server_queue_size gauge
llama_server_queue_size 4
# TYPE llama_server_active_requests gauge
llama_server_active_requests 1
# TYPE llama_kv_cache_utilization gauge
llama_kv_cache_utilization 47.5
# TYPE llama_prompt_tokens_total counter
llama_prompt_tokens_total 900
# TYPE llama_tokens_total counter
llama_tokens_total 3100
# TYPE llama:time_to_first_token_seconds histogram
llama:time_to_first_token_seconds_sum 1.2
llama:time_to_first_token_seconds_count 6
`;

describe("parseProm — the text exposition format", () => {
  it("reads samples, labels, and HELP/TYPE comments", () => {
    const { samples, skipped, sawEof } = parseProm(VLLM);
    expect(skipped).toBe(0);
    expect(sawEof).toBe(true);
    expect(scalarOf(samples, "vllm:num_requests_running")).toBe(3);
    expect(scalarOf(samples, "vllm:num_requests_waiting")).toBe(7);
    expect(samplesOf(samples, "vllm:num_requests_running")[0]!.labels.model_name).toBe("meta-llama/Llama-3.1-8B-Instruct");
  });

  it("sums across label combinations", () => {
    const { samples } = parseProm(`a_total{model="x"} 10\na_total{model="y"} 25\n`);
    expect(sumOf(samples, "a_total")).toBe(35);
  });

  it("keeps NaN and +Inf as non-finite values rather than 0", () => {
    const { samples } = parseProm(`g NaN\np +Inf\nm -Inf\nz 1\n`);
    const by = Object.fromEntries(samples.map((s) => [s.name, s.value]));
    expect(Number.isNaN(by.g)).toBe(true);
    expect(by.p).toBe(Number.POSITIVE_INFINITY);
    expect(by.m).toBe(Number.NEGATIVE_INFINITY);
    expect(by.z).toBe(1);
    // Sums and scalars ignore them instead of poisoning the result.
    expect(sumOf(samples, "g")).toBeNull();
  });

  it("drops garbage lines while keeping the good ones", () => {
    const { samples, skipped } = parseProm(`good 1\nthis is not a metric\ngood{a="b"} 2\ngood{broken 3\n<html>500</html>\ngood{ unparsed } 4\n`);
    expect(samples.map((s) => s.value)).toEqual([1, 2]);
    expect(samples[1]!.labels).toEqual({ a: "b" });
    expect(skipped).toBeGreaterThan(0);
  });

  it("accepts a trailing timestamp and scientific notation", () => {
    const { samples } = parseProm(`m 1.5e3 1699999999000\nn{a="b"} 0.5 1\n`);
    expect(samples[0]!.value).toBe(1500);
    expect(samples[1]!.value).toBe(0.5);
  });

  it("unescapes label values", () => {
    const { samples } = parseProm(`m{path="a\\"b",other="x\\ny"} 1\n`);
    expect(samples[0]!.labels.path).toBe('a"b');
    expect(samples[0]!.labels.other).toBe("x\ny");
  });

  /** A hostile or broken endpoint must not be able to allocate unboundedly. */
  it("caps a gigantic body instead of parsing it all", () => {
    const body = Array.from({ length: 25_000 }, (_, i) => `m{i="${i}"} 1`).join("\n");
    const res = parseProm(body);
    expect(res.sawEof).toBe(false);
    expect(res.samples.length).toBeLessThan(25_000);
  });

  it("computes a histogram mean from _sum and _count only", () => {
    const { samples } = parseProm(VLLM);
    // 6.4s over 20 observations = 320 ms.
    expect(histogramMean(samples, "vllm:time_to_first_token_seconds")).toBeCloseTo(0.32, 6);
  });

  it("refuses to report a mean when nothing has been observed", () => {
    const { samples } = parseProm(`x_sum 0\nx_count 0\n`);
    expect(histogramMean(samples, "x")).toBeNull();
  });

  it("refuses buckets-only series (no _sum/_count)", () => {
    const { samples } = parseProm(`x_bucket{le="1"} 3\nx_bucket{le="+Inf"} 5\n`);
    expect(histogramMean(samples, "x")).toBeNull();
  });
});

describe("counterRate", () => {
  it("divides the delta by the interval", () => {
    expect(counterRate(100, 300, 10)).toBe(20);
  });
  /**
   * A counter that went backwards means the server restarted. Reporting a
   * negative throughput would be worse than reporting none at all.
   */
  it("returns null on a counter reset rather than a negative rate", () => {
    expect(counterRate(300, 100, 10)).toBeNull();
  });
  it("returns null without both sides or a real interval", () => {
    expect(counterRate(null, 10, 10)).toBeNull();
    expect(counterRate(10, null, 10)).toBeNull();
    expect(counterRate(10, 20, 0)).toBeNull();
    expect(counterRate(10, 20, NaN)).toBeNull();
    expect(counterRate(10, Number.NaN, 10)).toBeNull();
  });
  it("reports 0 for a truly idle interval (not null)", () => {
    expect(counterRate(100, 100, 10)).toBe(0);
  });
});

describe("detectBackend", () => {
  it("identifies each vendor from its own series", () => {
    expect(detectBackend(parseProm(VLLM).samples)).toBe("vllm");
    expect(detectBackend(parseProm(OLLAMA).samples)).toBe("ollama");
    expect(detectBackend(parseProm(LLAMACPP).samples)).toBe("llama.cpp");
  });

  it("says unknown for a body with none of the known families", () => {
    expect(detectBackend(parseProm(`process_cpu_seconds_total 12\nhttp_requests_total 3\n`).samples)).toBe("unknown");
  });

  it("says unknown for an empty or garbage body", () => {
    expect(detectBackend([])).toBe("unknown");
    expect(detectBackend(parseProm("<html><body>502 Bad Gateway</body></html>").samples)).toBe("unknown");
  });
});

describe("extractInferenceMetrics — vLLM", () => {
  it("extracts all four roadmap series", () => {
    const { metrics, backend } = extractInferenceMetrics(VLLM);
    expect(backend).toBe("vllm");
    expect(metrics.queueDepth).toBe(7);
    // vLLM's gauge is a 0-1 fraction; the UI contract is percent.
    expect(metrics.kvCacheUtilPct).toBe(82);
    expect(metrics.timeToFirstTokenMs).toBeCloseTo(320, 1);
    expect(metrics.runningRequests).toBe(3);
    expect(metrics.waitingRequests).toBe(7);
    expect(metrics.models).toEqual(["meta-llama/Llama-3.1-8B-Instruct"]);
  });

  it("derives tokens/sec from the sum of prompt and generation counters", () => {
    const prev = extractInferenceMetrics(VLLM).metrics.counters;
    const later = VLLM.replace("vllm:prompt_tokens_total{model_name=\"meta-llama/Llama-3.1-8B-Instruct\"} 12000.0", "vllm:prompt_tokens_total{model_name=\"meta-llama/Llama-3.1-8B-Instruct\"} 13000.0")
      .replace("48000.0", "51600.0");
    const { metrics } = extractInferenceMetrics(later, { previousCounters: prev, intervalSeconds: 60 });
    // (13000 + 51600) - (12000 + 48000) = 4600 tokens in 60 s.
    expect(metrics.tokensPerSec).toBeCloseTo(4600 / 60, 2);
  });

  it("reports no tokens/sec on the first probe, since there is nothing to difference", () => {
    expect(extractInferenceMetrics(VLLM).metrics.tokensPerSec).toBeNull();
  });

  it("reports no tokens/sec across a vLLM restart instead of a negative number", () => {
    const prev = extractInferenceMetrics(VLLM).metrics.counters;
    const restarted = VLLM.replace("12000.0", "5.0").replace("48000.0", "9.0");
    expect(extractInferenceMetrics(restarted, { previousCounters: prev, intervalSeconds: 60 }).metrics.tokensPerSec).toBeNull();
  });

  it("reads the pre-0.6 KV-cache gauge name", () => {
    expect(extractInferenceMetrics(VLLM_OLD).metrics.kvCacheUtilPct).toBe(82);
  });

  /** A brand-new vLLM has counters at 0 and NaN gauges; none of that is a reading. */
  it("handles NaN gauges and every series missing", () => {
    const nan = `vllm:num_requests_running 0
vllm:num_requests_waiting NaN
vllm:kv_cache_usage_perc NaN
vllm:prompt_tokens_total 0
vllm:generation_tokens_total 0
`;
    const { metrics } = extractInferenceMetrics(nan);
    expect(metrics.backend).toBe("vllm");
    expect(metrics.waitingRequests).toBeNull();
    expect(metrics.kvCacheUtilPct).toBeNull();
    expect(metrics.timeToFirstTokenMs).toBeNull();
    expect(metrics.queueDepth).toBeNull();
    expect(metrics.runningRequests).toBe(0);
  });

  it("returns all-null metrics for an empty body", () => {
    const { metrics, backend, skipped } = extractInferenceMetrics("");
    expect(backend).toBe("unknown");
    expect(skipped).toBe(0);
    expect(metrics.queueDepth).toBeNull();
    expect(metrics.kvCacheUtilPct).toBeNull();
    expect(metrics.tokensPerSec).toBeNull();
    expect(metrics.timeToFirstTokenMs).toBeNull();
    expect(metrics.models).toEqual([]);
  });

  it("does not treat +Inf histogram buckets as a measurement", () => {
    const body = `vllm:time_to_first_token_seconds_bucket{le="+Inf"} +Inf
vllm:time_to_first_token_seconds_sum NaN
vllm:time_to_first_token_seconds_count NaN
vllm:num_requests_running 1`;
    expect(extractInferenceMetrics(body).metrics.timeToFirstTokenMs).toBeNull();
  });

  it("sums queue depth across two served models rather than picking one", () => {
    const twoModels = `vllm:num_requests_running{model_name="a"} 1
vllm:num_requests_waiting{model_name="a"} 2
vllm:num_requests_waiting{model_name="b"} 5
vllm:kv_cache_usage_perc{model_name="a"} 0.5
vllm:kv_cache_usage_perc{model_name="b"} 0.5`;
    const { metrics } = extractInferenceMetrics(twoModels);
    expect(metrics.queueDepth).toBe(7);
    expect(metrics.models).toEqual(["a", "b"]);
  });

  it("ignores histogram buckets when reading a same-named gauge", () => {
    // If buckets were summed as gauge values, queue depth would read absurdly high.
    const body = `vllm:num_requests_waiting 3
vllm:num_requests_waiting_bucket{le="1"} 10
vllm:num_requests_waiting_bucket{le="+Inf"} 60
vllm:num_requests_waiting_sum 40
vllm:num_requests_waiting_count 10`;
    expect(extractInferenceMetrics(body).metrics.queueDepth).toBe(3);
  });

  it("falls back to the configured backend when the body is unrecognised", () => {
    const { backend } = extractInferenceMetrics(`something_else 1`, { backendHint: "ollama" });
    expect(backend).toBe("ollama");
  });

  it("survives a hostile body", () => {
    const hostile = `${"m 1\n".repeat(6000)}vllm:num_requests_running 2`;
    expect(() => extractInferenceMetrics(hostile)).not.toThrow();
  });
});

describe("extractInferenceMetrics — Ollama", () => {
  it("extracts what Ollama exposes and leaves the rest null", () => {
    const { metrics, backend } = extractInferenceMetrics(OLLAMA);
    expect(backend).toBe("ollama");
    expect(metrics.runningRequests).toBe(2);
    expect(metrics.kvCacheUtilPct).toBe(62);
    // request_time_seconds is a per-request mean, not a TTFT: still the closest
    // latency figure the endpoint offers, and documented as such.
    expect(metrics.timeToFirstTokenMs).toBeCloseTo(5500, 0);
    // Ollama has no queue gauge at all.
    expect(metrics.queueDepth).toBeNull();
  });

  it("reports nothing rather than zero for an idle Ollama with no series", () => {
    const { metrics } = extractInferenceMetrics(`# empty\nollama_app_uptime_seconds 3600\n`, { backendHint: "ollama" });
    expect(metrics.runningRequests).toBeNull();
    expect(metrics.kvCacheUtilPct).toBeNull();
    expect(metrics.timeToFirstTokenMs).toBeNull();
  });

  it("derives tokens/sec from Ollama's eval counters", () => {
    const prev = extractInferenceMetrics(OLLAMA).metrics.counters;
    const later = OLLAMA.replace("5000", "6000").replace("15000", "17000");
    const { metrics } = extractInferenceMetrics(later, { previousCounters: prev, intervalSeconds: 30 });
    expect(metrics.tokensPerSec).toBeCloseTo(3000 / 30, 2);
  });
});

describe("extractInferenceMetrics — llama.cpp", () => {
  it("extracts queue, KV-cache and token counters", () => {
    const { metrics, backend } = extractInferenceMetrics(LLAMACPP);
    expect(backend).toBe("llama.cpp");
    expect(metrics.queueDepth).toBe(4);
    expect(metrics.runningRequests).toBe(1);
    // llama.cpp reports this one already in percent.
    expect(metrics.kvCacheUtilPct).toBe(47.5);
    expect(metrics.timeToFirstTokenMs).toBeCloseTo(200, 1);
  });

  it("clamps a KV percentage a vendor reported out of range", () => {
    expect(extractInferenceMetrics(`llama_server_queue_size 0\nllama_kv_cache_utilization 9000`).metrics.kvCacheUtilPct).toBe(100);
  });

  it("reads the older bare-name llama.cpp metrics", () => {
    const body = `llama_server_processing 2
llama_ms_to_first_token 145
llama:n_prompt_tokens 40
llama:n_gen_tokens 220`;
    const { metrics, backend } = extractInferenceMetrics(body);
    expect(backend).toBe("llama.cpp");
    expect(metrics.runningRequests).toBe(2);
    // `llama_ms_to_first_token` is already milliseconds — no ×1000.
    expect(metrics.timeToFirstTokenMs).toBe(145);
  });
});

describe("parseModelsBody — /v1/models", () => {
  it("reads the OpenAI-compatible list", () => {
    const body = JSON.stringify({ object: "list", data: [{ id: "qwen2.5:7b", object: "model" }, { id: "llama3", object: "model" }] });
    expect(parseModelsBody(body)).toEqual(["qwen2.5:7b", "llama3"]);
  });

  it("deduplicates and drops invalid entries", () => {
    const body = JSON.stringify({ data: [{ id: "a" }, { id: "a" }, { id: 5 }, {}, null, { name: "b" }] });
    expect(parseModelsBody(body)).toEqual(["a"]);
  });

  /** The body is untrusted remote JSON, so it can never throw. */
  it.each([
    "not json at all",
    "null",
    "[1,2,3]",
    '{"data":"nope"}',
    "",
    // Cut mid-element, which is what a byte-capped response looks like.
    '{"data":[{"id":"qwen2.5:7b"',
  ])("survives garbage body %s", (body) => {
    expect(() => parseModelsBody(body)).not.toThrow();
    expect(Array.isArray(parseModelsBody(body))).toBe(true);
  });

  it("refuses an absurdly long id", () => {
    expect(parseModelsBody(JSON.stringify({ data: [{ id: "z".repeat(5000) }] }))).toEqual([]);
  });
});

describe("joinUrl", () => {
  it("replaces the path and drops any query or fragment", () => {
    expect(joinUrl("http://192.0.2.10:8000/v1/completions?token=abc#f", "/metrics")).toBe("http://192.0.2.10:8000/metrics");
  });
  it("normalises a path missing its leading slash", () => {
    expect(joinUrl("http://192.0.2.10:11434", "_/metrics")).toBe("http://192.0.2.10:11434/_/metrics");
  });
  /**
   * `//host/path` is a scheme-relative URL in a browser. Here it can only ever
   * become a path, because the host comes from the endpoint URL, never the path.
   */
  it("keeps the origin only — a path cannot escape to another host", () => {
    const joined = joinUrl("http://192.0.2.10:8000", "//evil.example.com/x");
    expect(new URL(joined).host).toBe("192.0.2.10:8000");
    expect(new URL(joined).protocol).toBe("http:");
    expect(joined.startsWith("http://192.0.2.10:8000/")).toBe(true);
  });
});
