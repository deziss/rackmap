import { apiFetch } from "./api";
import type {
  ChangeRotationPassword,
  ListRotationHistoryQuery,
  ListRotationPoliciesQuery,
  RotateNow,
  RotationHistoryPage,
  RotationPolicyPage,
  RotationPolicyView,
  RotationServerStatus,
  UpdateRotationPolicy,
  UpsertRotationPolicy,
} from "@inv/shared";

/**
 * Typed client for the credential-rotation API (T1-2). mirrors the
 * compliance-api module idiom.
 */
const BASE = "/rotation";

type Query = Record<string, string | number | boolean | undefined>;

function qs(params: Query = {}): string {
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") searchParams.set(key, String(value));
  }
  const s = searchParams.toString();
  return s ? `?${s}` : "";
}

export function fetchRotationPolicies(params: Partial<ListRotationPoliciesQuery> = {}) {
  return apiFetch<RotationPolicyPage>(`${BASE}/policies${qs({ ...params })}`);
}

/** Host-centric list: every live host plus the policy attached to it. */
export function fetchRotationServers(params: Partial<ListRotationPoliciesQuery> = {}) {
  return apiFetch<{ items: RotationServerStatus[]; total: number }>(`${BASE}/servers${qs({ ...params })}`);
}

export function fetchRotationPolicy(id: number) {
  return apiFetch<RotationPolicyView>(`${BASE}/policies/${id}`);
}

export function fetchRotationHistory(id: number, params: Partial<ListRotationHistoryQuery> = {}) {
  return apiFetch<RotationHistoryPage>(`${BASE}/policies/${id}/history${qs({ ...params })}`);
}

export function createRotationPolicy(input: UpsertRotationPolicy) {
  return apiFetch<RotationPolicyView>(`${BASE}/policies`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateRotationPolicy(id: number, input: UpdateRotationPolicy) {
  return apiFetch<RotationPolicyView>(`${BASE}/policies/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteRotationPolicy(id: number, reason?: string) {
  return apiFetch<{ deleted: boolean; id: number; serverId: number; hostUntouched: boolean }>(
    `${BASE}/policies/${id}`,
    { method: "DELETE", body: JSON.stringify(reason ? { reason } : {}) }
  );
}

export function rotateNow(id: number, input: Partial<RotateNow> = {}) {
  return apiFetch<import("@inv/shared").RotateNowResult>(`${BASE}/policies/${id}/run`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function sweepRotationPolicy(id: number) {
  return apiFetch<import("@inv/shared").RotateNowResult>(`${BASE}/policies/${id}/sweep`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function rotateServerPassword(serverId: number, input: Partial<ChangeRotationPassword> = {}) {
  return apiFetch<import("@inv/shared").RotateNowResult>(`${BASE}/servers/${serverId}/password`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
