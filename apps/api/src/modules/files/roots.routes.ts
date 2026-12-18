/**
 * T5 `files` — FileRoot control plane. Mounted (via files.routes.ts) at
 * /api/v1/files/roots:
 *
 *   GET    /            file:read     list roots (kind-conditional config, static capabilities)
 *   GET    /defaults    file:manage   local allow-dirs + s3 configs + ssh servers for the form
 *   POST   /            file:manage   create (audited; allow-list + relation checks)
 *   GET    /:idOrSlug   file:read     one root (404 across tenants)
 *   PATCH  /:idOrSlug   file:manage   update (kind immutable; audited)
 *   DELETE /:idOrSlug   file:manage   delete (audited; orphan rows of wave 2 are its own problem)
 *   POST   /:idOrSlug/probe file:manage  live-listing test; stores ok|error + safe message
 *
 * Why browse routes cannot list roots: they don't — a user with file:read may
 * only see enabled roots, so browse resolves ids on its own and a disabled
 * root 403s with "disabled", while a foreign-tenant root 404s. The picker
 * endpoint (GET /) is what the /files page calls first.
 */
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { failFiles, isFilesEnabled, filesOff, scopedTenantId } from "./shared.js";
import {
  createFileRoot,
  deleteFileRoot,
  getFileRoot,
  listFileRoots,
  listS3ConfigsLite,
  listSshServersLite,
  probeFileRoot,
  resolveRoot,
  updateFileRoot,
  fileRootInputSchema,
  fileRootPatchSchema,
} from "../../services/files.service.js";
import { listAllowDirs } from "../../lib/files/paths.js";
import { env } from "../../env.js";
import { AppError } from "../../lib/errors.js";
import { getAuditCtx } from "../../lib/audit.js";

/** Id-or-slug param shared by the detail routes. */
const identZ = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/, "id or slug");

export const rootsRoutes = new Hono()
  .use(requireSession)

  .get("/", requirePermission({ file: ["read"] }), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      return c.json({ roots: await listFileRoots(await scopedTenantId(c)) });
    } catch (err) {
      return failFiles(c, err, "roots list");
    }
  })

  // Form inputs. The whole endpoint is manage-only: the allow-dirs list, the
  // bucket/prefix inventory and the server+password-state grid are all
  // infrastructure shape that a plain browser has no reason to enumerate.
  .get("/defaults", requirePermission({ file: ["manage"] }), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      return c.json({
        allowDirs: listAllowDirs(env.FILES_ROOT_ALLOW_DIRS.split(",").map((s) => s.trim()).filter(Boolean)),
        s3Configs: await listS3ConfigsLite(),
        sshServers: await listSshServersLite(tenantId),
        defaults: { readOnly: true, enabled: true },
      });
    } catch (err) {
      return failFiles(c, err, "roots defaults");
    }
  })

  .post("/", requirePermission({ file: ["manage"] }), zValidator("json", fileRootInputSchema), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      return c.json(await createFileRoot(c.req.valid("json"), getAuditCtx(c), await scopedTenantId(c)), 201);
    } catch (err) {
      return failFiles(c, err, "roots create");
    }
  })

  .get("/:ident", requirePermission({ file: ["read"] }), zValidator("param", z.object({ ident: identZ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const { ident } = c.req.valid("param");
      // Numeric ids go through the tenant-scoped detail fetch; slugs through resolveRoot.
      if (/^\d+$/.test(ident)) {
        if (Number(ident) > 2 ** 31 - 1) throw new AppError("VALIDATION_ERROR", "id out of range", 400);
        return c.json(await getFileRoot(Number(ident), tenantId));
      }
      const row = await resolveRoot(ident, tenantId);
      return c.json(await getFileRoot(row.id, tenantId));
    } catch (err) {
      return failFiles(c, err, "roots get");
    }
  })

  .patch("/:ident", requirePermission({ file: ["manage"] }), zValidator("param", z.object({ ident: identZ })), zValidator("json", fileRootPatchSchema), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const row = await resolveRoot(c.req.valid("param").ident, tenantId);
      return c.json(await updateFileRoot(row.id, c.req.valid("json"), getAuditCtx(c), tenantId));
    } catch (err) {
      return failFiles(c, err, "roots update");
    }
  })

  .delete("/:ident", requirePermission({ file: ["manage"] }), zValidator("param", z.object({ ident: identZ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const row = await resolveRoot(c.req.valid("param").ident, tenantId);
      await deleteFileRoot(row.id, getAuditCtx(c), tenantId);
      return c.json({ ok: true });
    } catch (err) {
      return failFiles(c, err, "roots delete");
    }
  })

  // Probe: a live one-page listing through the real adapter. manage-only — it
  // is an active connection attempt against someone's host or bucket, and its
  // result rewrites the row's status fields. Audited inside probeFileRoot.
  .post("/:ident/probe", requirePermission({ file: ["manage"] }), zValidator("param", z.object({ ident: identZ })), async (c) => {
    if (!isFilesEnabled()) return filesOff(c);
    try {
      const tenantId = await scopedTenantId(c);
      const row = await resolveRoot(c.req.valid("param").ident, tenantId);
      const result = await probeFileRoot(row, getAuditCtx(c));
      return c.json({ ...result, root: await getFileRoot(row.id, tenantId) });
    } catch (err) {
      return failFiles(c, err, "roots probe");
    }
  });
