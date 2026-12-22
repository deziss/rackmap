/**
 * T5-FILES (5 of 6) — backup jobs over HTTP: RBAC matrix, off-gates, create/
 * edit validation truth (schedule strictness, readOnly dest, self-swallowing
 * destPath, filter messages), the preview = engine contract, run-now auditing,
 * the per-job overlap lock (409 + a runs row), keyset history, and the scheduler
 * reconcile. Runs against REAL local roots in temp trees so a run really copies.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { resetBackupTempDirCache } from "../services/files/backup-jobs.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") =>
  authHeader((cookies[role] ??= await loginAs(app, role)));
const req = (p: string, init: RequestInit, role: Role = "admin") =>
  auth(role).then((h) =>
    app.request(p, { ...init, headers: { ...h, ...(init.headers ?? {}) } }),
  );
const get = (p: string, role: Role = "admin") =>
  req(p, { method: "GET" }, role);
const post = (p: string, body?: unknown, role: Role = "admin") =>
  req(
    p,
    {
      method: "POST",
      ...(body
        ? {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }
        : {}),
    },
    role,
  );
const patch = (p: string, body?: unknown, role: Role = "admin") =>
  req(
    p,
    {
      method: "PATCH",
      ...(body
        ? {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }
        : {}),
    },
    role,
  );

const JOBS = "/api/v1/files/jobs";

let srcBase: string;
let dstBase: string;
let srcRoot: { id: number; slug: string };
let dstRoot: { id: number; slug: string };
let roRoot: { id: number; slug: string };
let saved: Record<string, unknown>;

async function makeRoot(
  name: string,
  base: string,
  extra: Record<string, unknown> = {},
) {
  const res = await post("/api/v1/files/roots", {
    name,
    kind: "local",
    localBasePath: base,
    ...extra,
  });
  expect(res.status, `root ${name}`).toBe(201);
  const body = await jsonOf(res);
  return { id: body.id as number, slug: body.slug as string };
}

async function jobBody(over: Record<string, unknown> = {}) {
  return {
    name: `bk-${Math.random().toString(36).slice(2, 8)}`,
    sourceRootId: srcRoot.id,
    sourcePath: "data",
    destRootId: dstRoot.id,
    destPath: "out",
    mode: "compressed",
    format: "tar.gz",
    schedule: "0 3 * * *",
    filters: { include: [{ ext: ["txt", "conf"] }], exclude: [] },
    ...over,
  };
}

beforeAll(async () => {
  cookies.admin ??= await loginAs(app, "admin");
  cookies.editor ??= await loginAs(app, "editor");
  cookies.viewer ??= await loginAs(app, "viewer");
});

beforeEach(async () => {
  srcBase = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "bkapi-src-")),
  );
  dstBase = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "bkapi-dst-")),
  );
  await fs.mkdir(path.join(srcBase, "data/conf.d"), { recursive: true });
  await fs.writeFile(path.join(srcBase, "data/a.txt"), "one".repeat(120));
  await fs.writeFile(path.join(srcBase, "data/conf.d/b.conf"), "conf body");
  await fs.writeFile(path.join(srcBase, "data/skip.log"), "not selected");
  saved = {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_BACKUP_ENABLED: env.FILES_BACKUP_ENABLED,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    FILES_BACKUP_MIN_INTERVAL_MIN: env.FILES_BACKUP_MIN_INTERVAL_MIN,
    FILES_BACKUP_PREVIEW_SCAN_MAX: env.FILES_BACKUP_PREVIEW_SCAN_MAX,
    FILES_BACKUP_TEMP_DIR: env.FILES_BACKUP_TEMP_DIR,
    FILES_BACKUP_RUN_KEEP: env.FILES_BACKUP_RUN_KEEP,
    FILES_BACKUP_ALERT_AFTER_FAILURES: env.FILES_BACKUP_ALERT_AFTER_FAILURES,
    FILES_VERSION_MAX_BYTES: env.FILES_VERSION_MAX_BYTES,
  };
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "bkapi-scratch-"));
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_BACKUP_ENABLED: true,
    FILES_ROOT_ALLOW_DIRS: `${srcBase},${dstBase},${scratch}`,
    FILES_BACKUP_TEMP_DIR: scratch,
    // an archive under the version ceiling so maybeVersionOutput runs its real
    // path (and is exercised at least once in this suite)
    FILES_VERSION_MAX_BYTES: 2 * 1024 * 1024,
    FILES_BACKUP_ALERT_AFTER_FAILURES: 2,
  });
  resetBackupTempDirCache();
  await prisma.fileVersion.deleteMany({});
  await prisma.fileEntry.deleteMany({});
  await prisma.fileBackupRun.deleteMany({});
  await prisma.fileBackupJob.deleteMany({});
  await prisma.fileRoot.deleteMany({
    where: { name: { startsWith: "bkapi " } },
  });
  srcRoot = await makeRoot("bkapi src", srcBase, { readOnly: false });
  dstRoot = await makeRoot("bkapi dst", dstBase, { readOnly: false });
  roRoot = await makeRoot("bkapi ro", dstBase, { readOnly: true });
});

afterEach(async () => {
  Object.assign(env, saved);
  resetBackupTempDirCache();
  await prisma.fileVersion.deleteMany({});
  await prisma.fileEntry.deleteMany({});
  await prisma.fileBackupRun.deleteMany({});
  await prisma.fileBackupJob.deleteMany({});
  await prisma.fileRoot.deleteMany({
    where: { name: { startsWith: "bkapi " } },
  });
  await prisma.auditLog.deleteMany({
    where: { entity: { in: ["file_backup_job", "file_backup_run"] } },
  });
  await prisma.alertEvent.deleteMany({
    where: { dedupKey: { startsWith: "rackmap:files:backup:" } },
  });
  await fs.rm(srcBase, { recursive: true, force: true });
  await fs.rm(dstBase, { recursive: true, force: true });
});

afterAll(async () => {
  await prisma.$disconnect();
});

/* ──────────────────────────────────────────────────── feature gates + RBAC ── */

