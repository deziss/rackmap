/**
 * T5-FM-JOBS: the job SERVICE — CRUD, schedule validation, and the orchestration
 * of one run. `backup-core.ts` executes a run against two VFSes and knows nothing
 * about the database; this file owns the rows, the lease, the caps and the audit
 * trail, and `backup-scheduler.ts` owns croner. (prune.ts / reports/{schedule,
 * scheduler}.ts are the structural models; this file deliberately has no HTTP in
 * it, exactly like files.service.ts.)
 *
 * ── The filter is NEVER re-invented here ────────────────────────────────────
 * `filtersJson` is written only from `parseFilterSpec()`'s OUTPUT (normalised,
 * so what the row holds is what the engine saw), and a run compiles it with
 * `compileFilter()` inside `backup-core.ts` — the same call the preview route
 * makes (RESEARCH §8: the UI promise and the job behaviour cannot drift because
 * they are the same function).
 *
 * ── Why a run row is created BEFORE the work ────────────────────────────────
 * A run that dies mid-flight (process killed, destination host gone) must still
 * be visible as `running`/`failed`, and its `filtersSnapshot` must be the spec
 * that ACTUALLY ran. So the row is inserted first, with the snapshot, and only
 * then does any byte move. `running` rows are also the collision signal the
 * overlap rule reads (below).
 *
 * ── Overlap policy, stated exactly ──────────────────────────────────────────
 * One run per job per process (an in-process `inFlight` set) AND per replica set
 * (the `files:backup:<jobId>` lease from services/job-lock.service.ts, which is
 * shared through the `scheduler_lock` table). A trigger that cannot get either
 * is RECORDED as a run with status `skipped-overlap` and is not queued: a backup
 * that starts three hours after the previous one finished is usually not what
 * the operator meant by "nightly", and silently queueing it hides the fact that
 * the last run is still going on. croner's own `protect` skips the tick, so
 * normally the SECOND trigger would not even arrive; the recorded row exists for
 * manual "Run now" presses against a running job, which is a real thing users do.
 *
 * The lease is acquired with `acquireJobLock`/`releaseJobLock` rather than
 * `withJobLock`: the loser must write a history row, and `withJobLock`'s
 * `acquired:false` result would throw that requirement away.
 */
import { Cron } from "croner";
import {
  isValidHeartbeatTimeZone,
  normalizeHeartbeatSchedule,
} from "@inv/shared";
import { Prisma, type FileBackupJob, type FileBackupRun } from "@prisma/client";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { AppError, notFound, validationError } from "../../lib/errors.js";
import { writeAuditDirect } from "../../lib/audit.js";
import type { AuditCtx } from "../../lib/audit.js";
import { parseFilterSpec, type FilterSpec } from "../../lib/file-filters.js";
import {
  resolveSensitiveDir,
  safeFileStem,
} from "../../lib/safe-storage-dir.js";
import { sanitizeRelativePath } from "../../lib/files/paths.js";
import {
  safeErrorDetail,
  VfsConflictError,
  type Vfs,
} from "../../lib/files/types.js";
import type { ArchiveFormat } from "../../lib/files/archives.js";
import { openVfs, resolveRoot } from "../files.service.js";
import { acquireJobLock, releaseJobLock } from "../job-lock.service.js";
import { emitAlert } from "../alerting/emit.js";
import { commit } from "./versions.js";
import {
  jobTempFile,
  previewMatch,
  rotateJobOutputs,
  resolveJobLimits,
  runBackup,
  stripSourcePrefix,
  type JobOptions,
  type RunResult,
} from "./backup-core.js";

/* ── validation (shared by create, patch, and the scheduler's arming) ──────── */

export const BACKUP_MODES = ["compressed", "copy"] as const;
export const BACKUP_FORMATS: ArchiveFormat[] = [
  "tar",
  "tar.gz",
  "tar.zst",
  "zip",
];

/** Active tenant as a prisma `where` fragment; 0 = MSP off = no scoping. */
function tenantFilter(tenantId: number) {
  return tenantId ? { tenantId } : {};
}

/** Root-relative path, "" allowed (= the root itself). Throws 409 through sanitize. */
export function cleanBackupPath(raw: unknown, field: string): string {
  if (typeof raw !== "string")
    throw validationError(`${field} must be a string`);
  const trimmed = raw
    .trim()
    .replace(/^\.?\//, "")
    .replace(/\/+$/, "");
  const safe = sanitizeRelativePath(trimmed);
  return safe.key;
}

/**
 * Ceiling on paths per job. A UI selection is naturally bounded by what fits on
 * screen (the browser's own selection cap is the transfer route's
 * `FILES_TRANSFER_MAX_PATHS`, 200 by default), so this is a guard against a
 * hand-crafted body, not a knob operators need.
 */
export const MAX_SOURCE_PATHS = 200;

/**
 * Normalise a job's source paths: clean each one with the same rules as the
 * legacy single path, drop exact duplicates (selecting `etc/nginx` twice is one
 * path, not two, and walking it twice would double the archive), and refuse
 * nested selections.
 *
 * Nesting is refused rather than de-duplicated on purpose: `etc` + `etc/nginx`
 * would put every nginx file in the archive TWICE under two different names
 * (`etc/nginx/x` and `nginx/x`), which is exactly the kind of quietly-wrong
 * archive a backup system must not produce. The error names both paths so the
 * operator can unselect one. A path that is a strict ancestor of another is
 * also pointless — the ancestor already covers it.
 */
export function cleanBackupPaths(
  raw: unknown,
  field = "sourcePaths",
): string[] {
  if (!Array.isArray(raw))
    throw validationError(`${field} must be an array of paths`);
  if (raw.length === 0)
    throw validationError(`${field} needs at least one path`);
  if (raw.length > MAX_SOURCE_PATHS) {
    throw validationError(
      `${field} accepts at most ${MAX_SOURCE_PATHS} paths (got ${raw.length})`,
    );
  }
  const out: string[] = [];
  for (const entry of raw) {
    const key = cleanBackupPath(entry, field);
    if (!out.includes(key)) out.push(key);
  }
  // "" (the whole root) supersedes every other path; report it as a nesting
  // conflict instead of silently discarding the operator's other selections.
  for (const a of out) {
    for (const b of out) {
      if (a === b) continue;
      const nests = a === "" || b === "" || b.startsWith(`${a}/`);
      if (nests) {
        throw validationError(
          `${field} must not nest: "${a || "/"}" already contains "${b || "/"}". A nested selection would archive the inner paths twice under two different names.`,
        );
      }
    }
  }
  return out;
}

/**
 * Read a row's source paths. `sourcePaths` is the column of record, but a row
 * written before that column existed (or a manual insert) only has `sourcePath`,
 * so the legacy value is the fallback — never "" unless the row genuinely means
 * "the whole root".
 */
export function rowSourcePaths(row: {
  sourcePaths: Prisma.JsonValue;
  sourcePath: string;
}): string[] {
  const raw = Array.isArray(row.sourcePaths)
    ? (row.sourcePaths as unknown[])
    : null;
  if (!raw || raw.length === 0) return [row.sourcePath];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const key = cleanBackupPath(entry, "sourcePaths");
    if (!out.includes(key)) out.push(key);
  }
  return out.length > 0 ? out : [row.sourcePath];
}

