/**
 * T5-FM-JOBS: the HTTP surface for scheduled backups. Mounted (via
 * files.routes.ts) at /api/v1/files/jobs:
 *
 *   GET    /jobs                    file:read     list (never a credential, never an absolute path)
 *   POST   /jobs                    file:backup   create
 *   GET    /jobs/:id                file:read     one job
 *   PATCH  /jobs/:id                file:backup   edit (validated as a whole job)
 *   DELETE /jobs/:id                file:backup   delete (rows only — its backups SURVIVE)
 *   POST   /jobs/:id/enable|disable file:backup   arm / disarm
 *   POST   /jobs/:id/run            file:backup   run now; 202 ok/partial, 409 while it is running
 *   GET    /jobs/:id/runs           file:read     keyset-paged history
 *   GET    /jobs/runs/:runId        file:read     one run WITH its bounded detail
 *   POST   /jobs/preview            file:read     what a definition matches (ad-hoc or a stored job)
 *   GET    /jobs/validate-schedule  file:read     cron echo + next N fires + interval verdict
 *
 * ── Read vs write verbs ─────────────────────────────────────────────────────
 * `file.backup` gates every write, `file.read` the reads. A viewer therefore
 * can see "nightly-etc, last run failed, 4 files" and the schedule — exactly
 * what the on-call needs — and cannot start, edit, or delete anything. The
 * preview is a READ: it opens the source root and lists it, which is what
 * file.read already authorises everywhere else in this module (browse/list). It
 * writes nothing, so requiring backup on it would block the very diagnosis the
 * editor's form is for.
 *
 * ── Why FILES_BACKUP_ENABLED off-gates to 404 rather than 403 ───────────────
 * Same rule as the rest of the module: a deployment that has not turned the
 * feature on must not confirm the route exists. Off-gating writes only would
 * make a disabled deployment look broken; off-gating everything makes it look
 * absent, which is the truth from outside.
 *
 * ── POST /jobs/:id/run answers 202, not 200 ─────────────────────────────────
 * The response is the run-row summary, which for anything but an instant overlap
 * was produced while the request waited; a client that treats a `partial`
 * run (a cap stopped the walk) as success because the HTTP status was 200 is a
 * bug we refuse to invite. Status lives in the body AND in `status` codes:
 * 202 = a run happened and its own verdict is in the body, 409 = refused before
 * starting (already running).
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { env } from "../../env.js";
import { validationError } from "../../lib/errors.js";
import {
  MAX_SOURCE_PATHS,
  createBackupJob,
  deleteBackupJob,
  describeBackupSchedule,
  getBackupJob,
  getBackupRun,
  listBackupJobs,
  listBackupRuns,
  previewBackupJob,
  previewBackupJobById,
  runBackupJobById,
  setBackupJobEnabled,
  updateBackupJob,
  type BackupJobInput,
} from "../../services/files/backup-jobs.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";

/** Off-gate for this subsystem specifically (the module gate is isFilesEnabled). */
const jobsOff = () => !isFilesEnabled() || !env.FILES_BACKUP_ENABLED;

const idZ = z.coerce.number().int().positive();

/**
 * Job body. Two deliberate absences from the vocabulary:
 *  - `filters` is `z.unknown()`: parseFilterSpec() IS the filter grammar
 *    (RESEARCH §8), and its message names the offending rule — a zod issue would
 *    replace that with "Invalid input". The transfer routes made the same choice.
 *  - no path/host/prefix/credential-shaped field, and `.strict()` refuses the
 *    attempt loudly. A job addresses storage through ROOT IDS only.
 */
const optionsZ = z
  .object({
    includeHidden: z.boolean().optional(),
    onConflict: z.enum(["skip", "overwrite"]).optional(),
    perms: z.boolean().optional(),
    times: z.boolean().optional(),
    maxFiles: z.number().int().min(1).optional(),
    maxBytes: z.number().int().min(1).optional(),
  })
  .strict();

/**
 * A job's selection. `sourcePaths` is the field of record (a browser selection
 * is a SET); `sourcePath` stays accepted so an existing integration or script
 * keeps working, and the service mirrors it off the first entry. Both forms on
 * one request must agree — see normalizeSourcePaths().
 */
const sourcePathsZ = z.array(z.string().max(4096)).min(1).max(MAX_SOURCE_PATHS);

