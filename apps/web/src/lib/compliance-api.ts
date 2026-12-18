import { apiFetch } from "./api";
import type {
  ComplianceFleetScanResponse,
  ComplianceFleetScoreResponse,
  CompliancePolicyCreate,
  CompliancePolicyDto,
  CompliancePolicyListResponse,
  ComplianceResultListResponse,
  ComplianceScanResponse,
  ComplianceSeverity,
  ComplianceStatus,
  ComplianceViolationListResponse,
  ServerComplianceResponse,
} from "@inv/shared";

/**
 * Client for /api/v1/compliance (T2-4). Policies describe desired state;
 * results are the latest verdict per (policy, server); the score is honest —
 * `unsupported` never enters the fraction, see CompliancePolicyScore docs.
 */

export interface ComplianceResultsParams {
  policyId?: number;
  serverId?: number;
  status?: ComplianceStatus;
  cursor?: number;
  limit?: number;
}

export interface ComplianceViolationsParams {
  policyId?: number;
  serverId?: number;
  open?: boolean;
  cursor?: number;
  limit?: number;
}

export const complianceKeys = {
  all: ["compliance"] as const,
  policies: ["compliance", "policies"] as const,
  results: (params: Omit<ComplianceResultsParams, "cursor">) => ["compliance", "results", params] as const,
  violations: (params: Omit<ComplianceViolationsParams, "cursor">) => ["compliance", "violations", params] as const,
  score: ["compliance", "score"] as const,
  server: (serverId: number) => ["compliance", "server", serverId] as const,
};

function qs(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export function fetchCompliancePolicies() {
  return apiFetch<CompliancePolicyListResponse>("/api/v1/compliance/policies");
}

export function createCompliancePolicy(input: CompliancePolicyCreate) {
  return apiFetch<CompliancePolicyDto>("/api/v1/compliance/policies", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateCompliancePolicy(id: number, input: CompliancePolicyCreate) {
  return apiFetch<CompliancePolicyDto>(`/api/v1/compliance/policies/${id}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function deleteCompliancePolicy(id: number) {
  return apiFetch<{ ok: boolean; openViolationsClosed: number }>(`/api/v1/compliance/policies/${id}`, { method: "DELETE" });
}

export function fetchComplianceResults(params: ComplianceResultsParams = {}) {
  return apiFetch<ComplianceResultListResponse>(
    `/api/v1/compliance/results${qs({ policyId: params.policyId, serverId: params.serverId, status: params.status, cursor: params.cursor, limit: params.limit })}`,
  );
}

export function fetchComplianceViolations(params: ComplianceViolationsParams = {}) {
  return apiFetch<ComplianceViolationListResponse>(
    `/api/v1/compliance/violations${qs({ policyId: params.policyId, serverId: params.serverId, open: params.open === undefined ? undefined : String(params.open), cursor: params.cursor, limit: params.limit })}`,
  );
}

export function fetchComplianceScore() {
  return apiFetch<ComplianceFleetScoreResponse>("/api/v1/compliance/score");
}

export function scanComplianceServer(serverId: number) {
  return apiFetch<ComplianceScanResponse>(`/api/v1/compliance/scan/${serverId}`, { method: "POST" });
}

export function scanComplianceFleet(serverIds?: number[]) {
  return apiFetch<ComplianceFleetScanResponse>("/api/v1/compliance/scan", {
    method: "POST",
    body: JSON.stringify(serverIds?.length ? { serverIds } : {}),
  });
}

export function fetchServerCompliance(serverId: number) {
  return apiFetch<ServerComplianceResponse>(`/api/v1/servers/${serverId}/compliance`);
}

export function scanServerCompliance(serverId: number) {
  return apiFetch<ComplianceScanResponse>(`/api/v1/servers/${serverId}/compliance/scan`, { method: "POST" });
}

/** URL for the evidence CSV; opened in a tab so the browser downloads it. */
export function complianceEvidenceCsvUrl(params: { policyId?: number; serverId?: number; status?: ComplianceStatus } = {}) {
  return `/api/v1/compliance/evidence.csv${qs({ policyId: params.policyId, serverId: params.serverId, status: params.status })}`;
}

export type { ComplianceSeverity, ComplianceStatus };
