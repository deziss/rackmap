import { apiFetch } from "./api";
import type {
  CloudSyncConfigCreateInput,
  CloudSyncConfigDto,
  CloudSyncConfigUpdateInput,
  CloudSyncProviderListResponse,
  CloudSyncResultListResponse,
  CloudSyncRunDto,
  CloudSyncRunListResponse,
  CloudSyncTestResponse,
} from "@inv/shared";

/**
 * Client for /api/v1/cloud-sync (T3-C cloud inventory sync).
 *
 * A credential is written here and never read: no function in this file returns
 * or accepts a credential in a response, and the API has no endpoint that would
 * let it. If a future caller needs to show "the token", the answer is
 * `hasCredential`, so keep the credential in local form state only.
 */

export const cloudSyncKeys = {
  all: ["cloud-sync"] as const,
  providers: ["cloud-sync", "providers"] as const,
  configs: ["cloud-sync", "configs"] as const,
  runs: (configId?: number) => ["cloud-sync", "runs", configId ?? "all"] as const,
  /** Prefix for invalidating every run-list filter variant at once. */
  runsAll: ["cloud-sync", "runs"] as const,
  results: (runId: number) => ["cloud-sync", "results", runId] as const,
};

export function fetchCloudProviders() {
  return apiFetch<CloudSyncProviderListResponse>("/api/v1/cloud-sync/providers");
}

export function fetchCloudConfigs() {
  return apiFetch<{ items: CloudSyncConfigDto[] }>("/api/v1/cloud-sync/configs");
}

export function createCloudConfig(input: CloudSyncConfigCreateInput) {
  return apiFetch<CloudSyncConfigDto>("/api/v1/cloud-sync/configs", { method: "POST", body: JSON.stringify(input) });
}

export function updateCloudConfig(id: number, input: CloudSyncConfigUpdateInput) {
  return apiFetch<CloudSyncConfigDto>(`/api/v1/cloud-sync/configs/${id}`, { method: "PUT", body: JSON.stringify(input) });
}

export function deleteCloudConfig(id: number) {
  return apiFetch<{ deleted: true }>(`/api/v1/cloud-sync/configs/${id}`, { method: "DELETE" });
}

export function testCloudConfig(id: number) {
  return apiFetch<CloudSyncTestResponse>(`/api/v1/cloud-sync/configs/${id}/test`, { method: "POST" });
}

export function syncCloudConfig(id: number) {
  return apiFetch<{ runId: number; status: "succeeded" | "failed"; error: string | null; summary: CloudSyncRunDto }>(
    `/api/v1/cloud-sync/configs/${id}/sync`,
    { method: "POST" },
  );
}

export function fetchCloudRuns(configId?: number) {
  return apiFetch<CloudSyncRunListResponse>(`/api/v1/cloud-sync/runs${configId ? `?configId=${configId}` : ""}`);
}

export function fetchCloudRunResults(runId: number, outcome?: string) {
  return apiFetch<CloudSyncResultListResponse>(
    `/api/v1/cloud-sync/runs/${runId}/results${outcome ? `?outcome=${outcome}` : ""}`,
  );
}
