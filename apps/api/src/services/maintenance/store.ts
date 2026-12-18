import type { QuietHoursEntry } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { isQuietAt, nextAwakeInstant } from "./quiet-hours.js";

/**
 * Which maintenance window (if any) covers a server or a service, and what that
 * means for alert dispatch.
 *
 * ── Why a cache ────────────────────────────────────────────────────────────
 * `runAll()` probes every server each PING_INTERVAL_MS and each probe wants to
 * know whether it is covered. Resolving windows per probe would be a query per
 * server per minute with a tag join on top. The whole coverage map — normally a
 * handful of windows — is resolved once per tick instead.
 *
 * Staleness cannot stretch a window: the map stores the spans themselves and
 * every decision compares `now` against the real instants, so at worst a window
 * that just started is honoured one TTL late. `invalidateCoverageCache()` runs
 * after any window mutation so the UI reacts immediately.
 *
 * ── Dependent suppression ──────────────────────────────────────────────────
 * "The host is down, so stop paging me about the services on it." A service's
 * host is found by matching Service.serverIp against Server.ip — the relation the
 * inventory already uses; there is no FK to follow. Only a host that is actually
 * DOWN suppresses its dependents: a host sitting quietly inside a window while
 * healthy must not silence a service that independently broke.
 *
 * ── How scope is read ──────────────────────────────────────────────────────
 *   server → the listed servers
 *   tag    → every server AND every service carrying any listed tag
 *   all    → every server and every service (stored as no target rows)
 */

/** A materialised span that remembers which window produced it. */
export interface CoverageSpan {
  startsAt: Date;
  endsAt: Date;
  windowId: number;
  windowName: string;
  suppressDependents: boolean;
}

/** A window currently worth showing as a banner. */
export interface BannerRow {
  occurrenceId: number;
  windowId: number;
  name: string;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  serverIds: number[];
  serviceIds: number[];
  /** True for a scope:"all" window, which covers every component on a page. */
  coversEverything: boolean;
  /**
   * Publishable on a status page. The admin UI lists every active window; only
   * the public projection honours this flag, so an internal-only window is
   * invisible to the anonymous surface but not to the operator who wrote it.
   */
  showOnStatusPages: boolean;
}

/** A coverage span that also remembers WHICH host it came from. */
export interface HostSpan extends CoverageSpan {
  serverId: number;
}

export interface Coverage {
  byServer: Map<number, CoverageSpan[]>;
  byService: Map<number, CoverageSpan[]>;
  /**
   * serverIp → live windows that silence the services on that host. Keyed by IP
   * because that is the only handle a Service row has on its host.
   */
  dependentHosts: Map<string, HostSpan[]>;
  banners: BannerRow[];
  /** Set while a scope:"all" window with suppressAlerts is live. */
  globalSpan: CoverageSpan | null;
  resolvedAt: Date;
}

export const EMPTY_COVERAGE: Coverage = {
  byServer: new Map(),
  byService: new Map(),
  dependentHosts: new Map(),
  banners: [],
  globalSpan: null,
  resolvedAt: new Date(0),
};

let cache: Coverage = EMPTY_COVERAGE;
let cacheExpiresAt = 0;

/** Drop the memoised map. Called after any window write, and by the tests. */
export function invalidateCoverageCache(): void {
  cache = EMPTY_COVERAGE;
  cacheExpiresAt = 0;
}

const TTL_MS = 15_000;
/** Nothing older than this can matter to "right now". */
const STALE_MS = 24 * 3600_000;

/**
 * How far ahead to load. Coverage is a "right now" map, but a window the operator
 * has already scheduled is worth publishing BEFORE it starts — that is the whole
 * point of a status-page maintenance banner and of `state: "scheduled"`.
 *
 * The bound is the materialisation horizon (MAINTENANCE_OCCURRENCE_HORIZON_HOURS),
 * which is exactly how far ahead the sweeper expands recurring windows, so this
 * never invents a wider scan than the rows that can exist. Unstarted spans cannot
 * suppress anything: every decision compares `now` with `isLive`, which requires
 * `startsAt <= now`.
 */
function upcomingHorizon(): number {
  return env.MAINTENANCE_OCCURRENCE_HORIZON_HOURS * 3600_000;
}

interface OccRow {
  id: number;
  startsAt: Date;
  endsAt: Date;
  windowId: number;
  window: {
    name: string;
    description: string | null;
    scope: string;
    suppressAlerts: boolean;
    suppressDependents: boolean;
    showOnStatusPages: boolean;
    tenantId: number;
  };
  targets: { kind: string; targetId: number }[];
}

