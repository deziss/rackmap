import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { generateId } from "better-auth";
import { createRequire } from "node:module";

// better-auth does not export its crypto from the package root; setup.ts
// reaches the same file this way.
const _req = createRequire(import.meta.url);
const baDir = _req.resolve("better-auth").replace(/\/[^/]+$/, "");
const { hashPassword } = (await import(`file://${baDir}/crypto/password.mjs`)) as {
  hashPassword: (pw: string) => Promise<string>;
};

/**
 * T4-MSP cross-tenant ISOLATION. Written deliberately as leak attempts:
 * every test asks "can I reach a row that belongs to another tenant, either
 * through a route, through a POST body, or through a background job?" and
 * fails loudly if the answer is ever yes (or if the answer is "we can tell
 * the row EXISTS over there" via a distinguishable error).
 *
 * Actor model (matches how an MSP actually deploys):
 *  - adminCookie: a GLOBAL admin (instance staff). Must act INSIDE a tenant
 *    via the X-RackMap-Tenant header; without it, the default tenant wins.
 *  - rhoCookie / sigmaCookie: GLOBAL "editor" (verbs) holding UserTenantRole
 *    "admin" (tenancy) in exactly one tenant each. The tenant role never
 *    grants instance-wide verbs; the global role never grants other tenants.
 *
 * RHO/SIGMA/DISABLED use ids 3101-3103 to never collide with msp-core's
 * 3001-3002 (both files share one fork and one database).
 */

const RHO = { id: 3101, slug: "rho-iso" };
const SIGMA = { id: 3102, slug: "sigma-iso" };
const DIS = { id: 3103, slug: "disabled-iso" };
const ISO_IDS = [RHO.id, SIGMA.id, DIS.id];
const HEADER = "x-rackmap-tenant";

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { ensureDefaultTenant, invalidateMspFlagCache } = await import("../lib/tenant.js");
const { emitAlert } = await import("../services/alerting/emit.js");
const { insertRun } = await import("../services/runbook-run-factory.js");
const { loadCoverage, serverSpans, decideServerSuppression } = await import(
  "../services/maintenance/store.js"
);
const { resolveTargets, parseStoredSelector } = await import("../services/runbook-targets.js");

const app = await createApp();
const PW = "Iso-Test-123!";

async function seedEnterpriseLicense() {
  await prisma.systemLicense.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      key: "LIC-TEST-MSP-ENTERPRISE",
      tier: "enterprise",
      maxServers: -1,
      featuresJson: "{}",
      expiresAt: null,
    },
    update: {
      key: "LIC-TEST-MSP-ENTERPRISE",
      tier: "enterprise",
      maxServers: -1,
      featuresJson: "{}",
      expiresAt: null,
    },
  });
  invalidateMspFlagCache();
}

/** Create (or reset) a user with a GLOBAL role and return a session cookie. */
async function sessionCookieFor(opts: { email: string; name: string; role: string }): Promise<string> {
  let user = await prisma.user.findUnique({ where: { email: opts.email } });
  const hpw = await hashPassword(PW);
  if (!user) {
    const uid = generateId();
    const now = new Date();
    await prisma.$transaction([
      prisma.user.create({
        data: { id: uid, name: opts.name, email: opts.email, emailVerified: true, role: opts.role, createdAt: now, updatedAt: now },
      }),
      prisma.account.create({
        data: { id: generateId(), userId: uid, accountId: uid, providerId: "credential", password: hpw, createdAt: now, updatedAt: now },
      }),
    ]);
  } else {
    if (user.role !== opts.role) user = await prisma.user.update({ where: { id: user.id }, data: { role: opts.role } });
    await prisma.account.updateMany({ where: { userId: user.id, providerId: "credential" }, data: { password: hpw } });
  }
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: opts.email, password: PW }),
  });
  if (!res.ok) throw new Error(`sessionCookieFor(${opts.email}) failed: ${res.status}`);
  return (res.headers.get("set-cookie") ?? "")
    .split(",")
    .map((p) => p.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

let adminCookie = ""; // GLOBAL admin (instance staff)
let rhoCookie = ""; // global editor + tenant-admin in RHO only
let sigmaCookie = ""; // global editor + tenant-admin in SIGMA only
let rhoUserId = "";
let sigmaUserId = "";

const jf = (res: Response) => res.json() as Promise<any>;

async function api(cookie: string, path: string, init: RequestInit = {}, tenant?: string | number) {
  const headers: Record<string, string> = {
    Cookie: cookie,
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (tenant !== undefined) headers[HEADER] = String(tenant);
  return app.request(path, { ...init, headers });
}
const R = (path: string, init: RequestInit = {}) => api(rhoCookie, path, init, RHO.id);
const S = (path: string, init: RequestInit = {}) => api(sigmaCookie, path, init, SIGMA.id);
/** Global admin ACTING inside tenant `t`. */
const A = (path: string, init: RequestInit = {}, t: string | number = 1) => api(adminCookie, path, init, t);
/** No tenant header at all: with MSP on, the enabled default tenant wins. */
const NOHDR = (cookie: string, path: string, init: RequestInit = {}) => api(cookie, path, init);
const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const names = (items: any[], key = "name") => (items ?? []).map((x) => x?.[key]);
/** Tolerant list unwrap: routes use {items} except lookups (bare arrays). */
const itemsOf = (b: any) => (Array.isArray(b) ? b : (b?.items ?? []));

// ─── Fixtures ────────────────────────────────────────────────────────────────

const F: Record<string, any> = {};

async function cleanup() {
  // Null BMC FKs first (server -> credential relation), then children upward.
  await prisma.server.updateMany({ where: { bmcCredentialId: { not: null }, hostname: { startsWith: "iso-" } }, data: { bmcCredentialId: null } });
  await prisma.complianceViolation.deleteMany({ where: { OR: [{ policy: { tenantId: { in: ISO_IDS } } }, { server: { tenantId: { in: ISO_IDS } } }] } });
  await prisma.complianceCheckResult.deleteMany({ where: { OR: [{ policy: { tenantId: { in: ISO_IDS } } }, { server: { tenantId: { in: ISO_IDS } } }] } });
  await prisma.runbookHostResult.deleteMany({ where: { run: { tenantId: { in: ISO_IDS } } } });
  await prisma.runbookRun.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.runbook.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.alertDelivery.deleteMany({ where: { event: { tenantId: { in: ISO_IDS } } } });
  await prisma.alertEvent.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.alertChannel.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { name: { startsWith: "iso-" } }] } });
  await prisma.heartbeat.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { name: { startsWith: "iso-" } }] } });
  await prisma.statusPage.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { slug: { startsWith: "iso-" } }] } });
  await prisma.maintenanceWindow.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { name: { startsWith: "iso-" } }] } });
  await prisma.compliancePolicy.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.cloudSyncConfig.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.discoveryScan.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.bmcCredential.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { name: { startsWith: "iso-" } }] } });
  await prisma.server.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { hostname: { startsWith: "iso-" } }] } });
  await prisma.service.deleteMany({ where: { OR: [{ tenantId: { in: ISO_IDS } }, { serviceName: { startsWith: "iso-" } }] } });
  await prisma.rack.deleteMany({ where: { name: { startsWith: "iso-" } } });
  await prisma.location.deleteMany({ where: { name: { startsWith: "iso-" } } });
  await prisma.tag.deleteMany({ where: { name: { startsWith: "iso-" } } });
  await prisma.userTenantRole.deleteMany({ where: { tenantId: { in: ISO_IDS } } });
  await prisma.tenant.deleteMany({ where: { id: { in: ISO_IDS } } });
  await prisma.auditLog.deleteMany({
    where: {
      entity: "Tenant",
      entityId: { in: [String(RHO.id), String(SIGMA.id), String(DIS.id), RHO.slug, SIGMA.slug, DIS.slug, "999999", "nope-iso"] },
    },
  });
  await prisma.user.deleteMany({ where: { email: { startsWith: "iso-" } } });
}

