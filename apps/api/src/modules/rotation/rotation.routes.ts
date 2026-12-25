/**
 * T1-2 credential rotation — HTTP surface.
 *
 * Every guarded route does the same three things in the same order:
 *   1. `requireSession`, then `requirePermission` — the RBAC decision.
 *   2. `assertFeatureEnabled("credential_rotation")` on routes that WRITE.
 *      Reads are deliberately NOT licence-gated, matching the repo's other ops
 *      features: somebody who downgrades must still be able to SEE what is
 *      scheduled before they turn it off.
 *   3. Exactly one audit row per state change, carrying FINGERPRINTS only. This
 *      file never touches a private key or a password — the engine holds those,
 *      which is what lets the audit trail be trusted as non-sensitive.
 *
 * Permission split: `rotation.read` (see), `rotation.rotate` (act on a host),
 * `rotation.manage` (create/edit/delete the POLICIES). The last one is admin-only
 * for the same reason `runbook:create` is: weakening a schedule is how rotation
 * gets silently disabled.
 */

import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { Prisma } from "@prisma/client";

import {
  ChangeRotationPasswordSchema,
  ListRotationHistoryQuerySchema,
  ListRotationPoliciesQuerySchema,
  RemoveRotationKeySchema,
  RotateNowSchema,
  RotationPolicyViewSchema,
  RotationServerStatusSchema,
  UpdateRotationPolicySchema,
  UpsertRotationPolicySchema,
  validateCronSchedule,
  type RotationPolicyView,
  type RotationServerStatus,
} from "@inv/shared";

import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAudit, writeAuditDirect } from "../../lib/audit.js";
import { activeTenantId, tenantWhere } from "../../lib/tenant.js";
import { AppError, validationError } from "../../lib/errors.js";
import { assertFeatureEnabled } from "../../services/license.service.js";
import {
  RotationError,
  changeServerPasswordNow,
  computeNextRunAt,
  listHistory,
  removeRotationKeyNow,
  runRotation,
  sweepExpiredKeys,
  toPolicyView,
} from "../../services/rotation.service.js";

const idParam = z.object({ id: z.coerce.number().int().positive() });
const keyParam = z.object({
  id: z.coerce.number().int().positive(),
  keyId: z.coerce.number().int().positive(),
});

/** Operator-supplied justification; the audit row has no dedicated column. */
const REASON_KEY = "reason";

/**
 * Engine errors → HTTP.
 *
 * Deliberate: A FAILED ROTATION IS NOT AN HTTP ERROR. "The host was unreachable"
 * comes back as 200 with `ok:false` and a human-readable `error`, because the run
 * was recorded, the audit trail has it, and the UI shows it in a banner. Only
 * client-side problems (unknown policy, stale version, bad input) are 4xx.
 */
function throwRotation(err: unknown, fallback: string): never {
  if (err instanceof RotationError) {
    switch (err.code) {
      case "NOT_FOUND":
        throw new AppError("NOT_FOUND", err.message, 404);
      case "PRECONDITION_FAILED":
        throw new AppError("PRECONDITION_FAILED", err.message, 412);
      case "INVALID":
        throw validationError(err.message);
      case "CONFLICT":
      case "HOST_UNREACHABLE":
        // 409: the request was fine, the HOST refused. Retryable after fixing the
        // host, and distinct from a 500 that would blame RackMap.
        throw new AppError("CONFLICT", err.message, 409);
    }
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    throw new AppError("CONFLICT", "This host already has a rotation policy. Edit the existing one instead.", 409);
  }
  console.error(`[rotation] ${fallback}:`, err);
  throw new AppError("INTERNAL", "Internal server error", 500);
}

export const rotationRoutes = new Hono();

const readGuard = requirePermission({ rotation: ["read"] });
const rotateGuard = requirePermission({ rotation: ["rotate"] });
const manageGuard = requirePermission({ rotation: ["manage"] });

rotationRoutes.use("*", requireSession);

