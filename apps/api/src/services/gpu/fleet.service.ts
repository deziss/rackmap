/**
 * GPU fleet report: inventory × history × price table → the numbers an operator
 * acts on (this is the "right-size this fleet" half of the feature).
 *
 * Joins the tables that already exist rather than inventing new ones:
 *   Server.gpuTypeId → GpuType     which card a host has
 *   Server.allocatedToId           who is paying for it
 *   GpuPrice (name-matched)        what the operator says it costs
 *   GpuMetricSample                what it has actually been doing
 *
 * Prices are matched on GpuType.name case-insensitively and only where the
 * operator entered one. Nothing here phones home: there is no bundled price
 * index, and an unpriced fleet produces counts and utilisation with dollar
 * figures left null.
 */
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import type { GpuFleetReportResponse, GpuFleetRow, GpuPriceDto, GpuPriceInput, GpuUtilizationRow, InferenceEndpointDto, GpuSource } from "@inv/shared";
import { fleetTotals, maxOf, meanUtil, monthlyCost, rightSizeFleet, sustainedLowUtil } from "./economics.js";
import { toEndpointDto } from "./inference.service.js";

/** Hours of history used for the report window (and the CSV export). */
export function reportWindowHours(): number {
  return Math.max(env.GPU_IDLE_SUSTAINED_HOURS * 2, 24);
}

function priceKey(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase();
}

async function loadPrices(): Promise<Map<string, GpuPriceDto>> {
  const rows = await prisma.gpuPrice.findMany({ orderBy: { gpuTypeName: "asc" } });
  const map = new Map<string, GpuPriceDto>();
  for (const r of rows) {
    map.set(priceKey(r.gpuTypeName), {
      id: r.id,
      gpuTypeName: r.gpuTypeName,
      currency: r.currency,
      pricePerGpuHour: r.pricePerGpuHour,
      source: r.source,
      updatedAt: r.updatedAt.toISOString(),
    });
  }
  return map;
}

/**
 * Upsert by GpuType name (case-insensitive), so "A100" and "a100" cannot
 * diverge. The actor is recorded in the audit log by the calling route, not on
 * the price row.
 */
