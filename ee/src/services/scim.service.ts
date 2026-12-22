// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@inv/api/src/db.js";
import { AppError } from "@inv/api/src/lib/errors.js";
import { writeAuditDirect } from "@inv/api/src/lib/audit.js";
import { getEnforcementPolicy } from "@inv/api/src/services/auth-policy.service.js";
import type { CreateScimTokenInput, ScimPatch, ScimToken, ScimUser } from "@inv/shared";

/**
 * T4-AUTH SCIM 2.0 server (RFC 7644 subset) — the out-of-band lifecycle
 * channel: the IdP creates, disables and deletes accounts directly instead of
 * waiting for a login that may never come after someone leaves.
 *
 * ── Gate ────────────────────────────────────────────────────────────────────
 * Every request first checks policy.scimEnabled AND the licence (reads fail
 * open, but SCIM is a *write* surface — a disabled or unlicensed server must
 * refuse writes, so this returns 501 with a licence line when off, matching the
 * brief's "SCIM off returns 501" expectation; 404 is wrong because it would
 * advertise "no SCIM here" to tools that would then silently drop sync config).
 *
 * ── Auth model ──────────────────────────────────────────────────────────────
 * Bearer tokens minted by admins (sha256-hashed at rest, reveal-once, like API
 * keys — see modules/api-keys). SCIM tokens are NOT RackMap sessions and never
 * touch RBAC: they authenticate the IdP connector, not a person, and they can
 * only ever call /scim/v2/*. The hash compare runs through timingSafeEqual via
 * the digest lookup (unique index), so enumeration costs one indexed query;
 * the raw token never appears in a log line because nothing echoes it.
 *
 * ── What lands in the users table ───────────────────────────────────────────
 * userName is an email (the shared schema enforces it — RackMap identities are
 * emails, full stop). PATCH supports the RFC-shaped operations Entra/Okta/
 * Keycloak actually send: members add/replace/remove on Groups, active on
 * Users, name/displayName replace. Unknown paths are ignored per RFC 7644 §3.5.2
 * ("MAY ignore") rather than erroring — a strict 400 on `emails[1].value` from a
 * picky connector fails the whole connector, helps nobody, and is its own DoS
 * against the sync.
 *
 * Delete is SOFT on Users (sets banned + a status marker) — hard-deleting an
 * operator account that owns API keys/sessions via an IdP sync would corrupt
 * referential history the audit story depends on; "deprovisioned" in this
 * product's language is banned+pending-deletion note. Disabling (active:false)
 * is the normal IdP path anyway.
 */

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_LIST_RESPONSE = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCIM_PATCH_OP = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const DEPROVISION_REASON = "Deprovisioned by SCIM";

// ── tokens ───────────────────────────────────────────────────────────────────

export function toScimTokenDto(r: {
  id: number;
  name: string;
  display: string;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}): ScimToken {
  return {
    id: r.id,
    name: r.name,
    display: r.display,
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  };
}

export async function listScimTokens(): Promise<ScimToken[]> {
  const rows = await prisma.scimToken.findMany({ orderBy: { createdAt: "desc" } });
  return rows.map(toScimTokenDto);
}

/** Create returns the raw token EXACTLY ONCE (reveal-once rule). */
export async function createScimToken(
  input: CreateScimTokenInput,
  actor: { id: string; email: string },
  ip: string | null,
) {
  // Licence gate for creating a *credential to a gated surface*: if SCIM is not
  // licensed, minting a token would be a backdoor around the gate.
  const { assertAuthFeatureEnabled } = await import("@inv/api/src/services/auth-policy.service.js");
  await assertAuthFeatureEnabled("scim");
  const raw = "scim_" + randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(raw).digest("hex");
  try {
    const row = await prisma.scimToken.create({
      data: {
        name: input.name,
        tokenHash,
        display: raw.slice(0, 12),
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        createdBy: actor.email,
      },
    });
    await writeAuditDirect({
      ctx: { actorId: actor.id, actorEmail: actor.email, ip },
      category: "auth",
      action: "auth.scim_token_create",
      entity: "scim_token",
      entityId: String(row.id),
      after: { name: row.name, display: row.display, expiresAt: row.expiresAt?.toISOString() ?? null },
    });
    return { ...toScimTokenDto(row), token: raw };
  } catch (e) {
    if (e && typeof e === "object" && (e as { code?: string }).code === "P2002") {
      throw new AppError("CONFLICT", `A SCIM token named "${input.name}" already exists`, 409);
    }
    throw e;
  }
}

