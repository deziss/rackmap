import { apiFetch } from "./api";
import type {
  ActiveMaintenanceResponse,
  AlertChannelQuietHoursInput,
  AlertChannelDto,
  MaintenanceAckDto,
  MaintenanceAckInput,
  MaintenanceOccurrenceDto,
  MaintenanceStateDto,
  MaintenanceWindowCreateInput,
  MaintenanceWindowDto,
  MaintenanceWindowListResponse,
  MaintenanceWindowUpdateInput,
} from "@inv/shared";

/**
 * Client for maintenance windows (T1-3). Keys live here rather than in
 * lib/queries.ts so this feature owns its cache shape, matching alerts-api.ts.
 */
export const maintenanceKeys = {
  all: ["maintenance-windows"] as const,
  list: () => ["maintenance-windows", "list"] as const,
  active: ["maintenance-windows", "active"] as const,
  detail: (id: number) => ["maintenance-windows", id] as const,
  occurrences: (id: number) => ["maintenance-windows", id, "occurrences"] as const,
  acks: ["maintenance-windows", "acks"] as const,
  serverState: (id: number) => ["servers", id, "maintenance"] as const,
  serviceState: (id: number) => ["services", id, "maintenance"] as const,
};

export function fetchMaintenanceWindows() {
  return apiFetch<MaintenanceWindowListResponse>("/api/v1/maintenance-windows");
}

export function fetchMaintenanceWindow(id: number) {
  return apiFetch<MaintenanceWindowDto>(`/api/v1/maintenance-windows/${id}`);
}

/** What is suppressed right now, including internal-only windows. */
export function fetchActiveMaintenance() {
  return apiFetch<ActiveMaintenanceResponse>("/api/v1/maintenance-windows/active");
}

export function createMaintenanceWindow(input: MaintenanceWindowCreateInput) {
  return apiFetch<MaintenanceWindowDto>("/api/v1/maintenance-windows", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateMaintenanceWindow(id: number, input: MaintenanceWindowUpdateInput) {
  return apiFetch<MaintenanceWindowDto>(`/api/v1/maintenance-windows/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteMaintenanceWindow(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/maintenance-windows/${id}`, { method: "DELETE" });
}

export function fetchMaintenanceOccurrences(id: number, opts: { limit?: number } = {}) {
  const q = new URLSearchParams();
  if (opts.limit) q.set("limit", String(opts.limit));
  return apiFetch<{ items: MaintenanceOccurrenceDto[]; total: number }>(
    `/api/v1/maintenance-windows/${id}/occurrences?${q.toString()}`,
  );
}

/**
 * Returns the created acknowledgement (`null` for a pure incident ack, which is
 * represented by the escalation run instead) and the run it stopped, if any.
 */
export function acknowledgeMaintenance(input: MaintenanceAckInput) {
  return apiFetch<{ ok: true; ack: MaintenanceAckDto | null; escalationRunId: number | null }>(
    "/api/v1/maintenance-windows/ack",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function fetchMaintenanceAcks() {
  return apiFetch<{ items: MaintenanceAckDto[]; total: number }>("/api/v1/maintenance-windows/acks/list");
}

/** Per-resource "under maintenance" state, for the badges on server/service views. */
export function fetchServerMaintenanceState(id: number) {
  return apiFetch<MaintenanceStateDto>(`/api/v1/servers/${id}/maintenance`);
}

export function fetchServiceMaintenanceState(id: number) {
  return apiFetch<MaintenanceStateDto>(`/api/v1/services/${id}/maintenance`);
}

/** Quiet hours live on the channel and are edited independently of its credentials. */
export function updateChannelQuietHours(id: number, input: AlertChannelQuietHoursInput) {
  return apiFetch<AlertChannelDto>(`/api/v1/alert-channels/${id}/quiet-hours`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}
