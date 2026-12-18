import type { IacKind, IacApplyResponse, IacRunItemDto, RackmapDocument } from "@inv/shared";
import { prisma } from "../../db.js";
import { AppError, conflict, notFound, validationError } from "../../lib/errors.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import { createRack, deleteRack, updateRack } from "../../modules/racks/rack.service.js";
import { createServer, restoreServer, softDeleteServer, updateServer } from "../../modules/servers/server.service.js";
import { createService, restoreService, softDeleteService, updateService } from "../../modules/services/service.service.js";
import {
  assertTargetsResolve,
  assertWindowInput,
  createMaintenanceWindow,
  refreshOccurrences,
  type WindowWriteInput,
} from "../../services/maintenance/windows.service.js";
import { invalidateCoverageCache } from "../../services/maintenance/store.js";
import type { PlanOp, PlanResult } from "./iaac.plan.js";
import { buildPlan, iacKeys, KIND_ORDER } from "./iaac.plan.js";
import {
  claimPlanRecord,
  documentHash,
  finishRun,
  intakeRackmapText,
  intakeRackmapValue,
  loadPlanRecord,
  prunePlanRecords,
  savePlanRecord,
  supersedePlansFor,
  type IntakeResult,
} from "./iaac.store.js";

/**
 * The rackmap.yaml applier (T4-IaC).
 *
 * THE RULE, inherited from the NetBox sync: a plan a human read is INTENT, not
 * truth. Apply therefore re-computes the diff against the database as it is
 * THIS INSTANT and executes only ops that still apply. An object another human
 * changed since the plan is updated to what the file says (the file is being
 * applied on purpose), but deletions only ever run against objects the fresh
 * plan still proposes to delete.
 *
 * Ordering is the plan's (KIND_ORDER): tags before racks before servers, so a
 * name always resolves by the time something refers to it. Each object is
 * applied through the SAME service functions the UI calls — same validation,
 * same audit rows, same side effects (placement checks, occurrence refresh,
 * check triggers). The file grants no shortcuts.
 *
 * A failure on one object does not abort the run: it is recorded as `failed`
 * with the service's own message and the run continues, because the operator
 * who fixes the one bad hostname should not have to re-apply the other 400.
 * The run status (completed | partial | failed) tells the whole story, and
 * every object gets a row in iac_run_item — the forensic trail.
 *
 * PROVENANCE: every create, update and restore re-marks the row in IacManaged.
 * updateServer/updateService/updateRack CLEAR that mark when a human edits
 * through a normal route (the cloudSyncManaged handoff, same file, same line);
 * re-marking here is what distinguishes "the file touched it" from "a human
 * touched it". Once a human has edited a row, the file merges fields into it
 * but can never prune it.
 */

export class IacPlanExpiredError extends Error {
  constructor() {
    super("this plan has expired; make a new one (files change, and an old plan is not a diff)");
    this.name = "IacPlanExpiredError";
  }
}

type ItemStatus = "applied" | "failed" | "skipped";

interface RunItem {
  kind: IacKind;
  key: string;
  planned: PlanOp["plan"];
  status: ItemStatus;
  reason: string | null;
}

// ─── Provenance ──────────────────────────────────────────────────────────────

/** Re-marks a row as file-owned. Called after EVERY file-driven create, update
 * and restore: updateServer/updateService/updateRack clear the mark when a
 * human edits through a normal route (the cloudSyncManaged handoff), so this
 * is what distinguishes "the file touched it last" from "a human touched it".
 * A row a human edited merges field updates but is never a prune candidate. */
async function markManaged(kind: IacKind, rowId: number, objKey: string, email: string | null, runId: number): Promise<void> {
  await prisma.iacManaged.upsert({
    where: { kind_rowId: { kind, rowId } },
    create: { kind, rowId, objKey, appliedByEmail: email, runId },
    update: { objKey, appliedByEmail: email, runId },
  });
}

async function unmarkManaged(kind: IacKind, rowId: number): Promise<void> {
  await prisma.iacManaged.deleteMany({ where: { kind, rowId } });
}