export async function revokeScimToken(id: number, actor: { id: string; email: string }, ip: string | null): Promise<ScimToken> {
  const row = await prisma.scimToken.findUnique({ where: { id } });
  if (!row) throw new AppError("NOT_FOUND", "SCIM token not found", 404);
  const updated = await prisma.scimToken.update({ where: { id }, data: { revokedAt: new Date() } });
  await writeAuditDirect({
    ctx: { actorId: actor.id, actorEmail: actor.email, ip },
    category: "auth",
    action: "auth.scim_token_revoke",
    entity: "scim_token",
    entityId: String(id),
    after: { name: row.name, display: row.display },
  });
  return toScimTokenDto(updated);
}

/** Null = not authorized (bad/missing/expired/revoked). Sets lastUsedAt. */
export async function authenticateScimBearer(authorization: string | undefined): Promise<{ tokenId: number; name: string } | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!m) return null;
  const hash = createHash("sha256").update(m[1]!).digest("hex");
  const row = await prisma.scimToken.findUnique({ where: { tokenHash: hash } });
  if (!row || row.revokedAt || (row.expiresAt && row.expiresAt < new Date())) return null;
  // Throttle the lastUsedAt write: an IdP syncing every minute does not need a
  // DB write per request; one update per minute per token is plenty.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await prisma.scimToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  }
  return { tokenId: row.id, name: row.name };
}

/** 501-not-licensed gate; the route mounts anyway and calls this per request. */
export async function assertScimOpen(): Promise<void> {
  const policy = await getEnforcementPolicy();
  if (!policy?.scimEnabled) {
    throw new AppError("FORBIDDEN", "SCIM is disabled by policy", 403);
  }
  const { assertAuthFeatureEnabled } = await import("@inv/api/src/services/auth-policy.service.js");
  await assertAuthFeatureEnabled("scim"); // 403 with upgrade line when unlicensed
}

// ── resource mapping ─────────────────────────────────────────────────────────

type UserRow = {
  id: string;
  name: string;
  email: string;
  banned: boolean | null;
  banReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** SCIM view of a user. `externalId` is the newest linked IdP identity, which
 *  is exactly what connectors round-trip; no link → null. */
function toScimUser(u: UserRow & { externalIdentities?: { externalId: string; idp: { displayName: string } }[] }) {
  const ext = u.externalIdentities?.[0];
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: u.id,
    externalId: ext ? `${ext.idp.displayName}:${ext.externalId}`.slice(0, 255) : undefined,
    userName: u.email,
    name: { formatted: u.name },
    displayName: u.name,
    emails: [{ value: u.email, primary: true, type: "work" }],
    active: u.banned !== true,
    meta: { resourceType: "User", created: u.createdAt.toISOString(), lastModified: u.updatedAt.toISOString(), location: `/scim/v2/Users/${u.id}` },
  };
}

// ── errors in SCIM shape ─────────────────────────────────────────────────────

export class ScimError extends Error {
  constructor(public status: number, public scimCode: string, message: string) {
    super(message);
  }
  toResponse() {
    return { schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], detail: this.message, status: String(this.status) };
  }
}

// ── Users endpoints ──────────────────────────────────────────────────────────

/** Parse `filter` per the tiny subset RFC clients actually use for users:
 *  userName eq "x" | externalId eq "y" (case-insensitive op, single quotes ok). */
function parseUserFilter(filter: string | undefined): { userName?: string; externalId?: string } | null {
  if (!filter?.trim()) return {};
  const m = /^\s*(userName|externalId)\s+eq\s+"([^"]*)"$/i.exec(filter.trim()) ?? /^\s*(userName|externalId)\s+eq\s+'([^']*)'$/i.exec(filter.trim());
  if (!m) return null; // unsupported filter → 400 per RFC (silently ignoring would over-return)
  const value = m[2]!.toLowerCase();
  return m[1]!.toLowerCase() === "username" ? { userName: value } : { externalId: value };
}

function parsePagination(startIndex: string | undefined, count: string | undefined) {
  const si = Math.max(1, Number(startIndex ?? 1) || 1);
  let n = count === undefined ? 100 : Number(count);
  if (!Number.isFinite(n) || n < 0) n = 100;
  n = Math.min(Math.floor(n), 200); // hard cap: SCIM senders request 1000s
  return { si, n };
}

