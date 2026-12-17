import { z } from "zod";

/**
 * GPU / AI-inference fleet contracts (T1-1).
 *
 * Two halves: the per-GPU readings collected agentlessly over SSH, and the
 * inference endpoints (vLLM / Ollama / llama.cpp) RackMap polls over HTTP. The
 * vendor shape below is what EVERY collector normalizes to — a host with no
 * GPU, a missing tool, or a tool that errors, produces an empty array and a
 * reason, never garbage.
 */

/** How a GPU reading was obtained. Order matters: richer first. */
export const GPU_SOURCES = ["dcgm", "nvidia-smi", "rocm-smi", "amd-sysfs", "intel_gpu_top", "xpu-smi", "none"] as const;
export const GpuSourceSchema = z.enum(GPU_SOURCES);
export type GpuSource = z.infer<typeof GpuSourceSchema>;

/** Why a host produced no GPU rows. Absent means GPUs were found. */
export const GPU_NO_GPU_REASONS = [
  "no_gpu_tool_found",
  "no_gpu_devices",
  "tool_error",
  "output_truncated",
  "unsupported_platform",
] as const;
export const GpuNoGpuReasonSchema = z.enum(GPU_NO_GPU_REASONS);
export type GpuNoGpuReason = z.infer<typeof GpuNoGpuReasonSchema>;

/**
 * One ECC counter block. NVIDIA reports two of them per GPU: `volatile`
 * (cleared on driver reload / power cycle) and `aggregate` (the card's whole
 * life, including retired pages). AMD and Intel expose only one block, which is
 * mapped to `volatile`; `aggregate` stays null rather than being duplicated.
 */
export const GpuEccErrorCounts = z.object({
  correctable: z.number().int().nullable(),
  uncorrectable: z.number().int().nullable(),
  dramCorrectable: z.number().int().nullable(),
  dramUncorrectable: z.number().int().nullable(),
  sramCorrectable: z.number().int().nullable(),
  sramUncorrectable: z.number().int().nullable(),
});
export type GpuEccErrorCounts = z.infer<typeof GpuEccErrorCounts>;

/** The whole ECC block for one GPU. */
export const GpuEccCounts = z.object({
  volatile: GpuEccErrorCounts.nullable(),
  aggregate: GpuEccErrorCounts.nullable(),
  /** AMD: errors recorded but not yet acted on (deferred / bad-page pending). */
  deferredUncorrigible: z.number().int().nullable(),
  /** NVIDIA row-remapper: a remapping already failed on this card. */
  remappingFailureOccurred: z.boolean().nullable(),
  /** NVIDIA row-remapper: a remap is pending (needs a reset to take effect). */
  rowRemapPending: z.boolean().nullable(),
  /** NVIDIA: "Enabled" / "Disabled" / unknown — whether ECC is on at all. */
  eccMode: z.string().nullable(),
});
export type GpuEccCounts = z.infer<typeof GpuEccCounts>;

/** One NVLink link's state. */
export const GpuNvlinkLink = z.object({
  /** NVLink link number as reported by the driver. */
  link: z.number().int(),
  /** Driver link state, e.g. "Up" / "Down" / "Init". */
  state: z.string().nullable(),
  /** Negotiated link generation, e.g. 4 or 5. */
  generation: z.number().int().nullable(),
  /** Lane width, e.g. 16. */
  laneWidth: z.number().int().nullable(),
  /** Current per-lane speed in GB/s where the vendor reports it. */
  speedGbPerSec: z.number().nullable(),
  /** Remote GPU index/uuid when the vendor reports the peer. */
  remote: z.string().nullable(),
});
export type GpuNvlinkLink = z.infer<typeof GpuNvlinkLink>;

/** Accelerator vendor, as normalized across all collectors. */
export const GPU_VENDORS = ["nvidia", "amd", "intel", "unknown"] as const;
export const GpuVendorSchema = z.enum(GPU_VENDORS);
export type GpuVendor = z.infer<typeof GpuVendorSchema>;

