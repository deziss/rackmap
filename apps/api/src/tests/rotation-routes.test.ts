/**
 * DB-backed route tests for the credential-rotation API (`/api/v1/rotation`).
 *
 * Scope: the HTTP contract — policy CRUD, optimistic-conversion (412), the
 * permission matrix (viewer/editor), the Pro license gate and the rotate-now
 * result shape. The SSH mechanics themselves are covered unit-style by
 * `rotation-host-script.test.ts` (49 tests) and job-lock semantics by
 * `job-lock.test.ts` / `job-lock-race.test.ts`, so they are not repeated here.
 *
 * There is no SSH executor test double in this suite (the only `ssh.service`
 * mock in the repo replaces `testServerConnection`, not `connectToServer`), so
 * the "unreachable host" case uses the real code path against
 * 127.0.0.1:<unused port>, which refuses the connection immediately.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type {
  RotateNowResult,
  RotationPolicyPage,
  RotationPolicyView,
  RotationServerStatus,
} from "@inv/shared";

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { encryptPasswordWithVault } = await import("../services/vault.service.js");

const BASE = "/api/v1/rotation";
const LICENSE_ID = 1;

const app = await createApp();

async function setLicenseTier(tier: "pro" | "free") {
  const expiresAt = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  await prisma.systemLicense.upsert({
    where: { id: LICENSE_ID },
    create: { id: LICENSE_ID, key: tier === "free" ? null : "test-pro-key", tier, expiresAt },
    update: { key: tier === "free" ? null : "test-pro-key", tier, expiresAt },
  });
}

let adminCookie = "";
let editorCookie = "";
let viewerCookie = "";
let serverId = 0;
let policyId = 0;

function req(cookie: string, path: string, init?: RequestInit) {
  return app.request(`${BASE}${path}`, {
    ...init,
    headers: {
      Cookie: cookie,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
}

beforeAll(async () => {
  // credential_rotation is a paid feature: without a licence every write 403s.
  await setLicenseTier("pro");

  adminCookie = await loginAs(app, "admin");
  editorCookie = await loginAs(app, "editor");
  viewerCookie = await loginAs(app, "viewer");

  const server = await prisma.server.create({
    data: {
      hostname: "rot-legacy-01",
      ip: "127.0.0.1",
      username: "ops",
      // sshPort 1 is never listening: connectToServer fails with ECONNREFUSED
      // immediately, which is exactly the "host unreachable" branch.
      sshPort: 1,
      passwordEnc: encryptPasswordWithVault("initial-bootstrap-password"),
    },
  });
  serverId = server.id;
});

afterAll(async () => {
  await prisma.rotationPolicy.deleteMany({ where: { serverId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
  await prisma.systemLicense.deleteMany({ where: { id: LICENSE_ID } });
});

const basePolicy = {
  policyType: "deploy_keypair",
  scheduleCron: "0 3 * * 1",
  timezone: "UTC",
  graceMinutes: 30,
  retention: "count",
  retentionCount: 5,
  retentionDays: 30,
  authorizedKeysPath: "%h/.ssh/authorized_keys",
  enabled: true,
  reason: "Quarterly key hygiene for the legacy fleet",
} as const;

describe("rotation policy CRUD", () => {
  it("creates a policy, audits it, and returns the view shape", async () => {
    const res = await req(adminCookie, "/policies", {
      method: "POST",
      body: JSON.stringify({ ...basePolicy, serverId }),
    });
    expect(res.status).toBe(201);

    const view = (await res.json()) as RotationPolicyView;
    policyId = view.id;
    expect(view.serverId).toBe(serverId);
    expect(view.serverHostname).toBe("rot-legacy-01");
    expect(view.policyType).toBe("deploy_keypair");
    expect(view.scheduleCron).toBe("0 3 * * 1");
    expect(view.enabled).toBe(true);
    expect(view.version).toBe(0);
    expect(view.lastStatus).toBeNull();
    expect(view.activeFingerprint).toBeNull();
    expect(view.gracePending).toBe(false);
    expect(view.nextRunAt).not.toBeNull();
    expect(view.nextRuns.length).toBeGreaterThan(0);
    // The view must never carry credential material.
    expect(JSON.stringify(view)).not.toMatch(/privateKey|password|BEGIN OPENSSH/i);

    const audit = await prisma.auditLog.findFirst({
      where: { action: "rotation.policy_create", entity: "rotationPolicy", entityId: String(view.id) },
    });
    expect(audit).not.toBeNull();
  });

  it("lists the policy (policies + host-centric server view) and rejects a second policy for the same host", async () => {
    // Scoped to our host: the list is host-centric (`total` counts servers with
    // deletedAt:null, not policies) and hostname-ordered, so a bare page-1
    // assertion only holds on a pristine DB. With other suites' hosts present
    // mid-suite, both `total` and page membership drift.
    const listRes = await req(adminCookie, "/policies?page=1&pageSize=50&search=rot-legacy-01");
    expect(listRes.status).toBe(200);
    const page = (await listRes.json()) as RotationPolicyPage;
    expect(page.total).toBe(1);
    expect(page.items.map((p) => p.id)).toEqual([policyId]);

    const serversRes = await req(adminCookie, "/servers");
    expect(serversRes.status).toBe(200);
    const servers = (await serversRes.json()) as { items: RotationServerStatus[] };
    const me = servers.items.find((s) => s.serverId === serverId);
    expect(me?.hasPolicy).toBe(true);
    expect(me?.policyId).toBe(policyId);
    expect(me?.hasStoredPassword).toBe(true);

    const dup = await req(adminCookie, "/policies", {
      method: "POST",
      body: JSON.stringify({ ...basePolicy, serverId, scheduleCron: "30 4 * * 2" }),
    });
    expect(dup.status).toBe(409);
  });

  it("updates the schedule with expectedVersion, honours compare-and-set, and recomputes nextRunAt", async () => {
    const patch = await req(adminCookie, `/policies/${policyId}`, {
      method: "PATCH",
      body: JSON.stringify({
        scheduleCron: "17 2 * * 3",
        graceMinutes: 120,
        enabled: false,
        expectedVersion: 0,
        reason: "Move the window and hold a longer grace period",
      }),
    });
    expect(patch.status).toBe(200);
    const updated = (await patch.json()) as RotationPolicyView;
    expect(updated.scheduleCron).toBe("17 2 * * 3");
    expect(updated.graceMinutes).toBe(120);
    expect(updated.enabled).toBe(false);
    expect(updated.version).toBe(1);

    // Stale version from a second editor's tab must not silently win.
    const stale = await req(adminCookie, `/policies/${policyId}`, {
      method: "PATCH",
      body: JSON.stringify({ scheduleCron: "0 1 * * 0", expectedVersion: 0 }),
    });
    expect(stale.status).toBe(412);

    const row = await prisma.rotationPolicy.findUnique({ where: { id: policyId } });
    expect(row?.scheduleCron).toBe("17 2 * * 3");
    expect(row?.version).toBe(1);

    const badCron = await req(adminCookie, `/policies/${policyId}`, {
      method: "PATCH",
      body: JSON.stringify({ scheduleCron: "not a cron", expectedVersion: 1 }),
    });
    expect(badCron.status).toBe(400);
  });
});

describe("rotate-now", () => {
  it("404s for unknown ids and reports an unreachable host as a failed run (200 + ok:false)", async () => {
    const missingPolicy = await req(adminCookie, "/policies/999999/run", { method: "POST", body: "{}" });
    expect(missingPolicy.status).toBe(404);

    const missingServer = await req(adminCookie, "/policies", {
      method: "POST",
      body: JSON.stringify({ ...basePolicy, serverId: 987654 }),
    });
    expect(missingServer.status).toBe(404);

    // Re-enable: the previous test turned the policy off.
    const enable = await req(adminCookie, `/policies/${policyId}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true, expectedVersion: 1 }),
    });
    expect(enable.status).toBe(200);

    const res = await req(adminCookie, `/policies/${policyId}/run`, {
      method: "POST",
      body: JSON.stringify({ force: true, reason: "Manual run against a host that refuses connections" }),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as RotateNowResult;
    expect(result.ok).toBe(false);
    expect(result.serverId).toBe(serverId);
    expect(result.policyId).toBe(policyId);
    expect(result.policyType).toBe("deploy_keypair");
    expect(result.source).toBe("manual");
    expect(result.error).toMatch(/Could not connect with the existing credential/);
    expect(result.fingerprint).toBeUndefined();

    const row = await prisma.rotationPolicy.findUnique({ where: { id: policyId } });
    expect(row?.lastStatus).toBe("failed");
    expect(row?.lastError).toContain("Could not connect");

    const audits = await prisma.auditLog.findMany({
      where: { action: "rotation.run", entityId: String(policyId) },
    });
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });
});

describe("rotation permission + licence gate", () => {
  it("denies every rotation endpoint to viewer", async () => {
    const list = await req(viewerCookie, "/policies");
    expect(list.status).toBe(403);
    expect(((await list.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    const create = await req(viewerCookie, "/policies", {
      method: "POST",
      body: JSON.stringify({ ...basePolicy, serverId: 1 }),
    });
    expect(create.status).toBe(403);

    const run = await req(viewerCookie, `/policies/${policyId}/run`, { method: "POST", body: "{}" });
    expect(run.status).toBe(403);
  });

  it("lets editor read and rotate but not manage policies", async () => {
    const list = await req(editorCookie, "/policies");
    expect(list.status).toBe(200);

    const create = await req(editorCookie, "/policies", {
      method: "POST",
      body: JSON.stringify({ ...basePolicy, serverId: 1 }),
    });
    expect(create.status).toBe(403);

    const patch = await req(editorCookie, `/policies/${policyId}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true, expectedVersion: 2 }),
    });
    expect(patch.status).toBe(403);
  });

  it("blocks writes when the licence does not include credential rotation", async () => {
    await setLicenseTier("free");
    try {
      const create = await req(adminCookie, "/policies", {
        method: "POST",
        body: JSON.stringify({ ...basePolicy, serverId: 1 }),
      });
      expect(create.status).toBe(403);
      const body = (await create.json()) as { error?: { message?: string } };
      expect(String(body.error?.message)).toMatch(/Pro or Enterprise/i);

      // Reads still work — only rotation itself is paywalled.
      const list = await req(adminCookie, "/policies");
      expect(list.status).toBe(200);
    } finally {
      await setLicenseTier("pro");
    }
  });

  it("deletes the policy and leaves any installed host key alone", async () => {
    const res = await req(adminCookie, `/policies/${policyId}`, {
      method: "DELETE",
      body: JSON.stringify({ reason: "Host is being decommissioned" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ deleted: true, id: policyId, serverId, hostUntouched: true });

    const list = await req(adminCookie, "/policies");
    const page = (await list.json()) as RotationPolicyPage;
    expect(page.items.map((p) => p.id)).not.toContain(policyId);

    expect(await prisma.rotationPolicy.count({ where: { serverId } })).toBe(0);
  });
});