/**
 * GET /rotation/policies — host-centric list.
 *
 * The operator's question is "which of my hosts are NOT rotated", so the query
 * runs against Server and attaches the policy, not the other way round. Hosts
 * without a policy count towards `total` but not `items`; `unmanagedCount` gives
 * the list page its headline number without a second request.
 */
rotationRoutes.get(
  "/policies",
  readGuard,
  zValidator("query", ListRotationPoliciesQuerySchema),
  async (c) => {
    const q = c.req.valid("query");
    // T4-MSP: this list runs against Server, so it scopes against Server. Every
    // other list in the product gets this from `tenantWhere`; rotation shipped
    // without it, which let one tenant enumerate (and then target) every other
    // tenant's hosts.
    const where: Prisma.ServerWhereInput = { deletedAt: null, ...(await tenantWhere(c)) };
    if (q.search) {
      where.OR = [
        { hostname: { contains: q.search, mode: "insensitive" } },
        { ip: { contains: q.search, mode: "insensitive" } },
      ];
    }
    const tagNames = (q.tags ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tagNames.length > 0) {
      // "carries ALL of them": one `some` per tag, so a host with only one of two
      // requested tags does not match.
      where.AND = tagNames.map((name) => ({ tags: { some: { tag: { name } } } }));
    }
    if (q.policyType || q.enabled !== undefined) {
      where.rotationPolicy = {
        ...(q.policyType ? { policyType: q.policyType } : {}),
        ...(q.enabled !== undefined ? { enabled: q.enabled } : {}),
      };
    }

    const [servers, total, unmanagedCount] = await Promise.all([
      prisma.server.findMany({
        where,
        orderBy: { hostname: "asc" },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: { id: true, rotationPolicy: { select: { id: true } } },
      }),
      prisma.server.count({ where }),
      prisma.server.count({ where: { ...where, rotationPolicy: null } }),
    ]);

    // Views are built through the service: the derivation (active credential,
    // grace state, upcoming runs) lives next to the schema that describes it.
    const items: RotationPolicyView[] = [];
    for (const server of servers) {
      if (!server.rotationPolicy) continue;
      const view = await toPolicyView(server.rotationPolicy.id);
      if (view) items.push(view);
    }

    return c.json({ items, total, page: q.page, pageSize: q.pageSize, unmanagedCount });
  },
);

/**
 * GET /rotation/servers — picker list, hosts with and without a policy.
 * `hasStoredPassword` reports PRESENCE only; the secret is never read here.
 */
rotationRoutes.get("/servers", readGuard, async (c) => {
  const search = c.req.query("search");
  const where: Prisma.ServerWhereInput = { deletedAt: null, ...(await tenantWhere(c)) };
  if (search) {
    where.OR = [
      { hostname: { contains: search, mode: "insensitive" } },
      { ip: { contains: search, mode: "insensitive" } },
    ];
  }
  const now = new Date();
  const servers = await prisma.server.findMany({
    where,
    orderBy: { hostname: "asc" },
    take: 500,
    select: {
      id: true,
      hostname: true,
      ip: true,
      osType: true,
      sshPort: true,
      username: true,
      passwordEnc: true,
      tags: { select: { tag: { select: { name: true } } } },
      rotationPolicy: {
        select: {
          id: true,
          policyType: true,
          enabled: true,
          lastRotatedAt: true,
          nextRunAt: true,
          lastStatus: true,
          lastError: true,
          keys: {
            where: {
              OR: [{ status: "current" }, { status: "previous", graceExpiresAt: { gt: now } }],
            },
            select: { status: true, fingerprint: true },
          },
        },
      },
      rotatedPasswords: {
        where: { status: { in: ["current", "previous"] } },
        orderBy: { revision: "desc" },
        take: 2,
        select: { status: true, fingerprint: true },
      },
    },
  });

  const items: RotationServerStatus[] = servers.map((s) => {
    const p = s.rotationPolicy;
    const isPassword = p?.policyType === "vault_password";
    const activeFingerprint = isPassword
      ? (s.rotatedPasswords.find((r) => r.status === "current")?.fingerprint ?? null)
      : (p?.keys.find((k) => k.status === "current")?.fingerprint ?? null);
    const gracePending = isPassword
      ? s.rotatedPasswords.some((r) => r.status === "previous")
      : Boolean(p?.keys.some((k) => k.status === "previous"));
    return RotationServerStatusSchema.parse({
      serverId: s.id,
      hostname: s.hostname,
      address: s.ip,
      os: s.osType ?? "linux",
      sshPort: s.sshPort,
      user: s.username,
      tags: s.tags.map((t) => t.tag.name),
      hasStoredPassword: Boolean(s.passwordEnc),
      hasPolicy: Boolean(p),
      policyId: p?.id ?? null,
      policyType: isPassword ? "vault_password" : p ? "deploy_keypair" : null,
      enabled: p?.enabled ?? null,
      lastRotatedAt: p?.lastRotatedAt ? p.lastRotatedAt.toISOString() : null,
      nextRunAt: p?.nextRunAt ? p.nextRunAt.toISOString() : null,
      lastStatus: (p?.lastStatus as RotationServerStatus["lastStatus"]) ?? null,
      lastError: p?.lastError ?? null,
      activeFingerprint,
      gracePending,
    });
  });

  return c.json({ items });
});

