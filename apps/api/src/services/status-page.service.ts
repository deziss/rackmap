import { createHash, randomBytes } from "node:crypto";
import type {
  PublicComponentDto,
  PublicComponentStatus,
  PublicHistorySegment,
  PublicMaintenanceBanner,
  PublicStatusPageResponse,
  StatusPageComponentDto,
  StatusPageDto,
} from "@inv/shared";
import { prisma } from "../db.js";
import { isMspEnabled, parseBranding } from "../lib/tenant.js";
import { env } from "../env.js";
import { encryptSecret, decryptSecretDetailed } from "../lib/crypto.js";
import { loadCoverage } from "./maintenance/store.js";

/**
 * Public status pages (T1-4) — pure re-exposure.
 *
 * A page is a saved selection of components plus branding. Everything it shows is
 * computed from rows RackMap already writes (Server/Service/Heartbeat status,
 * StatusCheck history, SslStatus, MaintenanceOccurrence). Nothing here triggers a
 * probe and nothing here installs or asks anything of a target host.
 *
 * ── The leakage rule ───────────────────────────────────────────────────────
 * `buildPublicPage` is the ONLY function in this file that runs for an anonymous
 * caller, and it builds its result field by field out of explicit `select`s. It
 * never spreads a row, never returns an id that belongs to something the page does
 * not list, and the only name it publishes for a component is `displayName` — the
 * operator's own words. A hostname, an IP, a domain, a port, an email, a token, or
 * anything about a component the page does not list cannot reach the response,
 * because there is no code path that copies those columns into it.
 *
 * ── Maintenance ────────────────────────────────────────────────────────────
 * A covered component is reported `under_maintenance`, and downtime explained by a
 * window is counted as maintenance rather than as an outage in the uptime figure —
 * the same distinction the probe wrote into StatusCheck.windowId. A page shows a
 * banner for windows affecting the components it lists; a window touching only
 * unlisted components produces nothing at all.
 */

const DAY_MS = 86_400_000;
/**
 * How much elapsed time one sample may stand for. History is deliberately
 * sampled (STATUS_SAMPLE_INTERVAL_MS) rather than one row per probe, so a sample
 * covers the gap until the next one — but a weekend with the scheduler stopped
 * must not turn one stale row into two days of "up".
 */
const MAX_SAMPLE_WEIGHT_MS = 6 * 3_600_000;

export interface StatusPageRow {
  id: number;
  name: string;
  slug: string;
  headline: string | null;
  description: string | null;
  accentColor: string | null;
  logoUrl: string | null;
  visibility: string;
  tokenHash: string | null;
  tokenEnc: string | null;
  tokenPrefix: string | null;
  showUptime: boolean;
  showHistory: boolean;
  showSsl: boolean;
  showHeartbeats: boolean;
  historyDays: number;
  enabled: boolean;
  tenantId: number;
  createdAt: Date;
  updatedAt: Date;
  components: {
    id: number;
    kind: string;
    serverId: number | null;
    serviceId: number | null;
    heartbeatId: number | null;
    displayName: string;
    description: string | null;
    position: number;
    hidden: boolean;
  }[];
}

export const STATUS_PAGE_SELECT = {
  id: true,
  name: true,
  slug: true,
  headline: true,
  description: true,
  accentColor: true,
  logoUrl: true,
  visibility: true,
  tokenHash: true,
  tokenEnc: true,
  tokenPrefix: true,
  showUptime: true,
  showHistory: true,
  showSsl: true,
  showHeartbeats: true,
  historyDays: true,
  enabled: true,
  tenantId: true,
  createdAt: true,
  updatedAt: true,
  components: { orderBy: { position: "asc" }, select: { id: true, kind: true, serverId: true, serviceId: true, heartbeatId: true, displayName: true, description: true, position: true, hidden: true } },
} as const;

export interface AccessTokenMaterial {
  token: string;
  tokenHash: string;
  tokenEnc: string;
  tokenPrefix: string;
}

/** sha256 hex is the lookup key; the raw token is only ever in the encrypted copy. */
export function hashStatusPageToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * 32 random bytes, base64url (43 chars) — the same shape as a heartbeat token so
 * one pattern covers both unauthenticated surfaces. Encrypted with the app key
 * (not the vault) so the share link stays re-displayable while the vault is
 * locked: it is a page link, not a host credential.
 */