describe("gates and RBAC", () => {
  it("FILES_BACKUP_ENABLED=false makes every route indistinguishable from absent", async () => {
    env.FILES_BACKUP_ENABLED = false;
    for (const [p, init] of [
      [JOBS, { method: "GET" }],
      [`${JOBS}/validate-schedule?expr=0+3+*+*+*`, { method: "GET" }],
      [
        `${JOBS}/preview`,
        {
          method: "POST",
          body: JSON.stringify({ jobId: 1 }),
          headers: { "content-type": "application/json" },
        },
      ],
      [
        JOBS,
        {
          method: "POST",
          body: JSON.stringify(await jobBody()),
          headers: { "content-type": "application/json" },
        },
      ],
    ] as [string, RequestInit][]) {
      const res = await req(p, init);
      expect(res.status, p).toBe(404);
      expect((await jsonOf(res)).error.code).toBe("NOT_FOUND");
    }
  });

  it("FILES_ENABLED=false hides jobs too (the module gate)", async () => {
    env.FILES_ENABLED = false;
    const res = await get(JOBS);
    expect(res.status).toBe(404);
  });

  it("/me carries the same verdict the routes enforce (nav + panel honesty)", async () => {
    // The web Jobs tab shows "not enabled" instead of a 404 loop, so /me must
    // agree with the off-gate: off under either flag, on only under both.
    expect((await jsonOf(await get("/api/v1/me"))).features.backupEnabled).toBe(
      true,
    );
    env.FILES_BACKUP_ENABLED = false;
    expect((await jsonOf(await get("/api/v1/me"))).features.backupEnabled).toBe(
      false,
    );
    env.FILES_BACKUP_ENABLED = true;
    env.FILES_ENABLED = false;
    expect((await jsonOf(await get("/api/v1/me"))).features.backupEnabled).toBe(
      false,
    );
  });

  it("a viewer reads the list but cannot write (403 on every verb)", async () => {
    const created = await post(JOBS, await jobBody({ name: "viewer-sees-me" }));
    expect(created.status).toBe(201);
    const id = (await jsonOf(created)).job.id as number;

    expect((await get(JOBS, "viewer")).status).toBe(200);
    expect((await get(`${JOBS}/${id}`, "viewer")).status).toBe(200);
    expect((await get(`${JOBS}/${id}/runs`, "viewer")).status).toBe(200);
    expect(
      (await get(`${JOBS}/validate-schedule?expr=0+3+*+*+*`, "viewer")).status,
    ).toBe(200);
    expect(
      (await post(`${JOBS}/preview`, { jobId: id }, "viewer")).status,
    ).toBe(200);

    for (const [label, res] of [
      [
        "create",
        await post(JOBS, await jobBody({ name: "viewer-cannot-1" }), "viewer"),
      ],
      ["patch", await patch(`${JOBS}/${id}`, { keep: 3 }, "viewer")],
      ["disable", await post(`${JOBS}/${id}/disable`, undefined, "viewer")],
      ["run", await post(`${JOBS}/${id}/run`, undefined, "viewer")],
      ["delete", await req(`${JOBS}/${id}`, { method: "DELETE" }, "viewer")],
    ] as [string, Response][]) {
      expect(res.status, label).toBe(403);
    }
  });

  it("an editor is NOT a backup operator: file.backup is admin-only", async () => {
    // The permission family reserves file.backup for admins (permissions.ts);
    // the editor's file.manage does not imply "schedule copies of data".
    expect((await get(JOBS, "editor")).status).toBe(200);
    const res = await post(
      JOBS,
      await jobBody({ name: "editor-cannot" }),
      "editor",
    );
    expect(res.status).toBe(403);
  });
});

/* ────────────────────────────────────────────────────────────── create/edit ── */

