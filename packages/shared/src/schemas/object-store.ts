import { z } from "zod";

/**
 * S3-compatible object storage contracts (T3-B).
 *
 * The purpose of this feature is one sentence: a copy of the nightly database
 * dump that does not live on the same volume as the database. Everything here is
 * shaped by that, and by the honest limits that come with it:
 *
 *  - **No client-side encryption.** RackMap asks the endpoint to encrypt at rest
 *    (`serverSideEncryption`), which is NOT the same as holding the keys, and it
 *    is not transport security. A dump contains every credential in RackMap —
 *    vault-sealed, but still — so with `http://` and no SSE the bytes cross the
 *    wire readable. The docs say so, and `https` is the default posture (see
 *    OBJECTSTORE_OUTBOUND_ALLOW_HTTP, which is opt-in).
 *  - **What is uploaded:** database dumps only in this slice. Recorded terminal
 *    sessions are NOT shipped (they are the most sensitive bytes RackMap holds
 *    and the least valuable off-volume). Report artifacts are not shipped either.
 *  - **A copy counts as a copy only when it has been verified.** `verified` in
 *    the DTO below means a fresh HEAD confirmed the byte size (and the ETag when
 *    the store supplied one). An unverified or failed upload is reported as such.
 */

/** Coarse outcome of the last connection test. Credential-free by construction. */
export const OBJECT_STORE_VERIFY_STATUSES = ["ok", "failed", "blocked"] as const;
export const ObjectStoreVerifyStatusSchema = z.enum(OBJECT_STORE_VERIFY_STATUSES);
export type ObjectStoreVerifyStatus = z.infer<typeof ObjectStoreVerifyStatusSchema>;

/** The DTO the UI sees. It has NO secret field and no `secretAccessKey` key of any kind. */
export interface ObjectStoreConfigDto {
  configured: boolean;
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  pathStyle: boolean;
  prefix: string;
  accessKeyId: string;
  /** True when a secret is stored. The secret itself is never returned. */
  hasSecret: boolean;
  storageClass: string;
  serverSideEncryption: string;
  ssekmsKeyId: string;
  retentionDays: number;
  /** Effective retention after the OBJECTSTORE_RETENTION_DAYS fallback, for display. */
  effectiveRetentionDays: number;
  lastVerifiedAt: string | null;
  lastVerifyStatus: ObjectStoreVerifyStatus | null;
  lastVerifyMessage: string | null;
  lastVerifyWritable: boolean | null;
  updatedAt: string | null;
}

/** Result of POST /object-store/test. Never contains secrets or raw endpoint bodies. */
export interface ObjectStoreTestResultDto {
  ok: boolean;
  status: ObjectStoreVerifyStatus;
  /** Coarse reason code, safe to show and to log. */
  code: string;
  message: string;
  /**
   * True when a probe object was written, read back and deleted successfully.
   * `null` means the probe never ran (unreachable, blocked, unconfigured): the
   * answer is unknown, which is not the same claim as `false`.
   */
  writable: boolean | null;
  /** Whether the endpoint answered over TLS. `false` is a warning, not a failure. */
  tls: boolean;
  /** Round-trip milliseconds (a proxy for "is this bucket on the LAN or in another region"). */
  latencyMs: number | null;
  checkedAt: string;
}

/** The remote-backup listing backing the restore recipe in docs/deployment.md. */
export interface RemoteBackupDto {
  key: string;
  fileName: string;
  bytes: number;
  etag: string | null;
  lastModified: string | null;
  /** Local record of this copy, when RackMap still has one. */
  copy: {
    status: string;
    verifiedAt: string | null;
    /** True when a fresh HEAD agrees with the recorded size. Unknown, not false, when unverified. */
    sizeMatches: boolean | null;
  } | null;
}

export interface RetentionPruneInput {
  /** Default true: report what WOULD be deleted and delete nothing. */
  dryRun?: boolean;
  /** Override the configured age for this run (still bounded below by the floor). */
  olderThanDays?: number;
  /** Cap on deletions per run, so a misread configuration costs at most this many objects. */
  maxDeletes?: number;
}

export interface RetentionPruneResultDto {
  dryRun: boolean;
  /** The prefix this run was scoped to, echoed so an operator can see what it covered. */
  prefix: string;
  olderThan: string;
  candidates: Array<{ key: string; bytes: number; lastModified: string | null }>;
  deleted: string[];
  failed: Array<{ key: string; reason: string }>;
  /** Why nothing was deleted, when the guard or config stopped the run. */
  refused: string | null;
}

/**
 * Admin input for the singleton configuration.
 *
 * `secretAccessKey` is write-only: it is accepted here, sealed into the vault
 * blob, and never comes back. Omitting it on update keeps the existing secret
 * (which is why the UI can edit an endpoint without re-typing the key).
 */
export const ObjectStoreConfigInput = z.object({
  enabled: z.boolean().optional().default(false),
  // Shape-checked here (this package has no URL global and must stay runtime
  // agnostic), fully PARSED and address-class-checked at use time by
  // lib/outbound-http.ts — which is the only thing that can decide whether an
  // endpoint is reachable-and-allowed.
  endpoint: z
    .string()
    .trim()
    .min(8)
    .max(512)
    .regex(/^https?:\/\/[^\s/@]+(?::\d+)?\/?$/, "Endpoint must be a full http(s):// URL, e.g. https://s3.eu-central-1.amazonaws.com or http://minio.lan:9000")
    .refine((v) => !/^https?:\/\/[^/@]*:[^/@]*@/.test(v), "Put the access key in the key field; do not embed credentials in the endpoint URL"),
  region: z.string().trim().min(1).max(64),
  bucket: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((v) => !/[/\\?#\s@%]/.test(v) && !v.startsWith(".") && !v.startsWith("-"), "Bucket name must not contain a path, query, credentials or whitespace"),
  pathStyle: z.boolean().optional().default(true),
  prefix: z
    .string()
    .trim()
    .max(512)
    .optional()
    .default("backups")
    .refine(
      (v) => v === "" || (/^[A-Za-z0-9!._~-]+(\/[A-Za-z0-9!._~-]+)*\/?$/.test(v) && !v.split("/").includes("..")),
      "Prefix must be a simple relative path, e.g. backups or rackmap/prod",
    ),
  accessKeyId: z.string().trim().min(3).max(128),
  /** Write-only. Omit to keep the currently stored secret. */
  secretAccessKey: z.string().min(8).max(512).optional(),
  storageClass: z.string().trim().max(64).optional().default(""),
  serverSideEncryption: z.enum(["", "AES256", "aws:kms"]).optional().default(""),
  ssekmsKeyId: z.string().trim().max(2048).optional().default(""),
  retentionDays: z.number().int().min(0).max(3650).optional().default(0),
});
export type ObjectStoreConfigInput = z.infer<typeof ObjectStoreConfigInput>;

/** Only meaningful together: a KMS key id needs the aws:kms header to be sent with it. */
export function sseCombinationError(input: { serverSideEncryption: string; ssekmsKeyId: string }): string | null {
  if (input.ssekmsKeyId !== "" && input.serverSideEncryption !== "aws:kms") {
    return "A KMS key id is only used when server-side encryption is aws:kms.";
  }
  if (input.serverSideEncryption === "aws:kms" && input.ssekmsKeyId === "") {
    return "aws:kms without a key id means " + '"let the endpoint pick the key"; set a key id or use AES256.';
  }
  return null;
}