/** A single accelerator, normalized across NVIDIA / AMD / Intel. */
export const GpuReading = z.object({
  /** Vendor index (GPU 0, 1, …). NVML `index`, rocm-smi `Device`, DRM card number. */
  index: z.number().int(),
  vendor: GpuVendorSchema,
  name: z.string(),
  /** VendorUUID / rocm UUID / serial — stable across reboots, used in history. */
  uuid: z.string().nullable(),
  /** BDF address, e.g. "00000000:3B:00.0" (NVIDIA normalizes the domain the same way). */
  pci: z.string().nullable(),
  serial: z.string().nullable(),
  uuidSource: z.enum(["uuid", "pci", "serial", "index"]).default("index"),

  utilPct: z.number().nullable(),
  memUsedMb: z.number().nullable(),
  memTotalMb: z.number().nullable(),
  tempC: z.number().nullable(),
  /** Junction/hotspot temperature where the vendor separates it (AMD). */
  tempJunctionC: z.number().nullable(),
  powerWatts: z.number().nullable(),
  powerLimitWatts: z.number().nullable(),

  /** ECC uncorrectable counts (volatile) and the rest of the ECC block. */
  ecc: GpuEccCounts.nullable(),
  /** Correctable (aggregated, volatile) counts. */
  eccCorrectable: z.number().int().nullable(),
  /** Uncorrectable (aggregated, volatile) counts — the count the roadmap names. */
  eccUncorrectable: z.number().int().nullable(),

  /** XID error codes reported by the driver since boot, newest last. Empty = healthy. */
  xidErrors: z.array(z.number().int()).default([]),
  /** Whether XID/ECC/NVLink were actually queried (dcgm/nvidia-smi) or unavailable. */
  healthAvailable: z.boolean().default(false),

  /** NVLink links as reported. Empty + nvlinkSupported=false means "no NVLink". */
  nvlink: z.array(GpuNvlinkLink).default([]),
  nvlinkSupported: z.boolean().default(false),
  /** NVLink total throughput GB/s when the vendor reports only an aggregate. */
  nvlinkBandwidthGbPerSec: z.number().nullable(),
  /** NVLink CRC/replay error counters non-zero: the fabric is degraded. */
  nvlinkDegraded: z.boolean().default(false),

  /** P0 idle clocks: the accelerator draws power but runs nothing (idle cost). */
  performanceState: z.string().nullable(),
  smClockMHz: z.number().nullable(),
  memClockMHz: z.number().nullable(),

  /** Compute processes on this GPU (NVIDIA/DCGM only; AMD does not expose them). */
  processes: z
    .array(
      z.object({
        pid: z.number().int(),
        name: z.string(),
        memMb: z.number().nullable(),
      }),
    )
    .default([]),

  /** Which collector produced this row — useful when a host has mixed vendors. */
  source: GpuSourceSchema,
});
export type GpuReading = z.infer<typeof GpuReading>;

/** Result of one SSH GPU collection round on one host. */
export const GpuCollectResult = z.object({
  gpus: z.array(GpuReading),
  /** Sources that answered on this host, richest first. */
  sources: z.array(GpuSourceSchema).default([]),
  noGpuReason: GpuNoGpuReasonSchema.nullable(),
  /** Truncated / per-tool diagnostics; never raw remote output beyond a cap. */
  notes: z.array(z.string()).default([]),
  collectedAt: z.string(),
});
export type GpuCollectResult = z.infer<typeof GpuCollectResult>;

// ─── Inference endpoints ─────────────────────────────────────────────────────

export const INFERENCE_BACKENDS = ["vllm", "ollama", "llama.cpp", "unknown"] as const;
export const InferenceBackendSchema = z.enum(INFERENCE_BACKENDS);
export type InferenceBackend = z.infer<typeof InferenceBackendSchema>;

export const INFERENCE_ENDPOINT_STATUSES = ["unknown", "up", "down", "blocked"] as const;
export const InferenceEndpointStatusSchema = z.enum(INFERENCE_ENDPOINT_STATUSES);
export type InferenceEndpointStatus = z.infer<typeof InferenceEndpointStatusSchema>;