rotationRoutes.get("/policies/:id", readGuard, zValidator("param", idParam), async (c) => {
  const { id } = c.req.valid("param");
  const view = await toPolicyView(id);
  if (!view) throw new AppError("NOT_FOUND", `Rotation policy ${id} does not exist.`, 404);
  return c.json(RotationPolicyViewSchema.parse(view));
});

/** GET /rotation/policies/:id/history — keys and passwords, newest first. */
rotationRoutes.get(
  "/policies/:id/history",
  readGuard,
  zValidator("param", idParam),
  zValidator("query", ListRotationHistoryQuerySchema),
  async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await listHistory(id, c.req.valid("query")));
  },
);

/** POST /rotation/policies — one policy per host (a unique index enforces it). */
rotationRoutes.post("/policies", manageGuard, zValidator("json", UpsertRotationPolicySchema), async (c) => {
  await assertFeatureEnabled("credential_rotation");
  const body = c.req.valid("json");

  const server = await prisma.server.findFirst({
    where: { id: body.serverId, ...(await tenantWhere(c)) },
    select: { id: true, hostname: true, deletedAt: true, tenantId: true },
  });
  if (!server || server.deletedAt) {
    throw new AppError("NOT_FOUND", `Server ${body.serverId} does not exist.`, 404);
  }
  const cron = validateCronSchedule(body.scheduleCron);
  if (!cron.ok) {
    throw validationError(`scheduleCron is not a valid schedule: ${cron.error}`);
  }

  let created;
  try {
    created = await prisma.rotationPolicy.create({
      data: {
        // Stamped from the host, never from the request: the policy belongs to
        // whichever tenant owns the server it covers (the column defaults to 1,
        // so omitting it silently filed every tenant's policy under tenant 1).
        tenantId: server.tenantId,
        serverId: body.serverId,
        policyType: body.policyType,
        scheduleCron: body.scheduleCron,
        timezone: body.timezone,
        enabled: body.enabled,
        graceMinutes: body.graceMinutes,
        retention: body.retention,
        retentionCount: body.retentionCount,
        retentionDays: body.retentionDays,
        authorizedKeysPath: body.authorizedKeysPath,
        sshPort: body.sshPort ?? null,
        // Computed once here and afterwards only by the engine or PATCH, so
        // "next run" means exactly one thing everywhere in the product.
        nextRunAt: body.enabled ? computeNextRunAt(body.scheduleCron, body.timezone) : null,
      },
    });
  } catch (err) {
    throwRotation(err, "create rotation policy");
  }

  // Audited AFTER the insert rather than in the same statement: the row's id comes
  // from a sequence, so it cannot be known in advance. This matches the api-keys
  // create path, and the residual gap (policy exists, audit write failed) is a
  // crash-level event rather than a normal error.
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "security",
    // Literal rather than an enum lookup: AUDIT_ACTIONS is a flat tuple of string
    // literals, so a typo here is a type error.
    action: "rotation.policy_create",
    entity: "rotationPolicy",
    entityId: String(created.id),
    after: { ...publicPolicyFields(created), [REASON_KEY]: body.reason ?? null },
  });

  const view = await toPolicyView(created.id);
  if (!view) throw new AppError("INTERNAL", "Internal server error", 500);
  return c.json(view, 201);
});