/** The sentinel row a scope:"all" window's occurrence carries. */
const ALL_TARGET_ID = 0;

/**
 * Resolve every live-or-recent occurrence into a coverage map.
 *
 * Reads occurrence + occurrence-target rows, not window definitions: the sweeper
 * has already decided WHEN each window happens (DST shifts included), so this
 * stays two indexed range queries. `at` doubles as the clock the TTL is measured
 * against; tests pass an explicit instant plus `force` to step past a memo.
 *
 * Tag membership is deliberately resolved here rather than baked into the
 * occurrence rows: a host labelled five minutes into a nightly window must be
 * covered by it, and it must stop being covered when the tag comes off. An
 * occurrence is frozen time at the level of WHEN, not of WHO.
 */
export async function loadCoverage(at: Date = new Date(), opts: { force?: boolean } = {}): Promise<Coverage> {
  if (!opts.force && cache !== EMPTY_COVERAGE && at.getTime() < cacheExpiresAt) return cache;

  const rows: OccRow[] = await prisma.maintenanceOccurrence.findMany({
    where: {
      endsAt: { gt: new Date(at.getTime() - STALE_MS) },
      // Live AND scheduled-ahead (see `upcomingHorizon`): the banners need what is
      // coming, and every suppression decision still compares `now` with isLive.
      startsAt: { lte: new Date(at.getTime() + upcomingHorizon()) },
      window: { enabled: true },
    },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      windowId: true,
      window: {
        select: {
          name: true,
          description: true,
          scope: true,
          suppressAlerts: true,
          suppressDependents: true,
          showOnStatusPages: true,
          tenantId: true,
        },
      },
      targets: { select: { kind: true, targetId: true } },
    },
    orderBy: { startsAt: "asc" },
  });

  const byServer = new Map<number, CoverageSpan[]>();
  const byService = new Map<number, CoverageSpan[]>();
  const dependentHosts = new Map<string, HostSpan[]>();
  const banners: BannerRow[] = [];
  let globalSpan: CoverageSpan | null = null;
  // One env read; keeps every tenant rule below at zero cost when off.
  const { isMspEnabled, DEFAULT_TENANT_ID } = await import("../../lib/tenant.js");
  const mspOn = await isMspEnabled();
  // Lazily-filled per-tenant id lists, only fetched if a scoped "all"
  // occurrence (non-default tenant) actually exists.
  let tenantIdsLoaded = false;
  const tenantServerIds = new Map<number, number[]>();
  const tenantServiceIds = new Map<number, number[]>();
  const serverTenantById = new Map<number, number>();
  const serviceTenantById = new Map<number, number>();
  const ensureTenantIdsLoaded = async () => {
    if (tenantIdsLoaded || !mspOn) return;
    tenantIdsLoaded = true;
    // Loaded whenever MSP is on: tag names are a shared vocabulary, windows
    // may only silence tag-wearing rows inside their OWN tenant, and a target
    // that moved tenants stops being covered. Two light indexed queries,
    // memoized with the coverage map itself.
    const [srvs, svcs] = await Promise.all([
      prisma.server.findMany({ where: { deletedAt: null }, select: { id: true, tenantId: true } }),
      prisma.service.findMany({ where: { deletedAt: null }, select: { id: true, tenantId: true } }),
    ]);
    for (const sv of srvs) pushList(tenantServerIds, sv.tenantId, sv.id);
    for (const sv of svcs) pushList(tenantServiceIds, sv.tenantId, sv.id);
    for (const sv of srvs) serverTenantById.set(sv.id, sv.tenantId);
    for (const sv of svcs) serviceTenantById.set(sv.id, sv.tenantId);
  };
  await ensureTenantIdsLoaded();

  const spanOf = (r: OccRow): CoverageSpan => ({
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    windowId: r.windowId,
    windowName: r.window.name,
    suppressDependents: r.window.suppressDependents,
  });

  // Tag scope means "everything wearing these tags", hosts and services alike,
  // resolved against CURRENT membership.
  const tagIds = new Set<number>();
  for (const r of rows) {
    for (const t of r.targets) if (t.kind === "tag") tagIds.add(t.targetId);
  }

  const serverIdsByTag = new Map<number, number[]>();
  const serviceIdsByTag = new Map<number, number[]>();
  if (tagIds.size > 0) {
    const taggedServers = await prisma.server.findMany({
      where: { deletedAt: null, tags: { some: { tagId: { in: [...tagIds] } } } },
      select: { id: true, tags: { select: { tagId: true } } },
    });
    for (const srv of taggedServers) for (const t of srv.tags) pushList(serverIdsByTag, t.tagId, srv.id);

    const taggedServices = await prisma.service.findMany({
      where: { deletedAt: null, tags: { some: { tagId: { in: [...tagIds] } } } },
      select: { id: true, tags: { select: { tagId: true } } },
    });
    for (const svc of taggedServices) for (const t of svc.tags) pushList(serviceIdsByTag, t.tagId, svc.id);
  }

  // Host IPs, so a covered host can be matched to the services that run on it.
  const hostIpById = new Map<number, string>();
  const hostIds = new Set<number>();
  for (const r of rows) {
    if (!r.window.suppressAlerts || !r.window.suppressDependents) continue;
    for (const t of r.targets) {
      if (t.kind === "server") hostIds.add(t.targetId);
      else if (t.kind === "tag")
        for (const id of serverIdsByTag.get(t.targetId) ?? []) {
          if (!mspOn || serverTenantById.get(id) === r.window.tenantId) hostIds.add(id);
        }
    }
  }
  if (hostIds.size > 0) {
    const hosts = await prisma.server.findMany({
      where: { id: { in: [...hostIds] }, deletedAt: null },
      select: { id: true, ip: true },
    });
    for (const h of hosts) hostIpById.set(h.id, h.ip);
  }

  for (const r of rows) {
    const span = spanOf(r);
    let targetServerIds: number[] = [];
    let targetServiceIds: number[] = [];
    let coversEverything = false;

    for (const t of r.targets) {
      if (t.kind === "all") {
        // T4-MSP: a NON-default tenant's scope:"all" window covers that
        // tenant's rows only — expanded to explicit ids here instead of
        // becoming a globalSpan. A scope:"all" window in the DEFAULT tenant
        // still spans the whole instance: it is the MSP declaring a maintenance
        // night for the box itself. Flag-off: unchanged global semantics.
        if (mspOn && r.window.tenantId !== DEFAULT_TENANT_ID) {
          targetServerIds = targetServerIds.concat(tenantServerIds.get(r.window.tenantId) ?? []);
          targetServiceIds = targetServiceIds.concat(tenantServiceIds.get(r.window.tenantId) ?? []);
          continue;
        }
        coversEverything = true;
        continue;
      }
      if (t.kind === "tag") {
        // MSP: tags are shared names, so a tag window silences only the rows
        // in the WINDOW's tenant. Flag-off: mspOn false, expansion unchanged.
        const sameserver = (id: number) => serverTenantById.get(id) === r.window.tenantId;
        const sameSvc = (id: number) => serviceTenantById.get(id) === r.window.tenantId;
        targetServerIds = targetServerIds.concat(
          mspOn ? (serverIdsByTag.get(t.targetId) ?? []).filter(sameserver) : (serverIdsByTag.get(t.targetId) ?? []),
        );
        targetServiceIds = targetServiceIds.concat(
          mspOn ? (serviceIdsByTag.get(t.targetId) ?? []).filter(sameSvc) : (serviceIdsByTag.get(t.targetId) ?? []),
        );
        continue;
      }
      // The row's own kind is authoritative ("server" and "service" are both
      // plain ids, so scope alone cannot tell them apart). MSP: a target that
      // moved out of the window's tenant stops being covered by it.
      if (t.kind === "server") {
        if (!mspOn || serverTenantById.get(t.targetId) === r.window.tenantId) targetServerIds.push(t.targetId);
      } else if (t.kind === "service") {
        if (!mspOn || serviceTenantById.get(t.targetId) === r.window.tenantId) targetServiceIds.push(t.targetId);
      }
    }
    targetServerIds = [...new Set(targetServerIds)];
    targetServiceIds = [...new Set(targetServiceIds)];

    // Live only, and the first live one: rows are ordered oldest-first and the map
    // keeps spans up to a day stale (for the incident re-arm bookkeeping), so
    // taking the first matching row could latch onto a window that ended yesterday
    // — and `isLive` would then reject it forever, silently un-suppressing a fleet
    // that has a live scope:"all" window.
    if (coversEverything && r.window.suppressAlerts && !globalSpan && isLive(span, at)) globalSpan = span;

    if (r.window.suppressAlerts) {
      for (const id of targetServerIds) pushList(byServer, id, span);
      for (const id of targetServiceIds) pushList(byService, id, span);
    }

    // Banners are collected for EVERY window, and `showOnStatusPages` rides
    // along: the admin UI must show an internal-only window ("what is suppressed
    // right now?") while the public projection filters on the flag. Dropping the
    // row here instead would hide an operator's own window from their own UI.
    banners.push({
      occurrenceId: r.id,
      windowId: r.windowId,
      name: r.window.name,
      description: r.window.description,
      startsAt: r.startsAt,
      endsAt: r.endsAt,
      serverIds: targetServerIds,
      serviceIds: targetServiceIds,
      coversEverything,
      showOnStatusPages: r.window.showOnStatusPages,
    });

    // Dependent suppression is keyed by the host's IP, because that is the only
    // handle a Service row has on the machine it runs on.
    if (r.window.suppressAlerts && r.window.suppressDependents) {
      for (const id of targetServerIds) {
        const ip = hostIpById.get(id);
        if (ip) pushHost(dependentHosts, ip, { ...span, serverId: id });
      }
      if (coversEverything) {
        // A fleet-wide window needs no per-host rows: every service is already
        // covered directly by `globalSpan`, so dependence adds nothing.
      }
    }
  }

  cache = { byServer, byService, dependentHosts, banners, globalSpan, resolvedAt: at };
  cacheExpiresAt = at.getTime() + TTL_MS;
  return cache;
}

