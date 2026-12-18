/**
 * T5 `files` — storage-agnostic file access: the `FileRoot` control plane and
 * the one seam every files route (and every later files wave) goes through.
 *
 * A `FileRoot` row is a named, tenant-scoped, admin-created mount point over
 * one of the three backends (`local` path, `s3` bucket prefix, `ssh` server
 * path). This service owns:
 *
 *  - zod validation + create/update of roots (validate-on-save: a root that
 *    cannot be described safely is never persisted),
 *  - `openVfs(row, {forWrite})` — the ONLY way route code obtains a `Vfs`:
 *    every gate (feature flag, enabled, readOnly, the local allow-list) lives
 *    here so a future route cannot forget one,
 *  - the probe path (does this root answer right now?), storing only
 *    `ok | error` plus a `safeErrorDetail()`-sanitised message — a probe error
 *    must never echo credentials or full local paths into the UI.
 *
 * SECURITY MODEL (docs/files.md, lib/files/paths.ts): containment happens
 * INSIDE the adapters (`resolveWithin` for local; a pinned prefix for s3; the
 * sftp-lstat jail for ssh). This service never joins user input with a base
 * path — it hands the root definition to an adapter and trusts only that.
 */
import { z } from "zod";

import { prisma } from "../db.js";
import { env } from "../env.js";
import { notFound, forbidden, validationError } from "../lib/errors.js";
import type { AuditCtx } from "../lib/audit.js";
import { writeAuditDirect } from "../lib/audit.js";
import { normalizePrefix } from "../lib/object-store.js";
import { resolveAllowedBasePath } from "../lib/files/paths.js";
import { safeErrorDetail, VfsConflictError } from "../lib/files/types.js";
import type { Vfs } from "../lib/files/types.js";
import { FsLocalVfs } from "../lib/files/local.js";
import { S3Vfs } from "../lib/files/s3.js";
import { SshVfs } from "../lib/files/ssh.js";
import type { FileRoot } from "@prisma/client";

/**
 * Bases the browser may never root at, even when an operator allows `/`.
 * `/etc/ssh` specifically: reading `authorized_keys` or host keys over a
 * browsing session is a recon primitive, not a file operation. This deny-list
 * complements (never replaces) FILES_ROOT_ALLOW_DIRS — both must pass.
 */
const SSH_BASE_DENY = /^\/(proc|sys|dev|run|boot|etc\/ssh)(\/|$)/;
const LOCAL_BASE_DENY = /^\/(proc|sys|dev|run|boot)(\/|$)/;

/**
 * The config columns a root fills depend on its kind; the discriminated union
 * makes cross-kind garbage (kind=local with a serverId) unrepresentable.
 */
const LocalFieldsZ = z.object({
  kind: z.literal("local"),
  localBasePath: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .regex(/^\//, "absolute path required")
    .refine((p) => !p.includes("..") && !p.includes("//"), "must not contain .. or //"),
  s3ConfigId: z.undefined().optional(),
  s3Prefix: z.undefined().optional(),
  serverId: z.undefined().optional(),
  sshBasePath: z.undefined().optional(),
});
const S3FieldsZ = z.object({
  kind: z.literal("s3"),
  localBasePath: z.undefined().optional(),
  s3ConfigId: z.number().int().positive(),
  // Empty / "." means "the whole configured prefix of that store". normalizePrefix
  // rejects absolute paths and `..` segments, so the pin is safe by construction.
  s3Prefix: z
    .string()
    .trim()
    .max(512)
    .optional()
    .transform((v) => (!v || v === "." ? "" : normalizePrefix(v))),
  serverId: z.undefined().optional(),
  sshBasePath: z.undefined().optional(),
});
const SshFieldsZ = z.object({
  kind: z.literal("ssh"),
  localBasePath: z.undefined().optional(),
  s3ConfigId: z.undefined().optional(),
  s3Prefix: z.undefined().optional(),
  serverId: z.number().int().positive(),
  sshBasePath: z
    .string()
    .trim()
    .regex(/^\//, "absolute path required")
    .max(1024)
    .refine((p) => !p.includes("..") && !p.includes("//"), "must not contain .. or //")
    .refine((p) => !SSH_BASE_DENY.test(p), "this base path is never browsable"),
});

export const fileRootInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "lowercase letters, digits, '-' or '_'")
      .optional(),
    enabled: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    note: z.string().trim().max(500).nullish(),
  })
  .and(z.discriminatedUnion("kind", [LocalFieldsZ, S3FieldsZ, SshFieldsZ]));

