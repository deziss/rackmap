import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { generateId } from "better-auth";
import { createRequire } from "node:module";
import { env } from "../env.js";

/**
 * T4-MSP guard COVERAGE (the brief's "test that iterates the route table to
 * prove coverage of the scoped set").
 *
 * app.ts mounts one `scopedRowGuard` per `/:id` pattern (detail AND every
 * sub-path). Middleware that is never exercised proves nothing; a mount that
 * silently disappears proves negative things. This file therefore:
 *
 *  1. PARSES the mount table out of the real app.ts source (no snapshot to
 *     drift) and asserts every mount has a live probe here, every `:id`
 *     mount has its `/*` sibling, and every guard defined is mounted.
 *  2. Probes every guarded entity through a REAL route with the attacker
 *     scoped to another tenant: the answer must be the seam's 404 — and the
 *     SAME request against the attacker's own row must NOT be 404 (the 404
 *     comes from the guard deciding, not from a route missing).
 *  3. Pins the two fallback behaviours of the seam: a non-existent id falls
 *     through to the route's own RBAC (pre-tenancy 403-before-404 order),
 *     and anonymous callers still get 401 from the guard.
 */

const _req = createRequire(import.meta.url);
const baDir = _req.resolve("better-auth").replace(/\/[^/]+$/, "");
const { hashPassword } = (await import(`file://${baDir}/crypto/password.mjs`)) as {
  hashPassword: (pw: string) => Promise<string>;
};

const T1 = { id: 3121, slug: "cov-tenant-one" };
const T2 = { id: 3122, slug: "cov-tenant-two" };
const COV_IDS = [T1.id, T2.id];
const HEADER = "x-rackmap-tenant";
/** Id that belongs to no one; must always fall THROUGH the guard. */
const GONE = 999_999;

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { ensureDefaultTenant, invalidateMspFlagCache } = await import("../lib/tenant.js");

const app = await createApp();
const PW = "Cov-Test-123!";

async function seedEnterpriseLicense() {
  await prisma.systemLicense.upsert({
    where: { id: 1 },
    create: { id: 1, key: "LIC-TEST-MSP-COV", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
    update: { key: "LIC-TEST-MSP-COV", tier: "enterprise", maxServers: -1, featuresJson: "{}", expiresAt: null },
  });
  invalidateMspFlagCache();
}

async function sessionCookieFor(email: string, name: string, role: string): Promise<string> {
  const hpw = await hashPassword(PW);
  const uid = generateId();
  const now = new Date();
  await prisma.$transaction([
    prisma.user.create({ data: { id: uid, name, email, emailVerified: true, role, createdAt: now, updatedAt: now } }),
    prisma.account.create({ data: { id: generateId(), userId: uid, accountId: uid, providerId: "credential", password: hpw, createdAt: now, updatedAt: now } }),
  ]);
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!res.ok) throw new Error(`sessionCookieFor(${email}) failed: ${res.status}`);
  return (res.headers.get("set-cookie") ?? "").split(",").map((p) => p.split(";")[0]?.trim() ?? "").filter(Boolean).join("; ");
}

let oneCookie = ""; // global editor, tenant-admin of T1 only (the attacker)
let viewerCookie = "";

const F: Record<string, number> = {}; // T1-owned fixture ids
const G: Record<string, number> = {}; // T2-owned (victim) ids

