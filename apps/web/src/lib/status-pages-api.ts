import { apiFetch } from "./api";
import type {
  PublicStatusPageResponse,
  StatusPageCreateInput,
  StatusPageDto,
  StatusPageListResponse,
  StatusPageUpdateInput,
} from "@inv/shared";

/** Client for public status pages (T1-4). */
export const statusPageKeys = {
  all: ["status-pages"] as const,
  list: () => ["status-pages", "list"] as const,
  detail: (id: number) => ["status-pages", id] as const,
  preview: (id: number) => ["status-pages", id, "preview"] as const,
  /** Separate tree: the public fetch is anonymous and must not share a cache with admin reads. */
  public: (slug: string) => ["public-status", slug] as const,
};

export function fetchStatusPages() {
  return apiFetch<StatusPageListResponse>("/api/v1/status-pages");
}

export function fetchStatusPage(id: number) {
  return apiFetch<StatusPageDto>(`/api/v1/status-pages/${id}`);
}

export function createStatusPage(input: StatusPageCreateInput) {
  return apiFetch<StatusPageDto>("/api/v1/status-pages", { method: "POST", body: JSON.stringify(input) });
}

export function updateStatusPage(id: number, input: StatusPageUpdateInput) {
  return apiFetch<StatusPageDto>(`/api/v1/status-pages/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteStatusPage(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/status-pages/${id}`, { method: "DELETE" });
}

/** Shows the existing share link again. Audited as a security event. */
export function revealStatusPageToken(id: number) {
  return apiFetch<{ token: string }>(`/api/v1/status-pages/${id}/reveal-token`, { method: "POST" });
}

/** Issues a new link and invalidates the old one. The new token is in this response only. */
export function rotateStatusPageToken(id: number) {
  return apiFetch<StatusPageDto>(`/api/v1/status-pages/${id}/rotate-token`, { method: "POST" });
}

/** What an operator sees when they click "preview": the exact public payload. */
export function fetchStatusPagePreview(id: number) {
  return apiFetch<PublicStatusPageResponse>(`/api/v1/status-pages/${id}/view`);
}

/**
 * Fetches a page the way a visitor does — no session cookie.
 *
 * `credentials: "omit"` matters: with the default `include` this would send the
 * operator's session to the anonymous route, which is harmless for the API (it
 * never reads it) but pointless, and would make the preview indistinguishable
 * from a real visitor's request in the logs.
 *
 * The token always travels in the `X-Status-Page-Token` header, never in the
 * URL the visitor is looking at: the API accepts `?token=` so a link can be
 * shared, but `StatusPageView` lifts it out of the address bar on first load and
 * keeps it in sessionStorage, so it does not end up in browser history, in a
 * Referer header on any asset, or in a screenshot someone posts.
 */
export async function fetchPublicStatusPage(
  slug: string,
  token?: string | null,
): Promise<PublicStatusPageResponse> {
  const res = await fetch(`/api/v1/public/status/${encodeURIComponent(slug)}`, {
    credentials: "omit",
    ...(token ? { headers: { "X-Status-Page-Token": token } } : {}),
  });
  if (!res.ok) {
    // The API answers 404 for "no such page", "disabled" and "bad token" alike.
    throw new PublicStatusPageError(res.status);
  }
  return (await res.json()) as PublicStatusPageResponse;
}

export class PublicStatusPageError extends Error {
  status: number;
  constructor(status: number) {
    super(status === 429 ? "This status page is being requested too often. Try again in a minute." : "Status page not found");
    this.name = "PublicStatusPageError";
    this.status = status;
  }
}

/** Shareable URL for a page, with its token when it has one. */
export function statusPageUrl(slug: string, token?: string | null): string {
  const path = `/status/${encodeURIComponent(slug)}`;
  return token ? `${path}?token=${encodeURIComponent(token)}` : path;
}
