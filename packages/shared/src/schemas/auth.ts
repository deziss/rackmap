import { z } from "zod";

/**
 * T4-AUTH enterprise auth — API contracts for the admin Authentication page,
 * the user-facing passkey/MFA surface, and the SCIM 2.0 server.
 *
 * Licence model here (see apps/api/src/services/auth-policy.service.ts for the
 * resolution rules): the twelve `LicenseFeature`s in ./license.ts are the Racks
 * estate-count feature flags and deliberately get no 13th member — enterprise
 * auth gates are a second axis keyed off the same license row, so the whole
 * gate can be re-worded (or the tier table re-drawn) without a breaking change
 * to `LicensePayload.features`. The names below are wire-stable strings like
 * the AuditActions; add, never renumber.
 */

/** Governance features gated by the license, in escalating order of power. */
export const AuthFeatureSchema = z.enum([
  /** Passkey sign-in for individual accounts — free, always on (dual-gate rule). */
  "passkeys",
  /** OIDC connections: admin-managed SSO sign-in. */
  "sso_oidc",
  /** Refusing password sign-in for people an enabled IdP owns. */
  "sso_enforced",
  /** Create-on-first-SSO-login. */
  "jit_provisioning",
  /** IdP group -> RackMap role mapping table. */
  "group_mapping",
  /** SCIM 2.0 server (out-of-band account lifecycle from the IdP). */
  "scim",
  /** Org-wide MFA enforcement. */
  "mfa_enforced",
] as const);
export type AuthFeature = z.infer<typeof AuthFeatureSchema>;

/** What each tier unlocks. `pro` adds nothing over free except passkey
 *  (already free — the map exists so the gate logic is table-driven, matching
 *  licence.service's PRO_FEATURES shape rather than a pile of ifs). */
export const FREE_AUTH_FEATURES: readonly AuthFeature[] = ["passkeys"];
export const PRO_AUTH_FEATURES: readonly AuthFeature[] = [
  ...FREE_AUTH_FEATURES,
  "sso_oidc",
  "jit_provisioning",
];
export const ENTERPRISE_AUTH_FEATURES: readonly AuthFeature[] = [
  ...PRO_AUTH_FEATURES,
  "sso_enforced",
  "group_mapping",
  "scim",
  "mfa_enforced",
];

/** An OIDC connection as the API returns it. There is no field that carries
 *  the secret: the client sees `hasSecret` and rotates blind, exactly like the
 *  object-store and NetBox integrations. This is a load-bearing invariant, not
 *  a DTO oversight — a list endpoint that leaks a client secret turns RBAC
 *  `authConfig.read` into credential theft. */
