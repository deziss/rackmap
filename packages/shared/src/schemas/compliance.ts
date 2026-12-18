import { z } from "zod";
import { CursorQuery } from "./common.js";

/**
 * Compliance policies — desired state, not just drift snapshots (T2-4).
 *
 * Drift answers "what changed on this host since its baseline". Compliance
 * answers "what must be true on every applicable host, and who is currently
 * violating it" — PermitRootLogin no, NTP synchronized, timezone correct — plus
 * a fleet score and an exportable evidence pack.
 *
 * Checks are a CLOSED set with fixed read-only commands. A policy never stores
 * shell: `checkKind` selects one of the three interpreters in
 * apps/api/src/services/compliance/check-engine.ts and `checkArgs` is validated
 * against that kind's zod schema at the API boundary before the engine ever
 * sees it. Nothing user-supplied is interpolated into a remote command.
 *
 * Verdict semantics — the reason this feature is trustworthy or not:
 *   pass         the host answered and the answer matches the expectation
 *   fail         the host answered and the answer contradicts the expectation
 *   unsupported  the host answered, but this check cannot be evaluated on it
 *                (no `sshd -T` and no readable sshd_config, missing binary, a
 *                value the engine refuses to interpret). unsupported is NEVER
 *                counted as pass and never resolved as compliance anywhere.
 *   unknown      the host did not answer (SSH failure / truncated transcript),
 *                i.e. absence of information, not a verdict.
 */

/** The closed set of check kinds. A policy can only assert one of these. */
export const COMPLIANCE_CHECK_KINDS = ["sshd_option", "ntp_synchronized", "timezone"] as const;
export type ComplianceCheckKind = (typeof COMPLIANCE_CHECK_KINDS)[number];

/** Verdict of one policy on one host. See the semantics block above. */
export const COMPLIANCE_STATUSES = ["pass", "fail", "unsupported", "unknown"] as const;
export type ComplianceStatus = (typeof COMPLIANCE_STATUSES)[number];

export const COMPLIANCE_SEVERITIES = ["info", "warning", "critical"] as const;
export type ComplianceSeverity = (typeof COMPLIANCE_SEVERITIES)[number];

/** How `scopeValues` of a policy is read. */
export const COMPLIANCE_SCOPES = ["all", "tag", "environment", "location"] as const;
export type ComplianceScope = (typeof COMPLIANCE_SCOPES)[number];

/**
 * sshd options a policy may constrain. Deliberately the four the roadmap names
 * and nothing else: `sshd -T` prints ~200 options, but a closed list keeps the
 * expected-value validation honest (per-option value domains below).
 */
export const SSHD_POLICY_OPTIONS = [
  "PermitRootLogin",
  "PasswordAuthentication",
  "PermitEmptyPasswords",
  "X11Forwarding",
] as const;
export type SshdPolicyOption = (typeof SSHD_POLICY_OPTIONS)[number];

/** OpenSSH values each option accepts (the effective-value grammar). */
const SSHD_EXPECTED: Record<SshdPolicyOption, readonly string[]> = {
  PermitRootLogin: ["yes", "no", "prohibit-password", "forced-commands-only"],
  PasswordAuthentication: ["yes", "no"],
  PermitEmptyPasswords: ["yes", "no"],
  X11Forwarding: ["yes", "no"],
};

// ─── Per-kind check arguments (discriminated on checkKind) ──────────────────

const SshdOptionCheck = z
  .object({
    kind: z.literal("sshd_option"),
    option: z.enum(SSHD_POLICY_OPTIONS),
    expected: z.string().min(1).max(64),
  })
  .superRefine((v, ctx) => {
    if (!(SSHD_EXPECTED[v.option] as readonly string[]).includes(v.expected)) {
      ctx.issues.push({
        code: "custom",
        input: v.expected,
        path: ["expected"],
        message: `${v.option} accepts ${SSHD_EXPECTED[v.option].join(", ")}`,
      });
    }
  });

export const CompliancePolicyCheck = z.discriminatedUnion("kind", [
  SshdOptionCheck,
  z.object({
    kind: z.literal("ntp_synchronized"),
  }),
  z.object({
    kind: z.literal("timezone"),
    /** IANA zone name, e.g. "Asia/Kolkata". Compared case-exactly after trim. */
    timezone: z
      .string()
      .min(2)
      .max(64)
      .regex(/^[A-Za-z]+(?:[_+-][A-Za-z]+)?(?:\/[A-Za-z0-9_+-]+)+$|^(?:UTC|GMT|Etc\/UTC)$/, "expected an IANA zone name like Asia/Kolkata or Etc/UTC"),
  }),
]);
export type CompliancePolicyCheck = z.infer<typeof CompliancePolicyCheck>;