function pushHost(map: Map<string, HostSpan[]>, key: string, span: HostSpan): void {
  const list = map.get(key);
  if (list) list.push(span);
  else map.set(key, [span]);
}

function liveHost(spans: HostSpan[] | undefined, now: Date): HostSpan | null {
  if (!spans) return null;
  return spans.find((s) => isLive(s, now)) ?? null;
}

function pushList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function isLive(span: CoverageSpan, now: Date): boolean {
  const t = now.getTime();
  // Half-open [startsAt, endsAt): a probe at exactly the end instant is an
  // outage again — the boundary the tests pin down.
  return t >= span.startsAt.getTime() && t < span.endsAt.getTime();
}

function live(spans: CoverageSpan[] | undefined, now: Date): CoverageSpan[] {
  if (!spans) return [];
  return spans.filter((s) => isLive(s, now));
}

/** Spans covering one server right now, including a fleet-wide window. */
export function serverSpans(coverage: Coverage, serverId: number, now: Date): CoverageSpan[] {
  const own = live(coverage.byServer.get(serverId), now);
  return coverage.globalSpan && isLive(coverage.globalSpan, now) ? [...own, coverage.globalSpan] : own;
}

/** Spans covering one service directly. Dependent suppression is separate. */
export function serviceSpans(coverage: Coverage, serviceId: number, now: Date): CoverageSpan[] {
  const own = live(coverage.byService.get(serviceId), now);
  return coverage.globalSpan && isLive(coverage.globalSpan, now) ? [...own, coverage.globalSpan] : own;
}