async function seed() {
  await prisma.tenant.createMany({
    data: [
      { id: RHO.id, name: "Rho MSP", slug: RHO.slug },
      { id: SIGMA.id, name: "Sigma MSP", slug: SIGMA.slug },
      { id: DIS.id, name: "Disabled Co", slug: DIS.slug, enabled: false },
    ],
  });
  await prisma.userTenantRole.createMany({
    data: [
      { userId: rhoUserId, tenantId: RHO.id, role: "admin" },
      { userId: sigmaUserId, tenantId: SIGMA.id, role: "admin" },
    ],
  });

  const loc = await prisma.location.create({ data: { tenantId: RHO.id, name: "iso-loc-rho" } });
  const locS = await prisma.location.create({ data: { tenantId: SIGMA.id, name: "iso-loc-rho" } }); // per-tenant namespace
  const locD = await prisma.location.create({ data: { tenantId: 1, name: "iso-loc-default" } });
  F.rhoLoc = loc.id;
  F.sigmaLoc = locS.id;
  F.defaultLoc = locD.id;

  const rack = await prisma.rack.create({ data: { tenantId: RHO.id, name: "iso-rack-rho", locationId: loc.id } });
  const rackS = await prisma.rack.create({ data: { tenantId: SIGMA.id, name: "iso-rack-sigma", locationId: locS.id } });
  F.rhoRack = rack.id;
  F.sigmaRack = rackS.id;

  const mkSrv = (tenantId: number, hostname: string, ip: string, locationId: number) =>
    prisma.server.create({
      data: { tenantId, hostname, ip, username: "root", locationId, lastStatus: "up" },
    });
  const srvR = await mkSrv(RHO.id, "iso-rho-1.test", "10.31.1.1", loc.id);
  const srvS = await mkSrv(SIGMA.id, "iso-sigma-1.test", "10.31.2.1", locS.id);
  await mkSrv(1, "iso-default-1.test", "10.31.0.1", locD.id);
  F.rhoSrv = srvR.id;
  F.sigmaSrv = srvS.id;

  const svcS = await prisma.service.create({ data: { tenantId: SIGMA.id, serviceName: "iso-svc-sigma" } });
  await prisma.service.create({ data: { tenantId: RHO.id, serviceName: "iso-svc-rho" } });
  F.sigmaSvc = svcS.id;

  const tagR = await prisma.tag.create({ data: { name: "iso-rho-tag" } });
  const tagS = await prisma.tag.create({ data: { name: "iso-sigma-tag" } });
  await prisma.serverTag.create({ data: { serverId: srvR.id, tagId: tagR.id } });
  await prisma.serverTag.create({ data: { serverId: srvS.id, tagId: tagS.id } });
  F.rhoTag = tagR.id;
  F.sigmaTag = tagS.id;

  const bmcR = await prisma.bmcCredential.create({ data: { tenantId: RHO.id, name: "iso-bmc-rho", provider: "redfish", username: "admin" } });
  const bmcS = await prisma.bmcCredential.create({ data: { tenantId: SIGMA.id, name: "iso-bmc-sigma", provider: "redfish", username: "admin" } });
  F.rhoBmc = bmcR.id;
  F.sigmaBmc = bmcS.id;

  const hb = (tenantId: number, name: string, serverId: number) =>
    prisma.heartbeat.create({
      data: { tenantId, name, tokenHash: `iso-h-${name}`, tokenEnc: "v1.aa.bb.cc", tokenPrefix: "iso", kind: "period", periodSeconds: 60, serverId },
    });
  await hb(RHO.id, "iso-hb-rho", srvR.id);
  const hbS = await hb(SIGMA.id, "iso-hb-sigma", srvS.id);
  F.sigmaHb = hbS.id;

  const page = await prisma.statusPage.create({
    data: {
      tenantId: SIGMA.id,
      name: "iso-page-sigma",
      slug: "iso-page-sigma",
      visibility: "public",
      components: { create: [{ kind: "server", serverId: srvS.id, displayName: "Sigma Host" }] },
    },
  });
  await prisma.statusPage.create({ data: { tenantId: RHO.id, name: "iso-page-rho", slug: "iso-page-rho", visibility: "public" } });
  F.sigmaPage = page.id;

  const polR = await prisma.compliancePolicy.create({ data: { tenantId: RHO.id, name: "iso-ntp", checkKind: "ntp_synchronized", severity: "info", enabled: false } });
  const polS = await prisma.compliancePolicy.create({ data: { tenantId: SIGMA.id, name: "iso-ntp", checkKind: "ntp_synchronized", severity: "info", enabled: true } });
  F.rhoPol = polR.id;
  F.sigmaPol = polS.id;
  await prisma.complianceCheckResult.create({ data: { policyId: polR.id, serverId: srvR.id, status: "pass" } });
  await prisma.complianceCheckResult.create({ data: { policyId: polS.id, serverId: srvS.id, status: "fail" } });
  await prisma.complianceViolation.create({ data: { policyId: polS.id, serverId: srvS.id, fromStatus: "unknown" } });

  const rbR = await prisma.runbook.create({
    data: {
      tenantId: RHO.id, name: "iso-rb-twin", script: "echo rho", targetSelector: { serverIds: [srvR.id, srvS.id] },
      interpreter: "bash", runAs: "sshUser", timeoutSec: 60, concurrency: 1,
    },
  });
  const rbS = await prisma.runbook.create({
    data: {
      tenantId: SIGMA.id, name: "iso-rb-twin", script: "echo sigma", targetSelector: { serverIds: [srvR.id, srvS.id] },
      interpreter: "bash", runAs: "sshUser", timeoutSec: 60, concurrency: 1,
    },
  });
  F.rhoRb = rbR.id;
  F.sigmaRb = rbS.id;
  const runS = await prisma.runbookRun.create({
    data: {
      tenantId: SIGMA.id, runbookId: rbS.id, runbookVersion: 1, scriptSnapshot: "echo sigma",
      interpreter: "bash", runAs: "sshUser", timeoutSec: 60, concurrency: 1, status: "queued",
      targetServerIds: [srvS.id],
    },
  });
  F.sigmaRun = runS.id;

  const cfgR = await prisma.cloudSyncConfig.create({ data: { tenantId: RHO.id, name: "iso-cloud", provider: "hetzner" } });
  const cfgS = await prisma.cloudSyncConfig.create({ data: { tenantId: SIGMA.id, name: "iso-cloud", provider: "hetzner" } });
  F.rhoCfg = cfgR.id;
  F.sigmaCfg = cfgS.id;
  const cloudRun = await prisma.cloudSyncRun.create({ data: { configId: cfgS.id, status: "completed" } });
  F.sigmaCloudRun = cloudRun.id;

  const scanS = await prisma.discoveryScan.create({
    data: { tenantId: SIGMA.id, cidr: "10.31.99.0/30", ports: [22], status: "completed", finishedAt: new Date() },
  });
  const res1 = await prisma.discoveryResult.create({ data: { tenantId: SIGMA.id, scanId: scanS.id, address: "10.31.99.1", port: 22, reachable: true } });
  await prisma.discoveryResult.create({ data: { tenantId: SIGMA.id, scanId: scanS.id, address: "10.31.99.2", port: 22, reachable: true } });
  F.sigmaScan = scanS.id;
  F.sigmaRes1 = res1.id;

  const chEvents = ["server_down"];
  await prisma.alertChannel.createMany({
    data: [
      { tenantId: RHO.id, name: "iso-rho-ch", type: "webhook", events: chEvents, config: { url: "http://127.0.0.1:9/none" } },
      { tenantId: SIGMA.id, name: "iso-sigma-ch", type: "webhook", events: chEvents, config: { url: "http://127.0.0.1:9/none" } },
      { tenantId: 1, name: "iso-env-ch", type: "webhook", events: chEvents, managedBy: "env", envKey: "ISO_TEST_ENV", config: { url: "http://127.0.0.1:9/none" } },
      { tenantId: SIGMA.id, name: "iso-wild-ch", type: "webhook", events: ["*"], config: { url: "http://127.0.0.1:9/none" } },
    ],
  });

  F.sigmaCh = (await prisma.alertChannel.findFirst({ where: { name: "iso-sigma-ch" } }))?.id;

  // One-off SIGMA maintenance window, CURRENT, targeting sigma's TAG. Coverage
  // is built from OCCURRENCE targets (loadCoverage never reads window.targets),
  // so the occurrence gets its own target rows.
  const wStart = new Date(Date.now() - 10 * 60_000);
  const wEnd = new Date(Date.now() + 50 * 60_000);
  const winS = await prisma.maintenanceWindow.create({
    data: {
      tenantId: SIGMA.id, name: "iso-win-sigma", kind: "one_off", scope: "tag",
      startsAt: wStart, endsAt: wEnd, durationMinutes: 60, suppressAlerts: true,
      targets: { createMany: { data: [{ kind: "tag", targetId: tagS.id }] } },
    },
  });
  await prisma.maintenanceOccurrence.create({
    data: {
      windowId: winS.id, startsAt: wStart, endsAt: wEnd, scope: "tag", state: "open",
      targets: { createMany: { data: [{ kind: "tag", targetId: tagS.id }] } },
    },
  });
  F.sigmaWin = winS.id;
}