async function cleanup() {
  await prisma.server.updateMany({ where: { bmcCredentialId: { not: null }, hostname: { startsWith: "g2-" } }, data: { bmcCredentialId: null } });
  await prisma.complianceViolation.deleteMany({ where: { policy: { tenantId: { in: COV_IDS } } } });
  await prisma.complianceCheckResult.deleteMany({ where: { policy: { tenantId: { in: COV_IDS } } } });
  await prisma.runbookHostResult.deleteMany({ where: { run: { tenantId: { in: COV_IDS } } } });
  await prisma.runbookRun.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.rotationPolicy.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.runbook.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.alertDelivery.deleteMany({ where: { event: { tenantId: { in: COV_IDS } } } });
  await prisma.alertEvent.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.alertChannel.deleteMany({ where: { name: { startsWith: "g2-" } } });
  await prisma.heartbeat.deleteMany({ where: { name: { startsWith: "g2-" } } });
  await prisma.statusPage.deleteMany({ where: { slug: { startsWith: "g2-" } } });
  await prisma.maintenanceWindow.deleteMany({ where: { name: { startsWith: "g2-" } } });
  await prisma.compliancePolicy.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.cloudSyncRun.deleteMany({ where: { config: { tenantId: { in: COV_IDS } } } });
  await prisma.cloudSyncConfig.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.discoveryResult.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.discoveryScan.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.bmcCredential.deleteMany({ where: { name: { startsWith: "g2-" } } });
  await prisma.serverTag.deleteMany({ where: { server: { tenantId: { in: COV_IDS } } } });
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "g2-" } } });
  await prisma.service.deleteMany({ where: { serviceName: { startsWith: "g2-" } } });
  await prisma.rack.deleteMany({ where: { name: { startsWith: "g2-" } } });
  await prisma.location.deleteMany({ where: { name: { startsWith: "g2-" } } });
  await prisma.userTenantRole.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.tenant.deleteMany({ where: { id: { in: COV_IDS } } });
  await prisma.auditLog.deleteMany({ where: { tenantId: { in: COV_IDS } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "g2-" } } });
}

/** Build the same family of rows in both tenants; ids land in F (T1) / G (T2). */
async function seedPair(tenantId: number, bag: Record<string, number>, tag: string) {
  const loc = await prisma.location.create({ data: { tenantId, name: `g2-loc-${tag}` } });
  const rack = await prisma.rack.create({ data: { tenantId, name: `g2-rack-${tag}`, locationId: loc.id } });
  const srv = await prisma.server.create({
    data: { tenantId, hostname: `g2-srv-${tag}.test`, ip: `10.32.${tenantId - 3120}.1`, username: "root", locationId: loc.id },
  });
  const bmc = await prisma.bmcCredential.create({ data: { tenantId, name: `g2-bmc-${tag}`, provider: "redfish", username: "admin" } });
  await prisma.server.update({ where: { id: srv.id }, data: { bmcCredentialId: bmc.id } });
  const svc = await prisma.service.create({ data: { tenantId, serviceName: `g2-svc-${tag}` } });
  const hb = await prisma.heartbeat.create({
    data: { tenantId, name: `g2-hb-${tag}`, tokenHash: `g2-${tag}`, tokenEnc: "v1.aa.bb.cc", tokenPrefix: "g2", kind: "period", periodSeconds: 60, serverId: srv.id },
  });
  const ch = await prisma.alertChannel.create({
    data: { tenantId, name: `g2-ch-${tag}`, type: "webhook", events: ["server_down"], config: { url: "http://127.0.0.1:9/none" } },
  });
  const win = await prisma.maintenanceWindow.create({
    data: { tenantId, name: `g2-win-${tag}`, kind: "one_off", scope: "server", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000), durationMinutes: 60, suppressAlerts: true, targets: { createMany: { data: [{ kind: "server", targetId: srv.id }] } } },
  });
  const rb = await prisma.runbook.create({
    data: { tenantId, name: `g2-rb-${tag}`, script: "echo hi", targetSelector: { serverIds: [srv.id] }, interpreter: "bash", runAs: "sshUser", timeoutSec: 30, concurrency: 1 },
  });
  const run = await prisma.runbookRun.create({
    data: { tenantId, runbookId: rb.id, runbookVersion: 1, scriptSnapshot: "echo hi", interpreter: "bash", runAs: "sshUser", timeoutSec: 30, concurrency: 1, status: "queued", targetServerIds: [srv.id] },
  });
  const scan = await prisma.discoveryScan.create({ data: { tenantId, cidr: "10.32.99.0/30", ports: [22], status: "completed", finishedAt: new Date() } });
  await prisma.discoveryResult.create({ data: { tenantId, scanId: scan.id, address: "10.32.99.1", port: 22, reachable: true } });
  const cfg = await prisma.cloudSyncConfig.create({ data: { tenantId, name: `g2-cloud-${tag}`, provider: "hetzner" } });
  const pol = await prisma.compliancePolicy.create({ data: { tenantId, name: `g2-pol-${tag}`, checkKind: "ntp_synchronized", severity: "info", enabled: false } });
  const page = await prisma.statusPage.create({
    data: { tenantId, name: `g2-page-${tag}`, slug: `g2-page-${tag}`, visibility: "public", components: { create: [{ kind: "server", serverId: srv.id, displayName: "Host" }] } },
  });
  // Rotation policy on the host: its routes reach SSH and can change the host's
  // login password, so cross-tenant access here is credential-grade.
  const rot = await prisma.rotationPolicy.create({
    data: { tenantId, serverId: srv.id, policyType: "deploy_keypair", scheduleCron: "0 3 * * *", timezone: "UTC", enabled: false },
  });
  Object.assign(bag, {
    loc: loc.id, rack: rack.id, srv: srv.id, bmc: bmc.id, svc: svc.id, hb: hb.id,
    ch: ch.id, win: win.id, rb: rb.id, run: run.id, scan: scan.id, cfg: cfg.id, pol: pol.id, page: page.id, rot: rot.id,
  });
}

