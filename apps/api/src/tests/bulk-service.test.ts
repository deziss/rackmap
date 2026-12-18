import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { execResult, scanOutput } from "./patch-fixtures.js";

/**
 * Bulk / fleet actions against the real database (T2-3).
 *
 * Every operation is a fan-out over an existing single-host service, so the
 * things worth pinning down are the ones ONLY the bulk layer owns:
 *   - selection semantics (which hosts a filter actually selects),
 *   - the per-host result shape, including the reason a host was skipped,
 *   - that one host's failure cannot consume or truncate the batch,
 *   - the hard batch cap (a refusal naming the count, never a truncation),
 *   - audit: one row per mutation, plus one bulk.execute anchor per request.
 */

const mocks = vi.hoisted(() => ({
  connectToServer: vi.fn(),
  execPreferRoot: vi.fn(),
  execAsRoot: vi.fn(),
  /** runCheck is answered from this map when it holds the id (null = host vanished mid-batch). */
  runCheckStub: new Map<number, { status: string } | null>(),
}));
vi.mock("../services/ssh.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ssh.service.js")>();
  return { ...actual, connectToServer: mocks.connectToServer };
});
vi.mock("../services/status.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/status.service.js")>();
  return {
    ...actual,
    runCheck: (id: number) => (mocks.runCheckStub.has(id) ? Promise.resolve(mocks.runCheckStub.get(id)) : actual.runCheck(id)),
  };
});
vi.mock("../services/remote-exec.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/remote-exec.service.js")>();
  return { ...actual, execPreferRoot: mocks.execPreferRoot, execAsRoot: mocks.execAsRoot };
});

const { prisma } = await import("../db.js");
const { executeBulk, resolveBulkTargets, previewBulkTargets } = await import("../services/bulk.service.js");
const { generateHeartbeatToken } = await import("../services/heartbeat.service.js");
const { setLicenseTier, restoreLicense } = await import("./alert-test-utils.js");
const { SshError } = await import("../services/ssh.service.js");
const { AppError } = await import("../lib/errors.js");
const { BulkSelection } = await import("@inv/shared");
import type { AuditCtx } from "../lib/audit.js";

const ctx: AuditCtx = { actorId: null, actorEmail: "admin@inventory.local", ip: "192.0.2.210" };
const sel = (s: Parameters<typeof BulkSelection.parse>[0]) => BulkSelection.parse(s);

const ids: Record<string, number> = {};
let tagA = 0;
let tagB = 0;
let locX = 0;
let rackR = 0;

async function mk(key: string, data: { environment?: string; locationId?: number | null; rackId?: number | null; tags?: number[]; deleted?: boolean } = {}) {
  const s = await prisma.server.create({
    data: {
      hostname: `blk-${key}.example.com`,
      ip: `192.0.2.${150 + Object.keys(ids).length}`,
      username: "ops",
      environment: data.environment ?? "on-premise",
      locationId: data.locationId ?? null,
      rackId: data.rackId ?? null,
      deletedAt: data.deleted ? new Date() : null,
      tags: data.tags ? { create: data.tags.map((tagId) => ({ tagId })) } : undefined,
    },
  });
  ids[key] = s.id;
  return s.id;
}

/** ids a selection resolves to, in the service's own ordering. */
async function resolved(s: Parameters<typeof BulkSelection.parse>[0]) {
  return (await resolveBulkTargets(sel(s))).servers.map((x) => x.id);
}

async function auditCount(action: string, entityId?: string) {
  return prisma.auditLog.count({ where: { action, ...(entityId ? { entityId } : {}) } });
}

beforeAll(async () => {
  tagA = (await prisma.tag.create({ data: { name: "blk-a" } })).id;
  tagB = (await prisma.tag.create({ data: { name: "blk-b" } })).id;
  locX = (await prisma.location.create({ data: { name: "blk-loc-x" } })).id;
  rackR = (await prisma.rack.create({ data: { name: "blk-rack-r", locationId: locX } })).id;

  await mk("a-onprem", { tags: [tagA], environment: "on-premise", locationId: locX });
  await mk("a-cloud", { tags: [tagA], environment: "cloud" });
  await mk("b-cloud", { tags: [tagB], environment: "cloud" });
  await mk("ab-onprem", { tags: [tagA, tagB], environment: "on-premise", locationId: locX, rackId: rackR });
  await mk("plain", {});
  await mk("gone", { tags: [tagA], deleted: true });
});