/** One probe's worth of the four series the roadmap names, plus context. */
export const InferenceMetrics = z.object({
  backend: InferenceBackendSchema,
  /** Queue depth: requests waiting for a slot. */
  queueDepth: z.number().nullable(),
  /** KV / prompt-cache utilisation, percent (0-100). */
  kvCacheUtilPct: z.number().nullable(),
  /** Tokens/sec, computed from the vendor counters over the sample interval. */
  tokensPerSec: z.number().nullable(),
  /** Time-to-first-token: instantaneous gauge when present, else mean of histogram. */
  timeToFirstTokenMs: z.number().nullable(),
  /** Running/waiting request counts, when the backend reports them separately. */
  runningRequests: z.number().nullable(),
  waitingRequests: z.number().nullable(),
  /** Models reported by /v1/models (OpenAI-compatible) or the metrics themselves. */
  models: z.array(z.string()).default([]),
  /** Raw counter snapshot used for rate maths — stored for the next sample. */
  counters: z
    .array(z.object({ name: z.string(), labels: z.string().default(""), value: z.number() }))
    .default([]),
});
export type InferenceMetrics = z.infer<typeof InferenceMetrics>;

// ─── API DTOs ────────────────────────────────────────────────────────────────

/**
 * A metrics/models path is an absolute path only: no whitespace, no backslash,
 * no protocol-relative "//" (joinUrl already pins the origin, but the stored
 * value must not look like something else when an operator reads it back).
 */
/**
 * A required lookup name that must survive trimming. `min(1)` alone lets "   "
 * through, and the routes trim before storing — which would create a GpuPrice
 * keyed on the empty string, i.e. a price that matches nothing (or everything
 * in a bad join). Rejected at the boundary instead.
 */
const trimmedName = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => v.trim().length > 0, "Must not be blank");

const metricsPath = (fallback: string) =>
  z
    .string()
    .min(1)
    .max(500)
    .regex(/^\/[^\s\\]*$/, `Must be an absolute path such as ${fallback}`)
    .regex(/^(?!\/\/)/, "Must not start with //");

export const InferenceEndpointCreateInput = z.object({
  name: trimmedName(200),
  metricsPath: metricsPath("/metrics").default("/metrics"),
  modelsPath: metricsPath("/v1/models").nullable().optional(),
  backend: InferenceBackendSchema.default("unknown"),
  /**
   * Absolute http/https URL. `z.string().url()` alone also accepts `javascript:`
   * and `ftp:`, which the outbound policy would refuse at probe time anyway —
   * rejecting them here gives the operator a 400 with a useful message instead
   * of an endpoint that can only ever sit in state "blocked".
   */
  url: z
    .string()
    .url()
    .max(2000)
    .refine((u) => /^https?:\/\//i.test(u), "URL must start with http:// or https://"),
  serverId: z.number().int().positive().nullable().optional(),
  gpuTypeId: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().default(true),
  /** Optional bearer token, stored vault-encrypted like Service.authTokenEnc. */
  authToken: z.string().max(4096).nullable().optional(),
});
export type InferenceEndpointCreateInput = z.infer<typeof InferenceEndpointCreateInput>;

export const InferenceEndpointUpdateInput = InferenceEndpointCreateInput.partial();
export type InferenceEndpointUpdateInput = z.infer<typeof InferenceEndpointUpdateInput>;

export const InferenceEndpointDto = z.object({
  id: z.number().int(),
  name: z.string(),
  url: z.string(),
  metricsPath: z.string(),
  modelsPath: z.string().nullable(),
  backend: InferenceBackendSchema,
  serverId: z.number().int().nullable(),
  serverHostname: z.string().nullable(),
  gpuTypeId: z.number().int().nullable(),
  gpuTypeName: z.string().nullable(),
  enabled: z.boolean(),
  hasAuthToken: z.boolean(),
  lastStatus: InferenceEndpointStatusSchema,
  lastErrorCode: z.string().nullable(),
  lastProbeAt: z.string().nullable(),
  lastLatencyMs: z.number().nullable(),
  lastMetrics: InferenceMetrics.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type InferenceEndpointDto = z.infer<typeof InferenceEndpointDto>;

export const InferenceEndpointListResponse = z.object({ items: z.array(InferenceEndpointDto) });
export type InferenceEndpointListResponse = z.infer<typeof InferenceEndpointListResponse>;

/** POST /gpu/endpoints/:id/probe — probe one endpoint now. */
export const InferenceProbeResult = z.object({
  endpointId: z.number().int(),
  status: InferenceEndpointStatusSchema,
  errorCode: z.string().nullable(),
  latencyMs: z.number().nullable(),
  metrics: InferenceMetrics.nullable(),
  /** Why a probe was refused by the outbound policy (SSRF guard). */
  policyMessage: z.string().nullable(),
});
export type InferenceProbeResult = z.infer<typeof InferenceProbeResult>;

// ─── Prices & economics ──────────────────────────────────────────────────────

/**
 * Operator-entered $/GPU-hour. Deliberately EMPTY by default: RackMap never
 * phones home, so there is no bundled public price index — the operator types
 * what they actually pay.
 */
export const GpuPriceInput = z.object({
  /** GpuType lookup name, matched case-insensitively against the inventory. */
  gpuTypeName: trimmedName(200),
  /** Currency is informational only; all maths is unitless. */
  currency: z.string().length(3).default("USD"),
  pricePerGpuHour: z.number().min(0).max(100_000),
  source: z.string().max(500).nullable().optional(),
});
export type GpuPriceInput = z.infer<typeof GpuPriceInput>;

export const GpuPriceDto = z.object({
  id: z.number().int(),
  gpuTypeName: z.string(),
  currency: z.string(),
  pricePerGpuHour: z.number(),
  source: z.string().nullable(),
  updatedAt: z.string(),
});
export type GpuPriceDto = z.infer<typeof GpuPriceDto>;

/** One fleet member's window in the GPU utilization CSV export. */
export const GpuUtilizationRow = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  /** gpuN is the GPU index on that server. */
  gpu: z.number().int(),
  at: z.string(),
  utilPct: z.number().nullable(),
  memUsedMb: z.number().nullable(),
  powerWatts: z.number().nullable(),
  gpuTypeName: z.string().nullable(),
});
export type GpuUtilizationRow = z.infer<typeof GpuUtilizationRow>;

export const GpuFleetRow = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  ip: z.string(),
  environment: z.string().nullable(),
  gpuTypeName: z.string().nullable(),
  allocatedTo: z.string().nullable(),
  gpuCount: z.number().int(),
  source: GpuSourceSchema,
  collectedAt: z.string().nullable(),
  avgUtilPct: z.number().nullable(),
  maxPowerWatts: z.number().nullable(),
  idle: z.boolean().default(false),
  xidErrorCount: z.number().int().default(0),
  eccUncorrectable: z.number().int().nullable().default(null),
  nvlinkDown: z.number().int().default(0),
  pricePerGpuHour: z.number().nullable(),
  estimatedMonthlyCost: z.number().nullable(),
});
export type GpuFleetRow = z.infer<typeof GpuFleetRow>;