/** Stored policy (DTO). `check` is the parsed `checkArgs` of the row. */
export const CompliancePolicyDto = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  check: CompliancePolicyCheck,
  scope: z.enum(COMPLIANCE_SCOPES),
  scopeValues: z.array(z.string()),
  severity: z.enum(COMPLIANCE_SEVERITIES),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdByEmail: z.string().nullable(),
  updatedByEmail: z.string().nullable(),
  /** Counts from the latest stored results (no new SSH run). */
  counts: z.object({
    pass: z.number().int(),
    fail: z.number().int(),
    unsupported: z.number().int(),
    unknown: z.number().int(),
    /** Servers the policy applies to right now (scope resolved). */
    applicable: z.number().int(),
    openViolations: z.number().int(),
    lastCheckedAt: z.string().nullable(),
  }),
});
export type CompliancePolicyDto = z.infer<typeof CompliancePolicyDto>;

export const CompliancePolicyListResponse = z.object({ items: z.array(CompliancePolicyDto) });
export type CompliancePolicyListResponse = z.infer<typeof CompliancePolicyListResponse>;

// ─── CRUD input ─────────────────────────────────────────────────────────────

export const CompliancePolicyCreate = z.object({
  name: z.string().min(2).max(120),
  description: z.string().max(500).optional(),
  check: CompliancePolicyCheck,
  scope: z.enum(COMPLIANCE_SCOPES).default("all"),
  /** Tag / environment / location NAMES (case-exact), empty when scope="all". */
  scopeValues: z.array(z.string().min(1).max(120)).max(100).default([]),
  severity: z.enum(COMPLIANCE_SEVERITIES).default("warning"),
  enabled: z.boolean().default(true),
}).superRefine((v, ctx) => {
  if (v.scope === "all" && v.scopeValues.length > 0) {
    ctx.issues.push({ code: "custom", input: v.scopeValues, message: 'scopeValues must be empty when scope is "all"' });
  }
  if (v.scope !== "all" && v.scopeValues.length === 0) {
    ctx.issues.push({ code: "custom", input: v.scopeValues, message: `scopeValues must list at least one value when scope is "${v.scope}"` });
  }
});
export type CompliancePolicyCreate = z.infer<typeof CompliancePolicyCreate>;

/** PUT: full replacement of the editable fields; `name` uniqueness is kept. */
export const CompliancePolicyUpdate = CompliancePolicyCreate;

// ─── Results ────────────────────────────────────────────────────────────────

/** {command, rawTruncated, interpretation, reason?} as stored in evidence. */
export const ComplianceEvidence = z.object({
  /** The FIXED read-only command (template) that produced this verdict. */
  command: z.string(),
  /** True when the raw capture hit the capture cap — evidence may be partial. */
  rawTruncated: z.boolean(),
  /** The engine's one-line reading of the raw output. */
  interpretation: z.string(),
  /** Why the check was unsupported / unknown, in one human sentence. */
  reason: z.string().optional(),
});
export type ComplianceEvidence = z.infer<typeof ComplianceEvidence>;

export const ComplianceResultDto = z.object({
  id: z.number().int(),
  policyId: z.number().int(),
  policyName: z.string(),
  checkKind: z.enum(COMPLIANCE_CHECK_KINDS),
  severity: z.enum(COMPLIANCE_SEVERITIES),
  serverId: z.number().int(),
  hostname: z.string(),
  status: z.enum(COMPLIANCE_STATUSES),
  evidence: ComplianceEvidence,
  checkedAt: z.string(),
});
export type ComplianceResultDto = z.infer<typeof ComplianceResultDto>;

export const ComplianceResultsQuery = CursorQuery.extend({
  policyId: z.coerce.number().int().positive().optional(),
  serverId: z.coerce.number().int().positive().optional(),
  status: z.enum(COMPLIANCE_STATUSES).optional(),
});
export type ComplianceResultsQuery = z.infer<typeof ComplianceResultsQuery>;

export const ComplianceResultListResponse = z.object({
  items: z.array(ComplianceResultDto),
  nextCursor: z.number().int().nullable(),
});
export type ComplianceResultListResponse = z.infer<typeof ComplianceResultListResponse>;

// ─── Fleet score ────────────────────────────────────────────────────────────

/**
 * Score = pass / (pass + fail) over the hosts where the check COULD be
 * evaluated. The denominator is honest: `unsupported` and `unknown` hosts are
 * excluded from both numerator and denominator (counting them as pass would be
 * the classic compliance lie, counting them as fail punishes hosts the probe
 * cannot read), and `coverage` = (pass + fail) / applicable says how much of
 * the fleet the number is actually about. A policy whose applicable set is
 * empty, or whose answers are all unsupported, scores null — no number, not 0
 * and not 100%.
 */