/**
 * croner's `timezone` for a stored value: `undefined` = the machine's own zone,
 * which is exactly what a job's `timezone = ""` means. Passing "UTC" here would
 * silently move every legacy/unset zone by the box's offset — the class of bug
 * reports/schedule.ts documents at length.
 */
function cronZone(timezone: string): string | undefined {
  return timezone === "" ? undefined : timezone;
}

function nextBackupRunInZone(
  expr: string,
  timezone: string,
  from: Date,
): Date | null {
  const tz = cronZone(timezone);
  return new Cron(expr, {
    ...(tz ? { timezone: tz } : {}),
    mode: "5-part",
    domAndDow: false,
    paused: true,
  }).nextRun(from);
}

/**
 * Normalise + validate a schedule. `strict` is true for saves and manual runs
 * (the min-interval floor applies), false for the advisory validate-schedule
 * route: an operator probing "what would this fire at" is not changing anything,
 * and `* * * * *` has been an honest answer here for a hundred years.
 */
export function assertBackupSchedule(
  schedule: string,
  timezone: string,
  now = new Date(),
  strict = true,
): string {
  const normalized = normalizeHeartbeatSchedule(schedule);
  if (!normalized.ok) throw validationError(normalized.error);
  const tz = cronZone(timezone);
  if (timezone !== "" && !isValidHeartbeatTimeZone(timezone))
    throw validationError(
      `Unknown time zone "${timezone}" (use an IANA name like Europe/Berlin, or "" for the server's)`,
    );
  let cron: Cron;
  try {
    // Same options reports/schedule.ts uses: vixie 5-part with dom AND dow as OR.
    cron = new Cron(normalized.expr, {
      ...(tz ? { timezone: tz } : {}),
      mode: "5-part",
      domAndDow: false,
      paused: true,
    });
  } catch (err) {
    throw validationError(
      `This schedule cannot be armed: ${(err as Error).message}`,
    );
  }
  let nexts: Date[] = [];
  try {
    nexts = cron.nextRuns(2, now);
  } catch {
    nexts = [];
  }
  if (nexts.length === 0)
    throw validationError(
      "This schedule never fires (check the expression and the time zone)",
    );
  if (strict) {
    if (nexts.length < 2) {
      // One fire in the next 5 years: the interval cannot be proven. Reports
      // treat this as schedulable, a timed disk writer refuses: "0 0 31 2 *"
      // would be an interval violation whose error looks like a bug.
      throw validationError(
        `This schedule fires too rarely to prove it respects the ${env.FILES_BACKUP_MIN_INTERVAL_MIN} minute floor (only one run in the next 5 years). Pick a normal daily or weekly pattern.`,
      );
    }
    const gapMin = (nexts[1]!.getTime() - nexts[0]!.getTime()) / 60_000;
    if (gapMin < env.FILES_BACKUP_MIN_INTERVAL_MIN) {
      throw validationError(
        `This schedule runs every ${formatMs(gapMin * 60_000)}, below the FILES_BACKUP_MIN_INTERVAL_MIN floor of ${env.FILES_BACKUP_MIN_INTERVAL_MIN} minutes. A backup that hammers a large path is an incident, not a schedule.`,
      );
    }
  }
  return normalized.expr;
}

