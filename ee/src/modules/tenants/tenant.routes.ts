// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { requireSession } from "@inv/api/src/middleware/session.js";
import { requirePermission } from "@inv/api/src/middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "@inv/api/src/lib/audit.js";
import { prisma } from "@inv/api/src/db.js";
import { env } from "@inv/api/src/env.js";
import { conflict, forbidden, notFound, validationError } from "@inv/api/src/lib/errors.js";
import {
  ensureDefaultTenant,
  isMspEnabled,
  parseBranding,
  SLUG_RE,
  toTenantDto,
  tenantSetFor,
} from "@inv/api/src/lib/tenant.js";
import {
  DEFAULT_TENANT_SLUG,
  IdParam,
  TenantBrandUpdateInput,
  TenantCreateInput,
  TenantMemberUpsertInput,
  TenantUpdateInput,
} from "@inv/shared";

/**
 * T4-MSP tenant console: the ONLY way tenants are created, renamed, branded,
 * deactivated, and staffed. Mounted at /api/v1/tenants (+ an anonymous logo
 * route under /api/v1/public/tenant-logo — see tenantPublicLogoRoutes).
 *
 * Gate model (belt and braces, in this order):
 *  1. Every handler calls `requireMsp()`: 404 when the `msp` licence flag is
 *     off or MSP_ENABLED=false. 404 (not 403) so a non-Enterprise install
 *     cannot even confirm the feature's routes exist — it is not installed,
 *     as far as the outside world is concerned.
 *  2. `tenant.read` / `tenant.manage` permissions (admin-only, see the
 *     statement in @inv/shared).
 *  3. Membership/usage handlers re-check set membership for non-admins.
 *
 * Deactivation is the only "delete": the tenant disappears from lists, the
 * switcher, status pages and email branding; its rows are never touched. A
 * deactivated tenant can be reactivated. There is no hard-delete endpoint on
 * purpose — moving or destroying a customer's inventory is not a click.
 */

/** 404 when MSP mode is off — see the gate model above. */
async function requireMsp(): Promise<void> {
  if (!(await isMspEnabled())) throw notFound("Tenant console");
  await ensureDefaultTenant();
}

const TENANT_ID_PARAM = zValidator("param", IdParam);

/** Logo upload cap. A switcher icon needs 40 KiB; 256 KiB is generous. */
export const LOGO_MAX_BYTES = 256 * 1024;

/** Sniff only the three formats we accept; anything else is refused. */
export function detectLogoType(bytes: Uint8Array): string | null {
  // Byte-level comparison only: a latin1 TextDecoder maps 0x89 to U+2030 and
  // would silently break the PNG magic.
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  // WEBP: "RIFF" <size> "WEBP"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  )
    return "image/webp";
  return null;
}

export const tenantRoutes = new Hono().use(requireSession);

// GET /tenants — the switcher payload + console list (one endpoint, filtered
// by what the caller may see). Admins additionally get per-tenant host counts.
tenantRoutes.get("/", async (c) => {
  await requireMsp();
  const user = c.get("user")!;
  const set = await tenantSetFor(user);
  const isAdmin = user.role === "admin";
  const rows = await prisma.tenant.findMany({
    where: isAdmin ? {} : { id: { in: [...set.ids] } },
    orderBy: { id: "asc" },
  });
  let counts: Map<number, number> | null = null;
  if (isAdmin) {
    // Per-tenant usage: active hosts. The licence check itself stays
    // instance-global (documented): one flat multi-client licence — this
    // number is for display, never enforcement.
    const grouped = await prisma.server.groupBy({
      by: ["tenantId"],
      where: { deletedAt: null },
      _count: { _all: true },
    });
    counts = new Map(grouped.map((g) => [g.tenantId, g._count._all]));
  }
  return c.json(
    rows.map((r) =>
      toTenantDto(r, set.roleByTenant.get(r.id) ?? (isAdmin ? "admin" : "none"), counts ? (counts.get(r.id) ?? 0) : undefined),
    ),
  );
});

// GET /tenants/mine — minimal switcher payload: what the sidebar needs, no
// admin usage fields.
tenantRoutes.get("/mine", async (c) => {
  await requireMsp();
  const user = c.get("user")!;
  const set = await tenantSetFor(user);
  const rows = await prisma.tenant.findMany({
    where: { id: { in: [...set.ids] }, enabled: true },
    orderBy: { id: "asc" },
  });
  return c.json(
    rows.map((r) => ({
      id: String(r.id),
      name: r.name,
      slug: r.slug,
      myRole: set.roleByTenant.get(r.id) ?? (user.role === "admin" ? "admin" : "member"),
    })),
  );
});

