import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

/**
 * Authorization guards for the bulk / fleet-action routes (T2-3).
 *
 * The invariant under test: a bulk endpoint must never be a road around RBAC.
 * For every operation, a role that cannot perform the SINGLE-host equivalent
 * gets 403 from the bulk route, before a single host is touched — asserted
 * with the SSH layer mocked to fail loudly, so a pass also proves no host was
 * reached. On top of the per-operation matrix the file pins down the approval
 * boundary: none of the bulk operations uses the per-host approval flows
 * (revealPassword / ssh), so nothing here may ever gain access through them,
 * and a viewer — the one role whose path to a host runs through approvals —
 * stays rejected on every operation.
 */

const mocks = vi.hoisted(() => ({ connectToServer: vi.fn() }));
vi.mock("../services/ssh.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ssh.service.js")>();
  return { ...actual, connectToServer: mocks.connectToServer };
});

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { BULK_OPERATIONS } = await import("@inv/shared");

const app = await createApp();

let serverId = 0;
let tagId = 0;
let viewerCookie = "";
let editorCookie = "";
let adminCookie = "";

beforeAll(async () => {
  // This file asserts the FREE-tier licence behaviour; deterministically
  // remove any license row another suite left behind.
  await prisma.systemLicense.deleteMany({ where: { id: 1 } });
  const s = await prisma.server.create({
    data: { hostname: "bulk-guard-1.example.com", ip: "192.0.2.141", username: "ops" },
  });
  serverId = s.id;
  tagId = (await prisma.tag.create({ data: { name: "bg-tag" } })).id;
  viewerCookie = await loginAs(app, "viewer");
  editorCookie = await loginAs(app, "editor");
  adminCookie = await loginAs(app, "admin");
});

afterAll(async () => {
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "bulk-guard-" } } });
  await prisma.tag.deleteMany({ where: { name: { startsWith: "bg-" } } });
});

beforeEach(() => {
  mocks.connectToServer.mockReset().mockRejectedValue(new Error("no bulk guard test may reach a host"));
});

function windowFields() {
  const start = new Date(Date.now() + 86_400_000);
  return {
    name: "guard-window",
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 3_600_000).toISOString(),
  };
}

/** The exact payload each operation's discriminated-union arm demands. */
function execBody(operation: string): Record<string, unknown> {
  const selection = { serverIds: [serverId] };
  if (operation === "tag_add" || operation === "tag_remove") return { operation, selection, tagIds: [tagId] };
  if (operation === "maintenance_window") return { operation, selection, ...windowFields() };
  if (operation === "patch_scan") return { operation, selection, refresh: false };
  return { operation, selection };
}

