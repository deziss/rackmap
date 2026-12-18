import type {
  TenantBrandUpdateInput,
  TenantDto,
  TenantMemberDto,
  TenantRole,
  TenantUsageDto,
} from "@inv/shared";
import { apiFetch, ApiError } from "./api";

/**
 * Tenant console + switcher client (T4-MSP). Every endpoint here 404s when
 * the install has no `msp` licence (or MSP_ENABLED=false) — `fetchKnownTenants`
 * turns that 404 into `null` so callers treat "feature not installed" and
 * "no access" identically and render nothing.
 */

export interface SwitcherTenant {
  id: string;
  name: string;
  slug: string;
  myRole: TenantRole;
}

/** null = MSP not available to this user/install (404 or permission error). */
export async function fetchKnownTenants(): Promise<SwitcherTenant[] | null> {
  try {
    return await apiFetch<SwitcherTenant[]>("/api/v1/tenants/mine");
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return null;
    throw e;
  }
}

export const tenantKeys = {
  all: ["tenants"] as const,
  list: () => ["tenants", "list"] as const,
  mine: () => ["tenants", "mine"] as const,
  usage: (id: string) => ["tenants", "usage", id] as const,
  members: (id: string) => ["tenants", "members", id] as const,
};

export function fetchTenantList() {
  return apiFetch<TenantDto[]>("/api/v1/tenants");
}

export function createTenant(input: { name: string; slug: string }) {
  return apiFetch<TenantDto>("/api/v1/tenants", { method: "POST", body: JSON.stringify(input) });
}

export function updateTenant(id: string, input: { name?: string; enabled?: boolean }) {
  return apiFetch<TenantDto>(`/api/v1/tenants/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function updateTenantBranding(id: string, input: TenantBrandUpdateInput) {
  return apiFetch<TenantDto>(`/api/v1/tenants/${id}/branding`, { method: "PUT", body: JSON.stringify(input) });
}

export function fetchTenantUsage(id: string) {
  return apiFetch<TenantUsageDto>(`/api/v1/tenants/${id}/usage`);
}

export function fetchTenantMembers(id: string) {
  return apiFetch<TenantMemberDto[]>(`/api/v1/tenants/${id}/members`);
}

export function upsertTenantMember(id: string, input: { email: string; role: TenantRole }) {
  return apiFetch<TenantMemberDto>(`/api/v1/tenants/${id}/members`, { method: "PUT", body: JSON.stringify(input) });
}

export function revokeTenantMember(id: string, userId: string) {
  return apiFetch<void>(`/api/v1/tenants/${id}/members/${userId}`, { method: "DELETE" });
}

/** Raw-bytes upload; apiFetch parses the JSON acknowledgement. */
export function uploadTenantLogo(id: string, file: File) {
  return apiFetch<{ logoUrl: string }>(`/api/v1/tenants/${id}/logo`, {
    method: "POST",
    body: file,
  });
}