export function generateStatusPageToken(): AccessTokenMaterial {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: hashStatusPageToken(token),
    tokenEnc: encryptSecret(token),
    tokenPrefix: `${token.slice(0, 4)}…${token.slice(-2)}`,
  };
}

export function toStatusPageDto(row: StatusPageRow, accessToken?: string): StatusPageDto {
  const dto: StatusPageDto = {
    id: row.id,
    name: row.name,
    slug: row.slug,
    headline: row.headline,
    description: row.description,
    accentColor: row.accentColor,
    logoUrl: row.logoUrl,
    visibility: row.visibility === "token" ? "token" : "public",
    showUptime: row.showUptime,
    showHistory: row.showHistory,
    showSsl: row.showSsl,
    showHeartbeats: row.showHeartbeats,
    historyDays: row.historyDays,
    enabled: row.enabled,
    components: row.components.map(
      (c): StatusPageComponentDto => ({
        id: c.id,
        kind: c.kind === "service" ? "service" : c.kind === "heartbeat" ? "heartbeat" : "server",
        serverId: c.serverId,
        serviceId: c.serviceId,
        heartbeatId: c.heartbeatId,
        displayName: c.displayName,
        description: c.description,
        hidden: c.hidden,
        position: c.position,
        // Admin-only: the editor must show what a component actually is, which is
        // exactly the thing the public payload must never say.
        sourceName: null,
      }),
    ),
    tokenPrefix: row.tokenPrefix,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  if (accessToken) dto.accessToken = accessToken;
  return dto;
}

/** Fills in the inventory names for the editor (admin view only). */
export async function withSourceNames(dto: StatusPageDto): Promise<StatusPageDto> {
  const serverIds = dto.components.map((c) => c.serverId).filter((x): x is number => x !== null);
  const serviceIds = dto.components.map((c) => c.serviceId).filter((x): x is number => x !== null);
  const heartbeatIds = dto.components.map((c) => c.heartbeatId).filter((x): x is number => x !== null);
  const [servers, services, heartbeats] = await Promise.all([
    serverIds.length
      ? prisma.server.findMany({ where: { id: { in: serverIds } }, select: { id: true, hostname: true, ip: true, deletedAt: true } })
      : [],
    serviceIds.length
      ? prisma.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, serviceName: true, deletedAt: true } })
      : [],
    heartbeatIds.length
      ? prisma.heartbeat.findMany({ where: { id: { in: heartbeatIds } }, select: { id: true, name: true } })
      : [],
  ]);
  const names = new Map<string, string>();
  for (const s of servers) names.set(`s:${s.id}`, s.deletedAt ? `${s.hostname} (deleted)` : s.hostname);
  for (const s of services) names.set(`v:${s.id}`, s.deletedAt ? `${s.serviceName} (deleted)` : s.serviceName);
  for (const h of heartbeats) names.set(`h:${h.id}`, h.name);
  return {
    ...dto,
    components: dto.components.map((c) => ({
      ...c,
      sourceName:
        c.serverId !== null
          ? (names.get(`s:${c.serverId}`) ?? null)
          : c.serviceId !== null
            ? (names.get(`v:${c.serviceId}`) ?? null)
            : c.heartbeatId !== null
              ? (names.get(`h:${c.heartbeatId}`) ?? null)
              : null,
    })),
  };
}

/** Probe history for one resource, weighted into minutes per UTC day. */
interface DayBucket {
  upMs: number;
  maintenanceMs: number;
  downMs: number;
  /** True when any sample in the day was down and NOT maintenance. */
  sawOutage: boolean;
  sawMaintenance: boolean;
}

interface ProbeRow {
  status: string;
  windowId: number | null;
  checkedAt: Date;
}

