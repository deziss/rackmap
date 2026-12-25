import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  ComplianceFleetScan,
  CompliancePolicyCreate,
  ComplianceResultsQuery,
  ComplianceViolationsQuery,
  type ComplianceFleetScanResponse,
  type ComplianceFleetScoreResponse,
  type CompliancePolicyDto,
  type CompliancePolicyListResponse,
  type ComplianceResultListResponse,
  type ComplianceScanResponse,
  type ComplianceViolationListResponse,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { activeTenantId, isMspEnabled, tenantWhere } from "../../lib/tenant.js";
import { buildCursorWhere, getNextCursor } from "../../lib/pagination.js";
import { AppError, conflict, notFound } from "../../lib/errors.js";
import {
  asPolicyCheck,
  closeViolationsForPolicy,
  complianceErrorToHttp,
  scanFleet,
  scanServer,
  toComplianceResultDto,
  toPolicyDto,
  toViolationDto,
} from "../../services/compliance/service.js";
import { fleetScore } from "../../services/compliance/score.js";
import { complianceEvidenceCsv, evidenceCsvRows } from "../../services/compliance/evidence-csv.js";

/**
 * Compliance policies (T2-4) — desired state, fleet score, evidence.
 *
 * LICENSE GATE: none. Tier-1 precedent (modules/gpu/gpu.routes.ts): the
 * roadmap's pricing advice gates on scale and governance, not on depth, and
 * a 13th LicenseFeature is licensing work, not feature work. Compliance reads
 * the same hosts the free tier can already SSH into.
 *
 * Permissions (packages/shared/src/permissions.ts, `compliance` family):
 *   read — policies, verdicts, violations, score, evidence export
 *   scan — run the read-only probe now (host or fleet)
 *   manage — create/edit policies (rewriting the law ≠ reading the verdicts)
 *   delete — soft-delete a policy (closes its bookkeeping; governance decision)
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });
const serverParam = z.object({ serverId: z.coerce.number().int().positive() });

function hostFailure(c: Context, err: unknown) {
  if (err instanceof AppError) throw err;
  const { status, code, message } = complianceErrorToHttp(err);
  return c.json({ error: { code, message } }, status);
}

async function loadLivePolicy(id: number) {
  const row = await prisma.compliancePolicy.findFirst({ where: { id, deletedAt: null } });
  if (!row) throw notFound("CompliancePolicy");
  return row;
}

/** Rejects a policy whose stored checkArgs no longer parse (corrupt row): the
 *  edit surface must fail loudly instead of operating on a guessed check. */
function assertStorable(row: { checkKind: string; checkArgs: unknown }) {
  if (!asPolicyCheck(row.checkKind, row.checkArgs)) {
    throw conflict("This policy's stored check is malformed and cannot be edited; delete it and recreate it.");
  }
}

