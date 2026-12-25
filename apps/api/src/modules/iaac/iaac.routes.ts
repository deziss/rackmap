import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  IacApplyInput,
  IacExportQuery,
  IacPlanInput,
  type IacApplyResponse,
  type IacPlanResponse,
  type IacRunDto,
  type RackmapDocument,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { requireSession } from "../../middleware/session.js";
import { callerIdentity, rateLimit } from "../../middleware/rate-limit.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditBestEffort } from "../../lib/audit.js";
import { forbidden, notFound, validationError } from "../../lib/errors.js";
import type { Prisma } from "@prisma/client";
import { applyByDocument, applyByPlanId } from "../../services/iaac/iaac.apply.js";
import { exportRackmap } from "../../services/iaac/iaac.export.js";
import {
  intakeRackmapText,
  intakeRackmapValue,
  prunePlanRecords,
  savePlanRecord,
  type IntakeResult,
} from "../../services/iaac/iaac.store.js";
import { buildPlan, toPlanItemDto } from "../../services/iaac/iaac.plan.js";

/**
 * Declarative inventory — /api/v1/iaac, authenticated (T4-IaC).
 *
 * RBAC (iaac family, see packages/shared/src/permissions.ts):
 *  - `iaac:read`  — export the inventory, read run history. Export is a READ
 *    of everything, so it is audited and rate-limited like the other bulk
 *    reads; it is guaranteed secret-free (schema + column selection agree).
 *  - `iaac:plan`  — the dry run, the product. Editors get this to review a
 *    file's intent before anyone with `apply` commits to it.
 *  - `iaac:apply` — admins only, ALWAYS confirm:true, and internally always a
 *    FRESH plan (a planId re-plans at apply time; the stored plan is intent +
 *    an exactly-once claim, never a list of ops to replay).
 *
 * The response shape mirrors the NetBox preview: counts are always complete,
 * items are capped for readability with a warning when truncated.
 *
 * Accepts a JSON document OR YAML text — the file is the interface, so the
 * CLI posts the file bytes and a human can paste the file into curl.
 */

/** A plan reads the full inventory; 20/5min per caller is generous for CI and
 * still stops a loop from DoSing the DB with full-table reads. */
const planRateLimit = rateLimit({
  windowMs: 5 * 60_000,
  max: 20,
  key: (c) => `${callerIdentity(c)}|iaac-plan`,
  message: "Too many rackmap plans. Try again in a few minutes.",
});

/** An apply is a batch write burst; 5 per 10 min per caller. */
const applyRateLimit = rateLimit({
  windowMs: 10 * 60_000,
  max: 5,
  key: (c) => `${callerIdentity(c)}|iaac-apply`,
  message: "Too many rackmap applies. Wait before applying again.",
});

const exportRateLimit = rateLimit({
  windowMs: 5 * 60_000,
  max: 30,
  key: (c) => `${callerIdentity(c)}|iaac-export`,
  message: "Too many inventory exports. Try again in a few minutes.",
});

/** Plan responses stay readable: 500 items inline, then a truncation notice —
 * the COUNTS are always the truth (NetBox preview precedent). */
const PLAN_ITEM_CAP = 500;

function featureEnabled(): void {
  if (!env.IAC_ENABLED) {
    throw forbidden("the rackmap.yaml feature is disabled on this install (IAC_ENABLED=false)");
  }
}

/** text | document -> validated doc. The byte cap applies to the TEXT path;
 * a JSON body is already bounded by the HTTP layer's body limit. */
function readDocument(body: { document?: unknown; text?: string; prune?: boolean }): IntakeResult & { prune: boolean } {
  if (typeof body.text === "string") {
    if (Buffer.byteLength(body.text, "utf8") > env.IAC_MAX_FILE_BYTES) {
      throw validationError(`rackmap.yaml is limited to ${env.IAC_MAX_FILE_BYTES} bytes on this install (IAC_MAX_FILE_BYTES)`);
    }
    const r = intakeRackmapText(body.text);
    return { ...r, prune: body.prune === true };
  }
  if (body.document !== undefined) {
    const r = intakeRackmapValue(body.document);
    return { ...r, prune: body.prune === true };
  }
  throw validationError("send either { text: '<yaml>' } or { document: {...} }");
}

/** IacDocumentError -> a 400 body whose issues name PATHS only, never values
 * (a rejected secret stays out of the response, as everywhere). */
function documentErrorBody(e: unknown): { error: string; issues: { path: string; message: string }[] } | null {
  if (e instanceof Error && e.name === "IacDocumentError") {
    const issues = (e as unknown as { issues: { path: string; message: string }[] }).issues;
    return { error: e.message, issues };
  }
  return null;
}

function planResponse(planId: string, warnings: string[], result: Awaited<ReturnType<typeof buildPlan>>): IacPlanResponse {
  const capped = result.ops.length > PLAN_ITEM_CAP;
  const allWarnings = [...warnings, ...result.warnings];
  if (capped) {
    allWarnings.push(`only the first ${PLAN_ITEM_CAP} of ${result.ops.length} planned items are listed; the counts are complete`);
  }
  return {
    planId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + env.IAC_PLAN_TTL_MINUTES * 60_000).toISOString(),
    applied: false,
    warnings: allWarnings,
    counts: result.counts,
    items: result.ops.slice(0, PLAN_ITEM_CAP).map(toPlanItemDto),
  };
}