function formatMs(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h}h` : `${h}h${m % 60}m`;
}

/** Next fire time for the DTO; null when the expression is unusable at runtime. */
export function nextBackupRun(
  schedule: string,
  timezone: string,
  from = new Date(),
): Date | null {
  try {
    const normalized = normalizeHeartbeatSchedule(schedule);
    if (!normalized.ok) return null;
    return nextBackupRunInZone(normalized.expr, timezone, from);
  } catch {
    return null;
  }
}

/** validate-schedule route body (server side stays croner-only: no cronstrue here). */
export function describeBackupSchedule(
  schedule: string,
  timezone: string,
  count = 5,
): {
  ok: boolean;
  expr?: string;
  timezone: string;
  nextRuns: string[];
  minGapMinutes: number | null;
  error?: string;
} {
  const tzLabel = timezone === "" ? "(server time zone)" : timezone;
  try {
    const normalized = normalizeHeartbeatSchedule(schedule);
    if (!normalized.ok)
      return {
        ok: false,
        timezone: tzLabel,
        nextRuns: [],
        minGapMinutes: null,
        error: normalized.error,
      };
    if (timezone !== "" && !isValidHeartbeatTimeZone(timezone)) {
      return {
        ok: false,
        timezone: tzLabel,
        nextRuns: [],
        minGapMinutes: null,
        error: `Unknown time zone "${timezone}"`,
      };
    }
    const now = new Date();
    const cron = new Cron(normalized.expr, {
      ...(cronZone(timezone) ? { timezone: cronZone(timezone)! } : {}),
      mode: "5-part",
      domAndDow: false,
      paused: true,
    });
    const runs = cron.nextRuns(Math.max(1, Math.min(20, count)), now);
    const gap =
      runs.length >= 2
        ? (runs[1]!.getTime() - runs[0]!.getTime()) / 60_000
        : null;
    return {
      ok: true,
      expr: normalized.expr,
      timezone: tzLabel,
      nextRuns: runs.map((d) => d.toISOString()),
      minGapMinutes: gap === null ? null : Math.round(gap * 10) / 10,
      ...(gap !== null && gap < env.FILES_BACKUP_MIN_INTERVAL_MIN
        ? {
            error: `Below the ${env.FILES_BACKUP_MIN_INTERVAL_MIN} minute floor — saving this schedule will be refused (FILES_BACKUP_MIN_INTERVAL_MIN).`,
          }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      timezone: tzLabel,
      nextRuns: [],
      minGapMinutes: null,
      error: (err as Error).message,
    };
  }
}

/* ── DTO ───────────────────────────────────────────────────────────────────── */

export interface BackupJobDto {
  id: number;
  tenantId: number;
  name: string;
  enabled: boolean;
  sourceRootId: number;
  sourceRootName: string | null;
  /** Every selected path, archive order. The UI's primary field. */
  sourcePaths: string[];
  /** @deprecated Mirrors `sourcePaths[0]`; kept for one release. */
  sourcePath: string;
  destRootId: number;
  destRootName: string | null;
  destPath: string;
  mode: "compressed" | "copy";
  format: ArchiveFormat;
  keep: number;
  stem: string;
  filters: unknown;
  schedule: string;
  timezone: string;
  options: unknown;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastOutput: string | null;
  consecutiveFailures: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BackupRunDto {
  id: number;
  jobId: number;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  matched: number | null;
  copied: number | null;
  skipped: number | null;
  /** Decimal STRINGS, never Number(): a backup set exceeds 2^53 easily. */
  bytesIn: string | null;
  bytesOut: string | null;
  archiveKey: string | null;
  error: string | null;
  stopReason: string | null;
  notes: string[];
  filtersSnapshot: unknown;
  detail?: unknown;
  detailTruncated?: boolean;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/**
 * `notes` is JSONB written by this same service, but rows predating the column
 * (or a hand-edited one) must not take down the runs list, so anything that is
 * not an array of strings degrades to "no notes".
 */
function readRunNotes(value: Prisma.JsonValue): string[] {
  return Array.isArray(value)
    ? value.filter((n): n is string => typeof n === "string")
    : [];
}

/** Run row → DTO. `detail` is only included when asked for (list views skip it: it is the heavy column). */
export function runDto(
  row: FileBackupRun,
  opts: { detail?: boolean } = {},
): BackupRunDto {
  return {
    id: row.id,
    jobId: row.jobId,
    startedAt: row.startedAt.toISOString(),
    finishedAt: iso(row.finishedAt),
    status: row.status,
    matched: row.matched,
    copied: row.copied,
    skipped: row.skipped,
    bytesIn: row.bytesIn === null ? null : row.bytesIn.toString(),
    bytesOut: row.bytesOut === null ? null : row.bytesOut.toString(),
    archiveKey: row.archiveKey,
    error: row.error,
    stopReason: row.stopReason,
    notes: readRunNotes(row.notes),
    filtersSnapshot: row.filtersSnapshot ?? null,
    ...(opts.detail
      ? { detail: row.detailJson ?? [], detailTruncated: row.detailTruncated }
      : {}),
  };
}

type JobWithRoots = FileBackupJob & {
  sourceRoot: { name: string } | null;
  destRoot: { name: string } | null;
};

export function jobDto(row: JobWithRoots): BackupJobDto {
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    enabled: row.enabled,
    sourceRootId: row.sourceRootId,
    sourceRootName: row.sourceRoot?.name ?? null,
    sourcePaths: rowSourcePaths(row),
    sourcePath: row.sourcePath,
    destRootId: row.destRootId,
    destRootName: row.destRoot?.name ?? null,
    destPath: row.destPath,
    mode: row.mode === "copy" ? "copy" : "compressed",
    format: row.format as ArchiveFormat,
    keep: row.keep,
    stem: row.stem,
    filters: row.filtersJson ?? null,
    schedule: row.schedule,
    timezone: row.timezone,
    options: row.optionsJson ?? null,
    lastRunAt: iso(row.lastRunAt),
    lastStatus: row.lastStatus,
    lastError: row.lastError,
    lastOutput: row.lastOutput,
    consecutiveFailures: row.consecutiveFailures,
    nextRunAt: iso(row.nextRunAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const jobInclude = {
  sourceRoot: { select: { name: true } },
  destRoot: { select: { name: true } },
} as const;

/* ── input schema (service-side: routes validate shape, this owns semantics) ─ */

export interface BackupJobInput {
  name: string;
  sourceRootId: number;
  /** Selected paths. Routes may still send the legacy single `sourcePath`. */
  sourcePaths: readonly string[];
  destRootId: number;
  destPath: string;
  mode?: "compressed" | "copy";
  format?: ArchiveFormat;
  keep?: number;
  filters: unknown;
  schedule: string;
  timezone?: string;
  options?: JobOptions | null;
  enabled?: boolean;
}

/**
 * A patch is partial EXCEPT that `sourcePaths`, when present, replaces the whole
 * selection (there is no sensible "add one path" merge for a set the browser
 * picked). Legacy callers sending a single `sourcePath` are translated by the
 * route, so the service sees one shape.
 */
export type BackupJobPatch = Partial<Omit<BackupJobInput, "sourcePaths">> & {
  sourcePaths?: readonly string[];
};

/**
 * Everything a create/patch shares: normalize paths, run the spec through the
 * ONE filter parser, validate the schedule, check both roots exist in this
 * tenant and that the destination can receive writes at all. Returns rows +
 * canonical values; nothing is written by this function.
 */
async function resolveJobFields(
  input: BackupJobInput,
  tenantId: number,
  strictSchedule: boolean,
) {
  const name = input.name.trim();
  if (!name || name.length > 120)
    throw validationError("name must be 1-120 characters");
  const mode = input.mode ?? "compressed";
  if (!BACKUP_MODES.includes(mode))
    throw validationError(`mode must be one of ${BACKUP_MODES.join(", ")}`);
  const format = input.format ?? "tar.gz";
  if (!BACKUP_FORMATS.includes(format))
    throw validationError(`format must be one of ${BACKUP_FORMATS.join(", ")}`);
  const keep = input.keep ?? 14;
  if (!Number.isInteger(keep) || keep < 0 || keep > 10_000)
    throw validationError("keep must be 0-10000 (0 = keep everything)");
  const sourcePaths = cleanBackupPaths(input.sourcePaths);
  const destPath = cleanBackupPath(input.destPath, "destPath");

  let spec: FilterSpec;
  try {
    spec = parseFilterSpec(input.filters);
  } catch (err) {
    // FilterParseError's message names the offending rule; it IS the operator-facing text.
    throw validationError((err as Error).message);
  }
  const limits = resolveJobLimits(input.options ?? null);
  const schedule = assertBackupSchedule(
    input.schedule,
    input.timezone ?? "",
    new Date(),
    strictSchedule,
  );

  // Both roots must exist for THIS tenant; a job may not point at another
  // tenant's root even by guessing ids.
  const source = await prisma.fileRoot.findFirst({
    where: { id: input.sourceRootId, ...tenantFilter(tenantId) },
  });
  if (!source) throw notFound("Source file root");
  const dest = await prisma.fileRoot.findFirst({
    where: { id: input.destRootId, ...tenantFilter(tenantId) },
  });
  if (!dest) throw notFound("Destination file root");
  if (dest.readOnly) {
    // Same honesty as the mutation routes: it is the ROOT that refuses, and the
    // operator has to know to flip its flag rather than hunt for a permission.
    throw new VfsConflictError(
      `Destination root "${dest.name}" is read-only: RackMap will not write backups into it.`,
    );
  }
  if (dest.kind === "s3") {
    // Not a refusal — a contract statement (the local root's base path is a
    // bucket PREFIX whose root object cannot be created, docs/files.md §9).
    // The engine already skips rotation for destPath "" and says so in the run.
  }
  // The self-rotation guard has to consider EVERY selected path now: an output
  // directory inside ANY of them would let keep-N deletes eat the data being
  // backed up as soon as the first archive lands.
  const inside = sourcePaths.find(
    (sp) => destPath === sp || destPath.startsWith(`${sp}/`),
  );
  if (source.id === dest.id && destPath !== "" && inside !== undefined) {
    throw validationError(
      `destPath must not be inside a source path ("${inside}") — a job that backs a directory up into itself would rotate the source away.`,
    );
  }
  return {
    name,
    mode,
    format,
    keep,
    sourcePaths,
    destPath,
    spec,
    schedule,
    source,
    dest,
    limits,
    timezone: input.timezone ?? "",
  };
}

/* ── CRUD ──────────────────────────────────────────────────────────────────── */

export async function listBackupJobs(
  tenantId: number,
): Promise<BackupJobDto[]> {
  const rows = await prisma.fileBackupJob.findMany({
    where: tenantFilter(tenantId),
    orderBy: { name: "asc" },
    include: jobInclude,
  });
  return rows.map(jobDto);
}

export async function getBackupJob(
  id: number,
  tenantId: number,
): Promise<BackupJobDto> {
  const row = await prisma.fileBackupJob.findFirst({
    where: { id, ...tenantFilter(tenantId) },
    include: jobInclude,
  });
  if (!row) throw notFound("Backup job");
  return jobDto(row);
}

async function loadJobRow(
  id: number,
  tenantId: number,
): Promise<FileBackupJob> {
  const row = await prisma.fileBackupJob.findFirst({
    where: { id, ...tenantFilter(tenantId) },
  });
  if (!row) throw notFound("Backup job");
  return row;
}

/** Slug for output names, made unique among jobs so rotation can never confuse two. */
async function uniqueStem(tenantId: number, name: string): Promise<string> {
  const base = safeFileStem(name, 60);
  const taken = new Set(
    (
      await prisma.fileBackupJob.findMany({
        where: tenantFilter(tenantId),
        select: { stem: true },
      })
    ).map((r) => r.stem),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const cand = `${base}-${n}`.slice(0, 60);
    if (!taken.has(cand)) return cand;
  }
  throw validationError("Could not derive a unique output name for this job");
}

export async function createBackupJob(
  input: BackupJobInput,
  ctx: AuditCtx,
  tenantId: number,
): Promise<BackupJobDto> {
  const f = await resolveJobFields(input, tenantId, true);
  const stem = await uniqueStem(tenantId, f.name);
  const row = await prisma.fileBackupJob
    .create({
      data: {
        ...tenantFilter(tenantId),
        name: f.name,
        enabled: input.enabled ?? true,
        sourceRootId: f.source.id,
        // Column of record plus the deprecated mirror, always in sync.
        sourcePaths: JSON.parse(
          JSON.stringify(f.sourcePaths),
        ) as Prisma.InputJsonValue,
        sourcePath: f.sourcePaths[0] ?? "",
        destRootId: f.dest.id,
        destPath: f.destPath,
        mode: f.mode,
        format: f.format,
        keep: f.keep,
        filtersJson: JSON.parse(
          JSON.stringify(f.spec),
        ) as Prisma.InputJsonValue,
        schedule: f.schedule,
        timezone: f.timezone,
        optionsJson: input.options
          ? (JSON.parse(JSON.stringify(input.options)) as Prisma.InputJsonValue)
          : undefined,
        stem,
        nextRunAt: nextBackupRun(f.schedule, f.timezone),
      },
      include: jobInclude,
    })
    .catch((err: unknown) => {
      if ((err as { code?: string }).code === "P2002") {
        throw new AppError(
          "CONFLICT",
          `A backup job named "${f.name}" already exists`,
          409,
        );
      }
      throw err;
    });

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.backup_job_create",
    entity: "file_backup_job",
    entityId: String(row.id),
    after: auditJobShape(row),
  });
  return jobDto(row);
}

export async function updateBackupJob(
  id: number,
  patch: BackupJobPatch,
  ctx: AuditCtx,
  tenantId: number,
): Promise<BackupJobDto> {
  const existing = await loadJobRow(id, tenantId);
  // A patch is joined onto the stored row, so semantics are validated against
  // the COMPLETE job (a schedule edit must still respect the stored timezone…).
  const merged: BackupJobInput = {
    name: patch.name ?? existing.name,
    sourceRootId: patch.sourceRootId ?? existing.sourceRootId,
    // An explicit array replaces the selection wholesale; omitting it keeps the
    // stored set (a patch that only edits the schedule must not narrow the job
    // to one path, which is what reading the legacy mirror would have done).
    sourcePaths: patch.sourcePaths ?? rowSourcePaths(existing),
    destRootId: patch.destRootId ?? existing.destRootId,
    destPath: patch.destPath ?? existing.destPath,
    mode: patch.mode ?? (existing.mode === "copy" ? "copy" : "compressed"),
    format: patch.format ?? (existing.format as ArchiveFormat),
    keep: patch.keep ?? existing.keep,
    filters: patch.filters ?? existing.filtersJson,
    schedule: patch.schedule ?? existing.schedule,
    timezone: patch.timezone ?? existing.timezone,
    options:
      patch.options === undefined
        ? ((existing.optionsJson ?? null) as unknown as JobOptions | null)
        : patch.options,
    enabled: patch.enabled ?? existing.enabled,
  };
  const f = await resolveJobFields(merged, tenantId, true);
  const before = auditJobShape(existing);

  const row = await prisma.fileBackupJob.update({
    where: { id: existing.id },
    data: {
      name: f.name,
      enabled: merged.enabled,
      sourceRootId: f.source.id,
      sourcePaths: JSON.parse(
        JSON.stringify(f.sourcePaths),
      ) as Prisma.InputJsonValue,
      sourcePath: f.sourcePaths[0] ?? "",
      destRootId: f.dest.id,
      destPath: f.destPath,
      mode: f.mode,
      format: f.format,
      keep: f.keep,
      filtersJson: JSON.parse(JSON.stringify(f.spec)) as Prisma.InputJsonValue,
      schedule: f.schedule,
      timezone: f.timezone,
      optionsJson: merged.options
        ? (JSON.parse(JSON.stringify(merged.options)) as Prisma.InputJsonValue)
        : Prisma.DbNull,
      // nextRunAt recomputed only when the schedule moved, so a rename does not
      // look like a reschedule in the UI.
      ...(patch.schedule !== undefined || patch.timezone !== undefined
        ? { nextRunAt: nextBackupRun(f.schedule, f.timezone) }
        : {}),
    },
    include: jobInclude,
  });
  // (the include above is what makes the DTO's root names non-null when they exist)

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.backup_job_update",
    entity: "file_backup_job",
    entityId: String(row.id),
    before,
    after: auditJobShape(row),
  });
  return jobDto(row);
}

export async function setBackupJobEnabled(
  id: number,
  enabled: boolean,
  ctx: AuditCtx,
  tenantId: number,
): Promise<BackupJobDto> {
  const existing = await loadJobRow(id, tenantId);
  const row = await prisma.fileBackupJob.update({
    where: { id: existing.id },
    data: {
      enabled,
      nextRunAt: enabled
        ? nextBackupRun(existing.schedule, existing.timezone)
        : null,
    },
    include: jobInclude,
  });
  await writeAuditDirect({
    ctx,
    category: "security",
    action: enabled ? "file.backup_job_enable" : "file.backup_job_disable",
    entity: "file_backup_job",
    entityId: String(row.id),
    after: { name: row.name, enabled },
  });
  return jobDto(row);
}

export async function deleteBackupJob(
  id: number,
  ctx: AuditCtx,
  tenantId: number,
): Promise<void> {
  const existing = await loadJobRow(id, tenantId);
  // Rows go; BYTES DO NOT. Deleting a job must never delete the backups it made
  // — the operator may have renamed the job, or be cleaning up after a move,
  // and the only thing they did not ask for is data loss. Rotation (keep) and
  // an operator's own hand remain the ways those files disappear.
  await prisma.fileBackupJob.delete({ where: { id: existing.id } });
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.backup_job_delete",
    entity: "file_backup_job",
    entityId: String(existing.id),
    before: auditJobShape(existing),
    after: {
      name: existing.name,
      runsDeleted: true,
      outputFilesDeleted: false,
    },
  });
}

/** What an audit row says about a job: ids, paths, knobs — never a credential. */
function auditJobShape(row: FileBackupJob): Record<string, unknown> {
  return {
    name: row.name,
    enabled: row.enabled,
    sourceRootId: row.sourceRootId,
    sourcePaths: rowSourcePaths(row),
    destRootId: row.destRootId,
    destPath: row.destPath,
    mode: row.mode,
    format: row.format,
    keep: row.keep,
    schedule: row.schedule,
    timezone: row.timezone,
    stem: row.stem,
  };
}

/* ── run history ───────────────────────────────────────────────────────────── */

export async function listBackupRuns(
  jobId: number,
  tenantId: number,
  opts: { before?: number; limit?: number } = {},
): Promise<{ runs: BackupRunDto[]; nextBefore: number | null }> {
  const job = await loadJobRow(jobId, tenantId);
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  // Keyset (id < before) rather than OFFSET: runs are append-only, so the page
  // boundary cannot shift under an insert the way an offset page does.
  const rows = await prisma.fileBackupRun.findMany({
    where: {
      jobId: job.id,
      ...(opts.before ? { id: { lt: opts.before } } : {}),
    },
    orderBy: { id: "desc" },
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  return {
    runs: page.map((r) => runDto(r)),
    nextBefore:
      rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

export async function getBackupRun(
  runId: number,
  tenantId: number,
): Promise<BackupRunDto> {
  // The JOIN is the tenant check: a run is reachable exactly when its job is.
  const row = await prisma.fileBackupRun.findFirst({
    where: { id: runId, job: tenantFilter(tenantId) },
  });
  if (!row) throw notFound("Backup run");
  return runDto(row, { detail: true });
}

/* ── preview (the preview == run property, by construction) ────────────────── */

export interface BackupPreviewRequest {
  tenantId: number;
  sourceRootId: number;
  /** One path or several; a bare string is still accepted (the legacy shape). */
  sourcePaths: unknown;
  filters: unknown;
  options?: JobOptions | null;
  /** Bounded sample size; the route pins it to 50 per the brief. */
  sampleMax?: number;
  signal?: AbortSignal;
}

export async function previewBackupJob(req: BackupPreviewRequest) {
  const root = await prisma.fileRoot.findFirst({
    where: { id: req.sourceRootId, ...tenantFilter(req.tenantId) },
  });
  if (!root) throw notFound("Source file root");
  const sourcePaths =
    typeof req.sourcePaths === "string"
      ? cleanBackupPaths([req.sourcePaths])
      : cleanBackupPaths(req.sourcePaths);
  let spec: FilterSpec;
  try {
    spec = parseFilterSpec(req.filters);
  } catch (err) {
    // 400, not 500: the message names the bad rule and the operator fixes the form.
    throw validationError((err as Error).message);
  }
  const vfs = await openVfs(root, { forWrite: false });
  const limits = resolveJobLimits(req.options ?? null);
  const preview = await previewMatch(vfs, sourcePaths, spec, {
    limits: {
      includeHidden: limits.includeHidden,
      maxFiles: limits.maxFiles,
      maxBytes: limits.maxBytes,
    },
    sampleMax: req.sampleMax ?? 50,
    signal: req.signal,
  });
  return {
    matched: preview.matched,
    totalBytes: preview.totalBytes,
    scanned: preview.scanned,
    sample: preview.sample,
    truncated: preview.truncated,
    dirsPruned: preview.dirsPruned,
    stopReason: preview.stopReason,
    // Selected paths that do not exist right now. The form shows these beside
    // the totals: "matches 1,204 files" is a lie if two of four paths are gone.
    missing: preview.missing,
    describe: preview.describe,
    rootId: root.id,
    rootName: root.name,
    sourcePaths,
  };
}

/**
 * Preview using the JOB's stored definition (GET form: the UI asks "what does
 * this job currently match", the answer cannot come from a different engine).
 */
export async function previewBackupJobById(id: number, tenantId: number) {
  const row = await loadJobRow(id, tenantId);
  const preview = await previewBackupJob({
    tenantId,
    sourceRootId: row.sourceRootId,
    sourcePaths: rowSourcePaths(row),
    filters: row.filtersJson,
    options: (row.optionsJson ?? null) as unknown as JobOptions | null,
  });
  return { jobId: row.id, name: row.name, ...preview };
}

/* ── the orchestrator: one run ─────────────────────────────────────────────── */

export type BackupTrigger = "schedule" | "manual";

export interface RunSummary {
  runId: number;
  jobId: number;
  status: string;
  matched: number | null;
  copied: number | null;
  skipped: number | null;
  bytesIn: string | null;
  bytesOut: string | null;
  archiveKey: string | null;
  stopReason: string | null;
  error: string | null;
  notes: string[];
  durationMs: number | null;
}

/**
 * A run's result, with the numeric fields allowed to stay NULL: a run that
 * failed before enumerating ANYTHING has no counts, and writing 0 there would
 * claim "it looked and found nothing" instead of "it never got that far".
 */
type LiteResult = Omit<
  RunResult,
  "matched" | "copied" | "skipped" | "bytesIn" | "bytesOut"
> & {
  matched: number | null;
  copied: number | null;
  skipped: number | null;
  bytesIn: number | null;
  bytesOut: number | null;
};

/**
 * Root row for a scheduled run. No tenant filter: the RUN is not a request, and
 * the job row already passed the tenant gate at save time and again on every
 * read route. A job whose root vanished cannot exist (FK is Restrict).
 */
async function loadRootRow(id: number) {
  const row = await prisma.fileRoot.findUnique({ where: { id } });
  if (!row) throw notFound("File root");
  return row;
}

/** In-process overlap marker. The lease adds the cross-process half of the rule. */
const inFlight = new Set<number>();

export function backupJobRunning(id: number): boolean {
  return inFlight.has(id);
}

export function backupJobLockName(jobId: number): string {
  return `files:backup:${jobId}`;
}

/** Test seam: fire a job with an explicit trigger actor. */
export async function runBackupJobById(
  jobId: number,
  trigger: BackupTrigger,
  ctx: AuditCtx,
): Promise<RunSummary> {
  const row = await prisma.fileBackupJob.findUnique({ where: { id: jobId } });
  if (!row) throw notFound("Backup job");
  return runBackupJob(row, trigger, ctx);
}

/**
 * THE run: create the row, take the lease, execute through backup-core, verify,
 * rotate, version, audit, alert. Never throws for operational failure — the run
 * row carries the verdict and this returns it (only a missing lease-row insert
 * can throw, which is a database that is down and belongs in the callee).
 */
export async function runBackupJob(
  job: FileBackupJob,
  trigger: BackupTrigger,
  ctx: AuditCtx,
): Promise<RunSummary> {
  const startedAt = new Date();

  // ── overlap: never queue, always record ──────────────────────────────────
  if (inFlight.has(job.id)) {
    return recordOverlap(
      job,
      trigger,
      ctx,
      startedAt,
      "this process is already running this job",
    );
  }
  const lockName = backupJobLockName(job.id);
  const leaseMs = Math.max(env.JOB_LOCK_TTL_MS, 60_000);
  const held = await acquireJobLock(lockName, leaseMs);
  if (!held) {
    return recordOverlap(
      job,
      trigger,
      ctx,
      startedAt,
      "another RackMap instance (or the previous run) still holds the job lock",
    );
  }

  // The lease and the in-process marker are released in ONE finally, whatever
  // happens below: a run row that cannot be written (a database that is down)
  // must not strand the lease for its whole TTL and leave the job permanently
  // "running" in this process.
  inFlight.add(job.id);
  try {
    return await executeLockedRun(job, trigger, ctx, startedAt);
  } finally {
    inFlight.delete(job.id);
    await releaseJobLock(lockName).catch((err) =>
      console.error(
        `[files-backup] ${lockName}: release failed, lease will expire on its own:`,
        err,
      ),
    );
  }
}

async function executeLockedRun(
  job: FileBackupJob,
  trigger: BackupTrigger,
  ctx: AuditCtx,
  startedAt: Date,
): Promise<RunSummary> {
  // The snapshot is taken HERE, before any byte moves: a later edit of
  // filtersJson must not rewrite what this run was about.
  const snapshot = (job.filtersJson ?? undefined) as
    Prisma.InputJsonValue | undefined;
  const run = await prisma.fileBackupRun.create({
    data: {
      jobId: job.id,
      status: "running",
      startedAt,
      filtersSnapshot: snapshot,
    },
  });

  let result: LiteResult;
  let sourceVfs: Vfs | undefined;
  let destVfs: Vfs | undefined;
  try {
    // re-validate at run time: a root's config (base path, prefix, readonly)
    // can have changed under a job that was valid at save time.
    sourceVfs = await openVfs(await loadRootRow(job.sourceRootId), {
      forWrite: false,
    });
    const destRow = await loadRootRow(job.destRootId);
    if (destRow.readOnly)
      throw new VfsConflictError(
        `Destination root "${destRow.name}" became read-only; the run was refused before writing anything.`,
      );
    destVfs = await openVfs(destRow, { forWrite: true });

    const abort = new AbortController();
    const timeoutMin = env.FILES_BACKUP_TIMEOUT_MIN;
    const timer = setTimeout(
      () =>
        abort.abort(
          new Error(`exceeded FILES_BACKUP_TIMEOUT_MIN=${timeoutMin}`),
        ),
      timeoutMin * 60_000,
    );
    timer.unref?.();
    let executed: RunResult;
    try {
      executed = await runBackup({
        sourceVfs,
        destVfs,
        sourcePaths: rowSourcePaths(job),
        destPath: job.destPath,
        mode: job.mode === "copy" ? "copy" : "compressed",
        format: job.format as ArchiveFormat,
        stem: job.stem,
        spec: (job.filtersJson ?? {}) as unknown as FilterSpec,
        options: (job.optionsJson ?? null) as unknown as JobOptions | null,
        nowMs: startedAt.getTime(),
        tempFile: backupTempFileFor(job, startedAt),
        signal: abort.signal,
      });
      result = abort.signal.aborted ? withAbortReason(executed) : executed;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    result = {
      status: "failed",
      stopReason: null,
      matched: null,
      copied: null,
      skipped: null,
      bytesIn: null,
      bytesOut: null,
      output: null,
      error: safeErrorDetail(err),
      atomic: false,
      detail: [],
      detailTruncated: false,
      sha256: null,
      notes: [],
    };
  }

  // ── rotation, still inside the lease (runBackupJob holds it until the whole
  // method returns): two replicas must never rotate the same output directory.
  // ok/partial only — a failed run has no trustworthy new output to anchor on. ─
  let rotations: {
    deleted: string[];
    failed: Array<{ key: string; error: string }>;
    kept: number;
    skippedReason: string | null;
  } | null = null;
  if ((result.status === "ok" || result.status === "partial") && destVfs) {
    try {
      rotations = await rotateJobOutputs({
        vfs: destVfs,
        destPath: job.destPath,
        stem: job.stem,
        keep: job.keep,
        mode: job.mode === "copy" ? "copy" : "compressed",
      });
    } catch (err) {
      // Rotation failing must not rewrite the run's verdict: the copy happened.
      result.notes.push(`rotation failed: ${safeErrorDetail(err)}`);
    }
  }

  // ── version store (fm-edit): authorKind "backup-job" ─────────────────────
  const versioning = await maybeVersionOutput({ job, result, destVfs, ctx });

  // ── persist the run row ──────────────────────────────────────────────────
  const finishedAt = new Date();
  const update: PrismaRunUpdate = {
    status: result.status,
    finishedAt,
    // null stays null: 0 would claim "it enumerated and found nothing" for a run
    // that never got as far as the first listing.
    matched: result.matched,
    copied: result.copied,
    skipped: result.skipped,
    bytesIn: bigintOrNull(result.bytesIn),
    bytesOut: bigintOrNull(result.bytesOut),
    archiveKey: job.mode === "copy" ? null : result.output,
    error: result.error,
    stopReason: result.stopReason,
    detailJson: result.detail.length
      ? (JSON.parse(JSON.stringify(result.detail)) as Prisma.InputJsonValue)
      : Prisma.DbNull,
    detailTruncated: result.detailTruncated,
    notes: JSON.parse(JSON.stringify(result.notes)) as Prisma.InputJsonValue,
  };
  await prisma.fileBackupRun.update({ where: { id: run.id }, data: update });

  // ── job row: last-run fields + failure ladder ────────────────────────────
  const failed = result.status === "failed";
  const consecutiveFailures = failed ? job.consecutiveFailures + 1 : 0;
  await prisma.fileBackupJob.update({
    where: { id: job.id },
    data: {
      lastRunAt: startedAt,
      lastStatus: result.status,
      lastError: result.error ? safeErrorDetail(result.error) : null,
      lastOutput: result.output,
      consecutiveFailures,
      nextRunAt: job.enabled
        ? nextBackupRun(job.schedule, job.timezone, finishedAt)
        : job.nextRunAt,
    },
  });

  await trimRunHistory(job.id);

  const summary: RunSummary = {
    runId: run.id,
    jobId: job.id,
    status: result.status,
    matched: result.matched,
    copied: result.copied,
    skipped: result.skipped,
    bytesIn: toStr(result.bytesIn),
    bytesOut: toStr(result.bytesOut),
    archiveKey: job.mode === "copy" ? null : result.output,
    stopReason: result.stopReason,
    error: result.error,
    notes: result.notes,
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  };

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.backup_run",
    entity: "file_backup_run",
    entityId: String(run.id),
    after: {
      jobId: job.id,
      jobName: job.name,
      trigger,
      status: result.status,
      matched: result.matched,
      copied: result.copied,
      skipped: result.skipped,
      bytesIn: toStr(result.bytesIn),
      bytesOut: toStr(result.bytesOut),
      archiveKey: job.mode === "copy" ? null : result.output,
      output: result.output,
      format: job.format,
      mode: job.mode,
      stopReason: result.stopReason,
      sha256: result.sha256,
      error: result.error ? safeErrorDetail(result.error) : null,
      rotation: rotations
        ? {
            deleted: rotations.deleted.length,
            failed: rotations.failed.length,
            kept: rotations.kept,
            skipped: rotations.skippedReason,
          }
        : null,
      versioned: versioning,
    },
  });

  // ── alert on the SECOND (FILES_BACKUP_ALERT_AFTER_FAILURES-th) consecutive failure
  if (failed && consecutiveFailures >= env.FILES_BACKUP_ALERT_AFTER_FAILURES) {
    await emitAlert({
      type: "system",
      severity: "error",
      action: "trigger",
      dedupKey: `rackmap:files:backup:${job.id}`,
      title: `Backup job "${job.name}" has failed ${consecutiveFailures} time(s)`,
      summary: `Last run ${startedAt.toISOString()} (${job.mode}${job.mode === "compressed" ? `/${job.format}` : ""}) from root ${job.sourceRootId}:${rowSourcePaths(
        job,
      )
        .map((p) => p || "/")
        .join(
          ", ",
        )} into ${job.destRootId}:${job.destPath || "/"} — ${safeErrorDetail(result.error ?? "no detail")}`,
      payload: {
        jobId: job.id,
        runId: run.id,
        consecutiveFailures,
        stopReason: result.stopReason,
        trigger,
      },
    }).catch((err) => console.error("[files-backup] alert failed:", err));
  } else if (job.consecutiveFailures >= env.FILES_BACKUP_ALERT_AFTER_FAILURES) {
    // Close the incident we opened, and only then: emitting a resolve for a job
    // that never alerted would page "fixed" for something nobody was paged about.
    await emitAlert({
      type: "system",
      severity: "info",
      action: "resolve",
      dedupKey: `rackmap:files:backup:${job.id}`,
      title: `Backup job "${job.name}" succeeded`,
      summary: `Run ${run.id} finished ${result.status} at ${finishedAt.toISOString()} (${result.copied} file(s), ${toStr(result.bytesOut)} bytes).`,
      payload: { jobId: job.id, runId: run.id },
    }).catch((err) =>
      console.error("[files-backup] resolve alert failed:", err),
    );
  }

  console.log(
    `[files-backup] "${job.name}" run ${run.id} ${result.status}${result.stopReason ? ` (${result.stopReason})` : ""}: ${result.matched} matched, ${result.copied} copied, ${result.skipped} skipped, ${toStr(result.bytesOut)} bytes${rotations?.deleted.length ? `, rotated out ${rotations.deleted.length}` : ""}`,
  );
  return summary;
}

function withAbortReason(result: LiteResult): LiteResult {
  if (result.status === "ok") return result;
  return {
    ...result,
    stopReason: result.stopReason ?? "deadline",
    error: result.error ?? "run exceeded the wall clock cap",
  };
}

/**
 * A refused trigger is a RUN ROW, because "why is there no 03:00 backup?" must
 * be answerable from the runs table without reading logs. It is not a failure:
 * consecutiveFailures deliberately does not move (overlapping triggers are an
 * operator/ops-tuning fact, not a broken backup), and the lease is NOT released
 * — we never held it, and releasing a lease we do not own would be the
 * actual damage this policy exists to avoid.
 */
async function recordOverlap(
  job: FileBackupJob,
  trigger: BackupTrigger,
  ctx: AuditCtx,
  startedAt: Date,
  reason: string,
): Promise<RunSummary> {
  const run = await prisma.fileBackupRun.create({
    data: {
      jobId: job.id,
      status: "skipped-overlap",
      startedAt,
      finishedAt: new Date(),
      stopReason: "overlap",
      error: `Skipped: ${reason}`,
      filtersSnapshot: (job.filtersJson ?? undefined) as Prisma.InputJsonValue,
    },
  });
  await prisma.fileBackupJob.update({
    where: { id: job.id },
    data: {
      lastRunAt: startedAt,
      lastStatus: "skipped-overlap",
      lastError: `Skipped: ${reason}`,
    },
  });
  await trimRunHistory(job.id);
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.backup_run",
    entity: "file_backup_run",
    entityId: String(run.id),
    after: {
      jobId: job.id,
      jobName: job.name,
      trigger,
      status: "skipped-overlap",
      reason,
    },
  });
  console.log(`[files-backup] "${job.name}" trigger skipped (already running)`);
  return {
    runId: run.id,
    jobId: job.id,
    status: "skipped-overlap",
    matched: null,
    copied: null,
    skipped: null,
    bytesIn: null,
    bytesOut: null,
    archiveKey: null,
    stopReason: "overlap",
    error: `Skipped: ${reason}`,
    notes: [],
    durationMs: 0,
  };
}

/**
 * The version store is a BOUNDED-READ consumer of a backup output: fm-edit's
 * commit() takes a Buffer, so anything large is left as the file it already is
 * (and the run row records that choice). Small archives are committed with
 * `authorKind: "backup-job"`, which is what makes `FILES_VERSION_MIN_INTERVAL_SEC`
 * (a machine-writer-only debounce) meaningful.
 */
async function maybeVersionOutput(args: {
  job: FileBackupJob;
  result: LiteResult;
  destVfs?: Vfs;
  ctx: AuditCtx;
}): Promise<string> {
  const { job, result, destVfs } = args;
  if (result.status === "failed" || !result.output || !destVfs) return "no";
  if (job.mode !== "compressed") return "copy-mode";
  const est = result.bytesOut;
  if (est === null || est === undefined) return "no";
  if (est > env.FILES_VERSION_MAX_BYTES) {
    return `skipped:archive-larger-than-FILES_VERSION_MAX_BYTES(${env.FILES_VERSION_MAX_BYTES})`;
  }
  const destRow = await prisma.fileRoot.findUnique({
    where: { id: job.destRootId },
  });
  if (!destRow || destRow.kind === "s3") {
    // An s3 bucket keeps its OWN history; RackMap must not superimpose a second
    // version log on an object whose versioning the bucket already provides
    // (the same reasoning restore uses for refusing s3, RESEARCH §9).
    return "skipped:s3-root-has-bucket-versioning";
  }
  try {
    const stream = await destVfs.open(result.output, {});
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      // Bounded read: a destination whose stat lied about size must not be able
      // to push an unbounded buffer into memory here.
      if (total > env.FILES_VERSION_MAX_BYTES) {
        // Abandon the stream: the destination is bigger than the store's own
        // ceiling, so this bookkeeping step cannot apply.
        void reader.cancel().catch(() => undefined);
        return "skipped:larger-than-version-ceiling";
      }
      chunks.push(Buffer.from(value));
    }
    const res = await commit({
      root: destRow,
      vfs: destVfs,
      path: result.output,
      content: Buffer.concat(chunks),
      actor: { id: "backup-job", kind: "backup-job" },
      // Blind append: a backup-job writer is explicitly exempt from the
      // interactive blind-overwrite refusal (versions.ts) and its dedup rule
      // means an identical archive costs no new version.
      expectedHash: null,
      ctx: args.ctx,
    });
    return `${res.status}${res.version ? `:v${res.version.seq}` : ""}`;
  } catch (err) {
    // Never fail a run over bookkeeping; the file itself is already verified.
    return `failed:${safeErrorDetail(err)}`;
  }
}

/**
 * Runs-rows retention: keep the newest FILES_BACKUP_RUN_KEEP rows PER JOB and
 * delete older ones. Deleting ROWS is not deleting backups (the files are the
 * backups; these are history), which is why no prefix guard is needed here —
 * nothing below touches a filesystem.
 */
async function trimRunHistory(jobId: number): Promise<void> {
  const keep = env.FILES_BACKUP_RUN_KEEP;
  const cutoff = await prisma.fileBackupRun.findMany({
    where: { jobId },
    orderBy: { id: "desc" },
    skip: keep,
    take: 500,
    select: { id: true },
  });
  if (cutoff.length === 0) return;
  const res = await prisma.fileBackupRun.deleteMany({
    where: { id: { in: cutoff.map((r) => r.id) } },
  });
  if (res.count > 0)
    console.log(
      `[files-backup] job ${jobId}: run history trimmed by ${res.count} (FILES_BACKUP_RUN_KEEP=${keep})`,
    );
}

/** Scratch archive path, or undefined when no scratch volume is available. */
function backupTempFileFor(job: FileBackupJob, at: Date): string | undefined {
  try {
    return jobTempFile(backupTempDir(), job.stem, at);
  } catch (err) {
    console.warn(
      `[files-backup] "${job.name}": no usable FILES_BACKUP_TEMP_DIR (${safeErrorDetail(err)}); streaming directly into the destination`,
    );
    return undefined;
  }
}

/** Resolved once per process; resolveSensitiveDir refuses paths inside the checkout. */
let cachedTempDir: string | undefined;
export function backupTempDir(): string {
  cachedTempDir ??= resolveSensitiveDir(
    env.FILES_BACKUP_TEMP_DIR || undefined,
    "rackmap-files-backup",
  );
  return cachedTempDir;
}

/** Test seam: forget the cached scratch dir (env change between tests). */
export function resetBackupTempDirCache(): void {
  cachedTempDir = undefined;
}

const bigintOrNull = (n: number | null | undefined): bigint | null =>
  n === null || n === undefined || !Number.isFinite(n)
    ? null
    : BigInt(Math.round(n));

const toStr = (n: number | null | undefined): string | null =>
  n === null || n === undefined || !Number.isFinite(n)
    ? null
    : String(Math.round(n));

/** The prisma update payload for a finished run (typed locally to keep the BigInt casts honest). */
type PrismaRunUpdate = {
  status: string;
  finishedAt: Date;
  matched: number | null;
  copied: number | null;
  skipped: number | null;
  bytesIn: bigint | null;
  bytesOut: bigint | null;
  archiveKey: string | null;
  error: string | null;
  stopReason: string | null;
  detailJson: Prisma.InputJsonValue | typeof Prisma.DbNull;
  detailTruncated: boolean;
  notes: Prisma.InputJsonValue;
};

/** Relative-structure helper re-export so routes/tests import the job's semantics from one place. */
export { stripSourcePrefix };
