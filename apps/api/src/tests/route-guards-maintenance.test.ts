import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createApp } from "../app.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";

/**
 * Authorization guards for the T1-3 / T1-4 surface: maintenance windows,
 * escalation policies and runs, status pages, per-channel quiet hours and the
 * per-resource "under maintenance" reads.
 *
 * Guards are per route, so every route is listed explicitly — a handler added
 * later without requirePermission fails here. Bodies are deliberately bogus for
 * the refused cases: the guard runs before validation, so a 403 proves the
 * guard fired, whereas a 400 would prove nothing.
 */

const app = await createApp();
let viewer = "";
let editor = "";

beforeAll(async () => {
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
});
beforeEach(() => resetRateLimits());

type Case = { name: string; method: string; path: string; body?: unknown };

const windowDraft = {
  name: "guard probe window",
  kind: "one_off",
  scope: "all",
  timezone: "UTC",
  targets: [],
  startsAt: "2030-01-01T00:00:00.000Z",
  endsAt: "2030-01-01T01:00:00.000Z",
};

const policyDraft = {
  name: "guard probe policy",
  steps: [{ targetKind: "channel", channelId: 1, afterMinutes: 0 }],
};

const statusPageDraft = {
  name: "Guard probe page",
  slug: "guard-probe-page",
  components: [],
};

/** Admin only: viewer AND editor must be refused. */
const MANAGE_ROUTES: Case[] = [
  { name: "POST /maintenance-windows", method: "POST", path: "/api/v1/maintenance-windows", body: windowDraft },
  { name: "PATCH /maintenance-windows/:id", method: "PATCH", path: "/api/v1/maintenance-windows/1", body: { name: "x" } },
  { name: "DELETE /maintenance-windows/:id", method: "DELETE", path: "/api/v1/maintenance-windows/1" },
  { name: "POST /escalation-policies", method: "POST", path: "/api/v1/escalation-policies", body: policyDraft },
  { name: "PATCH /escalation-policies/:id", method: "PATCH", path: "/api/v1/escalation-policies/1", body: { name: "x" } },
  { name: "DELETE /escalation-policies/:id", method: "DELETE", path: "/api/v1/escalation-policies/1" },
  { name: "POST /escalation-runs/:id/cancel", method: "POST", path: "/api/v1/escalation-runs/1/cancel" },
  { name: "POST /status-pages", method: "POST", path: "/api/v1/status-pages", body: statusPageDraft },
  { name: "PATCH /status-pages/:id", method: "PATCH", path: "/api/v1/status-pages/1", body: { name: "x" } },
  { name: "DELETE /status-pages/:id", method: "DELETE", path: "/api/v1/status-pages/1" },
  // Token material is a secret: revealing or rotating it is a write, not a read.
  { name: "POST /status-pages/:id/reveal-token", method: "POST", path: "/api/v1/status-pages/1/reveal-token" },
  { name: "POST /status-pages/:id/rotate-token", method: "POST", path: "/api/v1/status-pages/1/rotate-token" },
  // Quiet hours live on the channel, so they follow alertChannel:manage.
  {
    name: "PUT /alert-channels/:id/quiet-hours",
    method: "PUT",
    path: "/api/v1/alert-channels/1/quiet-hours",
    body: { quietHours: null, quietTimezone: "UTC" },
  },
];