afterAll(async () => {
  //FK order, children first: servers reference racks, racks reference locations.
  await prisma.maintenanceWindow.deleteMany({ where: { name: { startsWith: "blk-" } } });
  await prisma.heartbeat.deleteMany({ where: { name: { startsWith: "blk-" } } });
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "blk-" } } });
  await prisma.rack.deleteMany({ where: { name: { startsWith: "blk-" } } });
  await prisma.location.deleteMany({ where: { name: { startsWith: "blk-" } } });
  await prisma.tag.deleteMany({ where: { name: { startsWith: "blk-" } } });
});

beforeEach(() => {
  mocks.connectToServer.mockReset();
  mocks.execPreferRoot.mockReset();
  mocks.execAsRoot.mockReset();
});

afterEach(async () => {
  await prisma.auditLog.deleteMany({ where: { actorEmail: "admin@inventory.local", action: "bulk.execute" } });
});

// ─── Selection ───────────────────────────────────────────────────────────────

describe("selection resolution", () => {
  it("ORs the values inside one dimension", async () => {
    expect(await resolved({ tagIds: [tagA, tagB] })).toEqual(
      [ids["a-onprem"]!, ids["a-cloud"]!, ids["b-cloud"]!, ids["ab-onprem"]!].sort((a, b) => a - b),
    );
  });

  it("ANDs dimensions together and unions serverIds on top", async () => {
    expect(await resolved({ tagIds: [tagA], environments: ["cloud"] })).toEqual([ids["a-cloud"]!].sort((a, b) => a - b));
    const both = await resolved({ tagIds: [tagA], environments: ["cloud"], serverIds: [ids["plain"]!] });
    expect(both).toEqual(expect.arrayContaining([ids["a-cloud"]!, ids["plain"]!]));
    expect(both).toHaveLength(2);
  });

  it("subtracts excludeServerIds from the result, even when a filter matched", async () => {
    const r = await resolved({ tagIds: [tagA], excludeServerIds: [ids["a-cloud"]!] });
    expect(r).toEqual([ids["a-onprem"]!, ids["ab-onprem"]!].sort((a, b) => a - b));
  });

  it("selects by location and by rack", async () => {
    expect(await resolved({ locationIds: [locX] })).toEqual([ids["a-onprem"]!, ids["ab-onprem"]!].sort((a, b) => a - b));
    expect(await resolved({ rackIds: [rackR] })).toEqual([ids["ab-onprem"]]);
  });

  it("never selects a soft-deleted host", async () => {
    const r = await resolved({ serverIds: [ids["gone"]!] });
    expect(r).toEqual([]);
  });

  it("rejects an empty selection instead of meaning \"everything\"", async () => {
    await expect(resolved({})).rejects.toThrow(/at least one/i);
  });

  it("refuses a selection over the cap, naming the count (never truncating)", async () => {
    await expect(resolveBulkTargets(sel({ tagIds: [tagA, tagB] }), 3)).rejects.toThrow(/matches 4 servers, more than the 3/);
  });

  it("preview reports the cap instead of throwing, and names the limit", async () => {
    const p = await previewBulkTargets(sel({ tagIds: [tagA, tagB] }), 3);
    expect(p.overCap).toBe(true);
    expect(p.maxTargets).toBe(3);
    expect(p.selection.count).toBe(3);
  });
});

// ─── Tags ────────────────────────────────────────────────────────────────────