describe("create + edit validation", () => {
  it("creates a job with normalised filters, a derived stem and a computed nextRunAt", async () => {
    const res = await post(
      JOBS,
      await jobBody({ name: "nightly etc", schedule: "@daily" }),
    );
    expect(res.status).toBe(201);
    const job = (await jsonOf(res)).job;
    expect(job.id).toBeGreaterThan(0);
    expect(job.enabled).toBe(true);
    expect(job.mode).toBe("compressed");
    expect(job.format).toBe("tar.gz");
    expect(job.keep).toBe(14);
    expect(job.stem).toBe("nightly_etc");
    // filters were normalised by parseFilterSpec, not stored raw
    expect(job.filters).toEqual({
      include: [{ ext: ["txt", "conf"] }],
      exclude: [],
    });
    expect(job.schedule).toBe("0 0 * * *"); // @daily normalised
    expect(typeof job.nextRunAt).toBe("string");
    const row = await prisma.fileBackupJob.findUnique({
      where: { id: job.id },
    });
    expect(row?.nextRunAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("the stem is unique per tenant, so rotation can never confuse two jobs", async () => {
    const a = await post(JOBS, await jobBody({ name: "/app" }));
    const b = await post(JOBS, await jobBody({ name: "app" })); // same safeFileStem shape
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    const stems = [(await jsonOf(a)).job.stem, (await jsonOf(b)).job.stem];
    expect(new Set(stems).size).toBe(2);
    expect(stems[0]).toBe("_app"); // safeFileStem("/app")
    expect(stems[1]).toBe("app"); // safeFileStem("app") — different output prefix, same intuition
    // two names that CLEAN to the same stem collide and get the -2 suffix
    const c1 = await post(JOBS, await jobBody({ name: "nightly/app" }));
    const c2 = await post(JOBS, await jobBody({ name: "nightly_app" }));
    expect([(await jsonOf(c1)).job.stem, (await jsonOf(c2)).job.stem]).toEqual([
      "nightly_app",
      "nightly_app-2",
    ]);
    // the exact same NAME is a different row error: unique(tenantId,name)
    const dup = await post(JOBS, await jobBody({ name: "/app" }));
    expect(dup.status).toBe(409);
  });

  it("a too-frequent schedule is refused with the env knob in the message", async () => {
    const res = await post(JOBS, await jobBody({ schedule: "* * * * *" }));
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(
      /FILES_BACKUP_MIN_INTERVAL_MIN/,
    );
  });

  it("a schedule that can never fire is refused", async () => {
    const res = await post(JOBS, await jobBody({ schedule: "0 0 30 2 *" })); // Feb 30
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(/never fires/);
  });

  it("an invalid cron expression and an unknown time zone are 400s", async () => {
    const bad = await post(JOBS, await jobBody({ schedule: "not a cron" }));
    expect(bad.status).toBe(400);
    const tz = await post(
      JOBS,
      await jobBody({ timezone: "Mars/Olympus_Mons" }),
    );
    expect(tz.status).toBe(400);
  });

  it("a read-only destination root is a 409 that names the root", async () => {
    const res = await post(JOBS, await jobBody({ destRootId: roRoot.id }));
    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error.message).toMatch(/read-only/);
  });

  it("destPath inside a source path is refused WITHIN a root: rotation must never eat the source", async () => {
    // both sides live on the DEST root so the same-subtree rule applies
    const res = await post(
      JOBS,
      await jobBody({
        sourceRootId: dstRoot.id,
        sourcePath: "data",
        destRootId: dstRoot.id,
        destPath: "data/backups",
      }),
    );
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(/inside a source path/);
    // across DIFFERENT roots the same paths are legitimate (two different volumes)
    const ok = await post(
      JOBS,
      await jobBody({ sourcePath: "data", destPath: "data/backups" }),
    );
    expect(ok.status).toBe(201);
  });

  it("a bad filter is a 400 whose message names the exact rule", async () => {
    const res = await post(
      JOBS,
      await jobBody({
        filters: {
          include: [{ ext: ["ok"] }, { preset: "nope" }],
          exclude: [],
        },
      }),
    );
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(/include\[1\]/);
  });

  it("unknown body fields are refused (.strict()), not ignored", async () => {
    const res = await post(JOBS, await jobBody({ credential: "hunter2" }));
    expect(res.status).toBe(400);
  });

  it("a root id from nowhere is a 404 for that root, mentioning no other table", async () => {
    const res = await post(JOBS, await jobBody({ sourceRootId: 999_999 }));
    expect(res.status).toBe(404);
    expect((await jsonOf(res)).error.message).toMatch(/Source file root/);
  });

  it("PATCH merges onto the stored job and re-validates the merged semantics", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "merge-me", keep: 5 }),
    );
    const id = (await jsonOf(created)).job.id as number;

    const patchRes = await patch(`${JOBS}/${id}`, { schedule: "0 4 * * *" });
    expect(patchRes.status).toBe(200);
    const patched = (await jsonOf(patchRes)).job;
    expect(patched.schedule).toBe("0 4 * * *");
    expect(patched.keep).toBe(5); // untouched fields survive
    expect(patched.filters).toEqual({
      include: [{ ext: ["txt", "conf"] }],
      exclude: [],
    });

    // A schedule-only edit is still validated for the MERGED job: below floor.
    const tooFast = await patch(`${JOBS}/${id}`, { schedule: "*/2 * * * *" });
    expect(tooFast.status).toBe(400);

    // Renaming must NOT change the stem (rotation identifies outputs by it).
    const renamed = await patch(`${JOBS}/${id}`, { name: "merge-me-too" });
    expect((await jsonOf(renamed)).job.stem).toBe("merge-me");
  });

  it("enable/disable toggles the arming flag and nextRunAt", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "arming", enabled: true }),
    );
    const createdJob = (await jsonOf(created)).job;
    const id = createdJob.id as number;
    expect(createdJob.nextRunAt).not.toBeNull();

    const off = await post(`${JOBS}/${id}/disable`);
    expect(off.status).toBe(200);
    const offJob = (await jsonOf(off)).job;
    expect(offJob.enabled).toBe(false);
    expect(offJob.nextRunAt).toBeNull();

    const on = await post(`${JOBS}/${id}/enable`);
    const onJob = (await jsonOf(on)).job;
    expect(onJob.enabled).toBe(true);
    expect(onJob.nextRunAt).not.toBeNull();
  });

  it("deleting a job removes rows and NEVER the bytes already copied", async () => {
    const body = await jobBody({ name: "delete-me", enabled: false });
    const created = await post(JOBS, body);
    const id = (await jsonOf(created)).job.id as number;
    // run it once so a real output exists
    expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
    const before = (await fs.readdir(path.join(dstBase, "out"))).length;
    expect(before).toBeGreaterThan(0);
    const del = await req(`${JOBS}/${id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await jsonOf(del)).toEqual({ ok: true });
    expect(await prisma.fileBackupJob.findUnique({ where: { id } })).toBeNull();
    expect(
      await prisma.fileBackupRun.findMany({ where: { jobId: id } }),
    ).toEqual([]);
    expect((await fs.readdir(path.join(dstBase, "out"))).length).toBe(before); // bytes SURVIVE
  });

  it("create/enable/disable/delete each write an audit row with ids and paths only", async () => {
    const created = await post(JOBS, await jobBody({ name: "audited" }));
    const id = (await jsonOf(created)).job.id as number;
    await post(`${JOBS}/${id}/disable`);
    await post(`${JOBS}/${id}/enable`);
    await req(`${JOBS}/${id}`, { method: "DELETE" });
    const rows = await prisma.auditLog.findMany({
      where: {
        action: {
          in: [
            "file.backup_job_create",
            "file.backup_job_enable",
            "file.backup_job_disable",
            "file.backup_job_delete",
          ],
        },
      },
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => r.action)).toEqual([
      "file.backup_job_create",
      "file.backup_job_disable",
      "file.backup_job_enable",
      "file.backup_job_delete",
    ]);
    const create = rows[0]!;
    const after = JSON.parse(String(create.afterJson)) as Record<
      string,
      unknown
    >;
    expect(after.sourceRootId).toBe(srcRoot.id);
    expect(String(JSON.stringify(after))).not.toMatch(/hunter2|password/i);
    const del = rows[3]!;
    expect(JSON.parse(String(del.afterJson)).outputFilesDeleted).toBe(false);
  });
});

/* ─────────────────────────────────────────────────── preview + validation ──── */

describe("preview = engine truth", () => {
  it("an ad-hoc preview matches exactly the files the same spec selects", async () => {
    const res = await post(`${JOBS}/preview`, {
      sourceRootId: srcRoot.id,
      sourcePath: "data",
      filters: { include: [{ ext: ["txt", "conf"] }], exclude: [] },
    });
    expect(res.status).toBe(200);
    const p = await jsonOf(res);
    expect(p.matched).toBe(2);
    expect(p.sample.sort()).toEqual(["data/a.txt", "data/conf.d/b.conf"]);
    expect(p.truncated).toBe(false);
    expect(p.describe.length).toBeGreaterThan(0);
    expect(p.rootName).toBe("bkapi src");
  });

  it("a preview by jobId uses the STORED definition", async () => {
    const created = await post(JOBS, await jobBody({ name: "preview-by-id" }));
    const id = (await jsonOf(created)).job.id as number;
    const res = await post(`${JOBS}/preview`, { jobId: id });
    const p = await jsonOf(res);
    expect(p.jobId).toBe(id);
    expect(p.name).toBe("preview-by-id");
    expect(p.matched).toBe(2);
  });

  it("the preview budget truncates instead of lying and reports stopReason", async () => {
    env.FILES_BACKUP_PREVIEW_SCAN_MAX = 100; // floor is 100
    await fs.mkdir(path.join(srcBase, "data/deep1/deep2"), { recursive: true });
    for (let i = 0; i < 150; i++)
      await fs.writeFile(
        path.join(srcBase, "data/deep1/deep2", `f${i}.bin`),
        "x",
      );
    const res = await post(`${JOBS}/preview`, {
      sourceRootId: srcRoot.id,
      sourcePath: "data",
      // selective-but-hopeless spec: everything matches nothing, huge scan
      filters: { include: [{ ext: ["nope"] }], exclude: [] },
    });
    expect(res.status).toBe(200);
    const p = await jsonOf(res);
    expect(p.matched).toBe(0);
    expect(p.scanned).toBeLessThanOrEqual(100);
    expect(p.stopReason).toBe("scan-budget");
    expect(p.truncated).toBe(true);
  });

  it("filter errors from the preview path are 400s with the engine's message", async () => {
    const res = await post(`${JOBS}/preview`, {
      sourceRootId: srcRoot.id,
      sourcePath: "data",
      filters: { include: [{ includeGlobs: ["../*"] }], exclude: [] },
    });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(/may not contain/);
  });

  it("validate-schedule answers honestly even for a schedule it would refuse to save", async () => {
    const res = await get(
      `${JOBS}/validate-schedule?expr=${encodeURIComponent("*/2 * * * *")}&count=3`,
    );
    expect(res.status).toBe(200);
    const d = await jsonOf(res);
    expect(d.ok).toBe(true);
    expect(d.nextRuns.length).toBe(3);
    expect(d.minGapMinutes).toBe(2);
    expect(d.error).toMatch(/FILES_BACKUP_MIN_INTERVAL_MIN/);
    const never = await get(
      `${JOBS}/validate-schedule?expr=${encodeURIComponent("0 0 30 2 *")}`,
    );
    expect((await jsonOf(never)).nextRuns).toEqual([]);
    const bad = await get(`${JOBS}/validate-schedule?expr=nope`);
    expect((await jsonOf(bad)).ok).toBe(false);
  });
});

/* ─────────────────────────────────────────────────────────── run-now + runs ── */

describe("run now", () => {
  it("a manual compressed run writes a real archive, records the run row, and audits it", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "manual-run", enabled: false, keep: 3 }),
    );
    const id = (await jsonOf(created)).job.id as number;

    const res = await post(`${JOBS}/${id}/run`);
    expect(res.status).toBe(202);
    const run = (await jsonOf(res)).run;
    expect(run.status).toBe("ok");
    expect(run.matched).toBe(2);
    expect(run.copied).toBe(2);
    expect(run.error).toBeNull();
    expect(run.stopReason).toBeNull();
    expect(typeof run.bytesOut).toBe("string");
    expect(run.bytesOut).toMatch(/^\d+$/);
    expect(run.archiveKey).toMatch(/^out\/manual-run-\d{8}-\d{6}\.tar\.gz$/);

    // real file on disk, and the run row agrees with the response
    const files = await fs.readdir(path.join(dstBase, "out"));
    expect(files.length).toBe(1);
    expect(path.join("out", files[0]!)).toBe(run.archiveKey);
    const row = await prisma.fileBackupRun.findUnique({
      where: { id: run.runId },
    });
    expect(row?.status).toBe("ok");
    expect(String(row?.bytesOut)).toBe(run.bytesOut);
    // the FILTER SNAPSHOT was taken at run creation, not read back later
    expect(row?.filtersSnapshot).toEqual({
      include: [{ ext: ["txt", "conf"] }],
      exclude: [],
    });

    // job bookkeeping
    const job = (await jsonOf(await get(`${JOBS}/${id}`))).job;
    expect(job.lastStatus).toBe("ok");
    expect(job.consecutiveFailures).toBe(0);
    expect(job.lastOutput).toBe(run.archiveKey);

    const audits = await prisma.auditLog.findMany({
      where: { action: "file.backup_run" },
      orderBy: { id: "desc" },
      take: 3,
    });
    const audit = audits.find((a) => Number(a.entityId) === run.runId)!;
    expect(audit).toBeTruthy();
    const after = JSON.parse(String(audit.afterJson)) as Record<
      string,
      unknown
    >;
    expect(after.trigger).toBe("manual");
    expect(after.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(after.status).toBe("ok");
  });

  it("the run's filter snapshot survives a later filter edit", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "snapshot", enabled: false }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const run = (await jsonOf(await post(`${JOBS}/${id}/run`))).run;
    await patch(`${JOBS}/${id}`, {
      filters: { include: [{ ext: ["log"] }], exclude: [] },
    });
    const detail = await jsonOf(await get(`${JOBS}/runs/${run.runId}`));
    expect(detail.run.filtersSnapshot).toEqual({
      include: [{ ext: ["txt", "conf"] }],
      exclude: [],
    });
    expect(detail.run.detail).toBeTruthy(); // single-run view carries detail
    expect(
      (await jsonOf(await get(`${JOBS}/${id}/runs`))).runs[0].detail,
    ).toBeUndefined(); // list does not
  });

  it("a copy-mode job mirrors the tree per run directory", async () => {
    const created = await post(
      JOBS,
      await jobBody({
        name: "copier",
        enabled: false,
        mode: "copy",
        destPath: "mirror",
        filters: { include: [{ ext: ["txt"] }], exclude: [] },
      }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const run = (await jsonOf(await post(`${JOBS}/${id}/run`))).run;
    expect(run.status).toBe("ok");
    expect(run.archiveKey).toBeNull(); // copy mode has no archive
    const dirs = await fs.readdir(path.join(dstBase, "mirror"));
    expect(dirs.length).toBe(1);
    expect(dirs[0]).toMatch(/^copier-\d{8}-\d{6}$/);
    expect(await fs.readdir(path.join(dstBase, "mirror", dirs[0]!))).toEqual([
      "a.txt",
    ]);
  });

  it("a zero-match run is partial + no-matches (and consecutiveFailures stays 0)", async () => {
    const created = await post(
      JOBS,
      await jobBody({
        name: "nothing-to-copy",
        enabled: false,
        filters: { include: [{ ext: ["zzz"] }], exclude: [] },
      }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const run = (await jsonOf(await post(`${JOBS}/${id}/run`))).run;
    expect(run.status).toBe("partial");
    expect(run.stopReason).toBe("no-matches");
    const job = (await jsonOf(await get(`${JOBS}/${id}`))).job;
    expect(job.lastStatus).toBe("partial");
    expect(job.consecutiveFailures).toBe(0);
  });

  it("a selection with one deleted path runs partial and the run row says which", async () => {
    await fs.mkdir(path.join(srcBase, "extra"), { recursive: true });
    await fs.writeFile(path.join(srcBase, "extra/c.txt"), "third party");
    const created = await post(
      JOBS,
      await jobBody({
        name: "half-gone",
        enabled: false,
        sourcePath: undefined,
        sourcePaths: ["data", "gone", "extra"],
        destPath: "multi",
      }),
    );
    const createdBody = await jsonOf(created);
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    const id = createdBody.job.id as number;
    expect(createdBody.job.sourcePaths).toEqual(["data", "gone", "extra"]);

    const preview = await jsonOf(await post(`${JOBS}/preview`, { jobId: id }));
    expect(preview.missing).toEqual([
      { path: "gone", reason: "not found on the source root" },
    ]);

    const run = (await jsonOf(await post(`${JOBS}/${id}/run`))).run;
    expect(run.status).toBe("partial");
    expect(run.stopReason).toBe("source-missing");
    expect(run.matched).toBe(3); // data/a.txt + data/conf.d/b.conf + extra/c.txt
    expect(run.error).toBeNull(); // a warning, not a failure

    // The reason has to survive into the stored row and this job's history;
    // a `partial` with no explanation is what makes people distrust backups.
    const row = await prisma.fileBackupRun.findUnique({
      where: { id: run.runId },
    });
    expect(row?.notes).toEqual([expect.stringContaining("gone")]);
    const detail = await jsonOf(await get(`${JOBS}/runs/${run.runId}`));
    expect(detail.run.notes.join(" ")).toMatch(/missing-source\(gone\)/);
  });

  it("a selection whose every path is gone fails without leaving a file behind", async () => {
    const created = await post(
      JOBS,
      await jobBody({
        name: "all-gone",
        enabled: false,
        sourcePath: undefined,
        sourcePaths: ["nope", "also-nope"],
        destPath: "nowhere",
      }),
    );
    expect(created.status).toBe(201);
    const id = (await jsonOf(created)).job.id as number;
    const run = (await jsonOf(await post(`${JOBS}/${id}/run`))).run;
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/None of the 2 selected source path\(s\) exist/);
    // "failed before a byte was written" means no partial file either
    expect(
      await fs.readdir(path.join(dstBase, "nowhere")).catch(() => []),
    ).toEqual([]);
  });

  it("PATCH replaces the whole source-path set", async () => {
    const created = await post(
      JOBS,
      await jobBody({
        name: "repoint",
        enabled: false,
        sourcePath: undefined,
        sourcePaths: ["data", "extra"],
        destPath: "repoint",
      }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const patched = await jsonOf(
      await patch(`${JOBS}/${id}`, { sourcePaths: ["extra"] }),
    );
    expect(patched.job.sourcePaths).toEqual(["extra"]);
    expect(patched.job.sourcePath).toBe("extra"); // legacy mirror stays in sync
  });

  it("a selection that nests one path inside another is refused", async () => {
    const res = await post(
      JOBS,
      await jobBody({
        name: "nested",
        sourcePath: undefined,
        sourcePaths: ["data", "data/conf.d"],
      }),
    );
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(/must not nest/);
  });

  it("while the lease is held, run-now answers 409 and records a skipped-overlap run WITHOUT touching failures", async () => {
    const { acquireJobLock, releaseJobLock } =
      await import("../services/job-lock.service.js");
    const created = await post(
      JOBS,
      await jobBody({ name: "locked", enabled: false }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const held = await acquireJobLock(
      `files:backup:${id}`,
      60_000,
      "some-other-holder",
    );
    expect(held).toBe(true);
    try {
      const res = await post(`${JOBS}/${id}/run`);
      expect(res.status).toBe(409);
      const body = await jsonOf(res);
      expect(body.run.status).toBe("skipped-overlap");
      expect(body.run.matched).toBeNull();
      const rows = await prisma.fileBackupRun.findMany({
        where: { jobId: id },
      });
      expect(rows.length).toBe(1);
      expect(rows[0]!.status).toBe("skipped-overlap");
      expect(rows[0]!.stopReason).toBe("overlap");
      const job = (await jsonOf(await get(`${JOBS}/${id}`))).job;
      expect(job.consecutiveFailures).toBe(0); // an overlap is not a failure
      expect(job.lastStatus).toBe("skipped-overlap");
    } finally {
      await releaseJobLock(`files:backup:${id}`, "some-other-holder");
    }
    // and once released, it runs
    expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
  });

  it("run-now on a job id belonging to another tenant is 404 before the fire", async () => {
    // MSP off in this suite's license state (scoped tenant = 0 = unscoped), so
    // the guarded path is exercised through a MISSING id on every verb.
    const res = await post(`${JOBS}/999999/run`);
    expect(res.status).toBe(404);
    expect(
      (await prisma.fileBackupRun.findMany({ where: { jobId: 999999 } }))
        .length,
    ).toBe(0);
  });

  it("runs history is keyset-paged newest first and the limit is honoured", async () => {
    const created = await post(
      JOBS,
      await jobBody({
        name: "paged",
        enabled: false,
        filters: { include: [{ ext: ["zzz"] }], exclude: [] },
      }),
    );
    const id = (await jsonOf(created)).job.id as number;
    for (let i = 0; i < 5; i++)
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
    const p1 = await jsonOf(await get(`${JOBS}/${id}/runs?limit=2`));
    expect(p1.runs.length).toBe(2);
    expect(p1.runs[0].id).toBeGreaterThan(p1.runs[1].id);
    expect(p1.nextBefore).toBe(p1.runs[1].id);
    const p2 = await jsonOf(
      await get(`${JOBS}/${id}/runs?limit=2&before=${p1.nextBefore}`),
    );
    expect(p2.runs[0].id).toBeLessThan(p1.runs[1].id);
    const all = await jsonOf(await get(`${JOBS}/${id}/runs`));
    expect(all.runs.length).toBe(5);
    expect(all.nextBefore).toBeNull();
  });

  it("rotation: keep=N prunes only this job's own archives inside destPath", async () => {
    const created = await post(
      JOBS,
      await jobBody({
        name: "rotator",
        enabled: false,
        keep: 2,
        filters: { include: [{ ext: ["log"] }], exclude: [] },
      }),
    );
    const id = (await jsonOf(created)).job.id as number;
    // Pre-seed THREE old own-archives (names carry their second-stamped time)
    // plus files rotation must never touch. Then one live run triggers the trim.
    await fs.mkdir(path.join(dstBase, "out"), { recursive: true });
    await fs.writeFile(
      path.join(dstBase, "out", "someone-elses-backup.tar.gz"),
      "keep me",
    );
    await fs.writeFile(
      path.join(dstBase, "out", "rotatorx-20250101-000000.tar.gz"),
      "different stem",
    );
    const olds = ["20250101-000000", "20250102-000000", "20250103-000000"].map(
      (ts) => `rotator-${ts}.tar.gz`,
    );
    for (const n of olds)
      await fs.writeFile(path.join(dstBase, "out", n), "old");
    const r = await post(`${JOBS}/${id}/run`);
    expect(r.status).toBe(202);
    const live = (await jsonOf(r)).run.archiveKey as string; // out/rotator-<now>.tar.gz
    const files = (await fs.readdir(path.join(dstBase, "out"))).sort();
    // newest two survive: the two most recent OLD names + the live run? keep=2
    // of {3 old + live} sorted desc by name: live (2026+) > 20250103 > 20250102 > 20250101
    // → survivors: live + 20250103; deleted: 20250102 + 20250101.
    expect(files.some((f) => live.endsWith(f))).toBe(true);
    expect(files).toContain("rotator-20250103-000000.tar.gz");
    expect(files).not.toContain("rotator-20250102-000000.tar.gz");
    expect(files).not.toContain("rotator-20250101-000000.tar.gz");
    expect(files).toContain("someone-elses-backup.tar.gz");
    expect(files).toContain("rotatorx-20250101-000000.tar.gz");
    const audits = await prisma.auditLog.findMany({
      where: { action: "file.backup_run" },
      orderBy: { id: "desc" },
      take: 1,
    });
    const rot = (
      JSON.parse(String(audits[0]!.afterJson)) as {
        rotation: { deleted: number; kept: number };
      }
    ).rotation;
    expect(rot.deleted).toBe(2);
    expect(rot.kept).toBe(2);
  });

  it("run history rows are trimmed to FILES_BACKUP_RUN_KEEP per job", async () => {
    env.FILES_BACKUP_RUN_KEEP = 5;
    const created = await post(
      JOBS,
      await jobBody({
        name: "trimmed",
        enabled: false,
        keep: 0,
        filters: { include: [{ ext: ["zzz"] }], exclude: [] },
      }),
    );
    const id = (await jsonOf(created)).job.id as number;
    for (let i = 0; i < 7; i++)
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
    const left = await prisma.fileBackupRun.findMany({
      where: { jobId: id },
      orderBy: { id: "asc" },
    });
    expect(left.length).toBe(5);
    // the NEWEST survived
    const all = await jsonOf(await get(`${JOBS}/${id}/runs`));
    expect(all.runs[0].id).toBe(left[4]!.id);
  });

  it("a job writing into a readOnly destination mid-flight fails the RUN with 202 and an error row", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "midflight", enabled: false, destPath: "out" }),
    );
    const id = (await jsonOf(created)).job.id as number;
    // flip the DEST ROOT to read-only after the job was saved
    const dstRow = await prisma.fileRoot.findUnique({
      where: { id: dstRoot.id },
    });
    await prisma.fileRoot.update({
      where: { id: dstRoot.id },
      data: { readOnly: true },
    });
    try {
      const res = await post(`${JOBS}/${id}/run`);
      expect(res.status).toBe(202);
      const run = (await jsonOf(res)).run;
      expect(run.status).toBe("failed");
      expect(run.error).toMatch(/read-only/);
      expect(run.matched).toBeNull(); // never got far enough to enumerate
      expect(run.bytesOut).toBeNull(); // NULL, not 0: it never looked
    } finally {
      await prisma.fileRoot.update({
        where: { id: dstRoot.id },
        data: { readOnly: dstRow?.readOnly ?? false },
      });
    }
  });
});

/* ─────────────────────────────────────────────────────────── run alerting ── */

describe("failure alerting (a silently-dead backup is the real failure mode)", () => {
  it("trips at the consecutive-failure floor and resolves when the job stops failing", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "screamer", enabled: false }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const dedup = `rackmap:files:backup:${id}`;
    const actions = async () =>
      (
        await prisma.alertEvent.findMany({
          where: { dedupKey: dedup },
          orderBy: { id: "asc" },
        })
      ).map((e) => e.action);
    const events = () =>
      prisma.alertEvent.findMany({
        where: { dedupKey: dedup },
        orderBy: { id: "asc" },
      });

    const dstRow = await prisma.fileRoot.findUniqueOrThrow({
      where: { id: dstRoot.id },
    });
    const poison = () =>
      prisma.fileRoot.update({
        where: { id: dstRoot.id },
        data: { readOnly: true },
      });
    const heal = () =>
      prisma.fileRoot.update({
        where: { id: dstRoot.id },
        data: { readOnly: dstRow.readOnly },
      });
    try {
      // Failure #1 stays below the floor (default 2): one transient hiccup must
      // not page anyone.
      await poison();
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
      expect(await actions()).toEqual([]);

      // Failure #2 reaches FILES_BACKUP_ALERT_AFTER_FAILURES: exactly one page.
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
      let evs = await events();
      expect(evs.map((e) => e.action)).toEqual(["trigger"]);
      expect(evs[0]!.type).toBe("system");
      expect(evs[0]!.severity).toBe("error");
      expect(evs[0]!.title).toContain("screamer");
      expect(evs[0]!.title).toMatch(/failed 2 time\(s\)/);
      expect(evs[0]!.payload).toMatchObject({
        jobId: id,
        consecutiveFailures: 2,
      } as Record<string, unknown>);
      // The summary names the job AND the reason the operator can act on.
      expect(evs[0]!.summary).toMatch(/read-only/i);

      // Failure #3: the floor is a THRESHOLD, not a latch — the row counts each
      // failure and re-triggers with the SAME dedup key (the channel side is
      // what dedups/renotify). Pinned here because it is the contract.
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
      expect(await actions()).toEqual(["trigger", "trigger"]);

      // A zero-match run is `partial`, NOT failed — yet it does close the
      // incident: what the page cared about ("it is failing repeatedly") is
      // over. Proves the ladder counts `failed`, not "not ok".
      await heal();
      await patch(`${JOBS}/${id}`, {
        filters: { include: [{ ext: ["zzz"] }], exclude: [] },
      });
      const partialRun = await jsonOf(await post(`${JOBS}/${id}/run`));
      expect(partialRun.run.status).toBe("partial");
      expect(await actions()).toEqual(["trigger", "trigger", "resolve"]);
      expect((await events())[2]!.severity).toBe("info");

      // A single new failure after the ladder reset does NOT re-page on its
      // own (it is failure #1 again, not #3).
      await poison();
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(202);
      expect((await actions()).filter((a) => a === "trigger")).toHaveLength(2);
    } finally {
      await heal();
    }
  });

  it("an overlap or a success closes nothing that was never opened", async () => {
    const created = await post(
      JOBS,
      await jobBody({ name: "quiet", enabled: false }),
    );
    const id = (await jsonOf(created)).job.id as number;
    const dedup = `rackmap:files:backup:${id}`;
    expect((await post(`${JOBS}/${id}/run`)).status).toBe(202); // clean ok run
    const { acquireJobLock, releaseJobLock } =
      await import("../services/job-lock.service.js");
    const held = await acquireJobLock(
      `files:backup:${id}`,
      60_000,
      "some-other-holder",
    );
    expect(held).toBe(true);
    try {
      expect((await post(`${JOBS}/${id}/run`)).status).toBe(409); // overlap
    } finally {
      await releaseJobLock(`files:backup:${id}`, "some-other-holder");
    }
    // Neither run wrote an event — not a trigger (nothing failed), not a
    // resolve (nothing was ever paged): "success" pages nobody for free.
    expect(await prisma.alertEvent.count({ where: { dedupKey: dedup } })).toBe(
      0,
    );
  });
});

/* ───────────────────────────────────────────────────────────────── scheduler ── */

describe("scheduler reconcile", () => {
  it("arms enabled jobs, unarms disabled ones, re-arms on schedule change only", async () => {
    const { reconcileBackupSchedules, stopBackupScheduler, armedBackupJobIds } =
      await import("../services/files/backup-scheduler.js");
    try {
      stopBackupScheduler();
      await prisma.fileBackupJob.deleteMany({});
      const on = await post(JOBS, await jobBody({ name: "sched-on" }));
      const off = await post(
        JOBS,
        await jobBody({ name: "sched-off", enabled: false }),
      );
      const onId = (await jsonOf(on)).job.id as number;
      const offId = (await jsonOf(off)).job.id as number;

      let r = await reconcileBackupSchedules();
      expect(armedBackupJobIds()).toEqual([onId]);
      expect(r.armed).toBe(1);
      expect(armedBackupJobIds()).not.toContain(offId);

      // a filter-only edit does not churn the timer
      await patch(`${JOBS}/${onId}`, {
        filters: { include: [{ ext: ["txt"] }], exclude: [] },
      });
      r = await reconcileBackupSchedules();
      expect(r.rearmed).toBe(0);
      expect(r.removed).toBe(0);

      // a schedule edit DOES
      await patch(`${JOBS}/${onId}`, { schedule: "0 4 * * *" });
      r = await reconcileBackupSchedules();
      expect(r.removed).toBe(1);
      expect(r.rearmed).toBe(1);

      // disabling unarms within a tick
      await post(`${JOBS}/${onId}/disable`);
      r = await reconcileBackupSchedules();
      expect(r.removed).toBe(1);
      expect(armedBackupJobIds()).toEqual([]);
    } finally {
      stopBackupScheduler();
      await prisma.fileBackupJob.deleteMany({});
    }
  });

  it("a fire for a row deleted or disabled between tick and fire is a no-op", async () => {
    const { fireBackupJob } =
      await import("../services/files/backup-scheduler.js");
    await fireBackupJob({ id: 999_999, name: "gone" }); // must not throw
    const created = await post(
      JOBS,
      await jobBody({ name: "disabled-fire", enabled: false }),
    );
    const id = (await jsonOf(created)).job.id as number;
    await fireBackupJob({ id, name: "disabled-fire" });
    expect(
      await prisma.fileBackupRun.findMany({ where: { jobId: id } }),
    ).toEqual([]);
  });
});