export const complianceRoutes = new Hono()
  // GET /compliance/policies
  .get("/policies", requireSession, requirePermission({ compliance: ["read"] }), async (c) => {
    const rows = await prisma.compliancePolicy.findMany({ where: { deletedAt: null, ...(await tenantWhere(c)) }, orderBy: { id: "asc" } });
    const items: CompliancePolicyDto[] = await Promise.all(rows.map((r) => toPolicyDto(r)));
    const body: CompliancePolicyListResponse = { items };
    return c.json(body);
  })

  // POST /compliance/policies — audited
  .post("/policies", requireSession, requirePermission({ compliance: ["manage"] }), zValidator("json", CompliancePolicyCreate), async (c) => {
    const input = c.req.valid("json");
    const tenant = await activeTenantId(c);
    const dupe = await prisma.compliancePolicy.findFirst({
      where: { name: input.name, deletedAt: null, ...(tenant !== null ? { tenantId: tenant } : {}) },
    });
    if (dupe) throw conflict(`A policy named "${input.name}" already exists`);
    const refs = await userRefs(c);
    const row = await prisma.compliancePolicy.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        checkKind: input.check.kind,
        checkArgs: checkArgsOf(input.check) as object,
        scope: input.scope,
        scopeValues: input.scopeValues,
        severity: input.severity,
        enabled: input.enabled,
        ...(tenant !== null ? { tenantId: tenant } : {}),
        ...refs,
      },
    });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "compliance.policy_create",
      entity: "CompliancePolicy",
      entityId: String(row.id),
      after: { name: row.name, checkKind: row.checkKind, checkArgs: row.checkArgs, scope: row.scope, scopeValues: row.scopeValues, severity: row.severity, enabled: row.enabled },
    });
    return c.json(await toPolicyDto(row), 201);
  })

  // PUT /compliance/policies/:id — audited with before/after
  .put("/policies/:id", requireSession, requirePermission({ compliance: ["manage"] }), zValidator("param", idParam), zValidator("json", CompliancePolicyCreate), async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const before = await loadLivePolicy(id);
    assertStorable(before);
    const mspOn = await isMspEnabled();
    const dupe = await prisma.compliancePolicy.findFirst({
      where: { name: input.name, deletedAt: null, NOT: { id }, ...(mspOn ? { tenantId: before.tenantId } : {}) },
    });
    if (dupe) throw conflict(`A policy named "${input.name}" already exists`);
    const beforeDto = { name: before.name, description: before.description, checkKind: before.checkKind, checkArgs: before.checkArgs, scope: before.scope, scopeValues: before.scopeValues, severity: before.severity, enabled: before.enabled };
    const row = await prisma.compliancePolicy.update({
      where: { id },
      data: {
        name: input.name,
        description: input.description ?? null,
        checkKind: input.check.kind,
        checkArgs: checkArgsOf(input.check) as object,
        scope: input.scope,
        scopeValues: input.scopeValues,
        severity: input.severity,
        enabled: input.enabled,
        updatedById: c.get("user").id,
      },
    });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "compliance.policy_update",
      entity: "CompliancePolicy",
      entityId: String(id),
      before: beforeDto as unknown as Record<string, unknown>,
      after: { name: row.name, description: row.description, checkKind: row.checkKind, checkArgs: row.checkArgs, scope: row.scope, scopeValues: row.scopeValues, severity: row.severity, enabled: row.enabled },
    });
    // Disabling rewrites the fleet's obligations: open violations it can no
    // longer evaluate are closed with reason "disabled" so the score does not
    // keep counting a violation nobody is obliged to fix any more.
    if (before.enabled && !row.enabled) await closeViolationsForPolicy(id, "disabled");
    return c.json(await toPolicyDto(row));
  })

  // DELETE /compliance/policies/:id — soft delete, audited, closes violations.
  // Results and violations are NOT erased: evidence outlives the policy
  // (results/violations FK on the row; the soft-delete keeps both readable).
  .delete("/policies/:id", requireSession, requirePermission({ compliance: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const row = await loadLivePolicy(id);
    const now = new Date();
    // `@@unique([tenantId, name])` is a plain unique index and knows nothing about
    // `deletedAt`, so releasing the name is required or a deleted policy squats it
    // forever: the next create with that name passes the `deletedAt: null`
    // duplicate check above and then dies on the database constraint (previously a
    // 500, now a 409 — still permanently unfixable from the UI). Suffixing matches
    // deleteRunbook(), which already solves this for the only other soft-deleted
    // model with a tenant-unique name.
    const suffix = `~deleted-${id}`;
    await prisma.compliancePolicy.update({
      where: { id },
      data: {
        deletedAt: now,
        enabled: false,
        name: `${row.name.slice(0, 200 - suffix.length)}${suffix}`,
      },
    });
    const closed = await closeViolationsForPolicy(id, "deleted");
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "compliance.policy_delete",
      entity: "CompliancePolicy",
      entityId: String(id),
      before: { name: row.name },
      after: { deleted: true, openViolationsClosed: closed },
    });
    return c.json({ ok: true, openViolationsClosed: closed });
  })

  // GET /compliance/results — stored verdicts, newest first
  .get("/results", requireSession, requirePermission({ compliance: ["read"] }), zValidator("query", ComplianceResultsQuery), async (c) => {
    const q = c.req.valid("query");
    const rows = await prisma.complianceCheckResult.findMany({
      where: {
        ...buildCursorWhere(q.cursor),
        ...(q.policyId ? { policyId: q.policyId } : {}),
        ...(q.serverId ? { serverId: q.serverId } : {}),
        ...(q.status ? { status: q.status } : {}),
        policy: { deletedAt: null },
        server: { deletedAt: null, ...(await tenantWhere(c)) },
      },
      orderBy: [{ checkedAt: "desc" }, { id: "desc" }],
      take: q.limit,
      include: { policy: true, server: { select: { id: true, hostname: true } } },
    });
    const body: ComplianceResultListResponse = {
      items: rows.map(toComplianceResultDto),
      // keyset on id (unique); checkedAt ordering with id as tiebreaker keeps
      // pagination stable while results share timestamps inside a scan.
      nextCursor: getNextCursor(rows.map((r) => ({ ...r, id: Number(r.id) })), q.limit),
    };
    return c.json(body);
  })

  // GET /compliance/violations — open by default
  .get("/violations", requireSession, requirePermission({ compliance: ["read"] }), zValidator("query", ComplianceViolationsQuery), async (c) => {
    const q = c.req.valid("query");
    const rows = await prisma.complianceViolation.findMany({
      where: {
        ...buildCursorWhere(q.cursor),
        ...(q.policyId ? { policyId: q.policyId } : {}),
        ...(q.serverId ? { serverId: q.serverId } : {}),
        ...(q.open === true ? { resolvedAt: null } : {}),
        ...(q.open === false ? { resolvedAt: { not: null } } : {}),
        policy: { deletedAt: null },
        server: { deletedAt: null, ...(await tenantWhere(c)) },
      },
      orderBy: { id: "desc" },
      take: q.limit,
      include: { policy: { select: { name: true, severity: true } }, server: { select: { hostname: true } } },
    });
    const body: ComplianceViolationListResponse = {
      items: rows.map(toViolationDto),
      nextCursor: getNextCursor(rows.map((r) => ({ ...r, id: Number(r.id) })), q.limit),
    };
    return c.json(body);
  })

  // GET /compliance/score — the honest denominator: score = pass/(pass+fail),
  // coverage = (pass+fail)/applicable; unsupported/unknown in neither side.
  .get("/score", requireSession, requirePermission({ compliance: ["read"] }), async (c) => {
    const body: ComplianceFleetScoreResponse = await fleetScore(await activeTenantId(c));
    return c.json(body);
  })

  // POST /compliance/scan/:serverId — one host now (audited: it SSHes a host)
  .post("/scan/:serverId", requireSession, requirePermission({ compliance: ["scan"] }), zValidator("param", serverParam), async (c) => {
    const { serverId } = c.req.valid("param");
    try {
      const sshPass = c.req.header("x-ssh-password") || undefined;
      const body: ComplianceScanResponse = await scanServer(serverId, { overridePassword: sshPass });
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "security",
        action: "compliance.scan",
        entity: "Server",
        entityId: String(serverId),
        after: {
          scope: "server",
          answered: body.answered,
          results: body.results.length,
          newViolations: body.newViolations,
          resolvedViolations: body.resolvedViolations,
        },
      });
      return c.json(body);
    } catch (err) {
      return hostFailure(c, err);
    }
  })

  // POST /compliance/scan — fleet sweep (all live servers, or chosen ids)
  .post("/scan", requireSession, requirePermission({ compliance: ["scan"] }), zValidator("json", ComplianceFleetScan), async (c) => {
    const input = c.req.valid("json");
    const r = await scanFleet(input.serverIds, { tenantId: await activeTenantId(c) });
    const body: ComplianceFleetScanResponse = {
      scanned: r.scanned,
      failed: r.failed,
      skipped: r.skipped,
      newViolations: r.newViolations,
      resolvedViolations: r.resolvedViolations,
    };
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "compliance.scan",
      entity: "CompliancePolicy",
      after: { scope: "fleet", ...body },
    });
    return c.json(body);
  })

  // GET /compliance/evidence.csv — the exportable evidence pack. Audited like
  // gpu/utilization.csv: an export of compliance verdicts is exactly the
  // artefact an auditor is handed, and "who exported which version, when"
  // belongs in the audit log.
  .get("/evidence.csv", requireSession, requirePermission({ compliance: ["read"] }), zValidator("query", ComplianceResultsQuery), async (c) => {
    const q = c.req.valid("query");
    const rows = await prisma.complianceCheckResult.findMany({
      where: {
        ...(q.policyId ? { policyId: q.policyId } : {}),
        ...(q.serverId ? { serverId: q.serverId } : {}),
        ...(q.status ? { status: q.status } : {}),
        policy: { deletedAt: null },
        server: { deletedAt: null, ...(await tenantWhere(c)) },
      },
      orderBy: [{ checkedAt: "desc" }, { id: "desc" } ],
      take: 50_000,
      include: { policy: true, server: { select: { id: true, hostname: true } } },
    });
    const items = rows.map(toComplianceResultDto);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "compliance.report_export",
      entity: "ComplianceCheckResult",
      after: { rows: items.length, policyId: q.policyId ?? null, serverId: q.serverId ?? null, status: q.status ?? null },
    });
    return c.body(complianceEvidenceCsv(evidenceCsvRows(items)), 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="compliance-evidence-${new Date().toISOString().slice(0, 10)}.csv"`,
    });
  });

/** checkArgs persisted per kind; keys stay a closed set per kind. */
function checkArgsOf(check: { kind: string; option?: string; expected?: string; timezone?: string }): Record<string, string> {
  switch (check.kind) {
    case "sshd_option":
      return { option: check.option!, expected: check.expected! };
    case "timezone":
      return { timezone: check.timezone! };
    default:
      return {};
  }
}

async function userRefs(c: { get: (k: string) => unknown }): Promise<{ createdById?: string; updatedById?: string }> {
  const user = c.get("user") as { id: string } | undefined;
  return user ? { createdById: user.id, updatedById: user.id } : {};
}

