import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

/**
 * Routes for compliance (T2-4): RBAC matrix, audit writes and the honest
 * shapes. The SSH layer fails loudly, so the 403 cases also prove no host was
 * ever touched, and the scan cases prove the audited action was written.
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

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");

const app = await createApp();
let serverId = 0;
let policyId = 0;
let viewerCookie = "";
let editorCookie = "";
let adminCookie = "";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const block = (header: string, payload: string) => `===${header}===\n${b64(payload)}\n`;
const SECURE =
  block("ROOT", "1\n") +
  block("sshdt", "permitrootlogin no\n") +
  block("ntp_td", "yes\n") +
  block("tz_td", "Asia/Kolkata\n") +
  "===END===\n";

function req(method: string, path: string, cookie?: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const POLICY = {
  name: "SSHD: no root login",
  description: "CIS 5.2.19 equivalent",
  check: { kind: "sshd_option", option: "PermitRootLogin", expected: "no" },
  scope: "all",
  scopeValues: [],
  severity: "critical",
  enabled: true,
};

const auditRows = (actions: string[]) =>
  prisma.auditLog.findMany({ where: { action: { in: actions } }, orderBy: { id: "desc" }, take: 20 });

beforeAll(async () => {
  viewerCookie = await loginAs(app, "viewer");
  editorCookie = await loginAs(app, "editor");
  adminCookie = await loginAs(app, "admin");
});

beforeEach(async () => {
  await prisma.server.deleteMany({});
  await prisma.complianceViolation.deleteMany({});
  await prisma.complianceCheckResult.deleteMany({});
  await prisma.compliancePolicy.deleteMany({});
  // The audit table is shared across specs and is never truncated; count only
  // rows this spec creates.
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "compliance." } } });
  const s = await prisma.server.create({ data: { hostname: `cmpr-${Date.now()}.example.com`, ip: "192.0.2.85", username: "ops" } });
  serverId = s.id;
  const p = await prisma.compliancePolicy.create({
    data: { name: "seed-policy", checkKind: "sshd_option", checkArgs: { option: "PermitRootLogin", expected: "no" }, scope: "all", scopeValues: [], severity: "critical", enabled: true },
  });
  policyId = p.id;
  mocks.connectToServer.mockReset().mockResolvedValue({
    client: { end: vi.fn() },
    target: { id: serverId, hostname: s.hostname, ip: s.ip, username: "ops", sshPort: 22 },
    password: undefined,
  });
  mocks.execPreferRoot.mockReset().mockResolvedValue({
    exitCode: 0, stdout: SECURE, stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, cancelled: false, durationMs: 5, ranAsRoot: true,
  });
});

describe("RBAC matrix", () => {
  it("unauthenticated: 401 everywhere", async () => {
    const routes: (readonly [string, string])[] = [
      ["GET", "/api/v1/compliance/policies"],
      ["GET", "/api/v1/compliance/results"],
      ["GET", "/api/v1/compliance/violations"],
      ["GET", "/api/v1/compliance/score"],
      ["GET", "/api/v1/compliance/evidence.csv"],
      ["GET", `/api/v1/servers/${serverId}/compliance`],
      ["POST", `/api/v1/servers/${serverId}/compliance/scan`],
      ["POST", `/api/v1/compliance/scan/${serverId}`],
      ["POST", "/api/v1/compliance/scan"],
      ["POST", "/api/v1/compliance/policies"],
      ["PUT", `/api/v1/compliance/policies/${policyId}`],
      ["DELETE", `/api/v1/compliance/policies/${policyId}`],
    ];
    for (const [m, p] of routes) {
      const needsBody = m === "POST" && (p.endsWith("/scan") || p === "/api/v1/compliance/policies");
      expect((await req(m, p, undefined, needsBody ? {} : undefined)).status, `${m} ${p}`).toBe(401);
    }
  });

  it("viewer: no compliance permissions at all", async () => {
    expect((await req("GET", "/api/v1/compliance/policies", viewerCookie)).status).toBe(403);
    expect((await req("GET", "/api/v1/compliance/score", viewerCookie)).status).toBe(403);
    expect((await req("GET", "/api/v1/compliance/results", viewerCookie)).status).toBe(403);
    expect((await req("GET", "/api/v1/compliance/violations", viewerCookie)).status).toBe(403);
    expect((await req("GET", "/api/v1/compliance/evidence.csv", viewerCookie)).status).toBe(403);
    expect((await req("GET", `/api/v1/servers/${serverId}/compliance`, viewerCookie)).status).toBe(403);
    expect((await req("POST", `/api/v1/compliance/scan/${serverId}`, viewerCookie, {})).status).toBe(403);
    expect((await req("POST", `/api/v1/servers/${serverId}/compliance/scan`, viewerCookie, {})).status).toBe(403);
    expect((await req("POST", "/api/v1/compliance/scan", viewerCookie, {})).status).toBe(403);
    expect((await req("POST", "/api/v1/compliance/policies", viewerCookie, POLICY)).status).toBe(403);
    expect((await req("PUT", `/api/v1/compliance/policies/${policyId}`, viewerCookie, POLICY)).status).toBe(403);
    expect((await req("DELETE", `/api/v1/compliance/policies/${policyId}`, viewerCookie)).status).toBe(403);
    expect(mocks.connectToServer).not.toHaveBeenCalled();
  });

  it("editor: reads, scans, never edits or deletes the law", async () => {
    expect((await req("GET", "/api/v1/compliance/policies", editorCookie)).status).toBe(200);
    expect((await req("GET", "/api/v1/compliance/results", editorCookie)).status).toBe(200);
    expect((await req("GET", "/api/v1/compliance/violations", editorCookie)).status).toBe(200);
    expect((await req("GET", "/api/v1/compliance/score", editorCookie)).status).toBe(200);
    expect((await req("GET", "/api/v1/compliance/evidence.csv", editorCookie)).status).toBe(200);
    expect((await req("POST", "/api/v1/compliance/scan", editorCookie, {})).status).toBe(200);
    expect((await req("POST", `/api/v1/servers/${serverId}/compliance/scan`, editorCookie, {})).status).toBe(200);
    expect((await req("POST", "/api/v1/compliance/policies", editorCookie, { ...POLICY, name: "editor-policy" })).status).toBe(403);
    expect((await req("PUT", `/api/v1/compliance/policies/${policyId}`, editorCookie, POLICY)).status).toBe(403);
    expect((await req("DELETE", `/api/v1/compliance/policies/${policyId}`, editorCookie)).status).toBe(403);
  });

  it("admin: everything", async () => {
    expect((await req("POST", "/api/v1/compliance/policies", adminCookie, { ...POLICY, name: "admin-policy" })).status).toBe(201);
    expect((await req("PUT", `/api/v1/compliance/policies/${policyId}`, adminCookie, POLICY)).status).toBe(200);
    expect((await req("DELETE", `/api/v1/compliance/policies/${policyId}`, adminCookie)).status).toBe(200);
  });
});

describe("policy CRUD validation + audit", () => {
  it("create writes compliance.policy_create and returns the DTO with counts", async () => {
    const res = await req("POST", "/api/v1/compliance/policies", adminCookie, { ...POLICY, name: "root-login-off" });
    expect(res.status).toBe(201);
    const dto = (await res.json()) as Record<string, any>;
    expect(dto.check).toEqual({ kind: "sshd_option", option: "PermitRootLogin", expected: "no" });
    expect(dto.counts.applicable).toBe(1);
    const rows = await auditRows(["compliance.policy_create"]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.entity).toBe("CompliancePolicy");
    expect(rows[0]!.category).toBe("security");
  });

  it("rejects an expected value the option grammar forbids (PermitRootLogin maybe)", async () => {
    const res = await req("POST", "/api/v1/compliance/policies", adminCookie, {
      ...POLICY, name: "bogus", check: { kind: "sshd_option", option: "PermitRootLogin", expected: "maybe" },
    });
    expect(res.status).toBe(400);
  });

  it("scope=all with scopeValues (or tag without) is a 400", async () => {
    expect((await req("POST", "/api/v1/compliance/policies", adminCookie, { ...POLICY, name: "x1", scope: "all", scopeValues: ["prod"] })).status).toBe(400);
    expect((await req("POST", "/api/v1/compliance/policies", adminCookie, { ...POLICY, name: "x2", scope: "tag", scopeValues: [] })).status).toBe(400);
  });

  it("duplicate names conflict", async () => {
    expect((await req("POST", "/api/v1/compliance/policies", adminCookie, POLICY)).status).toBe(201);
    expect((await req("POST", "/api/v1/compliance/policies", adminCookie, POLICY)).status).toBe(409);
  });

  it("rejects a timezone that is not an IANA zone name", async () => {
    const res = await req("POST", "/api/v1/compliance/policies", adminCookie, {
      ...POLICY, name: "tz-policy", check: { kind: "timezone", timezone: "IST" },
    });
    expect(res.status).toBe(400);
    const ok = await req("POST", "/api/v1/compliance/policies", adminCookie, {
      ...POLICY, name: "tz-policy-ok", check: { kind: "timezone", timezone: "Asia/Kolkata" },
    });
    expect(ok.status).toBe(201);
  });

  it("an unknown check kind is refused (the check set is closed)", async () => {
    const res = await req("POST", "/api/v1/compliance/policies", adminCookie, {
      ...POLICY, name: "shell-inject", check: { kind: "raw_command", command: "cat /etc/shadow" },
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain("cat /etc/shadow");
  });

  it("a policy whose stored check no longer parses cannot be edited (409, says to recreate it)", async () => {
    await prisma.compliancePolicy.update({ where: { id: policyId }, data: { checkArgs: { option: "Bogus", expected: "no" } } });
    const res = await req("PUT", `/api/v1/compliance/policies/${policyId}`, adminCookie, POLICY);
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, any>).error.message).toMatch(/malformed/);
  });

  it("disabling a policy closes its open violations as disabled, audited", async () => {
    await prisma.complianceViolation.create({ data: { policyId, serverId, fromStatus: "new", evidence: {}, detectedAt: new Date() } });
    const res = await req("PUT", `/api/v1/compliance/policies/${policyId}`, adminCookie, { ...POLICY, enabled: false });
    expect(res.status).toBe(200);
    const vio = await prisma.complianceViolation.findFirstOrThrow();
    expect(vio.resolvedBy).toBe("disabled");
    const rows = await auditRows(["compliance.policy_update"]);
    expect(rows[0]!.beforeJson).toContain("true");
    expect(rows[0]!.afterJson).toContain("false");
  });

  it("delete is soft: the row stays, results keep their history, audited", async () => {
    await prisma.complianceCheckResult.create({ data: { policyId, serverId, status: "pass", evidence: {} } });
    expect((await req("DELETE", `/api/v1/compliance/policies/${policyId}`, adminCookie)).status).toBe(200);
    const row = await prisma.compliancePolicy.findUnique({ where: { id: policyId } });
    expect(row!.deletedAt).not.toBeNull();
    expect(await prisma.complianceCheckResult.count({ where: { policyId } })).toBe(1);
    const listed = (await (await req("GET", "/api/v1/compliance/policies", adminCookie)).json()) as Record<string, any>;
    expect(listed.items.find((p: { id: number }) => p.id === policyId)).toBeUndefined();
    const rows = await auditRows(["compliance.policy_delete"]);
    expect(rows.length).toBe(1);
  });
});

describe("scan routes", () => {
  it("POST /compliance/scan/:serverId runs the probe, stores the verdict and audits compliance.scan", async () => {
    const res = await req("POST", `/api/v1/compliance/scan/${serverId}`, editorCookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.results[0]).toMatchObject({ policyId, status: "pass" });
    expect(body.answered).toBe(true);
    const rows = await auditRows(["compliance.scan"]);
    expect(rows.length).toBe(1);
    expect(rows[0]!.entityId).toBe(String(serverId));
    expect(rows[0]!.afterJson).toContain("server");
  });

  it("POST /compliance/scan sweeps the fleet and audits once", async () => {
    const res = await req("POST", "/api/v1/compliance/scan", adminCookie, {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.scanned).toBe(1);
    expect((await auditRows(["compliance.scan"])).length).toBe(1);
  });

  it("a missing server is 404, not a 500", async () => {
    expect((await req("POST", "/api/v1/compliance/scan/999999", adminCookie)).status).toBe(404);
  });

  it("GET /servers/:id/compliance reports score null until a scan exists", async () => {
    const body = (await (await req("GET", `/api/v1/servers/${serverId}/compliance`, editorCookie)).json()) as Record<string, any>;
    expect(body).toMatchObject({ serverId, score: null, results: [] });
  });

  it("POST /servers/:id/compliance/scan audits its own scan (source=server-detail)", async () => {
    expect((await req("POST", `/api/v1/servers/${serverId}/compliance/scan`, editorCookie)).status).toBe(200);
    const rows = await auditRows(["compliance.scan"]);
    expect(rows.length).toBe(1);
    expect(rows[0]!.afterJson).toContain("server-detail");
  });

  it("GET /compliance/results paginates by keyset cursor without gaps or repeats", async () => {
    for (let i = 0; i < 4; i++) {
      const p = await prisma.compliancePolicy.create({
        data: { name: `seed-${i}-${Date.now()}`, checkKind: "ntp_synchronized", checkArgs: {}, scope: "all", scopeValues: [], severity: "info", enabled: true },
      });
      await prisma.complianceCheckResult.create({ data: { policyId: p.id, serverId, status: "pass", evidence: {} } });
    }
    const first = (await (await req("GET", "/api/v1/compliance/results?limit=3", editorCookie)).json()) as Record<string, any>;
    expect(first.items).toHaveLength(3);
    expect(first.nextCursor).not.toBeNull();
    const second = (await (await req("GET", `/api/v1/compliance/results?limit=3&cursor=${first.nextCursor}`, editorCookie)).json()) as Record<string, any>;
    const ids = [...first.items, ...second.items].map((r: { id: number }) => r.id);
    expect(new Set(ids).size).toBe(ids.length); // no repeats
    expect(new Set(ids).size).toBeGreaterThanOrEqual(4); // and the 4 seeded rows are all reachable
    expect(second.nextCursor).toBeNull();
  });

  it("GET /compliance/violations filters open vs resolved", async () => {
    const open = await prisma.complianceViolation.create({ data: { policyId, serverId, fromStatus: "new", evidence: {}, detectedAt: new Date() } });
    await prisma.complianceViolation.create({
      data: { policyId, serverId: (await prisma.server.create({ data: { hostname: `cmpr2-${Date.now()}.local`, ip: "192.0.2.86", username: "ops" } })).id, fromStatus: "new", evidence: {}, detectedAt: new Date(), resolvedAt: new Date(), resolvedBy: "pass" },
    });
    const openOnly = (await (await req("GET", "/api/v1/compliance/violations?open=true", editorCookie)).json()) as Record<string, any>;
    expect(openOnly.items.map((v: { id: number }) => v.id)).toEqual([Number(open.id)]);
    const closedOnly = (await (await req("GET", "/api/v1/compliance/violations?open=false", editorCookie)).json()) as Record<string, any>;
    expect(closedOnly.items).toHaveLength(1);
    expect(closedOnly.items[0].resolvedBy).toBe("pass");
  });
});

describe("evidence CSV", () => {
  it("exports stored verdicts with the honest statuses and audits the export", async () => {
    await prisma.complianceCheckResult.create({ data: { policyId, serverId, status: "unsupported", evidence: { command: "sshd -T", rawTruncated: false, interpretation: 'Could not determine "quoted, value"', reason: "no sshd" } } });
    const res = await req("GET", "/api/v1/compliance/evidence.csv", adminCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    const text = await res.text();
    expect(text.split("\n")[0]).toBe("server,server_id,policy,check_kind,severity,status,command,raw_truncated,interpretation,reason,checked_at");
    expect(text).toContain("unsupported");
    expect(text).toContain('"Could not determine ""quoted, value"""');
    const rows = await auditRows(["compliance.report_export"]);
    expect(rows.length).toBe(1);
  });
});

describe("score shape", () => {
  it("GET /compliance/score keeps unsupported out of the score fraction", async () => {
    await prisma.complianceCheckResult.create({ data: { policyId, serverId, status: "unsupported", evidence: {} } });
    const body = (await (await req("GET", "/api/v1/compliance/score", editorCookie)).json()) as Record<string, any>;
    const ps = body.policies.find((p: { policyId: number }) => p.policyId === policyId);
    expect(ps.unsupported).toBe(1);
    expect(ps.score).toBeNull();
    expect(ps.coverage).toBe(0);
    expect(body.overall.score).toBeNull();
  });
});