beforeAll(async () => {
  await seedEnterpriseLicense();
  await ensureDefaultTenant();
  await cleanup();
  oneCookie = await sessionCookieFor("g2-one@msp.local", "Tenant One", "editor");
  const twoUserId = await (async () => {
    const uid = generateId();
    const now = new Date();
    const email = "g2-two@msp.local";
    const hpw = await hashPassword(PW);
    await prisma.$transaction([
      prisma.user.create({ data: { id: uid, name: "Tenant Two", email, emailVerified: true, role: "editor", createdAt: now, updatedAt: now } }),
      prisma.account.create({ data: { id: generateId(), userId: uid, accountId: uid, providerId: "credential", password: hpw, createdAt: now, updatedAt: now } }),
    ]);
    return uid;
  })();
  viewerCookie = await loginAs(app, "viewer");
  await prisma.tenant.createMany({ data: [{ id: T1.id, name: "Cov One", slug: T1.slug }, { id: T2.id, name: "Cov Two", slug: T2.slug }] });
  const oneUserId = (await prisma.user.findUniqueOrThrow({ where: { email: "g2-one@msp.local" } })).id;
  await prisma.userTenantRole.createMany({
    data: [
      { userId: oneUserId, tenantId: T1.id, role: "admin" },
      { userId: twoUserId, tenantId: T2.id, role: "admin" },
    ],
  });
  await seedPair(T1.id, F, "one");
  await seedPair(T2.id, G, "two");
  // The /files probe would otherwise answer filesOff()'s 404 and be
  // indistinguishable from the guard's 404. The seam under test is tenancy, and
  // the guard runs before the feature switch either way.
  env.FILES_ENABLED = true;
}, 120_000);

afterAll(async () => {
  await cleanup();
}, 60_000);

// ─── 1. The mount table itself ───────────────────────────────────────────────

