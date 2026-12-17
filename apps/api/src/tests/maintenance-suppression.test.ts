import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { prisma } from "../db.js";
import {
  decideAlertSuppression,
  decideServerSuppression,
  decideServiceSuppression,
  downHostsWithWindows,
  invalidateCoverageCache,
  loadCoverage,
  serverSpans,
  serviceSpans,
  NOT_SUPPRESSED,
} from "../services/maintenance/store.js";
import { materializeOccurrences, refreshOccurrences } from "../services/maintenance/windows.service.js";
import { runCheck } from "../services/status.service.js";

/**
 * Suppression semantics (T1-3) — the behaviour an operator actually judges this
 * feature by: what goes quiet, what stays visible, and why.
 *
 * The rule the whole suite exists to pin:
 *   a window silences alert DELIVERY and nothing else. The probe still runs, the
 *   StatusCheck row is still written, and it carries windowId + suppressedBy so
 *   history reads "maintenance", not "outage" and not a silent gap.
 */

const HOST_IP = "127.0.0.1";
const HOST2_IP = "127.0.0.2";
const MIN = 60_000;

let hostId = 0;
let host2Id = 0;
let svcOnHostId = 0;
let svcOnHost2Id = 0;
let tagId = 0;
const windowIds: number[] = [];
const now = () => new Date();

/** Create a one-off window that is live at `at`, covering the given targets. */
async function makeWindow(opts: {
  name: string;
  scope: "server" | "service" | "tag" | "all";
  targets?: { kind: "server" | "service" | "tag"; targetId: number }[];
  startsAt?: Date;
  endsAt?: Date;
  suppressAlerts?: boolean;
  suppressDependents?: boolean;
  enabled?: boolean;
}) {
  const startsAt = opts.startsAt ?? new Date(Date.now() - 5 * MIN);
  const endsAt = opts.endsAt ?? new Date(Date.now() + 55 * MIN);
  const w = await prisma.maintenanceWindow.create({
    data: {
      name: opts.name,
      kind: "one_off",
      timezone: "UTC",
      durationMinutes: 60,
      startsAt,
      endsAt,
      scope: opts.scope,
      targets: {
        createMany: {
          data: opts.scope === "all" ? [] : (opts.targets ?? []),
          skipDuplicates: true,
        },
      },
      suppressAlerts: opts.suppressAlerts ?? true,
      suppressDependents: opts.suppressDependents ?? true,
      enabled: opts.enabled ?? true,
    },
  });
  windowIds.push(w.id);
  await materializeOccurrences(w.id);
  invalidateCoverageCache();
  return w;
}

beforeAll(async () => {
  await Promise.all([prisma.statusCheck.deleteMany({}), prisma.maintenanceWindow.deleteMany({})]);
  const host = await prisma.server.create({
    // Closed loopback port → probe is refused at once and reports "down".
    data: { hostname: "maint-host.test.example.com", ip: HOST_IP, sshPort: 1, username: "ops" },
  });
  hostId = host.id;
  const host2 = await prisma.server.create({
    data: { hostname: "maint-host2.test.example.com", ip: HOST2_IP, sshPort: 1, username: "ops" },
  });
  host2Id = host2.id;
  const tag = await prisma.tag.create({ data: { name: `maint-tag-${Date.now()}` } });
  tagId = tag.id;
  const a = await prisma.service.create({
    data: { serviceName: "maint-api-on-host", serverIp: HOST_IP, healthUrl: "http://127.0.0.1:1/healthz" },
  });
  svcOnHostId = a.id;
  const b = await prisma.service.create({
    data: { serviceName: "maint-api-on-host2", serverIp: HOST2_IP, healthUrl: "http://127.0.0.1:1/healthz" },
  });
  svcOnHost2Id = b.id;
  await prisma.serviceTag.create({ data: { serviceId: svcOnHostId, tagId } });
  await prisma.serverTag.create({ data: { serverId: hostId, tagId } });
});

