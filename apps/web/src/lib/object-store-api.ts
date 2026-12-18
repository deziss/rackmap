import { apiFetch } from "./api";
import type {
  ObjectStoreConfigDto,
  ObjectStoreConfigInput,
  ObjectStoreTestResultDto,
  RemoteBackupDto,
  RetentionPruneInput,
  RetentionPruneResultDto,
} from "@inv/shared";

/**
 * S3-compatible object storage client (T3-B).
 *
 * The one rule this file cannot break: there is no way to read the stored
 * `secretAccessKey` back out. `ObjectStoreConfigDto` carries `hasSecret`, and the
 * API has no reveal endpoint — so nothing here can return a secret, and the form
 * treats the secret field as write-only (blank = keep what is stored).
 *
 * The other rule worth naming: `verified` on a copy record means a fresh HEAD
 * confirmed the byte size at the store. The UI must show anything else as
 * unverified, because "uploaded" and "restorable" are different claims.
 */

export const objectStoreKeys = {
  all: ["object-store"] as const,
  config: ["object-store", "config"] as const,
  summary: ["object-store", "summary"] as const,
  copies: ["object-store", "copies"] as const,
  backups: ["object-store", "backups"] as const,
};

/** The stored destination. Credential-free by construction. */
export function fetchObjectStoreConfig(): Promise<ObjectStoreConfigDto> {
  return apiFetch<ObjectStoreConfigDto>("/api/v1/object-store/config");
}

/**
 * Save the destination. Omit `secretAccessKey` to keep the stored one; sending an
 * empty string is not how you clear it, and the API rejects it (min length 8).
 */
export function saveObjectStoreConfig(input: ObjectStoreConfigInput): Promise<ObjectStoreConfigDto> {
  return apiFetch<ObjectStoreConfigDto>("/api/v1/object-store/config", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/**
 * Reachability + signature acceptance + WRITABILITY, as data. A refusal to reach
 * a private endpoint comes back as `status: "blocked"`, not a thrown error, so the
 * panel can explain the config flag that would allow it.
 */
export function testObjectStoreConnection(): Promise<ObjectStoreTestResultDto> {
  return apiFetch<ObjectStoreTestResultDto>("/api/v1/object-store/test", { method: "POST" });
}

export interface ShippingSummaryDto {
  configured: boolean;
  enabled: boolean;
  storeKind: "s3" | null;
  verifiedLast7d: number;
  failedLast7d: number;
  unverifiedLast7d: number;
  lastVerifiedCopyAt: string | null;
  lastVerifiedFile: string | null;
}

export function fetchShippingSummary(): Promise<ShippingSummaryDto> {
  return apiFetch<ShippingSummaryDto>("/api/v1/object-store/summary");
}

export interface CopyRecordDto {
  fileName: string;
  key: string;
  storeKind: string;
  storeLabel: string;
  bytes: number;
  status: string;
  error: string | null;
  verifiedAt: string | null;
  createdAt: string;
  remoteDeletedAt: string | null;
}

export function fetchCopyRecords(): Promise<CopyRecordDto[]> {
  return apiFetch<CopyRecordDto[]>("/api/v1/object-store/copies");
}

/** Live listing of the bucket, capped by the API. */
export function fetchRemoteBackups(): Promise<RemoteBackupDto[]> {
  return apiFetch<RemoteBackupDto[]>("/api/v1/object-store/backups");
}

export interface ShipPassResultDto {
  attempted: number;
  verified: number;
  failed: number;
  skipped: string | null;
  details: Array<{ fileName: string; ok: boolean; bytes: number; note: string }>;
}

/** Ship any local dumps that do not have a verified copy yet. */
export function shipNow(): Promise<ShipPassResultDto> {
  return apiFetch<ShipPassResultDto>("/api/v1/object-store/ship", { method: "POST" });
}

/**
 * Retention. Dry run by default on the server too, but this client always sends
 * `dryRun` explicitly — the cost of an ambiguous default here is deleted objects.
 */
export function runRetention(input: RetentionPruneInput): Promise<RetentionPruneResultDto> {
  return apiFetch<RetentionPruneResultDto>("/api/v1/object-store/retention", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** Direct link to the streaming download route (bytes, not JSON). */
export function remoteBackupDownloadUrl(fileName: string): string {
  return `/api/v1/object-store/backups/${encodeURIComponent(fileName)}`;
}