/**
 * PATCH /rotation/policies/:id — optimistic concurrency, enforced by the schema.
 *
 * A rotation policy is exactly the row two admins should not edit blind: an old
 * browser tab must not silently re-enable a schedule somebody just turned off.
 */
rotationRoutes.patch(
  "/policies/:id",
  manageGuard,
  zValidator("param", idParam),
  zValidator("json", UpdateRotationPolicySchema),
  async (c) => {
    await assertFeatureEnabled("credential_rotation");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");

    const existing = await prisma.rotationPolicy.findUnique({
      where: { id },
      select: { id: true, version: true, scheduleCron: true, timezone: true, enabled: true },
    });
    if (!existing) throw new AppError("NOT_FOUND", `Rotation policy ${id} does not exist.`, 404);

    const scheduleCron = body.scheduleCron ?? existing.scheduleCron;
    const timezone = body.timezone ?? existing.timezone;
    const enabled = body.enabled ?? existing.enabled;
    const cron = validateCronSchedule(scheduleCron);
    if (!cron.ok) {
      throw validationError(`scheduleCron is not a valid schedule: ${cron.error}`);
    }

    const updated = await prisma.rotationPolicy.updateMany({
      where: { id, version: body.expectedVersion },
      data: {
        ...(body.policyType !== undefined ? { policyType: body.policyType } : {}),
        ...(body.scheduleCron !== undefined ? { scheduleCron: body.scheduleCron } : {}),
        ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.graceMinutes !== undefined ? { graceMinutes: body.graceMinutes } : {}),
        ...(body.retention !== undefined ? { retention: body.retention } : {}),
        ...(body.retentionCount !== undefined ? { retentionCount: body.retentionCount } : {}),
        ...(body.retentionDays !== undefined ? { retentionDays: body.retentionDays } : {}),
        ...(body.authorizedKeysPath !== undefined ? { authorizedKeysPath: body.authorizedKeysPath } : {}),
        ...(body.sshPort !== undefined ? { sshPort: body.sshPort } : {}),
        // Whenever the timetable or the switch moved, re-derive `nextRunAt`.
        // Re-enabling must not fire immediately just because a stale timestamp is
        // still sitting there, and a disabled policy has no next run at all.
        ...(body.scheduleCron !== undefined || body.timezone !== undefined || body.enabled !== undefined
          ? { nextRunAt: enabled ? computeNextRunAt(scheduleCron, timezone) : null }
          : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new AppError(
        "PRECONDITION_FAILED",
        `This policy changed since you loaded it (expected version ${body.expectedVersion}, now ${existing.version}). Reload and try again.`,
        412,
      );
    }

    const fresh = await prisma.rotationPolicy.findUnique({ where: { id } });
    if (!fresh) throw new AppError("NOT_FOUND", `Rotation policy ${id} does not exist.`, 404);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "rotation.policy_update",
      entity: "rotationPolicy",
      entityId: String(id),
      before: { scheduleCron: existing.scheduleCron, enabled: existing.enabled, version: existing.version },
      after: { ...publicPolicyFields(fresh), [REASON_KEY]: body.reason },
    });

    const view = await toPolicyView(id);
    if (!view) throw new AppError("NOT_FOUND", `Rotation policy ${id} does not exist.`, 404);
    return c.json(view);
  },
);

/**
 * DELETE /rotation/policies/:id — stops rotation.
 *
 * THE HOST IS NOT TOUCHED: keys already installed stay installed. That is the
 * safe direction (deleting a policy that installed a key must not cut somebody's
 * access), and the audit row says so explicitly so a reviewer sees the asymmetry.
 */
