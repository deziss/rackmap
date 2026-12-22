import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";
import { invalidateCoverageCache } from "../services/maintenance/store.js";

/**
 * Route-level round trip for maintenance windows: validation, the PATCH
 * semantics, and — the part a unit test cannot cover — that every mutation is
 * actually audited.
 *
 * The PATCH case is a regression test. `MaintenanceWindowUpdateInput` used to
 * spread the create-time base, whose fields carry zod `.default()`s, so
 * `PATCH {enabled:false}` arrived with timezone:"UTC" and every suppression flag
 * set to true and silently rewrote them. A partial-update input must be built
 * from defaults-free fields; nothing else can distinguish "absent" from "default".
 */

const app = await createApp();
let admin = "";

/** Distinct from every default, so a reset is visible. */
const CUSTOM = {
  timezone: "Asia/Kolkata",
  suppressAlerts: false,
  suppressDependents: false,
  showOnStatusPages: false,
};

let seedServerId = 0;
const serverIds: number[] = [];
let windowIds: number[] = [];
let ipCounter = 1;

async function jsonOf(res: Response): Promise<Record<string, any>> {
  return (await res.json()) as Record<string, any>;
}

/**
 * Each case gets its own host. Two windows over the same target in overlapping
 * time are a deliberate 409 (see assertNoOverlap), so reusing one host across
 * cases would make the first test's window decide the rest of the file's results.
 */
async function freshHost(label: string): Promise<number> {
  const srv = await prisma.server.create({
    data: {
      hostname: `mw-${label}.internal`,
      ip: `10.98.0.${ipCounter++}`,
      sshPort: 22,
      username: "ops",
      lastStatus: "up",
    },
    select: { id: true },
  });
  serverIds.push(srv.id);
  return srv.id;
}

beforeAll(async () => {
  admin = await loginAs(app, "admin");
  seedServerId = await freshHost("roundtrip");
});

afterAll(async () => {
  await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds.filter((n) => typeof n === "number") } } });
  await prisma.server.deleteMany({ where: { id: { in: serverIds } } });
});

/*
 * loadCoverage() memoises for MAINTENANCE_COVERAGE_TTL_MS (15 s) by design; the
 * routes that change coverage drop the cache so the change is visible at once
 * (see the regression test at the end of the last suite). The eviction here keeps
 * the file independent of that and of row-level state a previous file left warm.
 */
beforeEach(() => {
  resetRateLimits();
  invalidateCoverageCache();
});
beforeEach(() => {
  resetRateLimits();
  invalidateCoverageCache();
});

function createDraft(hostId: number, overrides: Record<string, unknown> = {}) {
  const start = new Date(Date.now() + 3_600_000);
  const end = new Date(start.getTime() + 45 * 60_000);
  return {
    name: "Round-trip window",
    kind: "one_off",
    scope: "server",
    targets: [{ kind: "server", targetId: hostId }],
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
    ...CUSTOM,
    ...overrides,
  };
}

