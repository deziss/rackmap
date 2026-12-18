import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * The scheduled compliance sweep (T2-4): the two properties that make a
 * fleet-wide SSH job safe to leave switched on.
 *
 *  1. IDEMPOTENCY. `runComplianceScan` runs under the `compliance:scan` lease
 *     with holdUntilExpiry, so a second call — a manual trigger racing the cron,
 *     a second replica whose clock is a second behind, a croner "protect" skip
 *     overlapping a slow sweep — SSHes nothing. Asserted against the REAL
 *     job-lock implementation, because that is the whole mechanism.
 *  2. THE OPT-IN GATE. Nothing is scheduled unless both SCHEDULER_ENABLED and
 *     COMPLIANCE_SCAN_ENABLED are true, and a bad COMPLIANCE_SCAN_CRON degrades
 *     to a logged error instead of killing process startup.
 *
 * scanFleet and croner are mocked (a test must never SSH a host, and asserting
 * on the Cron construction is how the 5-field-mode + protect/catch options and
 * the stop-on-shutdown contract stay pinned). env is mocked only for the three
 * compliance/scheduler keys, keeping the real DATABASE_URL.
 */

const mocks = vi.hoisted(() => ({ scanFleet: vi.fn() }));

vi.mock("../services/compliance/service.js", () => ({
  scanFleet: mocks.scanFleet,
}));

/** Every `new Cron(...)` this spec made, so a test can inspect options+callbacks. */
const cronCalls: { pattern: string; options: Record<string, unknown>; fn: () => void; stopped: boolean }[] = [];

vi.mock("croner", () => {
  class FakeCron {
    private readonly entry: { pattern: string; options: Record<string, unknown>; fn: () => void; stopped: boolean };
    constructor(pattern: string, options: Record<string, unknown>, fn: () => void) {
      if (options && options.mode === "5-part" && !/^(\S+\s+){4}\S+$/.test(pattern)) {
        throw new Error(`invalid 5-field cron expression: ${pattern}`);
      }
      this.entry = { pattern, options: options ?? {}, fn, stopped: false };
      cronCalls.push(this.entry);
    }
    nextRun() {
      return new Date(Date.now() + 60_000);
    }
    stop() {
      this.entry.stopped = true;
    }
  }
  return { Cron: FakeCron };
});

vi.mock("../env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env.js")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      SCHEDULER_ENABLED: true,
      COMPLIANCE_SCAN_ENABLED: true,
      COMPLIANCE_SCAN_CRON: "0 4 * * *",
      JOB_LOCK_TTL_MS: 60_000,
    },
  };
});

const { prisma } = await import("../db.js");
const { runComplianceScan, startComplianceScheduler, stopComplianceScheduler } = await import("../services/compliance/scheduler.js");

const lockRow = () => prisma.schedulerLock.findUnique({ where: { name: "compliance:scan" } });

