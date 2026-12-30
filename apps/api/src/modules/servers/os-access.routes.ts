/**
 * Groups, password ageing, login policy and permission checks on a server.
 * Mounted at /api/v1/servers next to the OS-user routes and following their
 * rules: server:osUsers for ordinary accounts and groups, server:sudo as soon
 * as a privileged one is involved (checked here on the request, and again on
 * the host), and the remote_os_users licence for writes.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  CreateOsGroupInput,
  HostAccessCheckInput,
  PasswordAgingInput,
  PermissionAuditInput,
  UpdateOsGroupInput,
} from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { vfsErrorToHttp, VfsConflictError, VfsUnavailableError } from "../../lib/files/types.js";
import { assertFeatureEnabled } from "../../services/license.service.js";
import { osUserErrorToHttp, PRIVILEGED_GRANT_MESSAGE } from "../../services/os-user.service.js";
import {
  auditPermissions,
  createOsGroup,
  deleteOsGroup,
  getLoginPolicy,
  getPasswordAging,
  listOsGroups,
  touchesPrivilegedGroup,
  updateOsGroup,
  updatePasswordAging,
} from "../../services/os-access.service.js";
import { checkHostAccess } from "../../services/files/permissions.service.js";

const id = z.coerce.number().int().positive();
const idV = zValidator("param", z.object({ id }));
const groupV = zValidator("param", z.object({ id, group: z.string().min(1).max(32) }));
const userV = zValidator("param", z.object({ id, username: z.string().min(1).max(32) }));

const OS_USERS = requirePermission({ server: ["osUsers"] });
const SUDO = requirePermission({ server: ["sudo"] });

const sshPass = (c: Context) => c.req.header("x-ssh-password") || undefined;
const canSudo = (c: Context) => can(c.get("user").role, "server", "sudo");
const refusePrivileged = (c: Context) => c.json({ error: { code: "FORBIDDEN", message: PRIVILEGED_GRANT_MESSAGE } }, 403);

function fail(c: Context, err: unknown, code: string): Response {
  if (err instanceof VfsConflictError || err instanceof VfsUnavailableError) {
    const mapped = vfsErrorToHttp(err);
    return c.json({ error: { code, message: mapped.message } }, mapped.status);
  }
  const mapped = osUserErrorToHttp(err, code);
  return c.json({ error: { code: mapped.code, message: mapped.message } }, mapped.status);
}

export const osAccessRoutes = new Hono()
  .use("/:id/os-groups", requireSession)
  .use("/:id/os-groups/*", requireSession)
  .use("/:id/os-users/*", requireSession)
  .use("/:id/access/*", requireSession)

  // GET /servers/:id/os-groups — list groups, members and which ones are root-equivalent
  .get("/:id/os-groups", OS_USERS, idV, async (c) => {
    try {
      return c.json({ groups: await listOsGroups(c.req.valid("param").id, sshPass(c)) });
    } catch (err) {
      return fail(c, err, "OS_GROUPS_ERROR");
    }
  })

  // POST /servers/:id/os-groups — create a group
  .post("/:id/os-groups", OS_USERS, idV, zValidator("json", CreateOsGroupInput), async (c) => {
    const input = c.req.valid("json");
    if (!canSudo(c) && touchesPrivilegedGroup(input.name)) return refusePrivileged(c);
    await assertFeatureEnabled("remote_os_users");
    try {
      const result = await createOsGroup(c.req.valid("param").id, input, getAuditCtx(c), sshPass(c), { allowPrivileged: canSudo(c) });
      return c.json(result, 201);
    } catch (err) {
      return fail(c, err, "OS_GROUP_CREATE_ERROR");
    }
  })

  // PATCH /servers/:id/os-groups/:group — add/remove members, rename
  .patch("/:id/os-groups/:group", OS_USERS, groupV, zValidator("json", UpdateOsGroupInput), async (c) => {
    const { id: serverId, group } = c.req.valid("param");
    const input = c.req.valid("json");
    if (!canSudo(c) && touchesPrivilegedGroup(group, input.newName)) return refusePrivileged(c);
    await assertFeatureEnabled("remote_os_users");
    try {
      return c.json(await updateOsGroup(serverId, group, input, getAuditCtx(c), sshPass(c), { allowPrivileged: canSudo(c) }));
    } catch (err) {
      return fail(c, err, "OS_GROUP_UPDATE_ERROR");
    }
  })

  // DELETE /servers/:id/os-groups/:group — delete a group
  .delete("/:id/os-groups/:group", OS_USERS, groupV, async (c) => {
    const { id: serverId, group } = c.req.valid("param");
    if (!canSudo(c) && touchesPrivilegedGroup(group)) return refusePrivileged(c);
    await assertFeatureEnabled("remote_os_users");
    try {
      return c.json(await deleteOsGroup(serverId, group, getAuditCtx(c), sshPass(c), { allowPrivileged: canSudo(c) }));
    } catch (err) {
      return fail(c, err, "OS_GROUP_DELETE_ERROR");
    }
  })

  // GET /servers/:id/os-users/:username/aging — password status and expiry (never the hash)
  .get("/:id/os-users/:username/aging", OS_USERS, userV, async (c) => {
    const { id: serverId, username } = c.req.valid("param");
    try {
      return c.json({ aging: await getPasswordAging(serverId, username, sshPass(c)) });
    } catch (err) {
      return fail(c, err, "PASSWORD_AGING_ERROR");
    }
  })

  // PATCH /servers/:id/os-users/:username/aging — chage
  .patch("/:id/os-users/:username/aging", OS_USERS, userV, zValidator("json", PasswordAgingInput), async (c) => {
    const { id: serverId, username } = c.req.valid("param");
    await assertFeatureEnabled("remote_os_users");
    try {
      return c.json(
        await updatePasswordAging(serverId, username, c.req.valid("json"), getAuditCtx(c), sshPass(c), { allowPrivileged: canSudo(c) }),
      );
    } catch (err) {
      return fail(c, err, "PASSWORD_AGING_ERROR");
    }
  })

  // GET /servers/:id/access/policy — umask, password defaults and effective sshd login rules
  .get("/:id/access/policy", OS_USERS, idV, async (c) => {
    try {
      return c.json({ policy: await getLoginPolicy(c.req.valid("param").id, sshPass(c)) });
    } catch (err) {
      return fail(c, err, "LOGIN_POLICY_ERROR");
    }
  })

  // POST /servers/:id/access/check — can this user read/write/execute this path?
  .post("/:id/access/check", SUDO, idV, zValidator("json", HostAccessCheckInput), async (c) => {
    const { id: serverId } = c.req.valid("param");
    const input = c.req.valid("json");
    try {
      const result = await checkHostAccess(serverId, input.path, input.username);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "security",
        action: "server.access_check",
        entity: "server",
        entityId: String(serverId),
        after: input,
      });
      return c.json({ result });
    } catch (err) {
      return fail(c, err, "ACCESS_CHECK_ERROR");
    }
  })

  // POST /servers/:id/access/audit — setuid, world-writable, unowned files and sensitive-file modes
  .post("/:id/access/audit", SUDO, idV, zValidator("json", PermissionAuditInput), async (c) => {
    try {
      return c.json({ audit: await auditPermissions(c.req.valid("param").id, c.req.valid("json").path, getAuditCtx(c), sshPass(c)) });
    } catch (err) {
      return fail(c, err, "PERMISSION_AUDIT_ERROR");
    }
  });