export async function upsertGpuPrice(input: GpuPriceInput): Promise<GpuPriceDto> {
  const name = input.gpuTypeName.trim();
  const existing = await prisma.gpuPrice.findFirst({ where: { gpuTypeName: { equals: name, mode: "insensitive" } } });
  const data = {
    gpuTypeName: name,
    currency: input.currency.toUpperCase(),
    pricePerGpuHour: input.pricePerGpuHour,
    source: input.source?.trim() || null,
  };
  const row = existing
    ? await prisma.gpuPrice.update({ where: { id: existing.id }, data })
    : await prisma.gpuPrice.create({ data });
  return {
    id: row.id,
    gpuTypeName: row.gpuTypeName,
    currency: row.currency,
    pricePerGpuHour: row.pricePerGpuHour,
    source: row.source,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function deleteGpuPrice(id: number): Promise<void> {
  await prisma.gpuPrice.delete({ where: { id } });
}

export async function listGpuPrices(): Promise<GpuPriceDto[]> {
  return [...(await loadPrices()).values()];
}

export interface FleetReportOptions {
  windowHours?: number;
  /** Only these server ids (used by the per-host view). */
  serverIds?: number[];
}

/**
 * Builds the whole report. Bounded queries only: one pass over the servers with
 * GPUs, one grouped sample read over the window, one price table read.
 */
export async function buildGpuFleetReport(opts: FleetReportOptions = {}): Promise<GpuFleetReportResponse> {
  const windowHours = opts.windowHours ?? reportWindowHours();
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const now = Date.now();

  const servers = await prisma.server.findMany({
    where: {
      deletedAt: null,
      ...(opts.serverIds && opts.serverIds.length > 0 ? { id: { in: opts.serverIds } } : {}),
      OR: [{ gpuCount: { gt: 0 } }, { gpuMetricSamples: { some: { collectedAt: { gte: since } } } }, { gpuType: { isNot: null } }],
    },
    select: {
      id: true,
      hostname: true,
      ip: true,
      environment: true,
      gpuCount: true,
      gpuType: { select: { id: true, name: true } },
      allocatedTo: { select: { name: true } },
    },
    orderBy: { hostname: "asc" },
  });

  const [samples, prices, endpoints] = await Promise.all([
    prisma.gpuMetricSample.findMany({
      where: { collectedAt: { gte: since }, serverId: { in: servers.map((s) => s.id) } },
      select: {
        serverId: true,
        gpuIndex: true,
        utilPct: true,
        powerWatts: true,
        memUsedMb: true,
        xidCount: true,
        xidCodes: true,
        eccUncorrectable: true,
        nvlinkDown: true,
        source: true,
        collectedAt: true,
      },
      orderBy: { collectedAt: "asc" },
    }),
    loadPrices(),
    prisma.inferenceEndpoint.findMany({
      where: { deletedAt: null },
      include: { server: { select: { hostname: true } }, gpuType: { select: { name: true } } },
      orderBy: { name: "asc" },
    }),
  ]);

  const byServer = new Map<number, typeof samples>();
  for (const s of samples) {
    const list = byServer.get(s.serverId) ?? [];
    list.push(s);
    byServer.set(s.serverId, list);
  }

  const fleet: GpuFleetRow[] = [];
  const totalsRows: Array<{ gpuCount: number; idleGpuCount: number; avgUtilPct: number | null; pricePerGpuHour: number | null; estimatedMonthlyCost: number | null; unknownGpuCount: number }> = [];

  for (const server of servers) {
    const rows = byServer.get(server.id) ?? [];
    if (rows.length === 0 && (server.gpuCount ?? 0) === 0) continue;
    const price = prices.get(priceKey(server.gpuType?.name)) ?? null;

    // Per-GPU idle verdicts for this host.
    const perGpu = new Map<number, typeof rows>();
    for (const r of rows) {
      const list = perGpu.get(r.gpuIndex) ?? [];
      list.push(r);
      perGpu.set(r.gpuIndex, list);
    }
    let idleGpuCount = 0;
    let unknownGpuCount = 0;
    for (const list of perGpu.values()) {
      const verdict = sustainedLowUtil(list.map((r) => ({ at: r.collectedAt.getTime(), utilPct: r.utilPct })), {
        thresholdPct: env.GPU_IDLE_UTIL_PCT,
        sustainedHours: env.GPU_IDLE_SUSTAINED_HOURS,
        windowHours,
        now,
      });
      if (verdict.verdict === "idle") idleGpuCount++;
      else if (verdict.verdict === "unknown") unknownGpuCount++;
    }

    // GPUs in the inventory but with no samples at all count as unknown, not idle.
    const inventoried = Math.max(server.gpuCount ?? 0, perGpu.size);
    if (perGpu.size < inventoried) unknownGpuCount += inventoried - perGpu.size;

    const avgUtilPct = meanUtil(rows.map((r) => r.utilPct));
    const estimatedMonthlyCost = monthlyCost(price?.pricePerGpuHour ?? null, inventoried);
    const latest = rows.length > 0 ? rows[rows.length - 1]! : null;
    const xidCodes = new Set<number>();
    for (const r of rows) {
      if (!Array.isArray(r.xidCodes)) continue;
      for (const code of r.xidCodes as unknown[]) if (typeof code === "number") xidCodes.add(code);
    }

    fleet.push({
      serverId: server.id,
      hostname: server.hostname ?? "",
      ip: server.ip ?? "",
      environment: server.environment ?? null,
      gpuTypeName: server.gpuType?.name ?? null,
      allocatedTo: server.allocatedTo?.name ?? null,
      gpuCount: inventoried,
      source: (latest?.source ?? "none") as GpuSource,
      collectedAt: latest ? latest.collectedAt.toISOString() : null,
      avgUtilPct,
      maxPowerWatts: maxOf(rows.map((r) => r.powerWatts)),
      idle: idleGpuCount > 0,
      xidErrorCount: xidCodes.size,
      eccUncorrectable: maxOf(rows.map((r) => r.eccUncorrectable)),
      nvlinkDown: Math.max(0, ...rows.map((r) => r.nvlinkDown ?? 0)),
      pricePerGpuHour: price?.pricePerGpuHour ?? null,
      estimatedMonthlyCost,
    });
    totalsRows.push({ gpuCount: inventoried, idleGpuCount, avgUtilPct, pricePerGpuHour: price?.pricePerGpuHour ?? null, estimatedMonthlyCost, unknownGpuCount });
  }

  const totals = fleetTotals({ rows: totalsRows });

  // Right-sizing works per price tier: a fleet of mixed cards cannot be shrunk
  // as one pool, so the recommendation is computed on the priced share and the
  // note says so when part of the fleet has no price.
  const pricedRows = totalsRows.filter((r) => r.pricePerGpuHour !== null);
  const pricedGpus = pricedRows.reduce((a, r) => a + r.gpuCount, 0);
  const pricedUtils = pricedRows.filter((r) => r.avgUtilPct !== null);
  const blendedAvg =
    pricedUtils.length === 0
      ? null
      : pricedUtils.reduce((a, r) => a + (r.avgUtilPct as number) * r.gpuCount, 0) / Math.max(1, pricedUtils.reduce((a, r) => a + r.gpuCount, 0));
  const cheapestPriced = pricedRows.reduce<number | null>((min, r) => (min === null ? r.pricePerGpuHour : Math.min(min, r.pricePerGpuHour as number)), null);
  const sizing = rightSizeFleet({
    gpuCount: pricedGpus,
    avgUtilPct: blendedAvg === null ? null : Math.round(blendedAvg * 100) / 100,
    targetUtilPct: env.GPU_RIGHTSIZING_TARGET_UTIL_PCT,
    pricePerGpuHour: cheapestPriced,
  });

  return {
    windowHours,
    idleUtilPct: env.GPU_IDLE_UTIL_PCT,
    idleHours: env.GPU_IDLE_SUSTAINED_HOURS,
    fleet,
    totals: {
      gpuCount: totals.gpuCount,
      serversWithGpu: fleet.length,
      avgUtilPct: totals.avgUtilPct,
      idleGpuCount: totals.idleGpuCount,
      pricedGpuCount: totals.pricedGpuCount,
      unpricedGpuCount: totals.unpricedGpuCount,
      estimatedMonthlyCost: totals.estimatedMonthlyCost,
      idleMonthlyCost: totals.idleMonthlyCost,
    },
    rightSizing: {
      recommendedGpuCount: sizing.recommendedGpuCount,
      targetUtilPct: env.GPU_RIGHTSIZING_TARGET_UTIL_PCT,
      savingPerMonth: sizing.savingPerMonth,
      note:
        totals.unpricedGpuCount > 0
          ? `${sizing.note}. Sizing covers the ${pricedGpus} priced GPU(s); ${totals.unpricedGpuCount} have no price entry, so no saving can be claimed for them.`
          : sizing.note,
    },
    endpoints: endpoints.map((e) => toEndpointDto(e)),
  };
}

/**
 * Per-GPU utilization history for export (Grafana/CSV). `gpu: -1` marks a
 * server-average row so a consumer can plot either granularity from one file.
 */
export async function gpuUtilizationRows(windowHours: number, limit = 50_000): Promise<GpuUtilizationRow[]> {
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const rows = await prisma.gpuMetricSample.findMany({
    where: { collectedAt: { gte: since } },
    select: {
      serverId: true,
      gpuIndex: true,
      utilPct: true,
      memUsedMb: true,
      powerWatts: true,
      collectedAt: true,
      server: { select: { hostname: true, gpuType: { select: { name: true } } } },
    },
    orderBy: { collectedAt: "asc" },
    take: limit,
  });
  return rows.map((r) => ({
    serverId: r.serverId,
    hostname: r.server.hostname ?? "",
    gpu: r.gpuIndex,
    at: r.collectedAt.toISOString(),
    utilPct: r.utilPct,
    memUsedMb: r.memUsedMb,
    powerWatts: r.powerWatts,
    gpuTypeName: r.server.gpuType?.name ?? null,
  }));
}

/** Renders GpuUtilizationRow[] as CSV. Values are quoted; a header is always written. */
export function gpuUtilizationCsv(rows: GpuUtilizationRow[]): string {
  const header = "server,server_id,gpu,at,util_pct,mem_used_mb,power_watts,gpu_type";
  const esc = (v: string | number | null): string => {
    if (v === null) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = rows.map((r) =>
    [esc(r.hostname), r.serverId, r.gpu, esc(r.at), r.utilPct ?? "", r.memUsedMb ?? "", r.powerWatts ?? "", esc(r.gpuTypeName ?? "")].join(","),
  );
  return [header, ...lines].join("\n") + "\n";
}
