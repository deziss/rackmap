import { apiFetch } from "./api";
import type {
  RackCreateInput,
  RackDto,
  RackElevationResponse,
  RackListResponse,
  RackUpdateInput,
} from "@inv/shared";

/** Client for DCIM-lite racks (T2-12). */
export const rackKeys = {
  all: ["racks"] as const,
  list: () => ["racks", "list"] as const,
  detail: (id: number) => ["racks", id] as const,
  elevation: (id: number) => ["racks", id, "elevation"] as const,
};

export function fetchRacks(locationId?: number) {
  const qs = locationId ? `?locationId=${locationId}` : "";
  return apiFetch<RackListResponse>(`/api/v1/racks${qs}`);
}

export function fetchRack(id: number) {
  return apiFetch<RackDto>(`/api/v1/racks/${id}`);
}

export function fetchRackElevation(id: number) {
  return apiFetch<RackElevationResponse>(`/api/v1/racks/${id}/elevation`);
}

export function createRack(input: RackCreateInput) {
  return apiFetch<RackDto>("/api/v1/racks", { method: "POST", body: JSON.stringify(input) });
}

export function updateRack(id: number, input: RackUpdateInput) {
  return apiFetch<RackDto>(`/api/v1/racks/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteRack(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/racks/${id}`, { method: "DELETE" });
}
