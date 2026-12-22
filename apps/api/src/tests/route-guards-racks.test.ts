import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createApp } from "../app.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";

/**
 * Route RBAC for T2-12 racks: `rack.read` opens the list/detail/elevation
 * reads to every authenticated role; create/update are editor+, delete is
 * admin-only — exactly how `server` mutations are split. Guards run before
 * validation, so the deliberately-bogus bodies still prove the guard fired:
 * a 403 carries no validation error.
 */

const app = await createApp();
let admin = "";
let editor = "";
let viewer = "";

beforeAll(async () => {
  admin = await loginAs(app, "admin");
  editor = await loginAs(app, "editor");
  viewer = await loginAs(app, "viewer");
});
beforeEach(() => resetRateLimits());

type Case = { name: string; method: string; path: string; body?: unknown };

const rackDraft = { name: "guard-rack", locationId: 1, heightU: 42 };

const CREATE_UPDATE: Case[] = [
  { name: "POST /racks", method: "POST", path: "/api/v1/racks", body: rackDraft },
  { name: "PATCH /racks/:id", method: "PATCH", path: "/api/v1/racks/999999", body: { name: "x" } },
];

const DELETE: Case[] = [{ name: "DELETE /racks/:id", method: "DELETE", path: "/api/v1/racks/999999" }];

const READ: Case[] = [
  { name: "GET /racks", method: "GET", path: "/api/v1/racks" },
  { name: "GET /racks/:id", method: "GET", path: "/api/v1/racks/999999" },
  { name: "GET /racks/:id/elevation", method: "GET", path: "/api/v1/racks/999999/elevation" },
];

function request(c: Case, cookie?: string) {
  return app.request(c.path, {
    method: c.method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
  });
}

describe("rack route guards", () => {
  it.each([...CREATE_UPDATE, ...DELETE, ...READ])(
    "401 without a session: $name",
    async (c) => {
      const res = await request(c);
      expect(res.status).toBe(401);
    },
  );

  it.each([...CREATE_UPDATE, ...DELETE])(
    "viewer is refused: $name",
    async (c) => {
      const res = await request(c, viewer);
      expect(res.status).toBe(403);
    },
  );

  it.each(DELETE)("editor is refused delete: $name", async (c) => {
    const res = await request(c, editor);
    expect(res.status).toBe(403);
  });

  it.each(READ)("viewer may read: $name (not a 401/403)", async (c) => {
    const res = await request(c, viewer);
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
    // id 1 does not exist in a clean DB: the honest answer is 404.
    expect(res.status).toBe(c.path.includes("999999") ? 404 : 200);
  });

  it("editor passes the create guard; service validation answers 400", async () => {
    const created = await app.request("/api/v1/racks", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: editor },
      body: JSON.stringify({ name: "route-rbac-rack", locationId: 999_999 }),
    });
    // Unknown location is a 400 from the service — the guard let it through.
    expect(created.status).toBe(400);

    const list = await request({ name: "GET /racks", method: "GET", path: "/api/v1/racks" }, editor);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { items: unknown[]; total: number };
    expect(Array.isArray(body.items)).toBe(true);
  });

  it("admin passes the delete guard (404/409, never 403)", async () => {
    const res = await request(DELETE[0]!, admin);
    expect([404, 409]).toContain(res.status);
  });
});