describe("runComplianceScan — lease-guarded idempotency", () => {
  beforeEach(async () => {
    cronCalls.length = 0;
    await prisma.schedulerLock.deleteMany();
    mocks.scanFleet.mockReset().mockResolvedValue({ scanned: 3, failed: 0, skipped: 0, newViolations: 1, resolvedViolations: 0 });
  });

  it("runs the fleet sweep once and reports it acquired the lease", async () => {
    expect(await runComplianceScan()).toBe(true);
    expect(mocks.scanFleet).toHaveBeenCalledTimes(1);
    const row = await lockRow();
    expect(row).not.toBeNull();
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("a second run while the lease is held sweeps nothing (this is the idempotency claim)", async () => {
    expect(await runComplianceScan()).toBe(true);
    // Back-to-back (manual trigger racing the cron) …
    expect(await runComplianceScan()).toBe(false);
    // … and against a stand-in second replica holding the lease.
    await prisma.schedulerLock.update({ where: { name: "compliance:scan" }, data: { holder: "other-host:4242:deadbeef" } });
    expect(await runComplianceScan()).toBe(false);
    expect(mocks.scanFleet).toHaveBeenCalledTimes(1);
  });

  it("holds the lease after a successful sweep instead of releasing it", async () => {
    // holdUntilExpiry: releasing on success would let a clock-lagged replica
    // pick up the freed lease and SSH the entire fleet twice for the same tick.
    expect(await runComplianceScan()).toBe(true);
    const row = await lockRow();
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps the lease after a failed sweep, and re-runs once it has expired", async () => {
    // holdUntilExpiry=true means the lease is never released early, not even on
    // a throw: a failed compliance sweep is not retried by the next replica for
    // the same wall-clock tick (a fleet is not re-SSHed 60s after a hiccup).
    // Recovery is the TTL, so pin the row into the past and check it is takeable.
    mocks.scanFleet.mockRejectedValueOnce(new Error("ssh exploded"));
    await expect(runComplianceScan()).rejects.toThrow("ssh exploded");
    expect((await lockRow())!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await runComplianceScan()).toBe(false);

    await prisma.schedulerLock.update({ where: { name: "compliance:scan" }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await runComplianceScan()).toBe(true);
    expect(mocks.scanFleet).toHaveBeenCalledTimes(2);
  });
});

describe("startComplianceScheduler — opt-in gate and cron wiring", () => {
  beforeEach(async () => {
    cronCalls.length = 0;
    await prisma.schedulerLock.deleteMany();
    mocks.scanFleet.mockReset().mockResolvedValue({ scanned: 1, failed: 0, skipped: 0, newViolations: 0, resolvedViolations: 0 });
    stopComplianceScheduler();
  });

  afterEach(() => {
    stopComplianceScheduler();
  });

  it("schedules one 5-field job with protect+catch, and stop() stops it", () => {
    startComplianceScheduler();
    expect(cronCalls).toHaveLength(1);
    expect(cronCalls[0]!.pattern).toBe("0 4 * * *");
    expect(cronCalls[0]!.options).toMatchObject({ mode: "5-part", protect: true, catch: true });

    startComplianceScheduler(); // double start must not double-schedule
    expect(cronCalls).toHaveLength(1);

    stopComplianceScheduler();
    expect(cronCalls[0]!.stopped).toBe(true);
  });

  it("the scheduled callback goes through the lease, so a doubled tick cannot re-scan", async () => {
    startComplianceScheduler();
    const tick = cronCalls[0]!.fn;
    tick();
    tick();
    // Let the two (async) ticks settle. Only one may cross the lease.
    await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 50));
    expect(mocks.scanFleet).toHaveBeenCalledTimes(1);
  });

  it("a malformed COMPLIANCE_SCAN_CRON is logged, not thrown at startup", async () => {
    stopComplianceScheduler();
    const { env } = await import("../env.js");
    (env as { COMPLIANCE_SCAN_CRON: string }).COMPLIANCE_SCAN_CRON = "every morning";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(() => startComplianceScheduler()).not.toThrow();
      expect(cronCalls).toHaveLength(0);
      expect(errSpy.mock.calls.map((c) => c.join(" ")).join("\n")).toMatch(/COMPLIANCE_SCAN_CRON/);
    } finally {
      (env as { COMPLIANCE_SCAN_CRON: string }).COMPLIANCE_SCAN_CRON = "0 4 * * *";
      errSpy.mockRestore();
    }
  });

  it("stays switched off when COMPLIANCE_SCAN_ENABLED is false (the shipped default)", async () => {
    stopComplianceScheduler();
    const { env } = await import("../env.js");
    const saved = env.COMPLIANCE_SCAN_ENABLED;
    (env as { COMPLIANCE_SCAN_ENABLED: boolean }).COMPLIANCE_SCAN_ENABLED = false;
    try {
      startComplianceScheduler();
      expect(cronCalls).toHaveLength(0);
    } finally {
      (env as { COMPLIANCE_SCAN_ENABLED: boolean }).COMPLIANCE_SCAN_ENABLED = saved;
    }
  });
});
