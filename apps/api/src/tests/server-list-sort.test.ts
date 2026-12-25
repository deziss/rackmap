import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../db.js";
import { listServers } from "../modules/servers/server.service.js";

/**
 * `sortBy` is a free-form string on the query (`z.string().max(50)`), and the
 * default branch used to splat it into the Prisma orderBy key. Any value that was
 * not a real `Server` column made Prisma throw a validation error, which reached
 * the operator as a 500 on the main servers list — i.e. anybody with a bookmark
 * or a stale UI tab could take down their own list page, and the error log filled
 * with what was really just a bad query param.
 */

let hostname = "";
let createdId = 0;

beforeAll(async () => {
  hostname = `sort-probe-${Date.now()}`;
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "sort-probe-" } } });
  const s = await prisma.server.create({
    data: { hostname, ip: "192.0.2.210", username: "ops" },
    select: { id: true },
  });
  createdId = s.id;
});

afterAll(async () => {
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "sort-probe-" } } });
});

const base = { limit: 5 } as const;

describe("listServers sort handling", () => {
  it("sorts by a real column", async () => {
    const res = await listServers({ ...base, sortBy: "hostname", sortDir: "asc" }, true);
    expect(res.items.length).toBeGreaterThan(0);
  });

  it("sorts by the aliased columns the UI sends", async () => {
    for (const key of ["gpu", "tags", "port", "password", "project", "network", "location"]) {
      const res = await listServers({ ...base, sortBy: key }, true);
      expect(res.items.length).toBeGreaterThanOrEqual(0);
    }
  });

  it("falls back to the default order for an unknown column instead of throwing", async () => {
    // The exact shapes that used to 500.
    for (const bad of ["nonexistent", "id), (SELECT", "constructor", "__proto__", "tenant", "tags.name"]) {
      const res = await listServers({ ...base, sortBy: bad, sortDir: "desc" }, true);
      expect(res.items.length).toBeGreaterThan(0);
    }
  });

  it("returns newest-first when an unknown column is paired with a direction", async () => {
    const res = await listServers({ ...base, sortBy: "bogus", sortDir: "desc" }, true);
    const ids = res.items.map((i) => (i as { id: number }).id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
  });

  it("still honours cursor pagination when the sort is rejected", async () => {
    const res = await listServers({ ...base, sortBy: "bogus", cursor: createdId }, true);
    for (const item of res.items) {
      expect((item as { id: number }).id).toBeLessThan(createdId);
    }
  });
});
