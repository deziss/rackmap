/**
 * GPU / AI-inference fleet API — mounted at /api/v1/gpu.
 *
 * Read paths are plain RBAC (gpu:read). Write paths follow the repo convention
 * exactly: requirePermission + zValidator + getAuditCtx/writeAuditDirect. The
 * audit views never contain bearer-token material, only `hasAuthToken`.
 *
 * Two deliberate decisions recorded here because they are merge-relevant:
 *  - No licence gate. Roadmap §6 gates features on scale and governance (an
 *    SSO / audit-retention / HA class), not on monitoring depth, and a 13th
 *    LicenseFeature would mean three more maps in license.service.ts for no
 *    commercial reason. GPU monitoring is not a paid tier.
 *  - Nothing here installs or changes anything on a host. The only remote
 *    action is the read-only probe in services/gpu/vendor-script.ts.
 */
import { Hono } from "hono";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { zValidator } from "@hono/zod-validator";
import {
  GpuFleetReportQuery,
  GpuPriceInput,
  GpuUtilizationQuery,
  InferenceEndpointCreateInput,
  InferenceEndpointListResponse,
  InferenceEndpointUpdateInput,
  type GpuFleetReportResponse,
  type GpuPriceDto,
  type InferenceProbeResult,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { encryptSecret } from "../../lib/crypto.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { AppError, notFound } from "../../lib/errors.js";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { collectGpus } from "../../services/gpu/collect.service.js";
import { gpuIdleStatuses, persistGpuSamples } from "../../services/gpu/gpu-sampler.service.js";
import {
  buildGpuFleetReport,
  deleteGpuPrice,
  gpuUtilizationCsv,
  gpuUtilizationRows,
  listGpuPrices,
  reportWindowHours,
  upsertGpuPrice,
} from "../../services/gpu/fleet.service.js";
import { probeAndRecord, toEndpointDto } from "../../services/gpu/inference.service.js";

const idParam = z.object({ id: z.coerce.number().int().positive() });
const serverParam = z.object({ serverId: z.coerce.number().int().positive() });

const endpointInclude = {
  server: { select: { hostname: true } },
  gpuType: { select: { name: true } },
} as const;

type EndpointRow = Awaited<ReturnType<typeof loadEndpoint>>;

async function loadEndpoint(id: number) {
  const row = await prisma.inferenceEndpoint.findFirst({ where: { id, deletedAt: null }, include: endpointInclude });
  if (!row) throw notFound("Inference endpoint");
  return row;
}

async function assertServerExists(id: number | null | undefined, field: string): Promise<void> {
  if (id === null || id === undefined) return;
  const s = await prisma.server.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
  if (!s) throw new AppError("VALIDATION_ERROR", `${field} ${id} does not exist`, 400);
}

async function assertGpuTypeExists(id: number | null | undefined, field: string): Promise<void> {
  if (id === null || id === undefined) return;
  const t = await prisma.gpuType.findFirst({ where: { id }, select: { id: true } });
  if (!t) throw new AppError("VALIDATION_ERROR", `${field} ${id} does not exist`, 400);
}

/** Audit-safe endpoint view: the encrypted token is replaced by a boolean. */
function endpointAuditView(row: {
  name: string;
  url: string;
  metricsPath: string;
  modelsPath: string | null;
  backend: string;
  serverId: number | null;
  gpuTypeId: number | null;
  enabled: boolean;
  authTokenEnc: string | null;
  lastStatus?: string;
}): Record<string, unknown> {
  return {
    name: row.name,
    url: row.url,
    metricsPath: row.metricsPath,
    modelsPath: row.modelsPath,
    backend: row.backend,
    serverId: row.serverId,
    gpuTypeId: row.gpuTypeId,
    enabled: row.enabled,
    hasAuthToken: !!row.authTokenEnc,
    lastStatus: row.lastStatus,
  };
}

function priceAuditView(row: { gpuTypeName: string; currency: string; pricePerGpuHour: number; source: string | null }): Record<string, unknown> {
  return { gpuTypeName: row.gpuTypeName, currency: row.currency, pricePerGpuHour: row.pricePerGpuHour, source: row.source };
}

/**
 * The bearer token is write-only, like Service.authTokenEnc: absent leaves it
 * alone, null/empty clears it, a string replaces it. It is never returned.
 */
function tokenWrite(authToken: string | null | undefined): { authTokenEnc: string | null } | Record<string, never> {
  if (authToken === undefined) return {};
  const trimmed = (authToken ?? "").trim();
  if (trimmed === "") return { authTokenEnc: null };
  return { authTokenEnc: encryptSecret(trimmed) };
}

export const gpuRoutes = new Hono()
  .use(requireSession)

  // GET /gpu/report — inventory × sample history × price table
  .get("/report", requirePermission({ gpu: ["read"] }), zValidator("query", GpuFleetReportQuery), async (c) => {
    const q = c.req.valid("query");
    const body: GpuFleetReportResponse = await buildGpuFleetReport({
      ...(q.windowHours ? { windowHours: q.windowHours } : {}),
      ...(q.serverId ? { serverIds: [q.serverId] } : {}),
    });
    return c.json(body);
  })

  // GET /gpu/idle — per-GPU sustained-idle verdicts (reads only, emits no alerts)
  .get("/idle", requirePermission({ gpu: ["read"] }), async (c) => {
    const items = await gpuIdleStatuses();
    return c.json({
      thresholdPct: env.GPU_IDLE_UTIL_PCT,
      sustainedHours: env.GPU_IDLE_SUSTAINED_HOURS,
      alertingEnabled: env.GPU_IDLE_ALERT_ENABLED,
      sampleIntervalMs: env.GPU_SAMPLE_INTERVAL_MS,
      items,
    });
  })

  // GET /gpu/utilization.csv — the raw window, for Grafana or a spreadsheet
  .get("/utilization.csv", requirePermission({ gpu: ["read"] }), zValidator("query", GpuUtilizationQuery), async (c) => {
    const { hours } = c.req.valid("query");
    const windowHours = hours ?? reportWindowHours();
    const rows = await gpuUtilizationRows(windowHours);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.report_export",
      entity: "GpuMetricSample",
      after: { rows: rows.length, windowHours },
    });
    return c.body(gpuUtilizationCsv(rows), 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="gpu-utilization-${windowHours}h.csv"`,
    });
  })

  // POST /gpu/collect/:serverId — run the agentless probe now, without waiting
  // for the sampler. Read-only on the host; writes history rows locally.
  .post("/collect/:serverId", requirePermission({ gpu: ["manage"] }), zValidator("param", serverParam), async (c) => {
    const { serverId } = c.req.valid("param");
    const server = await prisma.server.findFirst({ where: { id: serverId, deletedAt: null }, select: { id: true } });
    if (!server) throw notFound("Server");

    const result = await collectGpus(serverId, {});
    const samplesWritten = await persistGpuSamples(serverId, result.gpus, new Date(result.collectedAt));

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.collect",
      entity: "Server",
      entityId: String(serverId),
      after: { gpus: result.gpus.length, sources: result.sources, noGpuReason: result.noGpuReason, samplesWritten },
    });
    return c.json({ ...result, samplesWritten });
  })

  // ── Inference endpoints ────────────────────────────────────────────────────

  // GET /gpu/endpoints
  .get("/endpoints", requirePermission({ gpu: ["read"] }), async (c) => {
    const rows = await prisma.inferenceEndpoint.findMany({
      where: { deletedAt: null },
      include: endpointInclude,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 500,
    });
    const body: InferenceEndpointListResponse = { items: rows.map((r) => toEndpointDto(r)) };
    return c.json(body);
  })

  // GET /gpu/endpoints/:id
  .get("/endpoints/:id", requirePermission({ gpu: ["read"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    return c.json(toEndpointDto(await loadEndpoint(id)));
  })

  // POST /gpu/endpoints
  .post("/endpoints", requirePermission({ gpu: ["manage"] }), zValidator("json", InferenceEndpointCreateInput), async (c) => {
    const input = c.req.valid("json");
    await assertServerExists(input.serverId, "Server");
    await assertGpuTypeExists(input.gpuTypeId, "GPU type");

    const row = await prisma.inferenceEndpoint.create({
      data: {
        name: input.name.trim(),
        url: input.url,
        metricsPath: input.metricsPath,
        modelsPath: input.modelsPath ?? null,
        backend: input.backend,
        enabled: input.enabled,
        ...tokenWrite(input.authToken),
        ...(input.serverId ? { server: { connect: { id: input.serverId } } } : {}),
        ...(input.gpuTypeId ? { gpuType: { connect: { id: input.gpuTypeId } } } : {}),
      },
      include: endpointInclude,
    });

    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.endpoint_create",
      entity: "InferenceEndpoint",
      entityId: String(row.id),
      after: endpointAuditView(row),
    });
    return c.json(toEndpointDto(row), 201);
  })

  // PATCH /gpu/endpoints/:id
  .patch(
    "/endpoints/:id",
    requirePermission({ gpu: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", InferenceEndpointUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const before = await loadEndpoint(id);
      await assertServerExists(input.serverId, "Server");
      await assertGpuTypeExists(input.gpuTypeId, "GPU type");

      const urlChanged = input.url !== undefined && input.url !== before.url;
      const data: Prisma.InferenceEndpointUncheckedUpdateInput = {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.metricsPath !== undefined ? { metricsPath: input.metricsPath } : {}),
        ...(input.modelsPath !== undefined ? { modelsPath: input.modelsPath ?? null } : {}),
        ...(input.backend !== undefined ? { backend: input.backend } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.serverId !== undefined ? { serverId: input.serverId ?? null } : {}),
        ...(input.gpuTypeId !== undefined ? { gpuTypeId: input.gpuTypeId ?? null } : {}),
        ...tokenWrite(input.authToken),
        // A different URL means a different deployment whose counters have
        // nothing to do with the old ones': keeping the snapshot would turn a
        // counter restart into a bogus (often enormous) tokens/sec.
        ...(urlChanged
          ? { lastCounters: Prisma.DbNull, lastProbeAt: null, lastMetrics: Prisma.DbNull, lastStatus: "unknown", lastErrorCode: null }
          : {}),
      };

      const row = await prisma.inferenceEndpoint.update({ where: { id }, data, include: endpointInclude });

      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "data",
        action: "gpu.endpoint_update",
        entity: "InferenceEndpoint",
        entityId: String(id),
        before: endpointAuditView(before),
        after: endpointAuditView(row),
      });
      return c.json(toEndpointDto(row));
    },
  )

  // DELETE /gpu/endpoints/:id — soft delete, like Server
  .delete("/endpoints/:id", requirePermission({ gpu: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadEndpoint(id);
    const row = await prisma.inferenceEndpoint.update({ where: { id }, data: { deletedAt: new Date(), enabled: false } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.endpoint_delete",
      entity: "InferenceEndpoint",
      entityId: String(id),
      before: endpointAuditView(before),
      after: { deleted: true },
    });
    return c.json({ ok: true, id: row.id });
  })

  // POST /gpu/endpoints/:id/probe — probe now. An outbound-policy refusal is a
  // 200 with status "blocked" + policyMessage, not a 500: it is the expected,
  // explainable answer for an endpoint the SSRF policy refuses.
  .post("/endpoints/:id/probe", requirePermission({ gpu: ["manage"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    await loadEndpoint(id);
    const result: InferenceProbeResult = await probeAndRecord(id);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.endpoint_probe",
      entity: "InferenceEndpoint",
      entityId: String(id),
      after: { status: result.status, errorCode: result.errorCode, latencyMs: result.latencyMs, policyMessage: result.policyMessage },
    });
    return c.json(result);
  })

  // ── Price table ────────────────────────────────────────────────────────────

  // GET /gpu/prices — empty by default. RackMap ships no price index and never
  // fetches one; dollar figures stay null until the operator fills this in.
  .get("/prices", requirePermission({ gpu: ["read"] }), async (c) => {
    const items = await listGpuPrices();
    return c.json({ currency: env.GPU_PRICE_CURRENCY, items });
  })

  // PUT /gpu/prices — upsert keyed on GpuType.name, case-insensitively
  .put("/prices", requirePermission({ gpu: ["manage"] }), zValidator("json", GpuPriceInput), async (c) => {
    const input = c.req.valid("json");
    const existing = await prisma.gpuPrice.findFirst({
      where: { gpuTypeName: { equals: input.gpuTypeName.trim(), mode: "insensitive" } },
      select: { gpuTypeName: true, currency: true, pricePerGpuHour: true, source: true },
    });
    const row: GpuPriceDto = await upsertGpuPrice(input);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.price_set",
      entity: "GpuPrice",
      entityId: String(row.id),
      ...(existing ? { before: priceAuditView(existing) } : {}),
      after: priceAuditView(row),
    });
    return c.json(row, existing ? 200 : 201);
  })

  // DELETE /gpu/prices/:id
  .delete("/prices/:id", requirePermission({ gpu: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await prisma.gpuPrice.findUnique({
      where: { id },
      select: { gpuTypeName: true, currency: true, pricePerGpuHour: true, source: true },
    });
    if (!before) throw notFound("GPU price");
    await deleteGpuPrice(id);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "gpu.price_delete",
      entity: "GpuPrice",
      entityId: String(id),
      before: priceAuditView(before),
      after: { deleted: true },
    });
    return c.json({ ok: true, id });
  });