/** Parse the REAL mount table out of app.ts — not a hand-kept copy. */
function parseMounts(): { pattern: string; guard: string }[] {
  const src = readFileSync(fileURLToPath(new URL("../app.ts", import.meta.url)), "utf8");
  const out: { pattern: string; guard: string }[] = [];
  for (const m of src.matchAll(/app\.use\("(\/api\/v1\/[^"]+)",\s*mspGuard\.(\w+)\)/g)) out.push({ pattern: m[1]!, guard: m[2]! });
  return out;
}
function parseGuardKeys(): string[] {
  const src = readFileSync(fileURLToPath(new URL("../app.ts", import.meta.url)), "utf8");
  const block = src.slice(src.indexOf("const mspGuard = {"), src.indexOf("app.use(\"/api/v1/servers/:id/*\", mspGuard"));
  return [...block.matchAll(/(\w+):\s*scopedRowGuard\(/g)].map((m) => m[1]!);
}

const MOUNTS = parseMounts();

/** Every guard key in COVERAGE's entries below must be one app.ts defines,
 *  and every guard key app.ts defines must be exercised by COVERAGE. */
type Probe = [method: string, pathTpl: string];
const COVERAGE: { guard: string; entity: string; cross: Probe; own: Probe }[] = [
  { guard: "server", entity: "server", cross: ["GET", `/api/v1/servers/@G.srv}`], own: ["GET", `/api/v1/servers/@F.srv}`] },
  { guard: "server", entity: "server", cross: ["PATCH", `/api/v1/servers/@G.srv}`], own: ["PATCH", `/api/v1/servers/@F.srv}`] },
  { guard: "rack", entity: "rack", cross: ["GET", `/api/v1/racks/@G.rack}`], own: ["GET", `/api/v1/racks/@F.rack}`] },
  { guard: "rack", entity: "rack (sub-path)", cross: ["GET", `/api/v1/racks/@G.rack}/elevation`], own: ["GET", `/api/v1/racks/@F.rack}/elevation`] },
  { guard: "service", entity: "service", cross: ["GET", `/api/v1/services/@G.svc}`], own: ["GET", `/api/v1/services/@F.svc}`] },
  { guard: "location", entity: "location", cross: ["PATCH", `/api/v1/lookups/locations/@G.loc}`], own: ["PATCH", `/api/v1/lookups/locations/@F.loc}`] },
  { guard: "alertChannel", entity: "alert channel", cross: ["GET", `/api/v1/alert-channels/@G.ch}`], own: ["GET", `/api/v1/alert-channels/@F.ch}`] },
  { guard: "window", entity: "maintenance window", cross: ["GET", `/api/v1/maintenance-windows/@G.win}`], own: ["GET", `/api/v1/maintenance-windows/@F.win}`] },
  { guard: "window", entity: "window occurrences (sub-path)", cross: ["GET", `/api/v1/maintenance-windows/@G.win}/occurrences`], own: ["GET", `/api/v1/maintenance-windows/@F.win}/occurrences`] },
  { guard: "runbook", entity: "runbook", cross: ["GET", `/api/v1/runbooks/@G.rb}`], own: ["GET", `/api/v1/runbooks/@F.rb}`] },
  { guard: "runbook", entity: "runbook runs (sub-path)", cross: ["POST", `/api/v1/runbooks/@G.rb}/runs`], own: ["POST", `/api/v1/runbooks/@F.rb}/runs`] },
  { guard: "runbookRun", entity: "runbook run cancel (guard-level :id/*)", cross: ["POST", `/api/v1/runbook-runs/@G.run}/cancel`], own: ["POST", `/api/v1/runbook-runs/@F.run}/cancel`] },
  { guard: "scan", entity: "discovery scan", cross: ["GET", `/api/v1/discovery/scans/@G.scan}`], own: ["GET", `/api/v1/discovery/scans/@F.scan}`] },
  { guard: "scan", entity: "scan results (sub-path)", cross: ["GET", `/api/v1/discovery/scans/@G.scan}/results`], own: ["GET", `/api/v1/discovery/scans/@F.scan}/results`] },
  { guard: "config", entity: "cloud sync config", cross: ["GET", `/api/v1/cloud-sync/configs/@G.cfg}`], own: ["GET", `/api/v1/cloud-sync/configs/@F.cfg}`] },
  { guard: "policy", entity: "compliance policy", cross: ["PUT", `/api/v1/compliance/policies/@G.pol}`], own: ["PUT", `/api/v1/compliance/policies/@F.pol}`] },
  { guard: "statusPage", entity: "status page", cross: ["GET", `/api/v1/status-pages/@G.page}`], own: ["GET", `/api/v1/status-pages/@F.page}`] },
  { guard: "statusPage", entity: "status page view (sub-path)", cross: ["GET", `/api/v1/status-pages/@G.page}/view`], own: ["GET", `/api/v1/status-pages/@F.page}/view`] },
  { guard: "statusPage", entity: "status page token (sub-path)", cross: ["POST", `/api/v1/status-pages/@G.page}/reveal-token`], own: ["POST", `/api/v1/status-pages/@F.page}/reveal-token`] },
  { guard: "bmcCredential", entity: "BMC credential", cross: ["DELETE", `/api/v1/bmc-credentials/@G.bmc}`], own: ["DELETE", `/api/v1/bmc-credentials/@F.bmc}`] },
  { guard: "heartbeat", entity: "heartbeat", cross: ["GET", `/api/v1/heartbeats/@G.hb}`], own: ["GET", `/api/v1/heartbeats/@F.hb}`] },
  { guard: "heartbeat", entity: "heartbeat pause (sub-path)", cross: ["POST", `/api/v1/heartbeats/@G.hb}/pause`], own: ["POST", `/api/v1/heartbeats/@F.hb}/pause`] },
  { guard: "serverId", entity: "compliance scan by server", cross: ["POST", `/api/v1/compliance/scan/@G.srv}`], own: ["POST", `/api/v1/compliance/scan/@F.srv}`] },
  { guard: "rotationPolicy", entity: "rotation policy", cross: ["GET", `/api/v1/rotation/policies/@G.rot}`], own: ["GET", `/api/v1/rotation/policies/@F.rot}`] },
  { guard: "rotationPolicy", entity: "rotation run (sub-path)", cross: ["POST", `/api/v1/rotation/policies/@G.rot}/run`], own: ["POST", `/api/v1/rotation/policies/@F.rot}/run`] },
  // The route that changes the LOG IN PASSWORD on a host: without this guard a
  // tenant's `rotation:rotate` holder could target another tenant's server.
  { guard: "rotationServer", entity: "host password rotation", cross: ["POST", `/api/v1/rotation/servers/@G.srv}/password`], own: ["POST", `/api/v1/rotation/servers/@F.srv}/password`] },
];

/** Resolve `@F.key` / `@G.key` placeholders at CALL time (fixtures are built
 *  in beforeAll, after collection froze this table). */
const R_ = (tpl: string) =>
  tpl.replace(/@([FG])\.(\w+)\}/g, (_m, bag: string, k: string) => String((bag === "F" ? F : G)[k]));

const api = (cookie: string, path: string, init: RequestInit, tenant?: number) =>
  app.request(path, {
    ...init,
    headers: {
      Cookie: cookie,
      ...(init?.headers as Record<string, string> | undefined),
      ...(tenant !== undefined ? { [HEADER]: String(tenant) } : {}),
    },
  });
const asOne = (method: string, path: string, body?: unknown) =>
  api(oneCookie, path, {
    method,
    ...(body !== undefined || method === "PATCH" || method === "PUT" || method === "POST"
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? (method === "PATCH" || method === "PUT" ? {} : undefined)) }
      : {}),
  }, T1.id);