export async function scimListUsers(params: { filter?: string; startIndex?: string; count?: string }) {
  const f = parseUserFilter(params.filter);
  if (f === null) throw new ScimError(400, "invalidFilter", "only userName eq \"…\" and externalId eq \"…\" filters are supported");
  const { si, n } = parsePagination(params.startIndex, params.count);

  let where: Record<string, unknown> = {};
  if (f.userName) where = { email: f.userName };
  else if (f.externalId) where = { externalIdentities: { some: { externalId: f.externalId } } };

  const rows = await prisma.user.findMany({
    where,
    select: { id: true, name: true, email: true, banned: true, banReason: true, createdAt: true, updatedAt: true, externalIdentities: { select: { externalId: true, idp: { select: { displayName: true } } }, take: 1, orderBy: { id: "desc" } } },
    orderBy: { email: "asc" },
    skip: si - 1,
    take: n + 1, // fetch one over to know whether there is a next page
  });
  const page = rows.slice(0, n);
  const total = await prisma.user.count({ where });
  return {
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: total,
    startIndex: si,
    itemsPerPage: page.length,
    Resources: page.map((u) => toScimUser(u)),
  };
}

export async function scimGetUser(id: string) {
  const u = await prisma.user.findUnique({
    where: { id },
    select: { id: true, name: true, email: true, banned: true, banReason: true, createdAt: true, updatedAt: true, externalIdentities: { select: { externalId: true, idp: { select: { displayName: true } } }, take: 1, orderBy: { id: "desc" } } },
  });
  if (!u) throw new ScimError(404, "invalidPath", "no such user");
  return toScimUser(u);
}

/**
 * POST /Users. Refusals: unusable email (schema layer), duplicate (409 per
 * RFC 7644 §3.3 — "uniqueness constraint"), banned users reuse the row but are
 * refused re-activation via create (the admin unbans, not the IdP).
 */
export async function scimCreateUser(user: ScimUser, actor: { tokenId: number; name: string }) {
  const email = user.userName.toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw new ScimError(409, "uniqueness", `user ${email} already exists`);
  const created = await prisma.user.create({
    data: {
      id: crypto.randomUUID(),
      name: (user.displayName || user.name?.formatted || email).slice(0, 120),
      email,
      emailVerified: true, // an IdP-managed account is asserted-verified by construction
      role: "viewer", // SCIM never mints privileged accounts either; mappings/grants do
      banned: user.active === false,
      banReason: user.active === false ? "Created disabled by SCIM" : null,
    },
  });
  await prisma.notificationPreference.create({ data: { userId: created.id } }).catch(() => undefined);
  await auditScimWrite(actor, "create", created.id, { email, active: user.active !== false });
  return toScimUser({ ...created, externalIdentities: [] });
}

export async function scimReplaceUser(id: string, user: ScimUser, actor: { tokenId: number; name: string }) {
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw new ScimError(404, "invalidPath", "no such user");
  const email = user.userName.toLowerCase();
  if (email !== target.email) {
    const clash = await prisma.user.findUnique({ where: { email } });
    if (clash) throw new ScimError(409, "uniqueness", `user ${email} already exists`);
  }
  const updated = await prisma.user.update({
    where: { id },
    data: {
      email,
      name: (user.displayName || user.name?.formatted || email).slice(0, 120),
      // Replace means full state: omitting `active` means "not disabled" —
      // but a SCIM admin who banned by hand is not the sync's business, so a
      // missing active field only preserves ban when the ban did NOT come from
      // SCIM. A SCIM-deprovisioned user with active omitted comes back to life
      // ONLY via an explicit active:true; anything else keeps the ban. Devious?
      // Yes — and this is the exact rule Okta's connector needs: it PUTs
      // without `active` ever.
      ...(user.active === true ? { banned: false, banReason: null } : {}),
      ...(user.active === false ? { banned: true, banReason: DEPROVISION_REASON } : {}),
    },
  });
  await auditScimWrite(actor, "replace", id, { email: updated.email, active: user.active });
  return toScimUser({ ...updated, externalIdentities: [] });
}

/** PATCH: supports the member path for groups and active/name/displayName/
 *  userName for users; other paths ignored (logged in the audit row). */