beforeAll(async () => {
  adminCookie = await loginAs(app, "admin");
  await seedEnterpriseLicense();
  await ensureDefaultTenant();
  await cleanup(); // wipe any residue BEFORE creating our users (cleanup deletes iso-* users)
  rhoCookie = await sessionCookieFor({ email: "iso-rho-user@msp.local", name: "Rho Admin", role: "editor" });
  sigmaCookie = await sessionCookieFor({ email: "iso-sigma-user@msp.local", name: "Sigma Admin", role: "editor" });
  rhoUserId = (await prisma.user.findUniqueOrThrow({ where: { email: "iso-rho-user@msp.local" } })).id;
  sigmaUserId = (await prisma.user.findUniqueOrThrow({ where: { email: "iso-sigma-user@msp.local" } })).id;
  await seed();
}, 90_000);

afterAll(async () => {
  await cleanup();
}, 60_000);

// ─── A. Tenant resolution is explicit; hostile headers fail closed ──────────

async function pollAudit(entityId: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await prisma.auditLog.findFirst({ where: { action: "tenant.forbidden", entity: "Tenant", entityId } });
    if (row) return row;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("tenant resolution is explicit and hostile-header safe", () => {
  it("rho tenant-admin cannot read SIGMA by header (403) and the attempt is audited", async () => {
    const res = await api(rhoCookie, "/api/v1/servers", {}, SIGMA.id);
    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(String(body?.error?.message ?? "")).toMatch(/tenant/i);
    const audit = await pollAudit(String(SIGMA.id));
    expect(audit).not.toBeNull();
    expect(String(audit!.afterJson ?? "")).toContain("/api/v1/servers");
  });

  it("slug header behaves exactly like id header (still 403, raw slug audited)", async () => {
    const res = await api(rhoCookie, "/api/v1/servers", {}, SIGMA.slug);
    expect(res.status).toBe(403);
    expect(await pollAudit(SIGMA.slug)).not.toBeNull();
  });

  it("query parameter ?tenant= is the same door as the header (403 for outsiders)", async () => {
    const res = await NOHDR(rhoCookie, `/api/v1/servers?tenant=${SIGMA.id}`);
    expect(res.status).toBe(403);
  });

  it("unknown tenant header is 403, never a silent fallback to someone's data", async () => {
    const res = await api(rhoCookie, "/api/v1/servers", {}, "999999");
    expect(res.status).toBe(403);
    expect(await pollAudit("999999")).not.toBeNull();
  });

  it("disabled tenant header is 403 even for a GLOBAL admin", async () => {
    const res = await A("/api/v1/servers", {}, DIS.id);
    expect(res.status).toBe(403);
  });

  it("own tenant resolves by id AND by slug", async () => {
    const byId = await R("/api/v1/servers");
    expect(byId.status).toBe(200);
    expect(names(itemsOf(await jf(byId)), "hostname")).toContain("iso-rho-1.test");
    const bySlug = await api(rhoCookie, "/api/v1/servers", {}, RHO.slug);
    expect(bySlug.status).toBe(200);
    expect(names(itemsOf(await jf(bySlug)), "hostname")).toContain("iso-rho-1.test");
  });

  it("switcher: rho user sees RHO (+default), never SIGMA nor the disabled tenant", async () => {
    const mine = itemsOf(await jf(await R("/api/v1/tenants/mine")));
    const ids = mine.map((t: any) => String(t.id));
    expect(ids).toContain(String(RHO.id));
    expect(ids).not.toContain(String(SIGMA.id));
    expect(ids).not.toContain(String(DIS.id));
  });

  it("global admin lists ALL tenants with per-tenant host usage", async () => {
    const rows = itemsOf(await jf(await api(adminCookie, "/api/v1/tenants")));
    const byId = new Map<string, any>(rows.map((t: any) => [t.id, t]));
    expect(byId.has(String(RHO.id))).toBe(true);
    expect(byId.has(String(SIGMA.id))).toBe(true);
    expect(byId.get(String(DIS.id))?.enabled).toBe(false);
    expect(byId.get(String(RHO.id))?.hostCount).toBeGreaterThanOrEqual(1);
  });

  it("no header: the enabled DEFAULT tenant is where everyone lands", async () => {
    const rhoPlain = await NOHDR(rhoCookie, "/api/v1/servers");
    const seen = names(itemsOf(await jf(rhoPlain)), "hostname");
    expect(seen).toContain("iso-default-1.test");
    expect(seen).not.toContain("iso-rho-1.test"); // its own tenant needs the header
    expect(seen).not.toContain("iso-sigma-1.test");
  });

  it("a row created with no header lands in the default tenant", async () => {
    const res = await NOHDR(sigmaCookie, "/api/v1/servers", json({ hostname: "iso-made-default.test", ip: "10.31.5.9", username: "root" }));
    expect(res.status).toBeLessThan(300);
    const row = await prisma.server.findFirst({ where: { hostname: "iso-made-default.test" } });
    expect(row?.tenantId).toBe(1);
  });
});

// ─── B. Row endpoints never answer across tenants (404, indistinguishable) ──

const PROBE_MATRIX: { label: string; path: () => string }[] = [
  { label: "GET /servers/:id", path: () => `/api/v1/servers/${F.sigmaSrv}` },
  { label: "GET /servers/:id/bmc", path: () => `/api/v1/servers/${F.sigmaSrv}/bmc` },
  { label: "GET /racks/:id", path: () => `/api/v1/racks/${F.sigmaRack}` },
  { label: "GET /services/:id", path: () => `/api/v1/services/${F.sigmaSvc}` },
  { label: "GET /lookups/locations/:id", path: () => `/api/v1/lookups/locations/${F.sigmaLoc}` },
  { label: "GET /alert-channels/:id", path: () => `/api/v1/alert-channels/${F.sigmaCh ?? 999999}` },
  { label: "GET /maintenance-windows/:id", path: () => `/api/v1/maintenance-windows/${F.sigmaWin}` },
  { label: "GET /runbooks/:id", path: () => `/api/v1/runbooks/${F.sigmaRb}` },
  { label: "GET /runbook-runs/:id", path: () => `/api/v1/runbook-runs/${F.sigmaRun}` },
  { label: "GET /discovery/scans/:id", path: () => `/api/v1/discovery/scans/${F.sigmaScan}` },
  { label: "GET /discovery/scans/:id/results", path: () => `/api/v1/discovery/scans/${F.sigmaScan}/results` },
  { label: "GET /cloud-sync/configs/:id", path: () => `/api/v1/cloud-sync/configs/${F.sigmaCfg}` },
  { label: "GET /cloud-sync/runs/:id", path: () => `/api/v1/cloud-sync/runs/${F.sigmaCloudRun}` },
  { label: "GET /compliance/policies/:id", path: () => `/api/v1/compliance/policies/${F.sigmaPol}` },
  { label: "GET /status-pages/:id", path: () => `/api/v1/status-pages/${F.sigmaPage}` },
  { label: "GET /bmc-credentials/:id", path: () => `/api/v1/bmc-credentials/${F.sigmaBmc}` },
  { label: "GET /heartbeats/:id", path: () => `/api/v1/heartbeats/${F.sigmaHb}` },
];

describe("row endpoints never answer across tenants", () => {
  it("sigma's alert channel is hidden from rho's channel list", async () => {
    const ch = itemsOf(await jf(await A("/api/v1/alert-channels", {}, RHO.id)));
    expect(names(ch)).toContain("iso-rho-ch");
    expect(names(ch)).not.toContain("iso-sigma-ch");
  });

  for (const m of PROBE_MATRIX) {
    it(`${m.label} while acting in RHO answers 404 for a SIGMA row`, async () => {
      const res = await A(m.path(), {}, RHO.id);
      expect(res.status).toBe(404);
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("json")) {
        const body = await res.json() as any;
        expect(body?.error?.code).toBe("NOT_FOUND");
      }
    });
  }

  it("member of RHO probing SIGMA rows gets the same 404 (not a 403 oracle)", async () => {
    const res = await R(`/api/v1/servers/${F.sigmaSrv}`);
    expect(res.status).toBe(404);
  });

  it("404 does not distinguish a foreign row from a nonexistent one", async () => {
    const foreign = await A(`/api/v1/servers/${F.sigmaSrv}`, {}, RHO.id);
    const ghost = await A("/api/v1/servers/9999999", {}, RHO.id);
    expect(foreign.status).toBe(ghost.status);
    const fb = await foreign.json() as any;
    const gb = await ghost.json() as any;
    expect(fb?.error?.code).toBe(gb?.error?.code);
    expect(fb?.error?.message).toBe(gb?.error?.message);
  });

  it("guard blocks SUB-path writes too: PATCH foreign location entry 404s and the row survives", async () => {
    const res = await R(`/api/v1/lookups/locations/${F.sigmaLoc}`, json({ name: "iso-stolen" }, "PATCH"));
    expect(res.status).toBe(404);
    const row = await prisma.location.findUnique({ where: { id: F.sigmaLoc } });
    expect(row?.name).toBe("iso-loc-rho");
  });

  it("DELETE foreign compliance policy is 404 and the policy still exists", async () => {
    const res = await A(`/api/v1/compliance/policies/${F.sigmaPol}`, { method: "DELETE" }, RHO.id);
    expect(res.status).toBe(404);
    expect(await prisma.compliancePolicy.findUnique({ where: { id: F.sigmaPol } })).not.toBeNull();
  });

  it("attempting SIGMA's runbook from RHO is 404 (guard), no run created", async () => {
    const before = await prisma.runbookRun.count({ where: { runbookId: F.sigmaRb } });
    const res = await A(`/api/v1/runbooks/${F.sigmaRb}/runs`, json({}), RHO.id);
    expect(res.status).toBe(404);
    const after = await prisma.runbookRun.count({ where: { runbookId: F.sigmaRb } });
    expect(after).toBe(before);
  });

  it("triggering SIGMA's cloud sync from RHO is 404, no run queued", async () => {
    const before = await prisma.cloudSyncRun.count({ where: { configId: F.sigmaCfg } });
    const res = await A(`/api/v1/cloud-sync/configs/${F.sigmaCfg}/sync`, json({}), RHO.id);
    expect(res.status).toBe(404);
    expect(await prisma.cloudSyncRun.count({ where: { configId: F.sigmaCfg } })).toBe(before);
  });

  it("scanning SIGMA's server for compliance while in RHO is 404", async () => {
    const res = await A(`/api/v1/compliance/scan/${F.sigmaSrv}`, json({}), RHO.id);
    expect(res.status).toBe(404);
  });

  it("revealing SIGMA's status-page token from RHO is 404", async () => {
    const res = await A(`/api/v1/status-pages/${F.sigmaPage}/reveal-token`, json({}), RHO.id);
    expect(res.status).toBe(404);
  });
});