export type FileRootInput = z.infer<typeof fileRootInputSchema>;

/** PATCH body. `kind` is absent on purpose: it is immutable (see updateFileRoot). */
export const fileRootPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    note: z.string().trim().max(500).nullish(),
    localBasePath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .regex(/^\//)
      .refine((p) => !p.includes("..") && !p.includes("//"))
      .optional(),
    s3ConfigId: z.number().int().positive().optional(),
    // Deliberately NO .transform() here: an optional-with-transform field is
    // synthesised ("" for a missing key!) by Zod, which would make EVERY patch
    // look like it touched s3Prefix. Normalisation happens in updateFileRoot,
    // gated on the key actually being present.
    s3Prefix: z.string().trim().max(512).optional(),
    serverId: z.number().int().positive().optional(),
    sshBasePath: z
      .string()
      .trim()
      .regex(/^\//)
      .max(1024)
      .refine((p) => !p.includes("..") && !p.includes("//"))
      .refine((p) => !SSH_BASE_DENY.test(p))
      .optional(),
  })
  .strict();

export type FileRootPatch = z.infer<typeof fileRootPatchSchema>;

/** Wire shape — config fields only for the active kind, plus capability truth. */
export interface FileRootDto {
  id: number;
  name: string;
  slug: string;
  kind: "local" | "s3" | "ssh";
  enabled: boolean;
  readOnly: boolean;
  sortOrder: number;
  note: string | null;
  localBasePath: string | null;
  s3ConfigId: number | null;
  s3Prefix: string | null;
  serverId: number | null;
  serverName: string | null;
  sshBasePath: string | null;
  lastProbeAt: string | null;
  lastProbeStatus: string | null;
  lastProbeMessage: string | null;
  createdAt: string;
  updatedAt: string;
  /** Static truth table of the adapter behind this kind, minus readOnly effects. */
  capabilities: {
    write: boolean;
    ranges: boolean;
    virtualDirs: boolean;
    cas: boolean;
    external: { where: "rackmap" | "remote-host"; neededFor: string }[];
  };
  /** For local roots: does the stored base still satisfy the env allow-list? */
  baseAllowed: boolean;
}

function rootSlug(name: string, taken: Set<string>): string {
  const core =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "root";
  let slug = core;
  let i = 2;
  while (taken.has(slug)) slug = `${core}-${i++}`;
  taken.add(slug);
  return slug;
}

/**
 * Mirrors the three adapters' capability literals. Deliberately NOT runtime
 * discovery: these values are only honest because they are the adapters' own
 * source, so if an adapter changes, this table changes in the same commit.
 * A future wave that adds per-store range support must read `getRange` here.
 */
function capabilitiesFor(kind: "local" | "s3" | "ssh", readOnly: boolean): FileRootDto["capabilities"] {
  const table: FileRootDto["capabilities"] =
    kind === "local"
      ? { write: true, ranges: true, virtualDirs: false, cas: true, external: [] }
      : kind === "s3"
        ? {
            write: true,
            ranges: true, // honest only because S3ObjectStore implements getRange
            virtualDirs: true,
            cas: false, // multipart ETags are not content hashes (RESEARCH §9)
            external: [],
          }
        : {
            write: true,
            ranges: true,
            virtualDirs: false,
            cas: false,
            external: [
              {
                where: "remote-host",
                neededFor:
                  "sftp-server (sshd's SFTP subsystem). Servers without it are rejected with a clear error — RackMap never installs anything.",
              },
            ],
          };
  if (readOnly) return { ...table, write: false, cas: false };
  return table;
}

