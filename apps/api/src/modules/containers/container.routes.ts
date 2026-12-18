import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { ContainerListQuery } from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import {
  getContainerSummary,
  listContainerChanges,
  listContainersFleet,
  queueContainerScans,
  resolveContainerScanTargets,
} from "../../services/containers/collect.service.js";

const fleetScanInput = z.object({ serverIds: z.array(z.number().int().positive()).max(5000).optional() });
const changeQuery = z.object({ serverId: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) });

/**
 * Mounted at /api/v1/containers (fleet view).
 *
 * The one question this view exists to answer runs both directions:
 * "everything on this box" (the per-server tab) and "which boxes run this
 * image / this project" (the fleet list below, filterable by server, image,
 * state, runtime, restarts and compose project). Ungated by license — see the
 * reasoning at the top of collect.service.ts.
 */
export const containerRoutes = new Hono()
  // GET /containers — every stored container row across non-deleted servers
  .get(
    "/",
    requireSession,
    requirePermission({ container: ["read"] }),
    zValidator("query", ContainerListQuery),
    async (c) => c.json(await listContainersFleet(c.req.valid("query"))),
  )

  // GET /containers/summary — tiles: scanned vs never-scanned, running, unhealthy, restart-flagged
  .get("/summary", requireSession, requirePermission({ container: ["read"] }), async (c) => c.json(await getContainerSummary()))

  // GET /containers/changes — fleet change feed (added/removed/restarted)
  .get(
    "/changes",
    requireSession,
    requirePermission({ container: ["read"] }),
    zValidator("query", changeQuery),
    async (c) => {
      const { serverId, limit } = c.req.valid("query");
      return c.json(await listContainerChanges(serverId, limit));
    },
  )

  // POST /containers/scan — queue background scans (all servers, or `serverIds`)
  .post(
    "/scan",
    requireSession,
    requirePermission({ container: ["manage"] }),
    zValidator("json", fleetScanInput),
    async (c) => {
      const input = c.req.valid("json");
      const ids = await resolveContainerScanTargets(input.serverIds);
      const queued = queueContainerScans(ids);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "data",
        action: "server.container_scan",
        entity: "server",
        after: { scope: input.serverIds ? "selected" : "fleet", servers: ids.length, queued },
      });
      return c.json({ queued }, 202);
    },
  );
