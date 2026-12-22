// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  CreateIdpConnectionSchema,
  UpdateIdpConnectionSchema,
  CreateIdpGroupMappingSchema,
  CreateScimTokenSchema,
  UpdateAuthPolicySchema,
} from "@inv/shared";
import { prisma } from "@inv/api/src/db.js";
import { requireSession } from "@inv/api/src/middleware/session.js";
import { requirePermission } from "@inv/api/src/middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "@inv/api/src/lib/audit.js";
import { AppError } from "@inv/api/src/lib/errors.js";
import {
  listIdps,
  createIdp,
  updateIdp,
  deleteIdp,
  getIdpRow,
  idpAuditProjection,
  probeIdp,
  pendingApprovals,
  resolveApproval,
  previewGroupMapping,
} from "../../services/idp.service.js";
import { updateAuthPolicy, getAuthPolicyView, getAuthFeatureAvailability, assertAuthFeatureEnabled } from "@inv/api/src/services/auth-policy.service.js";
import { listScimTokens, createScimToken, revokeScimToken } from "../../services/scim.service.js";
import { getClientIp } from "@inv/api/src/lib/client-ip.js";

/**
 * T4-AUTH admin surface — mounted at /api/v1/auth-admin, every route behind
 * requireSession + authConfig (admin-only in the role matrix; see the doc
 * comment on the statement in packages/shared/src/permissions.ts).
 *
 * Licence behaviour per the policy service: reads always work (you can always
 * SEE what your IdPs and toggles are), writes that would TURN ON a governance
 * feature 403 with the upgrade line. The DTO's `locked` array tells the UI
 * which fields env currently pins.
 */

export const authAdminRoutes = new Hono();

authAdminRoutes.use("*", requireSession, requirePermission({ authConfig: ["read"] }));

// GET /capabilities — what the page may switch on at all (licence view)
authAdminRoutes.get("/capabilities", async (c) => {
  const av = await getAuthFeatureAvailability();
  return c.json(av);
});

// GET /policy
authAdminRoutes.get("/policy", async (c) => c.json(await getAuthPolicyView()));

// PATCH /policy  (manage)
authAdminRoutes.patch("/policy", requirePermission({ authConfig: ["manage"] }), zValidator("json", UpdateAuthPolicySchema), async (c) => {
  const user = c.get("user");
  const view = await updateAuthPolicy(c.req.valid("json"), { id: user.id, email: user.email }, getClientIp(c));
  return c.json(view);
});

// ── IdP connections ──────────────────────────────────────────────────────────

authAdminRoutes.get("/idps", async (c) => c.json(await listIdps()));

authAdminRoutes.post("/idps", requirePermission({ authConfig: ["manage"] }), zValidator("json", CreateIdpConnectionSchema), async (c) => {
  const input = c.req.valid("json");
  // Creating a connection is the sso_oidc gate: no licence, no SSO plumbing.
  await assertAuthFeatureEnabled("sso_oidc");
  const row = await createIdp(input);
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.idp_create",
    entity: "idp_connection",
    entityId: String(row.id),
    after: { ...idpAuditProjection(await getIdpRow(row.id)) },
  });
  return c.json(row, 201);
});

const IdParam = z.object({ id: z.coerce.number().int().positive() });

authAdminRoutes.patch("/idps/:id", requirePermission({ authConfig: ["manage"] }), zValidator("param", IdParam), zValidator("json", UpdateIdpConnectionSchema), async (c) => {
  const { id } = c.req.valid("param");
  const before = await getIdpRow(id).catch(() => null);
  if (!before) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  const dto = await updateIdp(id, c.req.valid("json"));
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.idp_update",
    entity: "idp_connection",
    entityId: String(id),
    before: idpAuditProjection(before),
    after: { ...idpAuditProjection(await getIdpRow(id)), hasSecret: dto.hasSecret },
  });
  return c.json(dto);
});

authAdminRoutes.delete("/idps/:id", requirePermission({ authConfig: ["manage"] }), zValidator("param", IdParam), async (c) => {
  const { id } = c.req.valid("param");
  const before = await getIdpRow(id).catch(() => null);
  if (!before) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  await deleteIdp(id);
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.idp_delete",
    entity: "idp_connection",
    entityId: String(id),
    before: idpAuditProjection(before),
  });
  return c.json({ ok: true });
});