export interface SuppressionDecision {
  suppressed: boolean;
  /** Mirrored into StatusCheck.suppressedBy so history says why. */
  suppressedBy: "maintenance" | "dependent_host" | null;
  windowId: number | null;
  windowName: string | null;
  windowEndsAt: Date | null;
  /** The host whose downtime silenced this service. */
  dependentServerId: number | null;
  /** True only for genuine maintenance; dependent silencing is not maintenance. */
  underMaintenance: boolean;
}

export const NOT_SUPPRESSED: SuppressionDecision = {
  suppressed: false,
  suppressedBy: null,
  windowId: null,
  windowName: null,
  windowEndsAt: null,
  dependentServerId: null,
  underMaintenance: false,
};

function decide(span: CoverageSpan, extra: Partial<SuppressionDecision> = {}): SuppressionDecision {
  return {
    suppressed: true,
    suppressedBy: "maintenance",
    windowId: span.windowId,
    windowName: span.windowName,
    windowEndsAt: span.endsAt,
    dependentServerId: null,
    underMaintenance: true,
    ...extra,
  };
}

/** A server's alert dispatch stops while a window covers it. */
export function decideServerSuppression(coverage: Coverage, serverId: number, now: Date): SuppressionDecision {
  const span = serverSpans(coverage, serverId, now)[0];
  return span ? decide(span) : NOT_SUPPRESSED;
}

/**
 * A service is silenced either by a window covering it directly, or because a
 * window covers its host and that host is currently down. "Currently down" is
 * supplied by the caller (`downHostsWithWindows`) so a service probe needs no
 * extra query of its own.
 */
