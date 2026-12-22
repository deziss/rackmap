import { z } from "zod";

/**
 * T1-2 — scheduled SSH credential rotation for legacy hosts.
 *
 * Two policy kinds share one engine (`rotation_policy.policy_type`):
 *  - `deploy_keypair`: RackMap generates a fresh keypair, appends the public
 *    half as a RackMap-tagged line to the resolved authorised_keys file,
 *    VERIFIES a key-only login with the new key before trusting it, moves the
 *    old key to `previous` for `graceMinutes`, then removes ONLY RackMap-tagged
 *    lines from authorised_keys.
 *  - `vault_password`: RackMap generates a strong password, applies it through
 *    the existing exec path (`chpasswd` over a stdin pipe — never argv),
 *    verifies a password login with the NEW secret, and only then updates
 *    `Server.passwordEnc`. Superseded passwords stay decryptable in
 *    `server_rotated_password` until retention removes them.
 *
 * SECURITY INVARIANT: no API response, log line, history row or audit payload
 * ever contains a private key or a password. `fingerprint` for a keypair is the
 * OpenSSH SHA256 fingerprint; for a password it is a keyed SHA-256 of the
 * secret, which lets an operator answer "is this the password I have?" without
 * the secret ever leaving the server side.
 *
 * Policy storage deliberately has NO key-type / password-length / target-user
 * columns: those are per-run options (rotate-now body) or derived from the host
 * inventory, so a policy edit cannot silently change what gets deployed.
 */

export const ROTATION_POLICY_TYPES = ["deploy_keypair", "vault_password"] as const;
export type RotationPolicyType = (typeof ROTATION_POLICY_TYPES)[number];

export const ROTATION_KEY_TYPES = ["ssh-ed25519", "rsa_3072", "rsa_4096", "ecdsa_256"] as const;
export type RotationKeyType = (typeof ROTATION_KEY_TYPES)[number];

/** current | previous | expired | void — see the RotationKey model docstring. */
export const ROTATION_KEY_STATUSES = ["current", "previous", "expired", "void"] as const;
export type RotationKeyStatus = (typeof ROTATION_KEY_STATUSES)[number];

export const ROTATION_RUN_STATUSES = ["ok", "failed", "skipped"] as const;
export type RotationRunStatus = (typeof ROTATION_RUN_STATUSES)[number];

export const ROTATION_RETENTION_MODES = ["count", "days"] as const;
export type RotationRetentionMode = (typeof ROTATION_RETENTION_MODES)[number];

export const ROTATION_RUN_SOURCES = ["manual", "scheduled", "sweeper"] as const;
export type RotationRunSource = (typeof ROTATION_RUN_SOURCES)[number];

export const ROTATION_HISTORY_KINDS = ["key", "password"] as const;
export type RotationHistoryKind = (typeof ROTATION_HISTORY_KINDS)[number];

/** %-escapes understood in `authorizedKeysPath` (OpenSSH sshd_config syntax). */
export const ROTATION_PATH_ESCAPES_HINT = "%h = home, %u = user, %f = authorised_keys file";

const cronField = z
  .string()
  .trim()
  .min(5)
  .max(200)
  .describe("Standard cron expression, 5 fields (minute hour dom month dow)");

const ianaTimezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .describe(`IANA timezone name, e.g. "Asia/Kolkata" (croner handles DST)`);

// Absolute path, ~-relative or %-escape form only. Rejecting quotes, whitespace,
// backticks, `$` and backslashes is what lets the engine single-quote the value
// inside the remote shell snippet without any possibility of interpolation.
const authorizedKeysPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(
    /^(?:~|%h)\/[^\s"'`$\\]*$|^\/[^\s"'`$\\]*$/,
    `authorised_keys path must be absolute or ~/… / %h/… (${ROTATION_PATH_ESCAPES_HINT})`,
  );

const unixUserSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z_][a-z0-9_-]*\$?$/, "targetUser must be a plain unix username");

export const UpsertRotationPolicySchema = z
  .object({
    serverId: z.coerce.number().int().positive(),
    policyType: z.enum(ROTATION_POLICY_TYPES).default("deploy_keypair"),
    enabled: z.boolean().default(true),

    scheduleCron: cronField,
    timezone: ianaTimezone.default("UTC"),

    /** Grace window (minutes) the superseded credential keeps working. */
    graceMinutes: z.coerce.number().int().min(0).max(43200).default(1440),

    /** How much history to keep before rows are purged. */
    retention: z.enum(ROTATION_RETENTION_MODES).default("count"),
    retentionCount: z.coerce.number().int().min(1).max(1000).default(5),
    retentionDays: z.coerce.number().int().min(1).max(3650).default(30),

    /** Keypair policies only: which authorised_keys file to edit. */
    authorizedKeysPath: authorizedKeysPathSchema.default("%h/.ssh/authorized_keys"),

    /**
     * Optional port rotation. The key is installed and verified on the CURRENT
     * port first, sshd_config is then updated (listen address kept as-is), and
     * `Server.sshPort` is only persisted after a verified login on the new
     * port — otherwise the previous port is restored and the run fails loudly.
     */
    sshPort: z.coerce.number().int().min(1).max(65535).optional(),

    /** Compare-and-set: writes refuse with 412 when this is stale. */
    expectedVersion: z.coerce.number().int().min(0).optional(),

    /** Why this policy exists, recorded verbatim in the audit trail. */
    reason: z.string().trim().min(3).max(300).optional(),
  })
  .strict();