/** Read-only situational awareness: editors and viewers alike may read. */
const READ_ROUTES: Case[] = [
  { name: "GET /maintenance-windows", method: "GET", path: "/api/v1/maintenance-windows" },
  { name: "GET /maintenance-windows/active", method: "GET", path: "/api/v1/maintenance-windows/active" },
  { name: "GET /maintenance-windows/:id", method: "GET", path: "/api/v1/maintenance-windows/1" },
  { name: "GET /maintenance-windows/:id/occurrences", method: "GET", path: "/api/v1/maintenance-windows/1/occurrences" },
  { name: "GET /maintenance-windows/acks/list", method: "GET", path: "/api/v1/maintenance-windows/acks/list" },
  { name: "GET /servers/:id/maintenance", method: "GET", path: "/api/v1/servers/1/maintenance" },
  { name: "GET /services/:id/maintenance", method: "GET", path: "/api/v1/services/1/maintenance" },
  { name: "GET /escalation-policies", method: "GET", path: "/api/v1/escalation-policies" },
  { name: "GET /escalation-policies/:id", method: "GET", path: "/api/v1/escalation-policies/1" },
  { name: "GET /escalation-runs", method: "GET", path: "/api/v1/escalation-runs" },
  { name: "GET /escalation-runs/:id", method: "GET", path: "/api/v1/escalation-runs/1" },
  { name: "GET /status-pages", method: "GET", path: "/api/v1/status-pages" },
  { name: "GET /status-pages/:id", method: "GET", path: "/api/v1/status-pages/1" },
  { name: "GET /status-pages/:id/view", method: "GET", path: "/api/v1/status-pages/1/view" },
];

/**
 * Acknowledgement is deliberately on-call friendly: a viewer may not do it, but
 * an editor (and anyone on call) may, because unacknowledged escalation is worse
 * than an unauthorised "yes, we know".
 */
const ACKNOWLEDGE_ROUTES: Case[] = [
  {
    name: "POST /maintenance-windows/ack",
    method: "POST",
    path: "/api/v1/maintenance-windows/ack",
    body: { dedupKey: "probe" },
  },
  { name: "POST /escalation-runs/:id/ack", method: "POST", path: "/api/v1/escalation-runs/1/ack", body: { note: "seen" } },
];

function request(c: Case, cookie?: string) {
  return app.request(c.path, {
    method: c.method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
  });
}

const isRead = (c: Case) => READ_ROUTES.some((r) => r.name === c.name);

describe("maintenance / escalation / status-page route guards", () => {
  it.each([...MANAGE_ROUTES, ...READ_ROUTES, ...ACKNOWLEDGE_ROUTES])(
    "rejects an unauthenticated caller: $name",
    async (c) => {
      expect((await request(c)).status).toBe(401);
    },
  );

  it.each([...MANAGE_ROUTES, ...ACKNOWLEDGE_ROUTES])("rejects a viewer: $name", async (c) => {
    expect((await request(c, viewer)).status).toBe(403);
  });

  it.each(MANAGE_ROUTES)("rejects an editor: $name", async (c) => {
    expect((await request(c, editor)).status).toBe(403);
  });

  it.each(READ_ROUTES)("lets a viewer through the guard: $name", async (c) => {
    const status = (await request(c, viewer)).status;
    // 404 is fine (fixture ids need not exist) — the point is it is not 401/403.
    expect([200, 404]).toContain(status);
  });

  it.each(ACKNOWLEDGE_ROUTES)("lets an editor acknowledge: $name", async (c) => {
    const status = (await request(c, editor)).status;
    // 404 = nothing to acknowledge under that key; the guard is what is under test.
    expect([200, 404]).toContain(status);
  });

  it("on-call visibility does not depend on the acknowledgement list being admin-only", async () => {
    // acks/list sits behind a plain read, unlike its admin-only siblings.
    expect(isRead({ name: "GET /maintenance-windows/acks/list", method: "GET", path: "" })).toBe(true);
    const res = await app.request("/api/v1/maintenance-windows/acks/list", { headers: { Cookie: viewer } });
    expect(res.status).toBe(200);
  });
});

describe("public status endpoints need no session", () => {
  it("never answers 401 for an unknown slug", async () => {
    const res = await app.request("/api/v1/public/status/does-not-exist-at-all");
    expect(res.status).toBe(404);
  });

  it("never answers 401 for an unknown slug's history", async () => {
    const res = await app.request("/api/v1/public/status/does-not-exist-at-all/history");
    expect(res.status).toBe(404);
  });

  it("rejects a malformed slug instead of probing for it", async () => {
    for (const bad of ["..%2Fetc", "UPPER", "a".repeat(70), "with%20space", "trailing-"]) {
      const res = await app.request(`/api/v1/public/status/${bad}`);
      expect([400, 404]).toContain(res.status);
    }
  });
});