describe("bulk tag add / remove", () => {
  it("adds the tag to every matched host and writes one server.update per change", async () => {
    const before = await auditCount("server.update");
    const res = await executeBulk(
      { operation: "tag_add", selection: sel({ serverIds: [ids["plain"]!, ids["a-cloud"]!] }), tagIds: [tagB] },
      ctx,
    );
    expect(res.summary).toEqual({ total: 2, succeeded: 2, failed: 0, skipped: 0 });
    for (const id of [ids["plain"]!, ids["a-cloud"]!]) {
      const tags = await prisma.serverTag.findMany({ where: { serverId: id }, select: { tagId: true } });
      expect(tags.map((t) => t.tagId)).toContain(tagB);
    }
    // a-cloud already had nothing else → still a change (tagB added); plain too.
    expect(await auditCount("server.update")).toBe(before + 2);
    // Existing membership is preserved, not replaced: ab-onprem keeps both tags when tagA is re-added.
    const keep = await executeBulk({ operation: "tag_add", selection: sel({ serverIds: [ids["ab-onprem"]!] }), tagIds: [tagA] }, ctx);
    expect(keep.summary.skipped).toBe(1);
    expect(keep.results[0]!.skippedReason).toBe("no_change");
  });

  it("removes only the named tag and reports a host that did not have it as skipped", async () => {
    // Make the precondition explicit: `plain` carries no tagB here (the add
    // test above gave it one), so its removal is a real no-op.
    await prisma.serverTag.deleteMany({ where: { serverId: ids["plain"]!, tagId: tagB } });
    const res = await executeBulk(
      { operation: "tag_remove", selection: sel({ serverIds: [ids["ab-onprem"]!, ids["plain"]!] }), tagIds: [tagB] },
      ctx,
    );
    const byId = Object.fromEntries(res.results.map((r) => [r.serverId, r]));
    expect(byId[ids["ab-onprem"]!]!.status).toBe("succeeded");
    expect(byId[ids["plain"]!]!.status).toBe("skipped");
    expect(byId[ids["plain"]!]!.skippedReason).toBe("no_change");
    const remaining = await prisma.serverTag.findMany({ where: { serverId: ids["ab-onprem"]! }, select: { tagId: true } });
    expect(remaining.map((t) => t.tagId)).toEqual([tagA]);
  });

  it("refuses the whole request when a named tag no longer exists", async () => {
    await expect(
      executeBulk({ operation: "tag_add", selection: sel({ serverIds: [ids["plain"]!] }), tagIds: [999_999] }, ctx),
    ).rejects.toThrow(/no longer exist/);
    expect(await prisma.serverTag.findMany({ where: { serverId: ids["plain"]!, tagId: 999_999 } })).toHaveLength(0);
  });

  it("writes exactly one bulk.execute audit row naming the operation and outcomes", async () => {
    await prisma.auditLog.deleteMany({ where: { action: "bulk.execute" } });
    await executeBulk({ operation: "tag_add", selection: sel({ serverIds: [ids["plain"]!] }), tagIds: [tagA] }, ctx);
    const rows = await prisma.auditLog.findMany({ where: { action: "bulk.execute" }, select: { afterJson: true, actorEmail: true, actorId: true } });
    expect(rows).toHaveLength(1);
    const after = JSON.parse(rows[0]!.afterJson ?? "{}") as Record<string, unknown>;
    expect(after.operation).toBe("tag_add");
    expect(after.resolved).toBe(1);
    expect(after.succeeded).toBe(1);
    expect(rows[0]!.actorId).toBeNull();
    expect(rows[0]!.actorEmail).toBe("admin@inventory.local");
  });
});

// ─── Monitoring (heartbeats) ─────────────────────────────────────────────────