async function serverNames(rows: FileRoot[]): Promise<Map<number, string>> {
  const ids = [...new Set(rows.map((r) => r.serverId).filter((v): v is number => v != null))];
  if (!ids.length) return new Map();
  // `name` does not exist on Server — hostname is the display identity everywhere else in the UI.
  const servers = await prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, hostname: true } });
  return new Map(servers.map((s) => [s.id, s.hostname]));
}

async function dtoFor(row: FileRoot, names: Map<number, string>): Promise<FileRootDto> {
  const kind = row.kind as "local" | "s3" | "ssh";
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind,
    enabled: row.enabled,
    readOnly: row.readOnly,
    sortOrder: row.sortOrder,
    note: row.note,
    localBasePath: kind === "local" ? row.localBasePath : null,
    s3ConfigId: kind === "s3" ? row.s3ConfigId : null,
    s3Prefix: kind === "s3" ? (row.s3Prefix ?? "") : null,
    serverId: kind === "ssh" ? row.serverId : null,
    serverName: kind === "ssh" && row.serverId ? (names.get(row.serverId) ?? `#${row.serverId}`) : null,
    sshBasePath: kind === "ssh" ? row.sshBasePath : null,
    lastProbeAt: row.lastProbeAt ? row.lastProbeAt.toISOString() : null,
    lastProbeStatus: row.lastProbeStatus,
    lastProbeMessage: row.lastProbeMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    capabilities: capabilitiesFor(kind, row.readOnly),
    baseAllowed: kind !== "local" || (await baseStillAllowed(row.localBasePath)),
  };
}

/**
 * MSP off ⇒ routes pass tenantId 0 (the hub has no second tenant yet), and the
 * repo-wide convention is "no filter when there is no active tenant".
 */
function tenantFilter(tenantId: number) {
  return tenantId ? { tenantId } : {};
}

// ---------------------------------------------------------------------------
// CRUD (all tenant-scoped by the caller's filter)
// ---------------------------------------------------------------------------

