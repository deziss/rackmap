import {
  REPORT_KIND_LABELS,
  normalizeHeartbeatSchedule,
  type ReportDeliveryStatus,
  type ReportFormat,
  type ReportKind,
  type ReportRunStatus,
  type ReportScope,
  type ReportTrigger,
} from "@inv/shared";
import { escapeEmailHtml, isEmailConfigured, sendEmailOrThrow, EmailNotConfiguredError } from "../email.service.js";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import type { AuditCtx } from "../../lib/audit.js";
import { writeAudit } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import { buildReportTable } from "./data.js";
import { renderCsv, renderPdf } from "./format.js";
import { artifactFileName, readArtifact, removeRunDir, writeArtifact } from "./store.js";

/**
 * Building, storing and delivering one report run (T2-5).
 *
 * ── What a run records ─────────────────────────────────────────────────────
 * A ReportRun row is the auditable answer to "did the access review actually go
 * out, with what in it, to whom". So the run snapshots the definition's name,
 * kind and RECIPIENTS at run time: an operator may edit or delete the definition
 * tomorrow, and the evidence of what was emailed must not follow it.
 *
 * ── Delivery failure is never silent ───────────────────────────────────────
 * `sendEmailOrThrow` is used, not the fire-and-forget `sendEmail`. If SMTP_HOST
 * is unconfigured the run records deliveryStatus="failed" with
 * EmailNotConfiguredError's message; if a definition has no recipients it is
 * "skipped", which is a different, non-alarming state (a download-only report).
 * Either way the artifacts ARE still written and the run's status is still
 * "success" when the build succeeded: the report exists and is downloadable, and
 * the delivery problem is visible in the run list rather than being a vanished
 * email. Marking the whole run "failed" for an SMTP problem would hide a
 * correctly generated report behind an error.
 *
 * ── What a report contains (PII statement) ─────────────────────────────────
 * See the column lists in format.ts. Inventory metadata, entitlement metadata
 * and certificate expiry. Never credentials, vault material, private keys,
 * session recordings or password hashes — asserted by
 * tests/reports-delivery.test.ts, which renders a report against a fixture whose
 * server has a password set and greps the bytes for secret-looking material.
 * The email BODY contains no table data at all: everything is in the attachment,
 * so a forwarded notification does not leak more than the attachment already did.
 */

export interface RunOutcome {
  runId: number;
  status: ReportRunStatus;
  rowCount: number | null;
  delivery: ReportDeliveryStatus | null;
  error: string | null;
  deliveryError: string | null;
  artifacts: { id: number; format: ReportFormat; fileName: string; bytes: number }[];
}

interface RunSubject {
  id: number | null;
  name: string;
  kind: ReportKind;
  recipients: string[];
  formats: ReportFormat[];
  scope: ReportScope;
}

/** Never returns undefined-with-a-loose-type to callers; validates the JSON column. */
function asScope(raw: unknown): ReportScope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  const scope: ReportScope = {};
  if (Array.isArray(o.tagIds)) scope.tagIds = o.tagIds.filter((v): v is number => typeof v === "number");
  if (typeof o.environment === "string") scope.environment = o.environment;
  if (typeof o.locationId === "number") scope.locationId = o.locationId;
  return scope;
}

/**
 * Runs one definition to completion. Never throws for expected failures (a bad
 * query, a dead SMTP server): those become `status`/`error`/`deliveryError` on
 * the run row, because a scheduler tick has nobody to report to but the log.
 */