export function decideServiceSuppression(
  coverage: Coverage,
  service: { id: number; serverIp: string | null },
  now: Date,
  downHosts: ReadonlyMap<string, number> = new Map(),
): SuppressionDecision {
  const direct = serviceSpans(coverage, service.id, now)[0];
  if (direct) return decide(direct);
  if (!service.serverIp || !downHosts.has(service.serverIp)) return NOT_SUPPRESSED;

  // A fleet-wide window already covers every service, so dependence is only
  // meaningful for server/tag scope; there it is keyed by the host's IP.
  const span = liveHost(coverage.dependentHosts.get(service.serverIp), now);
  if (!span) return NOT_SUPPRESSED;
  return decide(span, {
    suppressedBy: "dependent_host",
    // The service is not itself under maintenance — its host is. Labelling it
    // "dependent_host" keeps a status page honest about what is impacted.
    underMaintenance: false,
    dependentServerId: span.serverId,
  });
}

/**
 * Hosts that are currently down AND covered by a maintenance window — the set
 * whose services must be silenced. One query per probe sweep.
 *
 * A scope:"all" window silences every service directly (it is in
 * `globalSpan`, which `serviceSpans` already applies), so dependence adds
 * nothing there and this only considers explicitly scoped hosts.
 */
export async function downHostsWithWindows(
  at: Date = new Date(),
  coverage?: Coverage,
): Promise<Map<string, number>> {
  const cov = coverage ?? (await loadCoverage(at));
  const ips = [...cov.dependentHosts.keys()];
  if (ips.length === 0) return new Map();
  const liveIps = ips.filter((ip) => liveHost(cov.dependentHosts.get(ip), at) !== null);
  if (liveIps.length === 0) return new Map();

  const down = await prisma.server.findMany({
    where: { deletedAt: null, lastStatus: "down", ip: { in: liveIps } },
    select: { id: true, ip: true },
  });
  return new Map(down.map((h) => [h.ip, h.id]));
}

/**
 * Should this alert be silenced? The one question every caller asks, asked in
 * one place: a server covered by its window, or a service covered by its own
 * window or by its down host's window.
 *
 * Empty coverage (no windows at all, the normal case) costs no queries, so the
 * alert path pays nothing when nobody is doing maintenance.
 */
export async function decideAlertSuppression(
  target: { serverId?: number | null; serviceId?: number | null },
  now: Date = new Date(),
): Promise<SuppressionDecision> {
  const coverage = await loadCoverage(now);
  if (!coverage.globalSpan && coverage.byServer.size === 0 && coverage.byService.size === 0 && coverage.dependentHosts.size === 0) {
    return NOT_SUPPRESSED;
  }
  if (target.serviceId != null) {
    if (target.serverId != null || coverage.dependentHosts.size === 0) {
      return decideServiceSuppression(coverage, { id: target.serviceId, serverIp: null }, now);
    }
    // Dependent suppression needs the service's host, which is the one fact not
    // on the event. Only fetched when a dependent-suppressing window exists.
    const svc = await prisma.service.findUnique({
      where: { id: target.serviceId },
      select: { serverIp: true },
    });
    const down = svc?.serverIp ? await downHostsWithWindows(now, coverage) : new Map<string, number>();
    return decideServiceSuppression(coverage, { id: target.serviceId, serverIp: svc?.serverIp ?? null }, now, down);
  }
  if (target.serverId != null) return decideServerSuppression(coverage, target.serverId, now);
  return NOT_SUPPRESSED;
}

/**
 * Quiet-hours gate for one delivery attempt. Quiet hours DEFER rather than drop:
 * dropping a critical alert because of a schedule is how outages go unnoticed.
 */
export function applyQuietHours(
  quietHours: QuietHoursEntry[] | null | undefined,
  quietTimezone: string,
  now: Date,
): { send: true } | { send: false; nextAttemptAt: Date; reason: string } {
  if (!isQuietAt(quietHours, now, quietTimezone)) return { send: true };
  const next = nextAwakeInstant(quietHours, now, quietTimezone);
  if (!next) {
    // Always-quiet channel: retry later rather than suppress forever.
    return {
      send: false,
      nextAttemptAt: new Date(now.getTime() + 15 * 60_000),
      reason: "Channel quiet hours cover every moment; retrying in 15 minutes",
    };
  }
  return {
    send: false,
    nextAttemptAt: next,
    reason: `Channel quiet hours (${quietTimezone}) until ${next.toISOString()}`,
  };
}