// POST /tenants — create (manage). Enforces MSP_MAX_TENANTS on ENABLED count.
tenantRoutes.post(
  "/",
  requirePermission({ tenant: ["manage"] }),
  zValidator("json", TenantCreateInput),
  async (c) => {
    await requireMsp();
    const input = c.req.valid("json");
    if (!SLUG_RE.test(input.slug)) throw validationError("Slug must be lowercase letters, digits and dashes");
    if (input.slug === DEFAULT_TENANT_SLUG) throw conflict("The default tenant already exists");
    const enabledCount = await prisma.tenant.count({ where: { enabled: true } });
    if (enabledCount >= env.MSP_MAX_TENANTS) {
      throw forbidden(`Tenant limit reached (${env.MSP_MAX_TENANTS}). Raise MSP_MAX_TENANTS to add more.`);
    }
    const dup = await prisma.tenant.findUnique({ where: { slug: input.slug } });
    if (dup) throw conflict("A tenant with this slug already exists");
    const created = await prisma.tenant.create({ data: { name: input.name, slug: input.slug } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "tenant.create",
      entity: "Tenant",
      entityId: String(created.id),
      after: { name: created.name, slug: created.slug },
    });
    return c.json(toTenantDto(created, "admin"), 201);
  },
);

// GET /tenants/:id — one tenant + its host count, for members and admins.
tenantRoutes.get("/:id", TENANT_ID_PARAM, async (c) => {
  await requireMsp();
  const { id } = c.req.valid("param");
  const user = c.get("user")!;
  const set = await tenantSetFor(user);
  const row = await prisma.tenant.findUnique({ where: { id } });
  if (!row || (!set.ids.has(id) && user.role !== "admin")) throw notFound("Tenant");
  if (!row.enabled && user.role !== "admin") throw notFound("Tenant");
  const hosts = await prisma.server.count({ where: { tenantId: id, deletedAt: null } });
  return c.json(toTenantDto(row, set.roleByTenant.get(id) ?? (user.role === "admin" ? "admin" : "none"), hosts));
});

// PATCH /tenants/:id — rename / enable-disable (manage).
tenantRoutes.patch(
  "/:id",
  requirePermission({ tenant: ["manage"] }),
  TENANT_ID_PARAM,
  zValidator("json", TenantUpdateInput),
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const before = await prisma.tenant.findUnique({ where: { id } });
    if (!before) throw notFound("Tenant");
    if (!before.enabled && input.enabled !== true) throw forbidden("Reactivate the tenant before editing it");
    const after = await prisma.tenant.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
    });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action:
        before.enabled && !after.enabled
          ? "tenant.deactivate"
          : after.enabled && !before.enabled
            ? "tenant.reactivate"
            : "tenant.update",
      entity: "Tenant",
      entityId: String(id),
      before: { name: before.name, enabled: before.enabled },
      after: { name: after.name, enabled: after.enabled },
    });
    return c.json(toTenantDto(after, "admin"));
  },
);

// PUT /tenants/:id/branding — brand pack (manage). Merges into the stored
// pack; an empty-string value removes that field.
tenantRoutes.put(
  "/:id/branding",
  requirePermission({ tenant: ["manage"] }),
  TENANT_ID_PARAM,
  zValidator("json", TenantBrandUpdateInput),
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const before = await prisma.tenant.findUnique({ where: { id } });
    if (!before) throw notFound("Tenant");
    const merged: Record<string, string> = { ...(parseBranding(before.brandingJson) as Record<string, string>) };
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined) continue;
      if (v === "") delete merged[k];
      else merged[k] = v;
    }
    const after = await prisma.tenant.update({ where: { id }, data: { brandingJson: JSON.stringify(merged) } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "tenant.brand_update",
      entity: "Tenant",
      entityId: String(id),
      before: parseBranding(before.brandingJson) as Record<string, unknown>,
      after: parseBranding(after.brandingJson) as Record<string, unknown>,
    });
    return c.json(toTenantDto(after, "admin"));
  },
);

// POST /tenants/:id/logo — upload (manage). Raw body bytes, content-type
// sniffed against a closed set, 256 KiB cap, stored on the tenant row.
tenantRoutes.post(
  "/:id/logo",
  requirePermission({ tenant: ["manage"] }),
  TENANT_ID_PARAM,
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const buf = Buffer.from(await c.req.arrayBuffer());
    if (buf.length === 0) throw validationError("Empty logo body");
    if (buf.length > LOGO_MAX_BYTES) throw validationError(`Logo exceeds ${LOGO_MAX_BYTES} bytes`);
    const type = detectLogoType(new Uint8Array(buf));
    if (!type) throw validationError("Logo must be PNG, JPEG or WEBP");
    const before = await prisma.tenant.findUnique({ where: { id }, select: { id: true, brandingJson: true } });
    if (!before) throw notFound("Tenant");
    const branding = parseBranding(before.brandingJson) as Record<string, string>;
    branding.logoUrl = `/api/v1/public/tenant-logo/${id}/logo.png`;
    const after = await prisma.tenant.update({
      where: { id },
      data: { logoBytes: buf, logoContentType: type, brandingJson: JSON.stringify(branding) },
    });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "tenant.brand_update",
      entity: "Tenant",
      entityId: String(id),
      after: { logo: type, bytes: buf.length },
    });
    return c.json({ logoUrl: branding.logoUrl, contentType: type, bytes: buf.length }, 200);
  },
);