/**
 * Turns sampled probe history into per-day minute counts, one bucket per
 * CALENDAR day, oldest first, the last bucket being today.
 *
 * A sample stands for the interval until the next sample (capped, see
 * MAX_SAMPLE_WEIGHT_MS) — that is what makes a gap-free uptime figure out of data
 * that is deliberately sparse. A sample whose downtime carries `windowId` counts
 * as maintenance rather than downtime, which is the whole reason the probe stores
 * it. A span that straddles midnight is split across both days.
 *
 * The buckets are calendar days anchored on `toMs`, NOT `days` days back from
 * `fromMs`: the latter makes the day containing `toMs` bucket index `days`, i.e.
 * off the end of the array, and today's probes would vanish from the page — the
 * newest bar blank and the current outage missing from the uptime figure. Anchoring
 * forward also means the bars are stable labels ("the bar for the 17th is the
 * 17th") rather than sliding windows, which is what every status page reader assumes.
 */
export function dayBucketStartMs(fromMs: number): number {
  return Math.floor(fromMs / DAY_MS) * DAY_MS;
}

/** First instant of the oldest day a `days`-day page shows, for "now". */
export function historyWindowStartMs(nowMs: number, days: number): number {
  return dayBucketStartMs(nowMs) - (days - 1) * DAY_MS;
}

export function bucketHistory(rows: ProbeRow[], startMs: number, toMs: number, buckets: number): DayBucket[] {
  const start = dayBucketStartMs(startMs);
  const out: DayBucket[] = [];
  for (let i = 0; i < buckets; i += 1) {
    out.push({ upMs: 0, maintenanceMs: 0, downMs: 0, sawOutage: false, sawMaintenance: false });
  }
  const indexOfDay = (ms: number) => Math.floor((Math.floor(ms / DAY_MS) * DAY_MS - start) / DAY_MS);

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const at = row.checkedAt.getTime();
    if (at < start || at > toMs) continue;
    const next = rows[i + 1];
    const until = Math.min(next ? next.checkedAt.getTime() : at + nominalIntervalMs(), at + MAX_SAMPLE_WEIGHT_MS, toMs);
    if (until <= at) continue;

    const kind = row.status === "up" ? "up" : row.windowId !== null || row.status === "maintenance" ? "maintenance" : "down";
    let cursor = at;
    while (cursor < until) {
      const dayIdx = indexOfDay(cursor);
      if (dayIdx < 0 || dayIdx >= buckets) break;
      const dayEnd = (dayIdx + 1) * DAY_MS + start;
      const slice = Math.min(until, dayEnd) - cursor;
      const bucket = out[dayIdx]!;
      if (kind === "up") bucket.upMs += slice;
      else if (kind === "maintenance") {
        bucket.maintenanceMs += slice;
        bucket.sawMaintenance = true;
      } else {
        bucket.downMs += slice;
        bucket.sawOutage = true;
      }
      cursor += slice;
    }
  }
  return out;
}

function nominalIntervalMs(): number {
  return Math.max(env.STATUS_SAMPLE_INTERVAL_MS, 60_000);
}

/**
 * `up` and `unknown` are the two states the probes can report besides `down`;
 * "unknown" (never probed yet) is deliberately NOT counted as downtime — a page
 * that opens by advertising an outage that never happened is worse than one that
 * says "unknown".
 */
function componentStatus(status: string, underMaintenance: boolean, dependent: boolean): PublicComponentStatus {
  if (underMaintenance) return "under_maintenance";
  if (status === "down") return dependent ? "degraded" : "down";
  if (status === "up") return "operational";
  return "unknown";
}

interface SourceRow {
  status: string;
  lastCheckedAt: Date | null;
}

export interface PublicBuildResult {
  payload: PublicStatusPageResponse;
  /** Present so the route can set Cache-Control; not part of the payload's security story. */
  maxAgeSeconds: number;
}

/**
 * The anonymous projection. See the file header for the leakage rule this obeys.
 */