export async function executeReport(subject: RunSubject, trigger: ReportTrigger, audit: AuditCtx): Promise<RunOutcome> {
  const started = new Date();
  const run = await prisma.reportRun.create({
    data: {
      definitionId: subject.id,
      definitionName: subject.name,
      kind: subject.kind,
      trigger,
      status: "success", // flipped below if the build throws
      startedAt: started,
      recipientsSnapshot: subject.recipients,
    },
    select: { id: true },
  });

  const outcome: RunOutcome = {
    runId: run.id,
    status: "success",
    rowCount: null,
    delivery: null,
    error: null,
    deliveryError: null,
    artifacts: [],
  };

  let csv: Buffer | null = null;
  let pdf: Buffer | null = null;
  let rowCount = 0;
  let truncation: number | undefined;
  let title = `${REPORT_KIND_LABELS[subject.kind]} — ${subject.name}`;
  let metaLines: string[] = [];

  try {
    const table = await buildReportTable(subject.kind, subject.name, subject.scope);
    rowCount = table.rows.length;
    truncation = table.truncated;
    title = table.title;
    metaLines = table.meta;
    for (const format of subject.formats) {
      if (format === "csv") csv = renderCsv(table);
      else pdf = renderPdf(table);
    }
  } catch (err) {
    outcome.status = "failed";
    outcome.error = messageOf(err);
    await prisma.reportRun.update({
      where: { id: run.id },
      data: {
        status: "failed",
        finishedAt: new Date(),
        error: outcome.error,
        deliveryStatus: "skipped",
        deliveryError: "Report could not be built; nothing was delivered.",
      },
    });
    await auditRun(audit, run.id, subject, trigger, outcome);
    return outcome;
  }

  // Artifacts first: the mail can fail, the download must still work.
  for (const [format, buf] of [["csv", csv], ["pdf", pdf]] as const) {
    if (!buf) continue;
    try {
      const fileName = artifactFileName(subject.id, run.id, format);
      const written = writeArtifact(run.id, fileName, buf);
      const row = await prisma.reportArtifact.create({
        data: { runId: run.id, format, fileName: written.safeName, bytes: written.bytes, rowCount },
        select: { id: true, format: true, fileName: true, bytes: true },
      });
      outcome.artifacts.push({ id: row.id, format: row.format as ReportFormat, fileName: row.fileName, bytes: row.bytes });
    } catch (err) {
      // A disk problem is the run's failure mode, not a reason to lose the run row.
      outcome.error = messageOf(err);
    }
  }

  if (subject.recipients.length === 0) {
    outcome.delivery = "skipped";
    outcome.deliveryError = null;
  } else if (!isEmailConfigured()) {
    outcome.delivery = "failed";
    outcome.deliveryError = new EmailNotConfiguredError().message;
  } else {
    try {
      const attachments = outcome.artifacts.map((a) => ({
        filename: a.fileName,
        content: readArtifact(run.id, a.fileName),
        contentType: a.format === "csv" ? "text/csv; charset=utf-8" : "application/pdf",
      }));
      await sendEmailOrThrow({
        to: subject.recipients,
        subject: `[RackMap] ${title}${truncation ? ` (truncated at ${truncation} rows)` : ""}`,
        html: emailBody({ title, metaLines, rowCount, truncated: truncation, formats: subject.formats, runId: run.id, trigger }),
        text: emailText({ title, metaLines, rowCount, truncated: truncation, formats: subject.formats, runId: run.id }),
        attachments,
      });
      outcome.delivery = "sent";
    } catch (err) {
      outcome.delivery = "failed";
      // Only the SMTP error is recorded. nodemailer's message can echo the
      // configured host/user on auth failure, so it is reduced to the reason
      // text; recipient addresses are deliberately not repeated (they are
      // already snapshotted on the run row, which is the auditable place).
      outcome.deliveryError = deliveryMessageOf(err);
    }
  }

  await prisma.reportRun.update({
    where: { id: run.id },
    data: {
      status: outcome.status,
      finishedAt: new Date(),
      rowCount,
      error: outcome.error,
      deliveryStatus: outcome.delivery,
      deliveryError: outcome.deliveryError,
    },
  });
  outcome.rowCount = rowCount;

  if (subject.id !== null) {
    await prisma.reportDefinition.updateMany({
      where: { id: subject.id },
      data: { lastRunAt: new Date(), lastRunStatus: outcome.status },
    });
  }

  await auditRun(audit, run.id, subject, trigger, outcome);
  return outcome;
}

function auditRun(audit: AuditCtx, runId: number, subject: RunSubject, trigger: ReportTrigger, outcome: RunOutcome) {
  return writeAudit({
    ctx: audit,
    category: "data",
    action: "report.run",
    entity: "ReportRun",
    entityId: String(runId),
    after: {
      definitionId: subject.id,
      name: subject.name,
      kind: subject.kind,
      trigger,
      status: outcome.status,
      rowCount: outcome.rowCount ?? 0,
      delivery: outcome.delivery,
      // Recipients are recorded on the run row; the audit entry records only how
      // many, so the audit log (readable by every admin, exported often) does
      // not become a directory of addresses.
      recipients: subject.recipients.length,
      artifacts: outcome.artifacts.map((a) => ({ format: a.format, bytes: a.bytes })),
      error: outcome.error,
      deliveryError: outcome.deliveryError,
    },
  });
}

/**
 * A crash inside a scheduler loop must not be blamed on the report. The message
 * is stored verbatim for operators, so it is also the ONLY thing about a failure
 * that reaches the UI; keep it to the message (no stack, no SQL parameters).
 */
function messageOf(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, 1000);
}

/**
 * nodemailer SMTP errors embed the transport description, i.e. the configured
 * host and sometimes the username (`MailboxUnavailable: ... user@mail.host`).
 * A report run row is readable by anyone with report.read and is exported in
 * audits, so the credential-adjacent part is dropped and only the SMTP verdict
 * is kept.
 */
export function deliveryMessageOf(err: unknown): string {
  const msg = messageOf(err);
  if (err instanceof EmailNotConfiguredError) return msg;
  // Standard SMTP reply form ("550 5.1.1") first, then nodemailer's own
  // `Code Text` shape; both are verdicts, neither echoes host or user.
  const code = /\b([2-5]\d{2} \d\.\d\.\d)\b/.exec(msg)?.[1] ?? /\b([A-Z]{3,4} [0-9.]{3,6})\b/.exec(msg)?.[1];
  const name = /^(?:[A-Za-z]+Error:\s*)?([A-Za-z ]*?)(?:\s*:|$)/.exec(msg)?.[1]?.trim();
  if (code) return `SMTP rejected the message (${code})`;
  if (name && name.length > 3) return `SMTP delivery failed: ${name}`;
  return "SMTP delivery failed";
}

