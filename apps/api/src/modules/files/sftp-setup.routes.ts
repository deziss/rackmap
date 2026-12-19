/**
 * T5 `files` — hardened SFTP setup plane. Mounted (via files.routes.ts) at
 * /api/v1/files/servers/:id/sftp-setup:
 *
 *   POST   /          file:manage + server:update   provision the account,
 *                                                 verify with a real sftp
 *                                                 login, auto-create the root
 *   GET    /          file:read                     status of a past setup
 *   DELETE /          file:manage + server:update   tear the setup down
 *
 * Why server:update on top of file.manage: provisioning rewrites sshd state
 * on the host (drop-in + reload) — strictly a server change wearing a Files
 * UI. Both permission gates must agree, never one alone. The optional
 * x-ssh-password header carries a sudo password when the vault is locked,
 * exactly like the OS-user routes.
 */
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { isFilesEnabled, filesOff } from "./shared.js";
import {
  provisionSftpAccess,
  getSftpAccess,
  revokeSftpAccess,
  sftpSetupInputSchema,
  sftpSetupErrorToHttp,
} from "../../services/files/sftp-setup.service.js";
import { getAuditCtx } from "../../lib/audit.js";

const idParamSchema = z.object({ id: z.coerce.number().int().positive() });

function sshPassword(c: { req: { header(name: string): string | undefined } }): string | undefined {
  return c.req.header("x-ssh-password") || undefined;
}

/** Service errors that don't ride failFiles (they carry their own HTTP shape). */
function failSetup(c: import("hono").Context, err: unknown): Response {
  const mapped = sftpSetupErrorToHttp(err);
  return c.json({ error: { code: mapped.code, message: mapped.message } }, mapped.status as 400);
}

export const sftpSetupRoutes = new Hono()
  .use(requireSession)

  .get(
    "/",
    requirePermission({ file: ["read"] }),
    zValidator("param", idParamSchema),
    async (c) => {
      if (!isFilesEnabled()) return filesOff(c);
      const { id } = c.req.valid("param");
      try {
        return c.json(await getSftpAccess(id));
      } catch (err) {
        return failSetup(c, err);
      }
    },
  )

  .post(
    "/",
    requirePermission({ file: ["manage"], server: ["update"] }),
    zValidator("param", idParamSchema),
    zValidator("json", sftpSetupInputSchema),
    async (c) => {
      if (!isFilesEnabled()) return filesOff(c);
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      try {
        return c.json(await provisionSftpAccess(id, body, getAuditCtx(c), sshPassword(c)));
      } catch (err) {
        return failSetup(c, err);
      }
    },
  )

  .delete(
    "/",
    requirePermission({ file: ["manage"], server: ["update"] }),
    zValidator("param", idParamSchema),
    async (c) => {
      if (!isFilesEnabled()) return filesOff(c);
      const { id } = c.req.valid("param");
      const deleteAccount = c.req.query("deleteAccount") === "true";
      try {
        return c.json(await revokeSftpAccess(id, getAuditCtx(c), { deleteAccount, sshPasswordOverride: sshPassword(c) }));
      } catch (err) {
        return failSetup(c, err);
      }
    },
  );