describe("bulk monitoring mute / unmute", () => {
  let hostWithHb = 0;
  let hostTwoHb = 0;
  let hostNoHb = 0;

  beforeAll(async () => {
    hostWithHb = ids["plain"]!;
    hostTwoHb = ids["a-cloud"]!;
    hostNoHb = ids["a-onprem"]!;
    // lastSuccessAt makes the heartbeat look armed: resume recomputes a real
    // deadline from the last completion, exactly as it does on the single-host route.
    const make = (serverId: number, status = "up") => {
      const tok = generateHeartbeatToken();
      return prisma.heartbeat.create({
        data: {
          name: "blk-hb",
          kind: "period",
          periodSeconds: 3600,
          tokenHash: tok.tokenHash,
          tokenEnc: tok.tokenEnc,
          tokenPrefix: tok.tokenPrefix,
          serverId,
          status,
          lastSuccessAt: new Date(Date.now() - 60_000),
        },
      });
    };
    await make(hostWithHb);
    await make(hostTwoHb);
    await make(hostTwoHb, "paused");
  });

  it("a host with no heartbeats is skipped, not failed", async () => {
    const res = await executeBulk({ operation: "monitoring_mute", selection: sel({ serverIds: [hostNoHb] }) }, ctx);
    expect(res.results[0]).toMatchObject({ serverId: hostNoHb, status: "skipped", skippedReason: "no_heartbeats", message: null });
  });

  it("pauses every heartbeat of a host and stamps the audit trail", async () => {
    const before = await auditCount("heartbeat.pause");
    const res = await executeBulk({ operation: "monitoring_mute", selection: sel({ serverIds: [hostTwoHb, hostNoHb] }) }, ctx);
    expect(res.summary).toEqual({ total: 2, succeeded: 1, failed: 0, skipped: 1 });
    const r = res.results.find((x) => x.serverId === hostTwoHb)!;
    expect(r.status).toBe("succeeded");
    expect(r.detail).toMatch(/1\/2 heartbeat/);
    expect(await prisma.heartbeat.count({ where: { serverId: hostTwoHb, status: "paused" } })).toBe(2);
    expect(await auditCount("heartbeat.pause")).toBe(before + 1);
  });

  it("a second mute reports already_muted (no fake success, no extra audit row)", async () => {
    // hostWithHb was never muted by the earlier tests — mute it once for real…
    const before = await auditCount("heartbeat.pause");
    await executeBulk({ operation: "monitoring_mute", selection: sel({ serverIds: [hostWithHb] }) }, ctx);
    expect(await auditCount("heartbeat.pause")).toBe(before + 1);
    // …then BOTH hosts are already in the requested state.
    const res = await executeBulk({ operation: "monitoring_mute", selection: sel({ serverIds: [hostWithHb, hostTwoHb] }) }, ctx);
    expect(res.summary).toEqual({ total: 2, succeeded: 0, failed: 0, skipped: 2 });
    expect(res.results.map((r) => r.skippedReason)).toEqual(["already_muted", "already_muted"]);
    expect(await auditCount("heartbeat.pause")).toBe(before + 1);
  });

  it("unmute re-arms the deadlines through the shared resume service", async () => {
    const res = await executeBulk({ operation: "monitoring_unmute", selection: sel({ serverIds: [hostTwoHb] }) }, ctx);
    expect(res.results[0]!.status).toBe("succeeded");
    const resumed = await prisma.heartbeat.findMany({ where: { serverId: hostTwoHb } });
    expect(resumed.every((h) => h.status === "new" || h.status === "up" || h.status === "late" || h.status === "down")).toBe(true);
    expect(resumed.some((h) => h.status === "paused")).toBe(false);
    // resume through the service, not a bare status write: the deadline is recomputed
    expect(resumed.some((h) => h.expectedAt !== null)).toBe(true);
  });
});

// ─── Health check ────────────────────────────────────────────────────────────

describe("bulk check", () => {
  it("probes every matched host and reports each host's outcome", async () => {
    const res = await executeBulk({ operation: "check", selection: sel({ serverIds: [ids["plain"]!, ids["a-cloud"]!] }) }, ctx);
    expect(res.summary.total).toBe(2);
    expect(res.summary.succeeded + res.summary.failed).toBe(2);
    for (const r of res.results) {
      expect(r.hostname).toMatch(/^blk-/);
      if (r.status === "succeeded") expect(["up", "down", "unreachable"]).toContain(r.detail);
    }
    // TEST-NET addresses never answer, so both hosts really went down and the
    // row reflects it: the probe ran, it was not skipped or stubbed.
    expect(res.results.every((r) => r.status === "succeeded" && r.detail === "down")).toBe(true);
    const s = await prisma.server.findUnique({ where: { id: ids["plain"]! }, select: { lastStatus: true, lastCheckedAt: true } });
    expect(s?.lastStatus).toBe("down");
    expect(s?.lastCheckedAt).not.toBeNull();
  });

  it("a host deleted between selection and probe is a reported failure, not a hole", async () => {
    // runCheck() returns null for a row that went away after the selection was
    // resolved; stubbed per host so the test needs no real network.
    const doomed = ids["a-cloud"]!;
    mocks.runCheckStub.set(doomed, null);
    mocks.runCheckStub.set(ids["plain"]!, { status: "up" });
    try {
      const res = await executeBulk({ operation: "check", selection: sel({ serverIds: [doomed, ids["plain"]!] }) }, ctx);
      expect(res.summary).toEqual({ total: 2, succeeded: 1, failed: 1, skipped: 0 });
      const byId = Object.fromEntries(res.results.map((r) => [r.serverId, r]));
      expect(byId[doomed]!).toMatchObject({ status: "failed", errorCode: "NOT_FOUND" });
      expect(byId[ids["plain"]!]!.status).toBe("succeeded");
    } finally {
      mocks.runCheckStub.clear();
    }
  });
});