interface BodyArgs {
  title: string;
  metaLines: string[];
  rowCount: number;
  truncated?: number;
  formats: ReportFormat[];
  runId: number;
  trigger?: ReportTrigger;
}

/**
 * Email body: provenance only (what, when, how many rows, which scope) — all
 * data is in the attachment. Keeping the table out of the body means a forwarded
 * notification, a mail-store index or a preview pane does not leak rows that the
 * attachment (and its recipient list) was the controlled way of sharing.
 */
export function emailBody(a: BodyArgs): string {
  const meta = a.metaLines.map((l) => `<li>${escapeEmailHtml(l)}</li>`).join("");
  return (
    `<h2>${escapeEmailHtml(a.title)}</h2>` +
    `<p>Generated ${new Date().toISOString()} by RackMap (${a.trigger === "manual" ? "run now" : "scheduled"}), run #${a.runId}.</p>` +
    `<ul>${meta}</ul>` +
    `<p><strong>${a.rowCount} row(s)</strong>${a.truncated ? ` — truncated at ${a.truncated} rows (REPORT_MAX_ROWS); the CSV attachment is also truncated.` : ""}.</p>` +
    `<p>Attached: ${escapeEmailHtml(a.formats.join(", "))}. The same files are downloadable in RackMap under Reports → history as long as REPORT_RETENTION_DAYS allows.</p>` +
    `<p style="color:#666">This attachment contains infrastructure inventory from this RackMap install. It left the server over the configured SMTP relay — see docs/CONFIGURATION.md.</p>`
  );
}

export function emailText(a: BodyArgs): string {
  return [
    a.title,
    `Generated ${new Date().toISOString()} by RackMap, run #${a.runId}.`,
    ...a.metaLines.map((l) => `- ${l}`),
    `${a.rowCount} row(s)${a.truncated ? ` (truncated at ${a.truncated})` : ""}.`,
    `Attached: ${a.formats.join(", ")}.`,
    "This attachment contains infrastructure inventory from this RackMap install.",
  ].join("\n");
}

// ── retention ───────────────────────────────────────────────────────────────

export interface PruneResult {
  artifactsDeleted: number;
  bytesFreed: number;
}

export const REPORT_RETENTION_JOB = "reports:retention";

/**
 * Deletes artifact BYTES older than REPORT_RETENTION_DAYS, keeping the rows
 * (marked `deletedAt`) so the run history still says what was generated and
 * emailed. The run rows themselves are never pruned — that history is the
 * compliance record; the bytes are the part with a shelf life.
 *
 * Rows whose artifacts are already marked are skipped, so a run whose files were
 * removed out-of-band (a wiped temp dir) is not re-counted every hour.
 */
export async function pruneReportArtifacts(now = new Date()): Promise<PruneResult> {
  const cutoff = new Date(now.getTime() - env.REPORT_RETENTION_DAYS * 86_400_000);
  const stale = await prisma.reportArtifact.findMany({
    where: { deletedAt: null, createdAt: { lt: cutoff } },
    select: { id: true, runId: true, fileName: true, bytes: true },
  });

  let artifactsDeleted = 0;
  let bytesFreed = 0;
  // Artifacts of one run share a directory, and the retention clock is per-run
  // (all of a run's formats are generated in the same second). So a run whose
  // first expired artifact is seen here has its whole directory removed, ONCE,
  // and every artifact row of that run is marked — otherwise a later expired row
  // of the same run would be marked against files that were already deleted
  // directly by an operator, silently reporting a prune that removed nothing.
  const runsTouched = new Set<number>();
  const staleRunIds = new Set(stale.map((a) => a.runId));
  for (const a of stale) {
    try {
      if (!runsTouched.has(a.runId)) {
        bytesFreed += removeRunDir(a.runId);
        runsTouched.add(a.runId);
      }
      await prisma.reportArtifact.update({ where: { id: a.id }, data: { deletedAt: now } });
      artifactsDeleted++;
    } catch (err) {
      console.error(`[reports] retention could not remove artifact ${a.id}:`, messageOf(err));
    }
  }

  // Mark the sibling artifacts of a directory we removed (the other format of the
  // same run, still inside its own retention window's DB view but now gone).
  const siblings = staleRunIds.size
    ? await prisma.reportArtifact.findMany({
        where: { deletedAt: null, runId: { in: [...staleRunIds] } },
        select: { id: true },
      })
    : [];
  for (const sib of siblings) {
    await prisma.reportArtifact.update({ where: { id: sib.id }, data: { deletedAt: now } });
  }

  return { artifactsDeleted, bytesFreed };
}

/** Loads a definition for the routes, 404 when absent. */
export async function loadDefinition(id: number) {
  const def = await prisma.reportDefinition.findUnique({ where: { id } });
  if (!def) throw notFound("Report definition");
  return { ...def, scope: asScope(def.scope) as ReportScope };
}