export async function listFileRoots(tenantId: number): Promise<FileRootDto[]> {
  const rows = await prisma.fileRoot.findMany({
    where: tenantFilter(tenantId),
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
  const names = await serverNames(rows);
  return Promise.all(rows.map((r) => dtoFor(r, names)));
}

export async function getFileRoot(id: number, tenantId: number): Promise<FileRootDto> {
  const row = await prisma.fileRoot.findFirst({ where: { id, ...tenantFilter(tenantId) } });
  if (!row) throw notFound("File root");
  return dtoFor(row, await serverNames([row]));
}

async function assertRelations(
  kind: "local" | "s3" | "ssh",
  s3ConfigId: number | null | undefined,
  serverId: number | null | undefined,
  tenantId: number,
) {
  if (kind === "s3" && s3ConfigId != null) {
    const cfg = await prisma.objectStoreConfig.findFirst({ where: { id: s3ConfigId } });
    // Object-store configs are global BY DESIGN (one bucket serves the hub):
    // the check is existence + enabled, never tenancy.
    if (!cfg) throw validationError("s3ConfigId does not reference an existing object store config");
    if (!cfg.enabled) throw validationError("That object store config is disabled");
  }
  if (kind === "ssh" && serverId != null) {
    const server = await prisma.server.findFirst({ where: { id: serverId, ...tenantFilter(tenantId) } });
    if (!server) throw notFound("Server for this SSH root");
  }
}

/** The env value parsed: entries that are not absolute are ignored, not fatal. */
function allowDirs(): string[] {
  return env.FILES_ROOT_ALLOW_DIRS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * `resolveAllowedBasePath` THROWS VfsConflictError with operator-facing prose
 * ("Add its parent to FILES_ROOT_ALLOW_DIRS"), which is exactly what a form or
 * a probe should show; it is not an AppError, so it never reaches a client on
 * its own. Convert to the right HTTP shape at each boundary.
 */
async function assertLocalAllowed(basePath: string): Promise<void> {
  if (LOCAL_BASE_DENY.test(basePath)) throw validationError("this base path is never browsable");
  if (allowDirs().length === 0) {
    throw forbidden("FILES_ROOT_ALLOW_DIRS is empty — local file roots stay disabled until an operator sets it");
  }
  try {
    await resolveAllowedBasePath(basePath, allowDirs());
  } catch (err) {
    if (err instanceof VfsConflictError) throw forbidden(err.message);
    throw err;
  }
}

/** Display-time question ("is this saved root still allowed?") — never throws. */
async function baseStillAllowed(basePath: string | null): Promise<boolean> {
  if (!basePath) return false;
  try {
    return !!(await resolveAllowedBasePath(basePath, allowDirs()));
  } catch {
    return false;
  }
}

export async function createFileRoot(input: FileRootInput, ctx: AuditCtx, tenantId: number): Promise<FileRootDto> {
  await assertRelations(input.kind, input.s3ConfigId, input.serverId, tenantId);
  if (input.kind === "local") await assertLocalAllowed(input.localBasePath);

  const existing = await prisma.fileRoot.findMany({ where: tenantFilter(tenantId), select: { slug: true, name: true } });
  if (existing.some((r) => r.name === input.name)) throw validationError(`A root named "${input.name}" already exists`);
  const taken = new Set(existing.map((r) => r.slug));
  if (input.slug && taken.has(input.slug)) throw validationError(`slug "${input.slug}" is taken`);
  const slug = input.slug ?? rootSlug(input.name, taken);

  const row = await prisma.fileRoot.create({
    data: {
      ...tenantFilter(tenantId),
      name: input.name,
      slug,
      kind: input.kind,
      enabled: input.enabled ?? true,
      readOnly: input.readOnly ?? true,
      sortOrder: input.sortOrder ?? 0,
      note: input.note ?? null,
      localBasePath: input.kind === "local" ? input.localBasePath : null,
      s3ConfigId: input.kind === "s3" ? input.s3ConfigId! : null,
      s3Prefix: input.kind === "s3" ? (input.s3Prefix ?? "") : null,
      serverId: input.kind === "ssh" ? input.serverId! : null,
      sshBasePath: input.kind === "ssh" ? input.sshBasePath : null,
    },
  });
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.root_create",
    entity: "file_root",
    entityId: String(row.id),
    after: { name: row.name, kind: row.kind, readOnly: row.readOnly, slug: row.slug },
  });
  return dtoFor(row, await serverNames([row]));
}

export async function updateFileRoot(
  id: number,
  patch: FileRootPatch,
  ctx: AuditCtx,
  tenantId: number,
): Promise<FileRootDto> {
  const row = await prisma.fileRoot.findFirst({ where: { id, ...tenantFilter(tenantId) } });
  if (!row) throw notFound("File root");
  const kind = row.kind as "local" | "s3" | "ssh";

  // Cross-kind fields are REJECTED before touching the DB: silently dropping
  // them would let a UI bug persist nonsense rows that outlive the bug.
  if (patch.localBasePath !== undefined && kind !== "local") throw validationError("localBasePath applies only to local roots");
  if ((patch.s3ConfigId !== undefined || patch.s3Prefix !== undefined) && kind !== "s3")
    throw validationError("s3 fields apply only to s3 roots");
  if ((patch.serverId !== undefined || patch.sshBasePath !== undefined) && kind !== "ssh")
    throw validationError("ssh fields apply only to ssh roots");

  if (patch.name !== undefined && patch.name !== row.name) {
    const dupe = await prisma.fileRoot.findFirst({
      where: { name: patch.name, id: { not: id }, ...tenantFilter(tenantId) },
    });
    if (dupe) throw validationError(`A root named "${patch.name}" already exists`);
  }
  if (kind === "local" && patch.localBasePath !== undefined) await assertLocalAllowed(patch.localBasePath);
  await assertRelations(
    kind,
    kind === "s3" ? (patch.s3ConfigId ?? row.s3ConfigId) : null,
    kind === "ssh" ? (patch.serverId ?? row.serverId) : null,
    tenantId,
  );

  const updated = await prisma.fileRoot.update({
    where: { id: row.id },
    data: {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.readOnly !== undefined ? { readOnly: patch.readOnly } : {}),
      ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
      ...(patch.note !== undefined ? { note: patch.note ?? null } : {}),
      ...(patch.localBasePath !== undefined ? { localBasePath: patch.localBasePath } : {}),
      ...(patch.s3ConfigId !== undefined ? { s3ConfigId: patch.s3ConfigId } : {}),
      ...(patch.s3Prefix !== undefined ? { s3Prefix: !patch.s3Prefix || patch.s3Prefix === "." ? "" : normalizePrefix(patch.s3Prefix) } : {}),
      ...(patch.serverId !== undefined ? { serverId: patch.serverId } : {}),
      ...(patch.sshBasePath !== undefined ? { sshBasePath: patch.sshBasePath } : {}),
    },
  });
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.root_update",
    entity: "file_root",
    entityId: String(updated.id),
    before: { enabled: row.enabled, readOnly: row.readOnly, name: row.name, sortOrder: row.sortOrder },
    after: { enabled: updated.enabled, readOnly: updated.readOnly, name: updated.name, sortOrder: updated.sortOrder },
  });
  return dtoFor(updated, await serverNames([updated]));
}

