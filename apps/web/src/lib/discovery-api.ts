import { apiFetch } from "./api";
import type {
  DiscoveryIgnoredListResponse,
  DiscoveryLimitsDto,
  DiscoveryPromoteInput,
  DiscoveryPromoteResponse,
  DiscoveryResultListResponse,
  DiscoveryScanCreateInput,
  DiscoveryScanDto,
  DiscoveryScanListResponse,
} from "@inv/shared";

/**
 * Client for /api/v1/discovery (T3-C subnet discovery).
 *
 * Nothing here starts a scan automatically and nothing here polls aggressively:
 * a scan is an active, observable action against the customer's network, so it
 * is only ever started by an explicit click, and the progress poll below is the
 * cheapest interval that still feels live (2s) and stops when the scan does.
 */

export const discoveryKeys = {
  all: ["discovery"] as const,
  limits: ["discovery", "limits"] as const,
  scans: ["discovery", "scans"] as const,
  scan: (id: number) => ["discovery", "scan", id] as const,
  results: (scanId: number, reachableOnly: boolean) => ["discovery", "results", scanId, reachableOnly] as const,
  /** Prefix for invalidating every filter variant of one scan's results. */
  resultsOf: (scanId: number) => ["discovery", "results", scanId] as const,
  ignored: ["discovery", "ignored"] as const,
};

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export function fetchDiscoveryLimits() {
  return apiFetch<DiscoveryLimitsDto>("/api/v1/discovery/limits");
}

export function startDiscoveryScan(input: DiscoveryScanCreateInput) {
  return apiFetch<{ scanId: number; status: string; totalAddresses: number; totalProbes: number }>(
    "/api/v1/discovery/scans",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function fetchDiscoveryScans() {
  return apiFetch<DiscoveryScanListResponse>("/api/v1/discovery/scans");
}

export function fetchDiscoveryScan(id: number) {
  return apiFetch<DiscoveryScanDto>(`/api/v1/discovery/scans/${id}`);
}

export function cancelDiscoveryScan(id: number) {
  return apiFetch<{ ok: boolean; status: string }>(`/api/v1/discovery/scans/${id}/cancel`, { method: "POST" });
}

export function fetchDiscoveryResults(
  scanId: number,
  opts: { reachableOnly?: boolean; promotionState?: "new" | "promoted" | "ignored"; limit?: number } = {},
) {
  return apiFetch<DiscoveryResultListResponse>(
    `/api/v1/discovery/scans/${scanId}/results${qs({
      ...(opts.reachableOnly ? { reachableOnly: true } : {}),
      ...(opts.promotionState ? { promotionState: opts.promotionState } : {}),
      limit: opts.limit,
    })}`,
  );
}

/**
 * `username` is required on the wire (the schema defaults it server-side, but the
 * shared input TYPE requires it) and the triage table has no username field —
 * a scan cannot prove a login, so the page must not imply a choice it did not
 * make. It is filled here, in the one place that can say why.
 */
export function promoteDiscoveryResults(
  input: Omit<DiscoveryPromoteInput, "username"> & { username?: string },
) {
  return apiFetch<DiscoveryPromoteResponse>("/api/v1/discovery/results/promote", {
    method: "POST",
    body: JSON.stringify({ username: "root", ...input }),
  });
}

export function ignoreDiscoveryResults(resultIds: number[], reason?: string) {
  return apiFetch<{ ignored: number }>("/api/v1/discovery/results/ignore", {
    method: "POST",
    body: JSON.stringify({ resultIds, ...(reason ? { reason } : {}) }),
  });
}

export function fetchIgnoredAddresses() {
  return apiFetch<DiscoveryIgnoredListResponse>("/api/v1/discovery/ignored");
}

export function removeIgnoredAddress(address: string, port: number) {
  return apiFetch<{ removed: boolean }>(
    `/api/v1/discovery/ignored/${encodeURIComponent(address)}/${port}`,
    { method: "DELETE" },
  );
}
