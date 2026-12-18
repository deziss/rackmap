import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import type { ComplianceScanResponse, ServerComplianceResponse } from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { AppError, notFound } from "../../lib/errors.js";
import { complianceErrorToHttp, scanServer, toComplianceResultDto, toViolationDto } from "../../services/compliance/service.js";

/** Mounted at /api/v1/servers (/:id/compliance…). The per-host view and the
 *  "scan this host now" action; policy management lives on /compliance. */

const idParam = z.object({ id: z.coerce.number().int().positive() });

function hostFailure(c: Context, err: unknown) {
  if (err instanceof AppError) throw err;
  const { status, code, message } = complianceErrorToHttp(err);
  return c.json({ error: { code, message } }, status);
}

/** The same denominator rule as the fleet score, applied to one host. */
function hostScore(counts: { pass: number; fail: number; unsupported: number; unknown: number }) {
  const denom = counts.pass + counts.fail;
  return denom === 0 ? null : counts.pass / denom;
}

export const serverComplianceRoutes = new Hono()
  // GET /servers/:id/compliance — latest verdicts + open violations for one host
  .get("/:id/compliance", requireSession, requirePermission({ compliance: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const server = await prisma.server.findFirst({ where: { id, deletedAt: null }, select: { id: true, hostname: true } });
    if (!server) throw notFound("Server");
    const [results, violations] = await Promise.all([
      prisma.complianceCheckResult.findMany({
        where: { serverId: id, policy: { enabled: true, deletedAt: null } },
        include: { policy: true, server: { select: { id: true, hostname: true } } },
        orderBy: { policyId: "asc" },
      }),
      prisma.complianceViolation.findMany({
        where: { serverId: id, resolvedAt: null, policy: { deletedAt: null } },
        include: { policy: { select: { name: true, severity: true } }, server: { select: { hostname: true } } },
        orderBy: { detectedAt: "desc" },
        take: 100,
      }),
    ]);
    const items = results.map(toComplianceResultDto);
    const counts = { pass: 0, fail: 0, unsupported: 0, unknown: 0 };
    for (const r of items) counts[r.status]++;
    const body: ServerComplianceResponse = {
      serverId: server.id,
      hostname: server.hostname,
      score: hostScore(counts),
      counts: { ...counts, applicable: items.length },
      results: items,
      violations: violations.map(toViolationDto),
      lastCheckedAt: items.reduce<string | null>((acc, r) => (!acc || r.checkedAt > acc ? r.checkedAt : acc), null),
    };
    return c.json(body);
  })

  // POST /servers/:id/compliance/scan — the read-only probe, now. Audited.
  .post("/:id/compliance/scan", requireSession, requirePermission({ compliance: ["scan"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    try {
      const sshPass = c.req.header("x-ssh-password") || undefined;
      const body: ComplianceScanResponse = await scanServer(id, { overridePassword: sshPass });
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "security",
        action: "compliance.scan",
        entity: "Server",
        entityId: String(id),
        after: { scope: "server", source: "server-detail", answered: body.answered, results: body.results.length, newViolations: body.newViolations, resolvedViolations: body.resolvedViolations },
      });
      return c.json(body);
    } catch (err) {
      return hostFailure(c, err);
    }
  });