rotationRoutes.delete("/policies/:id", manageGuard, zValidator("param", idParam), async (c) => {
  await assertFeatureEnabled("credential_rotation");
  const { id } = c.req.valid("param");
  const reason = c.req.query("reason");
  if (reason && (reason.length < 3 || reason.length > 300)) {
    throw validationError("reason must be between 3 and 300 characters.");
  }

  const existing = await prisma.rotationPolicy.findUnique({
    where: { id },
    select: {
      id: true,
      serverId: true,
      policyType: true,
      scheduleCron: true,
      enabled: true,
      keys: { where: { status: "current" }, select: { fingerprint: true }, take: 1 },
    },
  });
  if (!existing) throw new AppError("NOT_FOUND", `Rotation policy ${id} does not exist.`, 404);

  try {
    // Array-form transaction: `writeAudit` returns a Prisma operation, so the
    // delete and its audit row commit together and the trail cannot describe a
    // policy that is still there.
    await prisma.$transaction([
      prisma.rotationPolicy.delete({ where: { id } }),
      writeAudit({
        ctx: getAuditCtx(c),
        category: "security",
        action: "rotation.policy_delete",
        entity: "rotationPolicy",
        entityId: String(id),
        before: {
          serverId: existing.serverId,
          policyType: existing.policyType,
          scheduleCron: existing.scheduleCron,
          enabled: existing.enabled,
          activeFingerprint: existing.keys[0]?.fingerprint ?? null,
          [REASON_KEY]: reason ?? null,
        },
        after: {
          deleted: true,
          [REASON_KEY]:
            reason ?? "Policy deleted. Keys already installed on the host were deliberately left in place.",
        },
      }),
    ]);
  } catch (err) {
    throwRotation(err, "delete rotation policy");
  }
  return c.json({ deleted: true, id, serverId: existing.serverId, hostUntouched: true });
});

/**
 * POST /rotation/policies/:id/run — rotate now.
 *
 * `rotate`, not `manage`: an operator must be able to fix a host whose credential
 * is about to expire. An empty body is accepted — a pressed button means "now".
 */
rotationRoutes.post(
  "/policies/:id/run",
  rotateGuard,
  zValidator("param", idParam),
  zValidator("json", RotateNowSchema.partial().optional()),
  async (c) => {
    await assertFeatureEnabled("credential_rotation");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};

    let result;
    try {
      result = await runRotation({
        policyId: id,
        source: "manual",
        // A manual call means "now" (the schema's own default is `true`); the
        // scheduler passes false so a duplicated tick can never rotate twice.
        force: body.force ?? true,
        reason: body.reason,
        expectedVersion: body.expectedVersion,
        keyType: body.keyType,
        targetUser: body.targetUser,
        passwordLength: body.passwordLength,
        passwordRequireSymbols: body.passwordRequireSymbols,
        updateStoredPassword: body.updateStoredPassword,
      });
    } catch (err) {
      throwRotation(err, "run rotation");
    }

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "rotation.run",
      entity: "rotationPolicy",
      entityId: String(id),
      after: {
        ok: result.ok,
        source: result.source,
        policyType: result.policyType,
        revision: result.revision,
        fingerprint: result.fingerprint,
        supersededFingerprint: result.supersededFingerprint,
        removedFingerprint: result.removedFingerprint,
        sshPort: result.sshPort,
        previousSshPort: result.previousSshPort,
        [REASON_KEY]: body.reason ?? null,
        error: result.error ?? null,
      },
    });
    return c.json(result);
  },
);

/**
 * POST /rotation/policies/:id/sweep — remove keys whose grace elapsed, without
 * rotating. A monthly policy with a 24-hour grace would otherwise leave an
 * expired key in authorized_keys for a month.
 */
