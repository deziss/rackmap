import { apiFetch } from "./api";
import type {
  WebhookDeliveryListResponse,
  WebhookEndpointCreateInput,
  WebhookEndpointDto,
  WebhookEndpointListResponse,
  WebhookEndpointUpdateInput,
  WebhookInboundListResponse,
  WebhookInboundListQuery,
  WebhookDeliveryListQuery,
  WebhookQuietHoursInput,
  WebhookSourceCreateInput,
  WebhookSourceDto,
  WebhookSourceListResponse,
  WebhookSourceUpdateInput,
  WebhookTestResult,
} from "@inv/shared";

/** Client for the webhook admin surface (T2-6). */
export const webhookKeys = {
  all: ["webhooks"] as const,
  endpoints: () => ["webhooks", "endpoints"] as const,
  endpoint: (id: number) => ["webhooks", "endpoints", id] as const,
  deliveries: (params: Record<string, unknown>) => ["webhooks", "deliveries", params] as const,
  sources: () => ["webhooks", "sources"] as const,
  source: (id: number) => ["webhooks", "sources", id] as const,
  inbound: (params: Record<string, unknown>) => ["webhooks", "inbound", params] as const,
};

// ─── Outbound: endpoints ─────────────────────────────────────────────────────

export function fetchEndpoints() {
  return apiFetch<WebhookEndpointListResponse>("/api/v1/webhooks/endpoints");
}

/**
 * Create. The returned DTO carries the plaintext HMAC secret in `secret` — this
 * response and Rotate are the only times it exists in readable form.
 */
export function createEndpoint(input: WebhookEndpointCreateInput) {
  return apiFetch<WebhookEndpointDto & { secret?: string }>("/api/v1/webhooks/endpoints", { method: "POST", body: JSON.stringify(input) });
}

export function updateEndpoint(id: number, input: WebhookEndpointUpdateInput) {
  return apiFetch<WebhookEndpointDto>(`/api/v1/webhooks/endpoints/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteEndpoint(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/webhooks/endpoints/${id}`, { method: "DELETE" });
}

/** Sends one signed `test` event now and reports what the receiver answered. */
export function testEndpoint(id: number) {
  return apiFetch<WebhookTestResult>(`/api/v1/webhooks/endpoints/${id}/test`, { method: "POST" });
}

/** New HMAC secret; the old one stops verifying immediately. Shown once. */
export function rotateEndpointSecret(id: number) {
  return apiFetch<WebhookEndpointDto & { secret?: string }>(`/api/v1/webhooks/endpoints/${id}/rotate-secret`, { method: "POST" });
}

export function putQuietHours(id: number, input: WebhookQuietHoursInput) {
  return apiFetch<WebhookEndpointDto>(`/api/v1/webhooks/endpoints/${id}/quiet-hours`, { method: "PUT", body: JSON.stringify(input) });
}

export function fetchDeliveries(params: Partial<WebhookDeliveryListQuery> = {}) {
  return apiFetch<WebhookDeliveryListResponse>(`/api/v1/webhooks/deliveries${deliveryQuery(params)}`);
}

export function fetchEndpointDeliveries(id: number, params: Partial<WebhookDeliveryListQuery> = {}) {
  return apiFetch<WebhookDeliveryListResponse>(`/api/v1/webhooks/endpoints/${id}/deliveries${deliveryQuery(params)}`);
}

function deliveryQuery(params: Partial<WebhookDeliveryListQuery>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
  const tail = q.toString();
  return tail ? `?${tail}` : "";
}

// ─── Inbound: sources ────────────────────────────────────────────────────────

export function fetchSources() {
  return apiFetch<WebhookSourceListResponse>("/api/v1/webhooks/sources");
}

/**
 * Create. Carries `token` (the bearer secret in the ingest URL) and, when one
 * was supplied, the plaintext `signingSecret`, both in this response only.
 */
export function createSource(input: WebhookSourceCreateInput) {
  return apiFetch<WebhookSourceDto & { token?: string; signingSecret?: string | null }>("/api/v1/webhooks/sources", { method: "POST", body: JSON.stringify(input) });
}

export function updateSource(id: number, input: WebhookSourceUpdateInput) {
  return apiFetch<WebhookSourceDto>(`/api/v1/webhooks/sources/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteSource(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/webhooks/sources/${id}`, { method: "DELETE" });
}

/** Issues a new ingest token; the old one 404s immediately. New one is in `ingestPath` only. */
export function rotateSourceToken(id: number) {
  return apiFetch<WebhookSourceDto>(`/api/v1/webhooks/sources/${id}/rotate-token`, { method: "POST" });
}

/** Shows the existing ingest token again. Audited as a security event. */
export function revealSourceToken(id: number) {
  return apiFetch<{ token: string; ingestPath: string }>(`/api/v1/webhooks/sources/${id}/reveal-token`, { method: "POST" });
}

export function fetchInbound(params: Partial<WebhookInboundListQuery> = {}) {
  return apiFetch<WebhookInboundListResponse>(`/api/v1/webhooks/inbound${inboundQuery(params)}`);
}

export function fetchSourceInbound(id: number, params: Partial<WebhookInboundListQuery> = {}) {
  return apiFetch<WebhookInboundListResponse>(`/api/v1/webhooks/sources/${id}/inbound${inboundQuery(params)}`);
}

function inboundQuery(params: Partial<WebhookInboundListQuery>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
  const tail = q.toString();
  return tail ? `?${tail}` : "";
}

/** Callback URL for a source from this browser's point of view. */
export function ingestUrl(ingestPath: string | null): string {
  return ingestPath ? `${window.location.origin}${ingestPath}` : "";
}
