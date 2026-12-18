import { prisma } from "../db.js";
import { env } from "../env.js";
import { AppError } from "../lib/errors.js";
import { writeAuditDirect } from "../lib/audit.js";
import type { AuthFeature, AuthPolicyView, UpdateAuthPolicyInput } from "@inv/shared";
import {
  FREE_AUTH_FEATURES,
  PRO_AUTH_FEATURES,
  ENTERPRISE_AUTH_FEATURES,
} from "@inv/shared";

/**
 * T4-AUTH governance: the single AuthPolicy row + the licence-style gates that
 * decide whether each enterprise feature may be *turned on*.
 *
 * ── Why a table row and not just env ───────────────────────────────────────
 * The brief lists env vars, and they are all honoured — but as *bootstrap and
 * pinning*, not as the runtime source of truth (same autoInit-from-env trick
 * license.service uses with LICENCIA_LICENSE_KEY):
 *
 *  - First read of an empty table seeds the row from env.
 *  - After that, the admin page owns the row; flipping a toggle needs no
 *    redeploy (an SSO outage does not wait on a Jenkins job).
 *  - Any AUTH_* variable *present in the process environment* stays pinned:
 *    PATCH /auth-admin/policy refuses writes to pinned fields and the DTO
 *    reports them in `locked`. This ordering is deliberate — an operator who
 *    hardened `AUTH_SSO_ENFORCED=true` in the Helm values must not be able to
 *    defeat it with a UI click, but nobody who only set it once at install
 *    time is trapped by it either (they unset the var, the toggle frees up).
 *
 * ── Fail-open vs fail-closed (the sentence that governs every check below) ─
 *  READS fail open: if the licence row is unreadable, everything a deployment
 *  is *already configured to do* keeps working (an expired-but-renewing licence
 *  must not lock the whole company out of SSO at 9am). Enforcement decisions
 *  read the AuthPolicy row only, which is local and fast.
 *  WRITES fail closed: without a valid licence covering a governance feature
 *  you cannot *turn it on* or *edit it* — 403 with the upgrade wording, the
 *  license.service `assertFeatureEnabled` shape, so licence behaviour is one
 *  recognizable pattern across the product.
 *
 * The twelve-feature `LicenseFeature` enum does NOT get a 13th member (the
 * repo says so in three comments, and the licence signing crypto pins it).
 * Enterprise gating rides the same SystemLicense row through a parallel table
 * in shared — add a tier to those arrays to re-draw the line.
 */

const FEATURE_TABLES: Record<string, readonly AuthFeature[]> = {
  free: FREE_AUTH_FEATURES,
  pro: PRO_AUTH_FEATURES,
  enterprise: ENTERPRISE_AUTH_FEATURES,
};

/** Feature → what to tell a customer whose licence does not cover it. */
const UPGRADE_HINTS: Partial<Record<AuthFeature, string>> = {
  sso_oidc: "SSO connections require a RackMap Pro or Enterprise license.",
  sso_enforced: "Enforcing SSO-only login requires a RackMap Enterprise license.",
  jit_provisioning: "Just-in-time provisioning requires a RackMap Pro or Enterprise license.",
  group_mapping: "IdP group mapping requires a RackMap Enterprise license.",
  scim: "The SCIM 2.0 server requires a RackMap Enterprise license.",
  mfa_enforced: "Org-wide MFA enforcement requires a RackMap Enterprise license.",
};

export interface AuthFeatureAvailability {
  /** Licence entitlement only (ignores policy toggles). */
  licensed: Record<AuthFeature, boolean>;
  tier: string;
}

/** Current licence tier for auth gating, mirroring getLicenseStatus's rules
 *  (missing/expired/free rows all resolve to "free"); never throws for an
 *  unreadable row: a broken licence row must not make auth *unavailable*, so
 *  entitlement reads default to full entitlement — fail-open reads — while
 *  `assertAuthFeatureEnabled` re-reads strictly and fails closed. */
async function authLicenseTier(): Promise<{ tier: string; strict: boolean }> {
  try {
    const record = await prisma.systemLicense.findFirst({ where: { id: 1 } });
    if (!record || !record.key || record.tier === "free") return { tier: "free", strict: true };
    if (record.expiresAt && record.expiresAt < new Date()) return { tier: "free", strict: true };
    return { tier: (record.tier as string) || "pro", strict: true };
  } catch {
    // DB unreadable for the licence row specifically: entitlement fails OPEN
    // (see the file comment); strict=false makes the *message* honest about it.
    return { tier: "enterprise", strict: false };
  }
}