export const IdpConnectionSchema = z.object({
  id: z.number(),
  providerId: z.string(),
  displayName: z.string(),
  issuer: z.url(),
  clientId: z.string(),
  scopes: z.array(z.string()),
  subjectClaim: z.string(),
  groupClaim: z.string(),
  jitUpdateProfile: z.boolean(),
  enabled: z.boolean(),
  hasSecret: z.boolean(),
  lastCheckAt: z.string().nullable(),
  lastCheckOk: z.boolean().nullable(),
  lastCheckNote: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type IdpConnection = z.infer<typeof IdpConnectionSchema>;

export const CreateIdpConnectionSchema = z.object({
  providerId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,48}$/, "lowercase id: a-z 0-9 _ -"),
  displayName: z.string().trim().min(1).max(80),
  issuer: z
    .url()
    .refine(
      (u) => {
        // https always; plain http only for a loopback host (dev + the test
        // fake-IdP). No userinfo credentials — the outbound layer re-parses and
        // enforces everything; this is the "we told you so at validation time"
        // layer, so a bad issuer never reaches the DB. String parsing here
        // because @inv/shared compiles without DOM/Node URL globals.
        const match = /^(https?):\/\/([^/:?#]*)(.*)$/.exec(u);
        if (!match) return false;
        const host = match[2] ?? "";
        if (host.includes("@")) return false;
        const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
        return match[1] === "https" || loopback;
      },
      "issuer must be https with no embedded credentials (http only for localhost)",
    ),
  clientId: z.string().trim().min(1).max(255),
  clientSecret: z.string().trim().min(1).max(4096).optional(),
  scopes: z.array(z.string().regex(/^[a-zA-Z0-9_/.:-]{1,64}$/)).max(16).default(["openid", "email", "profile"]),
  enabled: z.boolean().default(true),
  subjectClaim: z.string().trim().min(1).max(64).default("sub"),
  groupClaim: z.string().trim().min(1).max(64).default("groups"),
  jitUpdateProfile: z.boolean().default(true),
});
export type CreateIdpConnectionInput = z.infer<typeof CreateIdpConnectionSchema>;

/** PATCH semantics: absent means unchanged; `clientSecret: ""` removes it. */
export const UpdateIdpConnectionSchema = CreateIdpConnectionSchema.partial().omit({ providerId: true });
export type UpdateIdpConnectionInput = z.infer<typeof UpdateIdpConnectionSchema>;

export const IdpGroupMappingSchema = z.object({
  id: z.number(),
  idpId: z.number(),
  groupValue: z.string(),
  role: z.enum(["viewer", "editor", "admin"]),
  precedence: z.number(),
  allowSuperAdmin: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.string(),
});
export type IdpGroupMapping = z.infer<typeof IdpGroupMappingSchema>;

export const CreateIdpGroupMappingSchema = z.object({
  idpId: z.number().int().positive(),
  groupValue: z.string().trim().min(1).max(255),
  role: z.enum(["viewer", "editor", "admin"]),
  precedence: z.number().int().min(0).max(1000).default(100),
  allowSuperAdmin: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
export type CreateIdpGroupMappingInput = z.infer<typeof CreateIdpGroupMappingSchema>;

/** Result of running a payload through the mapping engine without storing
 *  anything (the UI's "what would this claim bundle do?" button). */
export const GroupMappingPreviewSchema = z.object({
  resolvedRole: z.enum(["viewer", "editor", "admin", "none"]),
  matched: z.array(
    z.object({ mappingId: z.number(), groupValue: z.string(), role: z.enum(["viewer", "editor", "admin"]), precedence: z.number() }),
  ),
  note: z.string().nullable(),
});
export type GroupMappingPreview = z.infer<typeof GroupMappingPreviewSchema>;

/** One SCIM token; `token` appears in the create response exactly once. */
export const ScimTokenSchema = z.object({
  id: z.number(),
  name: z.string(),
  /** Display fragment of the raw token ("scim_ab12..."); never usable. */
  display: z.string(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ScimToken = z.infer<typeof ScimTokenSchema>;

export const CreateScimTokenSchema = z.object({
  name: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9 ._@:-]+$/, "letters, numbers and ' ._@:-'"),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});
export type CreateScimTokenInput = z.infer<typeof CreateScimTokenSchema>;

export const CreateScimTokenResultSchema = ScimTokenSchema.extend({
  /** Shown once; the row stores only its SHA-256. */
  token: z.string(),
});
export type CreateScimTokenResult = z.infer<typeof CreateScimTokenResultSchema>;

/** The single policy row, resolved view: DB values with env pins applied.
 *  `locked` lists fields env currently pins (the UI disables their inputs). */
export const AuthPolicySchema = z.object({
  ssoEnforced: z.boolean(),
  ssoDomains: z.array(z.string()),
  jitEnabled: z.boolean(),
  jitRequireApproval: z.boolean(),
  jitDefaultRole: z.enum(["viewer", "editor", "admin"]),
  jitAllowedDomains: z.array(z.string()),
  groupMappingEnabled: z.boolean(),
  scimEnabled: z.boolean(),
  mfaRequired: z.boolean(),
  mfaGraceDays: z.number(),
  mfaEnabledAt: z.string().nullable(),
  /** Env-pinned break-glass mailbox (display only; always editable by env). */
  breakGlassEmail: z.string().nullable(),
  /** Env variables that currently pin these fields; the UI disables them. */
  locked: z.array(z.string()),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type AuthPolicyView = z.infer<typeof AuthPolicySchema>;

export const UpdateAuthPolicySchema = z
  .object({
    ssoEnforced: z.boolean().optional(),
    ssoDomains: z.array(z.string().regex(/^[a-z0-9.-]{1,253}$/i)).max(20).optional(),
    jitEnabled: z.boolean().optional(),
    jitRequireApproval: z.boolean().optional(),
    jitDefaultRole: z.enum(["viewer", "editor", "admin"]).optional(),
    jitAllowedDomains: z.array(z.string().regex(/^[a-z0-9.-]{1,253}$/i)).max(20).optional(),
    groupMappingEnabled: z.boolean().optional(),
    scimEnabled: z.boolean().optional(),
    mfaRequired: z.boolean().optional(),
    mfaGraceDays: z.number().int().min(0).max(90).optional(),
  })
  .strict();
export type UpdateAuthPolicyInput = z.infer<typeof UpdateAuthPolicySchema>;

/** A passkey as the user's Security page sees it. The credential public key
 *  never leaves the database; it buys nothing here and is a nice map of the
 *  estate for an attacker with a stolen session. */
export const PasskeySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Human hint for the authenticator (from the attestation client data); may be null. */
  aaguid: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** Authenticator signature counter; monotonic unless the key omits it. */
  signCount: z.number().nullable(),
});
export type PasskeyView = z.infer<typeof PasskeySchema>;

/** Server -> client payload for a WebAuthn ceremony. Shape mirrors the
 *  subset of the WebAuthn L3 dictionaries the browser needs; the server owns
 *  the challenge (it is random per attempt and consumed once) so the browser
 *  never supplies one. */
export const PasskeyAuthOptionsSchema = z.object({
  challenge: z.string(),
  timeout: z.number(),
  rpId: z.string(),
  allowCredentials: z.array(z.object({ id: z.string(), type: z.literal("public-key") })),
  userVerification: z.enum(["required", "preferred"]),
});
export type PasskeyAuthOptions = z.infer<typeof PasskeyAuthOptionsSchema>;

export const PasskeyRegOptionsSchema = z.object({
  challenge: z.string(),
  timeout: z.number(),
  rp: z.object({ id: z.string(), name: z.string() }),
  user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
  pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.number() })),
  authenticatorSelection: z.object({
    residentKey: z.enum(["preferred", "required"]),
    userVerification: z.enum(["required", "preferred"]),
  }),
  attestation: z.enum(["none", "indirect"]),
  excludeCredentials: z.array(z.object({ id: z.string(), type: z.literal("public-key") })),
});
export type PasskeyRegOptions = z.infer<typeof PasskeyRegOptionsSchema>;

/** What the browser POSTs back for registration (navigator.credentials output). */
export const PasskeyRegVerifySchema = z.object({
  name: z.string().trim().min(1).max(60),
  id: z.string().min(10).max(4096),
  rawId: z.string().min(10).max(4096),
  type: z.literal("public-key"),
  response: z.object({
    /** base64url CBOR attestation object. */
    attestationObject: z.string().min(50).max(8192),
    clientDataJSON: z.string().min(50).max(8192),
  }),
});
export type PasskeyRegVerifyInput = z.infer<typeof PasskeyRegVerifySchema>;

export const PasskeyAuthVerifySchema = z.object({
  id: z.string().min(10).max(4096),
  rawId: z.string().min(10).max(4096),
  type: z.literal("public-key"),
  response: z.object({
    authenticatorData: z.string().min(50).max(4096),
    clientDataJSON: z.string().min(50).max(8192),
    signature: z.string().min(16).max(2048),
    userHandle: z.string().max(1024).nullish(),
  }),
});
export type PasskeyAuthVerifyInput = z.infer<typeof PasskeyAuthVerifySchema>;

/** Login-page / public capability bundle (unauthenticated). */
export const AuthCapabilitiesSchema = z.object({
  passkeys: z.boolean(),
  /** Enabled IdP connections for SSO buttons; name only, no client id or issuer. */
  sso: z.array(z.object({ id: z.string(), displayName: z.string() })),
  mfaReminder: z.boolean().optional(),
});
export type AuthCapabilities = z.infer<typeof AuthCapabilitiesSchema>;

/** SCIM 2.0 list envelope (RFC 7643 §3.4.2). */
export const ScimListSchema = <T extends z.ZodTypeAny>(resource: T) =>
  z.object({
    schemas: z.array(z.string()),
    totalResults: z.number(),
    startIndex: z.number(),
    itemsPerPage: z.number(),
    Resources: z.array(resource),
  });

export const ScimNameSchema = z.object({ formatted: z.string().optional() }).passthrough();
export const ScimEmailSchema = z
  .object({ value: z.email().max(320), primary: z.boolean().optional(), type: z.string().max(60).optional() })
  .passthrough();

/** User resource for creates/replace. Deliberately permissive on unknown
 *  member attributes (`passthrough`): real IdPs send meta, schemas, entitlements;
 *  rejecting them for strictness fails the sync, not the parser. Identity comes
 *  from `userName` (which must be an email here); everything else is advisory. */
export const ScimUserSchema = z
  .object({
    schemas: z.array(z.string()).optional(),
    userName: z.email().max(320),
    name: ScimNameSchema.optional(),
    displayName: z.string().max(320).optional(),
    emails: z.array(ScimEmailSchema).max(20).optional(),
    externalId: z.string().max(255).optional(),
    active: z.boolean().optional(),
  })
  .passthrough();
export type ScimUser = z.infer<typeof ScimUserSchema>;

/** PATCH operations we understand: add / replace / remove against members,
 *  active, userName. Unknown paths are accepted-and-ignored with a logged note
 *  (RFC says SHOULD ignore unrecognized operations, not reject the request). */
export const ScimPatchOpSchema = z.object({
  op: z.enum(["add", "remove", "replace"]).optional(),
  path: z.string().max(200).optional(),
  value: z.unknown().optional(),
});
export const ScimPatchSchema = z
  .object({
    schemas: z.array(z.string()).optional(),
    Operations: z.array(ScimPatchOpSchema).min(1).max(50),
  })
  .passthrough();
export type ScimPatch = z.infer<typeof ScimPatchSchema>;
