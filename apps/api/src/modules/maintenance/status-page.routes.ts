import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  OkResponse,
  StatusPageCreateInput,
  StatusPageUpdateInput,
  type StatusPageDto,
  type StatusPageListResponse,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { activeTenantId, isMspEnabled, tenantWhere } from "../../lib/tenant.js";
import { validationError, conflict, notFound } from "../../lib/errors.js";
import {
  generateStatusPageToken,
  STATUS_PAGE_SELECT,
  toStatusPageDto,
  withSourceNames,
  type StatusPageRow,
} from "../../services/status-page.service.js";

/**
 * Status-page administration — mounted at /api/v1/status-pages.
 *
 * The anonymous read endpoints are in public-status.routes.ts under
 * /api/v1/public/status. They share nothing but the builder in
 * services/status-page.service.ts, and this file never runs for an anonymous
 * caller.
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });

type ComponentInput = StatusPageCreateInput["components"][number];

/**
 * Confirms every component points at something real. A page listing a deleted
 * host would render an "unknown" box forever with no clue why, and a component
 * without a target would publish a name attached to nothing.
 */
/** MSP: page components may only reference rows in the page's own tenant. */
async function assertComponentsResolve(components: ComponentInput[], tenantId: number | null = null): Promise<void> {
  const tf = tenantId !== null ? { tenantId } : {};
  const serverIds = components.map((c) => c.serverId).filter((x): x is number => x !== undefined);
  const serviceIds = components.map((c) => c.serviceId).filter((x): x is number => x !== undefined);
  const heartbeatIds = components.map((c) => c.heartbeatId).filter((x): x is number => x !== undefined);
  const [servers, services, heartbeats] = await Promise.all([
    serverIds.length ? prisma.server.count({ where: { id: { in: serverIds }, deletedAt: null, ...tf } }) : 0,
    serviceIds.length ? prisma.service.count({ where: { id: { in: serviceIds }, deletedAt: null, ...tf } }) : 0,
    heartbeatIds.length ? prisma.heartbeat.count({ where: { id: { in: heartbeatIds }, ...tf } }) : 0,
  ]);
  if (servers !== new Set(serverIds).size) throw validationError("One or more selected servers no longer exist");
  if (services !== new Set(serviceIds).size) throw validationError("One or more selected services no longer exist");
  if (heartbeats !== new Set(heartbeatIds).size) throw validationError("One or more selected heartbeats no longer exist");
}

function componentRows(pageId: number, components: ComponentInput[]) {
  // Positions follow the submitted order. A viewer sees the page in this order,
  // and `hidden` components keep their slot so un-hiding restores the layout.
  return components.map((c, i) => ({
    pageId,
    kind: c.kind,
    serverId: c.kind === "server" ? (c.serverId ?? null) : null,
    serviceId: c.kind === "service" ? (c.serviceId ?? null) : null,
    heartbeatId: c.kind === "heartbeat" ? (c.heartbeatId ?? null) : null,
    displayName: c.displayName,
    description: c.description ?? null,
    position: i,
    hidden: c.hidden,
  }));
}

/** The same (page, kind, target) twice would double-count a component's downtime. */
function assertNoDuplicateComponents(components: ComponentInput[]): void {
  const seen = new Set<string>();
  for (const c of components) {
    const id = c.kind === "server" ? c.serverId : c.kind === "service" ? c.serviceId : c.heartbeatId;
    const key = `${c.kind}:${id}`;
    if (seen.has(key)) throw conflict(`Component ${key} is listed twice on this page`);
    seen.add(key);
  }
}