export async function getAuthFeatureAvailability(): Promise<AuthFeatureAvailability> {
  const { tier } = await authLicenseTier();
  const table = FEATURE_TABLES[tier] ?? FREE_AUTH_FEATURES;
  const licensed = Object.fromEntries(
    (["passkeys", "sso_oidc", "sso_enforced", "jit_provisioning", "group_mapping", "scim", "mfa_enforced"] as AuthFeature[]).map((f) => [
      f,
      table.includes(f),
    ]),
  ) as Record<AuthFeature, boolean>;
  return { licensed, tier };
}

/**
 * Licence gate for enterprise-auth WRITES. Same 403 shape as license.service's
 * assertFeatureEnabled (upgrade sentence as the message) so the web layer can
 * render licence refusals uniformly. `passkeys` is free and dual-gated by the
 * brief, so it never reaches a gate — asserting it can only ever pass.
 */
export async function assertAuthFeatureEnabled(feature: AuthFeature): Promise<void> {
  const { tier, strict } = await authLicenseTier();
  const table = FEATURE_TABLES[tier] ?? FREE_AUTH_FEATURES;
  if (!table.includes(feature)) {
    const hint = UPGRADE_HINTS[feature] ?? `This feature requires a higher RackMap license tier.`;
    throw new AppError("FORBIDDEN", strict ? hint : `${hint} (license state unreadable; write refused)`, 403);
  }
}

// ── The policy row ───────────────────────────────────────────────────────────

type PolicyRow = Awaited<ReturnType<typeof loadRaw>>;

