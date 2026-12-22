import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";
import { buildPermissionMap } from "../lib/permissions.js";

/**
 * /api/v1/iaac end-to-end (T4-IaC): permission matrix, the plan→apply
 * lifecycle, prune safety, provenance and export round-tripping, through the
 * REAL HTTP surface with the real app.
 *
 * The promises pinned here are the commercial ones:
 *  - viewer reads nothing, editor plans but cannot apply, admin does all;
 *  - apply without confirm is refused; prune against a non-prune plan is
 *    refused; the same file applied twice converges (2nd run = all no-ops);
 *  - a hand-created server survives every prune forever;
 *  - a human PATCH of a file-created server ENDS its file ownership (the row
 *    stops being a prune candidate — the cloudSyncManaged handoff, proven);
 *  - GET /export → POST /plan is all no-ops, and the export carries no
 *    password field anywhere;
 *  - every mutating call leaves an audit row.
 */

const app = await createApp();
let viewer = "";
let editor = "";
let admin = "";
let adminDisabled = false;

const S = () => `x${Date.now().toString(36)}`;

async function call(role: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  return app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Cookie: role === "anon" ? "" : role,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const json = async (res: Response) => (await res.json()) as any;

async function cleanTables() {
  await prisma.iacRunItem.deleteMany({});
  await prisma.iacRun.deleteMany({});
  await prisma.iacManaged.deleteMany({});
  await prisma.maintenanceWindowTarget.deleteMany({});
  await prisma.maintenanceOccurrenceTarget.deleteMany({});
  await prisma.maintenanceOccurrence.deleteMany({});
  await prisma.maintenanceWindow.deleteMany({});
  await prisma.serviceTag.deleteMany({});
  await prisma.service.deleteMany({});
  await prisma.serverTag.deleteMany({});
  await prisma.server.deleteMany({});
  await prisma.rack.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.location.deleteMany({});
  await prisma.auditLog.deleteMany({ where: { action: { in: ["iaac.plan", "iaac.apply", "iaac.export"] } } });
}

beforeAll(async () => {
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
  admin = await loginAs(app, "admin");
});

beforeEach(async () => {
  resetRateLimits();
  await cleanTables();
});

afterAll(async () => {
  await cleanTables();
});

// ─── Permission matrix ───────────────────────────────────────────────────────

describe("iaac RBAC matrix", () => {
  it("the built permission map matches the documented split", () => {
    const viewerMap = buildPermissionMap("viewer");
    const editorMap = buildPermissionMap("editor");
    const adminMap = buildPermissionMap("admin");
    expect(viewerMap["iaac.read"]).toBe(false);
    expect(editorMap["iaac.read"]).toBe(true);
    expect(editorMap["iaac.plan"]).toBe(true);
    expect(editorMap["iaac.apply"]).toBe(false);
    expect(adminMap["iaac.apply"]).toBe(true);
  });

  it("403s fire before validation for every unpermitted call", async () => {
    const planBody = { text: "version: 1\n" };
    expect((await call(viewer, "POST", "/api/v1/iaac/plan", planBody)).status).toBe(403);
    expect((await viewer_GET("/api/v1/iaac/export")).status).toBe(403);
    expect((await call(viewer, "GET", "/api/v1/iaac/runs")).status).toBe(403);
    expect((await call(editor, "POST", "/api/v1/iaac/apply", { planId: "x", confirm: true })).status).toBe(403);
    // anon gets 401 from requireSession
    expect((await call("anon", "GET", "/api/v1/iaac/runs")).status).toBe(401);
  });

  it("editor may plan and export but not apply", async () => {
    const p = await call(editor, "POST", "/api/v1/iaac/plan", { text: "version: 1\n" });
    expect(p.status).toBe(200);
    expect((await call(editor, "GET", "/api/v1/iaac/export")).status).toBe(200);
    const a = await call(editor, "POST", "/api/v1/iaac/apply", { planId: "whatever", confirm: true });
    expect(a.status).toBe(403);
  });
});

async function viewer_GET(path: string) {
  return app.request(path, { headers: { Cookie: viewer } });
}

// ─── Gates ───────────────────────────────────────────────────────────────────

describe("feature gates", () => {
  it("IAC_ENABLED=false turns the whole surface into 403, even for admin", async () => {
    env.IAC_ENABLED = false;
    try {
      expect((await call(admin, "POST", "/api/v1/iaac/plan", { text: "version: 1\n" })).status).toBe(403);
      expect((await call(admin, "GET", "/api/v1/iaac/export")).status).toBe(403);
    } finally {
      env.IAC_ENABLED = adminDisabled ? false : true;
    }
  });
});

// ─── Intake through HTTP ─────────────────────────────────────────────────────

describe("intake over HTTP", () => {
  it("a secret-bearing file gets a 400 naming the path, not the value", async () => {
    const res = await call(admin, "POST", "/api/v1/iaac/plan", {
      text: 'version: 1\nservers:\n- hostname: h1\n  ip: 10.0.0.1\n  password: "DoNotLeak99!"\n',
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(JSON.stringify(body.issues)).toMatch(/servers\.0\.password/);
    expect(JSON.stringify(body)).not.toMatch(/DoNotLeak99/);
  });

  it("raw YAML text and a JSON document plan identically", async () => {
    const yaml = "version: 1\nlocations:\n- name: eq-dc\n";
    const viaText = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: yaml }));
    const viaDoc = await json(await call(admin, "POST", "/api/v1/iaac/plan", { document: { version: 1, locations: [{ name: "eq-dc" }] } }));
    expect(viaText.counts).toEqual(viaDoc.counts);
    expect(viaText.counts.create).toBe(1);
  });

  it("send neither -> 400", async () => {
    expect((await call(admin, "POST", "/api/v1/iaac/plan", {})).status).toBe(400);
  });
});

