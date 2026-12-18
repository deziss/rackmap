import { apiFetch } from "./api";
import type {
  BulkExecuteInput,
  BulkExecuteResponse,
  BulkPreviewResponse,
  BulkSelection,
} from "@inv/shared";

/**
 * Client for bulk / fleet actions (T2-3). Owns its cache keys like the other
 * feature api files; the action menu is tiny metadata so it is fetched per
 * mount and invalidated whenever a licence or role could have changed (i.e.
 * never, in practice — it is cheap and short-lived by nature).
 */
export const bulkKeys = {
  all: ["bulk"] as const,
  actions: () => ["bulk", "actions"] as const,
};

export interface BulkActionItem {
  operation: string;
  label: string;
  destructive: boolean;
  /** This user's role holds every permission the operation needs. */
  allowed: boolean;
  /** The installation's licence covers it (independent of the role). */
  licensed: boolean;
}

export interface BulkActionsResponse {
  items: BulkActionItem[];
  maxTargets: number;
}

export function fetchBulkActions() {
  return apiFetch<BulkActionsResponse>("/api/v1/bulk/actions");
}

/** "These are the hosts your selection matches" — read-only, never runs anything. */
export function previewBulk(selection: BulkSelection) {
  return apiFetch<BulkPreviewResponse>("/api/v1/bulk/preview", {
    method: "POST",
    body: JSON.stringify({ selection }),
  });
}

export function executeBulk(input: BulkExecuteInput, opts: { force?: boolean } = {}) {
  const q = opts.force ? "?force=true" : "";
  return apiFetch<BulkExecuteResponse>(`/api/v1/bulk/execute${q}`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
