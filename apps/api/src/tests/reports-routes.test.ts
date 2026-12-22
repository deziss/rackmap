import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * Reports API (T2-5): RBAC per route, audit on every mutation/run/download,
 * generate-now, download semantics, retention pruning and the two delivery
 * states visible through the API (no recipients = skipped; recipients with no
 * SMTP configured = failed with a clear reason, artifacts still downloadable).
 *
 * Artifacts go into an explicit temp REPORT_DIR so the retention test can
 * inspect real bytes on disk.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-reports-test-"));
process.env.REPORT_DIR = dir;

const { buildPermissionMap } = await import("../lib/permissions.js");
const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { reportsDir, resetReportsDirCache } = await import("../services/reports/store.js");
const { env } = await import("../env.js");
const { pruneReportArtifacts } = await import("../services/reports/run.js");
const { adHocInputAcceptsRecipients } = await import("../modules/reports/report.routes.js");

const app = await createApp();
const P = "rt";

let viewer = "";
let editor = "";
let admin = "";

const req = (method: string, path: string, cookie?: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
const get = (p: string, c?: string) => req("GET", p, c);
const post = (p: string, c?: string, b: unknown = {}) => req("POST", p, c, b);
const patch = (p: string, c: string, b: unknown) => req("PATCH", p, c, b);
const del = (p: string, c: string) => req("DELETE", p, c);

let seq = 0;
const definitionBody = (over: Record<string, unknown> = {}) => ({
  name: `${P}-def-${(seq += 1)}`,
  kind: "asset_inventory",
  recipients: [],
  formats: ["csv"],
  schedule: "0 2 * * *",
  timezone: "UTC",
  ...over,
});

beforeAll(async () => {
  resetReportsDirCache();
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
  admin = await loginAs(app, "admin");
  resetRateLimits();
});

afterAll(async () => {
  await prisma.reportArtifact.deleteMany({ where: { run: { definitionName: { startsWith: `${P}-` } } } });
  await prisma.reportRun.deleteMany({ where: { definitionName: { startsWith: `${P}-` } } });
  await prisma.reportDefinition.deleteMany({ where: { name: { startsWith: `${P}-` } } });
  await prisma.auditLog.deleteMany({ where: { action: { in: ["report.create", "report.update", "report.delete", "report.run", "report.download"] } } });
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => resetRateLimits());

describe("permission family `report`", () => {
  it("grants viewer:[read] editor:[read,run] admin:all, exactly five actions", () => {
    const keys = ["report.read", "report.create", "report.update", "report.delete", "report.run"] as const;
    const pick = (role: Parameters<typeof buildPermissionMap>[0]) =>
      Object.fromEntries(keys.map((k) => [k, buildPermissionMap(role)[k]]));
    expect(pick("viewer")).toEqual({ "report.read": true, "report.create": false, "report.update": false, "report.delete": false, "report.run": false });
    expect(pick("editor")).toEqual({ "report.read": true, "report.create": false, "report.update": false, "report.delete": false, "report.run": true });
    expect(Object.values(pick("admin")).every(Boolean)).toBe(true);
    // The family is exactly five: no sixth report.* key may appear in the map.
    const allAdmin = Object.keys(buildPermissionMap("admin")).filter((k) => k.startsWith("report."));
    expect(allAdmin.sort()).toEqual([...keys].sort());
  });
});

describe("unauthenticated and RBAC per route", () => {
  it("401s every route without a session", async () => {
    for (const [m, p] of [
      ["GET", "/api/v1/reports"],
      ["GET", "/api/v1/reports/runs"],
      ["POST", "/api/v1/reports"],
      ["POST", "/api/v1/reports/run"],
    ] as const) {
      expect((await req(m, p)).status, `${m} ${p}`).toBe(401);
    }
  });

  it("a viewer can list and read but cannot create, change, delete, or run", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-viewer-guard` }))).json()) as { id: number };
    expect((await get("/api/v1/reports", viewer)).status).toBe(200);
    expect((await get("/api/v1/reports/runs", viewer)).status).toBe(200);
    expect((await post(`/api/v1/reports/${def.id}/run`, viewer)).status).toBe(403);
    expect((await post("/api/v1/reports", viewer, definitionBody())).status).toBe(403);
    expect((await patch(`/api/v1/reports/${def.id}`, viewer, { active: false })).status).toBe(403);
    expect((await del(`/api/v1/reports/${def.id}`, viewer)).status).toBe(403);
    // The 403 must mean "nothing ran", not "it ran and we complained after".
    expect(await prisma.reportRun.count({ where: { definitionId: def.id } })).toBe(0);
  });

  it("an editor may generate now but never reconfigure who gets mailed", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-editor-run` }))).json()) as { id: number };
    expect((await post(`/api/v1/reports/${def.id}/run`, editor)).status).toBe(201);
    expect((await patch(`/api/v1/reports/${def.id}`, editor, { recipients: ["x@example.com"] })).status).toBe(403);
    expect((await post("/api/v1/reports", editor, definitionBody())).status).toBe(403);
    expect((await del(`/api/v1/reports/${def.id}`, editor)).status).toBe(403);
  });
});

