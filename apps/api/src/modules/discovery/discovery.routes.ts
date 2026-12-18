/**
 * T3-C subnet discovery routes.
 *
 *   GET    /api/v1/discovery/limits                 discovery:read     what this install will scan
 *   POST   /api/v1/discovery/scans                  discovery:scan     start a scan (rate limited)
 *   GET    /api/v1/discovery/scans                  discovery:read     history
 *   GET    /api/v1/discovery/scans/:id              discovery:read     one scan
 *   POST   /api/v1/discovery/scans/:id/cancel       discovery:scan     stop it
 *   GET    /api/v1/discovery/scans/:id/results      discovery:read     triage rows
 *   POST   /api/v1/discovery/results/promote        discovery:promote  -> unauthenticated servers
 *   POST   /api/v1/discovery/results/ignore         discovery:ignore   never surface again
 *   GET    /api/v1/discovery/ignored                discovery:read     the ignore set
 *   DELETE /api/v1/discovery/ignored/:address/:port discovery:ignore   undo one entry
 *
 * ── Why the whole family is admin-only ──────────────────────────────────────
 * The permissions (shared/src/permissions.ts) grant discovery.* to admin and no
 * one else, and this module does not offer a narrower shape. Two reasons:
 * a scan is an active, observable attack-shaped action against the customer's
 * network, and promotion writes inventory rows. "Editor can scan but not
 * promote" sounds sensible and ends with an editor generating firewall alerts
 * and half-populated inventory nobody owns. An install that wants that split
 * should add it deliberately, not inherit it.
 *
 * ── Errors ──────────────────────────────────────────────────────────────────
 * `ScanPolicyError` is this feature's only bespoke error type, and it is mapped
 * here rather than in onError so the code stays a machine-readable field the UI
 * can branch on (SCAN_TOO_LARGE gets a different message from OUTBOUND_BLOCKED).
 * Everything else uses the shared AppError helpers.
 */
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  DiscoveryIgnoreInput,
  DiscoveryPromoteInput,
  DiscoveryResultListQuery,
  DiscoveryScanCreateInput,
} from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { activeTenantId } from "../../lib/tenant.js";
import { AppError } from "../../lib/errors.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { ScanPolicyError, discoveryLimits, requestLocalCancel, startScan } from "../../services/discovery/scan.service.js";
import {
  getScan,
  ignoreResults,
  listIgnored,
  listResults,
  listScans,
  promoteResults,
  removeIgnored,
} from "../../services/discovery/promote.service.js";
import { prisma } from "../../db.js";

const idParam = z.object({ id: z.coerce.number().int().positive() });
const ignoredParam = z.object({
  address: z.string().trim().min(1).max(64),
  port: z.coerce.number().int().min(1).max(65535),
});
const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

/**
 * 6 scan starts per user per minute. The engine already refuses a second live
 * scan of the same range and caps the address count, but nothing else stops an
 * operator (or a scripted client) from starting six NEW /22s a minute across a
 * dozen subnets. Range-level policy can't see that; per-actor rate limiting can.
 */
const scanStartLimit = rateLimit({
  windowMs: 60_000,
  max: 6,
  key: (c) => `discovery-scan|${c.get("user")?.id ?? "anon"}`,
  message: "Too many discovery scans started. Wait a minute.",
});

/** Turn the feature's policy error into a status + machine-readable code. */
function policyFailure(c: Context, err: unknown) {
  if (err instanceof ScanPolicyError) {
    const status = err.code === "OUTBOUND_BLOCKED" ? 403 : err.code === "SCAN_TOO_LARGE" ? 413 : err.code === "DISABLED" ? 503 : 400;
    return c.json({ error: { code: err.code, message: err.message } }, status as 400);
  }
  if (err instanceof AppError) throw err;
  throw err;
}