// ─── C. Lists never carry the other tenant's rows ────────────────────────────

describe("lists are tenant-filtered", () => {
  it("servers list: each tenant sees only its own hosts", async () => {
    const rho = names(itemsOf(await jf(await R("/api/v1/servers"))), "hostname");
    const sigma = names(itemsOf(await jf(await S("/api/v1/servers"))), "hostname");
    expect(rho).toContain("iso-rho-1.test");
    expect(rho).not.toContain("iso-sigma-1.test");
    expect(sigma).toContain("iso-sigma-1.test");
    expect(sigma).not.toContain("iso-rho-1.test");
  });

  it("global admins see a tenant's servers only while ACTING in it", async () => {
    const inRho = names(itemsOf(await jf(await A("/api/v1/servers", {}, RHO.id))), "hostname");
    const inSigma = names(itemsOf(await jf(await A("/api/v1/servers", {}, SIGMA.id))), "hostname");
    const inDefault = names(itemsOf(await jf(await A("/api/v1/servers", {}, 1))), "hostname");
    expect(inRho).toEqual(expect.arrayContaining(["iso-rho-1.test"]));
    expect(inRho).not.toContain("iso-sigma-1.test");
    expect(inSigma).toContain("iso-sigma-1.test");
    expect(inSigma).not.toContain("iso-rho-1.test");
    expect(inDefault).toContain("iso-default-1.test");
    expect(inDefault).not.toContain("iso-rho-1.test");
    expect(inDefault).not.toContain("iso-sigma-1.test");
  });

  it("services, racks, heartbeats, status pages, windows, runbooks, policies all filter", async () => {
    const svcsR = names(itemsOf(await jf(await R("/api/v1/services"))), "serviceName");
    expect(svcsR).toContain("iso-svc-rho");
    expect(svcsR).not.toContain("iso-svc-sigma");

    const racksR = names(itemsOf(await jf(await R("/api/v1/racks"))));
    expect(racksR).toContain("iso-rack-rho");
    expect(racksR).not.toContain("iso-rack-sigma");

    const hbsR = names(itemsOf(await jf(await R("/api/v1/heartbeats"))));
    const hbsS = names(itemsOf(await jf(await S("/api/v1/heartbeats"))));
    expect(hbsR).toContain("iso-hb-rho");
    expect(hbsR).not.toContain("iso-hb-sigma");
    expect(hbsS).toContain("iso-hb-sigma");
    expect(hbsS).not.toContain("iso-hb-rho");

    const pagesR = names(itemsOf(await jf(await R("/api/v1/status-pages"))));
    expect(pagesR).toContain("iso-page-rho");
    expect(pagesR).not.toContain("iso-page-sigma");

    const winsR = names(itemsOf(await jf(await R("/api/v1/maintenance-windows"))));
    expect(winsR).not.toContain("iso-win-sigma");
    const winsS = names(itemsOf(await jf(await S("/api/v1/maintenance-windows"))));
    expect(winsS).toContain("iso-win-sigma");

    const rbsR = names(itemsOf(await jf(await R("/api/v1/runbooks"))));
    expect(rbsR).toContain("iso-rb-twin"); // RHO's twin is visible...
    const rbsS = names(itemsOf(await jf(await S("/api/v1/runbooks"))));
    expect(rbsS.length).toBeGreaterThanOrEqual(1);

    const polsR = itemsOf(await jf(await R("/api/v1/compliance/policies")));
    expect(polsR.length).toBe(1); // only RHO's own "iso-ntp", not SIGMA's same-named one
    expect(polsR[0].name).toBe("iso-ntp");
  });

  it("runbook RUNS list filters: sigma's run appears only in sigma", async () => {
    const rhoRuns = itemsOf(await jf(await R("/api/v1/runbook-runs")));
    const sigmaRuns = itemsOf(await jf(await S("/api/v1/runbook-runs")));
    expect(rhoRuns.map((r: any) => r?.runbookName)).not.toContain("iso-rb-twin-sigma-hidden");
    expect(rhoRuns.map((r: any) => r.id ?? r.runId)).not.toContain(F.sigmaRun);
    expect(sigmaRuns.map((r: any) => r.id ?? r.runId)).toContain(F.sigmaRun);
  });

  it("compliance results and violations never cross", async () => {
    const resultsR = itemsOf(await jf(await R("/api/v1/compliance/results")));
    const resultsS = itemsOf(await jf(await S("/api/v1/compliance/results")));
    expect(names(resultsR, "hostname")).toContain("iso-rho-1.test");
    expect(names(resultsR, "hostname")).not.toContain("iso-sigma-1.test");
    expect(names(resultsS, "hostname")).toContain("iso-sigma-1.test");
    expect(names(resultsS, "hostname")).not.toContain("iso-rho-1.test");
    expect(names(resultsS, "policyName")).toContain("iso-ntp");

    const violsR = itemsOf(await jf(await R("/api/v1/compliance/violations")));
    const violsS = itemsOf(await jf(await S("/api/v1/compliance/violations")));
    expect(violsR.length).toBe(0);
    expect(names(violsS, "hostname")).toContain("iso-sigma-1.test");
  });

  it("fleet score scores only the acting tenant's hosts and policies", async () => {
    const score = await jf(await S("/api/v1/compliance/score"));
    expect(names(score?.hosts ?? [], "hostname")).toContain("iso-sigma-1.test");
    expect(names(score?.hosts ?? [], "hostname")).not.toContain("iso-rho-1.test");
    expect(names(score?.policies ?? [])).toContain("iso-ntp");
  });

  it("alert events list is tenant-filtered", async () => {
    const ev = await emitAlert({
      type: "server_down", severity: "critical", title: "iso alert sigma",
      summary: "isolation probe", serverId: F.sigmaSrv, dedupKey: "iso-evt-1",
    } as any);
    const evId = Number(ev.eventId);
    const listS = itemsOf(await jf(await A("/api/v1/alert-events", {}, SIGMA.id)));
    const listR = itemsOf(await jf(await A("/api/v1/alert-events", {}, RHO.id)));
    expect(listS.map((e: any) => Number(e.id))).toContain(evId);
    expect(listR.map((e: any) => Number(e.id))).not.toContain(evId);
    const row = await prisma.alertEvent.findUnique({ where: { id: evId } });
    expect(row?.tenantId).toBe(SIGMA.id);
  });

  it("JSON export leaks the acting tenant's inventory only", async () => {
    const inRho = await (await A("/api/v1/servers/export.json", {}, RHO.id)).text();
    expect(inRho).toContain("iso-rho-1.test");
    expect(inRho).not.toContain("iso-sigma-1.test");
    expect(inRho).not.toContain("iso-default-1.test");
    const inDefault = await (await A("/api/v1/servers/export.json", {}, 1)).text();
    expect(inDefault).toContain("iso-default-1.test");
    expect(inDefault).not.toContain("iso-rho-1.test");
  });

  it("cloud config list shows each tenant its own identically-named config", async () => {
    const r = itemsOf(await jf(await A("/api/v1/cloud-sync/configs", {}, RHO.id)));
    const s = itemsOf(await jf(await A("/api/v1/cloud-sync/configs", {}, SIGMA.id)));
    expect(names(r)).toContain("iso-cloud");
    expect(names(s)).toContain("iso-cloud");
    expect(r.every((c: any) => c.id !== F.sigmaCfg)).toBe(true);
    expect(s.every((c: any) => c.id !== F.rhoCfg)).toBe(true);
  });

  it("discovery scan list filters by tenant", async () => {
    const s = itemsOf(await jf(await A("/api/v1/discovery/scans", {}, SIGMA.id)));
    const r = itemsOf(await jf(await A("/api/v1/discovery/scans", {}, RHO.id)));
    expect(s.map((x: any) => x.id)).toContain(F.sigmaScan);
    expect(r.map((x: any) => x.id)).not.toContain(F.sigmaScan);
  });
});