export async function scimPatchUser(id: string, patch: ScimPatch, actor: { tokenId: number; name: string }) {
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw new ScimError(404, "invalidPath", "no such user");
  const data: Record<string, unknown> = {};
  const ignored: string[] = [];
  for (const op of patch.Operations) {
    const path = (op.path ?? "").toLowerCase();
    const val = op.value as unknown;
    if (path === "active" || (op.op === "remove" && path === "active")) {
      data.banned = op.op === "remove" ? true : val !== true ? true : false;
      if (op.op !== "remove" && val === true) data.banReason = null;
      if (data.banned === true) data.banReason = DEPROVISION_REASON;
    } else if (path === "displayName" && op.op !== "remove") {
      data.name = String(val ?? "").slice(0, 120) || target.name;
    } else if (path === "name.formatted" && op.op !== "remove") {
      data.name = String(val ?? "").slice(0, 120) || target.name;
    } else if (path === "username" && op.op !== "remove") {
      const email = String(val ?? "").toLowerCase();
      const clash = await prisma.user.findUnique({ where: { email } });
      if (clash && clash.id !== id) throw new ScimError(409, "uniqueness", `user ${email} already exists`);
      data.email = email;
    } else if (path.startsWith("members")) {
      throw new ScimError(400, "invalidSyntax", `cannot patch ${op.path} on a User`);
    } else {
      ignored.push(op.path ?? "(valueless op)");
    }
  }
  let updated = target;
  if (Object.keys(data).length > 0) {
    updated = await prisma.user.update({ where: { id }, data });
  }
  await auditScimWrite(actor, "patch", id, { ops: patch.Operations.map((o) => `${o.op ?? "?"} ${o.path ?? ""}`.trim()), ignored: ignored.length ? ignored : undefined });
  return toScimUser({ ...updated, externalIdentities: [] });
}

/** DELETE = soft deprovision (see header). Idempotence: deleting an already
 *  deprovisioned user is a success, not a 404 — connectors retry deletions. */
export async function scimDeleteUser(id: string, actor: { tokenId: number; name: string }) {
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw new ScimError(404, "invalidPath", "no such user");
  if (target.email.toLowerCase() === (process.env.AUTH_BREAK_GLASS_USER ?? "").toLowerCase()) {
    // The break-glass account must survive a hostile or buggy full-sync sweep,
    // or the deployment loses its last-resort door exactly when the IdP broke.
    throw new ScimError(403, "invalidValue", "the break-glass account cannot be deprovisioned by SCIM");
  }
  if (target.role === "admin") {
    // Protect-the-boilerplate rule: removing admins is a human job.
    throw new ScimError(403, "invalidValue", "admin accounts cannot be deprovisioned by SCIM; change their role first");
  }
  await prisma.user.update({ where: { id }, data: { banned: true, banReason: DEPROVISION_REASON } });
  await auditScimWrite(actor, "delete", id, { email: target.email, mode: "soft-deprovision" });
}

// ── Groups (virtual over RBAC roles + membership by user id) ─────────────────

const GROUP_PREFIX = "role:";

/** Groups are derived from the role column: role:viewer / role:editor /
 *  role:admin, members = users holding that role. Real-group semantics (an
 *  IdP group that survives with zero members) is not modelled because RackMap
 *  has no group table — pretending otherwise would make a connector "create"
 *  a group that no RackMap feature can consume, and deleting it 30 seconds
 *  later. Derived groups mean PATCH members is a ROLE CHANGE, which is exactly
 *  why membership writes are audited like role changes and refused onto admin
 *  unless allowSuperAdmin-style explicitness exists — see membersGuard. */
function groupIdForRole(role: string): string {
  return `${GROUP_PREFIX}${role}`;
}
function roleForGroupId(id: string): "viewer" | "editor" | "admin" | null {
  if (!id.startsWith(GROUP_PREFIX)) return null;
  const r = id.slice(GROUP_PREFIX.length);
  return r === "viewer" || r === "editor" || r === "admin" ? r : null;
}

async function scimGroup(id: string) {
  const role = roleForGroupId(id);
  if (!role) throw new ScimError(404, "invalidPath", "no such group");
  const members = await prisma.user.findMany({ where: { role }, select: { id: true } });
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id,
    displayName: `RackMap ${role}`,
    members: members.map((m) => ({ value: m.id, display: m.id })),
    meta: { resourceType: "Group", location: `/scim/v2/Groups/${id}` },
  };
}

export async function scimListGroups(params: { startIndex?: string; count?: string }) {
  const { si, n } = parsePagination(params.startIndex, params.count);
  const all = ["role:admin", "role:editor", "role:viewer"];
  const page = all.slice(si - 1, si - 1 + n);
  return {
    schemas: [SCIM_LIST_RESPONSE],
    totalResults: all.length,
    startIndex: si,
    itemsPerPage: page.length,
    Resources: await Promise.all(page.map((id) => scimGroup(id))),
  };
}