export async function buildPublicPage(row: StatusPageRow): Promise<PublicBuildResult> {
  const now = new Date();
  const days = Math.max(1, Math.min(365, row.historyDays));
  // Calendar-day window: `days` buckets ending with today. The probe query pulls
  // from the start of the oldest bucket so the first bar is complete.
  const fromMs = historyWindowStartMs(now.getTime(), days);
  const fromBucketStart = dayBucketStartMs(fromMs);
  // One label per bucket, computed once for the page: bucket i is calendar day i.
  const dayLabels = Array.from({ length: days }, (_, i) => dayLabel(fromBucketStart + i * DAY_MS));
  // `showHeartbeats` gates the heartbeat KIND, not a per-component flag: a page
  // advertising SLAs may not want "the nightly backup ran" competing with
  // "the API is up".
  const visible = row.components.filter((c) => !c.hidden && (c.kind !== "heartbeat" || row.showHeartbeats));

  const serverIds = visible.map((c) => c.serverId).filter((x): x is number => x !== null);
  const serviceIds = visible.map((c) => c.serviceId).filter((x): x is number => x !== null);
  const heartbeatIds = visible.map((c) => c.heartbeatId).filter((x): x is number => x !== null);

  // `select` on every query below: the columns that must never leave the process
  // are not even fetched, so they cannot be leaked by a careless spread later.
  const [servers, services, heartbeats, serverChecks, serviceChecks, ssl, coverage] = await Promise.all([
    // `deletedAt: null`: a soft-deleted source stops being probed, so its final
    // `lastStatus` is frozen and would otherwise stay published — a page keeps
    // advertising a decommissioned host as "Up", and its historical checks keep
    // counting toward the uptime bar. `withSourceNames` above deliberately does
    // the opposite (it shows "(deleted)" to admins editing the page).
    serverIds.length
      ? prisma.server.findMany({
          where: { id: { in: serverIds }, deletedAt: null },
          select: { id: true, lastStatus: true, lastCheckedAt: true },
        })
      : Promise.resolve([]),
    serviceIds.length
      ? prisma.service.findMany({
          where: { id: { in: serviceIds }, deletedAt: null },
          select: { id: true, lastStatus: true, lastCheckedAt: true },
        })
      : Promise.resolve([]),
    heartbeatIds.length
      ? prisma.heartbeat.findMany({
          where: { id: { in: heartbeatIds } },
          select: { id: true, status: true, lastPingAt: true, serverId: true },
        })
      : Promise.resolve([]),
    serverIds.length
      ? prisma.statusCheck.findMany({
          where: { serverId: { in: serverIds }, checkedAt: { gte: new Date(fromMs) } },
          select: { serverId: true, status: true, windowId: true, checkedAt: true },
          orderBy: [{ serverId: "asc" }, { checkedAt: "asc" }],
        })
      : Promise.resolve([]),
    serviceIds.length
      ? prisma.statusCheck.findMany({
          where: { serviceId: { in: serviceIds }, checkedAt: { gte: new Date(fromMs) } },
          select: { serviceId: true, status: true, windowId: true, checkedAt: true },
          orderBy: [{ serviceId: "asc" }, { checkedAt: "asc" }],
        })
      : Promise.resolve([]),
    row.showSsl
      ? prisma.sslStatus.findMany({
          where: {
            deletedAt: null,
            OR: [
              ...(serverIds.length ? [{ serverId: { in: serverIds } }] : []),
              ...(serviceIds.length ? [{ serviceId: { in: serviceIds } }] : []),
            ],
          },
          select: { serverId: true, serviceId: true, validTo: true, daysRemaining: true, status: true },
        })
      : Promise.resolve([]),
    loadCoverage(now),
  ]);

  const serverById = new Map(servers.map((s) => [s.id, s]));
  const serviceById = new Map(services.map((s) => [s.id, s]));
  const heartbeatById = new Map(heartbeats.map((h) => [h.id, h]));

  /*
   * Which of this page's services are silenced because their HOST is covered by a
   * window and down — the same rule the probe applies. Resolved from the
   * service's own host (`Service.serverIp` → `Server.ip`), not from whether the
   * page happens to also list that host: a page advertising "API" still must not
   * report it broken when the machine it runs on is being patched.
   *
   * Nothing about that host is published; the answer is only folded into the
   * service's own aggregated status.
   */
  const dependentServiceIds = new Set<number>();
  if (serviceIds.length > 0 && coverage.dependentHosts.size > 0) {
    const downHostIps = await prisma.server.findMany({
      where: { deletedAt: null, lastStatus: "down", ip: { in: [...coverage.dependentHosts.keys()] } },
      select: { ip: true },
    });
    const downIps = new Set(downHostIps.map((h) => h.ip));
    if (downIps.size > 0) {
      const svcHosts = await prisma.service.findMany({
        where: { id: { in: serviceIds } },
        select: { id: true, serverIp: true },
      });
      for (const sv of svcHosts) {
        if (!sv.serverIp || !downIps.has(sv.serverIp)) continue;
        const live = (coverage.dependentHosts.get(sv.serverIp) ?? []).find(
          (span) => span.startsAt <= now && span.endsAt > now,
        );
        if (live) dependentServiceIds.add(sv.id);
      }
    }
  }

  // Only rows for sources the lookups above returned get their history
  // aggregated; anything for a deleted (or since-hard-purged) source is dropped
  // here rather than being bucketed into a component with no live subject.
  const liveServerIds = new Set(servers.map((r) => r.id));
  const liveServiceIds = new Set(services.map((r) => r.id));
  const checksByServer = groupBy(serverChecks.filter((r) => r.serverId !== null && liveServerIds.has(r.serverId)), (r) => r.serverId);
  const checksByService = groupBy(serviceChecks.filter((r) => r.serviceId !== null && liveServiceIds.has(r.serviceId)), (r) => r.serviceId);
  const sslByServer = groupBy(ssl.filter((s) => s.serverId !== null), (r) => r.serverId);
  const sslByService = groupBy(ssl.filter((s) => s.serviceId !== null), (r) => r.serviceId);

  const components: PublicComponentDto[] = [];
  for (const c of visible) {
    const source: SourceRow | null =
      c.kind === "server"
        ? toSource(serverById.get(c.serverId ?? -1))
        : c.kind === "service"
          ? toSource(serviceById.get(c.serviceId ?? -1))
          : toHeartbeatSource(heartbeatById.get(c.heartbeatId ?? -1));

    const maintenance =
      c.kind === "service"
        ? serviceSpan(coverage, c.serviceId, now)
        : c.kind === "server"
          ? serverSpan(coverage, c.serverId, now)
          : serverSpan(coverage, heartbeatById.get(c.heartbeatId ?? -1)?.serverId ?? null, now);

    // A service whose host is covered AND down is degraded, not broken.
    const dependent = c.kind === "service" && c.serviceId !== null && dependentServiceIds.has(c.serviceId);

    const rows: ProbeRow[] =
      c.kind === "service"
        ? (checksByService.get(c.serviceId ?? -1) ?? [])
        : c.kind === "server"
          ? (checksByServer.get(c.serverId ?? -1) ?? [])
          : [];

    const buckets = bucketHistory(rows, fromMs, now.getTime(), days);
    const hasData = rows.length > 0;
    const totalMs = buckets.reduce((n, b) => n + b.upMs + b.maintenanceMs + b.downMs, 0);
    // Maintenance is counted as neither up nor down: it is removed from the
    // denominator, which is what every status page operator means by "uptime
    // excluding maintenance".
    const accountable = totalMs - buckets.reduce((n, b) => n + b.maintenanceMs, 0);
    const upMs = buckets.reduce((n, b) => n + b.upMs, 0);
    const uptimePercent = accountable > 0 ? round2((upMs / accountable) * 100) : hasData ? 100 : 0;

    const sslRows = [
      ...(c.serviceId !== null ? (sslByService.get(c.serviceId) ?? []) : []),
      ...(c.serverId !== null ? (sslByServer.get(c.serverId) ?? []) : []),
    ];
    const worst = worstSsl(sslRows);

    const history: PublicHistorySegment[] = row.showHistory
      ? buckets.map((b, i) => ({
          day: dayLabels[i] ?? dayLabel(fromBucketStart + i * DAY_MS),
          upMinutes: Math.round(b.upMs / 60_000),
          maintenanceMinutes: Math.round(b.maintenanceMs / 60_000),
          status: b.sawOutage ? "down" : b.sawMaintenance ? "under_maintenance" : b.upMs > 0 ? "operational" : "unknown",
        }))
      : [];

    components.push({
      name: c.displayName,
      description: c.description,
      status: componentStatus(source?.status ?? "unknown", !!maintenance, dependent),
      uptimePercent: row.showUptime ? uptimePercent : 100,
      hasData,
      currentlyDown: source?.status === "down" && !maintenance && !dependent,
      underMaintenance: !!maintenance,
      lastCheckedAt: source?.lastCheckedAt?.toISOString() ?? null,
      ssl: row.showSsl ? worst : null,
      history,
    });
  }

  // Banners only for windows that touch a component this page lists. A window on
  // an unlisted host must not appear, must not be countable, and must not change
  // any number on this page.
  const listedServerIds = new Set(visible.map((c) => c.serverId).filter((x): x is number => x !== null));
  const listedServiceIds = new Set(visible.map((c) => c.serviceId).filter((x): x is number => x !== null));
  const nameForServer = new Map<number, string>();
  const nameForService = new Map<number, string>();
  for (const c of visible) {
    if (c.serverId !== null) nameForServer.set(c.serverId, c.displayName);
    if (c.serviceId !== null) nameForService.set(c.serviceId, c.displayName);
  }

  const maintenance: PublicMaintenanceBanner[] = [];
  for (const b of coverage.banners) {
    // `showOnStatusPages:false` is the operator saying "this one stays internal".
    if (!b.showOnStatusPages) continue;
    const affects: string[] = [];
    for (const id of b.serverIds) {
      const n = nameForServer.get(id);
      if (n) affects.push(n);
    }
    for (const id of b.serviceIds) {
      const n = nameForService.get(id);
      if (n) affects.push(n);
    }
    if (!affects.length && !b.coversEverything) continue;
    if (b.coversEverything) affects.push(...visible.map((c) => c.displayName));
    maintenance.push({
      name: b.name,
      description: b.description,
      startsAt: b.startsAt.toISOString(),
      endsAt: b.endsAt.toISOString(),
      state: b.startsAt.getTime() <= now.getTime() ? "active" : "scheduled",
      affects: [...new Set(affects.filter(Boolean))],
    });
  }
  maintenance.sort((a, x) => a.startsAt.localeCompare(x.startsAt));

  // "We know about it": an acknowledged open escalation on a listed component is
  // a public statement that someone is on it. Names only — never emails.
  const acknowledged = await publicAckNotes(visible);

  const overall = overallStatus(components);
  // T4-MSP white-label: the tenant's brand line under the page. Only when MSP
  // is on — flag-off the payload keeps exactly its pre-tenancy shape.
  let brand: string | undefined;
  if (await isMspEnabled()) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: row.tenantId },
      select: { brandingJson: true },
    });
    const b = tenant ? parseBranding(tenant.brandingJson) : {};
    if (b.statusPageBrand) brand = b.statusPageBrand;
  }
  return {
    payload: {
      name: row.name,
      slug: row.slug,
      headline: row.headline,
      description: row.description,
      accentColor: row.accentColor,
      logoUrl: row.logoUrl,
      ...(brand !== undefined ? { brand } : {}),
      generatedAt: now.toISOString(),
      historyDays: days,
      showUptime: row.showUptime,
      showHistory: row.showHistory,
      showSsl: row.showSsl,
      overall,
      components,
      maintenance,
      acknowledged,
    },
    maxAgeSeconds: env.STATUS_PAGE_CACHE_SECONDS,
  };
}

