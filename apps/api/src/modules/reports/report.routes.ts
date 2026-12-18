import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  IdParam,
  ReportDefinitionCreateInput,
  ReportDefinitionListQuery,
  ReportDefinitionUpdateInput,
  ReportRunIdParam,
  ReportRunListQuery,
  ReportScope,
  REPORT_FORMATS,
  REPORT_KINDS,
  REPORT_KIND_LABELS,
  type ReportFormat,
  type ReportKind,
  type ReportScope as Scope,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { callerIdentity, rateLimit } from "../../middleware/rate-limit.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import {
  createDefinition,
  deleteDefinition,
  getDefinition,
  listDefinitions,
  listRuns,
  loadRun,
  toRunDto,
  updateDefinition,
} from "../../services/reports/definition.service.js";
import { executeReport } from "../../services/reports/run.js";
import { readArtifact } from "../../services/reports/store.js";
import { definitionView } from "./report.audit.js";

/**
 * Reports API (T2-5) — definition CRUD, run history, generate-now, download.
 *
 * ── Permission family `report` (read/create/update/delete/run) ─────────────
 * Reads follow the read permission of the underlying data: a viewer can list
 * servers, so a viewer can read reports and download their artifacts. Choosing
 * WHO gets inventory emailed is an egress decision and stays admin-only, next to
 * `alertChannel:manage`. `run` (generate-now) is granted to editor as well: it
 * changes nothing about who receives anything.
 *
 * ── Audited access is part of the product ─────────────────────────────────
 * Every mutation, every run (the scheduler writes its own audit row) and every
 * artifact DOWNLOAD is audited. A report is fleet data in a file; the compliance
 * value is not only that the access review exists but that who pulled it is on
 * the record.
 *
 * ── Not licence-gated ──────────────────────────────────────────────────────
 * Tier-1/forecast precedent (see modules/gpu/gpu.routes.ts): a report reads rows
 * the install already has and already displays, so gating the access review
 * behind a paywall would gate the compliance answer. No new LicenseFeature.
 */

const runIdParam = ReportRunIdParam;
const artifactParams = ReportRunIdParam.extend({
  artifactId: z.coerce.number().int().positive(),
});

/**
 * Generate-now is rate limited per caller: a run is a fleet-wide read plus a
 * PDF render, so an unbounded button is a self-inflicted DoS (and, if recipients
 * are configured, an email flood).
 */
const runRateLimit = rateLimit({
  windowMs: 60_000,
  max: 12,
  key: (c) => `${callerIdentity(c)}|report-run`,
  message: "Too many report runs. Try again in a minute.",
});

/** Ad hoc run body: a kind without a saved definition. */
const AdHocRunInput = z
  .object({
    kind: z.enum(REPORT_KINDS),
    formats: z.array(z.enum(REPORT_FORMATS)).min(1).max(2).default(["csv"]),
    name: z.string().trim().min(2).max(120).default("Ad hoc report"),
    scope: ReportScope.default({}),
  })
  .strict();