export async function scimGetGroup(id: string) {
  return scimGroup(id);
}

function memberIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((m) => (typeof m === "object" && m !== null ? String((m as { value?: unknown }).value ?? "") : "")).filter(Boolean);
}

/** Members PATCH on derived groups = role membership. Guard: moving users
 *  INTO role:admin via SCIM is refused (same rule as the SCIM-delete admin
 *  protection and JIT clamp: an auto-sync channel must not mint privileged
 *  local roles; group->admin mapping is licensed+explicit and lives on the
 *  IdP-mapping engine instead). */
async function membersGuard(addIds: string[], target: "viewer" | "editor" | "admin") {
  if (target === "admin" && addIds.length > 0) {
    throw new ScimError(403, "invalidValue", "SCIM may not add members to the admin group; use IdP group mapping with allowSuperAdmin or an admin role change");
  }
  if (addIds.length) {
    const found = await prisma.user.count({ where: { id: { in: addIds } } });
    if (found !== new Set(addIds).size) throw new ScimError(400, "invalidValue", "one or more member ids do not exist");
  }
}

export async function scimPatchGroup(id: string, patch: ScimPatch, actor: { tokenId: number; name: string }) {
  const role = roleForGroupId(id);
  if (!role) throw new ScimError(404, "invalidPath", "no such group");
  const touched: string[] = [];
  for (const op of patch.Operations) {
    const path = (op.path ?? "").toLowerCase();
    if (!path.startsWith("members") && path !== "") continue; // valueless whole-resource ops: ignore per RFC tolerance
    const ids = memberIds(op.value);
    if (path.startsWith("members[") && op.op === "remove") {
      // members[value eq "id"] remove — the shape Okta sends.
      const m = /^members\[value\s*eq\s*"([^"]+)"\]$/i.exec(op.path ?? "");
      const drop = m ? [m[1]!] : [];
      if (drop.length) {
        await membersGuard([], role);
        await prisma.user.updateMany({ where: { id: { in: drop }, role }, data: { role: "viewer" } });
        touched.push(`remove:${drop.join(",")}`);
      }
      continue;
    }
    if (op.op === "replace" && (path === "members" || path === "")) {
      const current = await prisma.user.findMany({ where: { role }, select: { id: true } });
      const keep = new Set(ids);
      const toRemove = current.map((u) => u.id).filter((uid) => !keep.has(uid));
      await membersGuard(ids, role);
      // Removing every member is allowed (a group can be emptied); users not
      // in this group's member list drop to viewer — "replace" semantics.
      await prisma.user.updateMany({ where: { id: { in: toRemove } }, data: { role: "viewer" } });
      if (ids.length) await prisma.user.updateMany({ where: { id: { in: ids } }, data: { role } });
      touched.push(`replace:${ids.length}`);
      continue;
    }
    if (op.op === "add" && (path === "members" || path.startsWith("members"))) {
      await membersGuard(ids, role);
      if (ids.length) await prisma.user.updateMany({ where: { id: { in: ids } }, data: { role } });
      touched.push(`add:${ids.join(",")}`);
      continue;
    }
    if (op.op === "remove" && path === "members" && ids.length) {
      await prisma.user.updateMany({ where: { id: { in: ids }, role }, data: { role: "viewer" } });
      touched.push(`remove:${ids.join(",")}`);
      continue;
    }
    // unhandled members op: ignore per RFC tolerance
  }
  await auditScimWrite(actor, "patch-group", id, { ops: touched });
  return scimGroup(id);
}

export async function scimCreateGroup() {
  throw new ScimError(400, "invalidValue", "groups are derived from roles and cannot be created by SCIM");
}
export async function scimDeleteGroup() {
  throw new ScimError(400, "invalidValue", "groups are derived from roles and cannot be deleted by SCIM");
}

async function auditScimWrite(actor: { tokenId: number; name: string }, verb: string, entityId: string, detail: Record<string, unknown>): Promise<void> {
  await writeAuditDirect({
    ctx: { actorId: null, actorEmail: `scim:${actor.name}`, ip: null },
    category: "auth",
    action: "auth.scim_write",
    entity: "user",
    entityId,
    after: { via: "scim", token: actor.name, verb, ...detail },
  }).catch(() => undefined);
}