describe("1. the mspGuard mount table in app.ts is consistent", () => {
  it("mounts parse from app.ts", () => {
    expect(MOUNTS.length).toBeGreaterThanOrEqual(29);
    expect(new Set(MOUNTS.map((m) => m.guard)).size).toBe(parseGuardKeys().length);
  });

  it("every :id resource mount has its :id/* sibling (sub-paths can never escape the guard)", () => {
    const patterns = new Set(MOUNTS.map((m) => m.pattern));
    for (const { pattern } of MOUNTS) {
      if (pattern.endsWith("/*")) {
        expect(patterns.has(pattern.slice(0, -2)), `detail mount for ${pattern}`).toBeTruthy();
      } else if (pattern.endsWith("/:id")) {
        // A bare resource-detail mount without its sub-path sibling would
        // leave every sub-route (elevation, runs, cancel ...) unguarded.
        // Terminal action mounts like /compliance/scan/:serverId have no
        // sub-routes and are exempt.
        expect(patterns.has(`${pattern}/*`), `sub-path mount for ${pattern}`).toBeTruthy();
      }
    }
  });

  it("this suite's probes cover EVERY guard key app.ts mounts", () => {
    const covered = new Set(COVERAGE.map((c) => c.guard));
    for (const key of parseGuardKeys()) expect(covered.has(key), `guard "${key}" never exercised`).toBe(true);
    const mounted = new Set(MOUNTS.map((m) => m.guard));
    for (const key of covered) expect(mounted.has(key), `coverage probes unmounted guard "${key}"`).toBe(true);
  });
});