export const statusPageRoutes = new Hono()
  .use(requireSession)

  .get("/", requirePermission({ statusPage: ["read"] }), async (c) => {
    // MSP: pages are per-tenant (slugs stay globally unique — they are public
    // URL segments, so no client may squat another client's name).
    const rows = await prisma.statusPage.findMany({ where: await tenantWhere(c), orderBy: { name: "asc" }, select: STATUS_PAGE_SELECT });
    const items: StatusPageDto[] = [];
    for (const r of rows) items.push(await withSourceNames(toStatusPageDto(r)));
    const body: StatusPageListResponse = { items, total: items.length };
    return c.json(body);
  })

  .get("/:id", requirePermission({ statusPage: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const row = await prisma.statusPage.findUnique({ where: { id }, select: STATUS_PAGE_SELECT });
    if (!row) throw notFound("Status page");
    return c.json(await withSourceNames(toStatusPageDto(row)));
  })



  .post(
    "/",
    requirePermission({ statusPage: ["create"] }),
    zValidator("json", StatusPageCreateInput),
    async (c) => {
      const input = c.req.valid("json");
      await assertComponentsResolve(input.components, await activeTenantId(c));
      assertNoDuplicateComponents(input.components);
      if (await prisma.statusPage.findUnique({ where: { slug: input.slug }, select: { id: true } })) {
        throw conflict(`A status page with the slug "${input.slug}" already exists`);
      }

      const ctx = getAuditCtx(c);
      // Minted only for a token-protected page; a public page must not carry a
      // stray hash it will never check.
      const token = input.visibility === "token" ? generateStatusPageToken() : null;

      const page = await prisma.statusPage.create({
        data: {
          name: input.name,
          slug: input.slug,
          headline: input.headline ?? null,
          description: input.description ?? null,
          accentColor: input.accentColor ?? null,
          logoUrl: input.logoUrl ?? null,
          visibility: input.visibility,
          ...(token
            ? { tokenHash: token.tokenHash, tokenEnc: token.tokenEnc, tokenPrefix: token.tokenPrefix }
            : {}),
          showUptime: input.showUptime,
          showHistory: input.showHistory,
          showSsl: input.showSsl,
          showHeartbeats: input.showHeartbeats,
          historyDays: input.historyDays,
          enabled: input.enabled,
          createdById: ctx.actorId ?? null,
          ...(await tenantWhere(c)),
        },
        select: STATUS_PAGE_SELECT,
      });
      if (input.components.length > 0) {
        await prisma.statusPageComponent.createMany({ data: componentRows(page.id, input.components) });
      }
      await writeAuditDirect({
        ctx,
        category: "data",
        action: "status_page.create",
        entity: "StatusPage",
        entityId: String(page.id),
        // Never the token: the raw value belongs in the response, exactly once.
        after: {
          name: page.name,
          slug: page.slug,
          visibility: page.visibility,
          componentCount: input.components.length,
          historyDays: page.historyDays,
          enabled: page.enabled,
        },
      });
      return c.json(await withSourceNames(toStatusPageDto(page, token?.token)), 201);
    },
  )

  .patch(
    "/:id",
    requirePermission({ statusPage: ["update"] }),
    zValidator("param", idParam),
    zValidator("json", StatusPageUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const before = await prisma.statusPage.findUnique({ where: { id }, select: STATUS_PAGE_SELECT });
      if (!before) throw notFound("Status page");

      if (input.components) {
        await assertComponentsResolve(input.components, (await isMspEnabled()) ? before.tenantId : null);
        assertNoDuplicateComponents(input.components);
      }
      if (input.slug && input.slug !== before.slug) {
        if (await prisma.statusPage.findUnique({ where: { slug: input.slug }, select: { id: true } })) {
          throw conflict(`A status page with the slug "${input.slug}" already exists`);
        }
      }
      // Turning a public page into a token page needs a token; switching back to
      // public must DROP the hash, or a leaked link would keep working as a
      // second, undocumented way in.
      const wantsToken = (input.visibility ?? before.visibility) === "token";
      const needsToken = wantsToken && !before.tokenHash;
      const token = needsToken ? generateStatusPageToken() : null;

      const ctx = getAuditCtx(c);
      const page = await prisma.$transaction(async (tx) => {
        const updated = await tx.statusPage.update({
          where: { id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.slug !== undefined ? { slug: input.slug } : {}),
            ...(input.headline !== undefined ? { headline: input.headline ?? null } : {}),
            ...(input.description !== undefined ? { description: input.description ?? null } : {}),
            ...(input.accentColor !== undefined ? { accentColor: input.accentColor ?? null } : {}),
            ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl ?? null } : {}),
            ...(input.showUptime !== undefined ? { showUptime: input.showUptime } : {}),
            ...(input.showHistory !== undefined ? { showHistory: input.showHistory } : {}),
            ...(input.showSsl !== undefined ? { showSsl: input.showSsl } : {}),
            ...(input.showHeartbeats !== undefined ? { showHeartbeats: input.showHeartbeats } : {}),
            ...(input.historyDays !== undefined ? { historyDays: input.historyDays } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.visibility !== undefined
              ? {
                  visibility: input.visibility,
                  ...(input.visibility === "public"
                    ? { tokenHash: null, tokenEnc: null, tokenPrefix: null }
                    : token
                      ? { tokenHash: token.tokenHash, tokenEnc: token.tokenEnc, tokenPrefix: token.tokenPrefix }
                      : {}),
                }
              : {}),
          },
          select: STATUS_PAGE_SELECT,
        });
        if (input.components) {
          await tx.statusPageComponent.deleteMany({ where: { pageId: id } });
          if (input.components.length > 0) {
            await tx.statusPageComponent.createMany({ data: componentRows(id, input.components) });
          }
        }
        return updated;
      });

      await writeAuditDirect({
        ctx,
        category: "data",
        action: "status_page.update",
        entity: "StatusPage",
        entityId: String(id),
        before: {
          name: before.name,
          slug: before.slug,
          visibility: before.visibility,
          enabled: before.enabled,
          componentCount: before.components.length,
          historyDays: before.historyDays,
        },
        after: {
          name: page.name,
          slug: page.slug,
          visibility: page.visibility,
          enabled: page.enabled,
          componentCount: page.components.length,
          historyDays: page.historyDays,
          tokenIssued: !!token,
        },
      });
      const dto = await withSourceNames(toStatusPageDto(page, token?.token));
      return c.json(dto);
    },
  )

  /**
   * POST /status-pages/:id/rotate-token — invalidates the old link at once.
   *
   * The raw token appears in exactly this one response and is never stored in
   * clear, so rotating is the ONLY way to cut off a link that got out.
   */
  .post("/:id/rotate-token", requirePermission({ statusPage: ["update"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await prisma.statusPage.findUnique({ where: { id }, select: STATUS_PAGE_SELECT });
    if (!before) throw notFound("Status page");
    if (before.visibility !== "token") throw conflict("This page is public and has no access token to rotate");

    const token = generateStatusPageToken();
    const page = await prisma.statusPage.update({
      where: { id },
      data: { tokenHash: token.tokenHash, tokenEnc: token.tokenEnc, tokenPrefix: token.tokenPrefix },
      select: STATUS_PAGE_SELECT,
    });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "status_page.rotate_token",
      entity: "StatusPage",
      entityId: String(id),
      // Prefix before, prefix after: enough to tell the two links apart in the
      // audit trail, and neither is the token.
      before: { tokenPrefix: before.tokenPrefix },
      after: { tokenPrefix: token.tokenPrefix },
    });
    return c.json(toStatusPageDto(page, token.token));
  })

  /**
   * POST /status-pages/:id/reveal-token — shows the existing link again.
   *
   * Same reasoning as heartbeat ping URLs: an operator who can edit the page can
   * always rotate it into a new one anyway, so revealing is not an escalation of
   * privilege — but it is audited, unlike a read.
   *
   * Hono matches routes in registration order, so this MUST be declared before
   * /:id/rotate-token or "rotate" would also match this pattern's suffix. It does
   * not, because the segments are literal here; the comment records the hazard.
   */
  .post("/:id/reveal-token", requirePermission({ statusPage: ["update"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const page = await prisma.statusPage.findUnique({ where: { id }, select: STATUS_PAGE_SELECT });
    if (!page) throw notFound("Status page");
    if (!page.tokenEnc) throw notFound("Status page access token");
    const { decryptSecretDetailed } = await import("../../lib/crypto.js");
    const opened = decryptSecretDetailed(page.tokenEnc);
    if (!opened.ok) throw conflict("The stored token could not be decrypted (APP_ENCRYPTION_KEY changed). Rotate it instead.");
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "status_page.rotate_token",
      entity: "StatusPage",
      entityId: String(id),
      after: { revealed: true, tokenPrefix: page.tokenPrefix },
    });
    return c.json({ token: opened.plaintext });
  })

  /** GET /status-pages/:id/view — the admin's own preview of the public payload. */
  .get("/:id/view", requirePermission({ statusPage: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const page = await prisma.statusPage.findUnique({ where: { id }, select: STATUS_PAGE_SELECT });
    if (!page) throw notFound("Status page");
    const { buildPublicPage } = await import("../../services/status-page.service.js");
    const { payload } = await buildPublicPage(page as unknown as StatusPageRow);
    return c.json(payload);
  })

  .delete("/:id", requirePermission({ statusPage: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await prisma.statusPage.findUnique({ where: { id }, select: STATUS_PAGE_SELECT });
    if (!before) throw notFound("Status page");
    await prisma.statusPage.delete({ where: { id } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "status_page.delete",
      entity: "StatusPage",
      entityId: String(id),
      before: { name: before.name, slug: before.slug, visibility: before.visibility },
    });
    return c.json({ ok: true } satisfies z.infer<typeof OkResponse>);
  });