describe("definition CRUD, validation and audit", () => {
  it("creates (201) with the recipient list audited, and refuses a duplicate name (409)", async () => {
    const body = definitionBody({ name: `${P}-unique`, recipients: ["cto@example.com"] });
    const res = await post("/api/v1/reports", admin, body);
    expect(res.status).toBe(201);
    const dto = (await res.json()) as { id: number; nextRunAt: string | null; recipients: string[] };
    expect(dto.recipients).toEqual(["cto@example.com"]);
    expect(dto.nextRunAt).not.toBeNull(); // computed next fire

    expect((await post("/api/v1/reports", admin, body)).status).toBe(409);

    const audit = await prisma.auditLog.findFirst({ where: { action: "report.create", entityId: String(dto.id) }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(audit!.actorEmail).toBe("admin@inventory.local");
    expect(audit!.afterJson).toContain("cto@example.com"); // WHO gets mailed is the auditable fact
  });

  it("rejects a never-firing schedule (400) and an unknown scope tag (400)", async () => {
    expect((await post("/api/v1/reports", admin, definitionBody({ schedule: "0 0 30 2 *" }))).status).toBe(400);
    expect((await post("/api/v1/reports", admin, definitionBody({ scope: { tagIds: [999999] } }))).status).toBe(400);
    expect((await post("/api/v1/reports", admin, definitionBody({ timezone: "Mars/Olympus" }))).status).toBe(400);
  });

  it("PATCH audited before+after; DELETE keeps the run history", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-lifecycle` }))).json()) as { id: number };
    const runRes = await post(`/api/v1/reports/${def.id}/run`, admin);
    expect(runRes.status).toBe(201);
    const run = (await runRes.json()) as { id: number };

    const upd = await patch(`/api/v1/reports/${def.id}`, admin, { recipients: ["audit@example.com"] });
    expect(upd.status).toBe(200);
    const audit = await prisma.auditLog.findFirst({ where: { action: "report.update", entityId: String(def.id) }, orderBy: { id: "desc" } });
    expect(audit!.beforeJson).not.toContain("audit@example.com");
    expect(audit!.afterJson).toContain("audit@example.com");

    const gone = await del(`/api/v1/reports/${def.id}`, admin);
    expect(gone.status).toBe(200);
    expect(((await gone.json()) as { runsKept: number }).runsKept).toBe(1);
    const kept = await prisma.reportRun.findUnique({ where: { id: run.id } });
    expect(kept!.definitionId).toBeNull();
    expect(kept!.definitionName).toBe(`${P}-lifecycle`); // snapshot survives the delete
    expect((await get(`/api/v1/reports/${def.id}`, admin)).status).toBe(404);
  });

  it("every run is audited, including how many recipients it addressed", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-run-audit` }))).json()) as { id: number };
    expect((await post(`/api/v1/reports/${def.id}/run`, editor)).status).toBe(201);
    const audit = await prisma.auditLog.findFirst({ where: { action: "report.run", entity: "ReportRun" }, orderBy: { id: "desc" } });
    expect(audit!.actorEmail).toBe("editor@inventory.local");
    const after = JSON.parse(audit!.afterJson!) as { definitionId: number; recipients: number };
    expect(after.definitionId).toBe(def.id);
    expect(after.recipients).toBe(0);
  });
});

describe("delivery states a report run can be in", () => {
  it("no recipients => delivery skipped, run still successful and downloadable", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-no-recipients` }))).json()) as { id: number };
    const run = (await (await post(`/api/v1/reports/${def.id}/run`, admin)).json()) as {
      id: number;
      status: string;
      deliveryStatus: string;
      artifacts: { id: number; format: string; fileName: string }[];
    };
    expect(run.status).toBe("success");
    expect(run.deliveryStatus).toBe("skipped");
    expect(run.artifacts).toHaveLength(1);

    const dl = await get(`/api/v1/reports/runs/${run.id}/artifacts/${run.artifacts[0]!.id}`, viewer);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toContain("text/csv");
    const body = await dl.text();
    expect(body.split("\r\n").length).toBeGreaterThan(1); // header + at least the fleet
    // Downloading a fleet export is audited access — that is part of the value.
    expect(await prisma.auditLog.count({ where: { action: "report.download", entityId: String(run.artifacts[0]!.id) } })).toBe(1);
  });

  it("recipients with SMTP unconfigured => delivery FAILED with clear reason, artifacts still written", async () => {
    const saved = env.SMTP_HOST;
    (env as { SMTP_HOST: string | undefined }).SMTP_HOST = "";
    try {
      const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-no-smtp`, recipients: ["ciso@example.com"] }))).json()) as { id: number };
      const res = await post(`/api/v1/reports/${def.id}/run`, admin);
      expect(res.status).toBe(201); // the REPORT exists; the delivery problem is visible, not a lie
      const run = (await res.json()) as { status: string; deliveryStatus: string; deliveryError: string; artifacts: unknown[] };
      expect(run.status).toBe("success");
      expect(run.deliveryStatus).toBe("failed");
      expect(run.deliveryError).toMatch(/SMTP_HOST/);
      expect(run.artifacts.length).toBe(1);
    } finally {
      (env as { SMTP_HOST: string | undefined }).SMTP_HOST = saved;
    }
  });
});