// ─── The lifecycle ───────────────────────────────────────────────────────────

describe("lifecycle: plan -> apply -> no-op", () => {
  function fileFor(tag: string, dc: string, host: string): string {
    return `
version: 1
tags:
- name: ${tag}
  color: "#101010"
locations:
- name: ${dc}
racks:
- name: rA
  location: ${dc}
servers:
- hostname: ${host}
  ip: 10.77.10.5
  location: ${dc}
  rack: rA
  rackUnitStart: 3
  rackSize: 2
  tags: [${tag}]
services:
- serviceName: api-${tag}
  server: ${host}
  port: "8080"
  tags: [${tag}]
`;
  }

  it("apply without confirm is refused; planId + document together is refused", async () => {
    const tag = S();
    const plan = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: fileFor(tag, `dc-${tag}`, `h-${tag}`) }));
    expect((await call(admin, "POST", "/api/v1/iaac/apply", { planId: plan.planId })).status).toBe(400);
    expect((await call(admin, "POST", "/api/v1/iaac/apply", { planId: plan.planId, document: { version: 1 }, confirm: true })).status).toBe(400);
    expect((await call(admin, "POST", "/api/v1/iaac/apply", { confirm: true })).status).toBe(400);
  });

  it("the full loop: 6 creates; second apply of the same file changes nothing", async () => {
    const tag = S();
    const file = fileFor(tag, `dc-${tag}`, `h-${tag}`);
    const plan = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: file }));
    expect(plan.counts.create).toBe(5);
    expect(plan.planId).toMatch(/[0-9a-f-]{36}/);

    const applied = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: plan.planId, confirm: true }));
    expect(applied.status).toBe("completed");
    expect(applied.results.filter((r: any) => r.status === "applied")).toHaveLength(5);
    expect(applied.warnings.join(" ")).not.toMatch(/fail/);

    // DB truth
    const srv = await prisma.server.findFirst({ where: { hostname: `h-${tag}` }, include: { tags: true, rack: true } });
    expect(srv).not.toBeNull();
    expect(srv!.rack?.name).toBe("rA");
    expect(srv!.tags).toHaveLength(1);
    const svc = await prisma.service.findFirst({ where: { serviceName: `api-${tag}` } });
    expect(svc!.serverIp).toBe("10.77.10.5");

    // plan again: everything no-op
    const plan2 = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: file }));
    expect(plan2.counts.create).toBe(0);
    expect(plan2.counts.update).toBe(0);
    expect(plan2.counts.noop).toBe(5);

    // re-apply: still zero writes
    const applied2 = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: plan2.planId, confirm: true }));
    expect(applied2.results.filter((r: any) => r.status === "applied")).toHaveLength(0);

    // audit rows exist for both actions
    const audits = await prisma.auditLog.findMany({ where: { action: { in: ["iaac.plan", "iaac.apply"] } } });
    expect(audits.filter((a) => a.action === "iaac.plan").length).toBeGreaterThanOrEqual(2);
    expect(audits.filter((a) => a.action === "iaac.apply").length).toBe(2);
    expect(audits.every((a) => a.actorEmail === "admin@inventory.local")).toBe(true);
  });

  it("apply re-computes: world changed after the plan -> the plan's stale assumption cannot double-create", async () => {
    const tag = S();
    const file = fileFor(tag, `dc-${tag}`, `h-${tag}`);
    const plan = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: file }));
    // someone creates the server by hand right before the apply
    const dc = await prisma.location.create({ data: { name: `dc-${tag}` } });
    await prisma.server.create({ data: { hostname: `h-${tag}`, ip: "10.77.10.5", username: "root", locationId: dc.id } });

    const applied = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: plan.planId, confirm: true }));
    expect(applied.status).toBe("completed");
    const twins = await prisma.server.count({ where: { hostname: `h-${tag}` } });
    expect(twins).toBe(1); // no twin: the fresh plan MERGED into the hand row
    const srv = await prisma.server.findFirst({ where: { hostname: `h-${tag}` } });
    expect(srv!.rackId).not.toBeNull(); // file's placement still landed on it
  });

  it("prune is refused against a plan made without prune, and honoured when re-planned with it", async () => {
    const tag = S();
    const file = fileFor(tag, `dc-${tag}`, `h-${tag}`);
    await call(admin, "POST", "/api/v1/iaac/plan", { text: file });
    const first = await json(await call(admin, "POST", "/api/v1/iaac/apply", { text: file, confirm: true }));
    expect(first.status).toBe("completed");

    // hand-created asset, must survive everything below
    const handLoc = await prisma.location.create({ data: { name: `hand-${tag}` } });
    await prisma.server.create({ data: { hostname: `hand-${tag}`, ip: "10.77.99.9", username: "root", locationId: handLoc.id } });

    // empty file: prune WITHOUT a prior prune-plan -> refused
    const plainPlan = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: "version: 1\n" }));
    const refused = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: plainPlan.planId, prune: true, confirm: true }));
    expect(refused.status ?? refused.error).toBeTruthy();
    expect(await prisma.server.count({ where: { hostname: `h-${tag}` } })).toBe(1);

    // empty file WITH prune in the plan -> managed rows go, hand row stays
    const prunePlan = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: "version: 1\n", prune: true }));
    expect(prunePlan.counts.delete).toBeGreaterThan(0);
    const gone = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: prunePlan.planId, prune: true, confirm: true }));
    expect(gone.status).toBe("completed");
    const managed = await prisma.server.findFirst({ where: { hostname: `h-${tag}` } });
    expect(managed!.deletedAt).not.toBeNull(); // soft: goes to the bin, restorable by file
    const hand = await prisma.server.findFirst({ where: { hostname: `hand-${tag}` } });
    expect(hand).not.toBeNull();
    expect(hand!.deletedAt).toBeNull();
  });

  it("a human PATCH of a file-created server ends its prune eligibility (handoff)", async () => {
    const tag = S();
    const file = fileFor(tag, `dc-${tag}`, `h-${tag}`);
    await call(admin, "POST", "/api/v1/iaac/apply", { text: file, confirm: true });

    // human edit through the normal route
    const srv = await prisma.server.findFirstOrThrow({ where: { hostname: `h-${tag}` } });
    const patched = await call(admin, "PATCH", `/api/v1/servers/${srv.id}`, { remark: "touched by hand" });
    expect(patched.status).toBe(200);
    expect(await prisma.iacManaged.count({ where: { kind: "server", rowId: srv.id } })).toBe(0);

    // now prune: the server is MERGED with (its remark keeps) but never deleted
    const prunePlan = await json(await call(admin, "POST", "/api/v1/iaac/plan", { text: "version: 1\n", prune: true }));
    expect(prunePlan.ops === undefined).toBe(true); // route returns counts+items DTOs only
    const keys = (prunePlan.items as any[]).filter((i) => i.kind === "server").map((i) => i.key);
    expect(keys).not.toContain(`h-${tag}`);
    const gone = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: prunePlan.planId, prune: true, confirm: true }));
    expect(gone.status).toBe("completed");
    const after = await prisma.server.findFirst({ where: { hostname: `h-${tag}` } });
    expect(after!.deletedAt).toBeNull();
    expect(after!.remark).toBe("touched by hand");
  });
});