/**
 * Acknowledged-but-open incidents on listed components. Deliberately restricted
 * to components of this page and to the acknowledgement's own display name: the
 * escalation run itself (title, summary, policy) can quote hostnames and internal
 * detail, so it is not surfaced here at all.
 */
async function publicAckNotes(
  visible: StatusPageRow["components"],
): Promise<PublicStatusPageResponse["acknowledged"]> {
  const serverIds = visible.map((c) => c.serverId).filter((x): x is number => x !== null);
  const serviceIds = visible.map((c) => c.serviceId).filter((x): x is number => x !== null);
  if (serverIds.length === 0 && serviceIds.length === 0) return [];
  const runs = await prisma.escalationRun.findMany({
    where: {
      status: "acknowledged",
      acknowledgedAt: { gte: new Date(Date.now() - DAY_MS) },
      OR: [...(serverIds.length ? [{ serverId: { in: serverIds } }] : []), ...(serviceIds.length ? [{ serviceId: { in: serviceIds } }] : [])],
    },
    select: { serverId: true, serviceId: true, acknowledgedAt: true, acknowledgedBy: true },
    orderBy: { acknowledgedAt: "desc" },
    take: 20,
  });
  // Two maps, not one: server and service ids are independent sequences, so a
  // single numeric map would answer "run about server 7" with the name of the
  // component that lists SERVICE 7. Wrong label, wrong incident.
  const nameForServer = new Map<number, string>();
  const nameForService = new Map<number, string>();
  for (const c of visible) {
    if (c.serverId !== null) nameForServer.set(c.serverId, c.displayName);
    if (c.serviceId !== null) nameForService.set(c.serviceId, c.displayName);
  }
  return runs
    .map((r) => {
      const component =
        (r.serverId !== null ? nameForServer.get(r.serverId) : undefined) ??
        (r.serviceId !== null ? nameForService.get(r.serviceId) : undefined) ??
        null;
      if (!component || !r.acknowledgedAt) return null;
      return {
        component,
        acknowledgedAt: r.acknowledgedAt.toISOString(),
        // The stored value is an email; a public page must not publish addresses.
        acknowledgedBy: "the operations team",
      };
    })
    .filter((x): x is PublicStatusPageResponse["acknowledged"][number] => x !== null);
}

