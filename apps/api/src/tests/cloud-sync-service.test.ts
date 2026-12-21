import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { prisma } from "../db.js";
import * as svc from "../services/cloud/sync.service.js";
import { getAdapter, CloudApiError } from "../services/cloud/providers.js";
import { acquireJobLock } from "../services/job-lock.service.js";
import type { AuditCtx } from "../lib/audit.js";
import { updateServer } from "../modules/servers/server.service.js";
import {
  fakeCloudCertAvailable,
  fakeCloudPolicy,
  startFakeCloud,
  type FakeCloud,
  type FakeHandler,
} from "./cloud-fake-provider.js";

/**
 * Cloud inventory sync, against a stand-in provider served over real TLS and
 * reached through the production `cloud` outbound rule.
 *
 * The properties under test are the ones that decide whether this feature is
 * safe to point at a production fleet:
 *
 *   - idempotence: run it twice, get one row per instance (keyed on the
 *     PROVIDER's instance id, not on IP or hostname);
 *   - a human edit beats the provider, permanently, and the run says so;
 *   - an instance that disappears is REPORTED, never deleted;
 *   - the credential never appears in a response DTO or an audit row.
 */

const maybe = fakeCloudCertAvailable() ? describe : describe.skip;

const CTX: AuditCtx = { actorId: null, actorEmail: "sync-test@inventory.local", ip: null };
const OPTS = { policy: fakeCloudPolicy() };
const TOKEN = "hetz-token-ZXY123-not-in-audit";