export const reportRoutes = new Hono()
  .use(requireSession)

  // ── Static paths first: /runs and /catalog must beat /:id ─────────────────

  // GET /reports/catalog — kinds + formats, for the UI's selects
  .get("/catalog", async (c) => {
    return c.json({
      kinds: REPORT_KINDS.map((k) => ({ value: k, label: REPORT_KIND_LABELS[k] })),
      formats: REPORT_FORMATS,
    });
  })

  // GET /reports/runs — fleet-wide run history
  .get("/runs", requirePermission({ report: ["read"] }), zValidator("query", ReportRunListQuery), async (c) => {
    return c.json(await listRuns(c.req.valid("query")));
  })

  // GET /reports/runs/:runId — one run with its artifacts
  .get("/runs/:runId", requirePermission({ report: ["read"] }), zValidator("param", runIdParam), async (c) => {
    return c.json(await toRunDto(await loadRun(c.req.valid("param").runId)));
  })

  // GET /reports/runs/:runId/artifacts/:artifactId — download, audited per fetch
  .get("/runs/:runId/artifacts/:artifactId", requirePermission({ report: ["read"] }), zValidator("param", artifactParams), async (c) => {
    const { runId, artifactId } = c.req.valid("param");
    const run = await loadRun(runId);
    const artifact = run.artifacts.find((a) => a.id === artifactId);
    if (!artifact || artifact.deletedAt) throw notFound("Report artifact");

    let buf: Buffer;
    try {
      buf = readArtifact(runId, artifact.fileName);
    } catch {
      // Row without bytes (retention removed the file, or the store moved). Mark
      // the row so the UI stops offering it, and answer 404 rather than 500.
      await prisma.reportArtifact.update({ where: { id: artifact.id }, data: { deletedAt: new Date() } });
      throw notFound("Report artifact (removed by retention)");
    }

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "report.download",
      entity: "ReportArtifact",
      entityId: String(artifact.id),
      after: { runId, definition: run.definitionName, kind: run.kind, format: artifact.format, bytes: artifact.bytes },
    });

    const isCsv = artifact.format === "csv";
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": isCsv ? "text/csv; charset=utf-8" : "application/pdf",
        "Content-Length": String(buf.length),
        "Content-Disposition": `attachment; filename="${artifact.fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  })

  // POST /reports/run — ad hoc generate-now, no definition involved. Never
  // emails (there is no recipient list), which is why it is safe to expose.
  .post("/run", requirePermission({ report: ["run"] }), runRateLimit, zValidator("json", AdHocRunInput), async (c) => {
    const input = c.req.valid("json");
    const outcome = await executeReport(
      { id: null, name: input.name, kind: input.kind, recipients: [], formats: input.formats as ReportFormat[], scope: input.scope as Scope },
      "manual",
      getAuditCtx(c),
    );
    const dto = await toRunDto(await loadRun(outcome.runId));
    // A build that threw is reported as 422 with the run in the body: the run row
    // and its `error` are the useful answer, not a bare 500.
    return c.json(dto, outcome.status === "failed" ? 422 : 201);
  })

  // ── Definitions ───────────────────────────────────────────────────────────

  // GET /reports — list definitions
  .get("/", requirePermission({ report: ["read"] }), zValidator("query", ReportDefinitionListQuery), async (c) => {
    return c.json(await listDefinitions(c.req.valid("query")));
  })

  // POST /reports — create. Audited WITH the recipient list: the interesting
  // audit question is "who configured fleet data to be mailed to that address".
  .post("/", requirePermission({ report: ["create"] }), zValidator("json", ReportDefinitionCreateInput), async (c) => {
    const input = c.req.valid("json");
    const dto = await createDefinition(input, c.get("user")?.id ?? null);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "report.create",
      entity: "ReportDefinition",
      entityId: String(dto.id),
      after: definitionView(dto),
    });
    return c.json(dto, 201);
  })

  // GET /reports/:id — one definition
  .get("/:id", requirePermission({ report: ["read"] }), zValidator("param", IdParam), async (c) => {
    return c.json(await getDefinition(c.req.valid("param").id));
  })

  // PATCH /reports/:id — before+after are both audited so an address can be
  // traced to the admin who added it.
  .patch(
    "/:id",
    requirePermission({ report: ["update"] }),
    zValidator("param", IdParam),
    zValidator("json", ReportDefinitionUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const before = await getDefinition(id);
      const dto = await updateDefinition(id, c.req.valid("json"));
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "data",
        action: "report.update",
        entity: "ReportDefinition",
        entityId: String(id),
        before: definitionView(before),
        after: definitionView(dto),
      });
      return c.json(dto);
    },
  )

  // DELETE /reports/:id — run history survives the definition (see the service).
  .delete("/:id", requirePermission({ report: ["delete"] }), zValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await getDefinition(id);
    const result = await deleteDefinition(id);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "report.delete",
      entity: "ReportDefinition",
      entityId: String(id),
      before: { ...definitionView(before), runsKept: result.runsKept },
    });
    return c.json({ ok: true, deleted: id, runsKept: result.runsKept });
  })

  // GET /reports/:id/runs — one definition's history
  .get("/:id/runs", requirePermission({ report: ["read"] }), zValidator("param", IdParam), zValidator("query", ReportRunListQuery), async (c) => {
    const { id } = c.req.valid("param");
    await getDefinition(id); // 404 rather than an empty list for a missing definition
    return c.json(await listRuns({ ...c.req.valid("query"), definitionId: id }));
  })

  // POST /reports/:id/run — "generate now"
  .post("/:id/run", requirePermission({ report: ["run"] }), runRateLimit, zValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const def = await prisma.reportDefinition.findUnique({ where: { id } });
    if (!def) throw notFound("Report definition");
    const outcome = await executeReport(
      {
        id: def.id,
        name: def.name,
        kind: def.kind as ReportKind,
        recipients: def.recipients,
        formats: def.formats as ReportFormat[],
        scope: (def.scope ?? {}) as Scope,
      },
      "manual",
      getAuditCtx(c),
    );
    const dto = await toRunDto(await loadRun(outcome.runId));
    return c.json(dto, outcome.status === "failed" ? 422 : 201);
  });

/**
 * Exported for tests: the ad hoc run input must never accept recipients. A
 * recipient list is only ever what a saved definition (admin-managed, audited)
 * says, so a generate-now burst can never mail fleet data to an arbitrary
 * address.
 */
export function adHocInputAcceptsRecipients(): boolean {
  return "recipients" in AdHocRunInput.shape;
}
