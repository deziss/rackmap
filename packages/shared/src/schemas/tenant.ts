import { z } from "zod";

/**
 * T4-MSP tenancy schemas. The reserved slug of the pre-existing single-tenant
 * deployment — every row the backfill moves lives here, and the tenant is
 * undeletable (deactivating it is allowed, like any other tenant).
 */
export const DEFAULT_TENANT_SLUG = "default";

/** Tenant slugs are URL-safe and case-insensitively unique. */
export const TENANT_SLUG_PATTERN = "^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$";

export const TenantSlugSchema = z
  .string()
  .regex(new RegExp(TENANT_SLUG_PATTERN), "Slug must be lowercase letters, digits and dashes");

/** Role a user holds WITHIN one tenant. Global User.role still decides RBAC actions. */
export const TENANT_ROLES = ["admin", "member", "viewer"] as const;
export const TenantRoleSchema = z.enum(TENANT_ROLES);
export type TenantRole = (typeof TENANT_ROLES)[number];

const AccentColor = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Accent colour must be a #rrggbb hex value");

export const TenantBrandingSchema = z.object({
  /** Display name shown in UI; defaults to the tenant name. */
  displayName: z.string().min(1).max(80).trim().optional(),
  /** Public URL path of an uploaded logo, e.g. /api/v1/tenants/:id/logo. */
  logoUrl: z.string().max(300).optional(),
  accentColor: AccentColor.optional(),
  /** From-display-name for tenant email, e.g. "AcmeOps Monitoring". */
  emailFromName: z.string().min(1).max(80).optional(),
  /** Short footer line appended to tenant emails (plain text). */
  emailFooter: z.string().max(300).optional(),
  /** Brand line at the bottom of this tenant's public status pages. */
  statusPageBrand: z.string().max(120).optional(),
});
export type TenantBranding = z.infer<typeof TenantBrandingSchema>;

export const TenantCreateInput = z.object({
  name: z.string().min(1).max(80).trim(),
  slug: TenantSlugSchema,
});
export type TenantCreateInput = z.infer<typeof TenantCreateInput>;

export const TenantUpdateInput = z.object({
  name: z.string().min(1).max(80).trim().optional(),
  enabled: z.boolean().optional(),
});
export type TenantUpdateInput = z.infer<typeof TenantUpdateInput>;

/**
 * Brand pack update. `""` on any field REMOVES it (the console form sends
 * empty inputs), so every field accepts the empty string in addition to its
 * normal constraint. A value that is provided but invalid for its type (bad
 * hex) is still a 400.
 */
export const TenantBrandUpdateInput = z.object({
  displayName: z.union([TenantBrandingSchema.shape.displayName!, z.literal("")]).optional(),
  logoUrl: z.union([TenantBrandingSchema.shape.logoUrl!, z.literal("")]).optional(),
  accentColor: z.union([TenantBrandingSchema.shape.accentColor!, z.literal("")]).optional(),
  emailFromName: z.union([TenantBrandingSchema.shape.emailFromName!, z.literal("")]).optional(),
  emailFooter: z.union([TenantBrandingSchema.shape.emailFooter!, z.literal("")]).optional(),
  statusPageBrand: z.union([TenantBrandingSchema.shape.statusPageBrand!, z.literal("")]).optional(),
});
export type TenantBrandUpdateInput = z.infer<typeof TenantBrandUpdateInput>;

export const TenantDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  enabled: z.boolean(),
  branding: TenantBrandingSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Role the CALLER holds in this tenant ("none" when they hold none). */
  myRole: z.enum(["admin", "member", "viewer", "none"]),
  /** Host count for the usage summary; only present on the console list. */
  hostCount: z.number().optional(),
});
export type TenantDto = z.infer<typeof TenantDtoSchema>;

export const TenantUsageDtoSchema = z.object({
  tenantId: z.string(),
  name: z.string(),
  slug: z.string(),
  enabled: z.boolean(),
  /** Display only: the host licence stays instance-global (docs/msp.md). */
  hostCount: z.number(),
  serviceCount: z.number(),
  heartbeatCount: z.number(),
  statusPageCount: z.number(),
});
export type TenantUsageDto = z.infer<typeof TenantUsageDtoSchema>;

export const TenantMemberDtoSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: TenantRoleSchema,
});
export type TenantMemberDto = z.infer<typeof TenantMemberDtoSchema>;

export const TenantMemberUpsertInput = z.object({
  email: z.string().min(3).max(254).transform((s) => s.toLowerCase().trim()),
  role: TenantRoleSchema,
});
export type TenantMemberUpsertInput = z.infer<typeof TenantMemberUpsertInput>;

/** One entry in the switcher payload: what GET /tenants/mine returns. */
export const TenantMineDtoSchema = z.object({
  enabled: z.boolean(),
  /** True when the licence flag is on AND MSP_ENABLED is not false. */
  mspEnabled: z.boolean(),
  tenants: z.array(TenantDtoSchema),
});
export type TenantMineDto = z.infer<typeof TenantMineDtoSchema>;