rotationRoutes.post("/policies/:id/sweep", rotateGuard, zValidator("param", idParam), async (c) => {
  await assertFeatureEnabled("credential_rotation");
  const { id } = c.req.valid("param");

  let result;
  try {
    result = await sweepExpiredKeys(id);
  } catch (err) {
    throwRotation(err, "sweep expired rotation keys");
  }
  if (result.removedFingerprint) {
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "rotation.key_expired",
      entity: "rotationPolicy",
      entityId: String(id),
      after: {
        fingerprint: result.removedFingerprint,
        serverId: result.serverId,
        note: "grace window elapsed",
      },
    });
  }
  return c.json(result);
});

/**
 * POST /rotation/policies/:id/keys/:keyId/remove — revoke one key.
 *
 * `manage`, because removing a key that may still be in use is the one destructive
 * action here. The engine re-reads authorized_keys, requires the hash to still
 * match, matches the line on exact key material, refuses to empty the file, and
 * leaves the DB row untouched when the host side failed.
 */
rotationRoutes.post(
  "/policies/:id/keys/:keyId/remove",
  manageGuard,
  zValidator("param", keyParam),
  zValidator("json", RemoveRotationKeySchema.partial().optional()),
  async (c) => {
    await assertFeatureEnabled("credential_rotation");
    const { id, keyId } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};

    let outcome;
    try {
      outcome = await removeRotationKeyNow({
        policyId: id,
        keyId,
        removeAuthorizedKeyLine: body.removeAuthorizedKeyLine ?? true,
      });
    } catch (err) {
      throwRotation(err, "remove rotation key");
    }

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "rotation.key_removed",
      entity: "rotationKey",
      entityId: String(keyId),
      before: { fingerprint: outcome.fingerprint, status: outcome.statusBefore },
      after: { status: "void", removedFromHost: outcome.removedFromHost },
    });
    return c.json(outcome);
  },
);

/**
 * POST /rotation/servers/:id/password — change a host password now.
 *
 * Works without a policy, which is what makes "rotate this one host, its password
 * leaked" possible from the server page. The engine APPLIES, VERIFIES a real login
 * with the new secret, and only then stores it; a failed verification restores the
 * previous password.
 */
rotationRoutes.post(
  "/servers/:id/password",
  rotateGuard,
  zValidator("param", idParam),
  zValidator("json", ChangeRotationPasswordSchema),
  async (c) => {
    await assertFeatureEnabled("credential_rotation");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");

    let result;
    try {
      result = await changeServerPasswordNow({
        serverId: id,
        passwordLength: body.passwordLength,
        requireSymbols: body.requireSymbols,
        updateStoredPassword: body.updateStoredPassword,
      });
    } catch (err) {
      throwRotation(err, "change host password");
    }

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "rotation.run",
      entity: "server",
      entityId: String(id),
      after: {
        ok: result.ok,
        policyType: "vault_password",
        source: result.source,
        revision: result.revision,
        fingerprint: result.fingerprint,
        supersededFingerprint: result.supersededFingerprint,
        updateStoredPassword: body.updateStoredPassword,
        [REASON_KEY]: body.reason,
        error: result.error ?? null,
      },
    });
    return c.json(result);
  },
);

// ── helpers ────────────────────────────────────────────────────────────────

/** Fields of a policy that are safe to store in the audit trail. */
function publicPolicyFields(row: {
  id: number;
  serverId: number;
  policyType: string;
  scheduleCron: string;
  timezone: string;
  enabled: boolean;
  graceMinutes: number;
  retention: string;
  retentionCount: number;
  retentionDays: number;
  authorizedKeysPath: string;
  sshPort: number | null;
  version: number;
}): Record<string, unknown> {
  return {
    id: row.id,
    serverId: row.serverId,
    policyType: row.policyType,
    scheduleCron: row.scheduleCron,
    timezone: row.timezone,
    enabled: row.enabled,
    graceMinutes: row.graceMinutes,
    retention: row.retention,
    retentionCount: row.retentionCount,
    retentionDays: row.retentionDays,
    authorizedKeysPath: row.authorizedKeysPath,
    sshPort: row.sshPort,
    version: row.version,
  };
}