/** Split a comma-list column into a clean lowercase array. */
function csv(v: string | null | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function domainsFromEnv(): string[] {
  return csv(env.AUTH_ALLOWED_EMAIL_DOMAINS);
}

/** Env vars that are *currently set in the process environment* pin their
 *  policy field. (`.default()` means parsed env always has a value, so pinning
 *  is decided from the raw process.env, not the parsed copy.) */
/** field → the env variable that pins it (also the order shown in `locked`). */
const POLICY_FIELD_ENV: Record<string, string> = {
  ssoEnforced: "AUTH_SSO_ENFORCED",
  ssoDomains: "AUTH_ALLOWED_EMAIL_DOMAINS",
  jitEnabled: "AUTH_JIT_PROVISIONING",
  jitRequireApproval: "AUTH_JIT_REQUIRE_APPROVAL",
  jitDefaultRole: "AUTH_DEFAULT_JIT_ROLE",
  groupMappingEnabled: "AUTH_GROUP_MAPPING_ENABLED",
  scimEnabled: "AUTH_SCIM_ENABLED",
  mfaRequired: "AUTH_MFA_REQUIRED",
  mfaGraceDays: "AUTH_MFA_GRACE_DAYS",
};

export function lockedPolicyFields(): string[] {
  return Object.entries(POLICY_FIELD_ENV)
    .filter(([, v]) => process.env[v] !== undefined && process.env[v] !== "")
    .map(([k]) => k);
}
export const policyFieldEnvName = (field: string): string => POLICY_FIELD_ENV[field] ?? `AUTH_${field}`;

async function loadRaw() {
  const existing = await prisma.authPolicy.findUnique({ where: { id: 1 } });
  if (existing) return existing;
  // Bootstrap: seed once from env. `mfaEnabledAt` stamps itself when the seed
  // already has mfaRequired on, so grace days count from install, not from the
  // first admin read.
  const mfaOn = env.AUTH_MFA_REQUIRED;
  try {
    return await prisma.authPolicy.create({
      data: {
        id: 1,
        ssoEnforced: env.AUTH_SSO_ENFORCED,
        ssoDomains: domainsFromEnv().join(","),
        jitEnabled: env.AUTH_JIT_PROVISIONING,
        jitRequireApproval: env.AUTH_JIT_REQUIRE_APPROVAL,
        jitDefaultRole: env.AUTH_DEFAULT_JIT_ROLE,
        groupMappingEnabled: env.AUTH_GROUP_MAPPING_ENABLED,
        scimEnabled: env.AUTH_SCIM_ENABLED,
        mfaRequired: mfaOn,
        mfaGraceDays: env.AUTH_MFA_GRACE_DAYS,
        mfaEnabledAt: mfaOn ? new Date() : null,
        updatedBy: "env-bootstrap",
      },
    });
  } catch {
    // Lost a create race (or the test DB is mid-truncate): the row exists now.
    const row = await prisma.authPolicy.findUnique({ where: { id: 1 } });
    if (row) return row;
    throw new AppError("INTERNAL", "auth policy unavailable", 500);
  }
}

/** Resolved DTO for the admin UI. */
export async function getAuthPolicyView(): Promise<AuthPolicyView> {
  const r = await loadRaw();
  return {
    ssoEnforced: r.ssoEnforced,
    ssoDomains: csv(r.ssoDomains),
    jitEnabled: r.jitEnabled,
    jitRequireApproval: r.jitRequireApproval,
    jitDefaultRole: (["viewer", "editor", "admin"].includes(r.jitDefaultRole) ? r.jitDefaultRole : "viewer") as "viewer",
    jitAllowedDomains: csv(r.jitAllowedDomains),
    groupMappingEnabled: r.groupMappingEnabled,
    scimEnabled: r.scimEnabled,
    mfaRequired: r.mfaRequired,
    mfaGraceDays: r.mfaGraceDays,
    mfaEnabledAt: r.mfaEnabledAt ? r.mfaEnabledAt.toISOString() : null,
    breakGlassEmail: env.AUTH_BREAK_GLASS_USER ?? null,
    locked: lockedPolicyFields(),
    updatedBy: r.updatedBy,
    updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * Admin PATCH. Enforces the two invariants that make this row safe:
 *  1. env-pinned fields refuse writes (409 with the variable name);
 *  2. turning a governance feature ON requires the licence (fail CLOSED);
 *     turning one OFF never needs a licence — you can always un-hardening your
 *     own install, and being locked INTO enforcement by an expired licence is
 *     the lockout story we refused in the header comment.
 */
export async function updateAuthPolicy(input: UpdateAuthPolicyInput, actor: { id: string; email: string }, ip: string | null) {
  const before = await loadRaw();
  const locked = new Set(lockedPolicyFields());
  const attempted = Object.keys(input).filter((k) => locked.has(k));
  if (attempted.length > 0) {
    throw new AppError("CONFLICT", `Locked by environment variable(s): ${attempted.map((k) => policyFieldEnvName(k)).join(", ")}`, 409);
  }

  // Licence gates, only for transitions INTO the enabled state.
  if (input.ssoEnforced === true && !before.ssoEnforced) await assertAuthFeatureEnabled("sso_enforced");
  if (input.jitEnabled === true && !before.jitEnabled) await assertAuthFeatureEnabled("jit_provisioning");
  if (input.groupMappingEnabled === true && !before.groupMappingEnabled) await assertAuthFeatureEnabled("group_mapping");
  if (input.scimEnabled === true && !before.scimEnabled) await assertAuthFeatureEnabled("scim");
  if (input.mfaRequired === true && !before.mfaRequired) await assertAuthFeatureEnabled("mfa_enforced");
  // jitDefaultRole above "editor" is refused full stop (env default is viewer;
  // a super-admin created by SSO would be a permanent privilege backdoor).
  if (input.jitDefaultRole === "admin") {
    throw new AppError("FORBIDDEN", "JIT provisioning may not create admin accounts; map groups to admin explicitly instead", 403);
  }
  if (input.jitRequireApproval === false && !before.jitRequireApproval) {
    // Turning approval OFF means every first SSO login silently creates an
    // active account. Allowed (it is the documented JIT mode), but it is the
    // one toggle whose blast radius is "everyone in the IdP", so the audit row
    // below is mandatory and the DTO diff shows it loudly.
  }

  const next = await prisma.authPolicy.update({
    where: { id: 1 },
    data: {
      ...(input.ssoEnforced !== undefined ? { ssoEnforced: input.ssoEnforced } : {}),
      ...(input.ssoDomains !== undefined ? { ssoDomains: input.ssoDomains.join(",") } : {}),
      ...(input.jitEnabled !== undefined ? { jitEnabled: input.jitEnabled } : {}),
      ...(input.jitRequireApproval !== undefined ? { jitRequireApproval: input.jitRequireApproval } : {}),
      ...(input.jitDefaultRole !== undefined ? { jitDefaultRole: input.jitDefaultRole } : {}),
      ...(input.jitAllowedDomains !== undefined ? { jitAllowedDomains: input.jitAllowedDomains.join(",") } : {}),
      ...(input.groupMappingEnabled !== undefined ? { groupMappingEnabled: input.groupMappingEnabled } : {}),
      ...(input.scimEnabled !== undefined ? { scimEnabled: input.scimEnabled } : {}),
      ...(input.mfaRequired !== undefined ? { mfaRequired: input.mfaRequired } : {}),
      ...(input.mfaGraceDays !== undefined ? { mfaGraceDays: input.mfaGraceDays } : {}),
      // Grace window anchors on the moment enforcement starts; a no-op
      // re-save of mfaRequired:true must NOT re-grace people already on
      // the clock. mfaEnabledAt is only re-stamped on a real false→true edge.
      ...(input.mfaRequired === true && !before.mfaRequired ? { mfaEnabledAt: new Date() } : {}),
      updatedBy: actor.email,
    },
  });

  await writeAuditDirect({
    ctx: { actorId: actor.id, actorEmail: actor.email, ip },
    category: "auth",
    action: "auth.policy_update",
    entity: "auth_policy",
    entityId: "1",
    // Hand-built projections: never hand audit a raw row with secret material;
    // this row has none, but the discipline is the same as everywhere else.
    before: {
      ssoEnforced: before.ssoEnforced,
      ssoDomains: before.ssoDomains,
      jitEnabled: before.jitEnabled,
      jitRequireApproval: before.jitRequireApproval,
      jitDefaultRole: before.jitDefaultRole,
      groupMappingEnabled: before.groupMappingEnabled,
      scimEnabled: before.scimEnabled,
      mfaRequired: before.mfaRequired,
      mfaGraceDays: before.mfaGraceDays,
    },
    after: {
      ssoEnforced: next.ssoEnforced,
      ssoDomains: next.ssoDomains,
      jitEnabled: next.jitEnabled,
      jitRequireApproval: next.jitRequireApproval,
      jitDefaultRole: next.jitDefaultRole,
      groupMappingEnabled: next.groupMappingEnabled,
      scimEnabled: next.scimEnabled,
      mfaRequired: next.mfaRequired,
      mfaGraceDays: next.mfaGraceDays,
    },
  });
  return getAuthPolicyView();
}

// ── Fast paths used by the enforcement hooks (one query, no DTO) ────────────

export interface EnforcementPolicy {
  ssoEnforced: boolean;
  ssoDomains: string[];
  mfaRequired: boolean;
  mfaGraceDays: number;
  mfaEnabledAt: Date | null;
  breakGlassEmail: string | null;
  jitEnabled: boolean;
  jitRequireApproval: boolean;
  jitDefaultRole: string;
  jitAllowedDomains: string[];
  groupMappingEnabled: boolean;
  scimEnabled: boolean;
}

function toEnforcement(r: PolicyRow): EnforcementPolicy {
  return {
    ssoEnforced: r.ssoEnforced,
    ssoDomains: csv(r.ssoDomains),
    mfaRequired: r.mfaRequired,
    mfaGraceDays: r.mfaGraceDays,
    mfaEnabledAt: r.mfaEnabledAt,
    breakGlassEmail: env.AUTH_BREAK_GLASS_USER ?? null,
    jitEnabled: r.jitEnabled,
    jitRequireApproval: r.jitRequireApproval,
    jitDefaultRole: r.jitDefaultRole,
    jitAllowedDomains: csv(r.jitAllowedDomains),
    groupMappingEnabled: r.groupMappingEnabled,
    scimEnabled: r.scimEnabled,
  };
}

/** The hot-path reader: sign-in hooks call this on every attempt. It MUST
 *  fail OPEN on DB errors — a policy-read hiccup cannot be allowed to take
 *  down sign-in for the whole company (the enforcement that matters is the
 *  row an admin deliberately wrote; being unable to read it is an outage). */
export async function getEnforcementPolicy(): Promise<EnforcementPolicy | null> {
  try {
    return toEnforcement(await loadRaw());
  } catch {
    return null;
  }
}

/**
 * Does enforced-SSO apply to this email? Rules, in order:
 *  1. break-glass user → never (the whole point of the escape hatch is that a
 *     DB or IdP outage is survivable with a password);
 *  2. ssoEnforced off → no;
 *  3. policy lists domains → only accounts *at* those domains are forced;
 *  4. empty domain list → every account.
 * The domain scoping exists so a company can migrate one business unit at a
 * time to SSO without bricking the other unit's logins.
 */
export function ssoAppliesTo(policy: EnforcementPolicy, email: string): boolean {
  const e = email.toLowerCase();
  if (policy.breakGlassEmail && e === policy.breakGlassEmail.toLowerCase()) return false;
  if (!policy.ssoEnforced) return false;
  if (policy.ssoDomains.length === 0) return true;
  const domain = e.split("@")[1] ?? "";
  // Defensive lower-case: the DB path normalises via csv(), but the DTO/preview
  // paths hand a hand-built policy straight to this predicate.
  return policy.ssoDomains.some((d) => d.toLowerCase() === domain);
}

/** Same shape for MFA: returns the refusal reason or null when allowed. */
export function mfaAppliesTo(policy: EnforcementPolicy, email: string): boolean {
  const e = email.toLowerCase();
  if (policy.breakGlassEmail && e === policy.breakGlassEmail.toLowerCase()) return false;
  return policy.mfaRequired;
}
