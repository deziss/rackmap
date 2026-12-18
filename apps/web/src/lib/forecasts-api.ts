import { apiFetch } from "./api";
import type { ForecastListResponse, ForecastDto } from "@inv/shared";

/**
 * Forecasting API client (T2-7).
 *
 * Read-mostly, like the GPU client: one listing, one per-host read, and a single
 * operator-triggered action. There is deliberately no "enable forecasting" call —
 * the feature writes rows from the metrics sweep that is already running, so
 * there is nothing here to configure at runtime.
 *
 * Note on what the DTOs carry. `daysRemaining` is null for anything that is not a
 * real projection, and null means "no number", not zero and not 9999. Every
 * non-projection also carries `limitation`, a sentence written to be displayed
 * verbatim. Both facts are the reason this feature can be trusted, so the UI
 * renders them rather than collapsing them into a dash.
 */

export const forecastKeys = {
  all: ["forecasts"] as const,
  list: (params: ForecastListParams) => ["forecasts", "list", params] as const,
  server: (serverId: number) => ["forecasts", "server", serverId] as const,
};

export interface ForecastListParams {
  kind?: "disk" | "cpu";
  outcome?: string;
  serverId?: number;
  /** Only rows projected to fill within this many days. */
  within?: number;
  limit?: number;
}

function qs(params: ForecastListParams): string {
  const q = new URLSearchParams();
  if (params.kind) q.set("kind", params.kind);
  if (params.outcome) q.set("outcome", params.outcome);
  if (params.serverId) q.set("serverId", String(params.serverId));
  if (params.within) q.set("within", String(params.within));
  if (params.limit) q.set("limit", String(params.limit));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export function fetchForecasts(params: ForecastListParams = {}): Promise<ForecastListResponse> {
  return apiFetch<ForecastListResponse>(`/api/v1/forecasts${qs(params)}`);
}

export function fetchServerForecasts(serverId: number): Promise<{ serverId: number; forecasts: ForecastDto[] }> {
  return apiFetch<{ serverId: number; forecasts: ForecastDto[] }>(`/api/v1/forecasts/${serverId}`);
}

/**
 * Takes one fresh reading and recomputes this host now.
 *
 * This is the only call in the file that touches a host, and it is behind
 * forecast:manage for exactly that reason — an auto-refreshing dashboard on a
 * read endpoint would turn into an SSH flood across the fleet. An unreachable
 * host answers non-2xx, and the caller must surface it: a 200 that quietly
 * recomputed nothing from stale samples would be worse than an error.
 */
export function recalculateForecasts(serverId: number): Promise<{ serverId: number; computed: number; forecasts: ForecastDto[] }> {
  return apiFetch<{ serverId: number; computed: number; forecasts: ForecastDto[] }>(
    `/api/v1/forecasts/${serverId}/recalculate`,
    { method: "POST" },
  );
}