// ─── Patch scan: partial-failure isolation ───────────────────────────────────

describe("bulk patch scan", () => {
  beforeAll(async () => {
    await setLicenseTier("pro");
  });
  afterAll(async () => {
    await restoreLicense();
    await prisma.serverPatchStatus.deleteMany({ where: { serverId: { in: Object.values(ids) } } });
  });

  /** Host A answers like a real apt box; host B refuses the connection. */
  function oneGoodOneBad(badId: number) {
    mocks.connectToServer.mockImplementation(async (id: number) => {
      if (id === badId) throw new SshError("unreachable", "connect EHOSTUNREACH");
      return {
        client: { end: vi.fn() },
        password: "ssh-pw",
        target: { id, hostname: `blk-${id}`, ip: "192.0.2.1", username: "ops", sshPort: 22 },
      };
    });
    mocks.execPreferRoot.mockResolvedValue({ ...execResult(scanOutput()), ranAsRoot: true });
  }

  it("one unreachable host fails alone; the rest of the batch still runs", async () => {
    const bad = ids["a-cloud"]!;
    const good = ids["a-onprem"]!;
    oneGoodOneBad(bad);
    const res = await executeBulk({ operation: "patch_scan", selection: sel({ serverIds: [bad, good] }), refresh: true }, ctx);

    expect(res.summary.total).toBe(2);
    expect(res.summary.succeeded).toBe(1);
    expect(res.summary.failed).toBe(1);
    const byId = Object.fromEntries(res.results.map((r) => [r.serverId, r]));
    expect(byId[bad]!).toMatchObject({ status: "failed", errorCode: "SSH_ERROR", skippedReason: null });
    expect(byId[bad]!.message).toMatch(/unreachable/i);
    expect(byId[good]!).toMatchObject({ status: "succeeded" });
    expect(byId[good]!.detail).toMatch(/upgradable/);
    // the good host's scan really landed
    const stored = await prisma.serverPatchStatus.findUnique({ where: { serverId: good } });
    expect(stored?.status).toBe("ok");
  });

  it("audits each scan it performed, in addition to the bulk.execute row", async () => {
    const bad = ids["a-cloud"]!;
    const good = ids["a-onprem"]!;
    oneGoodOneBad(bad);
    await prisma.auditLog.deleteMany({ where: { action: "bulk.execute" } });
    const before = await auditCount("server.patch_scan");
    await executeBulk({ operation: "patch_scan", selection: sel({ serverIds: [bad, good] }), refresh: true }, ctx);
    // Only the host that was scanned is audited as scanned.
    expect(await auditCount("server.patch_scan")).toBe(before + 1);
    expect(await auditCount("server.patch_scan", String(good))).toBeGreaterThanOrEqual(1);
    expect(await auditCount("server.patch_scan", String(bad))).toBe(0);
    const anchor = await prisma.auditLog.findMany({ where: { action: "bulk.execute" } });
    expect(anchor).toHaveLength(1);
  });

  it("an unexpected throw inside an operation costs one row, not the batch", async () => {
    mocks.connectToServer.mockImplementation(async (id: number) => {
      if (id === ids["a-cloud"]!) throw new TypeError("a bug nobody caught");
      return {
        client: { end: vi.fn() },
        password: "ssh-pw",
        target: { id, hostname: "x", ip: "192.0.2.1", username: "ops", sshPort: 22 },
      };
    });
    mocks.execPreferRoot.mockResolvedValue({ ...execResult(scanOutput()), ranAsRoot: true });
    const res = await executeBulk(
      { operation: "patch_scan", selection: sel({ serverIds: [ids["a-cloud"]!, ids["a-onprem"]!, ids["b-cloud"]!] }), refresh: false },
      ctx,
    );
    expect(res.summary.total).toBe(3);
    expect(res.summary.succeeded).toBe(2);
    expect(res.summary.failed).toBe(1);
    expect(res.results.find((r) => r.status === "failed")!.errorCode).toBe("PATCH_HOST_ERROR");
  });
});

