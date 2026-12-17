import { apiFetch } from "./api";
import type {
  EscalationPolicyCreateInput,
  EscalationPolicyDto,
  EscalationPolicyListResponse,
  EscalationPolicyUpdateInput,
  EscalationRunDto,
  EscalationRunListResponse,
  EscalationRunListQuery,
} from "@inv/shared";

/** Client for escalation policies and runs (T1-3). */
export const escalationKeys = {
  all: ["escalation"] as const,
  policies: () => ["escalation", "policies"] as const,
  policy: (id: number) => ["escalation", "policy", id] as const,
  runs: (filters: Pick<EscalationRunListQuery, "status" | "policyId"> = {}) =>
    ["escalation", "runs", filters.status ?? "all", filters.policyId ?? "all"] as const,
};

/** Mirrors the API's `status` filter, so a typo here is a type error, not a silently ignored param. */
export type EscalationRunStatus = EscalationRunDto["status"];

export function fetchEscalationPolicies() {
  return apiFetch<EscalationPolicyListResponse>("/api/v1/escalation-policies");
}

export function fetchEscalationPolicy(id: number) {
  return apiFetch<EscalationPolicyDto>(`/api/v1/escalation-policies/${id}`);
}

export function createEscalationPolicy(input: EscalationPolicyCreateInput) {
  return apiFetch<EscalationPolicyDto>("/api/v1/escalation-policies", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateEscalationPolicy(id: number, input: EscalationPolicyUpdateInput) {
  return apiFetch<EscalationPolicyDto>(`/api/v1/escalation-policies/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteEscalationPolicy(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/escalation-policies/${id}`, { method: "DELETE" });
}

export function fetchEscalationRuns(opts: { status?: EscalationRunStatus; policyId?: number; limit?: number } = {}) {
  const q = new URLSearchParams();
  if (opts.status) q.set("status", opts.status);
  if (opts.policyId) q.set("policyId", String(opts.policyId));
  if (opts.limit) q.set("limit", String(opts.limit));
  return apiFetch<EscalationRunListResponse>(`/api/v1/escalation-runs?${q.toString()}`);
}

/**
 * Stops a chain. `alreadyAcknowledged` is true when someone got there first —
 * the acknowledgement is idempotent, so a second click is safe but should not be
 * reported as if it were the one that stopped the paging.
 */
export function acknowledgeEscalationRun(id: number, note?: string) {
  return apiFetch<{ ok: true; id: number; alreadyAcknowledged: boolean }>(`/api/v1/escalation-runs/${id}/ack`, {
    method: "POST",
    body: JSON.stringify(note ? { note } : {}),
  });
}

export function cancelEscalationRun(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/escalation-runs/${id}/cancel`, { method: "POST" });
}
