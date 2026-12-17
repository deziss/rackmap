import pLimit from "p-limit";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { tcpProbe } from "../lib/tcp-check.js";
import { httpProbe } from "../lib/http-check.js";
import { notifyFlip } from "./notify.service.js";
import { decideServiceSuppression, downHostsWithWindows, loadCoverage, type Coverage } from "./maintenance/store.js";
import { markProbeRecorded, shouldRecordProbe } from "./status.service.js";

/**
 * Check a single service and persist result.
 *
 * Services keep probe history in StatusCheck (their own `serviceId` column) so a
 * public status page can show per-service uptime without a second collector —
 * the whole point of T1-4 is re-exposing data that is already being probed.
 *
 * Two kinds of silence apply here:
 *  - a window covering the service itself → `suppressedBy: "maintenance"`;
 *  - a window covering its HOST while that host is down → `suppressedBy:
 *    "dependent_host"`. The service is not itself under maintenance (a status
 *    page must not claim it is), but its alert would be indistinguishable from
 *    the host's, so it is not sent.
 */
export async function runServiceCheck(serviceId: number, ctx?: ProbeContext) {
  const service = await prisma.service.findUnique({
    where: { id: serviceId, deletedAt: null },
    select: {
      id: true,
      serviceName: true,
      serverIp: true,
      port: true,
      domain: true,
      healthUrl: true,
      downStreak: true,
      notifiedDown: true,
      lastStatus: true,
    },
  });
  if (!service) return null;

  let result: { status: "up" | "down"; latencyMs: number | null; errorCode: string | null } = {
    status: "down",
    latencyMs: null,
    errorCode: "NO_ENDPOINT",
  };

  const probeUrl = service.healthUrl || (service.domain ? (service.domain.startsWith("http") ? service.domain : `https://${service.domain}`) : null);

  if (probeUrl) {
    result = await httpProbe(probeUrl, env.PING_TIMEOUT_MS);
  } else if (service.serverIp && service.port) {
    const portNum = parseInt(service.port, 10);
    if (!isNaN(portNum) && portNum > 0 && portNum <= 65535) {
      try {
        result = await tcpProbe(service.serverIp, portNum, env.PING_TIMEOUT_MS);
      } catch (err: unknown) {
        result = { status: "down", latencyMs: null, errorCode: "SYNC_CONNECT_ERROR" };
      }
    } else {
      result = { status: "down", latencyMs: null, errorCode: "INVALID_PORT" };
    }
  }

  const now = new Date();
  const isUp = result.status === "up";
  const newStreak = isUp ? 0 : service.downStreak + 1;

  const context = ctx ?? (await buildProbeContext(now));
  const suppression = decideServiceSuppression(context.coverage, { id: service.id, serverIp: service.serverIp }, now, context.downHosts);

  const prevStatus = service.lastStatus;
  const record = shouldRecordProbe(`service:${serviceId}`, prevStatus, result.status, now.getTime());
  await prisma.$transaction([
    prisma.service.update({
      where: { id: serviceId },
      data: {
        lastStatus: result.status,
        lastCheckedAt: now,
        lastLatencyMs: result.latencyMs,
        downStreak: newStreak,
        notifiedDown: isUp ? false : suppression.suppressed ? false : service.notifiedDown,
      },
    }),
    ...(record
      ? [
          prisma.statusCheck.create({
            data: {
              serviceId,
              status: result.status,
              latencyMs: result.latencyMs,
              errorCode: result.errorCode,
              checkedAt: now,
              // windowId is set for both kinds — the row is explained by a window
              // either way, and `suppressedBy` says which.
              ...(suppression.suppressed ? { windowId: suppression.windowId, suppressedBy: suppression.suppressedBy } : {}),
            },
          }),
        ]
      : []),
  ]);
  if (record) markProbeRecorded(`service:${serviceId}`, now.getTime());

  const flipped = prevStatus !== "unknown" && prevStatus !== result.status;
  const confirmedDown = !isUp && newStreak >= env.STATUS_FLIP_THRESHOLD && !service.notifiedDown && !suppression.suppressed;
  const recovered = isUp && prevStatus === "down";

  if (confirmedDown) {
    await prisma.service.update({ where: { id: serviceId }, data: { notifiedDown: true } });
    notifyFlip({ type: "service", serviceId: serviceId, hostname: service.serviceName, ip: service.serverIp || "N/A", port: service.port ? parseInt(service.port, 10) : 0, from: "up", to: "down" }).catch(() => {});
  } else if (recovered) {
    notifyFlip({ type: "service", serviceId: serviceId, hostname: service.serviceName, ip: service.serverIp || "N/A", port: service.port ? parseInt(service.port, 10) : 0, from: "down", to: "up" }).catch(() => {});
  }

  return { serviceId, ...result, flipped, confirmedDown, recovered, suppressed: suppression.suppressed };
}

/**
 * Per-sweep inputs shared by every service probe: the coverage map and which
 * covered hosts are currently down. Without it each service would need its own
 * two queries to answer "is my host down and in maintenance?".
 */
export interface ProbeContext {
  coverage: Coverage;
  downHosts: Map<string, number>;
}

export async function buildProbeContext(now: Date = new Date()): Promise<ProbeContext> {
  const coverage = await loadCoverage(now);
  return { coverage, downHosts: await downHostsWithWindows(now, coverage) };
}

export async function runAllServices() {
  const services = await prisma.service.findMany({
    where: { deletedAt: null },
    select: { id: true },
  });
  const ctx = await buildProbeContext();
  const limit = pLimit(env.PING_CONCURRENCY);
  const results = await Promise.all(services.map((s) => limit(() => runServiceCheck(s.id, ctx))));
  return results.filter(Boolean);
}