// ─── D. POST/PATCH bodies may only reference rows of the active tenant ──────

describe("request bodies reject foreign-tenant references", () => {
  it("creating a server on SIGMA's rack/location from RHO is refused", async () => {
    const badRack = await A("/api/v1/servers", json({ hostname: "iso-leak-a.test", ip: "10.31.7.1", username: "root", rackId: F.sigmaRack }), RHO.id);
    expect(badRack.status).toBe(400);
    const badLoc = await A("/api/v1/servers", json({ hostname: "iso-leak-b.test", ip: "10.31.7.2", username: "root", locationId: F.sigmaLoc }), RHO.id);
    expect(badLoc.status).toBe(400);
    expect(await prisma.server.findFirst({ where: { hostname: "iso-leak-a.test" } })).toBeNull();
    expect(await prisma.server.findFirst({ where: { hostname: "iso-leak-b.test" } })).toBeNull();
  });

  it("PATCHing a RHO server onto SIGMA's location is refused; in-tenant moves pass", async () => {
    const bad = await A(`/api/v1/servers/${F.rhoSrv}`, json({ locationId: F.sigmaLoc }, "PATCH"), RHO.id);
    expect(bad.status).toBe(400);
    const keep = await prisma.server.findUnique({ where: { id: F.rhoSrv } });
    expect(keep?.locationId).toBe(F.rhoLoc);
    const otherLoc = await prisma.location.create({ data: { tenantId: RHO.id, name: "iso-loc-rho-2" } });
    const ok = await A(`/api/v1/servers/${F.rhoSrv}`, json({ locationId: otherLoc.id }, "PATCH"), RHO.id);
    expect(ok.status).toBe(200);
    // Even moving an UNRACKED server across tenants must fail (placementTouched fix):
    await prisma.server.update({ where: { id: F.rhoSrv }, data: { rackId: null } });
    const badNoRack = await A(`/api/v1/servers/${F.rhoSrv}`, json({ locationId: F.sigmaLoc }, "PATCH"), RHO.id);
    expect(badNoRack.status).toBe(400);
  });

  it("BMC attach with a foreign credential is refused; own credential works", async () => {
    const bad = await A(`/api/v1/servers/${F.rhoSrv}/bmc`, json({ bmcAddress: "10.31.9.9", bmcCredentialId: F.sigmaBmc }, "PATCH"), RHO.id);
    expect(bad.status).toBe(400);
    const good = await A(`/api/v1/servers/${F.rhoSrv}/bmc`, json({ bmcAddress: "10.31.9.9", bmcCredentialId: F.rhoBmc }, "PATCH"), RHO.id);
    expect(good.status).toBeLessThan(300);
    await A(`/api/v1/servers/${F.rhoSrv}/bmc`, json({ bmcAddress: null, bmcCredentialId: null }, "PATCH"), RHO.id);
  });

  it("status page cannot show another tenant's host as a component", async () => {
    const res = await A(
      "/api/v1/status-pages",
      json({
        name: "iso-leak-page", slug: "iso-leak-page", visibility: "public",
        components: [{ kind: "server", serverId: F.sigmaSrv, displayName: "stolen" }],
      }),
      RHO.id,
    );
    expect(res.status).toBe(400);
    expect(await prisma.statusPage.findUnique({ where: { slug: "iso-leak-page" } })).toBeNull();
  });

  it("heartbeat cannot attach to a foreign server", async () => {
    const res = await R(
      "/api/v1/heartbeats",
      json({ name: "iso-hb-leak", kind: "period", periodSeconds: 60, graceSeconds: 300, serverId: F.sigmaSrv, notifyOnLate: false }),
    );
    expect(res.status).toBe(400);
    expect(await prisma.heartbeat.findFirst({ where: { name: "iso-hb-leak" } })).toBeNull();
  });

  it("maintenance window in RHO cannot target SIGMA's server", async () => {
    const start = new Date(Date.now() + 60_000).toISOString();
    const end = new Date(Date.now() + 3_600_000).toISOString();
    const res = await A(
      "/api/v1/maintenance-windows",
      json({ name: "iso-win-leak", kind: "one_off", startsAt: start, endsAt: end, scope: "server", targets: [{ kind: "server", targetId: F.sigmaSrv }], suppressAlerts: true }),
      RHO.id,
    );
    expect(res.status).toBe(400);
    expect(await prisma.maintenanceWindow.findFirst({ where: { name: "iso-win-leak" } })).toBeNull();
  });

  it("promoting SIGMA's discovery result from RHO creates nothing (skipped, audited by absence)", async () => {
    const res = await A("/api/v1/discovery/results/promote", json({ resultIds: [F.sigmaRes1], username: "root" }), RHO.id);
    expect(res.status).toBeLessThan(300);
    const body = await jf(res);
    expect(body.created ?? []).toHaveLength(0);
    expect((body.skipped ?? [])[0]?.reason).toMatch(/not found/i);
    const row = await prisma.discoveryResult.findUnique({ where: { id: F.sigmaRes1 } });
    expect(row?.promotionState).toBe("new");
    expect(await prisma.server.findFirst({ where: { ip: "10.31.99.1" } })).toBeNull();
  });

  it("ignoring SIGMA's discovery result from RHO is a 404 no-op", async () => {
    const res = await A("/api/v1/discovery/results/ignore", json({ resultIds: [F.sigmaRes1] }), RHO.id);
    expect(res.status).toBe(404);
    expect(await prisma.discoveryIgnored.count()).toBe(0);
  });

  it("bulk preview in RHO never lists SIGMA's hosts", async () => {
    const res = await R(
      "/api/v1/bulk/preview",
      json({ selection: { serverIds: [F.rhoSrv, F.sigmaSrv], tagIds: [], environments: [], locationIds: [], excludeServerIds: [] } }),
    );
    expect(res.status).toBe(200);
    const sel = (await jf(res)).selection;
    expect(sel.hostnames).toContain("iso-rho-1.test");
    expect(sel.hostnames).not.toContain("iso-sigma-1.test");
    expect(sel.serverIds).not.toContain(F.sigmaSrv);
  });
});

