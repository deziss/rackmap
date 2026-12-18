import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * The report scheduler: reconcile arms/disarms croner to match the DB, a fire
 * takes the shared JobLock (so N replicas produce ONE run per scheduled
 * instant), and a lease held elsewhere means the fire is skipped WITHOUT a run
 * row. Pure cron/timezone maths is in reports-schedule.test.ts; artifact bytes
 * are covered by reports-routes.test.ts and the writer tests.
 */

const { prisma } = await import("../db.js");
const { acquireJobLock, releaseJobLock } = await import("../services/job-lock.service.js");
const {
  armedReportIds,
  fireDefinition,
  reconcileReportSchedules,
  scheduledReportCount,
  stopReportScheduler,
} = await import("../services/reports/scheduler.js");
const { reportLockName } = await import("../services/reports/schedule.js");

const P = "rs";

let defsCreated: number[] = [];

async function makeDef(over: Partial<{ name: string; schedule: string; timezone: string; active: boolean }> = {}) {
  const row = await prisma.reportDefinition.create({
    data: {
      name: over.name ?? `${P}-def-${Math.random().toString(36).slice(2, 8)}`,
      kind: "asset_inventory",
      recipients: [],
      formats: ["csv"],
      schedule: over.schedule ?? "0 2 * * *",
      timezone: over.timezone ?? "UTC",
      active: over.active ?? true,
    },
    select: { id: true },
  });
  defsCreated.push(row.id);
  return row.id;
}

beforeAll(() => {
  stopReportScheduler(); // no timers; the tests reconcile by hand
  resetRateLimits();
});

afterEach(async () => {
  // Fully disarm between tests so each reconcile starts from an empty map.
  await prisma.reportDefinition.deleteMany({ where: { id: { in: defsCreated } } });
  defsCreated = [];
  await reconcileReportSchedules();
});

afterAll(async () => {
  stopReportScheduler();
  await prisma.reportDefinition.deleteMany({ where: { id: { in: defsCreated } } });
  await prisma.reportRun.deleteMany({ where: { definitionName: { startsWith: `${P}-` } } });
  await prisma.reportArtifact.deleteMany({ where: { run: { definitionName: { startsWith: `${P}-` } } } });
  await prisma.auditLog.deleteMany({ where: { action: "report.run" } });
  await prisma.schedulerLock.deleteMany({ where: { name: { startsWith: "report:" } } });
});

describe("reconcileReportSchedules", () => {
  it("arms active definitions, leaves paused ones alone, and re-arms only what changed", async () => {
    const a = await makeDef();
    const b = await makeDef();
    const paused = await makeDef({ active: false });

    let r = await reconcileReportSchedules();
    expect(armedReportIds()).toEqual([a, b]);
    expect(armedReportIds()).not.toContain(paused);
    expect(scheduledReportCount()).toBe(2);

    // Second pass with nothing changed: no churn.
    r = await reconcileReportSchedules();
    expect(r).toEqual({ armed: 2, rearmed: 0, removed: 0 });

    // Editing the schedule changes the arm key: old croner stops, new one arms.
    await prisma.reportDefinition.update({ where: { id: b }, data: { schedule: "30 3 * * *" } });
    r = await reconcileReportSchedules();
    expect(r.removed).toBe(1); // the stale arm
    expect(r.rearmed).toBe(1); // the fresh one
    expect(armedReportIds()).toEqual([a, b]);

    // Deactivating and deleting disarm.
    await prisma.reportDefinition.update({ where: { id: a }, data: { active: false } });
    r = await reconcileReportSchedules();
    expect(r.removed).toBe(1);
    expect(armedReportIds()).toEqual([b]);
  });

  it("a definition whose schedule cannot be armed at all stays unarmed, loudly, without killing the loop", async () => {
    const ok = await makeDef();
    // A row a UI save could not produce (schedule written by SQL/restore),
    // standing in for a bad expression reaching the armer. A merely-never-
    // firing-but-valid expression DOES arm (croner constructs it happily);
    // what throws is an expression the shared parser refuses.
    const broken = await prisma.reportDefinition.create({
      data: { name: `${P}-broken`, kind: "asset_inventory", recipients: [], formats: ["csv"], schedule: "every tuesday please", timezone: "UTC", active: true },
      select: { id: true },
    });
    defsCreated.push(broken.id);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await reconcileReportSchedules();
      expect(armedReportIds()).toEqual([ok]); // only the good one armed
      expect(r.armed).toBe(1);
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("scheduled fire vs the shared JobLock", () => {
  it("the fire takes report:<id>, produces exactly one run, and is audited as scheduler-driven", async () => {
    const id = await makeDef();
    const acquired = await fireDefinition({ id, name: `${P}-fire`, kind: "asset_inventory", recipients: [], formats: ["csv"], scope: {} });
    expect(acquired).toBe(true);
    const runs = await prisma.reportRun.findMany({ where: { definitionId: id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.trigger).toBe("schedule");
    const audit = await prisma.auditLog.findFirst({ where: { action: "report.run", entityId: String(runs[0]!.id) } });
    expect(audit!.actorEmail).toBe("scheduler"); // never mistaken for a human click
  });

  it("a lease held by another replica makes this fire skip WITHOUT writing a run row", async () => {
    const id = await makeDef();
    const held = await acquireJobLock(reportLockName(id), 60_000, "other-replica:99");
    expect(held).toBe(true);
    try {
      const acquired = await fireDefinition({ id, name: `${P}-dup`, kind: "asset_inventory", recipients: [], formats: ["csv"], scope: {} });
      expect(acquired).toBe(false);
      expect(await prisma.reportRun.count({ where: { definitionId: id } })).toBe(0);
    } finally {
      await releaseJobLock(reportLockName(id), "other-replica:99");
    }
    // After release the same fire works — proving the skip was the lease, not a bug.
    expect(await fireDefinition({ id, name: `${P}-dup`, kind: "asset_inventory", recipients: [], formats: ["csv"], scope: {} })).toBe(true);
  });
});
