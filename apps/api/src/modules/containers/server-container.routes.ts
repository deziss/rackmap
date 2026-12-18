import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { ContainerScanInput } from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { AppError } from "../../lib/errors.js";
import {
  containerErrorToHttp,
  getServerContainerInventory,
  listContainerChanges,
  scanContainers,
} from "../../services/containers/collect.service.js";

const idParamSchema = z.object({ id: z.coerce.number().int().positive() });
const changesQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

/** Host-facing scan errors map to 404/409/502/503/504 like the patch routes. */
function hostFailure(c: Context, err: unknown) {
  if (err instanceof AppError) throw err;
  const { status, code, message } = containerErrorToHttp(err);
  return c.json({ error: { code, message } }, status);
}

/**
 * Mounted at /api/v1/servers (/:id/containers…).
 *
 * The scan is the one mutation in this feature — it runs the fixed READ-ONLY
 * probe over SSH and refreshes the stored snapshot — so it needs
 * container:manage and is audited; the reads are container:read. The feature
 * is not license-gated (see the reasoning at the top of collect.service.ts).
 */
export const serverContainerRoutes = new Hono()
  // GET /servers/:id/containers — the stored snapshot, null when never scanned
  .get(
    "/:id/containers",
    requireSession,
    requirePermission({ container: ["read"] }),
    zValidator("param", idParamSchema),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await getServerContainerInventory(id));
    },
  )

  // GET /servers/:id/containers/changes — the bounded change log for this box
  .get(
    "/:id/containers/changes",
    requireSession,
    requirePermission({ container: ["read"] }),
    zValidator("param", idParamSchema),
    zValidator("query", changesQuery),
    async (c) => {
      const { id } = c.req.valid("param");
      const { limit } = c.req.valid("query");
      return c.json(await listContainerChanges(id, limit));
    },
  )

  // POST /servers/:id/containers/scan — "discover containers now"
  .post(
    "/:id/containers/scan",
    requireSession,
    requirePermission({ container: ["manage"] }),
    zValidator("param", idParamSchema),
    zValidator("json", ContainerScanInput),
    async (c) => {
      const { id } = c.req.valid("param");
      try {
        const sshPass = c.req.header("x-ssh-password") || undefined;
        const inventory = await scanContainers(id, { overridePassword: sshPass });
        await writeAuditDirect({
          ctx: getAuditCtx(c),
          category: "data",
          action: "server.container_scan",
          entity: "server",
          entityId: String(id),
          after: {
            containerCount: inventory.containerCount,
            runningCount: inventory.runningCount,
            runtimes: inventory.runtimes,
            reason: inventory.reason,
          },
        });
        return c.json(inventory);
      } catch (err) {
        return hostFailure(c, err);
      }
    },
  );