// ─── E. Per-tenant namespaces and twins ──────────────────────────────────────

describe("tenant-scoped namespaces hold twins apart", () => {
  it("the same hostname may exist in two tenants and stays separate", async () => {
    const a = await A("/api/v1/servers", json({ hostname: "iso-twin.test", ip: "10.31.8.1", username: "root" }), RHO.id);
    const b = await A("/api/v1/servers", json({ hostname: "iso-twin.test", ip: "10.31.8.2", username: "root" }), SIGMA.id);
    expect(a.status).toBeLessThan(300);
    expect(b.status).toBeLessThan(300);
    const rows = await prisma.server.findMany({ where: { hostname: "iso-twin.test" } });
    expect(rows.map((r) => r.tenantId).sort()).toEqual([RHO.id, SIGMA.id]);
  });

  it("lookup (location) names are a per-tenant namespace", async () => {
    const a = await R("/api/v1/lookups/locations", json({ name: "iso-mirror" }));
    const b = await S("/api/v1/lookups/locations", json({ name: "iso-mirror" }));
    expect(a.status).toBeLessThan(300);
    expect(b.status).toBeLessThan(300);
    const rhoLocs = await jf(await R("/api/v1/lookups/locations")); // bare array
    expect(rhoLocs.filter((l: any) => l.name === "iso-mirror")).toHaveLength(1);
  });

  it("identically named policy, runbook and cloud config coexist per tenant", async () => {
    const pr = await A("/api/v1/compliance/policies", json({ name: "iso-dup-policy", check: { kind: "ntp_synchronized" }, scope: "all", scopeValues: [], severity: "info", enabled: false }), RHO.id);
    const ps = await A("/api/v1/compliance/policies", json({ name: "iso-dup-policy", check: { kind: "ntp_synchronized" }, scope: "all", scopeValues: [], severity: "info", enabled: false }), SIGMA.id);
    expect(pr.status).toBeLessThan(300);
    expect(ps.status).toBeLessThan(300);
    expect((await jf(await R("/api/v1/compliance/policies"))).items.filter((p: any) => p.name === "iso-dup-policy")).toHaveLength(1);
    // Runbook twin already seeded ("iso-rb-twin" in both tenants); cloud twin
    // "iso-cloud" too — both visible exactly once inside their own tenant.
    expect(names(itemsOf(await jf(await R("/api/v1/runbooks"))))).toContain("iso-rb-twin");
    expect(names(itemsOf(await jf(await A("/api/v1/cloud-sync/configs", {}, SIGMA.id))))).toContain("iso-cloud");
  });
});