/** The real claim: async because the exactly-once update is a DB write. */
export async function applyByPlanId(
  planId: string,
  opts: { prune?: boolean; confirm?: boolean; ctx: AuditCtx },
): Promise<IacApplyResponse> {
  if (opts.confirm !== true) {
    throw validationError("apply requires confirm: true — the dry-run-first rule cannot be skipped");
  }
  void prunePlanRecords();

  const record = await claimPlanRecord(planId);
  if (!record) {
    const existing = await loadPlanRecord(planId);
    if (!existing) throw notFound("Plan");
    if (existing.status === "pending" && existing.expiresAt <= new Date()) throw new IacPlanExpiredError();
    throw conflict(`plan ${planId} can no longer be applied (status: ${existing.status}) — make a new plan`);
  }
  if (record.planDocument == null) throw conflict("plan record carries no document; make a new plan");
  if (opts.prune === true && !record.pruneEnabled) {
    throw conflict(
      "prune was requested but this plan was made WITHOUT prune — deletions must have appeared in a plan a human actually read. Re-plan with prune: true first.",
    );
  }
  const doc = record.planDocument as unknown as RackmapDocument;
  const prune = record.pruneEnabled;

  const fresh = await buildPlan(doc, { prune });
  const warnings: string[] = [];
  if (prune && record.documentHash !== documentHash(doc)) {
    // cannot happen for planId path (doc comes from the record) — kept loud in case of refactors
    warnings.push("stored document hash mismatch; the fresh recomputation above is authoritative");
  }
  return executeRun(fresh, doc, record, prune, opts.ctx, warnings);
}

/** A directly-submitted document: intake -> run a fresh plan -> execute. */
export async function applyByDocument(
  body: { document?: unknown; text?: string; prune?: boolean; confirm?: boolean },
  ctx: AuditCtx,
): Promise<IacApplyResponse> {
  if (body.confirm !== true) {
    throw validationError("apply requires confirm: true — the dry-run-first rule cannot be skipped");
  }
  void prunePlanRecords();
  const intake = fromBodyBody(body);
  const fresh = await buildPlan(intake.doc, { prune: body.prune === true });
  const start = await saveStartRecord(intake.doc, body.prune === true, ctx.actorEmail ?? null);
  return executeRun(fresh, intake.doc, start, body.prune === true, ctx, intake.warnings);
}

// ─── Run execution ───────────────────────────────────────────────────────────

interface StartRecord {
  id: number;
  planId: string;
  documentHash: string;
}

function fromBodyBody(body: { document?: unknown; text?: string }): IntakeResult {
  if (typeof body.text === "string") return intakeRackmapText(body.text);
  if (body.document !== undefined) return intakeRackmapValue(body.document);
  throw validationError("apply needs a document");
}

async function saveStartRecord(doc: RackmapDocument, prune: boolean, email: string | null): Promise<StartRecord> {
  // Direct documents still get a run row + planId semantics: intake, save,
  // claim (trivially ours), then execute. One code path, one audit trail.
  const saved = await savePlanRecord({ doc, prune, requestedByEmail: email });
  const claimed = await claimPlanRecord(saved.planId);
  if (!claimed) throw conflict("could not start the apply run; try again");
  return { id: claimed.id, planId: claimed.planId, documentHash: saved.documentHash };
}

