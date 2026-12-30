/**
 * T5 `files` — mount table.
 *
 *   app.route("/api/v1/files", filesRoutes)   (see app.ts)
 *
 *     /roots      → roots.routes.ts   control plane (file:manage for writes)
 *     /r/:ident   → browse.routes.ts  read plane  (file:read / file:download)
 *
 * The feature flag is checked INSIDE every handler (and in /me's
 * features.filesEnabled): with FILES_ENABLED=false every route answers 404
 * exactly like an unmounted path, so a deployment that ships without the
 * feature exposes nothing about it existing.
 *
 * Wave 2 (fm-edit, fm-ops) mounts additional sub-routers HERE, not in app.ts:
 * that keeps the single "files" API surface, its rate limits and its docs in
 * one file. See docs/files.md for the route reference.
 */
import { Hono } from "hono";
import { rootsRoutes } from "./roots.routes.js";
import { browseRoutes } from "./browse.routes.js";
import { previewRoutes } from "./preview.routes.js";
import { editRoutes } from "./edit.routes.js";
import { mutateRoutes } from "./mutate.routes.js";
import { permissionsRoutes } from "./permissions.routes.js";
import { transferRoutes } from "./transfer.routes.js";
import { jobsRoutes } from "./jobs.routes.js";
import { sftpSetupRoutes } from "./sftp-setup.routes.js";

export const filesRoutes = new Hono()
  .route("/roots", rootsRoutes)
  .route("/", browseRoutes)
  // fm-view: inline media previews (the only route that answers inline) +
  // the read-only ssh mounts/block-device view of a server (docs/files.md).
  .route("/", previewRoutes)
  // fm-edit: text editing over CAS + the local version store (docs/files.md §12).
  .route("/", editRoutes)
  // fm-ops: mkdir/rename/copy/move/delete/batch/upload/compress/extract and the
  // streamed `download?as=` archive plane (docs/files.md). browse.routes.ts
  // imports its archiveDownloadResponse helper for the `?as=` case, so the
  // ordering here only affects the POST handlers, which browse has none of.
  .route("/", mutateRoutes)
  // Modes, ownership, POSIX ACLs, attributes, SELinux, capabilities (docs/files.md §18).
  .route("/", permissionsRoutes)
  // fm-transfer: generated rsync/scp/rclone/aws commands + short-lived pull
  // tokens, assembled from RackMap rows only (docs/files.md "Moving files…").
  .route("/", transferRoutes)
  // fm-jobs: scheduled backup jobs (rows in FileBackupJob/FileBackupRun). Mounted
  // last: its /jobs/* paths share no prefix with the /r/:ident planes (docs/files.md §15).
  .route("/jobs", jobsRoutes)
  // Hardened SFTP setup (docs/files.md §16): provision/inspect/tear down a
  // dedicated key-only sftp account on a managed server.
  .route("/servers/:id/sftp-setup", sftpSetupRoutes);