// ─── Maintenance window ──────────────────────────────────────────────────────

describe("bulk maintenance window", () => {
  function win(selection: number[], name = "blk-window") {
    const start = new Date(Date.now() + 86_400_000);
    return {
      operation: "maintenance_window" as const,
      selection: sel({ serverIds: selection }),
      name,
      startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + 2 * 3_600_000).toISOString(),
      timezone: "UTC",
      suppressAlerts: true,
      showOnStatusPages: false,
    };
  }

  function clearWindows() {
    return prisma.maintenanceWindow.deleteMany({ where: { name: { startsWith: "blk-" } } });
  }

  it("books ONE window covering every selected host, with one audit row", async () => {
    await clearWindows();
    const before = await auditCount("maintenance_window.create");
    const targets = [ids["a-onprem"]!, ids["a-cloud"]!, ids["b-cloud"]!];
    const res = await executeBulk(win(targets), ctx);

    expect(res.window).not.toBeNull();
    expect(res.window!.suppressAlerts).toBe(true);
    expect(res.summary).toEqual({ total: 3, succeeded: 3, failed: 0, skipped: 0 });
    expect(res.results.every((r) => r.detail === `window #${res.window!.id}`)).toBe(true);

    const rows = await prisma.maintenanceWindowTarget.findMany({ where: { windowId: res.window!.id, kind: "server" } });
    expect(rows.map((r) => r.targetId).sort((a, b) => a - b)).toEqual([...targets].sort((a, b) => a - b));
    expect(await auditCount("maintenance_window.create")).toBe(before + 1);
    expect(await auditCount("maintenance_window.create", String(res.window!.id))).toBe(1);
  });

  it("the second booking of the same span is refused as an overlap (409) and books nothing", async () => {
    await clearWindows();
    const targets = [ids["a-onprem"]!, ids["a-cloud"]!];
    const first = await executeBulk(win(targets, "blk-first"), ctx);
    const countBefore = await prisma.maintenanceWindow.count();
    await expect(executeBulk(win(targets, "blk-second"), ctx)).rejects.toMatchObject({ status: 409 });
    expect(await prisma.maintenanceWindow.count()).toBe(countBefore);
    // force=true means the same thing it means on the single-window route
    const forced = await executeBulk(win(targets, "blk-forced"), ctx, { force: true });
    expect(forced.window!.id).not.toBe(first.window!.id);
  });

  it("a selection that matches nothing is refused before anything is written", async () => {
    const countBefore = await prisma.maintenanceWindow.count();
    await expect(executeBulk(win([999_998]), ctx)).rejects.toThrow(/matches no servers/);
    expect(await prisma.maintenanceWindow.count()).toBe(countBefore);
  });

  it("a span the single-window API would reject surfaces as a 400, not a 500", async () => {
    const start = new Date(Date.now() + 86_400_000);
    await expect(
      executeBulk(
        {
          operation: "maintenance_window",
          selection: sel({ serverIds: [ids["a-onprem"]!] }),
          name: "blk-toolong",
          startsAt: start.toISOString(),
          endsAt: new Date(start.getTime() + 400 * 86_400_000).toISOString(),
          timezone: "UTC",
          suppressAlerts: true,
          showOnStatusPages: false,
        },
        ctx,
      ),
    ).rejects.toBeInstanceOf(AppError);
  });
});