async function executeRun(
  fresh: PlanResult,
  doc: RackmapDocument,
  start: StartRecord,
  prune: boolean,
  ctx: AuditCtx,
  warnings: string[],
): Promise<IacApplyResponse> {
  const actionable = fresh.ops.filter(
    (op) => op.plan !== "no-op" && op.plan !== "protected" && op.plan !== "skip",
  );
  const carried = fresh.ops.filter((op) => op.plan === "no-op" || op.plan === "protected" || op.plan === "skip");

  const items: RunItem[] = carried.map((op) => ({
    kind: op.kind,
    key: op.key,
    planned: op.plan,
    status: "skipped",
    reason: op.plan === "no-op" ? "already matches the file" : (op.reason ?? null),
  }));

  const email = ctx.actorEmail ?? null;
  let failures = 0;
  // Deletes run in REVERSE dependency order (services & servers before racks,
  // racks before locations, tags last) so a pruned rack is empty by the time
  // its turn comes; creates/updates keep the forward order that makes names
  // resolve. Both halves are stable-sorted by kind, then key.
  const deletes = sortByKind(actionable.filter((op) => op.plan === "delete")).reverse();
  const mutations = sortByKind(actionable.filter((op) => op.plan !== "delete"));
  const ordered = [...mutations, ...deletes];
  for (const op of ordered) {
    try {
      const outcome = await executeOp(op, doc, ctx, start.id);
      items.push({ kind: op.kind, key: op.key, planned: op.plan, status: outcome.status, reason: outcome.reason });
      if (outcome.status === "failed") failures++;
    } catch (e) {
      failures++;
      items.push({ kind: op.kind, key: op.key, planned: op.plan, status: "failed", reason: errMessage(e) });
    }
  }

  const counts = recount(items, fresh, ordered.length, failures);
  const status: IacApplyResponse["status"] =
    failures === 0 ? "completed" : failures < ordered.length ? "partial" : "failed";

  await prisma.iacRunItem.createMany({
    data: items.map((it, i) => ({
      runId: start.id, kind: it.kind, key: it.key, planned: it.planned, status: it.status, reason: it.reason, order: i,
    })),
  });
  await finishRun(start.id, status, counts as unknown as object);
  const superseded = await supersedePlansFor(start.documentHash, start.planId);
  if (superseded > 0) {
    warnings.push(`${superseded} other pending plan(s) for this exact document were superseded by this apply`);
  }
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "iaac.apply",
    entity: "iac_run",
    entityId: String(start.id),
    after: { planId: start.planId, prune, status, counts: counts as unknown as Record<string, unknown> },
  });

  return {
    runId: start.id,
    planId: start.planId,
    status,
    counts,
    results: items.map((it) => ({ kind: it.kind, key: it.key, plan: it.planned, status: it.status, reason: it.reason })),
    warnings,
  };
}

