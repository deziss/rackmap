import { apiFetch } from "./api";
import type {
  ContainerChangeListResponse,
  ContainerListResponse,
  ContainerSummary,
  ServerContainerInventoryDto,
} from "@inv/shared";

export interface ContainerListParams {
  page?: number;
  limit?: number;
  q?: string;
  serverId?: number;
  image?: string;
  state?: string;
  runtime?: "docker" | "podman" | "cri";
  restartedOnly?: boolean;
  composeProject?: string;
  sortBy?: string;
  sortDir?: "asc" | "desc";
}

export const containerKeys = {
  all: ["containers"] as const,
  list: (params: ContainerListParams) => ["containers", "list", params] as const,
  summary: ["containers", "summary"] as const,
  changes: (serverId?: number) => ["containers", "changes", serverId ?? "fleet"] as const,
  server: (serverId: number) => ["servers", serverId, "containers"] as const,
};

function qs(params: object): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "" || v === false) continue;
    q.set(k, String(v));
  }
  return q.toString();
}

export function fetchContainerList(params: ContainerListParams) {
  return apiFetch<ContainerListResponse>(`/api/v1/containers?${qs(params)}`);
}

export function fetchContainerSummary() {
  return apiFetch<ContainerSummary>("/api/v1/containers/summary");
}

export function fetchContainerChanges(serverId?: number, limit = 100) {
  return apiFetch<ContainerChangeListResponse>(`/api/v1/containers/changes?${qs({ serverId, limit })}`);
}

/** The stored snapshot for one server; null when it has never been scanned. */
export function fetchServerContainers(serverId: number) {
  return apiFetch<ServerContainerInventoryDto | null>(`/api/v1/servers/${serverId}/containers`);
}

/** "Discover containers now": runs the read-only probe over SSH and returns the new snapshot. */
export function scanServerContainers(serverId: number) {
  return apiFetch<ServerContainerInventoryDto>(`/api/v1/servers/${serverId}/containers/scan`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** Queue background scans (every server when `serverIds` is omitted). */
export function scanFleetContainers(serverIds?: number[]) {
  return apiFetch<{ queued: number }>("/api/v1/containers/scan", {
    method: "POST",
    body: JSON.stringify(serverIds ? { serverIds } : {}),
  });
}