export const CompliancePolicyScore = z.object({
  policyId: z.number().int(),
  name: z.string(),
  checkKind: z.enum(COMPLIANCE_CHECK_KINDS),
  severity: z.enum(COMPLIANCE_SEVERITIES),
  enabled: z.boolean(),
  pass: z.number().int(),
  fail: z.number().int(),
  unsupported: z.number().int(),
  unknown: z.number().int(),
  applicable: z.number().int(),
  openViolations: z.number().int(),
  /** pass/(pass+fail), or null when the denominator is 0. NEVER includes unsupported. */
  score: z.number().nullable(),
  /** (pass+fail)/applicable, or null when applicable = 0. How much is really known. */
  coverage: z.number().nullable(),
  lastCheckedAt: z.string().nullable(),
});
export type CompliancePolicyScore = z.infer<typeof CompliancePolicyScore>;

export const ComplianceHostScore = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  applicable: z.number().int(),
  pass: z.number().int(),
  fail: z.number().int(),
  unsupported: z.number().int(),
  unknown: z.number().int(),
  openViolations: z.number().int(),
  /** pass/(pass+fail) across all enabled policies that apply to this host; null when no answer. */
  score: z.number().nullable(),
  /** Worst severity among currently-failing applicable policies, or null. */
  worstFailSeverity: z.enum(COMPLIANCE_SEVERITIES).nullable(),
  lastCheckedAt: z.string().nullable(),
});
export type ComplianceHostScore = z.infer<typeof ComplianceHostScore>;

export const ComplianceFleetScoreResponse = z.object({
  policies: z.array(CompliancePolicyScore),
  hosts: z.array(ComplianceHostScore),
  /** Same formula over every (policy, host) verdict pair, per host and per policy. */
  overall: z.object({
    pass: z.number().int(),
    fail: z.number().int(),
    unsupported: z.number().int(),
    unknown: z.number().int(),
    score: z.number().nullable(),
    openViolations: z.number().int(),
  }),
});
export type ComplianceFleetScoreResponse = z.infer<typeof ComplianceFleetScoreResponse>;

// ─── Scans ──────────────────────────────────────────────────────────────────

export const ComplianceScanResponse = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  results: z.array(ComplianceResultDto),
  /** Violations newly opened by THIS scan. */
  newViolations: z.number().int(),
  /** Violations closed (by a passing verdict) during THIS scan. */
  resolvedViolations: z.number().int(),
  /** False when the host did not answer — all results are then `unknown`. */
  answered: z.boolean(),
});
export type ComplianceScanResponse = z.infer<typeof ComplianceScanResponse>;

export const ComplianceFleetScan = z.object({
  serverIds: z.array(z.coerce.number().int().positive()).max(1000).optional(),
});
export type ComplianceFleetScan = z.infer<typeof ComplianceFleetScan>;

export const ComplianceFleetScanResponse = z.object({
  scanned: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  newViolations: z.number().int(),
  resolvedViolations: z.number().int(),
});
export type ComplianceFleetScanResponse = z.infer<typeof ComplianceFleetScanResponse>;

// ─── Violations ─────────────────────────────────────────────────────────────

export const ComplianceViolationDto = z.object({
  id: z.number(),
  policyId: z.number().int(),
  policyName: z.string(),
  severity: z.enum(COMPLIANCE_SEVERITIES),
  serverId: z.number().int(),
  hostname: z.string(),
  fromStatus: z.string(),
  evidence: ComplianceEvidence,
  detectedAt: z.string(),
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().nullable(),
});
export type ComplianceViolationDto = z.infer<typeof ComplianceViolationDto>;

export const ComplianceViolationsQuery = CursorQuery.extend({
  policyId: z.coerce.number().int().positive().optional(),
  serverId: z.coerce.number().int().positive().optional(),
  open: z
    .string()
    .optional()
    .transform((v) => (v === "true" ? true : v === "false" ? false : undefined)),
});
export type ComplianceViolationsQuery = z.infer<typeof ComplianceViolationsQuery>;

export const ComplianceViolationListResponse = z.object({
  items: z.array(ComplianceViolationDto),
  nextCursor: z.number().int().nullable(),
});
export type ComplianceViolationListResponse = z.infer<typeof ComplianceViolationListResponse>;

/** Per-host compliance view (server detail page + the table indicator). */
export const ServerComplianceResponse = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  /** pass/(pass+fail); null when the host answered nothing. unsupported never enters it. */
  score: z.number().nullable(),
  counts: z.object({
    pass: z.number().int(),
    fail: z.number().int(),
    unsupported: z.number().int(),
    unknown: z.number().int(),
    applicable: z.number().int(),
  }),
  results: z.array(ComplianceResultDto),
  violations: z.array(ComplianceViolationDto),
  lastCheckedAt: z.string().nullable(),
});
export type ServerComplianceResponse = z.infer<typeof ServerComplianceResponse>;
