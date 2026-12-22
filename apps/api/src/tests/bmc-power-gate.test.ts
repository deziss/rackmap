import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type { IpmiShim } from "./bmc-ipmitool-shim.js";

/**
 * The security envelope around out-of-band power (T2-2), tested through the REAL
 * routes with a REAL Postgres and a REAL child process.
 *
 * The transport is the stub `ipmitool` shim (bmc-ipmitool-shim.ts), injected
 * through the `x-test-ipmitool-path` header the route honours only under
 * NODE_ENV=test. So the permission checks, the approval gate, the audit writes
 * and the response shapes under test are the production ones; only the wire to a
 * chassis is simulated. No BMC, and no network beyond loopback, is involved.
 *
 * What this file exists to prove, in the order the layers are meant to stop you:
 *
 *  1. `bmc.control` alone is NOT enough to cut power. off/cycle/reset each need a
 *     matching access request approved by a DIFFERENT administrator.
 *  2. The queue refuses to mint a self-approval, so the gate cannot be worked
 *     around by approving your own request.
 *  3. One approval authorises one action: it is consumed, and an approval for
 *     `cycle` never authorises `reset`.
 *  4. Every path — accepted, refused, blocked — writes an audit row.
 *  5. The stored BMC password is never readable: not in a list, not in an audit
 *     row, and there is no reveal endpoint that could be mis-used.
 */

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { env } = await import("../env.js");
const { resetBmcPolicyCacheForTests } = await import("../lib/outbound-http.js");
const { createIpmiShim, IPMI_FIXTURES } = await import("./bmc-ipmitool-shim.js");
const { encryptPasswordWithVault } = await import("../services/vault.service.js");

const app = await createApp();

/** The management network this file is allowed to "reach". */
const BMC_ADDR = "10.30.0.21";
const SECRET = "Chassis-S3cret!";

const savedAllowlist = env.BMC_OUTBOUND_ALLOWLIST;
beforeAll(() => {
  // `env` is a snapshot taken at import, so the allowlist for this feature has to
  // be written to the parsed object (and the memoised policy dropped) rather than
  // to process.env. Without this every target is refused and the gate itself could
  // not be exercised.
  env.BMC_OUTBOUND_ALLOWLIST = "10.30.0.0/24";
  resetBmcPolicyCacheForTests();
});
afterAll(() => {
  env.BMC_OUTBOUND_ALLOWLIST = savedAllowlist;
  resetBmcPolicyCacheForTests();
});

let adminId = "";
let admin2Id = "";
let adminCookie = "";
let admin2Cookie = "";
let editorCookie = "";
let viewerCookie = "";
let serverId = 0;
let credentialId = 0;
let shim: IpmiShim | null = null;

/** Subcommand → transcript, so shim.calls() shows what actually reached the "BMC". */
function shimmableRoutes() {
  return {
    "chassis power status": { stdout: IPMI_FIXTURES.powerStatusOn },
    "chassis power off": { stdout: IPMI_FIXTURES.powerOffAck },
    "chassis power on": { stdout: IPMI_FIXTURES.powerOnAck },
    "chassis power cycle": { stdout: IPMI_FIXTURES.powerCycleAck },
    "chassis power reset": { stdout: IPMI_FIXTURES.powerResetAck },
    "sdr elist": { stdout: IPMI_FIXTURES.sdrElistHealthy },
    "sel elist": { stdout: IPMI_FIXTURES.selElist },
  };
}