export type UpsertRotationPolicy = z.infer<typeof UpsertRotationPolicySchema>;

/** PATCH-style update: every field optional, but `expectedVersion` mandatory. */
export const UpdateRotationPolicySchema = z
  .object({
    policyType: z.enum(ROTATION_POLICY_TYPES).optional(),
    enabled: z.boolean().optional(),
    scheduleCron: cronField.optional(),
    timezone: ianaTimezone.optional(),
    graceMinutes: z.coerce.number().int().min(0).max(43200).optional(),
    retention: z.enum(ROTATION_RETENTION_MODES).optional(),
    retentionCount: z.coerce.number().int().min(1).max(1000).optional(),
    retentionDays: z.coerce.number().int().min(1).max(3650).optional(),
    authorizedKeysPath: authorizedKeysPathSchema.optional(),
    // `null` clears the port rotation; omitting it leaves it untouched.
    sshPort: z.coerce.number().int().min(1).max(65535).nullable().optional(),
    expectedVersion: z.coerce.number().int().min(0),

    /** What changed and why, recorded verbatim in the audit trail. */
    reason: z.string().trim().min(3).max(300).optional(),
  })
  .strict();
export type UpdateRotationPolicy = z.infer<typeof UpdateRotationPolicySchema>;

export const ListRotationPoliciesQuerySchema = z.object({
  policyType: z.enum(ROTATION_POLICY_TYPES).optional(),
  enabled: z.coerce.boolean().optional(),
  /** Matches hostname or address, case-insensitively. */
  search: z.string().trim().max(200).optional(),
  /** Restrict to hosts carrying every one of these tags. */
  tags: z
    .string()
    .max(2000)
    .optional()
    .describe("comma-separated tag names; host must carry ALL of them"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListRotationPoliciesQuery = z.infer<typeof ListRotationPoliciesQuerySchema>;

export const RotateNowSchema = z
  .object({
    /**
     * Rotate even when the schedule is not due. Manual calls default to true
     * (an operator pressed the button); the scheduler passes false so a
     * duplicated tick can never rotate twice.
     */
    force: z.boolean().default(true),
    reason: z.string().trim().min(3).max(300).optional(),
    expectedVersion: z.coerce.number().int().min(0).optional(),

    /** Per-run overrides for a `deploy_keypair` policy. */
    keyType: z.enum(ROTATION_KEY_TYPES).optional(),
    /**
     * Account owning authorised_keys; defaults to the host's inventory user.
     * Never accepted from a stored policy — it is validated again server-side
     * against `/etc/passwd` before anything is written.
     */
    targetUser: unixUserSchema.optional(),

    /** Per-run overrides for a `vault_password` policy. */
    passwordLength: z.coerce.number().int().min(12).max(128).optional(),
    passwordRequireSymbols: z.boolean().optional(),
    /**
     * Keep `Server.passwordEnc` (and the linked vault entry) in sync after a
     * successful password rotation. Default true; switching it off leaves the
     * host's stored login secret pointing at the PREVIOUS password, which is
     * still valid until the next rotation — never do it silently.
     */
    updateStoredPassword: z.boolean().optional(),
  })
  .strict();
export type RotateNow = z.infer<typeof RotateNowSchema>;

export const RemoveRotationKeySchema = z
  .object({
    /**
     * Also remove the line from authorised_keys over SSH. Default true; set
     * false only when the host is unreachable and the row must be voided.
     */
    removeAuthorizedKeyLine: z.boolean().default(true),
  })
  .strict();
export type RemoveRotationKey = z.infer<typeof RemoveRotationKeySchema>;

export const ListRotationHistoryQuerySchema = z.object({
  kind: z.enum(ROTATION_HISTORY_KINDS).optional(),
  status: z.enum(ROTATION_KEY_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type ListRotationHistoryQuery = z.infer<typeof ListRotationHistoryQuerySchema>;

export const ChangeRotationPasswordSchema = z
  .object({
    /** Change the password now, outside any policy. Requires rotation.rotate. */
    passwordLength: z.coerce.number().int().min(12).max(128).default(24),
    requireSymbols: z.boolean().default(true),
    updateStoredPassword: z.boolean().default(true),
    reason: z.string().trim().min(3).max(300).optional(),
  })
  .strict();
export type ChangeRotationPassword = z.infer<typeof ChangeRotationPasswordSchema>;

/**
 * Result of one rotation run (manual or scheduled). `fingerprint` identifies
 * the NEW credential, `supersededFingerprint` the one now inside its grace
 * window, `removedFingerprint` the one actually deleted from authorised_keys.
 * No secret material ever appears in this object.
 */
export const RotateNowResultSchema = z.object({
  ok: z.boolean(),
  serverId: z.number().int(),
  policyId: z.number().int().optional(),
  policyType: z.enum(ROTATION_POLICY_TYPES),
  source: z.enum(ROTATION_RUN_SOURCES).optional(),
  revision: z.number().int().optional(),
  fingerprint: z.string().optional(),
  supersededFingerprint: z.string().optional(),
  removedFingerprint: z.string().optional(),
  sshPort: z.number().int().optional(),
  previousSshPort: z.number().int().optional(),
  graceExpiresAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  version: z.number().int().optional(),
  /** Human-readable failure reason; safe to show in the UI and audit trail. */
  error: z.string().optional(),
});
export type RotateNowResult = z.infer<typeof RotateNowResultSchema>;

/**
 * API view of a policy. Never contains key or password material; `active*`
 * fields are derived from the single `current` history row, `gracePending`
 * from the single `previous` row.
 */
export const RotationPolicyViewSchema = z.object({
  id: z.number().int(),
  serverId: z.number().int(),
  serverHostname: z.string(),
  serverAddress: z.string(),
  serverOs: z.string(),
  serverTags: z.array(z.string()),
  serverSshPort: z.number().int(),

  policyType: z.enum(ROTATION_POLICY_TYPES),
  enabled: z.boolean(),
  scheduleCron: z.string(),
  timezone: z.string(),
  graceMinutes: z.number().int(),
  retention: z.enum(ROTATION_RETENTION_MODES),
  retentionCount: z.number().int(),
  retentionDays: z.number().int(),
  authorizedKeysPath: z.string(),
  sshPort: z.number().int().nullable(),

  lastRotatedAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  lastStatus: z.enum(ROTATION_RUN_STATUSES).nullable(),
  lastError: z.string().nullable(),
  version: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),

  /** Fingerprint of the currently installed credential (null before first run). */
  activeFingerprint: z.string().nullable(),
  activeRevision: z.number().int().nullable(),
  activeKeyType: z.string().nullable(),
  /** True while a superseded credential is still inside its grace window. */
  gracePending: z.boolean(),
  graceExpiresAt: z.string().nullable(),
  historyCount: z.number().int(),
  /** Up to 3 upcoming runs computed from scheduleCron + timezone. */
  nextRuns: z.array(z.string()).default([]),
});
export type RotationPolicyView = z.infer<typeof RotationPolicyViewSchema>;

/** A host with (or without) a policy — the list page is host-centric. */
export const RotationServerStatusSchema = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  address: z.string(),
  os: z.string(),
  sshPort: z.number().int(),
  user: z.string(),
  tags: z.array(z.string()),
  hasStoredPassword: z.boolean(),
  hasPolicy: z.boolean(),
  policyId: z.number().int().nullable(),
  policyType: z.enum(ROTATION_POLICY_TYPES).nullable(),
  enabled: z.boolean().nullable(),
  lastRotatedAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  lastStatus: z.enum(ROTATION_RUN_STATUSES).nullable(),
  lastError: z.string().nullable(),
  activeFingerprint: z.string().nullable(),
  gracePending: z.boolean(),
});
export type RotationServerStatus = z.infer<typeof RotationServerStatusSchema>;

export const RotationPolicyPageSchema = z.object({
  items: z.array(RotationPolicyViewSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});
export type RotationPolicyPage = z.infer<typeof RotationPolicyPageSchema>;

/**
 * History row as returned to the UI. Private keys and passwords are never
 * included; the same shape backs the `rotation.run` audit payload.
 */
export const RotationHistoryEntrySchema = z.object({
  id: z.number().int(),
  kind: z.enum(ROTATION_HISTORY_KINDS),
  revision: z.number().int(),
  status: z.enum(ROTATION_KEY_STATUSES),
  fingerprint: z.string(),
  keyType: z.string().nullable(),
  authorizedKeysPath: z.string().nullable(),
  newSshPort: z.number().int().nullable(),
  supersededById: z.number().int().nullable(),
  supersededAt: z.string().nullable(),
  graceExpiresAt: z.string().nullable(),
  installedAt: z.string(),
  removedAt: z.string().nullable(),
});
export type RotationHistoryEntry = z.infer<typeof RotationHistoryEntrySchema>;

export const RotationHistoryPageSchema = z.object({
  items: z.array(RotationHistoryEntrySchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});
export type RotationHistoryPage = z.infer<typeof RotationHistoryPageSchema>;