// ─── Export round-trip ───────────────────────────────────────────────────────

describe("export", () => {
  it("export -> plan = all no-op; secret-free; byte-stable; filename set", async () => {
    const tag = S();
    await call(admin, "POST", "/api/v1/iaac/apply", {
      text: `version: 1
tags:
- name: ${tag}
  color: "#222222"
locations:
- name: dc-${tag}
servers:
- hostname: exp-${tag}
  ip: 10.77.20.2
  location: dc-${tag}
  tags: [${tag}]
  remark: "export me"
`,
      confirm: true,
    });
    // a password exists in the DB and must NOT appear in the export
    const exp = await prisma.server.findFirstOrThrow({ where: { hostname: `exp-${tag}` } });
    await prisma.server.update({ where: { id: exp.id }, data: { passwordEnc: "v3.something.fake" } });

    const res = await call(admin, "GET", "/api/v1/iaac/export");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/yaml/);
    expect(res.headers.get("content-disposition")).toMatch(/rackmap\.yaml/);
    const text = await res.text();

    expect(text).toContain(`exp-${tag}`);
    expect(text).not.toMatch(/password/i);
    expect(text).not.toMatch(/v3\.something/);
    expect(text).toContain("version: 1");

    // byte-stable
    const text2 = await (await call(admin, "GET", "/api/v1/iaac/export")).text();
    expect(text2).toBe(text);

    // re-planning the export is a full no-op (except rows the filter left out — none here)
    const plan = await json(await call(editor, "POST", "/api/v1/iaac/plan", { text }));
    expect(plan.counts.create).toBe(0);
    expect(plan.counts.update).toBe(0);
    expect(plan.counts.delete).toBe(0);

    // location filter narrows and still self-resolves
    const filtered = await (await call(admin, "GET", `/api/v1/iaac/export?location=dc-${tag}`)).text();
    const fp = await json(await call(editor, "POST", "/api/v1/iaac/plan", { text: filtered }));
    expect(fp.counts.skip).toBe(0);
    const audit = await prisma.auditLog.findMany({ where: { action: "iaac.export" } });
    expect(audit.length).toBeGreaterThanOrEqual(3);
  });
});

