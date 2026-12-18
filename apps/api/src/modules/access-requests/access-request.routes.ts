import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { forbidden, notFound } from "../../lib/errors.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { prisma } from "../../db.js";
import { notifyAccessRequest, notifyAccessRequestCreated } from "../../services/notify.service.js";
import { ACCESS_REQUEST_TYPES, isAccessRequestType } from "@inv/shared";
import { assertNotSelfApprovalForBmc } from "../../lib/bmc-approval.js";
import { BmcNotConfiguredError, assertServerHasBmc } from "../../services/bmc/bmc.service.js";
import { validationError } from "../../lib/errors.js";

const createSchema = z.object({
  serverId: z.number().int().positive().optional(),
  serviceId: z.number().int().positive().optional(),
  // ACCESS_REQUEST_TYPES carries the T2-2 power types too, so the queue's schema
  // and the labels/notifications cannot drift from the shared list.
  type: z.enum(ACCESS_REQUEST_TYPES),
  note: z.string().max(500).optional(),
}).refine(data => data.serverId || data.serviceId, { message: "Must provide serverId or serviceId" });

const resolveSchema = z.object({
  status: z.enum(["approved", "rejected"]),
  adminNote: z.string().max(500).optional(),
  expiresInHours: z.number().int().min(1).max(720).optional(), // max 30 days
});

function getUser(c: { get: (k: string) => unknown }) {
  return c.get("user") as { id?: string; email?: string; role?: string } | undefined;
}

function requireAdmin(c: { get: (k: string) => unknown }) {
  const user = getUser(c);
  if (user?.role !== "admin") throw forbidden("Admin only");
}