export const discoveryRoutes = new Hono()
  .get("/limits", requireSession, requirePermission({ discovery: ["read"] }), (c) => c.json(discoveryLimits()))

  .post(
    "/scans",
    requireSession,
    requirePermission({ discovery: ["scan"] }),
    scanStartLimit,
    zValidator("json", DiscoveryScanCreateInput),
    async (c) => {
      const { cidr, ports, sshBannerPorts } = c.req.valid("json");
      try {
        const result = await startScan({ cidr, ports, sshBannerPorts, ctx: getAuditCtx(c), tenantId: await activeTenantId(c) });
        return c.json(result, 202);
      } catch (err) {
        return policyFailure(c, err);
      }
    },
  )

  .get("/scans", requireSession, requirePermission({ discovery: ["read"] }), zValidator("query", limitQuery), async (c) => {
    const { limit } = c.req.valid("query");
    const cursor = c.req.query("cursor");
    return c.json(await listScans(limit, cursor ? Number(cursor) : undefined, await activeTenantId(c)));
  })

  .get("/scans/:id", requireSession, requirePermission({ discovery: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await getScan(id));
  })

  // Cancel. Sets the durable DB flag first (so another worker's scan sees it),
  // then pokes the in-process registry for a prompt stop. Both, because either
  // alone is wrong: the flag alone polls at ~1s, the local poke alone breaks
  // under more than one API process.
  .post(
    "/scans/:id/cancel",
    requireSession,
    requirePermission({ discovery: ["scan"] }),
    zValidator("param", idParam),
    async (c) => {
      const { id } = c.req.valid("param");
      const scan = await prisma.discoveryScan.findUnique({ where: { id }, select: { id: true, status: true } });
      if (!scan) return c.json({ error: { code: "NOT_FOUND", message: "Discovery scan not found" } }, 404);
      if (scan.status !== "queued" && scan.status !== "running") {
        return c.json({ ok: false, status: scan.status, message: `Scan already ${scan.status}` });
      }
      await prisma.discoveryScan.update({ where: { id }, data: { cancelRequested: true } });
      const signalled = requestLocalCancel(id);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "security",
        action: "discovery.scan_cancel",
        entity: "DiscoveryScan",
        entityId: String(id),
        after: { scanId: id, signalledLocally: signalled },
      });
      return c.json({ ok: true, status: "cancelling", signalledLocally: signalled });
    },
  )

  .get(
    "/scans/:id/results",
    requireSession,
    requirePermission({ discovery: ["read"] }),
    zValidator("param", idParam),
    zValidator("query", DiscoveryResultListQuery),
    async (c) => {
      const { id } = c.req.valid("param");
      const q = c.req.valid("query");
      return c.json(
        await listResults(id, {
          limit: q.limit,
          cursor: q.cursor,
          reachableOnly: q.reachableOnly,
          promotionState: q.promotionState,
        }),
      );
    },
  )

  .post(
    "/results/promote",
    requireSession,
    requirePermission({ discovery: ["promote"] }),
    zValidator("json", DiscoveryPromoteInput),
    async (c) => {
      const result = await promoteResults(c.req.valid("json"), getAuditCtx(c), await activeTenantId(c));
      // 201 only when inventory actually grew; a batch where every result was
      // stale or already known is a 200 with the per-result reasons.
      return c.json(result, result.created.length > 0 ? 201 : 200);
    },
  )

  .post(
    "/results/ignore",
    requireSession,
    requirePermission({ discovery: ["ignore"] }),
    zValidator("json", DiscoveryIgnoreInput),
    async (c) => c.json(await ignoreResults(c.req.valid("json"), getAuditCtx(c), await activeTenantId(c))),
  )

  .get("/ignored", requireSession, requirePermission({ discovery: ["read"] }), zValidator("query", limitQuery), async (c) => {
    const { limit } = c.req.valid("query");
    const cursor = c.req.query("cursor");
    return c.json(await listIgnored(limit, cursor ? Number(cursor) : undefined));
  })

  .delete(
    "/ignored/:address/:port",
    requireSession,
    requirePermission({ discovery: ["ignore"] }),
    zValidator("param", ignoredParam),
    async (c) => {
      const { address, port } = c.req.valid("param");
      return c.json(await removeIgnored(address, port, getAuditCtx(c)));
    },
  );