function toRunDto(r: {
  id: number; planId: string; status: string; plannedCounts: Prisma.JsonValue;
  requestedByEmail: string | null; error: string | null; startedAt: Date; finishedAt: Date | null;
}): IacRunDto {
  const c = (r.plannedCounts ?? {}) as Record<string, number>;
  return {
    id: r.id,
    planId: r.planId,
    status: r.status,
    counts: {
      create: c.create ?? 0, update: c.update ?? 0, noop: c.noop ?? 0, restore: c.restore ?? 0,
      delete: c.delete ?? 0, protected: c.protected ?? 0, skip: c.skip ?? 0, total: c.total ?? 0,
    },
    requestedByEmail: r.requestedByEmail,
    error: r.error,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

export const iaacRoutes = new Hono()
  .use(requireSession)

  // POST /iaac/plan — the dry run. { text } or { document }, optional prune.
  .post("/plan", requirePermission({ iaac: ["plan"] }), planRateLimit, zValidator("json", IacPlanInput), async (c) => {
    featureEnabled();
    const body = c.req.valid("json");
    try {
      void prunePlanRecords();
      const { doc, warnings, prune } = readDocument(body);
      const result = await buildPlan(doc, { prune });
      const { planId } = await savePlanRecord({ doc, prune, requestedByEmail: getAuditCtx(c).actorEmail ?? null });
      writeAuditBestEffort({
        ctx: getAuditCtx(c),
        category: "data",
        action: "iaac.plan",
        entity: "iac_run",
        entityId: planId,
        after: { planId, prune, counts: result.counts as unknown as Record<string, unknown> },
      });
      return c.json(planResponse(planId, warnings, result));
    } catch (e) {
      const b = documentErrorBody(e);
      if (b) return c.json(b, 400);
      throw e;
    }
  })

  // POST /iaac/apply — {planId} or {document|text} + confirm:true.
  .post("/apply", requirePermission({ iaac: ["apply"] }), applyRateLimit, zValidator("json", IacApplyInput), async (c) => {
    featureEnabled();
    const body = c.req.valid("json");
    try {
      const ctx = getAuditCtx(c);
      let result: IacApplyResponse;
      if (body.planId !== undefined) {
        if (body.document !== undefined || body.text !== undefined) {
          throw validationError("send planId OR document/text, not both — the plan must be the thing you read");
        }
        result = await applyByPlanId(body.planId, { prune: body.prune, confirm: body.confirm, ctx });
      } else {
        if (body.document === undefined && body.text === undefined) {
          throw validationError("send either planId or document/text");
        }
        result = await applyByDocument(
          { document: body.text !== undefined ? undefined : body.document, text: body.text, prune: body.prune, confirm: body.confirm },
          ctx,
        );
      }
      return c.json(result);
    } catch (e) {
      const b = documentErrorBody(e);
      if (b) return c.json(b, 400);
      throw e;
    }
  })

  // GET /iaac/export — deterministic, secret-free rackmap.yaml.
  .get("/export", requirePermission({ iaac: ["read"] }), exportRateLimit, zValidator("query", IacExportQuery), async (c) => {
    featureEnabled();
    const query = c.req.valid("query");
    const text = await exportRackmap(query);
    writeAuditBestEffort({
      ctx: getAuditCtx(c),
      category: "data",
      action: "iaac.export",
      entity: "iac_export",
      after: { location: query.location ?? null, tag: query.tag ?? null, bytes: Buffer.byteLength(text, "utf8") },
    });
    const name = query.location ? `rackmap.${query.location.replace(/[^a-zA-Z0-9._-]/g, "_")}.yaml` : "rackmap.yaml";
    return new Response(text, {
      headers: {
        "content-type": "application/yaml; charset=utf-8",
        "content-disposition": `attachment; filename="${name}"`,
        "cache-control": "no-store",
      },
    });
  })

  // GET /iaac/runs — plan/apply history (newest first).
  .get("/runs", requirePermission({ iaac: ["read"] }), async (c) => {
    featureEnabled();
    void prunePlanRecords();
    const rows = await prisma.iacRun.findMany({
      orderBy: { startedAt: "desc" },
      take: 50,
      select: {
        id: true, planId: true, status: true, plannedCounts: true,
        requestedByEmail: true, error: true, startedAt: true, finishedAt: true,
      },
    });
    return c.json({ items: rows.map(toRunDto), total: rows.length });
  })

  // GET /iaac/runs/:planId — one run with its per-object rows.
  .get(
    "/runs/:planId",
    requirePermission({ iaac: ["read"] }),
    zValidator("param", z.object({ planId: z.string().min(1).max(64) })),
    async (c) => {
      featureEnabled();
      const { planId } = c.req.valid("param");
      const row = await prisma.iacRun.findUnique({
        where: { planId },
        select: {
          id: true, planId: true, kind: true, status: true, plannedCounts: true, pruneEnabled: true,
          requestedByEmail: true, error: true, startedAt: true, finishedAt: true,
          items: {
            orderBy: { order: "asc" },
            select: { kind: true, key: true, planned: true, status: true, reason: true },
            take: 1001,
          },
        },
      });
      if (!row) throw notFound("Run");
      const { items, kind, pruneEnabled, ...run } = row;
      return c.json({
        ...toRunDto(run),
        kind,
        pruneEnabled,
        items: items.slice(0, 1000).map((i) => ({ kind: i.kind, key: i.key, plan: i.planned, status: i.status, reason: i.reason })),
        itemsTruncated: items.length > 1000,
      });
    },
  );

/** Re-exported for tests that want to assert intake rejects before routes. */
export type { RackmapDocument };