function normalizeSourcePaths(body: { sourcePaths?: string[]; sourcePath?: string }): string[] {
  if (body.sourcePaths !== undefined) {
    if (
      body.sourcePath !== undefined &&
      !body.sourcePaths.includes(body.sourcePath)
    ) {
      throw validationError("Send either sourcePaths or sourcePath, not two different paths");
    }
    return body.sourcePaths;
  }
  if (body.sourcePath !== undefined) return [body.sourcePath];
  throw validationError("sourcePaths (or the legacy sourcePath) is required");
}

/** Every create/patch field; the two differ only in requiredness. */
const jobBodyBaseZ = z
  .object({
    name: z.string().trim().min(1).max(120),
    sourceRootId: z.number().int().positive(),
    sourcePaths: sourcePathsZ.optional(),
    /** @deprecated Single-path alias for `sourcePaths`. */
    sourcePath: z.string().max(4096).optional(),
    destRootId: z.number().int().positive(),
    destPath: z.string().max(4096),
    mode: z.enum(["compressed", "copy"]).optional(),
    format: z.enum(["tar", "tar.gz", "tar.zst", "zip"]).optional(),
    keep: z.number().int().min(0).max(10_000).optional(),
    filters: z.unknown(),
    schedule: z.string().trim().min(1).max(120),
    timezone: z.string().max(64).optional(),
    options: optionsZ.nullish(),
    enabled: z.boolean().optional(),
  })
  .strict();

/** Create: a selection is mandatory. */
const jobBodyZ = jobBodyBaseZ.superRefine((v, ctx) => {
  if (v.sourcePaths === undefined && v.sourcePath === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["sourcePaths"],
      message: "sourcePaths (or the legacy sourcePath) is required",
    });
  }
});

/**
 * Patch = every create field optional. The create-time "a selection is required"
 * refine is dropped (a schedule-only edit legitimately sends no paths) and
 * re-established by the service against the MERGED job, which is also where the
 * schedule and dest-path rules are re-checked.
 */
const jobPatchZ = jobBodyBaseZ
  .partial()
  .extend({ name: z.string().trim().min(1).max(120).optional() })
  .strict();

const previewBodyZ = z
  .object({
    sourceRootId: z.number().int().positive().optional(),
    sourcePaths: sourcePathsZ.optional(),
    /** @deprecated Single-path alias for `sourcePaths`. */
    sourcePath: z.string().max(4096).optional(),
    filters: z.unknown().optional(),
    jobId: z.number().int().positive().optional(),
    options: optionsZ.nullish(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const hasSelection =
      v.sourcePaths !== undefined || v.sourcePath !== undefined;
    if (
      v.jobId == null &&
      (v.sourceRootId == null || !hasSelection || v.filters == null)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Provide jobId, or sourceRootId + sourcePaths + filters",
      });
    }
  });

/** Runs a preview body through the service, which is also the RUN's enumerator. */
async function runPreview(c: Context, body: z.infer<typeof previewBodyZ>) {
  const tenantId = await scopedTenantId(c);
  if (body.jobId != null) return previewBackupJobById(body.jobId, tenantId);
  return previewBackupJob({
    tenantId,
    sourceRootId: body.sourceRootId!,
    sourcePaths: normalizeSourcePaths(body),
    filters: body.filters,
    options: body.options ?? null,
  });
}

