import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../db.js";
import { createApp } from "../app.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { resetRateLimits } from "../middleware/rate-limit.js";

/**
 * The cloud-sync HTTP surface: who may call what, and what a response is allowed
 * to contain.
 *
 * The important assertion in this file is the last one and it is deliberately
 * paranoid: after exercising every route, no response body and no audit row
 * anywhere may contain the token that was submitted. A credential that leaks
 * into the audit log is readable by anyone with `audit.read` forever, which is
 * much wider than `cloudSync.manage`.
 */

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

const TOKEN = "route-token-DO-NOT-LEAK-9e1c";

async function req(
  method: string,
  path: string,
  opts: { body?: unknown; role?: Role } = {},
) {
  const res = await app.request(path, {
    method,
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(await auth(opts.role ?? "admin")) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, text, json: <T,>() => JSON.parse(text) as T };
}

beforeAll(async () => {
  for (const role of ["admin", "editor", "viewer"] as Role[]) await loginAs(app, role);
});

beforeEach(async () => {
  resetRateLimits();
  await prisma.cloudSyncResult.deleteMany({});
  await prisma.cloudSyncRun.deleteMany({});
  await prisma.server.deleteMany({ where: { cloudProviderKey: { not: null } } });
  await prisma.cloudSyncConfig.deleteMany({});
  await prisma.schedulerLock.deleteMany({ where: { name: { startsWith: "cloud:sync:" } } });
});

const createBody = (over: Record<string, unknown> = {}) => ({
  name: `route-${Math.random().toString(36).slice(2, 8)}`,
  provider: "hetzner",
  credential: { token: TOKEN },
  ...over,
});

describe("cloud-sync routes", () => {
  it("serves the picker from the adapter registry, with honest maturity", async () => {
    const r = await req("GET", "/api/v1/cloud-sync/providers");
    expect(r.status).toBe(200);
    const items = r.json<{ items: { provider: string; maturity: string; requiredCredentialKeys: string[] }[] }>().items;
    expect(items.map((i) => i.provider)).toEqual(["hetzner", "digitalocean", "ovh", "aws", "gcp", "custom"]);
    expect(items.find((i) => i.provider === "hetzner")).toMatchObject({ maturity: "full", requiredCredentialKeys: ["token"] });
    expect(items.find((i) => i.provider === "ovh")?.maturity).toBe("full");
    // Honest labels: these two are implemented but not exercised against a live account.
    expect(items.find((i) => i.provider === "aws")?.maturity).toBe("beta");
    expect(items.find((i) => i.provider === "gcp")?.maturity).toBe("beta");
    expect(items.find((i) => i.provider === "gcp")?.requiredCredentialKeys).toContain("project");
    // The generic dialect needs only a token; the endpoint is checked separately.
    expect(items.find((i) => i.provider === "custom")?.maturity).toBe("beta");
    expect(items.find((i) => i.provider === "custom")?.requiredCredentialKeys).toEqual(["token"]);
  });

  it("creates a config without echoing the credential, then rotates and clears it", async () => {
    const created = await req("POST", "/api/v1/cloud-sync/configs", { body: createBody() });
    expect(created.status).toBe(201);
    expect(created.text).not.toContain(TOKEN);
    const id = created.json<{ id: number }>().id;
    expect(created.json<{ hasCredential: boolean }>().hasCredential).toBe(true);

    const listed = await req("GET", "/api/v1/cloud-sync/configs");
    expect(listed.status).toBe(200);
    expect(listed.text).not.toContain(TOKEN);
    expect(listed.json<{ items: { hasCredential: boolean }[] }>().items[0]?.hasCredential).toBe(true);

    // Rotate: a new token in, still nothing out.
    const rotated = await req("PUT", `/api/v1/cloud-sync/configs/${id}`, {
      body: { credential: { token: `${TOKEN}-rotated` } },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.text).not.toContain(TOKEN);

    // Clear: `null` is meaningful here, which is why the update schema is not
    // just `CreateInput.partial()` — a partial would reject this with a zod error.
    const cleared = await req("PUT", `/api/v1/cloud-sync/configs/${id}`, { body: { credential: null } });
    expect(cleared.status).toBe(200);
    expect(cleared.json<{ hasCredential: boolean }>().hasCredential).toBe(false);

    const gone = await req("DELETE", `/api/v1/cloud-sync/configs/${id}`);
    expect(gone.status).toBe(200);
    expect((await req("GET", `/api/v1/cloud-sync/configs/${id}`)).status).toBe(404);
  });

  it("rejects an invalid create body with a validation error, not a 500", async () => {
    expect((await req("POST", "/api/v1/cloud-sync/configs", { body: { name: "", provider: "hetzner" } })).status).toBe(400);
    expect((await req("POST", "/api/v1/cloud-sync/configs", { body: { name: "x", provider: "cloudflare" } })).status).toBe(400);
    // OVH needs three keys; a bare token must not be accepted and then 401 later.
    const bad = await req("POST", "/api/v1/cloud-sync/configs", { body: createBody({ provider: "ovh", credential: { token: "t" } }) });
    expect(bad.status).toBe(400);
    expect(bad.text).toMatch(/applicationSecret/);
    // plaintext endpoint: refused at write time, before any token can travel.
    expect((await req("POST", "/api/v1/cloud-sync/configs", { body: createBody({ endpointOverride: "http://api.example.com" }) })).status).toBe(400);
  });

  it("a connection test with no credential answers without any network call", async () => {
    const created = await req("POST", "/api/v1/cloud-sync/configs", { body: createBody({ credential: undefined }) });
    const id = created.json<{ id: number }>().id;
    const test = await req("POST", `/api/v1/cloud-sync/configs/${id}/test`);
    expect(test.status).toBe(200);
    expect(test.json<{ ok: boolean; errorCode: string }>().ok).toBe(false);
    expect(test.json<{ errorCode: string }>().errorCode).toBe("NO_CREDENTIAL");
    // `call` still names what WOULD be called, so the operator sees the target.
    expect(test.json<{ call: string }>().call).toContain("api.hetzner.cloud");
  });

  it("a sync with no credential fails as a completed request with a run row", async () => {
    const created = await req("POST", "/api/v1/cloud-sync/configs", { body: createBody({ credential: undefined }) });
    const id = created.json<{ id: number }>().id;
    const sync = await req("POST", `/api/v1/cloud-sync/configs/${id}/sync`);
    // 201: the run happened, and its outcome is data. A 500 would lose the record
    // that a sync was attempted and why it failed.
    expect(sync.status).toBe(201);
    const body = sync.json<{ runId: number; status: string; error: string | null; summary: { totalInstances: number } }>();
    expect(body.status).toBe("failed");
    expect(body.error).toMatch(/credential/i);
    expect(body.summary.totalInstances).toBe(0);

    const runs = await req("GET", `/api/v1/cloud-sync/runs?configId=${id}`);
    expect(runs.json<{ items: { id: number }[] }>().items.map((r) => r.id)).toEqual([body.runId]);
    const results = await req("GET", `/api/v1/cloud-sync/runs/${body.runId}/results`);
    expect(results.json<{ items: unknown[] }>().items).toEqual([]);
    expect((await req("GET", "/api/v1/cloud-sync/runs/999999")).status).toBe(404);
  });

  it("rate limits sync starts per user", async () => {
    const created = await req("POST", "/api/v1/cloud-sync/configs", { body: createBody({ name: "rl", credential: undefined }) });
    const id = created.json<{ id: number }>().id;
    let limited = 0;
    for (let i = 0; i < 10; i += 1) {
      const r = await req("POST", `/api/v1/cloud-sync/configs/${id}/sync`);
      if (r.status === 429) limited += 1;
    }
    // The limit is 8/min; with the config lock one at a time cannot overlap here,
    // so the 9th and 10th must be refused rather than queued.
    expect(limited).toBeGreaterThan(0);
  });

  it("filters run results by outcome", async () => {
    const created = await req("POST", "/api/v1/cloud-sync/configs", { body: createBody() });
    const id = created.json<{ id: number }>().id;
    const run = await prisma.cloudSyncRun.create({ data: { configId: id, status: "succeeded" }, select: { id: true } });
    await prisma.cloudSyncResult.createMany({
      data: [
        { runId: run.id, instanceId: "a", name: "a", outcome: "created" },
        { runId: run.id, instanceId: "b", name: "b", outcome: "absent" },
      ],
    });
    const all = await req("GET", `/api/v1/cloud-sync/runs/${run.id}/results`);
    expect(all.json<{ items: unknown[] }>().items).toHaveLength(2);
    const absent = await req("GET", `/api/v1/cloud-sync/runs/${run.id}/results?outcome=absent`);
    expect(absent.json<{ items: { instanceId: string }[] }>().items.map((i) => i.instanceId)).toEqual(["b"]);
    expect((await req("GET", `/api/v1/cloud-sync/runs/${run.id}/results?outcome=nope`)).status).toBe(400);
  });
});

describe("cloud-sync route RBAC", () => {
  const allRoutes: { method: string; path: string; body?: unknown }[] = [
    { method: "GET", path: "/api/v1/cloud-sync/providers" },
    { method: "GET", path: "/api/v1/cloud-sync/configs" },
    { method: "POST", path: "/api/v1/cloud-sync/configs", body: { name: "rbac", provider: "hetzner" } },
    { method: "GET", path: "/api/v1/cloud-sync/configs/1" },
    { method: "PUT", path: "/api/v1/cloud-sync/configs/1", body: { enabled: false } },
    { method: "DELETE", path: "/api/v1/cloud-sync/configs/1" },
    { method: "POST", path: "/api/v1/cloud-sync/configs/1/test" },
    { method: "POST", path: "/api/v1/cloud-sync/configs/1/sync" },
    { method: "GET", path: "/api/v1/cloud-sync/runs" },
    { method: "GET", path: "/api/v1/cloud-sync/runs/1" },
    { method: "GET", path: "/api/v1/cloud-sync/runs/1/results" },
  ];

  it("gives every non-admin 403 on every route", async () => {
    for (const role of ["editor", "viewer"] as Role[]) {
      for (const r of allRoutes) {
        const res = await app.request(r.path, {
          method: r.method,
          headers: { ...(r.body ? { "content-type": "application/json" } : {}), ...(await auth(role)) },
          ...(r.body ? { body: JSON.stringify(r.body) } : {}),
        });
        expect(res.status, `${role} ${r.method} ${r.path}`).toBe(403);
        await res.body?.cancel();
      }
    }
  });

  it("requires a session on every route", async () => {
    for (const r of allRoutes) {
      const res = await app.request(r.path, {
        method: r.method,
        ...(r.body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(r.body) } : {}),
      });
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
      await res.body?.cancel();
    }
  });
});

describe("cloud-sync secret hygiene", () => {
  it("no response body and no audit row ever contains the submitted credential", async () => {
    // `endpointOverride` points at a host the env-derived `cloud` policy has
    // never heard of, so test + sync are refused BEFORE a socket opens: this
    // exercises the credential-live paths without sending a bearer token to a
    // real provider from CI. (A route-level test cannot inject a policy object —
    // that seam is service-level, see cloud-sync-service.test.ts.)
    const created = await req("POST", "/api/v1/cloud-sync/configs", {
      body: createBody({ name: "hygiene", endpointOverride: "https://cloud.test.local:8443/v1" }),
    });
    const id = created.json<{ id: number }>().id;

    // Exercise every read-ish route while the credential is live, then delete.
    for (const [method, path] of [
      ["GET", "/api/v1/cloud-sync/providers"],
      ["GET", "/api/v1/cloud-sync/configs"],
      ["GET", `/api/v1/cloud-sync/configs/${id}`],
      ["POST", `/api/v1/cloud-sync/configs/${id}/test`],
      ["POST", `/api/v1/cloud-sync/configs/${id}/sync`],
      ["GET", "/api/v1/cloud-sync/runs"],
    ] as const) {
      const r = await req(method, path);
      expect(r.text, `${method} ${path}`).not.toContain(TOKEN);
    }

    // The two network-attempting routes refused the unknown endpoint rather than
    // carrying the credential to it: `test` reports TARGET_BLOCKED (the message
    // names the env var), and `sync` fails with the same reason.
    const blocked = await req("POST", `/api/v1/cloud-sync/configs/${id}/test`);
    expect(blocked.json<{ ok: boolean; errorCode: string }>().errorCode).toBe("TARGET_BLOCKED");
    expect(blocked.text).not.toContain(TOKEN);
    expect((await req("DELETE", `/api/v1/cloud-sync/configs/${id}`)).status).toBe(200);

    // The whole audit table, not just this feature's rows: a secret that reached
    // `redact()`'s miss list would be visible to audit.read holders.
    const rows = await prisma.auditLog.findMany({
      where: { OR: [{ afterJson: { contains: TOKEN } }, { beforeJson: { contains: TOKEN } }, { diffJson: { contains: TOKEN } }] },
      select: { id: true, action: true },
    });
    // The provider's OWN remark may legitimately contain an instance id; nothing
    // may contain the token.
    expect(rows).toEqual([]);

    // And the sealed blob is really sealed, not merely un-selected.
    const raw = await prisma.cloudSyncConfig.findFirst({ where: { name: "hygiene" }, select: { credentialEnc: true } });
    expect(raw?.credentialEnc ?? "").not.toContain(TOKEN);
  });
});
