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

  it("unknown NEVER closes an open violation (no answer ≠ the problem is fixed)", async () => {
    hostOutput = HOST_ROOT_OPEN;
    await mkPolicy();
    await scanServer(serverId); // opens the violation
    mocks.execPreferRoot.mockImplementation(async () => ({
      ...execOk(""),
      exitCode: null,
      errorCode: "UPLOAD_FAILED" as const,
      errorMessage: "host went quiet",
    }));
    const r = await scanServer(serverId); // → unknown
    expect(r.answered).toBe(false);
    expect(r.resolvedViolations).toBe(0);
    const vio = await prisma.complianceViolation.findFirstOrThrow();
    expect(vio.resolvedAt).toBeNull();
    expect(vio.resolvedBy).toBeNull();
  });

  it("a truncated capture keeps its verdict and persists the rawTruncated flag with the evidence", async () => {
    // TRUNC header on the sshd_config block: the verdict is still readable,
    // but the auditor must be able to see the capture was capped.
    hostOutput = transcript(block("sshdc", "PermitRootLogin yes\n", true));
    await mkPolicy();
    const r = await scanServer(serverId);
    expect(r.results[0]!.status).toBe("fail");
    expect(r.results[0]!.evidence.rawTruncated).toBe(true);
    const stored = await prisma.complianceCheckResult.findFirstOrThrow();
    expect((stored.evidence as Record<string, unknown>)["rawTruncated"]).toBe(true);
    expect(JSON.stringify(stored.evidence)).toContain("capture truncated");
  });

  it("a policy whose stored check args no longer parse is skipped, never guessed at", async () => {
    await mkPolicy({ checkKind: "sshd_option", checkArgs: { option: "NotAnOption", expected: "no" } });
    const r = await scanServer(serverId);
    expect(r.results).toHaveLength(0);
    expect(mocks.execPreferRoot).not.toHaveBeenCalled(); // no SSH for a check that cannot exist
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
    const host = { id: 1, hostname: "h", environment: "on-premise", locationName: null, tagNames: ["web"], tenantId: 1 };
    expect(appliesToHost({ scope: "all", scopeValues: ["x"] }, host)).toBe(true);
    // T4-MSP: a tenant-scoped policy never applies to another tenant's host.
    expect(appliesToHost({ scope: "all", scopeValues: [], tenantId: 2 }, host)).toBe(false);
    expect(appliesToHost({ scope: "tag", scopeValues: ["web"], tenantId: 1 }, host)).toBe(true);
    expect(appliesToHost({ scope: "tag", scopeValues: [] }, host)).toBe(false);
    expect(appliesToHost({ scope: "tag", scopeValues: ["web"] }, host)).toBe(true);
    expect(appliesToHost({ scope: "environment", scopeValues: ["on-premise"] }, host)).toBe(true);
    expect(appliesToHost({ scope: "location", scopeValues: ["DC1"] }, host)).toBe(false);
  });

  it("every scope matches on the live attribute and refuses when it is null", async () => {
    const full = { id: 2, hostname: "h2", environment: "cloud", locationName: "DC1", tagNames: ["web", "prod"], tenantId: 1 };
    expect(appliesToHost({ scope: "environment", scopeValues: ["cloud"] }, full)).toBe(true);
    expect(appliesToHost({ scope: "environment", scopeValues: ["on-premise"] }, full)).toBe(false);
    expect(appliesToHost({ scope: "location", scopeValues: ["DC1"] }, full)).toBe(true);
    expect(appliesToHost({ scope: "location", scopeValues: ["DC2"] }, full)).toBe(false);
    expect(appliesToHost({ scope: "tag", scopeValues: ["prod", "other"] }, full)).toBe(true);
    expect(appliesToHost({ scope: "tag", scopeValues: ["qa"] }, full)).toBe(false);
    // A host with no environment/location set can never satisfy those scopes.
    const bare = { id: 3, hostname: "h3", environment: null, locationName: null, tagNames: [], tenantId: 1 };
    for (const scope of ["environment", "location", "tag"] as const) {
      expect(appliesToHost({ scope, scopeValues: ["anything", ""] }, bare)).toBe(false);
    }
    // Case-exact names, which is what the UI pickers send.
    expect(appliesToHost({ scope: "tag", scopeValues: ["WEB"] }, full)).toBe(false);
  });

  it("resolveApplicableServerIds follows live tags, environments and locations", async () => {
    const tag = await prisma.tag.create({ data: { name: `cmp-${Date.now()}` } });
    await prisma.serverTag.create({ data: { serverId, tagId: tag.id } });
    expect(await resolveApplicableServerIds({ scope: "tag", scopeValues: [tag.name] })).toContain(serverId);
    expect(await resolveApplicableServerIds({ scope: "tag", scopeValues: ["nope"] })).toHaveLength(0);

    // environment: the fixture server holds the schema default ("on-premise").
    expect(await resolveApplicableServerIds({ scope: "environment", scopeValues: ["on-premise"] })).toContain(serverId);
    expect(await resolveApplicableServerIds({ scope: "environment", scopeValues: ["cloud"] })).toHaveLength(0);

    // location: names, not ids.
    const loc = await prisma.location.create({ data: { name: `cmp-dc-${Date.now()}` } });
    await prisma.server.update({ where: { id: serverId }, data: { locationId: loc.id } });
    expect(await resolveApplicableServerIds({ scope: "location", scopeValues: [loc.name] })).toEqual([serverId]);
    expect(await resolveApplicableServerIds({ scope: "location", scopeValues: [String(loc.id)] })).toHaveLength(0);
    // scope=all resolves against LIVE inventory: the server is soft-deleted, it is gone.
    expect(await resolveApplicableServerIds({ scope: "all", scopeValues: [] })).toContain(serverId);
    await prisma.server.update({ where: { id: serverId }, data: { deletedAt: new Date() } });
    expect(await resolveApplicableServerIds({ scope: "all", scopeValues: [] })).toHaveLength(0);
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

  it("unknown is excluded from the score exactly like unsupported (both only cut coverage)", async () => {
    const p = await mkPolicy();
    const dead = await prisma.server.create({ data: { hostname: `cmp4-${Date.now()}.example.com`, ip: "192.0.2.84", username: "ops" } });
    await scanServer(serverId); // pass
    mocks.connectToServer.mockRejectedValueOnce(Object.assign(new Error("connect timeout"), { name: "SshError", kind: "unreachable" }));
    await scanServer(dead.id); // unknown
    const score = await fleetScore();
    const ps = score.policies.find((x) => x.policyId === p.id)!;
    expect(ps).toMatchObject({ pass: 1, fail: 0, unsupported: 0, unknown: 1, applicable: 2 });
    expect(ps.score).toBe(1); // the unreadable host is in neither side of the fraction
    expect(ps.coverage).toBeCloseTo(0.5); // …and shows up as missing coverage instead
    expect(score.overall.score).toBe(1);
    expect(score.overall.unknown).toBe(1);
    // The other honest shape: nothing answerable at all → no number, not 0/100.
    await prisma.complianceCheckResult.updateMany({ where: { status: "pass" }, data: { status: "unknown" } });
    const after = await fleetScore();
    expect(after.policies.find((x) => x.policyId === p.id)!.score).toBeNull();
    expect(after.overall.score).toBeNull();
  });

  it("per-host scores use the same denominator and name the worst failing severity", async () => {
    await mkPolicy(); // sshd PermitRootLogin=no, critical → fails below
    await mkPolicy({ checkKind: "timezone", checkArgs: { timezone: "Asia/Kolkata" }, severity: "critical" });
    hostOutput = transcript(
      block("sshdt", "permitrootlogin yes\n"), // fail, severity critical (default policy)
      block("tz_td", "UTC\n"), // fail, severity critical
      block("ntp_td", "yes\n"),
    );
    await mkPolicy({ checkKind: "ntp_synchronized", checkArgs: {}, severity: "info" });
    const scan = await scanServer(serverId);
    expect(scan.results.map((r) => r.status)).toEqual(["fail", "fail", "pass"]);
    const score = await fleetScore();
    const hs = score.hosts.find((h) => h.serverId === serverId)!;
    expect(hs.fail).toBe(2);
    expect(hs.pass).toBe(1);
    expect(hs.applicable).toBe(3);
    expect(hs.score).toBeCloseTo(1 / 3); // pass/(pass+fail): one pass over two fails
    expect(hs.worstFailSeverity).toBe("critical");
    expect(hs.openViolations).toBe(2);
    expect(hs.lastCheckedAt).not.toBeNull();
    // All three policies are individually scored, each with its own severity.
    expect(score.policies.map((p) => p.severity).sort()).toEqual(["critical", "critical", "info"]);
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