function sortByKind(ops: PlanOp[]): PlanOp[] {
  const rank = new Map(KIND_ORDER.map((k, i) => [k, i]));
  return [...ops].sort((a, b) => {
    const r = (rank.get(a.kind) ?? 99) - (rank.get(b.kind) ?? 99);
    return r !== 0 ? r : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/** Applied counts derived from what ACTUALLY happened, not what was planned. */
function recount(items: RunItem[], fresh: PlanResult, executed: number, failures: number): IacApplyResponse["counts"] {
  const applied = items.filter((i) => i.status === "applied").length;
  return {
    ...fresh.counts,
    // total stays the fresh plan's total; failures ride inside update/create
    create: fresh.counts.create,
    update: fresh.counts.update,
    noop: fresh.counts.noop,
    restore: fresh.counts.restore,
    delete: fresh.counts.delete,
    protected: fresh.counts.protected,
    skip: fresh.counts.skip + (executed - applied - failures),
  };
}

function errMessage(e: unknown): string {
  if (e instanceof AppError) return e.message.slice(0, 500);
  if (e instanceof Error) return e.message.slice(0, 500);
  return String(e).slice(0, 500);
}

// ─── Per-object execution ────────────────────────────────────────────────────

interface Outcome {
  status: ItemStatus;
  reason: string | null;
}

/** The document is needed to re-resolve names → ids at execution instant
 * (things created earlier in THIS run must be visible: re-query, don't guess). */
async function executeOp(op: PlanOp, doc: RackmapDocument, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  switch (op.kind) {
    case "tag": return applyTag(op, ctx, runId);
    case "location": return applyLocation(op, ctx, runId);
    case "rack": return applyRack(op, doc, ctx, runId);
    case "server": return applyServer(op, doc, ctx, runId);
    case "service": return applyService(op, doc, ctx, runId);
    case "maintenanceWindow": return applyWindow(op, doc, ctx, runId);
  }
}

function wanted<T>(op: PlanOp): T {
  return (op.wanted ?? {}) as T;
}

function nameOf(kind: IacKind, key: string): string {
  return kind === "rack" ? key.slice(0, key.lastIndexOf("@")) : key;
}

// Tags ────────────────────────────────────────────────────────────────────────

async function applyTag(op: PlanOp, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  const name = nameOf("tag", op.key);
  if (op.plan === "create" || op.plan === "update") {
    const color = wanted<{ color?: string | null }>(op).color ?? null;
    const row = await prisma.tag.upsert({
      where: { name },
      create: { name, color },
      update: op.plan === "update" ? { color } : {},
      select: { id: true },
    });
    if (runId) await markManaged("tag", row.id, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "delete") {
    const rowId = op.rowId;
    if (!rowId) return { status: "failed", reason: "planned delete lost its row reference" };
    const used = await prisma.serverTag.count({ where: { tagId: rowId } });
    const usedSvc = await prisma.serviceTag.count({ where: { tagId: rowId } });
    if (used + usedSvc > 0) {
      return { status: "skipped", reason: `tag is used by ${used + usedSvc} row(s); a tag is only pruned when nothing references it` };
    }
    await prisma.tag.delete({ where: { id: rowId } });
    await unmarkManaged("tag", rowId);
    return { status: "applied", reason: "deleted (prune)" };
  }
  return { status: "skipped", reason: null };
}

// Locations ───────────────────────────────────────────────────────────────────

async function applyLocation(op: PlanOp, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  const name = nameOf("location", op.key);
  if (op.plan === "create") {
    // T4-MSP made Location names unique PER TENANT, so `where: { name }` is no
    // longer a unique key. IaC is tenant-unaware by design (files apply to the
    // default tenant; rows land via the tenantId default). findFirst + create
    // keeps the pre-tenancy behaviour: reuse the existing row by name.
    const existing = await prisma.location.findFirst({ where: { name }, select: { id: true } });
    const row = existing ?? (await prisma.location.create({ data: { name }, select: { id: true } }));
    if (runId) await markManaged("location", row.id, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "delete") {
    if (!op.rowId) return { status: "failed", reason: "planned delete lost its row reference" };
    const [live, racks] = await Promise.all([
      prisma.server.count({ where: { locationId: op.rowId, deletedAt: null } }),
      prisma.rack.count({ where: { locationId: op.rowId } }),
    ]);
    if (live + racks > 0) {
      return { status: "skipped", reason: `location still holds ${live} live server(s) and ${racks} rack(s)` };
    }
    // Soft-deleted servers still hold the Restrict FK. Same call rack.service
    // .deleteRack makes for a emptied rack: bin rows drop the placement so an
    // emptied site can actually go; the rows themselves are untouched.
    await prisma.server.updateMany({ where: { locationId: op.rowId }, data: { locationId: null, rackId: null, rackUnitStart: null } });
    await prisma.location.delete({ where: { id: op.rowId } });
    await unmarkManaged("location", op.rowId);
    return { status: "applied", reason: "deleted (prune)" };
  }
  return { status: "skipped", reason: null };
}

// Racks ───────────────────────────────────────────────────────────────────────

async function applyRack(op: PlanOp, doc: RackmapDocument, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  void doc;
  const name = nameOf("rack", op.key);
  if (op.plan === "create") {
    const w = wanted<{ name: string; location: string; locationId: number | null; code: string | null; heightU: number; depthMm: number | null; notes: string | null }>(op);
    // locationId may be null when the plan creates the location earlier in
    // this same run — resolve by name NOW; the tag/location before it guarantees the row exists.
    const locationId = w.locationId ?? (await idByName("location", w.location));
    if (locationId === null) return { status: "failed", reason: `location "${w.location}" disappeared mid-run` };
    const rack = await createRack({ name: w.name, locationId, code: w.code ?? undefined, heightU: w.heightU, depthMm: w.depthMm ?? undefined, notes: w.notes ?? undefined });
    if (runId) await markManaged("rack", rack.id, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "update" && op.rowId) {
    const w = wanted<{ code: string | null; heightU: number; depthMm: number | null; notes: string | null }>(op);
    await updateRack(op.rowId, { code: w.code, heightU: w.heightU, depthMm: w.depthMm, notes: w.notes });
    if (runId) await markManaged("rack", op.rowId, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "delete" && op.rowId) {
    await deleteRack(op.rowId);
    await unmarkManaged("rack", op.rowId);
    return { status: "applied", reason: "deleted (prune)" };
  }
  return { status: "skipped", reason: null };
}

// Name resolution against the CURRENT database (this run may have just
// created the row; the plan-time WorldState is deliberately not reused).

async function idByName(table: "location" | "allocatedTo" | "serverType" | "networkType" | "cloudProvider" | "gpuType", name: string): Promise<number | null> {
  // findFirst, not findUnique: T4-MSP made Location names unique per TENANT, so
  // `name` stopped being a unique key there. Lookups by name elsewhere stay
  // globally unique; findFirst behaves identically for those.
  const row = await (prisma[table] as unknown as { findFirst(a: { where: { name: string }; select: { id: true } }): Promise<{ id: number } | null> }).findFirst({
    where: { name },
    select: { id: true },
  });
  return row?.id ?? null;
}

async function tagIdsByName(names: string[]): Promise<number[]> {
  if (names.length === 0) return [];
  const rows = await prisma.tag.findMany({ where: { name: { in: names } }, select: { id: true } });
  return rows.map((r) => r.id);
}

async function rackIdFromKey(rackName: string, locationName: string): Promise<number | null> {
  const locId = await idByName("location", locationName);
  if (locId === null) return null;
  const rack = await prisma.rack.findFirst({ where: { name: rackName, locationId: locId }, select: { id: true } });
  return rack?.id ?? null;
}

// Servers ─────────────────────────────────────────────────────────────────────

async function serverInputFromDoc(s: RackmapDocument["servers"][number]): Promise<Record<string, unknown>> {
  const [locationId, allocatedToId, serverTypeId, networkTypeId, cloudProviderId, gpuTypeId, rackId, tagIds] = await Promise.all([
    s.location ? idByName("location", s.location) : Promise.resolve(null),
    s.allocatedTo ? idByName("allocatedTo", s.allocatedTo) : Promise.resolve(null),
    s.serverType ? idByName("serverType", s.serverType) : Promise.resolve(null),
    s.networkType ? idByName("networkType", s.networkType) : Promise.resolve(null),
    s.cloudProvider ? idByName("cloudProvider", s.cloudProvider) : Promise.resolve(null),
    s.gpuType ? idByName("gpuType", s.gpuType) : Promise.resolve(null),
    s.rack && s.location ? rackIdFromKey(s.rack, s.location) : Promise.resolve(null),
    tagIdsByName([...(s.tags ?? [])]),
  ]);
  return {
    hostname: s.hostname,
    ip: s.ip,
    username: s.username,
    sshPort: s.sshPort,
    environment: s.environment,
    domain: s.domain ?? null,
    purpose: s.purpose ?? null,
    remark: s.remark ?? null,
    osType: s.osType ?? null,
    disk: s.disk ?? null,
    cpu: s.cpu ?? null,
    ram: s.ram ?? null,
    gpuCount: s.gpuCount ?? null,
    locationId,
    allocatedToId,
    serverTypeId,
    networkTypeId,
    cloudProviderId,
    gpuTypeId,
    // declarative placement: null here means "unmount", which update honours
    rackId,
    rackUnitStart: s.rackUnitStart ?? null,
    rackSize: s.rackSize ?? 1,
    rackFace: s.rackFace ?? "front",
    tagIds,
    // password is NEVER part of the file; undefined keeps the stored value
  };
}

async function applyServer(op: PlanOp, doc: RackmapDocument, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  const hostname = op.key;
  const fileServer = doc.servers.find((s) => iacKeys.server(s.hostname) === op.key);
  if (!fileServer && op.plan !== "delete") return { status: "failed", reason: "server vanished from the validated document" };

  if (op.plan === "create") {
    const input = await serverInputFromDoc(fileServer!);
    const created = await createServer(input as never, ctx);
    // createServer enforces the licence wall itself; a twin racing us lands here
    if (runId) await markManaged("server", created.id, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "restore" && op.rowId) {
    await restoreServer(op.rowId, ctx);
    const input = await serverInputFromDoc(fileServer!);
    await updateServer(op.rowId, { ...input, password: undefined, hostname: undefined, createdBy: undefined } as never, ctx);
    if (runId) await markManaged("server", op.rowId, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: "restored from bin, then synced to the file" };
  }
  if (op.plan === "update" && op.rowId) {
    const input = await serverInputFromDoc(fileServer!);
    await updateServer(op.rowId, input as never, ctx);
    if (runId) await markManaged("server", op.rowId, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "delete" && op.rowId) {
    await softDeleteServer(op.rowId, ctx);
    // provenance SURVIVES the bin: a managed server deleted by prune stays
    // managed, so re-adding it to the file restores the SAME row, and an
    // abandoned bin row can still be pruned. This is the server analogue of
    // soft-delete-aware reconciliation.
    return { status: "applied", reason: "moved to the bin (prune); provenance kept so the file can restore it" };
  }
  return { status: "skipped", reason: null };
}

// Services ────────────────────────────────────────────────────────────────────

async function serviceInputFromDoc(s: RackmapDocument["services"][number]): Promise<Record<string, unknown>> {
  let serverIp: string | null = null;
  if (s.server) {
    const row = await prisma.server.findFirst({ where: { hostname: s.server, deletedAt: null }, select: { ip: true } });
    serverIp = row?.ip ?? null;
  }
  const tagIds = await tagIdsByName([...(s.tags ?? [])]);
  return {
    serviceName: s.serviceName,
    serviceType: s.serviceType ?? null,
    serverIp,
    port: s.port ?? null,
    domain: s.domain ?? null,
    username: s.username ?? null,
    project: s.project ?? null,
    version: s.version ?? null,
    environment: s.environment ?? null,
    dbName: s.dbName ?? null,
    managedBy: s.owner ?? null,
    remark: s.remark ?? null,
    healthUrl: s.healthUrl ?? null,
    role: s.role ?? null,
    status: s.status,
    tagIds,
    // password / authToken are NEVER part of the file
  };
}

async function applyService(op: PlanOp, doc: RackmapDocument, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  const fileService = doc.services.find((s) => iacKeys.service(s.serviceName) === op.key);
  if (!fileService && op.plan !== "delete") return { status: "failed", reason: "service vanished from the validated document" };

  if (op.plan === "create") {
    const created = await createService(await serviceInputFromDoc(fileService!) as never, ctx);
    // service's toDto loses specific property types to its index signature;
    // the id is there at runtime (serviceSelect selects it).
    const newId = (created as unknown as { id: number }).id;
    if (runId) await markManaged("service", newId, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "restore" && op.rowId) {
    await restoreService(op.rowId, ctx);
    await updateService(op.rowId, await serviceInputFromDoc(fileService!) as never, ctx);
    if (runId) await markManaged("service", op.rowId, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: "restored from bin, then synced to the file" };
  }
  if (op.plan === "update" && op.rowId) {
    await updateService(op.rowId, await serviceInputFromDoc(fileService!) as never, ctx);
    if (runId) await markManaged("service", op.rowId, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "delete" && op.rowId) {
    await softDeleteService(op.rowId, ctx);
    return { status: "applied", reason: "moved to the bin (prune); provenance kept so the file can restore it" };
  }
  return { status: "skipped", reason: null };
}

// Maintenance windows ─────────────────────────────────────────────────────────

async function windowInputFromDoc(w: RackmapDocument["maintenanceWindows"][number]): Promise<WindowWriteInput> {
  const targets: WindowWriteInput["targets"] = [];
  if (w.scope !== "all") {
    for (const t of w.targets ?? []) {
      if (w.scope === "server") {
        const row = await prisma.server.findFirst({ where: { hostname: t, deletedAt: null }, select: { id: true } });
        if (row) targets.push({ kind: "server", targetId: row.id });
      } else if (w.scope === "service") {
        const row = await prisma.service.findFirst({ where: { serviceName: t, deletedAt: null }, select: { id: true } });
        if (row) targets.push({ kind: "service", targetId: row.id });
      } else {
        const row = await prisma.tag.findUnique({ where: { name: t }, select: { id: true } });
        if (row) targets.push({ kind: "tag", targetId: row.id });
      }
    }
  }
  return {
    name: w.name,
    description: w.description ?? null,
    kind: w.kind,
    recurrence: w.recurrence ?? null,
    timezone: w.timezone,
    durationMinutes: w.durationMinutes,
    startsAt: new Date(w.startsAt),
    endsAt: w.endsAt ? new Date(w.endsAt) : null,
    scope: w.scope,
    targets,
    suppressAlerts: w.suppressAlerts,
    suppressDependents: w.suppressDependents,
    showOnStatusPages: w.showOnStatusPages,
    enabled: w.enabled,
  };
}

async function applyWindow(op: PlanOp, doc: RackmapDocument, ctx: AuditCtx, runId?: number): Promise<Outcome> {
  const fileWindow = doc.maintenanceWindows.find((w) => iacKeys.window(w.name) === op.key);
  if (!fileWindow && op.plan !== "delete") return { status: "failed", reason: "window vanished from the validated document" };

  if (op.plan === "create") {
    const input = await windowInputFromDoc(fileWindow!);
    // force: the file is deliberate — booking what it says outranks the
    // interactive overlap guard, exactly like ?force=true on the UI route.
    const created = await createMaintenanceWindow(input, ctx, { force: true });
    if (runId) await markManaged("maintenanceWindow", created.id, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "update" && op.rowId) {
    const input = await windowInputFromDoc(fileWindow!);
    assertWindowInput(input);
    await assertTargetsResolve(input);
    const id = op.rowId;
    await prisma.$transaction(async (tx) => {
      await tx.maintenanceWindow.update({
        where: { id },
        data: {
          name: input.name,
          description: input.description,
          kind: input.kind,
          recurrence: input.kind === "recurring" ? input.recurrence : null,
          timezone: input.timezone,
          durationMinutes: input.durationMinutes,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          scope: input.scope,
          suppressAlerts: input.suppressAlerts,
          suppressDependents: input.suppressDependents,
          showOnStatusPages: input.showOnStatusPages,
          enabled: input.enabled,
        },
      });
      await tx.maintenanceWindowTarget.deleteMany({ where: { windowId: id } });
      if (input.scope !== "all" && input.targets.length > 0) {
        await tx.maintenanceWindowTarget.createMany({
          data: input.targets.map((t) => ({ windowId: id, kind: t.kind, targetId: t.targetId })),
          skipDuplicates: true,
        });
      }
    });
    await refreshOccurrences(id);
    invalidateCoverageCache();
    if (runId) await markManaged("maintenanceWindow", id, op.key, ctx.actorEmail ?? null, runId);
    return { status: "applied", reason: null };
  }
  if (op.plan === "delete" && op.rowId) {
    await prisma.$transaction([
      prisma.maintenanceOccurrenceTarget.deleteMany({ where: { occurrence: { windowId: op.rowId } } }),
      prisma.maintenanceOccurrence.deleteMany({ where: { windowId: op.rowId } }),
      prisma.maintenanceWindowTarget.deleteMany({ where: { windowId: op.rowId } }),
      prisma.maintenanceWindow.delete({ where: { id: op.rowId } }),
    ]);
    invalidateCoverageCache();
    await unmarkManaged("maintenanceWindow", op.rowId);
    return { status: "applied", reason: "deleted (prune)" };
  }
  return { status: "skipped", reason: null };
}