export async function deleteFileRoot(id: number, ctx: AuditCtx, tenantId: number): Promise<void> {
  // Scoped deleteMany first: a cross-tenant id gets 404, never 403-with-info.
  const gone = await prisma.fileRoot.deleteMany({ where: { id, ...tenantFilter(tenantId) } });
  if (gone.count === 0) throw notFound("File root");
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.root_delete",
    entity: "file_root",
    entityId: String(id),
    before: { deleted: true },
  });
}

// ---------------------------------------------------------------------------
// The ONE way routes obtain a Vfs
// ---------------------------------------------------------------------------

/** Opens the adapter for an already tenant-resolved root row. Every gate lives here. */
export async function openVfs(row: FileRoot, opts: { forWrite: boolean }): Promise<Vfs> {
  if (!env.FILES_ENABLED) throw notFound("Files feature");
  if (!row.enabled) throw forbidden("This file root is disabled");
  if (opts.forWrite && row.readOnly) throw forbidden("This file root is read-only");

  if (row.kind === "local") {
    if (!row.localBasePath) throw forbidden("This local root has no base path");
    // Re-resolved on EVERY open: an allow-list edit must take effect without a
    // restart, so the stored realpath is never trusted as still-authorised.
    try {
      const base = await resolveAllowedBasePath(row.localBasePath, allowDirs());
      return new FsLocalVfs({ basePath: base, maxReadBytes: env.FILES_MAX_PREVIEW_MB * 1024 * 1024 });
    } catch (err) {
      if (err instanceof VfsConflictError) throw forbidden(err.message);
      throw err;
    }
  }
  if (row.kind === "s3") {
    if (row.s3ConfigId == null) throw forbidden("This s3 root has no object store config");
    return S3Vfs.create({
      root: { s3ConfigId: row.s3ConfigId, s3Prefix: row.s3Prefix ?? "" },
      maxList: env.FILES_MAX_LIST,
      maxReadBytes: env.FILES_MAX_PREVIEW_MB * 1024 * 1024,
    });
  }
  if (row.kind === "ssh") {
    if (row.serverId == null || !row.sshBasePath) throw forbidden("This ssh root is missing its server or base path");
    return new SshVfs({
      serverId: row.serverId,
      basePath: row.sshBasePath,
      maxList: env.FILES_MAX_LIST,
      maxReadBytes: env.FILES_MAX_PREVIEW_MB * 1024 * 1024,
      connectTimeoutMs: env.FILES_SSH_TIMEOUT_MS,
      opTimeoutMs: env.FILES_READ_DIR_TIMEOUT_MS,
    });
  }
  throw forbidden("Unsupported file root kind");
}

