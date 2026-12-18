import {
  REPORT_KINDS,
  type ReportDefinitionCreateInput,
  type ReportDefinitionDto,
  type ReportDefinitionListQuery,
  type ReportKind,
  type ReportRunListQuery,
  type ReportRunDto,
  type ReportScope,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { conflict, notFound, validationError } from "../../lib/errors.js";
import { assertReportSchedulable, nextReportRun } from "./schedule.js";
import { artifactExists } from "./store.js";

/**
 * Report definition CRUD (T2-5).
 *
 * Writes are deliberately narrow: the route owns the audit entry and the
 * permission check, this file owns validation that Zod cannot express (does the
 * schedule actually fire in that zone? do the tags exist? is the name free?) and
 * the row itself. Deleting a definition does NOT delete its run history — see
 * the schema comment on ReportRun — and does not delete artifacts either;
 * retention owns those bytes, because "the definition was removed" is not a
 * reason to lose the evidence of a review that was emailed last month.
 */

/** Normalises schedule input the way heartbeats do, then proves it will fire. */
function assertSchedule(schedule: string, timezone: string): void {
  try {
    assertReportSchedulable(schedule, timezone);
  } catch (err) {
    throw validationError((err as Error).message);
  }
}

/** Rejects a scope naming tags that do not exist, so a deleted tag cannot silently widen a report. */
async function assertScope(scope: ReportScope): Promise<void> {
  if (scope.locationId) {
    const loc = await prisma.location.findFirst({ where: { id: scope.locationId }, select: { id: true } });
    if (!loc) throw validationError("scope.locationId does not name a location");
  }
  if (scope.tagIds?.length) {
    const found = await prisma.tag.count({ where: { id: { in: scope.tagIds } } });
    if (found !== new Set(scope.tagIds).size) throw validationError("scope.tagIds contains a tag that does not exist");
  }
}

type DefinitionRow = {
  id: number;
  name: string;
  kind: string;
  recipients: string[];
  formats: string[];
  schedule: string;
  timezone: string;
  active: boolean;
  scope: unknown;
  lastRunAt: Date | null;
  lastRunStatus: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** DTO mapping. `nextRunAt` is computed, not stored: a stale "next run" column is worse than none. */
export function toDefinitionDto(row: DefinitionRow): ReportDefinitionDto {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as ReportKind,
    recipients: row.recipients,
    formats: row.formats as ReportDefinitionDto["formats"],
    schedule: row.schedule,
    timezone: row.timezone,
    active: row.active,
    scope: (row.scope ?? {}) as ReportScope,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastRunStatus: row.lastRunStatus,
    // Computed, never stored: a persisted "next run" goes stale the moment the
    // TZ database or the definition changes, and a stale next-run time on a
    // report people wait for is worse than none.
    nextRunAt: row.active ? nextReportRun(row.schedule, row.timezone, new Date())?.toISOString() ?? null : null,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listDefinitions(query: ReportDefinitionListQuery) {
  const limit = query.limit ?? 50;
  const where = {
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.active === true ? { active: true } : query.active === false ? { active: false } : {}),
    ...(query.q ? { name: { contains: query.q, mode: "insensitive" as const } } : {}),
  };
  const page = query.page && query.page > 0 ? query.page : 1;
  const [rows, total] = await Promise.all([
    prisma.reportDefinition.findMany({
      where,
      orderBy: { name: "asc" },
      take: limit,
      skip: (page - 1) * limit,
    }),
    prisma.reportDefinition.count({ where }),
  ]);
  return {
    items: rows.map(toDefinitionDto),
    nextCursor: null,
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function getDefinition(id: number): Promise<ReportDefinitionDto> {
  const row = await prisma.reportDefinition.findUnique({ where: { id } });
  if (!row) throw notFound("Report definition");
  return toDefinitionDto(row);
}

export async function createDefinition(input: ReportDefinitionCreateInput, actorId: string | null): Promise<ReportDefinitionDto> {
  await assertScope(input.scope);
  assertSchedule(input.schedule, input.timezone);
  const duplicate = await prisma.reportDefinition.findFirst({ where: { name: input.name } });
  if (duplicate) throw conflict("A report with that name already exists");
  try {
    const row = await prisma.reportDefinition.create({
      data: {
        name: input.name,
        kind: input.kind,
        recipients: input.recipients,
        formats: input.formats,
        schedule: input.schedule,
        timezone: input.timezone,
        active: input.active,
        scope: input.scope as never,
        createdById: actorId,
      },
    });
    return toDefinitionDto(row);
  } catch (err) {
    // Unique on name: two concurrent POSTs, one wins. Reported the same as the
    // pre-check above so the client has one case to handle.
    if ((err as { code?: string }).code === "P2002") throw conflict("A report with that name already exists");
    throw err;
  }
}

export async function updateDefinition(id: number, input: Partial<ReportDefinitionCreateInput>): Promise<ReportDefinitionDto> {
  const existing = await prisma.reportDefinition.findUnique({ where: { id } });
  if (!existing) throw notFound("Report definition");

  const schedule = input.schedule ?? existing.schedule;
  const timezone = input.timezone ?? existing.timezone;
  if (input.scope) await assertScope(input.scope);
  // Re-validated whenever either half changed: a schedule that was fine in UTC
  // may never fire in a zone that skipped its hour (croner reports no next run).
  if (schedule !== existing.schedule || timezone !== existing.timezone) assertSchedule(schedule, timezone);
  if (input.name && input.name !== existing.name) {
    const duplicate = await prisma.reportDefinition.findFirst({ where: { name: input.name } });
    if (duplicate) throw conflict("A report with that name already exists");
  }

  const row = await prisma.reportDefinition.update({
    where: { id },
    data: {
      name: input.name ?? existing.name,
      kind: input.kind ?? existing.kind,
      recipients: input.recipients ?? existing.recipients,
      formats: input.formats ?? existing.formats,
      schedule,
      timezone,
      active: input.active ?? existing.active,
      scope: (input.scope ?? (existing.scope as ReportScope)) as never,
    },
  });
  return toDefinitionDto(row);
}

/**
 * Deletes the definition. Runs stay (SetNull) with their snapshotted name/kind/
 * recipients so the emailed-what-when record survives; artifacts stay until
 * retention takes them. This is the choice that makes the feature usable as
 * evidence, and it is why delete is not a cascade.
 */
export async function deleteDefinition(id: number): Promise<{ id: number; runsKept: number }> {
  const existing = await prisma.reportDefinition.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw notFound("Report definition");
  const runsKept = await prisma.reportRun.count({ where: { definitionId: id } });
  await prisma.reportDefinition.delete({ where: { id } });
  return { id, runsKept };
}

// ── runs ────────────────────────────────────────────────────────────────────

type RunRow = {
  id: number;
  definitionId: number | null;
  definitionName: string;
  kind: string;
  trigger: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  rowCount: number | null;
  error: string | null;
  deliveryStatus: string | null;
  deliveryError: string | null;
  recipientsSnapshot: string[];
  artifacts: { id: number; format: string; fileName: string; bytes: number; rowCount: number; createdAt: Date; deletedAt: Date | null; runId: number }[];
};

/** `available` reflects the FILE, not the row: a pruned artifact is listed but not downloadable. */
export async function toRunDto(row: RunRow): Promise<ReportRunDto> {
  return {
    id: row.id,
    definitionId: row.definitionId,
    definitionName: row.definitionName,
    kind: row.kind as ReportKind,
    trigger: row.trigger as ReportRunDto["trigger"],
    status: row.status as ReportRunDto["status"],
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    rowCount: row.rowCount,
    error: row.error,
    deliveryStatus: row.deliveryStatus as ReportRunDto["deliveryStatus"],
    deliveryError: row.deliveryError,
    recipients: row.recipientsSnapshot,
    artifacts: await Promise.all(
      row.artifacts.map(async (a) => ({
        id: a.id,
        format: a.format as ReportRunDto["artifacts"][number]["format"],
        fileName: a.fileName,
        bytes: a.bytes,
        rowCount: a.rowCount,
        createdAt: a.createdAt.toISOString(),
        available: a.deletedAt === null && (await artifactExists(a.runId, a.fileName)),
      })),
    ),
  };
}

const runInclude = {
  artifacts: { orderBy: { format: "asc" } as const, select: { id: true, format: true, fileName: true, bytes: true, rowCount: true, createdAt: true, deletedAt: true, runId: true } },
} as const;

export async function listRuns(query: ReportRunListQuery & { definitionId?: number }) {
  const limit = query.limit ?? 50;
  const where = {
    ...(query.definitionId ? { definitionId: query.definitionId } : {}),
    ...(query.status ? { status: query.status } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.reportRun.findMany({ where, orderBy: { startedAt: "desc" }, take: limit, include: runInclude }),
    prisma.reportRun.count({ where }),
  ]);
  return { items: await Promise.all(rows.map(toRunDto)), total, limit };
}

export async function loadRun(runId: number) {
  const row = await prisma.reportRun.findUnique({ where: { id: runId }, include: runInclude });
  if (!row) throw notFound("Report run");
  return row;
}

/** Guard for the UI's kind dropdowns; also what the tests use for the kind list. */
export function reportKinds() {
  return REPORT_KINDS;
}