function overallStatus(components: PublicComponentDto[]): PublicComponentStatus {
  if (components.some((c) => c.status === "down" || c.currentlyDown)) return "down";
  if (components.some((c) => c.status === "degraded")) return "degraded";
  if (components.every((c) => c.status === "under_maintenance")) return "under_maintenance";
  if (components.some((c) => c.status === "under_maintenance")) return "degraded";
  if (components.every((c) => c.status === "unknown")) return "unknown";
  return "operational";
}

function worstSsl(rows: { validTo: Date | null; daysRemaining: number | null; status: string }[]) {
  if (rows.length === 0) return null;
  // SSL_STATUSES: valid | expiring_soon | expired | error | unknown.
  const invalid = rows.filter((r) => r.status === "expired" || r.status === "error");
  const worst =
    invalid[0] ??
    rows.slice().sort((a, b) => (a.daysRemaining ?? 9999) - (b.daysRemaining ?? 9999))[0];
  if (!worst) return null;
  return {
    valid: worst.status === "valid" || worst.status === "expiring_soon",
    expiresAt: worst.validTo?.toISOString() ?? null,
    daysRemaining: worst.daysRemaining,
  };
}

function toSource(s: { lastStatus: string; lastCheckedAt: Date | null } | undefined): SourceRow | null {
  if (!s) return null;
  return { status: s.lastStatus, lastCheckedAt: s.lastCheckedAt };
}

