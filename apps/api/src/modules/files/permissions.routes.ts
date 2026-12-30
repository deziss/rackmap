/**
 * Linux permissions of entries in a file root. Mounted under /api/v1/files:
 *
 *   GET  /r/:ident/permissions?path=&asRoot=   file:read   (+ server:sudo with asRoot)
 *   POST /r/:ident/permissions                 file:write  (+ server:sudo, see needsSudoPermission)
 *   POST /r/:ident/permissions/check           file:read + server:sudo
 *
 * Audits name the paths and the requested change; there is no content to leak.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { AccessCheckInput, FilePermissionsUpdate } from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { VfsConflictError } from "../../lib/files/types.js";
import { resolveRoot } from "../../services/files.service.js";
import { applyPermissions, checkAccess, inspectPermissions, needsSudoPermission } from "../../services/files/permissions.service.js";
import { RemoteFailureError } from "../../services/remote-exec.service.js";
import { failFiles, filesOff, isFilesEnabled, scopedTenantId } from "./shared.js";

const identV = zValidator(
  "param",
  z.object({ ident: z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug") }),
);
const inspectQuery = z.object({
  path: z.string().max(4096).default(""),
  asRoot: z.enum(["true", "false"]).default("false"),
});

const SUDO_NEEDED =
  "This change (root, ownership, setuid/setgid, attributes, SELinux or capabilities) requires the server:sudo permission";

const canSudo = (c: Context) => can(c.get("user").role, "server", "sudo");
const refuseSudo = (c: Context) => c.json({ error: { code: "FORBIDDEN", message: SUDO_NEEDED } }, 403);

function fail(c: Context, err: unknown, where: string): Response {
  if (err instanceof RemoteFailureError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
  return failFiles(c, err, where);
}

export const permissionsRoutes = new Hono().use(requireSession);

permissionsRoutes.get(
  "/r/:ident/permissions",
  requirePermission({ file: ["read"] }),
  identV,
  zValidator("query", inspectQuery),
  async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    const query = c.req.valid("query");
    const asRoot = query.asRoot === "true";
    if (asRoot && !canSudo(c)) return refuseSudo(c);
    try {
      const row = await resolveRoot(c.req.valid("param").ident, await scopedTenantId(c));
      return c.json({ permissions: await inspectPermissions(row, query.path, asRoot) });
    } catch (err) {
      return fail(c, err, "permissions");
    }
  },
);

permissionsRoutes.post(
  "/r/:ident/permissions",
  requirePermission({ file: ["write"] }),
  identV,
  zValidator("json", FilePermissionsUpdate),
  async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    const input = c.req.valid("json");
    if (needsSudoPermission(input) && !canSudo(c)) return refuseSudo(c);
    try {
      const row = await resolveRoot(c.req.valid("param").ident, await scopedTenantId(c));
      if (row.readOnly) {
        throw new VfsConflictError("This file root is read-only (409): RackMap will not write to it, with any permission.");
      }
      const audit = (outcome: Record<string, unknown>) =>
        writeAuditDirect({
          ctx: getAuditCtx(c),
          category: "security",
          action: "file.permissions",
          entity: "file_root",
          entityId: String(row.id),
          after: { ...input, ...outcome },
        });
      let results;
      try {
        results = await applyPermissions(row, input);
      } catch (err) {
        // A timeout or a dropped connection may have changed part of a tree.
        await audit({ failed: input.paths.length, error: err instanceof Error ? err.message.slice(0, 300) : "failed" });
        throw err;
      }
      const failed = results.filter((r) => !r.ok);
      await audit({ failed: failed.length, ...(failed.length ? { failures: failed.slice(0, 10) } : {}) });
      return c.json({ results }, failed.length ? 207 : 200);
    } catch (err) {
      return fail(c, err, "permissions update");
    }
  },
);

permissionsRoutes.post(
  "/r/:ident/permissions/check",
  requirePermission({ file: ["read"], server: ["sudo"] }),
  identV,
  zValidator("json", AccessCheckInput),
  async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    const input = c.req.valid("json");
    try {
      const row = await resolveRoot(c.req.valid("param").ident, await scopedTenantId(c));
      const result = await checkAccess(row, input.path, input.username);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "security",
        action: "file.access_check",
        entity: "file_root",
        entityId: String(row.id),
        after: { path: input.path, username: input.username },
      });
      return c.json({ result });
    } catch (err) {
      return fail(c, err, "access check");
    }
  },
);
