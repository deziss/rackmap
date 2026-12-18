/**
 * Forecast API — mounted at /api/v1/forecasts (T2-7).
 *
 * Read paths are plain RBAC (`forecast:read`). The one mutating path follows the
 * repo convention exactly: requirePermission + zValidator + audit write, with the
 * audit payload carrying derived numbers only — no credentials, no remote output.
 *
 * Two decisions recorded here because they are merge-relevant:
 *
 *  - No licence gate, following the Tier-1 precedent in modules/gpu/gpu.routes.ts.
 *    The roadmap gates on scale and governance, not on monitoring depth, and a
 *    13th LicenseFeature would mean three more maps in license.service.ts for no
 *    commercial reason. Withholding "your disk fills in four days" behind a
 *    paywall would also be the worst possible hook for a self-hosted product whose
 *    pitch is that it does not hide your own data from you.
 *  - Nothing here installs, writes or changes anything on a target host. The
 *    recalculate action runs the existing read-only metrics probe
 *    (services/metrics.service.ts — the same one the Servers → Metrics view uses)
 *    and then does arithmetic on rows already in the database.
 *
 * The path parameter is `:serverId` rather than `:id` because the resource being
 * addressed is a server's forecast set; `/forecasts/:serverId` says exactly that.
 * Request/response contracts live in packages/shared/src/schemas/forecast.ts.
 */
import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { ForecastListQuery, type ForecastListResponse, type RecalculateForecastResponse } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { sshErrorToHttp } from "../../services/ssh.service.js";
import { fetchMetrics } from "../../services/metrics.service.js";
import { recordResourceSamples } from "../../services/forecast/sampler.service.js";
import { computeForecasts, forecastsForServer, listForecasts, persistForecasts } from "../../services/forecast/compute.service.js";

const serverParam = z.object({ serverId: z.coerce.number().int().positive() });

async function assertServerExists(id: number): Promise<void> {
  const s = await prisma.server.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
  if (!s) throw notFound("Server");
}

export const forecastRoutes = new Hono()
  .use(requireSession)

  // GET /forecasts — every latest forecast ordered by urgency, plus what this
  // install's retention can honestly support (the UI prints that, unedited).
  .get("/", requirePermission({ forecast: ["read"] }), zValidator("query", ForecastListQuery), async (c) => {
    const body = (await listForecasts(c.req.valid("query"))) satisfies ForecastListResponse;
    return c.json(body);
  })

  // GET /forecasts/:serverId — one host's per-mount projections and load baseline.
  .get("/:serverId", requirePermission({ forecast: ["read"] }), zValidator("param", serverParam), async (c) => {
    const { serverId } = c.req.valid("param");
    await assertServerExists(serverId);
    return c.json({ serverId, forecasts: await forecastsForServer(serverId) });
  })

  /**
   * POST /forecasts/:serverId/recalculate — take one fresh sample and recompute
   * this host's forecasts now.
   *
   * `forecast:manage` because it performs an SSH round-trip against a host on
   * demand: an unbounded read-style endpoint would let a dashboard auto-refresh
   * turn into an SSH flood across the fleet. Audited because it writes rows and
   * contacts a host.
   *
   * An unreachable host answers 503/409/404 via the shared sshErrorToHttp() — not
   * a 200 that quietly recomputed nothing from stale samples. "Recalculate" that
   * did not sample has to say so.
   */
  .post(
    "/:serverId/recalculate",
    requirePermission({ forecast: ["manage"] }),
    zValidator("param", serverParam),
    async (c) => {
      const { serverId } = c.req.valid("param");
      await assertServerExists(serverId);
      if (!env.METRICS_ENABLED) {
        return c.json({ error: { code: "DISABLED", message: "Metrics are disabled (METRICS_ENABLED=false), so a fresh sample cannot be taken" } }, 503);
      }

      let sampled = false;
      try {
        const metrics = await fetchMetrics(serverId, c.req.header("x-ssh-password") || undefined);
        // Through the same thinning gate the sweep uses, so clicking the button ten
        // times cannot write ten samples and flatten the measured slope.
        const written = await recordResourceSamples(serverId, metrics);
        sampled = written.diskRows > 0 || written.loadRows > 0;
      } catch (err) {
        const { status, message } = sshErrorToHttp(err);
        return c.json({ error: { code: "SSH_ERROR", message } }, status);
      }

      await persistForecasts(await computeForecasts([serverId]));
      const forecasts = await forecastsForServer(serverId);

      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "data",
        action: "forecast.recalculate",
        entity: "ServerForecast",
        entityId: String(serverId),
        after: {
          sampled,
          computed: forecasts.length,
          // Derived numbers only.
          outcomes: forecasts.map((f) => ({ kind: f.kind, target: f.targetKey, outcome: f.outcome, daysRemaining: f.daysRemaining })),
        },
      });

      const body: RecalculateForecastResponse = { serverId, computed: forecasts.length, forecasts };
      return c.json(body);
    },
  );
