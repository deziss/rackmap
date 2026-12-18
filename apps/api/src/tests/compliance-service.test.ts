import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

/**
 * The compliance executor against a fake host (T2-4): connectToServer and
 * execPreferRoot are spied, everything else (probe parse, engine, storage,
 * violation transitions, score) is real. The property under test is the
 * bookkeeping the auditor cares about: transitions open/close violations
 * exactly once, `unsupported`/`unknown` never fake compliance or resolution,
 * and score keeps unsupported out of its denominator.
 */

const mocks = vi.hoisted(() => ({ connectToServer: vi.fn(), execPreferRoot: vi.fn() }));
vi.mock("../services/ssh.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ssh.service.js")>();
  return { ...actual, connectToServer: mocks.connectToServer };
});
vi.mock("../services/remote-exec.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/remote-exec.service.js")>();
  return { ...actual, execPreferRoot: mocks.execPreferRoot };
});

const { prisma } = await import("../db.js");
const { scanServer, scanFleet, closeViolationsForPolicy } = await import("../services/compliance/service.js");
const { fleetScore } = await import("../services/compliance/score.js");
const { COMPLIANCE_PROBE_SCRIPT } = await import("../services/compliance/probe-script.js");
const { appliesToHost, resolveApplicableServerIds } = await import("../services/compliance/applicability.js");

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const block = (kind: string, content: string, truncated = false) =>
  "===" + (truncated ? "TRUNC:" + kind : kind) + "===\n" + b64(content) + "\n";
const unable = (name: string, reason: string) => "===UNAVAILABLE:" + name + "===\n" + b64(reason) + "\n";
const transcript = (...parts: string[]) => "===ROOT===\n" + b64("1\n") + "\n" + parts.join("") + "===END===\n\n";

const HOST_SECURE = transcript(
  block("sshdt", "permitrootlogin no\npasswordauthentication no\n"),
  block("ntp_td", "yes\n"),
  block("tz_td", "Asia/Kolkata\n"),
);
const HOST_ROOT_OPEN = transcript(
  block("sshdt", "permitrootlogin yes\npasswordauthentication no\n"),
  block("ntp_td", "yes\n"),
  block("tz_td", "Asia/Kolkata\n"),
);
const HOST_NO_SSHD = transcript(
  unable("NO_SSHD_BINARY", "no sshd binary is installed or on PATH"),
  block("ntp_td", "yes\n"),
  block("tz_td", "Asia/Kolkata\n"),
);

function execOk(stdout: string) {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
    durationMs: 5,
    ranAsRoot: true,
  };
}

let serverId = 0;
let hostOutput = HOST_SECURE;