function execute(cookie: string | undefined, operation: string, selectionOverride?: unknown) {
  const body = execBody(operation);
  if (selectionOverride !== undefined) body.selection = selectionOverride;
  return app.request("/api/v1/bulk/execute", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
}

// What each role may do to ONE host, straight from the single-host routes'
// guards: viewer holds none of these verbs; editor holds them all except
// booking windows; admin holds everything.
const MAY: Record<"viewer" | "editor" | "admin", (op: string) => boolean> = {
  viewer: () => false,
  editor: (op) => op !== "maintenance_window",
  admin: () => true,
};

describe("POST /bulk/execute — permission matrix over every operation", () => {
  for (const operation of BULK_OPERATIONS) {
    it(`unauthenticated is 401: ${operation}`, async () => {
      const res = await execute(undefined, operation);
      expect(res.status).toBe(401);
    });

    for (const role of ["viewer", "editor", "admin"] as const) {
      if (!MAY[role](operation)) {
        it(`${role} (denied the single-host action) is 403 with no host touched: ${operation}`, async () => {
          // Resolve cookies at runtime — beforeAll has not run at collection time.
          const cookie = role === "viewer" ? viewerCookie : role === "editor" ? editorCookie : adminCookie;
          const res = await execute(cookie, operation);
          expect(res.status).toBe(403);
          const body = (await res.json()) as { error: { message: string } };
          expect(body.error.message).toContain(operation);
          expect(mocks.connectToServer).not.toHaveBeenCalled();
        });
      }
    }
  }

  it("names the exact missing permission to a denied editor", async () => {
    const res = await execute(editorCookie, "maintenance_window");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/maintenanceWindow:create/);
  });

  it("refuses patch_scan under the free license after the permission check", async () => {
    // Editor HAS server:patch, so the only gate left is the patch_management
    // licence, which the free tier does not carry: 403 with the licence's own
    // FORBIDDEN message, and still no SSH.
    const res = await execute(editorCookie, "patch_scan");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/license|subscription/i);
    expect(mocks.connectToServer).not.toHaveBeenCalled();
  });

  it("rejects an empty selection with 400 — never \"all servers\"", async () => {
    const res = await execute(adminCookie, "check", {
      serverIds: [],
      tagIds: [],
      environments: [],
      locationIds: [],
      rackIds: [],
      excludeServerIds: [],
    });
    expect(res.status).toBe(400);
  });

  it("rejects an unknown operation with 400", async () => {
    const res = await app.request("/api/v1/bulk/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ operation: "rm_rf", selection: { serverIds: [serverId] } }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a maintenance window that ends before it starts with 400, not 500", async () => {
    const now = new Date();
    const res = await app.request("/api/v1/bulk/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({
        operation: "maintenance_window",
        selection: { serverIds: [serverId] },
        name: "backwards",
        startsAt: now.toISOString(),
        endsAt: new Date(now.getTime() - 3_600_000).toISOString(),
      }),
    });
    expect(res.status).toBe(400);
    expect(mocks.connectToServer).not.toHaveBeenCalled();
  });

  it("rejects an unknown timezone with 400 like the single-window API", async () => {
    const res = await app.request("/api/v1/bulk/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({
        operation: "maintenance_window",
        selection: { serverIds: [serverId] },
        ...windowFields(),
        timezone: "Mars/Phobos",
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe("GET /bulk/actions and POST /bulk/preview", () => {
  it("both require a session", async () => {
    expect((await app.request("/api/v1/bulk/actions")).status).toBe(401);
    expect(
      (
        await app.request("/api/v1/bulk/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selection: { serverIds: [serverId] } }),
        })
      ).status,
    ).toBe(401);
  });

  it("a viewer reads the action menu but every operation reports allowed:false", async () => {
    const res = await app.request("/api/v1/bulk/actions", { headers: { Cookie: viewerCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { operation: string; allowed: boolean }[]; maxTargets: number };
    expect(body.items.length).toBe(BULK_OPERATIONS.length);
    expect(body.items.every((i) => i.allowed === false)).toBe(true);
    expect(body.maxTargets).toBeGreaterThanOrEqual(1);
  });

  it("an editor sees exactly the operations its single-host permissions cover", async () => {
    const res = await app.request("/api/v1/bulk/actions", { headers: { Cookie: editorCookie } });
    const body = (await res.json()) as { items: { operation: string; allowed: boolean; licensed: boolean }[] };
    const allowed = Object.fromEntries(body.items.map((i) => [i.operation, i.allowed]));
    expect(allowed).toMatchObject({
      tag_add: true,
      tag_remove: true,
      check: true,
      monitoring_mute: true,
      monitoring_unmute: true,
      maintenance_window: false,
      patch_scan: true,
    });
    const patch = body.items.find((i) => i.operation === "patch_scan")!;
    // `licensed` mirrors the live licence row, which other suites swap; the
    // only hard invariant is that the flag is present and boolean.
    expect(typeof patch.licensed).toBe("boolean");
  });

  it("preview resolves a selection for a viewer (server:read) and never matches a deleted host", async () => {
    const deleted = await prisma.server.create({
      data: { hostname: "bulk-guard-del.example.com", ip: "192.0.2.142", username: "ops", deletedAt: new Date() },
    });
    const res = await app.request("/api/v1/bulk/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: viewerCookie },
      body: JSON.stringify({ selection: { serverIds: [serverId, deleted.id] } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { selection: { serverIds: number[]; count: number }; overCap: boolean };
    expect(body.selection.serverIds).toEqual([serverId]);
    expect(body.selection.count).toBe(1);
    expect(body.overCap).toBe(false);
  });
});