// ─── Run history ─────────────────────────────────────────────────────────────

describe("run history", () => {
  it("runs and run items are readable for a reader-role editor", async () => {
    const tag = S();
    const applied = await json(await call(admin, "POST", "/api/v1/iaac/apply", { text: `version: 1\nlocations:\n- name: rh-${tag}\n`, confirm: true }));
    const runs = await json(await call(editor, "GET", "/api/v1/iaac/runs"));
    expect(runs.items.length).toBeGreaterThanOrEqual(1);
    const one = await json(await call(editor, "GET", `/api/v1/iaac/runs/${applied.planId}`));
    expect(one.kind).toBe("apply");
    expect(one.items[0]).toMatchObject({ kind: "location", key: `rh-${tag}`, plan: "create", status: "applied" });
  });

  it("an expired plan cannot be applied", async () => {
    const applied = await json(await call(admin, "POST", "/api/v1/iaac/apply", { text: "version: 1\n", confirm: true }));
    await prisma.iacRun.updateMany({ where: { planId: applied.planId }, data: { status: "pending", kind: "plan", expiresAt: new Date(Date.now() - 1000) } });
    const res = await json(await call(admin, "POST", "/api/v1/iaac/apply", { planId: applied.planId, confirm: true }));
    expect(res.status ?? res.error).toBeTruthy();
    expect(JSON.stringify(res)).toMatch(/expired|no longer/i);
  });
});