function toHeartbeatSource(h: { status: string; lastPingAt: Date | null } | undefined): SourceRow | null {
  if (!h) return null;
  // A heartbeat's own vocabulary, mapped onto the probe one: `down` is a missed
  // deadline, `late` is a warning. `new`/`paused` are not outages.
  return { status: h.status === "down" ? "down" : h.status === "late" ? "degraded" : "up", lastCheckedAt: h.lastPingAt };
}

/*
 * Both helpers answer "does a window the page may publish cover this?", so they
 * filter on showOnStatusPages as well as on the target lists. That is the honest
 * reading of the flag: a window the operator marked internal does not merely lose
 * its banner — its downtime is not announced either, and still counts against
 * uptime, exactly as if no window existed. (Alert suppression is unaffected: that
 * reads the coverage maps in store.ts, not these.)
 */
function serverSpan(coverage: Awaited<ReturnType<typeof loadCoverage>>, serverId: number | null, now: Date) {
  if (serverId === null) return null;
  return coverage.banners.find(
    (b) => b.showOnStatusPages && b.startsAt <= now && b.endsAt > now && (b.coversEverything || b.serverIds.includes(serverId)),
  ) ?? null;
}

function serviceSpan(coverage: Awaited<ReturnType<typeof loadCoverage>>, serviceId: number | null, now: Date) {
  if (serviceId === null) return null;
  return coverage.banners.find(
    (b) => b.showOnStatusPages && b.startsAt <= now && b.endsAt > now && (b.coversEverything || b.serviceIds.includes(serviceId)),
  ) ?? null;
}

/** Bucket 0 is the OLDEST day, so the bar reads left-to-right through time. */
function dayLabel(dayStartMs: number): string {
  return new Date(dayStartMs).toISOString().slice(0, 10);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function groupBy<T>(rows: T[], key: (r: T) => number | null): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (k === null) continue;
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}