async function mkPolicy(over: Record<string, unknown> = {}) {
  return prisma.compliancePolicy.create({
    data: {
      name: `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      checkKind: "sshd_option",
      checkArgs: { option: "PermitRootLogin", expected: "no" },
      scope: "all",
      scopeValues: [],
      severity: "critical",
      enabled: true,
      ...over,
    },
  });
}

beforeAll(() => {
  const admin = prisma.user.findUnique({ where: { email: "admin@inventory.local" } });
  void admin;
});

beforeEach(async () => {
  hostOutput = HOST_SECURE;
  // This spec owns the servers in the test DB: scope="all" policies see every
  // live server, so leftovers from a previous test would move `applicable`.
  await prisma.server.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.complianceViolation.deleteMany({});
  await prisma.complianceCheckResult.deleteMany({});
  await prisma.compliancePolicy.deleteMany({});
  const s = await prisma.server.create({
    data: { hostname: `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.example.com`, ip: "192.0.2.81", username: "ops" },
  });
  serverId = s.id;
  mocks.connectToServer.mockReset().mockResolvedValue({
    client: { end: vi.fn() },
    target: { id: serverId, hostname: s.hostname, ip: s.ip, username: "ops", sshPort: 22 },
    password: undefined,
  });
  mocks.execPreferRoot.mockReset().mockImplementation(async (_c: unknown, script: string) => {
    expect(script).toBe(COMPLIANCE_PROBE_SCRIPT); // the FIXED script only, never a per-policy one
    return execOk(hostOutput);
  });
});

describe("scanServer", () => {
  it("stores one verdict per applicable policy with evidence", async () => {
    const p = await mkPolicy();
    const r = await scanServer(serverId);
    expect(r.answered).toBe(true);
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ policyId: p.id, status: "pass" });
    expect(r.results[0]!.evidence.command).toContain("sshd -T");
    expect(await prisma.complianceCheckResult.count({ where: { serverId } })).toBe(1);
  });

  it("pass→fail opens exactly one violation; the same fail again does not duplicate it", async () => {
    const p = await mkPolicy();
    await scanServer(serverId);
    hostOutput = HOST_ROOT_OPEN;
    const second = await scanServer(serverId);
    expect(second.results[0]!.status).toBe("fail");
    expect(second.newViolations).toBe(1);
    expect(second.resolvedViolations).toBe(0);

    const third = await scanServer(serverId);
    expect(third.newViolations).toBe(0);
    const vios = await prisma.complianceViolation.findMany({ where: { policyId: p.id } });
    expect(vios).toHaveLength(1);
    expect(vios[0]!.resolvedAt).toBeNull();
    expect(String(vios[0]!.fromStatus)).toBe("pass"); // real transition, recorded
  });

  it("a newly-discovered non-compliance opens with fromStatus=new", async () => {
    hostOutput = HOST_ROOT_OPEN;
    await mkPolicy();
    const r = await scanServer(serverId);
    expect(r.newViolations).toBe(1);
    const vio = await prisma.complianceViolation.findFirstOrThrow();
    expect(vio.fromStatus).toBe("new");
  });

  it("fail→pass closes the violation with resolvedBy=pass", async () => {
    hostOutput = HOST_ROOT_OPEN;
    await mkPolicy();
    await scanServer(serverId);
    hostOutput = HOST_SECURE;
    const r = await scanServer(serverId);
    expect(r.resolvedViolations).toBe(1);
    const vio = await prisma.complianceViolation.findFirstOrThrow();
    expect(vio.resolvedBy).toBe("pass");
    expect(vio.resolvedAt).not.toBeNull();
  });

  it("unsupported NEVER closes an open violation and never counts as pass", async () => {
    hostOutput = HOST_ROOT_OPEN;
    await mkPolicy();
    await scanServer(serverId); // opens
    hostOutput = HOST_NO_SSHD; // sshd now unobservable → unsupported
    const r = await scanServer(serverId);
    expect(r.results[0]!.status).toBe("unsupported");
    expect(r.resolvedViolations).toBe(0);
    const vio = await prisma.complianceViolation.findFirstOrThrow();
    expect(vio.resolvedAt).toBeNull();
  });

  it("an unreachable host stores unknown, opens nothing, and answers false", async () => {
    hostOutput = transcript(block("sshdt", "permitrootlogin no\n"));
    mocks.execPreferRoot.mockImplementation(async () => ({
      ...execOk(""),
      exitCode: null,
      errorCode: "UPLOAD_FAILED" as const,
      errorMessage: "channel failed",
    }));
    await mkPolicy();
    await mkPolicy();
    const r = await scanServer(serverId);
    expect(r.answered).toBe(false);
    expect(r.results[0]!.status).toBe("unknown");
    expect(await prisma.complianceViolation.count()).toBe(0);
  });

  it("a transcript cut before END stores unknown, not the partial verdicts", async () => {
    hostOutput = "===ROOT===\n" + b64("1\n") + "\n" + block("sshdt", "permitrootlogin no\n");
    await mkPolicy();
    const r = await scanServer(serverId);
    expect(r.results[0]!.status).toBe("unknown");
    expect(r.results[0]!.evidence.interpretation).toMatch(/incomplete/);
  });

  it("only enabled, non-deleted, in-scope policies are scanned", async () => {
    await mkPolicy({ enabled: false });
    await mkPolicy({ deletedAt: new Date() });
    await mkPolicy({ scope: "tag", scopeValues: ["prod"] });
    const r = await scanServer(serverId);
    expect(r.results).toHaveLength(0);
    expect(r.answered).toBe(true);
    // No applicable policy => no SSH round-trip at all.
    expect(mocks.execPreferRoot).not.toHaveBeenCalled();
  });
});

describe("applicability", () => {
  it("scope=all ignores scopeValues; a non-all scope with no values applies to nothing", async () => {
    const host = { id: 1, hostname: "h", environment: "on-premise", locationName: null, tagNames: ["web"] };
    expect(appliesToHost({ scope: "all", scopeValues: ["x"] }, host)).toBe(true);
    expect(appliesToHost({ scope: "tag", scopeValues: [] }, host)).toBe(false);
    expect(appliesToHost({ scope: "tag", scopeValues: ["web"] }, host)).toBe(true);
    expect(appliesToHost({ scope: "environment", scopeValues: ["on-premise"] }, host)).toBe(true);
    expect(appliesToHost({ scope: "location", scopeValues: ["DC1"] }, host)).toBe(false);
  });

  it("resolveApplicableServerIds follows live tags", async () => {
    const tag = await prisma.tag.create({ data: { name: `cmp-${Date.now()}` } });
    await prisma.serverTag.create({ data: { serverId, tagId: tag.id } });
    expect(await resolveApplicableServerIds({ scope: "tag", scopeValues: [tag.name] })).toContain(serverId);
    expect(await resolveApplicableServerIds({ scope: "tag", scopeValues: ["nope"] })).toHaveLength(0);
  });
});

describe("fleet score denominator", () => {
  it("excludes unsupported/unknown from the score and reports coverage honestly", async () => {
    const p = await mkPolicy();
    const s2 = await prisma.server.create({ data: { hostname: `cmp2-${Date.now()}.example.com`, ip: "192.0.2.82", username: "ops" } });
    // host 1 passes, host 2 unsupported: score must be 1.0 of ONE answered host, coverage 0.5.
    await scanServer(serverId);
    hostOutput = HOST_NO_SSHD;
    await scanServer(s2.id);
    const score = await fleetScore();
    const ps = score.policies.find((x) => x.policyId === p.id)!;
    expect(ps.pass).toBe(1);
    expect(ps.unsupported).toBe(1);
    expect(ps.applicable).toBe(2);
    expect(ps.score).toBe(1);
    expect(ps.coverage).toBeCloseTo(0.5);
    // overall never divides by zero either
    expect(score.overall.score).toBe(1);
  });

  it("a policy with zero answers scores null, not 0 and not 100", async () => {
    const p = await mkPolicy();
    const score = await fleetScore();
    const ps = score.policies.find((x) => x.policyId === p.id)!;
    expect(ps.score).toBeNull();
    expect(ps.coverage).toBe(0);
  });

  it("a host retagged out of scope drops yesterday's stale pass out of the number", async () => {
    const tag = await prisma.tag.create({ data: { name: `cmp-scope-${Date.now()}` } });
    await prisma.serverTag.create({ data: { serverId, tagId: tag.id } });
    const p = await mkPolicy({ scope: "tag", scopeValues: [tag.name] });
    await scanServer(serverId);
    await prisma.serverTag.deleteMany({ where: { serverId, tagId: tag.id } });
    const score = await fleetScore();
    const ps = score.policies.find((x) => x.policyId === p.id)!;
    expect(ps.applicable).toBe(0);
    expect(ps.pass).toBe(0); // the stored pass no longer counts: scope moved
    expect(ps.score).toBeNull();
  });
});

describe("closeViolationsForPolicy", () => {
  it("closing by reason records resolvedBy and leaves closed rows for history", async () => {
    hostOutput = HOST_ROOT_OPEN;
    const p = await mkPolicy();
    await scanServer(serverId);
    const n = await closeViolationsForPolicy(p.id, "disabled");
    expect(n).toBe(1);
    const vio = await prisma.complianceViolation.findFirstOrThrow();
    expect(vio.resolvedBy).toBe("disabled");
  });
});

describe("scanFleet", () => {
  it("one probe per host; a host with no applicable policies is skipped without SSH", async () => {
    hostOutput = HOST_ROOT_OPEN;
    await mkPolicy({ scope: "tag", scopeValues: ["never-matches"] });
    const r = await scanFleet([serverId]);
    expect(r.scanned).toBe(0);
    expect(r.skipped).toBe(1);
    expect(mocks.execPreferRoot).not.toHaveBeenCalled();
  });

  it("a host that never answers becomes unknown and does not stop the sweep", async () => {
    await mkPolicy();
    const s2 = await prisma.server.create({ data: { hostname: `cmp3-${Date.now()}.example.com`, ip: "192.0.2.83", username: "ops" } });
    mocks.connectToServer.mockImplementation(async (id: number) => {
      if (id === s2.id) {
        const { SshError } = await import("../services/ssh.service.js");
        throw new SshError("unreachable", "connect timeout");
      }
      return { client: { end: vi.fn() }, target: { id, hostname: "h", ip: "192.0.2.81", username: "ops", sshPort: 22 }, password: undefined };
    });
    const r = await scanFleet([serverId, s2.id]);
    expect(r.scanned).toBe(2);
    expect(r.failed).toBe(0);
    const unknown = await prisma.complianceCheckResult.findMany({ where: { serverId: s2.id } });
    expect(unknown).toHaveLength(1);
    expect(unknown[0]!.status).toBe("unknown");
    // The reachable host got its real verdict in the same sweep.
    const passed = await prisma.complianceCheckResult.findFirst({ where: { serverId, status: "pass" } });
    expect(passed).not.toBeNull();
  });
});