/** Resolve a root by numeric id or slug inside the caller's tenant scope. */
export async function resolveRoot(ident: string, tenantId: number): Promise<FileRoot> {
  const asNum = /^\d+$/.test(ident) ? Number(ident) : null;
  const row = await prisma.fileRoot.findFirst({
    where: { ...tenantFilter(tenantId), ...(asNum != null ? { id: asNum } : { slug: ident }) },
  });
  if (!row) throw notFound("File root");
  return row;
}

/**
 * Probe: does the root answer right now? Reached only from `file.manage`
 * routes. Stores `ok|error` + a sanitised message — never a stack, never a
 * credential (safeErrorDetail strips bearer tokens and long absolute paths).
 */
export async function probeFileRoot(
  row: FileRoot,
  ctx: AuditCtx,
): Promise<{ status: "ok" | "error"; message: string | null; sample: number }> {
  let status: "ok" | "error" = "ok";
  let message: string | null = null;
  let sample = 0;
  try {
    const vfs = await openVfs(row, { forWrite: false });
    const page = await vfs.list("", { limit: 50 });
    sample = page.entries.length;
  } catch (err) {
    status = "error";
    message = safeErrorDetail(err).slice(0, 500);
  }
  await prisma.fileRoot.update({
    where: { id: row.id },
    data: { lastProbeAt: new Date(), lastProbeStatus: status, lastProbeMessage: message },
  });
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.root_probe",
    entity: "file_root",
    entityId: String(row.id),
    after: { status, message: message ? message.slice(0, 200) : null, sample },
  });
  return { status, message, sample };
}

/** For the root-creation form's SSH server picker (route-gated to file.manage). */
export async function listSshServersLite(tenantId: number) {
  // Server has no per-row credential table: key auth rides on process-level
  // key files, password auth on `passwordEnc` (vault-backed). The form shows
  // the password state honestly and notes that key auth may still work.
  const servers = await prisma.server.findMany({
    where: { ...tenantFilter(tenantId), deletedAt: null },
    select: { id: true, hostname: true, ip: true, passwordEnc: true },
    orderBy: { hostname: "asc" },
  });
  return servers.map((s) => ({
    id: s.id,
    hostname: s.hostname,
    ip: s.ip,
    hasStoredPassword: !!s.passwordEnc,
  }));
}

/** Pure: form-level validation of a candidate ssh base path, no connection. */
export function validateSshBasePath(candidate: string): { ok: boolean; reason?: string } {
  if (!candidate.startsWith("/")) return { ok: false, reason: "absolute path required" };
  if (candidate.includes("..") || candidate.includes("//")) return { ok: false, reason: "must not contain .. or //" };
  if (SSH_BASE_DENY.test(candidate)) return { ok: false, reason: "this base path is never browsable" };
  return { ok: true };
}

/** Object-store configs the root form may point at (never any credentials). */
export async function listS3ConfigsLite() {
  // Deliberately credential-free (accessKeyId/secret never selected).
  const cfg = await prisma.objectStoreConfig.findMany({
    where: { enabled: true },
    select: { id: true, bucket: true, prefix: true },
    orderBy: { id: "asc" },
  });
  return cfg.map((c) => ({ id: c.id, bucket: c.bucket, prefix: c.prefix, label: `${c.bucket}/${c.prefix}` }));
}