describe("ad hoc generate-now", () => {
  it("runs a kind with no definition, never emails, and cannot carry recipients", async () => {
    expect(adHocInputAcceptsRecipients()).toBe(false); // schema-level guard
    const res = await post("/api/v1/reports/run", editor, { kind: "ssl_expiry", formats: ["csv", "pdf"] });
    expect(res.status).toBe(201);
    const run = (await res.json()) as { definitionId: number | null; deliveryStatus: string; artifacts: { format: string }[] };
    expect(run.definitionId).toBeNull();
    expect(run.deliveryStatus).toBe("skipped");
    expect(run.artifacts.map((a) => a.format).sort()).toEqual(["csv", "pdf"]);

    // Strict input: a recipients field is a 400, not a silently-dropped key.
    expect((await post("/api/v1/reports/run", editor, { kind: "ssl_expiry", recipients: ["x@e.com"] })).status).toBe(400);
  });
});

describe("artifacts out of the checkout + retention", () => {
  it("writes into REPORT_DIR, never under the cwd", () => {
    const resolved = reportsDir();
    expect(resolved).toBe(fs.realpathSync(dir));
    expect(path.resolve(resolved).startsWith(process.cwd())).toBe(false);
  });

  it("prune removes expired bytes, marks rows, keeps run history; fresh runs survive", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-retention` }))).json()) as { id: number };
    const run = (await (await post(`/api/v1/reports/${def.id}/run`, admin)).json()) as { id: number; artifacts: { id: number; fileName: string }[] };
    const artifact = run.artifacts[0]!;
    const fileOnDisk = path.join(reportsDir(), `r${run.id}`, artifact.fileName);
    expect(fs.existsSync(fileOnDisk)).toBe(true);

    // Backdate the artifact row past REPORT_RETENTION_DAYS by a day.
    await prisma.reportArtifact.update({
      where: { id: artifact.id },
      data: { createdAt: new Date(Date.now() - ((env.REPORT_RETENTION_DAYS + 1) * 86_400_000)) },
    });
    const result = await pruneReportArtifacts();
    expect(result.artifactsDeleted).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(fileOnDisk)).toBe(false);

    const row = await prisma.reportArtifact.findUnique({ where: { id: artifact.id } });
    expect(row!.deletedAt).not.toBeNull(); // row kept as evidence
    const dl = await get(`/api/v1/reports/runs/${run.id}/artifacts/${artifact.id}`, admin);
    expect(dl.status).toBe(404); // and the API stops offering it

    // A run generated just now was NOT pruned.
    const fresh = (await (await post(`/api/v1/reports/${def.id}/run`, admin)).json()) as { id: number; artifacts: { id: number }[] };
    expect((await get(`/api/v1/reports/runs/${fresh.id}/artifacts/${fresh.artifacts[0]!.id}`, admin)).status).toBe(200);
  });

  it("the scheduled retention pass audits what it removed", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-retention-audit` }))).json()) as { id: number };
    const run = (await (await post(`/api/v1/reports/${def.id}/run`, admin)).json()) as { id: number; artifacts: { id: number; fileName: string }[] };
    await prisma.reportArtifact.update({
      where: { id: run.artifacts[0]!.id },
      data: { createdAt: new Date(Date.now() - ((env.REPORT_RETENTION_DAYS + 2) * 86_400_000)) },
    });
    const { runReportRetention } = await import("../services/reports/scheduler.js");
    await runReportRetention(); // takes the JobLock itself, like production
    const audit = await prisma.auditLog.findFirst({ where: { action: "report.retention" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(audit!.actorEmail).toBe("scheduler");
    const after = JSON.parse(audit!.afterJson!) as { artifactsDeleted: number; retentionDays: number };
    expect(after.artifactsDeleted).toBeGreaterThanOrEqual(1);
    expect(after.retentionDays).toBe(env.REPORT_RETENTION_DAYS);
  });
});

describe("run history listing", () => {
  it("filters by definition and newest-first", async () => {
    const def = (await (await post("/api/v1/reports", admin, definitionBody({ name: `${P}-history` }))).json()) as { id: number };
    await post(`/api/v1/reports/${def.id}/run`, admin);
    await post(`/api/v1/reports/${def.id}/run`, admin);
    const list = (await (await get(`/api/v1/reports/${def.id}/runs`, admin)).json()) as { items: { id: number; startedAt: string }[]; total: number };
    expect(list.total).toBeGreaterThanOrEqual(2);
    expect(list.items.every((r) => r.startedAt >= list.items[list.items.length - 1]!.startedAt)).toBe(true);
    const bad = await get("/api/v1/reports/999999/runs", admin);
    expect(bad.status).toBe(404);
  });
});