authAdminRoutes.post("/idps/:id/test", requirePermission({ authConfig: ["manage"] }), zValidator("param", IdParam), async (c) => {
  const { id } = c.req.valid("param");
  const dto = await probeIdp(id);
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.idp_test",
    entity: "idp_connection",
    entityId: String(id),
    after: { ok: dto.lastCheckOk, note: dto.lastCheckNote },
  });
  return c.json(dto);
});

// ── Group mappings ───────────────────────────────────────────────────────────

authAdminRoutes.get("/idps/:id/mappings", zValidator("param", IdParam), async (c) => {
  const { id } = c.req.valid("param");
  const rows = await prisma.idpGroupMapping.findMany({ where: { idpId: id }, orderBy: [{ precedence: "desc" }, { id: "asc" }] });
  return c.json(rows.map((m) => ({ ...m, createdAt: m.createdAt.toISOString() })));
});

authAdminRoutes.post(
  "/mappings",
  requirePermission({ authConfig: ["manage"] }),
  zValidator("json", CreateIdpGroupMappingSchema),
  async (c) => {
    const input = c.req.valid("json");
    await assertAuthFeatureEnabled("group_mapping");
    const idp = await prisma.idpConnection.findUnique({ where: { id: input.idpId } });
    if (!idp) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
    try {
      const row = await prisma.idpGroupMapping.create({ data: input });
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "auth",
        action: "auth.group_mapping_create",
        entity: "idp_group_mapping",
        entityId: String(row.id),
        after: { idpId: row.idpId, groupValue: row.groupValue, role: row.role, precedence: row.precedence, allowSuperAdmin: row.allowSuperAdmin },
      });
      return c.json({ ...row, createdAt: row.createdAt.toISOString() }, 201);
    } catch (e) {
      if (e && typeof e === "object" && (e as { code?: string }).code === "P2002") {
        throw new AppError("CONFLICT", "An identical mapping already exists", 409);
      }
      throw e;
    }
  },
);

authAdminRoutes.delete("/mappings/:id", requirePermission({ authConfig: ["manage"] }), zValidator("param", IdParam), async (c) => {
  const { id } = c.req.valid("param");
  const row = await prisma.idpGroupMapping.findUnique({ where: { id } });
  if (!row) throw new AppError("NOT_FOUND", "Mapping not found", 404);
  await prisma.idpGroupMapping.delete({ where: { id } });
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.group_mapping_delete",
    entity: "idp_group_mapping",
    entityId: String(id),
    before: { idpId: row.idpId, groupValue: row.groupValue, role: row.role },
  });
  return c.json({ ok: true });
});

// POST /mappings/preview — dry-run the engine (no writes, licence-off safe:
// a disabled engine honestly reports "disabled" rather than pretending)
const PreviewSchema = z.object({
  idpId: z.number().int().positive(),
  claimsJson: z.string().max(65_536).default("{}"),
  groups: z.array(z.string().max(255)).max(200).optional(),
});
authAdminRoutes.post("/mappings/preview", zValidator("json", PreviewSchema), async (c) => {
  const b = c.req.valid("json");
  return c.json(await previewGroupMapping(b.idpId, b.claimsJson, b.groups));
});

// ── JIT approval queue ───────────────────────────────────────────────────────

authAdminRoutes.get("/approvals", async (c) => c.json(await pendingApprovals()));

const ApprovalSchema = z.object({ decision: z.enum(["approve", "reject"]) });
authAdminRoutes.post("/approvals/:id", requirePermission({ authConfig: ["manage"] }), zValidator("param", IdParam), zValidator("json", ApprovalSchema), async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  const { decision } = c.req.valid("json");
  return c.json(await resolveApproval(id, decision, { id: user.id, email: user.email }, getClientIp(c)));
});

// ── SCIM tokens ──────────────────────────────────────────────────────────────

authAdminRoutes.get("/scim/tokens", async (c) => c.json(await listScimTokens()));

authAdminRoutes.post("/scim/tokens", requirePermission({ authConfig: ["manage"] }), zValidator("json", CreateScimTokenSchema), async (c) => {
  const user = c.get("user");
  // createScimToken itself runs the licence gate — this route must not
  // duplicate it, and a token is a credential, so the gate belongs next to
  // the mint, not next to the click.
  return c.json(await createScimToken(c.req.valid("json"), { id: user.id, email: user.email }, getClientIp(c)), 201);
});

authAdminRoutes.delete("/scim/tokens/:id", requirePermission({ authConfig: ["manage"] }), zValidator("param", IdParam), async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  return c.json(await revokeScimToken(id, { id: user.id, email: user.email }, getClientIp(c)));
});