async function patch(id: number, body: Record<string, unknown>) {
  return app.request(`/api/v1/maintenance-windows/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: admin },
    body: JSON.stringify(body),
  });
}

async function latestAudit(action: string, entityId: string) {
  return prisma.auditLog.findFirst({
    where: { action, entityId },
    orderBy: { id: "desc" },
  });
}

describe("POST /maintenance-windows", () => {
  it("rejects a body that fails the schema, with a useful message", async () => {
    const host = await freshHost("bad-body");
    const res = await app.request("/api/v1/maintenance-windows", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify({ ...createDraft(host), endsAt: undefined }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await jsonOf(res))).toMatch(/end/i);
  });

  it("rejects a one-off that ends before it starts", async () => {
    const host = await freshHost("bad-range");
    const start = new Date();
    const res = await app.request("/api/v1/maintenance-windows", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify(createDraft(host, { startsAt: start.toISOString(), endsAt: new Date(start.getTime() - 1000).toISOString() })),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a server-scoped window whose targets are services", async () => {
    const host = await freshHost("bad-kind");
    const res = await app.request("/api/v1/maintenance-windows", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify(createDraft(host, { targets: [{ kind: "service", targetId: 999_999 }] })),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a target that does not exist with 400, not 500", async () => {
    const host = await freshHost("bad-target");
    const res = await app.request("/api/v1/maintenance-windows", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify(createDraft(host, { targets: [{ kind: "server", targetId: 999_998 }] })),
    });
    // 500 here is the bug this pins: a stale id in a form must read as a
    // validation failure, and onError() turns a bare Error into an opaque 500.
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.code).toBe("VALIDATION_ERROR");
  });

  it("creates a window, materialises its occurrence and audits it", async () => {
    const host = await freshHost("create");
    const res = await app.request("/api/v1/maintenance-windows", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify(createDraft(host)),
    });
    expect(res.status).toBe(201);
    const dto = await jsonOf(res);
    windowIds.push(dto.id);

    expect(dto.timezone).toBe(CUSTOM.timezone);
    expect(dto.suppressAlerts).toBe(false);
    expect(dto.targets).toEqual([{ kind: "server", targetId: host, label: expect.any(String) }]);

    const occ = await prisma.maintenanceOccurrence.findFirst({ where: { windowId: dto.id } });
    expect(occ).not.toBeNull();

    const audit = await latestAudit("maintenance_window.create", String(dto.id));
    expect(audit).not.toBeNull();
    expect(audit?.actorEmail).toContain("admin@");
  });
});

describe("PATCH /maintenance-windows/:id", () => {
  it("changes only the field sent and leaves the rest alone", async () => {
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(createDraft(await freshHost("patch-partial"))),
      }),
    );
    windowIds.push(created.id);
    expect(created.id).toBeGreaterThan(0);

    const res = await patch(created.id, { enabled: false });
    expect(res.status).toBe(200);
    const after = await jsonOf(res);

    expect(after.enabled).toBe(false);
    // Every untouched field must survive. This is the whole point of the test.
    expect(after.timezone).toBe(CUSTOM.timezone);
    expect(after.suppressAlerts).toBe(CUSTOM.suppressAlerts);
    expect(after.suppressDependents).toBe(CUSTOM.suppressDependents);
    expect(after.showOnStatusPages).toBe(CUSTOM.showOnStatusPages);
    expect(after.durationMinutes).toBe(created.durationMinutes);
    expect(after.startsAt).toBe(created.startsAt);
    expect(after.endsAt).toBe(created.endsAt);
    expect(after.targets).toEqual(created.targets);

    const audit = await latestAudit("maintenance_window.update", String(created.id));
    expect(audit).not.toBeNull();
    expect(audit?.beforeJson).toContain('"enabled":true');
    expect(audit?.afterJson).toContain('"enabled":false');
  });

  it("refuses a scope change that does not resend its targets", async () => {
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(createDraft(await freshHost("patch-scope"))),
      }),
    );
    windowIds.push(created.id);

    const res = await patch(created.id, { scope: "tag" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await jsonOf(res))).toMatch(/targets/i);
  });

  it("can clear a nullable field explicitly", async () => {
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(createDraft(await freshHost("patch-null"), { description: "drop me" })),
      }),
    );
    windowIds.push(created.id);
    expect(created.description).toBe("drop me");

    const after = await jsonOf(await patch(created.id, { description: null }));
    expect(after.description).toBeNull();
  });
});

describe("DELETE /maintenance-windows/:id", () => {
  it("cascades occurrences and audits the removal", async () => {
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(createDraft(await freshHost("delete"), { description: "no banner: internal" })),
      }),
    );

    const res = await app.request(`/api/v1/maintenance-windows/${created.id}`, {
      method: "DELETE",
      headers: { Cookie: admin },
    });
    expect(res.status).toBe(200);

    expect(await prisma.maintenanceOccurrence.count({ where: { windowId: created.id } })).toBe(0);
    expect(await prisma.maintenanceWindow.count({ where: { id: created.id } })).toBe(0);
    expect(await latestAudit("maintenance_window.delete", String(created.id))).not.toBeNull();
  });
});

describe("POST /maintenance-windows/ack", () => {
  it("acknowledges a live window occurrence exactly once per click", async () => {
    // Starts in the past so the window has a live occurrence to ack.
    const start = new Date(Date.now() - 60_000);
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(
          createDraft(await freshHost("ack"), { startsAt: start.toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() }),
        ),
      }),
    );
    windowIds.push(created.id);

    const first = await app.request("/api/v1/maintenance-windows/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify({ windowId: created.id, note: "planned" }),
    });
    expect(first.status).toBe(200);
    const body = await jsonOf(first);
    expect(body.ack?.note).toBe("planned");
    expect(body.ack?.kind).toBe("occurrence");

    const occId = body.ack.occurrenceId as number;
    const live = await prisma.maintenanceOccurrence.findFirst({
      where: { windowId: created.id, startsAt: { lte: new Date() }, endsAt: { gt: new Date() } },
      select: { id: true },
    });
    expect(occId).toBe(live?.id);

    expect(await latestAudit("maintenance_window.acknowledge", String(created.id))).not.toBeNull();
  });

  it("rejects a body that names two targets or none", async () => {
    for (const body of [{}, { windowId: 1, dedupKey: "k" }, { windowId: 1, occurrenceId: 2 }]) {
      const res = await app.request("/api/v1/maintenance-windows/ack", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
  });

  it("404s an unknown window instead of creating an orphan ack", async () => {
    const res = await app.request("/api/v1/maintenance-windows/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify({ windowId: 999_997 }),
    });
    expect(res.status).toBe(404);
    expect(await prisma.maintenanceAck.count({ where: { windowId: 999_997 } })).toBe(0);
  });
});

describe("GET, and the shapes the web UI depends on", () => {
  it("the list carries live coverage so badges can be derived client-side", async () => {
    // A window we own, so a green result cannot come from another suite's data.
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify(createDraft(seedServerId, { name: "Shape probe" })),
      }),
    );
    windowIds.push(created.id);

    const res = await app.request("/api/v1/maintenance-windows", { headers: { Cookie: admin } });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    const w = body.items.find((i: Record<string, any>) => i.id === created.id);
    expect(w).toBeDefined();
    for (const key of ["currentlyActive", "activeSince", "activeUntil", "nextStartsAt", "targets", "enabled"]) {
      expect(w).toHaveProperty(key);
    }
  });

  it("/active reports coversEverything so a site-wide window is not read as covering nothing", async () => {
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify({
          ...createDraft(await freshHost("all"), { scope: "all", targets: [] }),
          startsAt: new Date(Date.now() - 60_000).toISOString(),
          endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      }),
    );
    windowIds.push(created.id);

    const body = await jsonOf(await app.request("/api/v1/maintenance-windows/active", { headers: { Cookie: admin } }));
    const match = body.items.find((i: Record<string, unknown>) => i.windowId === created.id);
    expect(match).toBeDefined();
    expect(match.coversEverything).toBe(true);
    expect(match.serverIds).toEqual([]);

    /*
     * Remove it before returning. A live scope:"all" window genuinely covers
     * every host, so leaving it open would make the per-server assertion below
     * report this window rather than the host's own — which would be correct
     * behaviour, wrongly read as a failure.
     */
    await app.request(`/api/v1/maintenance-windows/${created.id}`, { method: "DELETE", headers: { Cookie: admin } });
    windowIds = windowIds.filter((id) => id !== created.id);
    invalidateCoverageCache();
  });

  it("per-server maintenance state names the covering window", async () => {
    const host = await freshHost("state");
    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: admin },
        body: JSON.stringify({
          ...createDraft(host),
          startsAt: new Date(Date.now() - 60_000).toISOString(),
          endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      }),
    );
    windowIds.push(created.id);

    // Deliberately no invalidateCoverageCache() here: coverage is memoised, so
    // this asserts the routes evict the cache themselves. See the regression test
    // below for what happens when they do not.
    const state = await jsonOf(await app.request(`/api/v1/servers/${host}/maintenance`, { headers: { Cookie: admin } }));
    expect(state.underMaintenance).toBe(true);
    expect(state.windowId).toBe(created.id);
    expect(state.windowName).toBe(created.name);
  });

  /*
   * The badge came from a cache that only DELETE invalidated, so a window you had
   * just created looked like it did nothing for up to 15 seconds, and an edit that
   * shortened it kept the old end time on screen. Warm the cache with a read that
   * proves "not covered", then create over the same host and require the badge to
   * flip in the very next request.
   */
  it("a window you just created takes effect at once — no stale coverage cache", async () => {
    const host = await freshHost("cache-fresh");

    const beforeState = await jsonOf(await app.request(`/api/v1/servers/${host}/maintenance`, { headers: { Cookie: admin } }));
    expect(beforeState.underMaintenance).toBe(false);

    const created = await jsonOf(
      await app.request("/api/v1/maintenance-windows", {
        method: "POST",
        headers: { Cookie: admin, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...createDraft(host),
          startsAt: new Date(Date.now() - 60_000).toISOString(),
          endsAt: new Date(Date.now() + 5_400_000).toISOString(),
        }),
      }),
    );
    windowIds.push(created.id);

    const afterCreate = await jsonOf(await app.request(`/api/v1/servers/${host}/maintenance`, { headers: { Cookie: admin } }));
    expect(afterCreate.underMaintenance).toBe(true);

    // Shortening the window must move the advertised end time too.
    const sooner = new Date(Date.now() + 600_000).toISOString();
    const patched = await app.request(`/api/v1/maintenance-windows/${created.id}`, {
      method: "PATCH",
      headers: { Cookie: admin, "Content-Type": "application/json" },
      body: JSON.stringify({ endsAt: sooner }),
    });
    expect(patched.status).toBe(200);

    const afterPatch = await jsonOf(await app.request(`/api/v1/servers/${host}/maintenance`, { headers: { Cookie: admin } }));
    expect(afterPatch.underMaintenance).toBe(true);
    expect(new Date(afterPatch.endsAt).getTime()).toBeLessThanOrEqual(new Date(sooner).getTime() + 1_000);
  });
});
