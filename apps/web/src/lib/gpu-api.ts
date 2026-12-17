import { apiFetch } from "./api";
import type {
  GpuFleetReportResponse,
  GpuPriceDto,
  GpuPriceInput,
  InferenceEndpointDto,
  InferenceProbeResult,
  GpuUtilizationRow,
} from "@inv/shared";

/**
 * GPU / AI-inference fleet API client.
 *
 * Everything here is read-mostly: the only writes are the ones an operator
 * explicitly starts (collect now, probe now) and the two tables they own (the
 * price list and the endpoint list). RackMap never fetches a price from anywhere
 * and never installs anything on a host, so there is nothing else to call.
 */

/** Per-GPU verdict of the sustained-idle rule. */
export interface GpuIdleStatus {
  serverId: number;
  gpuIndex: number;
  verdict: "idle" | "busy" | "unknown";
  sustainedHours: number;
  avgUtilPct: number | null;
  lastSeenAt: string | null;
  reason: string | null;
}

export interface GpuIdleResponse {
  thresholdPct: number;
  sustainedHours: number;
  alertingEnabled: boolean;
  sampleIntervalMs: number;
  items: GpuIdleStatus[];
}

export interface GpuPriceListResponse {
  currency: string;
  items: GpuPriceDto[];
}

/** What one agentless SSH round found on one host. */
export interface GpuCollectResponse {
  gpus: {
    index: number;
    vendor: string;
    name: string;
    uuid: string | null;
    pci: string | null;
    utilPct: number | null;
    memUsedMb: number | null;
    memTotalMb: number | null;
    tempC: number | null;
    powerWatts: number | null;
    powerLimitWatts: number | null;
    eccCorrectable: number | null;
    eccUncorrectable: number | null;
    xidErrors: number[];
    healthAvailable: boolean;
    nvlink: { link: number; state: string | null; generation: number | null }[];
    nvlinkSupported: boolean;
    performanceState: string | null;
    processes: { pid: number; name: string; memMb: number | null }[];
    source: string;
  }[];
  sources: string[];
  noGpuReason: string | null;
  notes: string[];
  collectedAt: string;
  samplesWritten: number;
}

export const gpuKeys = {
  all: ["gpu"] as const,
  report: (params: { windowHours?: number; serverId?: number }) => ["gpu", "report", params] as const,
  idle: ["gpu", "idle"] as const,
  prices: ["gpu", "prices"] as const,
  endpoints: ["gpu", "endpoints"] as const,
  server: (serverId: number) => ["servers", serverId, "gpu"] as const,
};

export function fetchGpuReport(params: { windowHours?: number; serverId?: number } = {}) {
  const qs = new URLSearchParams();
  if (params.windowHours) qs.set("windowHours", String(params.windowHours));
  if (params.serverId) qs.set("serverId", String(params.serverId));
  const suffix = qs.toString();
  return apiFetch<GpuFleetReportResponse>(`/api/v1/gpu/report${suffix ? `?${suffix}` : ""}`);
}

export function fetchGpuIdle() {
  return apiFetch<GpuIdleResponse>("/api/v1/gpu/idle");
}

export function fetchGpuPrices() {
  return apiFetch<GpuPriceListResponse>("/api/v1/gpu/prices");
}

export function upsertGpuPrice(input: GpuPriceInput) {
  return apiFetch<GpuPriceDto>("/api/v1/gpu/prices", { method: "PUT", body: JSON.stringify(input) });
}

export function deleteGpuPrice(id: number) {
  return apiFetch<{ ok: boolean; id: number }>(`/api/v1/gpu/prices/${id}`, { method: "DELETE" });
}

export function fetchGpuEndpoints() {
  return apiFetch<{ items: InferenceEndpointDto[] }>("/api/v1/gpu/endpoints");
}

export function createGpuEndpoint(input: {
  name: string;
  url: string;
  metricsPath?: string;
  modelsPath?: string | null;
  backend?: "vllm" | "ollama" | "llama.cpp" | "unknown";
  serverId?: number | null;
  gpuTypeId?: number | null;
  enabled?: boolean;
  authToken?: string | null;
}) {
  return apiFetch<InferenceEndpointDto>("/api/v1/gpu/endpoints", { method: "POST", body: JSON.stringify(input) });
}

export function updateGpuEndpoint(
  id: number,
  input: Partial<{
    name: string;
    url: string;
    metricsPath: string;
    modelsPath: string | null;
    backend: "vllm" | "ollama" | "llama.cpp" | "unknown";
    serverId: number | null;
    gpuTypeId: number | null;
    enabled: boolean;
    /** Send "" to clear the stored token. Absent leaves it alone. */
    authToken: string | null;
  }>,
) {
  return apiFetch<InferenceEndpointDto>(`/api/v1/gpu/endpoints/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteGpuEndpoint(id: number) {
  return apiFetch<{ ok: boolean; id: number }>(`/api/v1/gpu/endpoints/${id}`, { method: "DELETE" });
}

export function probeGpuEndpoint(id: number) {
  return apiFetch<InferenceProbeResult>(`/api/v1/gpu/endpoints/${id}/probe`, { method: "POST" });
}

/** Runs the read-only SSH probe on one host now. */
export function collectGpusNow(serverId: number) {
  return apiFetch<GpuCollectResponse>(`/api/v1/gpu/collect/${serverId}`, { method: "POST" });
}

/** Raw window for a spreadsheet; returns CSV text. */
export async function fetchGpuUtilizationCsv(hours?: number): Promise<string> {
  const qs = hours ? `?hours=${hours}` : "";
  const res = await fetch(`/api/v1/gpu/utilization.csv${qs}`, { credentials: "include" });
  if (!res.ok) throw new Error(`Export failed (${res.status})`);
  return res.text();
}

export type { GpuUtilizationRow };

/** "$0.00000012" is unreadable; small per-token figures want scientific notation. */
export function formatCostPerToken(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v === 0) return "$0";
  return v < 0.01 ? `$${v.toExponential(2)}` : `$${v.toFixed(4)}`;
}

export function formatMoney(v: number | null | undefined, currency = "USD"): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${currency === "USD" ? "$" : `${currency} `}${v.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: v < 10 ? 2 : 0,
  })}`;
}

export function formatPct(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "—" : `${Math.round(v * 10) / 10}%`;
}
