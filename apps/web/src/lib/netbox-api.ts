import { apiFetch } from "./api";
import type {
  NetBoxPreviewResponse,
  NetBoxSyncItemListResponse,
  NetBoxSyncListQuery,
  NetBoxSyncRunDto,
  NetBoxSyncRunListResponse,
  NetBoxSyncStartDto,
  NetBoxTargetCreateInput,
  NetBoxTargetDto,
  NetBoxTargetListResponse,
  NetBoxTargetUpdateInput,
  NetBoxTestResultDto,
} from "@inv/shared";

/** Client for the Publish-to-NetBox surface (T3-A). */
export const netboxKeys = {
  all: ["netbox"] as const,
  targets: () => ["netbox", "targets"] as const,
  target: (id: number) => ["netbox", "targets", id] as const,
  syncs: (targetId: number) => ["netbox", "syncs", targetId] as const,
  run: (runId: number) => ["netbox", "run", runId] as const,
  items: (runId: number) => ["netbox", "run", runId, "items"] as const,
};

export function fetchTargets() {
  return apiFetch<NetBoxTargetListResponse>("/api/v1/netbox");
}

export function createTarget(input: NetBoxTargetCreateInput) {
  return apiFetch<NetBoxTargetDto>("/api/v1/netbox", { method: "POST", body: JSON.stringify(input) });
}

export function updateTarget(id: number, input: NetBoxTargetUpdateInput) {
  return apiFetch<NetBoxTargetDto>(`/api/v1/netbox/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteTarget(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/netbox/${id}`, { method: "DELETE" });
}

/** One guarded GET /api/status/ against the target. Audited. */
export function testTarget(id: number) {
  return apiFetch<NetBoxTestResultDto>(`/api/v1/netbox/${id}/test`, { method: "POST" });
}

/** The dry-run diff. Writes nothing anywhere; can be slow — it reads NetBox. */
export function previewTarget(id: number) {
  return apiFetch<NetBoxPreviewResponse>(`/api/v1/netbox/${id}/preview`, { method: "POST" });
}

/** Starts a background applied sync; poll the run row for progress. */
export function startSync(id: number) {
  return apiFetch<NetBoxSyncStartDto>(`/api/v1/netbox/${id}/sync`, { method: "POST" });
}

export function fetchSyncs(targetId: number, params: Partial<NetBoxSyncListQuery> = {}) {
  const q = new URLSearchParams();
  if (params.limit !== undefined) q.set("limit", String(params.limit));
  const s = q.toString();
  return apiFetch<NetBoxSyncRunListResponse>(`/api/v1/netbox/${targetId}/syncs${s ? `?${s}` : ""}`);
}

export function fetchRun(runId: number) {
  return apiFetch<NetBoxSyncRunDto>(`/api/v1/netbox/syncs/${runId}`);
}

export function fetchRunItems(runId: number, limit = 200) {
  return apiFetch<NetBoxSyncItemListResponse>(`/api/v1/netbox/syncs/${runId}/items?limit=${limit}`);
}

export function cancelRun(runId: number) {
  return apiFetch<{ runId: number; status: string }>(`/api/v1/netbox/syncs/${runId}/cancel`, { method: "POST" });
}
