import { apiFetch } from "./api";
import type {
  ReportCatalog,
  ReportDefinitionCreateInput,
  ReportDefinitionDto,
  ReportRunDto,
} from "@inv/shared";

/**
 * Scheduled-reports API client (T2-5).
 *
 * Download is a plain `fetch` + object URL (like the servers' xlsx export):
 * artifacts are bytes, and the download itself is audited server-side, so the
 * client never guesses a static URL — it always goes through the API path.
 */

export const reportKeys = {
  all: ["reports"] as const,
  catalog: () => ["reports", "catalog"] as const,
  list: () => ["reports", "list"] as const,
  detail: (id: number) => ["reports", "detail", id] as const,
  runs: (id?: number) => ["reports", "runs", id ?? "all"] as const,
};

export interface ReportRunListResponse {
  items: ReportRunDto[];
  total: number;
  limit: number;
}

export function fetchReportCatalog() {
  return apiFetch<ReportCatalog>("/api/v1/reports/catalog");
}

export function fetchReportDefinitions() {
  return apiFetch<{ items: ReportDefinitionDto[]; total: number }>("/api/v1/reports");
}

export function fetchReportRuns(definitionId?: number) {
  const q = definitionId ? `?definitionId=${definitionId}` : "";
  return apiFetch<ReportRunListResponse>(`/api/v1/reports/runs${q}`);
}

export function createReportDefinition(input: ReportDefinitionCreateInput) {
  return apiFetch<ReportDefinitionDto>("/api/v1/reports", { method: "POST", body: JSON.stringify(input) });
}

export function updateReportDefinition(id: number, input: Partial<ReportDefinitionCreateInput>) {
  return apiFetch<ReportDefinitionDto>(`/api/v1/reports/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteReportDefinition(id: number) {
  return apiFetch<{ ok: true; runsKept: number }>(`/api/v1/reports/${id}`, { method: "DELETE" });
}

/** "Generate now". Returns the finished run (build + delivery already recorded). */
export function runReportDefinition(id: number) {
  return apiFetch<ReportRunDto>(`/api/v1/reports/${id}/run`, { method: "POST" });
}

/** Streams an artifact and saves it; the fetch IS the audited download event. */
export async function downloadReportArtifact(runId: number, artifactId: number, fileName: string): Promise<void> {
  const res = await fetch(`/api/v1/reports/runs/${runId}/artifacts/${artifactId}`, { credentials: "include" });
  if (!res.ok) throw new Error(res.status === 404 ? "Artifact was removed by retention" : `Download failed (${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