function req(method: string, path: string, cookie?: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(shim ? { "x-test-ipmitool-path": shim.binPath } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function json(res: Response) {
  return (await res.json()) as Record<string, any>;
}

async function approval(
  requesterId: string,
  type: string,
  approverId: string | null,
  opts: { expiresAt?: Date | null } = {},
) {
  return prisma.accessRequest.create({
    data: {
      requesterId,
      serverId,
      type,
      note: "planned firmware work",
      status: "approved",
      resolvedBy: approverId,
      resolvedAt: approverId ? new Date() : null,
      expiresAt: opts.expiresAt === undefined ? new Date(Date.now() + 3600_000) : opts.expiresAt,
    },
  });
}

async function auditRows(action: string) {
  return prisma.auditLog.findMany({ where: { action, entity: "server", entityId: String(serverId) }, orderBy: { id: "asc" } });
}

beforeAll(async () => {
  const a = await prisma.user.findUnique({ where: { email: "admin@inventory.local" } });
  const a2 = await prisma.user.findUnique({ where: { email: "admin2@inventory.local" } });
  if (!a || !a2) throw new Error("fixture admins missing");
  adminId = a.id;
  admin2Id = a2.id;
  adminCookie = await loginAs(app, "admin");
  admin2Cookie = await loginAs(app, "admin2");
  editorCookie = await loginAs(app, "editor");
  viewerCookie = await loginAs(app, "viewer");

  const cred = await prisma.bmcCredential.create({
    data: {
      name: "dc1-ipmi",
      provider: "ipmi",
      port: 623,
      username: "rackmap",
      passwordEnc: encryptPasswordWithVault(SECRET),
    },
  });
  credentialId = cred.id;
  const server = await prisma.server.create({
    data: {
      hostname: "oob-01.dc.example.com",
      ip: "192.0.2.21",
      username: "ops",
      bmcAddress: BMC_ADDR,
      bmcCredentialId: credentialId,
    },
  });
  serverId = server.id;
});

beforeEach(async () => {
  // The destructive-route limiter (6/min/user) is real and is pinned on its own
  // below; without clearing it here the gate tests would trip it and every
  // assertion after the sixth would be about the limiter rather than the gate.
  const { resetRateLimits } = await import("../middleware/rate-limit.js");
  resetRateLimits();
  shim?.cleanup();
  shim = createIpmiShim(shimmableRoutes(), { name: "gate" });
  await prisma.accessRequest.deleteMany({});
  await prisma.auditLog.deleteMany({ where: { entity: "server", entityId: String(serverId) } });
});

afterAll(() => {
  shim?.cleanup();
});

// ─── 1 + 2: the four-eyes gate ───────────────────────────────────────────────

describe("destructive chassis power needs a second human", () => {
  it.each(["off", "cycle", "reset"] as const)("refuses `%s` with no approval and sends no packet", async (action) => {
    shim!.reset();
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, {
      action,
      reason: "firmware update",
    });
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.error.code).toBe("FORBIDDEN");
    expect(body.error.message).toMatch(new RegExp(`bmc_power_${action}`));
    expect(shim!.calls(), "an unapproved power cut must not even probe the chassis").toEqual([]);

    const denied = await auditRows("bmc.power_denied");
    expect(denied).toHaveLength(1);
    expect(JSON.parse(denied[0]!.afterJson!)).toMatchObject({
      action,
      destructive: true,
      needsApprovalType: `bmc_power_${action}`,
    });
    expect(await auditRows("bmc.power_action")).toHaveLength(0);
  });

  it("allows power-on with the permission alone — it is not destructive", async () => {
    shim!.reset();
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "on" });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ action: "on", verified: true, approvalId: null, audited: true });
    expect(shim!.callsOf()).toContain("chassis power on");
    const rows = await auditRows("bmc.power_action");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.afterJson!)).toMatchObject({ action: "on", destructive: false, approvalId: null });
  });

  it.each(["off", "cycle", "reset"] as const)("accepts `%s` once another admin has approved it", async (action) => {
    const granted = await approval(adminId, `bmc_power_${action}`, admin2Id);
    shim!.reset();
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, {
      action,
      reason: "firmware update window",
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ action, approvalId: granted.id, audited: true });
    expect(shim!.callsOf()).toContain(`chassis power ${action}`);

    const rows = await auditRows("bmc.power_action");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.afterJson!)).toMatchObject({ action, accepted: true, approvalId: granted.id });
  });

  it("refuses a SELF-approval: approving your own request is not four-eyes", async () => {
    await approval(adminId, "bmc_power_off", adminId);
    shim!.reset();
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off", reason: "x" });
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe("SELF_APPROVAL");
    expect(shim!.calls()).toEqual([]);
  });

  it("refuses an approval granted by something with no identity", async () => {
    await approval(adminId, "bmc_power_off", null);
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(res.status).toBe(403);
  });

  it("does not let an approval for one action authorise a harsher one", async () => {
    await approval(adminId, "bmc_power_cycle", admin2Id);
    shim!.reset();
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "reset" });
    expect(res.status).toBe(403);
    expect(shim!.callsOf()).not.toContain("chassis power reset");
    expect(await auditRows("bmc.power_denied")).toHaveLength(1);
  });

  it("does not let an approval for one server work on another", async () => {
    const other = await prisma.server.create({
      data: {
        hostname: "oob-02.dc.example.com",
        ip: "192.0.2.22",
        username: "ops",
        bmcAddress: "10.30.0.22",
        bmcCredentialId: credentialId,
      },
    });
    try {
      await approval(adminId, "bmc_power_off", admin2Id); // granted for `serverId`
      const res = await req("POST", `/api/v1/servers/${other.id}/bmc/power`, adminCookie, { action: "off" });
      expect(res.status).toBe(403);
    } finally {
      await prisma.server.delete({ where: { id: other.id } });
    }
  });

  it("consumes the approval: one approval cuts power once, not twice", async () => {
    const granted = await approval(adminId, "bmc_power_off", admin2Id);
    const first = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(first.status).toBe(200);
    expect((await json(first)).approvalId).toBe(granted.id);

    shim!.reset();
    const second = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(second.status).toBe(403);
    expect(shim!.callsOf(), "no second power cut on a spent approval").toEqual([]);

    // The row still reads `approved` — what changed is that its lifetime ended.
    const after = await prisma.accessRequest.findUnique({ where: { id: granted.id } });
    expect(after?.status).toBe("approved");
    // Guarded rather than asserted away: an approval that came back with NO expiry
    // would be one that can never be spent, which is its own bug worth naming here.
    expect(after?.expiresAt, "consuming an approval sets an expiry, it does not remove it").not.toBeNull();
    expect(after!.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("does not refund a consumed approval when the BMC refuses the action", async () => {
    shim = createIpmiShim(
      { ...shimmableRoutes(), "chassis power off": { stderr: IPMI_FIXTURES.errPrivilege, code: 1 } },
      { name: "gate-refused" },
    );
    await approval(adminId, "bmc_power_off", admin2Id);
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(res.status).toBe(200);
    expect((await json(res)).verified).toBe(false);

    const retry = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(retry.status).toBe(403);
  });

  it("refuses an expired approval", async () => {
    await approval(adminId, "bmc_power_off", admin2Id, { expiresAt: new Date(Date.now() - 1000) });
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(res.status).toBe(403);
  });

  it("refuses a pending (unapproved) request", async () => {
    await prisma.accessRequest.create({
      data: { requesterId: adminId, serverId, type: "bmc_power_off", status: "pending" },
    });
    const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off" });
    expect(res.status).toBe(403);
  });
});

describe("the approval queue refuses to mint a BMC power self-approval", () => {
  it.each(["bmc_power_off", "bmc_power_cycle", "bmc_power_reset"] as const)("403s a self-approval of %s", async (type) => {
    const created = await req("POST", "/api/v1/access-requests", adminCookie, { serverId, type, note: "maintenance" });
    expect(created.status).toBe(201);
    const id = (await json(created)).id as number;

    const res = await req("PATCH", `/api/v1/access-requests/${id}`, adminCookie, { status: "approved" });
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe("SELF_APPROVAL");
    const row = await prisma.accessRequest.findUnique({ where: { id } });
    expect(row?.status).toBe("pending");
  });

  it("lets a DIFFERENT admin approve the same request", async () => {
    const created = await req("POST", "/api/v1/access-requests", adminCookie, { serverId, type: "bmc_power_off" });
    const id = (await json(created)).id as number;
    const res = await req("PATCH", `/api/v1/access-requests/${id}`, admin2Cookie, { status: "approved" });
    expect(res.status).toBe(200);
    expect((await json(res)).status).toBe("approved");
  });

  it("still allows the pre-existing self-approvable types, so nothing else regressed", async () => {
    const created = await req("POST", "/api/v1/access-requests", adminCookie, { serverId, type: "password_reveal" });
    expect(created.status).toBe(201);
    const res = await req("PATCH", `/api/v1/access-requests/${(await json(created)).id}`, adminCookie, { status: "approved" });
    expect(res.status).toBe(200);
  });

  it("refuses an approval request for a server with no BMC, so the queue cannot fill with impossible grants", async () => {
    const plain = await prisma.server.create({
      data: { hostname: "no-bmc.dc.example.com", ip: "192.0.2.99", username: "ops" },
    });
    try {
      const res = await req("POST", "/api/v1/access-requests", adminCookie, { serverId: plain.id, type: "bmc_power_off" });
      expect(res.status).toBe(400);
    } finally {
      await prisma.server.delete({ where: { id: plain.id } });
    }
  });
});

// ─── 3: RBAC, including the escalation path the design closes ────────────────

describe("route permissions", () => {
  const READ_ROUTES = [
    { method: "GET", path: () => `/api/v1/servers/${serverId}/bmc` },
    { method: "GET", path: () => `/api/v1/servers/${serverId}/bmc/status` },
    { method: "GET", path: () => `/api/v1/servers/${serverId}/bmc/sel` },
    { method: "GET", path: () => "/api/v1/bmc-credentials" },
  ];

  it("rejects an anonymous caller on every BMC route", async () => {
    for (const r of READ_ROUTES) {
      expect((await req(r.method, r.path())).status, r.path()).toBe(401);
    }
    expect((await req("POST", `/api/v1/servers/${serverId}/bmc/power`, undefined, { action: "on" })).status).toBe(401);
    expect(
      (await req("PATCH", `/api/v1/servers/${serverId}/bmc`, undefined, { bmcAddress: null, bmcCredentialId: null })).status,
    ).toBe(401);
  });

  it("lets viewer and editor read the stored wiring and the credential book", async () => {
    for (const cookie of [viewerCookie, editorCookie]) {
      expect((await req("GET", `/api/v1/servers/${serverId}/bmc`, cookie)).status).toBe(200);
      expect((await req("GET", "/api/v1/bmc-credentials", cookie)).status).toBe(200);
    }
    expect((await req("POST", `/api/v1/servers/${serverId}/bmc/power`, viewerCookie, { action: "on" })).status).toBe(403);
    expect((await req("POST", `/api/v1/servers/${serverId}/bmc/power`, viewerCookie, { action: "off" })).status).toBe(403);
  });

  it("keeps the BMC wiring out of reach of editors — `server.update` must not reach power control", async () => {
    const body = { bmcAddress: "10.30.0.50", bmcCredentialId: credentialId };
    expect((await req("PATCH", `/api/v1/servers/${serverId}/bmc`, editorCookie, body)).status).toBe(403);
    expect(
      (await req("POST", "/api/v1/bmc-credentials", editorCookie, { name: "x", provider: "ipmi", username: "ops" })).status,
    ).toBe(403);
    expect((await req("DELETE", `/api/v1/bmc-credentials/${credentialId}`, editorCookie)).status).toBe(403);

    // And the ordinary inventory PATCH must not move a BMC address. If it did,
    // "can edit inventory" would be enough to point a server at an attacker's
    // chassis and then use bmc:control against it.
    const viaServerUpdate = await app.request(`/api/v1/servers/${serverId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: editorCookie },
      body: JSON.stringify({ hostname: "renamed.example.com", bmcAddress: "10.30.0.51" }),
    });
    expect(viaServerUpdate.status).toBe(200);
    const stored = await prisma.server.findUnique({ where: { id: serverId }, select: { bmcAddress: true } });
    expect(stored!.bmcAddress, "an inventory edit must never move a BMC address").toBe(BMC_ADDR);
    await prisma.server.update({ where: { id: serverId }, data: { hostname: "oob-01.dc.example.com" } });
  });

  it("lets an admin wire and unwire a BMC, audited as a BMC change", async () => {
    const res = await req("PATCH", `/api/v1/servers/${serverId}/bmc`, adminCookie, {
      bmcAddress: "10.30.0.60",
      bmcCredentialId: credentialId,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ bmcAddress: "10.30.0.60" });
    const rows = await prisma.auditLog.findMany({ where: { action: "bmc.config_update", entityId: String(serverId) } });
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.afterJson!)).toMatchObject({ bmcAddress: "10.30.0.60" });

    await req("PATCH", `/api/v1/servers/${serverId}/bmc`, adminCookie, { bmcAddress: BMC_ADDR, bmcCredentialId: credentialId });
  });

  it("returns the approval types the panel needs BEFORE an operator clicks", async () => {
    const body = await json(await req("GET", `/api/v1/servers/${serverId}/bmc`, adminCookie));
    expect(body).toMatchObject({ serverId, bmcAddress: BMC_ADDR, configured: true });
    expect(body.credential).toMatchObject({ provider: "ipmi" });
    expect(body.approvalTypes).toEqual([
      { action: "off", requestType: "bmc_power_off" },
      { action: "cycle", requestType: "bmc_power_cycle" },
      { action: "reset", requestType: "bmc_power_reset" },
    ]);
  });
});

// ─── 5: the stored password is never readable ────────────────────────────────

describe("BMC credential secrecy", () => {
  it("lists credentials with hasPassword only", async () => {
    const res = await req("GET", "/api/v1/bmc-credentials", adminCookie);
    expect(res.status).toBe(200);
    const body = await json(res);
    const mine = body.items.find((i: { id: number }) => i.id === credentialId);
    expect(mine).toMatchObject({ provider: "ipmi", username: "rackmap", hasPassword: true });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(JSON.stringify(body)).not.toContain("passwordEnc");
  });

  it("has NO reveal endpoint at all", async () => {
    // A reveal would put an off-host chassis login in a browser, and nothing in
    // RackMap needs one. Pinning that the route does not exist stops a later
    // "make it consistent with password_reveal" refactor from quietly adding it.
    for (const p of ["reveal", "password", "secret", "reveal-password"]) {
      expect((await req("GET", `/api/v1/bmc-credentials/${credentialId}/${p}`, adminCookie)).status, p).toBe(404);
    }
    expect((await req("POST", `/api/v1/bmc-credentials/${credentialId}/reveal`, adminCookie, {})).status).toBe(404);
  });

  it("stores the password encrypted and never writes it to the audit log", async () => {
    const row = await prisma.bmcCredential.findUnique({ where: { id: credentialId }, select: { passwordEnc: true } });
    expect(row!.passwordEnc).toBeTruthy();
    expect(row!.passwordEnc).not.toContain(SECRET);
    // A versioned AES-GCM envelope (v2 = vault DEK, v3 = APP_ENCRYPTION_KEY
    // envelope, which is what a create with no unlocked vault session produces).
    expect(/^v[23]\./.test(row!.passwordEnc!)).toBe(true);

    await approval(adminId, "bmc_power_off", admin2Id);
    const powerRes = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "off", reason: "rotating a PSU" });
    expect(powerRes.status).toBe(200);
    await req("GET", `/api/v1/servers/${serverId}/bmc/status`, adminCookie);
    const all = await prisma.auditLog.findMany({
      where: { entityId: String(serverId), action: { in: ["bmc.power_action", "bmc.status_probe", "bmc.power_denied"] } },
    });
    expect(all.length).toBeGreaterThan(0);
    for (const r of all) {
      for (const blob of [r.afterJson, r.beforeJson, r.diffJson]) {
        if (blob) expect(blob, r.action).not.toContain(SECRET);
      }
    }
    const power = all.find((r) => r.action === "bmc.power_action");
    expect(JSON.parse(power!.afterJson!)).toMatchObject({ action: "off", destructive: true });
  });

  it("keeps the BMC address out of the audit log", async () => {
    await req("GET", `/api/v1/servers/${serverId}/bmc/status`, adminCookie);
    const rows = await auditRows("bmc.status_probe");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]!.afterJson)).not.toContain(BMC_ADDR);
  });

  it("creates a credential without echoing the password back", async () => {
    const res = await req("POST", "/api/v1/bmc-credentials", adminCookie, {
      name: "created-by-test",
      provider: "redfish",
      username: "rackmap",
      password: SECRET,
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body).toMatchObject({ name: "created-by-test", provider: "redfish", hasPassword: true });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    const row = await prisma.bmcCredential.findUnique({ where: { id: body.id }, select: { passwordEnc: true } });
    expect(row!.passwordEnc).not.toContain(SECRET);
    await prisma.bmcCredential.delete({ where: { id: body.id } });
  });

  it("refuses an IPMI username the executor could not pass as one argv word", async () => {
    for (const username of ["ops; reboot", "ops|id", "-Uadmin", "ops $(id)", "ops`x`", "ops\nchassis power off"]) {
      const res = await req("POST", "/api/v1/bmc-credentials", adminCookie, { name: "inj", provider: "ipmi", username, password: "x" });
      expect(res.status, username).toBe(400);
    }
    // A legitimate name still saves, so the rule is a guard and not a blockage.
    const ok = await req("POST", "/api/v1/bmc-credentials", adminCookie, { name: "fine", provider: "ipmi", username: "rack-map.ops@dc1", password: "x" });
    expect(ok.status).toBe(201);
    await prisma.bmcCredential.delete({ where: { id: (await json(ok)).id } });
  });

  it("reports a locked vault as 409 VAULT_LOCKED rather than 'wrong password'", async () => {
    const orphan = await prisma.bmcCredential.create({
      data: { name: "locked-cred", provider: "ipmi", username: "rackmap", passwordEnc: "v2.deadbeef.deadbeef.deadbeef" },
    });
    await req("PATCH", `/api/v1/servers/${serverId}/bmc`, adminCookie, { bmcAddress: BMC_ADDR, bmcCredentialId: orphan.id });
    try {
      const res = await req("GET", `/api/v1/servers/${serverId}/bmc/status`, adminCookie);
      expect(res.status).toBe(409);
      expect((await json(res)).error.code).toBe("VAULT_LOCKED");
    } finally {
      await req("PATCH", `/api/v1/servers/${serverId}/bmc`, adminCookie, { bmcAddress: BMC_ADDR, bmcCredentialId: credentialId });
      await prisma.bmcCredential.delete({ where: { id: orphan.id } });
    }
  });

  it("refuses to delete a credential still in use", async () => {
    const res = await req("DELETE", `/api/v1/bmc-credentials/${credentialId}`, adminCookie);
    expect(res.status).toBe(400);
    expect((await json(res)).error.message).toMatch(/still use|Detach/);
    const still = await prisma.bmcCredential.findUnique({ where: { id: credentialId }, select: { id: true } });
    expect(still).not.toBeNull();
  });
});

// ─── Blocked targets and the "dead host" contract ────────────────────────────

describe("the panel must render a failure, not an error page", () => {
  it("returns 200 with reachable:false when the BMC is outside the allowlist", async () => {
    await req("PATCH", `/api/v1/servers/${serverId}/bmc`, adminCookie, { bmcAddress: "198.51.100.77", bmcCredentialId: credentialId });
    try {
      shim!.reset();
      const res = await req("GET", `/api/v1/servers/${serverId}/bmc/status`, adminCookie);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body).toMatchObject({ reachable: false, powerState: "unknown", errorCode: "OUTBOUND_BLOCKED" });
      expect(body.reason).toMatch(/BMC_OUTBOUND_ALLOWLIST/);
      expect(shim!.calls(), "a blocked target never reaches ipmitool").toEqual([]);
      expect(await auditRows("bmc.target_blocked")).toHaveLength(1);
    } finally {
      await req("PATCH", `/api/v1/servers/${serverId}/bmc`, adminCookie, { bmcAddress: BMC_ADDR, bmcCredentialId: credentialId });
    }
  });

  it("reports a missing ipmitool binary as IPMITOOL_MISSING through the route", async () => {
    const real = shim;
    shim = null;
    const savedPath = env.BMC_IPMITOOL_PATH;
    env.BMC_IPMITOOL_PATH = "/nonexistent/rackmap-ipmitool-absent";
    try {
      const res = await req("GET", `/api/v1/servers/${serverId}/bmc/status`, adminCookie);
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ reachable: false, errorCode: "IPMITOOL_MISSING" });

      const power = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, editorCookie, { action: "on" });
      expect(power.status).toBe(200);
      expect(await json(power)).toMatchObject({ verified: false, powerStateAfter: "unknown" });
    } finally {
      env.BMC_IPMITOOL_PATH = savedPath;
      shim = real;
    }
  });

  it("404s with a reason when the server has no BMC wiring", async () => {
    const plain = await prisma.server.create({
      data: { hostname: "bare.dc.example.com", ip: "192.0.2.77", username: "ops" },
    });
    try {
      const res = await req("GET", `/api/v1/servers/${plain.id}/bmc/status`, adminCookie);
      expect(res.status).toBe(404);
      expect((await json(res)).error.code).toBe("NO_BMC_ADDRESS");
    } finally {
      await prisma.server.delete({ where: { id: plain.id } });
    }
  });

  it("reads the SEL newest-first through the route", async () => {
    const res = await req("GET", `/api/v1/servers/${serverId}/bmc/sel?limit=2`, adminCookie);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.truncated).toBe(true);
    expect(body.entries.map((e: { id: string }) => e.id)).toEqual(["5", "4"]);
  });

  it("caps the SEL limit at BMC_SEL_MAX_ENTRIES, under the schema's own ceiling", async () => {
    // The schema refuses >200 outright (see the next test); the env cap has to bite
    // below that, which is what stops one probe pulling a 200-entry SEL into memory.
    const saved = env.BMC_SEL_MAX_ENTRIES;
    env.BMC_SEL_MAX_ENTRIES = 2;
    try {
      const res = await req("GET", `/api/v1/servers/${serverId}/bmc/sel?limit=200`, adminCookie);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.entries.length).toBeLessThanOrEqual(2);
      expect(body.truncated).toBe(true);
    } finally {
      env.BMC_SEL_MAX_ENTRIES = saved;
    }
  });

  it("rejects a garbage limit and an unknown action at the schema, before any BMC call", async () => {
    expect((await req("GET", `/api/v1/servers/${serverId}/bmc/sel?limit=0`, adminCookie)).status).toBe(400);
    expect((await req("GET", `/api/v1/servers/${serverId}/bmc/sel?limit=99999`, adminCookie)).status).toBe(400);
    shim!.reset();
    expect((await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "bootdev" })).status).toBe(400);
    expect((await req("POST", `/api/v1/servers/${serverId}/bmc/power`, adminCookie, { action: "raw 0x00 0x01" })).status).toBe(400);
    expect(shim!.calls(), "an invalid action must not reach ipmitool").toEqual([]);
  });
});

describe("rate limiting on the destructive route", () => {
  it("caps power actions per user per minute", async () => {
    const { resetRateLimits } = await import("../middleware/rate-limit.js");
    resetRateLimits();
    // `off` with no approval: the limiter runs before the handler, so the refused
    // attempts still consume budget and no chassis call is made while counting.
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await req("POST", `/api/v1/servers/${serverId}/bmc/power`, editorCookie, { action: "off" });
      codes.push(res.status);
    }
    expect(codes.filter((s) => s === 403)).toHaveLength(6);
    expect(codes.filter((s) => s === 429)).toHaveLength(4);
    expect(shim!.calls(), "the limiter refused before touching ipmitool").toEqual([]);
    resetRateLimits();
  });
});