export const accessRequestRoutes = new Hono()
  .use(requireSession)

  // GET /access-requests — admin: all; others: own
  .get("/", async (c) => {
    const user = getUser(c);
    if (!user?.id) throw forbidden();
    const isAdmin = user.role === "admin";

    const requests = await prisma.accessRequest.findMany({
      where: isAdmin ? {} : { requesterId: user.id },
      include: {
        requester: { select: { id: true, name: true, email: true } },
        server: { select: { id: true, hostname: true, ip: true } },
        service: { select: { id: true, serviceName: true } },
        resolver: { select: { id: true, name: true } },
      },
      orderBy: { requestedAt: "desc" },
      take: 200,
    });

    return c.json(requests);
  })

  // GET /access-requests/pending-count — admin badge count
  .get("/pending-count", async (c) => {
    requireAdmin(c);
    const count = await prisma.accessRequest.count({ where: { status: "pending" } });
    return c.json({ count });
  })

  // POST /access-requests — any authenticated user creates a request
  .post("/", zValidator("json", createSchema), async (c) => {
    const user = getUser(c);
    if (!user?.id) throw forbidden();
    const { serverId, serviceId, type, note } = c.req.valid("json");

    let entityName = "Unknown";
    if (serverId) {
      const server = await prisma.server.findFirst({ where: { id: serverId, deletedAt: null } });
      if (!server) throw notFound("Server");
      entityName = server.hostname;
      // A BMC power approval must be for a box that has a BMC; otherwise the queue
      // fills with approvals that could never be honoured, and an approver
      // approves a lie.
      if (type.startsWith("bmc_power_")) {
        try {
          await assertServerHasBmc(serverId);
        } catch (err) {
          if (err instanceof BmcNotConfiguredError) throw validationError(err.message);
          throw err;
        }
      }
    } else if (serviceId) {
      const service = await prisma.service.findFirst({ where: { id: serviceId, deletedAt: null } });
      if (!service) throw notFound("Service");
      entityName = service.serviceName;
    }

    // Cancel any existing pending request for same user+entity+type
    await prisma.accessRequest.updateMany({
      where: { requesterId: user.id, serverId: serverId || undefined, serviceId: serviceId || undefined, type, status: "pending" },
      data: { status: "rejected", adminNote: "Superseded by new request" },
    });

    const req = await prisma.accessRequest.create({
      data: { requesterId: user.id, serverId, serviceId, type, note },
    });

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "access_request.create",
      entity: "AccessRequest",
      entityId: String(req.id),
      after: { type, serverId, serviceId, entityName },
    });

    // Fire-and-forget: tell admins a request is waiting (access_request alert event).
    void notifyAccessRequestCreated({
      requestId: req.id,
      type,
      requesterEmail: user.email ?? "unknown",
      hostname: entityName,
      note: note ?? null,
      serverId,
      serviceId,
    });

    return c.json(req, 201);
  })

  // PATCH /access-requests/:id — admin approves/rejects
  .patch("/:id", zValidator("json", resolveSchema), async (c) => {
    requireAdmin(c);
    const user = getUser(c);
    const id = Number(c.req.param("id"));
    const { status, adminNote, expiresInHours } = c.req.valid("json");

    const existing = await prisma.accessRequest.findUnique({ where: { id } });
    if (!existing) throw notFound("Access request");
    if (existing.status !== "pending") throw forbidden("Request already resolved");

    // T2-2: a BMC power approval is only worth having if a SECOND human signs it.
    // The generic queue never enforced four-eyes (approving your own password
    // reveal is a far smaller harm); for out-of-band power it is mandatory, and
    // refusing it here — in the queue, where it is visible — is better than only
    // refusing at power time.
    assertNotSelfApprovalForBmc({
      type: existing.type,
      requesterId: existing.requesterId,
      approverId: user?.id ?? "",
    });

    const expiresAt = status === "approved" && expiresInHours
      ? new Date(Date.now() + expiresInHours * 60 * 60 * 1000)
      : status === "approved"
        ? new Date(Date.now() + 24 * 60 * 60 * 1000) // default 24h
        : null;

    const updated = await prisma.accessRequest.update({
      where: { id },
      data: {
        status,
        adminNote,
        resolvedAt: new Date(),
        resolvedBy: user?.id,
        expiresAt,
      },
    });

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: status === "approved" ? "access_request.approved" : "access_request.rejected",
      entity: "AccessRequest",
      entityId: String(id),
      after: { status, type: existing.type, serverId: existing.serverId, serviceId: existing.serviceId, adminNote, expiresAt },
    });

    // Fire-and-forget notification
    const requester = await prisma.user.findUnique({ where: { id: existing.requesterId }, select: { email: true } });
    
    let entityName = "Unknown";
    if (existing.serverId) {
      const server = await prisma.server.findUnique({ where: { id: existing.serverId }, select: { hostname: true } });
      entityName = server?.hostname ?? String(existing.serverId);
    } else if (existing.serviceId) {
      const service = await prisma.service.findUnique({ where: { id: existing.serviceId }, select: { serviceName: true } });
      entityName = service?.serviceName ?? String(existing.serviceId);
    }

    void notifyAccessRequest({
      requestId: id,
      status,
      // Prisma stores `type` as text; the guard is what makes this assignment
      // honest rather than an unchecked cast.
      type: isAccessRequestType(existing.type) ? existing.type : "ssh",
      requesterEmail: requester?.email ?? "unknown",
      hostname: entityName,
      adminNote,
      expiresAt,
    });

    return c.json(updated);
  })

  // DELETE /access-requests/:id — admin removes old request
  .delete("/:id", async (c) => {
    requireAdmin(c);
    const id = Number(c.req.param("id"));
    const existing = await prisma.accessRequest.findUnique({ where: { id } });
    if (!existing) throw notFound("Access request");
    await prisma.accessRequest.delete({ where: { id } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "access_request.delete",
      entity: "AccessRequest",
      entityId: String(id),
      before: existing,
    });
    return c.json({ ok: true });
  })

  // GET /access-requests/check — viewer checks if they have valid approval for a server/service+type
  .get("/check", async (c) => {
    const user = getUser(c);
    if (!user?.id) throw forbidden();
    const serverId = Number(c.req.query("serverId"));
    const serviceId = Number(c.req.query("serviceId"));
    const rawType = c.req.query("type");
    const type = isAccessRequestType(rawType) ? rawType : null;

    if ((!serverId && !serviceId) || !type) return c.json({ approved: false });

    const request = await prisma.accessRequest.findFirst({
      where: {
        requesterId: user.id,
        serverId: serverId || undefined,
        serviceId: serviceId || undefined,
        type,
        // BMC power approvals are single-use and are consumed (expiresAt moved to
        // now) when the power action runs, so the expiry check below is also what
        // makes a used approval stop answering "approved" here.
        status: "approved",
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: new Date() } },
        ],
      },
    });

    return c.json({ approved: !!request, expiresAt: request?.expiresAt ?? null });
  });