export const GpuFleetReportResponse = z.object({
  windowHours: z.number(),
  idleUtilPct: z.number(),
  idleHours: z.number(),
  fleet: z.array(GpuFleetRow),
  totals: z.object({
    gpuCount: z.number().int(),
    serversWithGpu: z.number().int(),
    avgUtilPct: z.number().nullable(),
    idleGpuCount: z.number().int(),
    pricedGpuCount: z.number().int(),
    unpricedGpuCount: z.number().int(),
    estimatedMonthlyCost: z.number().nullable(),
    idleMonthlyCost: z.number().nullable(),
  }),
  rightSizing: z.object({
    /** GPUs needed to carry today's busy capacity at the target utilisation. */
    recommendedGpuCount: z.number().int(),
    targetUtilPct: z.number(),
    savingPerMonth: z.number().nullable(),
    note: z.string(),
  }),
  endpoints: z.array(InferenceEndpointDto),
});
export type GpuFleetReportResponse = z.infer<typeof GpuFleetReportResponse>;

// ─── Query params ────────────────────────────────────────────────────────────

/**
 * Report window. Bounded at 30 days: it is a CPU-cost bound on the sample read,
 * not a policy — retention is what actually limits the window.
 */
export const GpuFleetReportQuery = z.object({
  windowHours: z.coerce.number().int().min(1).max(24 * 30).optional(),
  serverId: z.coerce.number().int().positive().optional(),
});
export type GpuFleetReportQuery = z.infer<typeof GpuFleetReportQuery>;

/** CSV export window (`hours` matches the Grafana/CSV convention). */
export const GpuUtilizationQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 30).optional(),
});
export type GpuUtilizationQuery = z.infer<typeof GpuUtilizationQuery>;