afterAll(async () => {
  await prisma.statusCheck.deleteMany({ where: { OR: [{ serverId: hostId }, { serviceId: svcOnHostId }, { serviceId: svcOnHost2Id }] } });
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
  await prisma.serviceTag.deleteMany({ where: { tagId } });
  await prisma.serverTag.deleteMany({ where: { tagId } });
  await prisma.service.deleteMany({ where: { id: { in: [svcOnHostId, svcOnHost2Id] } } });
  await prisma.tag.deleteMany({ where: { id: tagId } });
  await prisma.server.deleteMany({ where: { id: { in: [hostId, host2Id] } } });
  invalidateCoverageCache();
});

beforeEach(async () => {
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
  windowIds.length = 0;
  invalidateCoverageCache();
});

describe("coverage resolution", () => {
  it("resolves no coverage at all when no window exists, without inventing spans", async () => {
    const cov = await loadCoverage(now(), { force: true });
    expect(cov.globalSpan).toBeNull();
    expect(cov.byServer.size).toBe(0);
    expect(cov.byService.size).toBe(0);
    expect(cov.dependentHosts.size).toBe(0);
    expect(serverSpans(cov, hostId, now())).toEqual([]);
  });

  it("covers server-scope windows by server id", async () => {
    const w = await makeWindow({ name: "host patching", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const cov = await loadCoverage(now(), { force: true });
    expect(serverSpans(cov, hostId, now()).map((s) => s.windowId)).toEqual([w.id]);
    expect(serverSpans(cov, host2Id, now())).toEqual([]);
  });

  it("covers tag-scope windows for BOTH servers and services wearing the tag", async () => {
    await makeWindow({ name: "tagged fleet", scope: "tag", targets: [{ kind: "tag", targetId: tagId }] });
    const cov = await loadCoverage(now(), { force: true });
    expect(serverSpans(cov, hostId, now()).length).toBe(1);
    expect(serviceSpans(cov, svcOnHostId, now()).length).toBe(1);
    // The untagged service on host2 is untouched.
    expect(serviceSpans(cov, svcOnHost2Id, now())).toEqual([]);
  });

  it("treats a scope:all window as covering everything, hosts and services alike", async () => {
    const w = await makeWindow({ name: "fibre cut", scope: "all" });
    const cov = await loadCoverage(now(), { force: true });
    expect(cov.globalSpan?.windowId).toBe(w.id);
    expect(serverSpans(cov, host2Id, now()).map((s) => s.windowId)).toEqual([w.id]);
    expect(serviceSpans(cov, svcOnHost2Id, now()).length).toBe(1);
  });

  it("honours enabled:false — a disabled window silences nothing", async () => {
    await makeWindow({
      name: "cancelled",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
      enabled: false,
    });
    const cov = await loadCoverage(now(), { force: true });
    expect(serverSpans(cov, hostId, now())).toEqual([]);
  });

  it("stops covering the instant the occurrence ends, but still covers one second before", async () => {
    const startsAt = new Date(Date.now() - 10 * MIN);
    const endsAt = new Date(Date.now() + 10 * MIN);
    await makeWindow({ name: "boundary", scope: "server", targets: [{ kind: "server", targetId: hostId }], startsAt, endsAt });
    // Half-open [start, end): one millisecond before the end it still covers,
    // at the end instant the host is in an outage again.
    const cov = await loadCoverage(endsAt, { force: true });
    expect(serverSpans(cov, hostId, new Date(endsAt.getTime() - 1000)).length).toBe(1);
    expect(serverSpans(cov, hostId, endsAt)).toEqual([]);
    expect(decideServerSuppression(cov, hostId, endsAt)).toEqual(NOT_SUPPRESSED);
  });

  it("materializing twice does not create duplicate occurrences", async () => {
    const w = await makeWindow({ name: "materialised twice", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const before = await prisma.maintenanceOccurrence.count({ where: { windowId: w.id } });
    expect(before).toBe(1);
    await materializeOccurrences(w.id);
    await materializeOccurrences(w.id);
    expect(await prisma.maintenanceOccurrence.count({ where: { windowId: w.id } })).toBe(before);
  });
});

describe("decideServerSuppression", () => {
  it("reports nothing for an uncovered host", async () => {
    const cov = await loadCoverage(now(), { force: true });
    expect(decideServerSuppression(cov, hostId, now())).toEqual(NOT_SUPPRESSED);
  });

  it("labels a covered host maintenance and names the window and its end", async () => {
    const w = await makeWindow({ name: "kernel livepatch", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const d = decideServerSuppression(await loadCoverage(now(), { force: true }), hostId, now());
    expect(d).toMatchObject({
      suppressed: true,
      suppressedBy: "maintenance",
      windowId: w.id,
      windowName: "kernel livepatch",
      underMaintenance: true,
      dependentServerId: null,
    });
    expect(d.windowEndsAt).toBeInstanceOf(Date);
  });

  it("suppressAlerts:false records the window without silencing anything", async () => {
    await makeWindow({
      name: "visible but noisy",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
      suppressAlerts: false,
    });
    const cov = await loadCoverage(now(), { force: true });
    // No span is built for a non-suppressing window: the banner still shows
    // (banners come from the occurrence rows) but dispatch must not go quiet.
    expect(serverSpans(cov, hostId, now())).toEqual([]);
    expect(decideServerSuppression(cov, hostId, now()).suppressed).toBe(false);
  });
});

describe("decideServiceSuppression — dependent suppression", () => {
  it("a service is silenced by its own window (maintenance, not dependence)", async () => {
    const w = await makeWindow({ name: "svc restart", scope: "service", targets: [{ kind: "service", targetId: svcOnHostId }] });
    const d = decideServiceSuppression(await loadCoverage(now(), { force: true }), { id: svcOnHostId, serverIp: HOST_IP }, now());
    expect(d).toMatchObject({ suppressed: true, suppressedBy: "maintenance", windowId: w.id, underMaintenance: true });
  });

  it("a down, covered host silences the services on it — and calls it dependent_host, not maintenance", async () => {
    await makeWindow({ name: "host rebuild", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const cov = await loadCoverage(now(), { force: true });
    const down = new Map([[HOST_IP, hostId]]);
    const d = decideServiceSuppression(cov, { id: svcOnHostId, serverIp: HOST_IP }, now(), down);
    expect(d.suppressed).toBe(true);
    expect(d.suppressedBy).toBe("dependent_host");
    expect(d.underMaintenance).toBe(false);
    expect(d.dependentServerId).toBe(hostId);
    // The service itself is not under maintenance: the status page must be able
    // to say "impacted by host maintenance", not "this service is being worked on".
    expect(serviceSpans(cov, svcOnHostId, now())).toEqual([]);
  });

  it("a HEALTHY covered host does not silence its services", async () => {
    await makeWindow({ name: "quiet patching", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const cov = await loadCoverage(now(), { force: true });
    // Empty down-host set = the host answered the probe fine.
    const d = decideServiceSuppression(cov, { id: svcOnHostId, serverIp: HOST_IP }, now(), new Map());
    expect(d).toEqual(NOT_SUPPRESSED);
  });

  it("suppressDependents:false keeps the services talking while the host is windowed", async () => {
    await makeWindow({
      name: "host only",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
      suppressDependents: false,
    });
    const cov = await loadCoverage(now(), { force: true });
    expect(cov.dependentHosts.size).toBe(0);
    const d = decideServiceSuppression(cov, { id: svcOnHostId, serverIp: HOST_IP }, now(), new Map([[HOST_IP, hostId]]));
    expect(d).toEqual(NOT_SUPPRESSED);
  });

  it("an unrelated service on a different host is never silenced by another host's window", async () => {
    await makeWindow({ name: "host rebuild", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const cov = await loadCoverage(now(), { force: true });
    const d = decideServiceSuppression(cov, { id: svcOnHost2Id, serverIp: HOST2_IP }, now(), new Map([[HOST_IP, hostId]]));
    expect(d).toEqual(NOT_SUPPRESSED);
  });

  it("downHostsWithWindows only returns covered hosts that are actually down", async () => {
    await makeWindow({ name: "rebuild A", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    await prisma.server.update({ where: { id: hostId }, data: { lastStatus: "down" } });
    await prisma.server.update({ where: { id: host2Id }, data: { lastStatus: "up" } });
    const at = now();
    const cov = await loadCoverage(at, { force: true });
    const down = await downHostsWithWindows(at, cov);
    expect([...down.keys()]).toEqual([HOST_IP]);
    expect(down.get(HOST_IP)).toBe(hostId);
    await prisma.server.update({ where: { id: hostId }, data: { lastStatus: "unknown" } });
  });
});

describe("decideAlertSuppression (the dispatcher's single question)", () => {
  it("returns NOT_SUPPRESSED cheaply when no window exists at all", async () => {
    const d = await decideAlertSuppression({ serverId: hostId });
    expect(d).toEqual(NOT_SUPPRESSED);
  });

  it("answers for a server target", async () => {
    const w = await makeWindow({ name: "fw change", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    const d = await decideAlertSuppression({ serverId: hostId });
    expect(d.suppressed).toBe(true);
    expect(d.windowId).toBe(w.id);
  });

  it("looks up the service's host to answer dependent suppression", async () => {
    await makeWindow({ name: "hypervisor rebuild", scope: "server", targets: [{ kind: "server", targetId: hostId }] });
    await prisma.server.update({ where: { id: hostId }, data: { lastStatus: "down" } });
    const d = await decideAlertSuppression({ serviceId: svcOnHostId });
    expect(d.suppressed).toBe(true);
    expect(d.suppressedBy).toBe("dependent_host");
    await prisma.server.update({ where: { id: hostId }, data: { lastStatus: "unknown" } });
  });

  it("a target with neither server nor service is never suppressed", async () => {
    await makeWindow({ name: "fibre", scope: "all" });
    expect(await decideAlertSuppression({})).toEqual(NOT_SUPPRESSED);
  });
});

describe("the probe path keeps recording during a window", () => {
  it("writes a StatusCheck labelled maintenance instead of an unlabelled outage", async () => {
    await prisma.statusCheck.deleteMany({ where: { serverId: hostId } });
    await prisma.server.update({ where: { id: hostId }, data: { lastStatus: "unknown", downStreak: 0, notifiedDown: false } });
    const w = await makeWindow({ name: "labelled downtime", scope: "server", targets: [{ kind: "server", targetId: hostId }] });

    const first = await runCheck(hostId);
    expect(first?.status).toBe("down"); // closed port: genuinely down

    const rows = await prisma.statusCheck.findMany({ where: { serverId: hostId }, orderBy: { id: "asc" } });
    expect(rows.length).toBeGreaterThan(0); // NOT silently dropped
    expect(rows[rows.length - 1]).toMatchObject({ status: "down", windowId: w.id, suppressedBy: "maintenance" });

    // The host is down and it is maintenance, so nothing may shout yet:
    // notifiedDown stays false while covered.
    const srv = await prisma.server.findUnique({ where: { id: hostId }, select: { notifiedDown: true, lastStatus: true } });
    expect(srv?.notifiedDown).toBe(false);
    expect(srv?.lastStatus).toBe("down");
  });

  it("the same probe with no window writes an unlabelled outage row", async () => {
    await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
    windowIds.length = 0;
    invalidateCoverageCache();
    await prisma.statusCheck.deleteMany({ where: { serverId: hostId } });
    await prisma.server.update({ where: { id: hostId }, data: { lastStatus: "unknown", downStreak: 0, notifiedDown: false } });

    await runCheck(hostId);
    const rows = await prisma.statusCheck.findMany({ where: { serverId: hostId }, orderBy: { id: "asc" } });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[rows.length - 1]?.windowId).toBeNull();
    expect(rows[rows.length - 1]?.suppressedBy).toBeNull();
  });
});

describe("editing a LIVE window takes effect at once", () => {
  /*
   * Freezing an occurrence when it is created is what makes history trustworthy,
   * but applying the freeze to the row running right now means an edit silently
   * does nothing: the badge, the status-page banner and every suppression decision
   * keep reading the values the window had when it started.
   */
  it("shortening a live window shortends the span the probe path reads", async () => {
    const w = await makeWindow({
      name: "shorten-me",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
      endsAt: new Date(Date.now() + 55 * MIN),
    });
    expect(decideServerSuppression(await loadCoverage(now()), hostId, now()).suppressed).toBe(true);

    const sooner = new Date(Date.now() + 4 * MIN);
    await prisma.maintenanceWindow.update({ where: { id: w.id }, data: { endsAt: sooner, durationMinutes: 9 } });
    await refreshOccurrences(w.id);

    const decision = decideServerSuppression(await loadCoverage(now()), hostId, now());
    expect(decision.suppressed).toBe(true);
    expect(decision.windowEndsAt!.getTime()).toBeLessThanOrEqual(sooner.getTime() + 1_000);

    // And one minute past the new end it is an outage again, not still maintenance.
    const after = new Date(sooner.getTime() + 60_000);
    expect(decideServerSuppression(await loadCoverage(after, { force: true }), hostId, after).suppressed).toBe(false);
  });

  it("removing the only target from a live window stops suppressing it", async () => {
    const w = await makeWindow({
      name: "unlist-host",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
    });
    expect(decideServerSuppression(await loadCoverage(now()), hostId, now()).suppressed).toBe(true);

    await prisma.maintenanceWindowTarget.deleteMany({ where: { windowId: w.id } });
    await refreshOccurrences(w.id);

    expect(decideServerSuppression(await loadCoverage(now()), hostId, now()).suppressed).toBe(false);
  });

  it("adding a host to a live window suppresses the new host too", async () => {
    const w = await makeWindow({
      name: "add-host",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
    });
    expect(decideServerSuppression(await loadCoverage(now()), hostId, now()).suppressed).toBe(true);
    expect(decideServerSuppression(await loadCoverage(now()), host2Id, now()).suppressed).toBe(false);

    await prisma.maintenanceWindowTarget.create({ data: { windowId: w.id, kind: "server", targetId: host2Id } });
    await refreshOccurrences(w.id);

    expect(decideServerSuppression(await loadCoverage(now()), host2Id, now()).suppressed).toBe(true);
  });

  it("a window moved out of the current time stops suppressing immediately", async () => {
    const w = await makeWindow({
      name: "moved-away",
      scope: "server",
      targets: [{ kind: "server", targetId: hostId }],
    });
    expect(decideServerSuppression(await loadCoverage(now()), hostId, now()).suppressed).toBe(true);

    const later = new Date(Date.now() + 6 * 3_600_000);
    await prisma.maintenanceWindow.update({
      where: { id: w.id },
      data: { startsAt: later, endsAt: new Date(later.getTime() + 30 * MIN), durationMinutes: 30 },
    });
    await refreshOccurrences(w.id);

    expect(decideServerSuppression(await loadCoverage(now()), hostId, now()).suppressed).toBe(false);
    // The future occurrence is still there, so it will protect the host when due.
    const at = new Date(later.getTime() + 60_000);
    expect(decideServerSuppression(await loadCoverage(at, { force: true }), hostId, at).suppressed).toBe(true);
  });

  it("editing a live window leaves FINISHED occurrences exactly as they were", async () => {
    const past = new Date(Date.now() - 5 * 3_600_000);
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: "already-ran",
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 60,
        startsAt: past,
        endsAt: new Date(past.getTime() + 60 * MIN),
        scope: "server",
        targets: { createMany: { data: [{ kind: "server", targetId: hostId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id, past);
    const [before] = await prisma.maintenanceOccurrence.findMany({ where: { windowId: w.id } });
    expect(before).toBeDefined();
    const originalEnd = before!.endsAt.getTime();

    await prisma.maintenanceWindow.update({
      where: { id: w.id },
      data: { endsAt: new Date(past.getTime() + 90 * MIN), durationMinutes: 90 },
    });
    await refreshOccurrences(w.id);

    const [after] = await prisma.maintenanceOccurrence.findMany({ where: { windowId: w.id } });
    expect(after!.endsAt.getTime()).toBe(originalEnd);
  });
});