maybe("cloud inventory sync (fake provider over TLS)", () => {
  let cloud: FakeCloud;
  let routeState: { pages: unknown[][]; failWith?: { status: number; body?: unknown } };

  /** The three instances the fake fleet has. Two have public addresses; one is
   * private-only, which is the case that tests the `ip` placeholder. */
  const FLEET = [
    { id: 1, name: "web-01", ipv4: "203.0.113.11", status: "running", type: "cx22", region: "fsn1" },
    { id: 2, name: "db-01", ipv4: "203.0.113.12", status: "running", type: "cx32", region: "nbg1" },
    { id: 3, name: "backup-01", ipv4: null, status: "off", type: "cx11", region: "fsn1" },
  ];

  /** Hetzner-shaped /v1/servers: honours `page`, requires the bearer token. */
  const hetznerServers: FakeHandler = (req) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return { status: 401, body: { error: { message: "unauthorized" } } };
    }
    if (routeState.failWith) return routeState.failWith;
    const page = Number(req.query.get("page") ?? "1");
    const perPage = Number(req.query.get("per_page") ?? "100");
    const all = routeState.pages.flat();
    const body = routeState.pages[page - 1] ?? [];
    const next = page < routeState.pages.length ? page + 1 : null;
    return {
      body: {
        servers: body,
        meta: { pagination: { count: all.length, page, per_page: perPage, next_page: next } },
      },
    };
  };

  beforeAll(async () => {
    routeState = { pages: [[FLEET[0], FLEET[1]], [FLEET[2]]] };
    cloud = await startFakeCloud({ "/v1/servers": hetznerServers });
  });

  afterAll(async () => {
    await cloud?.close();
  });

  const asHetznerServer = (f: (typeof FLEET)[number]) => ({
    id: f.id,
    name: f.name,
    status: f.status,
    server_type: { name: f.type },
    datacenter: { region: { name: f.region } },
    public_net: { ipv4: f.ipv4 ? { ip: f.ipv4 } : null },
    // id 3 has no address of ANY kind, which is the case that needs the
    // `unassigned:` placeholder; the others have a private fallback.
    private_net: f.id === 3 ? [] : [{ ip: `10.0.0.${f.id}` }],
  });

  /** Two pages of 2 + 1, so a sync MUST follow `next_page` to see all three. */
  function fleetPages(list = FLEET) {
    const mapped = list.map(asHetznerServer);
    return [mapped.slice(0, 2), mapped.slice(2)];
  }

  async function createConfig(name: string, overrides: Record<string, unknown> = {}) {
    return svc.createConfig(
      {
        name,
        provider: "hetzner",
        cloudProviderName: "Hetzner",
        endpointOverride: `${cloud.origin}/v1`,
        credential: { token: TOKEN },
        ...overrides,
      },
      CTX,
    );
  }

  beforeEach(async () => {
    routeState = { pages: fleetPages() };
    await prisma.cloudSyncResult.deleteMany({});
    await prisma.cloudSyncRun.deleteMany({});
    await prisma.server.deleteMany({ where: { cloudProviderKey: { not: null } } });
    await prisma.server.deleteMany({ where: { ip: { in: FLEET.map((f) => f.ipv4).filter((v): v is string => !!v) } } });
    await prisma.cloudSyncConfig.deleteMany({});
    await prisma.schedulerLock.deleteMany({ where: { name: { startsWith: "cloud:sync:" } } });
  });

  // ── config CRUD and the secrecy of the credential ──────────────────────────

  it("refuses a provider with no adapter and a plaintext endpoint override", async () => {
    await expect(
      svc.createConfig({ name: "cf", provider: "cloudflare" as never }, CTX),
    ).rejects.toThrow(/adapter|Supported/i);
    await expect(createConfig("insecure", { endpointOverride: "http://api.example.com/v1" })).rejects.toThrow(/https/i);
    await expect(
      createConfig("creds", { endpointOverride: "https://user:pass@api.example.com/v1" }),
    ).rejects.toThrow(/credential/i);
  });

  it("never returns the sealed credential, and reports its shape instead", async () => {
    const cfg = await createConfig("shape");
    expect(cfg.hasCredential).toBe(true);
    expect(cfg.maturity).toBe("full");
    const json = JSON.stringify(await svc.listConfigs());
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain("credentialEnc");

    const listed = (await svc.listConfigs())[0]!;
    expect(listed.id).toBe(cfg.id);

    // Audits name the credential's non-secret keys and how many there are, never
    // a value and never a key whose name suggests a secret.
    const audit = await prisma.auditLog.findFirst({
      where: { action: "cloud_sync.config_create", entityId: String(cfg.id) },
    });
    const afterJson = audit?.afterJson ?? "";
    expect(afterJson).not.toContain(TOKEN);
    expect(afterJson).toContain('"keyCount":1');
    expect(afterJson).not.toContain('"token"');
  });

  it("stores a credential whose ONLY key is secret-shaped without naming it", async () => {
    const cfg = await svc.createConfig(
      {
        name: "secret-only",
        provider: "hetzner",
        endpointOverride: `${cloud.origin}/v1`,
        credential: { token: "opaque-value-42" },
      },
      CTX,
    );
    const audit = await prisma.auditLog.findFirst({
      where: { action: "cloud_sync.config_create", entityId: String(cfg.id) },
    });
    expect(audit?.afterJson ?? "").not.toContain("opaque-value-42");
    expect(audit?.afterJson ?? "").toContain('"keyCount":1');
    expect(audit?.afterJson ?? "").not.toContain('"keys":["token"]');
  });

  it("clears the credential on explicit null, and leaves it alone when omitted", async () => {
    const cfg = await createConfig("rotate");
    expect((await svc.getConfig(cfg.id)).hasCredential).toBe(true);

    await svc.updateConfig(cfg.id, { name: "rotate" }, CTX);
    expect((await svc.getConfig(cfg.id)).hasCredential).toBe(true);

    await svc.updateConfig(cfg.id, { credential: null }, CTX);
    expect((await svc.getConfig(cfg.id)).hasCredential).toBe(false);
  });

  // ── connection test ────────────────────────────────────────────────────────

  it("names the exact call it made, and maps a 401 to AUTH_FAILED", async () => {
    const cfg = await createConfig("test-ok");
    cloud.requests.length = 0;
    const r = await svc.testConnection(cfg.id, CTX, OPTS);
    expect(r.ok).toBe(true);
    expect(r.call).toBe(`${cloud.origin}/v1/servers?per_page=1`.replace(/^/, "GET "));
    expect(r.instancesVisible).toBe(1);
    expect(r.errorCode).toBeNull();
    // The transport really sent the sealed token, and the audit names the call,
    // not the header.
    expect(cloud.requests[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    const audit = await prisma.auditLog.findFirst({ where: { action: "cloud_sync.test", entityId: String(cfg.id) } });
    expect(audit?.afterJson ?? "").toContain("/v1/servers?per_page=1");
    expect(audit?.afterJson ?? "").not.toContain(TOKEN);

    routeState.failWith = { status: 401, body: { error: { message: `bad token ${TOKEN}` } } };
    const bad = await svc.testConnection(cfg.id, CTX, OPTS);
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe("AUTH_FAILED");
    // A provider error body must never be echoed: it can contain the request URL.
    expect(JSON.stringify(bad)).not.toContain(TOKEN);
    delete routeState.failWith;
  });

  it("refuses to make any request when no credential is stored", async () => {
    const cfg = await svc.createConfig(
      { name: "no-cred", provider: "hetzner", endpointOverride: `${cloud.origin}/v1` },
      CTX,
    );
    cloud.requests.length = 0;
    const r = await svc.testConnection(cfg.id, CTX, OPTS);
    expect(r).toMatchObject({ ok: false, errorCode: "NO_CREDENTIAL", instancesVisible: null });
    expect(cloud.requests).toHaveLength(0);
  });

  it("fails the connection test with TARGET_BLOCKED for an unallowlisted endpoint", async () => {
    const cfg = await createConfig("blocked");
    // Same transport, but the allowlist only names a different host: the request
    // must be refused before a socket opens.
    const policy = { ...fakeCloudPolicy(), allowlist: ["other.example"] };
    const r = await svc.testConnection(cfg.id, CTX, { policy });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe("TARGET_BLOCKED");
    expect(r.reason).toMatch(/CLOUD_SYNC_ALLOWLIST/);
  });

  // ── the sync itself ────────────────────────────────────────────────────────

  it("creates one server per instance, following every page", async () => {
    const cfg = await createConfig("sync-1");
    cloud.requests.length = 0;
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.status).toBe("succeeded");
    expect(run.summary).toMatchObject({ totalInstances: 3, created: 3, updated: 0, unchanged: 0, skipped: 0, absent: 0 });

    // Paging really was followed: page 1 and page 2 were both requested.
    const pages = cloud.requests.map((r) => r.query.get("page"));
    expect(pages).toEqual(["1", "2"]);

    const rows = await prisma.server.findMany({
      where: { cloudProviderKey: { not: null } },
      orderBy: { cloudProviderKey: "asc" },
    });
    expect(rows.map((r) => r.cloudProviderKey)).toEqual(["1", "2", "3"]);
    for (const row of rows) {
      expect(row.cloudSyncManaged).toBe(true);
      // A sync-created row has NO credential: the provider does not know a login.
      expect(row.passwordEnc).toBeNull();
      expect(row.username).toBe("unknown");
      expect(row.environment).toBe("cloud");
      expect(row.remark ?? "").toContain("Cloud instance");
    }
    expect(rows.find((r) => r.cloudProviderKey === "1")?.ip).toBe("203.0.113.11");
    expect(rows.find((r) => r.cloudProviderKey === "3")?.ip).toContain("unassigned:3");

    // results rows carry the reason detail the UI shows
    const results = await svc.listRunResults(run.runId, { limit: 50 });
    expect(items(results).map((r) => r.outcome)).toEqual(["created", "created", "created"]);
  });

  it("is idempotent: a second run changes nothing and creates nothing", async () => {
    const cfg = await createConfig("sync-2");
    await svc.runSync(cfg.id, CTX, OPTS);
    const before = await prisma.server.count({ where: { cloudProviderKey: { not: null } } });

    const run2 = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run2.summary).toMatchObject({ created: 0, updated: 0, unchanged: 3, absent: 0 });
    expect(await prisma.server.count({ where: { cloudProviderKey: { not: null } } })).toBe(before);
    const results = await svc.listRunResults(run2.runId, { limit: 50 });
    expect(items(results).every((r) => r.outcome === "unchanged")).toBe(true);
  });

  it("updates a managed row when the provider renames the instance", async () => {
    const cfg = await createConfig("sync-3");
    await svc.runSync(cfg.id, CTX, OPTS);

    routeState = {
      pages: [[{ ...asHetznerServer(FLEET[0]!), name: "web-01-renamed" }, asHetznerServer(FLEET[1]!)], [asHetznerServer(FLEET[2]!)]],
    };
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.summary).toMatchObject({ updated: 1, unchanged: 2, created: 0 });

    const row = await prisma.server.findFirst({ where: { cloudProviderKey: "1" } });
    expect(row?.hostname).toBe("web-01-renamed");
    const results = await svc.listRunResults(run.runId, { limit: 50, outcome: "updated" });
    expect(items(results)[0]?.reason).toMatch(/hostname/);
  });

  it("a human edit hands the row off permanently; sync reports it, never overwrites", async () => {
    const cfg = await createConfig("sync-4");
    await svc.runSync(cfg.id, CTX, OPTS);
    const row = await prisma.server.findFirstOrThrow({ where: { cloudProviderKey: "1" } });

    // Any human PATCH through the normal service path clears `cloudSyncManaged`.
    await updateServer(row.id, { remark: "mine now, do not touch" }, CTX);
    expect(await prisma.server.findFirstOrThrow({ where: { id: row.id } })).toMatchObject({
      cloudSyncManaged: false,
    });

    routeState = { pages: fleetPages(FLEET.map((f) => (f.id === 1 ? { ...f, name: "web-01-cloud-name" } : f))) };
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.summary).toMatchObject({ updated: 0, skipped: 1, unchanged: 2 });

    const after = await prisma.server.findFirstOrThrow({ where: { id: row.id } });
    expect(after.hostname).toBe("web-01"); // provider's name was NOT applied
    expect(after.remark).toBe("mine now, do not touch");

    const results = await svc.listRunResults(run.runId, { limit: 50, outcome: "skipped_manually_edited" });
    expect(items(results)[0]?.reason).toMatch(/edited by a human/);

    // And it stays reported on the NEXT run too — the hand-off is not per-run.
    const run2 = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run2.summary.skipped).toBe(1);
  });

  it("an address collision with a hand-added server is reported, not duplicated", async () => {
    const hand = await prisma.server.create({
      data: { hostname: "hand-web", ip: "203.0.113.11", username: "root" },
      select: { id: true },
    });
    const cfg = await createConfig("sync-5");
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.summary).toMatchObject({ created: 2, skipped: 1 });

    const dupe = await prisma.server.count({ where: { ip: "203.0.113.11" } });
    expect(dupe).toBe(1);
    // The hand row is untouched: not adopted, not keyed, still not managed.
    expect(await prisma.server.findFirstOrThrow({ where: { id: hand.id } })).toMatchObject({
      cloudProviderKey: null,
      cloudSyncManaged: false,
      hostname: "hand-web",
    });
    const results = await svc.listRunResults(run.runId, { limit: 50, outcome: "skipped_manually_edited" });
    expect(items(results)[0]?.reason).toContain(`server #${hand.id}`);
  });

  it("an instance that disappears is counted as absent and left in inventory", async () => {
    const cfg = await createConfig("sync-6");
    await svc.runSync(cfg.id, CTX, OPTS);

    routeState = { pages: [[asHetznerServer(FLEET[0]!)]] };
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.summary).toMatchObject({ totalInstances: 1, absent: 2, created: 0 });

    expect(await prisma.server.count({ where: { cloudProviderKey: { not: null }, deletedAt: null } })).toBe(3);
    expect(await prisma.server.count({ where: { cloudProviderKey: { not: null }, deletedAt: { not: null } } })).toBe(0);

    const results = await svc.listRunResults(run.runId, { limit: 50, outcome: "absent" });
    expect(items(results)).toHaveLength(2);
    expect(items(results)[0]?.reason).toMatch(/nothing was deleted/);
  });

  it("a provider outage fails the run and is visible on the config", async () => {
    const cfg = await createConfig("sync-7");
    routeState = { pages: [], failWith: { status: 503, body: { error: { message: "provider offline" } } } };
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/Provider returned 503|PROVIDER_ERROR|offline/);

    const runRow = await prisma.cloudSyncRun.findUniqueOrThrow({ where: { id: run.runId } });
    expect(runRow.status).toBe("failed");
    expect(runRow.finishedAt).not.toBeNull();
    expect((await svc.getConfig(cfg.id)).lastRunStatus).toBe("failed");
  });

  it("a corrupt sealed credential fails with a message that mentions the credential", async () => {
    const cfg = await createConfig("sync-8");
    await prisma.cloudSyncConfig.update({ where: { id: cfg.id }, data: { credentialEnc: "not-our-format" } });
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/credential/i);
    // Nothing leaked from the sealed-blob machinery, and no servers were made.
    expect(await prisma.server.count({ where: { cloudProviderKey: { not: null } } })).toBe(0);
  });

  it("two syncs of the same config do not run at once", async () => {
    const cfg = await createConfig("sync-9");
    // Stand in for another replica holding the lease (released() sets expiresAt=now,
    // so a live lease is one whose row has a future expiry).
    expect(await acquireJobLock(`cloud:sync:${cfg.id}`, 60_000, "someone-else")).toBe(true);
    await expect(svc.runSync(cfg.id, CTX, OPTS)).rejects.toThrow(/already running/i);
    expect(await prisma.server.count({ where: { cloudProviderKey: { not: null } } })).toBe(0);

    await prisma.schedulerLock.updateMany({
      where: { name: `cloud:sync:${cfg.id}` },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.status).toBe("succeeded");
    // The lease is handed back when the sync finishes.
    const live = await prisma.schedulerLock.count({
      where: { name: `cloud:sync:${cfg.id}`, expiresAt: { gt: new Date() } },
    });
    expect(live).toBe(0);
  });

  it("denormalises the last run onto the config and keeps paginated history", async () => {
    const cfg = await createConfig("sync-10");
    await svc.runSync(cfg.id, CTX, OPTS);
    const run2 = await svc.runSync(cfg.id, CTX, OPTS);

    const dto = await svc.getConfig(cfg.id);
    expect(dto.lastRunStatus).toBe("succeeded");
    expect(dto.lastRunAt).not.toBeNull();
    expect(dto.lastRunSummary).toMatchObject({ totalInstances: 3, created: 0, unchanged: 3 });

    const page1 = await svc.listRuns(1, undefined, cfg.id);
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBe(page1.items[0]!.id);
    // Descending id order: page 2 is the OLDER run.
    const page2 = await svc.listRuns(1, page1.nextCursor ?? undefined, cfg.id);
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).toBeLessThan(page1.items[0]!.id);
    expect((await svc.getRun(run2.runId)).unchanged).toBe(3);
    await expect(svc.getRun(999_999)).rejects.toThrow(/Cloud sync run/);
  });

  it("creates ONE provider lookup row, case-insensitively, and cannot orphan it", async () => {
    await createConfig("lc-a");
    await createConfig("lc-b", { cloudProviderName: "hetzner" });
    const providers = await prisma.cloudProvider.findMany({ where: { name: { equals: "hetzner", mode: "insensitive" } } });
    expect(providers).toHaveLength(1);

    await svc.runSync((await svc.listConfigs())[0]!.id, CTX, OPTS);
    // Restrict: deleting the lookup while synced servers point at it must fail.
    await expect(prisma.cloudProvider.delete({ where: { id: providers[0]!.id } })).rejects.toThrow();
  });

  it("deleting a config leaves the inventory it created in place", async () => {
    const cfg = await createConfig("sync-11");
    await svc.runSync(cfg.id, CTX, OPTS);
    const created = await prisma.server.count({ where: { cloudProviderKey: { not: null } } });
    expect(created).toBe(3);

    expect(await svc.deleteConfig(cfg.id, CTX)).toEqual({ deleted: true });
    expect(await prisma.server.count({ where: { cloudProviderKey: { not: null } } })).toBe(3);
    const audit = await prisma.auditLog.findFirst({ where: { action: "cloud_sync.config_delete", entityId: String(cfg.id) } });
    expect(audit?.afterJson).toBeNull();
    expect(audit?.beforeJson ?? "").toContain('"serversLeftInInventory":3');
    await expect(svc.getConfig(cfg.id)).rejects.toThrow(/Cloud sync config/);
  });

  it("refuses to change a config's provider dialect", async () => {
    const cfg = await createConfig("sync-12");
    await expect(svc.updateConfig(cfg.id, { provider: "digitalocean" }, CTX)).rejects.toThrow(/cannot be changed/i);
  });

  it("rejects a second config with the same name (case-insensitively)", async () => {
    await createConfig("Unique-Name");
    await expect(createConfig("unique-name")).rejects.toThrow(/already exists/i);
  });

  it("getAdapter only knows the dialects this build ships", () => {
    expect(getAdapter("ovh").requiredCredentialKeys).toEqual(["applicationKey", "applicationSecret", "consumerKey"]);
    expect(() => getAdapter("cloudflare")).toThrow(CloudApiError);
    expect(svc.SUPPORTED_PROVIDERS).toEqual(["hetzner", "digitalocean", "ovh", "aws", "gcp", "custom"]);
  });
});