describe("2. every guard answers the seam's 404 for a foreign row — through routes that really exist", () => {
  // it.each over the COVERAGE table keeps every (guard, route) pair visible
  // as its own case: when a mount regresses, the failing name says which.
  it.each(COVERAGE)("$entity: foreign row probe -> guard 404", async (probe) => {
    const path = R_(probe.cross[1]);
    const res = await asOne(probe.cross[0], path);
    expect(res.status, path).toBe(404);
    const body = (await res.json()) as any;
    expect(body?.error?.code).toBe("NOT_FOUND");
  });

  it.each(COVERAGE)("$entity: own-row probe must not 404 (guard decides, not a missing route)", async (probe) => {
    const path = R_(probe.own[1]);
    const res = await asOne(probe.own[0], path);
    // RBAC may still refuse (editor), but that is 403/400/200/... — never the
    // seam's 404. If this ever 404s, either the mount broke or the route moved.
    expect(res.status, path).not.toBe(404);
  });
});

/**
 * `/api/v1/files/servers/:id/sftp-setup` needs its own test rather than a
 * COVERAGE row: with no `ServerSftpAccess` row seeded, the OWN-row probe also
 * 404s (the route's "SFTP access" notFound), so `not.toBe(404)` can never hold,
 * and provisioning a real account would run a root script over SSH. What is
 * provable cheaply is the discriminator that matters — WHICH 404 answers. The
 * guard's says "Server"; the route's, only reachable once tenancy passed, says
 * "SFTP access". If the mount were removed, the foreign probe would answer like
 * the own-row probe and this fails.
 */
describe("2b. files/servers/:id/sftp-setup is guarded by the server row", () => {
  it("foreign host -> the guard's Server 404, not the route's own 404", async () => {
    env.FILES_ENABLED = true;
    const res = await asOne("GET", `/api/v1/files/servers/${G.srv}/sftp-setup`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as any)?.error?.message).toMatch(/Server/);
  });

  it("own host -> reaches the route, which 404s for SFTP access instead", async () => {
    env.FILES_ENABLED = true;
    const res = await asOne("GET", `/api/v1/files/servers/${F.srv}/sftp-setup`);
    expect(((await res.json()) as any)?.error?.message).toMatch(/SFTP access/);
  });
});

describe("3. fall-through and fail-closed edges of the mount", () => {
  it("nonexistent id falls through to the route's own RBAC (403 before any 404)", async () => {
    // The viewer may read servers but never delete. Pre-tenancy, a DELETE on
    // a missing id answered 403 (permission first); tenancy must not turn
    // that into 404, or permission checks become inferable from ids.
    const res = await api(viewerCookie, `/api/v1/servers/${GONE}`, { method: "DELETE" }, T1.id);
    expect(res.status).toBe(403);
  });

  it("guard runs before the routes: anonymous caller is 401 even on foreign rows", async () => {
    const res = await app.request(`/api/v1/racks/${G.rack}`, { headers: { [HEADER]: String(T1.id) } });
    expect(res.status).toBe(401);
  });

  it("flag-off restores the pre-tenancy answer for a foreign row", async () => {
    // Flip the licence off: the same cross-tenant GET must NOT be guarded
    // (tenant rows are just rows again; the route's own behaviour answers).
    await prisma.systemLicense.update({ where: { id: 1 }, data: { featuresJson: JSON.stringify({ msp: false }) } });
    invalidateMspFlagCache();
    try {
      const res = await asOne("GET", `/api/v1/heartbeats/${G.hb}`);
      expect(res.status, "flag-off must not guard").not.toBe(404);
    } finally {
      await prisma.systemLicense.update({ where: { id: 1 }, data: { featuresJson: "{}" } });
      invalidateMspFlagCache();
    }
  });

  it("mutations resolved inside a tenant stamp that tenant onto their audit rows", async () => {
    const res = await asOne("POST", "/api/v1/services", { serviceName: "g2-audited-svc" });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as any;
    const deadline = Date.now() + 3000;
    let row: any = null;
    while (Date.now() < deadline && !row) {
      row = await prisma.auditLog.findFirst({
        where: { entity: "service", entityId: String(body.id), action: "service.create" },
        orderBy: { id: "desc" },
      });
      if (!row) await new Promise((r) => setTimeout(r, 50));
    }
    expect(row, "audit row for the created service").toBeTruthy();
    expect(row.tenantId).toBe(T1.id);
  });
});