// Members (manage): list, grant/upsert, revoke. Users are GLOBAL — granting
// membership does not create an account and does not change User.role.
tenantRoutes.get(
  "/:id/members",
  requirePermission({ tenant: ["manage"] }),
  TENANT_ID_PARAM,
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const members = await prisma.userTenantRole.findMany({
      where: { tenantId: id },
      include: { user: { select: { email: true, name: true, banned: true } } },
      orderBy: { id: "asc" },
    });
    return c.json(
      members
        .filter((m) => !m.user.banned)
        .map((m) => ({ userId: m.userId, email: m.user.email, name: m.user.name, role: m.role })),
    );
  },
);

tenantRoutes.put(
  "/:id/members",
  requirePermission({ tenant: ["manage"] }),
  TENANT_ID_PARAM,
  zValidator("json", TenantMemberUpsertInput),
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const { email, role } = c.req.valid("json");
    const tenant = await prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw notFound("Tenant");
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw notFound("User");
    const existing = await prisma.userTenantRole.findUnique({
      where: { userId_tenantId: { userId: user.id, tenantId: id } },
    });
    const row = existing
      ? await prisma.userTenantRole.update({ where: { id: existing.id }, data: { role } })
      : await prisma.userTenantRole.create({ data: { userId: user.id, tenantId: id, role } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "tenant.member_grant",
      entity: "Tenant",
      entityId: String(id),
      after: { email, role, changed: !!existing },
    });
    return c.json({ userId: row.userId, email, role }, existing ? 200 : 201);
  },
);

tenantRoutes.delete(
  "/:id/members/:userId",
  requirePermission({ tenant: ["manage"] }),
  TENANT_ID_PARAM,
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const userId = c.req.param("userId");
    const gone = await prisma.userTenantRole.deleteMany({ where: { tenantId: id, userId } });
    if (gone.count === 0) throw notFound("Membership");
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "tenant.member_revoke",
      entity: "Tenant",
      entityId: String(id),
      after: { email: user?.email ?? userId },
    });
    return c.body(null, 204);
  },
);

// Usage (read): per-tenant counts alongside the (global) licence numbers.
// Explicitly a display surface — the licence's assertCanAddServer() stays
// instance-global by design (one flat multi-client licence), docs/msp.md.
tenantRoutes.get(
  "/:id/usage",
  requirePermission({ tenant: ["read"] }),
  TENANT_ID_PARAM,
  async (c) => {
    await requireMsp();
    const { id } = c.req.valid("param");
    const user = c.get("user")!;
    if (user.role !== "admin") {
      const set = await tenantSetFor(user);
      if (!set.ids.has(id)) throw notFound("Tenant");
    }
    const tenant = await prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw notFound("Tenant");
    const [hosts, services, heartbeats, statusPages] = await Promise.all([
      prisma.server.count({ where: { tenantId: id, deletedAt: null } }),
      prisma.service.count({ where: { tenantId: id, deletedAt: null } }),
      prisma.heartbeat.count({ where: { tenantId: id } }),
      prisma.statusPage.count({ where: { tenantId: id, enabled: true } }),
    ]);
    return c.json({
      tenantId: String(id),
      name: tenant.name,
      slug: tenant.slug,
      enabled: tenant.enabled,
      hostCount: hosts,
      serviceCount: services,
      heartbeatCount: heartbeats,
      statusPageCount: statusPages,
    });
  },
);

/**
 * ANONYMOUS logo serving, mounted at /api/v1/public/tenant-logo by app.ts —
 * the tenant logo must render on an unauthenticated public status page and
 * may be embedded in email. Only the three sniffed types can ever be stored;
 * no user-controlled string reaches Content-Type. Flag-off: 404, like every
 * other tenant surface.
 */
export const tenantPublicLogoRoutes = new Hono().get("/:id/logo.png", async (c) => {
  if (!(await isMspEnabled())) throw notFound("Logo");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id < 1) throw notFound("Logo");
  const row = await prisma.tenant.findUnique({
    where: { id },
    select: { enabled: true, logoBytes: true, logoContentType: true },
  });
  if (!row || !row.enabled || !row.logoBytes || !row.logoContentType) throw notFound("Logo");
  return new Response(new Uint8Array(row.logoBytes), {
    headers: {
      "content-type": row.logoContentType,
      // Tenant branding changes are rare and audited; a short shared cache is
      // safe and keeps public status pages cheap.
      "cache-control": "public, max-age=300",
    },
  });
});