maybe("custom cloud sync adapter (fake provider over TLS)", () => {
  /**
   * The `custom` dialect has no vendor to test against, so the fake provider IS
   * the vendor: a JSON endpoint whose shape is whatever the credential's
   * mapping says. These tests pin the contract the UI's fields promise: dot
   * paths, `{{token}}` auth templates, opt-in paging, and loud failure when
   * the mapping does not match the response. The fleet lives under
   * `result.servers` with every field renamed, so nothing works by accident.
   */
  const FLEET = [
    { uuid: "a1", label: "node-1", ips: ["198.51.100.1", "10.1.0.1"], status: "on", zone: "lp1", plan: ["small"] },
    { uuid: "a2", label: "node-2", ips: ["198.51.100.2", "10.1.0.2"], status: "off", zone: "lp1", plan: ["large"] },
  ];
  const FLEET_PAGE2 = [
    { uuid: "b1", label: "node-3", ips: [null, "10.1.0.3"], status: "on", zone: "lp2", plan: ["big"] },
  ];

  const routeState = {
    page2: false,
    requirePaging: false,
    repeatEachPage: false,
    // Serve `{ servers: [{ id, name }] }`, the shape the adapter assumes when
    // the operator describes no mapping at all.
    defaultShape: false,
  };
  const nodes: FakeHandler = (req) => {
    if (routeState.requirePaging && !req.query.has("page")) {
      return { status: 400, body: { message: "page is required" } };
    }
    if (routeState.defaultShape) {
      return { status: 200, body: { servers: [{ id: "a1", name: "node-1" }] } };
    }
    const page = Number(req.query.get("page") ?? "1");
    const body =
      page <= 1 || routeState.repeatEachPage
        ? FLEET
        : page === 2 && routeState.page2
          ? FLEET_PAGE2
          : [];
    return { status: 200, body: { result: { servers: body } } };
  };

  let custom: FakeCloud | undefined;

  beforeAll(async () => {
    custom = await startFakeCloud({ "/api/nodes": nodes });
  });
  afterAll(async () => {
    await custom?.close();
  });
  beforeEach(async () => {
    routeState.page2 = false;
    routeState.requirePaging = false;
    routeState.repeatEachPage = false;
    routeState.defaultShape = false;
    if (custom) custom.requests.length = 0;
    await prisma.cloudSyncResult.deleteMany({});
    await prisma.cloudSyncRun.deleteMany({});
    await prisma.server.deleteMany({ where: { cloudProviderKey: { not: null } } });
    await prisma.cloudSyncConfig.deleteMany({});
    await prisma.cloudProvider.deleteMany({ where: { name: { not: "Hetzner" } } });
    await prisma.schedulerLock.deleteMany({ where: { name: { startsWith: "cloud:sync:" } } });
  });

  /** The two-level `result.servers` shape with every field renamed. */
  const MAPPING: Record<string, string> = {
    token: "secret-token",
    authHeader: "X-Api-Key",
    authValue: "pre {{token}} post",
    itemsPath: "result.servers",
    idPath: "uuid",
    namePath: "label",
    publicIpPath: "ips.0",
    privateIpPath: "ips.1",
    statePath: "status",
    regionPath: "zone",
    typePath: "plan.0",
  };

  const customUrl = () => `${custom!.origin}/api/nodes`;

  async function runList(overrides: Record<string, string | null> = {}) {
    const cred: Record<string, string | null> = { ...MAPPING, url: customUrl(), ...overrides };
    return getAdapter("custom").listInstances(cred, undefined, { policy: fakeCloudPolicy() });
  }

  it("maps a hand-described response shape through dot paths", async () => {
    const instances = await runList();
    expect(instances.map((i) => i.instanceId)).toEqual(["a1", "a2"]);
    expect(instances[0]).toEqual({
      instanceId: "a1",
      name: "node-1",
      address: "198.51.100.1",
      region: "lp1",
      state: "on",
      instanceType: "small",
    });
    expect(custom!.requests[0]!.headers["x-api-key"]).toBe("pre secret-token post");
  });

  it("sends Bearer auth when no authHeader template is given", async () => {
    // Not paginated, and `servers` is the default itemsPath, so this is the
    // zero-mapping dialect: url + token only.
    routeState.defaultShape = true;
    try {
      await getAdapter("custom").listInstances(
        { url: customUrl(), token: "secret-token" },
        undefined,
        { policy: fakeCloudPolicy() }
      );
    } finally {
      routeState.defaultShape = false;
    }
    expect(custom!.requests[0]!.headers.authorization).toBe("Bearer secret-token");
  });

  it("pages only when asked to, and falls back to the private IP", async () => {
    routeState.page2 = true;
    routeState.requirePaging = true;
    const instances = await runList({ pageParam: "page", pageSize: "2" });
    expect(instances.map((i) => i.instanceId)).toEqual(["a1", "a2", "b1"]);
    expect(instances[2]!.address).toBe("10.1.0.3"); // ips.0 is null on page 2
    expect(custom!.requests.map((r) => r.query.get("page"))).toEqual(["1", "2"]);

    // Without a paging key the default is ONE request with no query adds at all.
    routeState.requirePaging = false;
    routeState.page2 = false;
    custom!.requests.length = 0;
    const single = await runList();
    expect(single).toHaveLength(2);
    expect(custom!.requests).toHaveLength(1);
    expect([...custom!.requests[0]!.query.keys()]).toEqual([]);
  });

  it("stops when the endpoint ignores paging and repeats ids", async () => {
    routeState.requirePaging = true;
    routeState.repeatEachPage = true;
    const instances = await runList({ pageParam: "page", pageSize: "2" });
    // Page 1 is full (2 of pageSize 2) so page 2 IS fetched; it repeats a1, so
    // the loop must stop there instead of cycling 50 identical pages.
    expect(instances.map((i) => i.instanceId)).toEqual(["a1", "a2"]);
    expect(custom!.requests).toHaveLength(2);
  });

  it("fails loudly when itemsPath finds no array", async () => {
    await expect(runList({ itemsPath: "result.nope" })).rejects.toThrow(/no array at "result\.nope"/);
  });

  // ── the custom config as a whole: write-time validation + a real sync ──────

  /** Minimal bag for config-level tests: only the mapping, no custom auth. */
  const SYNC_CREDENTIAL: Record<string, string> = {
    token: "secret-token",
    itemsPath: "result.servers",
    idPath: "uuid",
    namePath: "label",
    publicIpPath: "ips.0",
    privateIpPath: "ips.1",
    statePath: "status",
  };

  async function createCustomConfig(name: string, overrides: Record<string, unknown> = {}) {
    return svc.createConfig(
      {
        name,
        provider: "custom",
        // The endpoint arrives via the override, NOT the bag: the "url or
        // override, never both missing" rules and host naming are the point.
        endpointOverride: customUrl(),
        credential: SYNC_CREDENTIAL,
        ...overrides,
      },
      CTX
    );
  }

  it("rejects an insecure url and a malformed mapping before anything is sealed", async () => {
    await expect(
      svc.createConfig(
        { name: "c-http", provider: "custom", credential: { token: "t", url: "http://api.example.com/x" } },
        CTX
      )
    ).rejects.toThrow(/https/);
    await expect(
      svc.createConfig({ name: "c-nourl", provider: "custom", credential: { token: "t" } }, CTX)
    ).rejects.toThrow(/endpoint/);
    await expect(
      svc.createConfig(
        {
          name: "c-path",
          provider: "custom",
          credential: { token: "t", url: "https://api.example.com/x", itemsPath: "servers.." },
        },
        CTX
      )
    ).rejects.toThrow(/itemsPath/);
    await expect(
      svc.createConfig(
        {
          name: "c-headers",
          provider: "custom",
          credential: { token: "t", url: "https://api.example.com/x", headers: "not json" },
        },
        CTX
      )
    ).rejects.toThrow(/headers/);
  });

  it("runs an end-to-end sync, naming the CloudProvider row after the host", async () => {
    const cfg = await createCustomConfig("e2e");
    expect(cfg.maturity).toBe("beta");
    // No vendor for a custom dialect, so the lookup row takes the endpoint's
    // host — and only the override carries it, exercising the merged bag.
    const row = await prisma.cloudProvider.findFirst({ where: { id: cfg.cloudProviderId ?? -1 } });
    expect(row?.name).toBe(new URL(customUrl()).host);

    const run = await svc.runSync(cfg.id, CTX, OPTS);
    expect(run.status).toBe("succeeded");
    expect(run.summary).toMatchObject({ totalInstances: 2, created: 2 });
    const rows = await prisma.server.findMany({
      where: { cloudProviderKey: { not: null } },
      orderBy: { cloudProviderKey: "asc" },
    });
    expect(rows.map((r) => r.cloudProviderKey)).toEqual(["a1", "a2"]);
    expect(rows[0]!.ip).toBe("198.51.100.1");
    expect(custom!.requests[custom!.requests.length - 1]!.headers["authorization"]).toBe("Bearer secret-token");
  });

  it("validates a PATCH-replaced bag against the endpoint override it will keep", async () => {
    const cfg = await createCustomConfig("patch-me", { credential: { token: "t1" } as never });
    // The new bag has no `url`, but the stored override supplies one: legal.
    await expect(svc.updateConfig(cfg.id, { credential: { token: "t2" } }, CTX)).resolves.toMatchObject({
      id: cfg.id,
    });
    // Clearing the override in the SAME patch that omits `url` must fail.
    await expect(
      svc.updateConfig(cfg.id, { endpointOverride: null, credential: { token: "t3" } }, CTX)
    ).rejects.toThrow(/endpoint/);
  });
});

/** Unwrap the cursor list wrappers without repeating `!` everywhere. */
function items<T>(list: { items: T[] }): T[] {
  return list.items;
}