export const jobsRoutes = new Hono()
  .use(requireSession)

  // ── list ──────────────────────────────────────────────────────────────────
  .get("/", requirePermission({ file: ["read"] }), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      return c.json({ jobs: await listBackupJobs(await scopedTenantId(c)), enabled: true });
    } catch (err) {
      return failFiles(c, err, "backup jobs list");
    }
  })

  // ── schedule advisory (READ: it computes, it changes nothing) ─────────────
  // `strict` is deliberately NOT applied here: an operator probing an expression
  // must get the honest next-fire list even for a schedule this deployment will
  // refuse to save, and the response says so in `error`.
  .get(
    "/validate-schedule",
    requirePermission({ file: ["read"] }),
    zValidator("query", z.object({ expr: z.string().min(1).max(120), tz: z.string().max(64).optional(), count: z.coerce.number().int().min(1).max(20).optional() })),
    async (c) => {
      if (jobsOff()) return filesOff(c);
      const q = c.req.valid("query");
      return c.json(describeBackupSchedule(q.expr, q.tz ?? "", q.count ?? 5));
    },
  )

  // ── the matching-files preview (the same engine the run walks) ────────────
  .post("/preview", requirePermission({ file: ["read"] }), zValidator("json", previewBodyZ), async (c) => {
    if (jobsOff()) return filesOff(c);
    const body = c.req.valid("json");
    try {
      return c.json(await runPreview(c, body));
    } catch (err) {
      return failFiles(c, err, "backup preview");
    }
  })

  // ── one run's detail (before /jobs/:id, which would eat "runs") ───────────
  .get("/runs/:runId", requirePermission({ file: ["read"] }), zValidator("param", z.object({ runId: idZ })), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      return c.json({ run: await getBackupRun(c.req.valid("param").runId, await scopedTenantId(c)) });
    } catch (err) {
      return failFiles(c, err, "backup run get");
    }
  })

  // ── create ────────────────────────────────────────────────────────────────
  .post("/", requirePermission({ file: ["backup"] }), zValidator("json", jobBodyZ), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const body = c.req.valid("json");
      const job = await createBackupJob(
        { ...body, sourcePaths: normalizeSourcePaths(body) } as BackupJobInput,
        getAuditCtx(c),
        tenantId,
      );
      return c.json({ job }, 201);
    } catch (err) {
      return failFiles(c, err, "backup job create");
    }
  })

  .get("/:id", requirePermission({ file: ["read"] }), zValidator("param", z.object({ id: idZ })), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      return c.json({ job: await getBackupJob(c.req.valid("param").id, await scopedTenantId(c)) });
    } catch (err) {
      return failFiles(c, err, "backup job get");
    }
  })

  .patch("/:id", requirePermission({ file: ["backup"] }), zValidator("param", z.object({ id: idZ })), zValidator("json", jobPatchZ), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const body = c.req.valid("json");
      const { sourcePaths, sourcePath, ...rest } = body;
      const job = await updateBackupJob(
        c.req.valid("param").id,
        {
          ...rest,
          ...(sourcePaths !== undefined || sourcePath !== undefined
            ? { sourcePaths: normalizeSourcePaths({ sourcePaths, sourcePath }) }
            : {}),
        },
        getAuditCtx(c),
        tenantId,
      );
      return c.json({ job });
    } catch (err) {
      return failFiles(c, err, "backup job update");
    }
  })

  .delete("/:id", requirePermission({ file: ["backup"] }), zValidator("param", z.object({ id: idZ })), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      await deleteBackupJob(c.req.valid("param").id, getAuditCtx(c), tenantId);
      return c.json({ ok: true });
    } catch (err) {
      return failFiles(c, err, "backup job delete");
    }
  })

  .post("/:id/enable", requirePermission({ file: ["backup"] }), zValidator("param", z.object({ id: idZ })), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      return c.json({ job: await setBackupJobEnabled(c.req.valid("param").id, true, getAuditCtx(c), tenantId) });
    } catch (err) {
      return failFiles(c, err, "backup job enable");
    }
  })

  .post("/:id/disable", requirePermission({ file: ["backup"] }), zValidator("param", z.object({ id: idZ })), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      return c.json({ job: await setBackupJobEnabled(c.req.valid("param").id, false, getAuditCtx(c), tenantId) });
    } catch (err) {
      return failFiles(c, err, "backup job disable");
    }
  })

  // ── run now ───────────────────────────────────────────────────────────────
  .post("/:id/run", requirePermission({ file: ["backup"] }), zValidator("param", z.object({ id: idZ })), async (c) => {
    if (jobsOff()) return filesOff(c);
    try {
      const id = c.req.valid("param").id;
      // Tenant gate BEFORE the fire: runBackupJobById loads by primary key (a
      // scheduled fire has no request to scope), so the ROUTE owns the scope.
      await getBackupJob(id, await scopedTenantId(c));
      const summary = await runBackupJobById(id, "manual", getAuditCtx(c));
      if (summary.status === "skipped-overlap") {
        // A plain "the previous run is still going" is the whole answer, and the
        // run row was written so the history shows the refused attempt.
        return c.json({ error: { code: "CONFLICT", message: summary.error ?? "This job is already running" }, run: summary }, 409);
      }
      return c.json({ run: summary }, 202);
    } catch (err) {
      return failFiles(c, err, "backup job run");
    }
  })

  // ── history ───────────────────────────────────────────────────────────────
  .get(
    "/:id/runs",
    requirePermission({ file: ["read"] }),
    zValidator("param", z.object({ id: idZ })),
    zValidator("query", z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).optional() })),
    async (c) => {
      if (jobsOff()) return filesOff(c);
      try {
        const q = c.req.valid("query");
        const page = await listBackupRuns(c.req.valid("param").id, await scopedTenantId(c), { before: q.before, limit: q.limit });
        return c.json(page);
      } catch (err) {
        return failFiles(c, err, "backup runs list");
      }
    },
  );