// ─── F. Background semantics: jobs created out-of-band stay in-tenant ───────

describe("background semantics never cross tenants", () => {
  it("an alert for SIGMA's host reaches SIGMA channels + env channels, never RHO's", async () => {
    const ev = await emitAlert({
      type: "server_down", severity: "critical", title: "iso dispatch probe",
      summary: "isolation probe", serverId: F.sigmaSrv, dedupKey: "iso-evt-2",
    } as any);
    const evId = Number(ev.eventId);
    const deliveries = await prisma.alertDelivery.findMany({
      where: { eventId: evId },
      select: { status: true, channel: { select: { name: true, tenantId: true } } },
    });
    const chNames = deliveries.map((d) => d.channel.name);
    expect(chNames).toContain("iso-sigma-ch");
    expect(chNames).toContain("iso-env-ch"); // instance-wide env-managed channel (default tenant) is allowed
    expect(chNames).not.toContain("iso-rho-ch"); // never another client's pager
    expect(chNames).not.toContain("iso-wild-ch"); // wildcard does not match an event type
    const event = await prisma.alertEvent.findUnique({ where: { id: evId } });
    expect(event?.tenantId).toBe(SIGMA.id);
    await prisma.alertDelivery.deleteMany({ where: { eventId: evId } });
    await prisma.webhookDelivery.deleteMany({ where: { alertEventId: evId } });
    await prisma.alertEvent.deleteMany({ where: { id: evId } });
  });

  it("insertRun stamps the RUNBOOK's tenant onto run and host rows", async () => {
    const runbook = await prisma.runbook.findUniqueOrThrow({ where: { id: F.sigmaRb } });
    const srv = await prisma.server.findUniqueOrThrow({ where: { id: F.sigmaSrv } });
    const runId = await insertRun({
      runbook,
      servers: [{ id: srv.id, hostname: srv.hostname }],
      defs: [],
      values: {},
      triggeredBy: "user",
      requestedById: null,
      status: "queued",
      dryRun: false,
    } as any);
    const run = await prisma.runbookRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.tenantId).toBe(SIGMA.id);
    await prisma.runbookHostResult.deleteMany({ where: { runId } });
    await prisma.runbookRun.deleteMany({ where: { id: runId } });
  });

  it("scheduled runbook targets resolve inside the runbook's tenant only", async () => {
    const sel = parseStoredSelector({ serverIds: [F.rhoSrv, F.sigmaSrv] });
    const scoped = await resolveTargets(sel, { tenantId: SIGMA.id });
    expect(scoped.servers.map((s) => s.id)).toEqual([F.sigmaSrv]);
    const unscoped = await resolveTargets(sel, {}); // flag-off shape keeps legacy behaviour
    expect(unscoped.servers.map((s) => s.id).sort()).toEqual([F.rhoSrv, F.sigmaSrv].sort());
  });

  it("maintenance coverage: SIGMA's tag window silences SIGMA hosts only", async () => {
    const now = new Date();
    const cov = await loadCoverage(now, { force: true });
    expect(serverSpans(cov, F.sigmaSrv, now).length).toBeGreaterThan(0);
    expect(serverSpans(cov, F.rhoSrv, now)).toHaveLength(0);
    expect(decideServerSuppression(cov, F.sigmaSrv, now).suppressed).toBe(true);
    expect(decideServerSuppression(cov, F.rhoSrv, now).suppressed).toBe(false);
  });
});
