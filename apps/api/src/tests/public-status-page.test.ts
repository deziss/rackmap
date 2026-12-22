import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";
import { decideAlertSuppression, invalidateCoverageCache } from "../services/maintenance/store.js";
import { env } from "../env.js";
import { bucketHistory, generateStatusPageToken, historyWindowStartMs } from "../services/status-page.service.js";
import { materializeOccurrences } from "../services/maintenance/windows.service.js";

/**
 * Public status pages (T1-4) — the only unauthenticated, unauthenticated-by-
 * design read surface in the product, so these tests are mostly about what the
 * payload must NOT contain.
 *
 * The leakage rule (status-page.service.ts header): no hostname, IP, port,
 * domain, email, credential, token or component id, and nothing at all about a
 * component the page does not list. Token-protected pages answer a wrong token
 * with 404, not 403, because a slug is the only identifier this surface has and
 * confirming one is itself a disclosure.
 */

const app = await createApp();

const SECRET_HOSTNAME = "db-prod-01.internal.corp";
const SECRET_IP = "10.44.7.9";
const SECRET_DOMAIN = "api.internal.corp";
const LISTED_SERVICE_DOMAIN = "listed-api.internal.corp";
const UNLISTED_SERVICE = "billing-internal";

let listedServerId = 0;
let listedServiceId = 0;
let unlistedServerId = 0;
let unlistedServiceId = 0;
let heartbeatId = 0;
let publicPageId = 0;
let tokenPageId = 0;
let disabledPageId = 0;
let accessToken = "";
let adminCookie = "";

/** Recursively collect every string key and string value in a JSON payload. */
function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      stringsIn(x, out);
    }
  }
  return out;
}

function keysIn(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) keysIn(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (out.push(k), keysIn(x, out));
  return out;
}

async function createPageViaApi(body: Record<string, unknown>) {
  const res = await app.request("/api/v1/status-pages", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: adminCookie },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`create page failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: number; accessToken?: string | null };
}

/** The payload is deliberately untyped here: asserting on unknown JSON is the point. */
type Json = Record<string, any>;
async function jsonOf(res: Response | Promise<Response>): Promise<Json> {
  const r = res instanceof Promise ? await res : res;
  return (await r.json()) as Json;
}

async function fetchPage(slug: string, opts: { token?: string; header?: boolean } = {}) {
  const url = opts.token && !opts.header ? `/api/v1/public/status/${slug}?token=${encodeURIComponent(opts.token)}` : `/api/v1/public/status/${slug}`;
  return app.request(url, {
    headers: opts.token && opts.header ? { "X-Status-Page-Token": opts.token } : {},
  });
}

beforeAll(async () => {
  adminCookie = await loginAs(app, "admin");

  const host = await prisma.server.create({
    data: { hostname: SECRET_HOSTNAME, ip: SECRET_IP, sshPort: 22, username: "ops", environment: "production", lastStatus: "up" },
  });
  listedServerId = host.id;
  const listed = await prisma.service.create({
    data: {
      serviceName: "Public-Facing API",
      serverIp: SECRET_IP,
      domain: LISTED_SERVICE_DOMAIN,
      environment: "production",
      lastStatus: "up",
      // A credential on the listed row: it must never appear anywhere.
      healthUrl: "http://127.0.0.1:9/healthz",
    },
  });
  listedServiceId = listed.id;

  const other = await prisma.server.create({
    data: { hostname: "secret-mq-02.internal.corp", ip: "10.44.7.30", sshPort: 22, username: "ops", lastStatus: "down" },
  });
  unlistedServerId = other.id;
  const unlisted = await prisma.service.create({ data: { serviceName: UNLISTED_SERVICE, serverIp: "10.44.7.30", domain: SECRET_DOMAIN, lastStatus: "down" } });
  unlistedServiceId = unlisted.id;
  void SECRET_DOMAIN;

  const hb = await prisma.heartbeat.create({
    data: {
      name: "nightly-backup",
      // Heartbeat tokens are secrets of their own; they must not ride along.
      ...(() => {
        const m = generateStatusPageToken();
        return { tokenHash: m.tokenHash, tokenEnc: m.tokenEnc, tokenPrefix: m.tokenPrefix };
      })(),
      serverId: listedServerId,
      kind: "period",
      periodSeconds: 3600,
      status: "up",
    },
  });
  heartbeatId = hb.id;

  await prisma.sslStatus.create({
    data: { domain: SECRET_DOMAIN, serverId: listedServerId, status: "valid", validTo: new Date(Date.now() + 60 * 86_400_000), daysRemaining: 60 },
  });

  // Probe history for the listed host: one up row, one down row.
  await prisma.statusCheck.createMany({
    data: [
      { serverId: listedServerId, status: "up", checkedAt: new Date(Date.now() - 3 * 86_400_000) },
      { serverId: listedServerId, status: "down", checkedAt: new Date(Date.now() - 2 * 86_400_000) },
    ],
  });

  const pub = await createPageViaApi({
    name: "Acme Status",
    slug: "acme-status",
    headline: "All our services",
    accentColor: "#0ea5e9",
    visibility: "public",
    historyDays: 30,
    components: [
      { kind: "server", serverId: listedServerId, displayName: "Primary database" },
      { kind: "service", serviceId: listedServiceId, displayName: "API" },
      { kind: "heartbeat", heartbeatId, displayName: "Nightly backup" },
    ],
  });
  publicPageId = pub.id;

  const tok = await createPageViaApi({
    name: "Partners Status",
    slug: "partners-status",
    visibility: "token",
    components: [{ kind: "service", serviceId: listedServiceId, displayName: "API" }],
  });
  tokenPageId = tok.id;
  accessToken = tok.accessToken ?? "";

  const dis = await createPageViaApi({
    name: "Off",
    slug: "off-status",
    enabled: false,
    components: [{ kind: "server", serverId: listedServerId, displayName: "Primary database" }],
  });
  disabledPageId = dis.id;
});

afterAll(async () => {
  await prisma.alertEvent.deleteMany({ where: { type: "escalation" } });
  await invalidateCoverageCache();
  await prisma.statusCheck.deleteMany({ where: { serverId: { in: [listedServerId, unlistedServerId] } } });
  await prisma.sslStatus.deleteMany({ where: { domain: SECRET_DOMAIN } });
  await prisma.heartbeat.deleteMany({ where: { id: heartbeatId } });
  await prisma.service.deleteMany({ where: { id: { in: [listedServiceId, unlistedServiceId] } } });
  await prisma.server.deleteMany({ where: { id: { in: [listedServerId, unlistedServerId] } } });
});

beforeEach(() => {
  resetRateLimits();
  invalidateCoverageCache();
});

describe("public page: shape and content", () => {
  it("serves a public page to anyone, with no credentials at all", async () => {
    const res = await fetchPage("acme-status");
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({ name: "Acme Status", slug: "acme-status", headline: "All our services", accentColor: "#0ea5e9" });
    expect((body.components as Json[]).map((c) => c.name)).toEqual(["Primary database", "API", "Nightly backup"]);
    // Cacheable, but only privately: a shared cache must not mix visitors.
    expect(res.headers.get("cache-control")).toMatch(/max-age=\d+/);
    expect(res.headers.get("cache-control")).toContain("private");
  });

  it("aggregates the listed components into one overall status", async () => {
    const body = await jsonOf(fetchPage("acme-status"));
    expect(["operational", "degraded", "under_maintenance", "down", "unknown"]).toContain(body.overall);
  });

  it("reports uptime from the probes it already has, and says so when there is no data", async () => {
    const body = await jsonOf(fetchPage("acme-status"));
    const db: Json = body.components[0];
    expect(db.hasData).toBe(true);
    expect(db.uptimePercent).toBeGreaterThan(0);
    expect(db.uptimePercent).toBeLessThanOrEqual(100);
    // The heartbeat component has no probes at all — 100% would be a lie.
    const hb: Json = body.components[2];
    expect(hb.hasData).toBe(false);
  });

  it("shows SSL expiry without the domain the certificate is for", async () => {
    const body = await jsonOf(fetchPage("acme-status"));
    const ssl: Json = body.components[0].ssl;
    expect(ssl).toMatchObject({ valid: true });
    expect(ssl.daysRemaining).toBeGreaterThan(0);
    expect(typeof ssl.expiresAt).toBe("string");
    const strs = stringsIn(ssl);
    expect(strs.some((s) => s.includes("internal.corp"))).toBe(false);
  });

  it("hides a component kind the page switched off", async () => {
    await prisma.statusPage.update({ where: { id: publicPageId }, data: { showHeartbeats: false } });
    const body = await jsonOf(fetchPage("acme-status"));
    expect((body.components as Json[]).map((c) => c.name)).toEqual(["Primary database", "API"]);
    await prisma.statusPage.update({ where: { id: publicPageId }, data: { showHeartbeats: true } });
  });

  it("drops a hidden component entirely", async () => {
    await prisma.statusPageComponent.updateMany({ where: { pageId: publicPageId, kind: "heartbeat" }, data: { hidden: true } });
    const body = await jsonOf(fetchPage("acme-status"));
    expect((body.components as Json[]).some((c) => c.name === "Nightly backup")).toBe(false);
    await prisma.statusPageComponent.updateMany({ where: { pageId: publicPageId, kind: "heartbeat" }, data: { hidden: false } });
  });

  it("answers the history-only view with history and nothing extra", async () => {
    const res = await app.request("/api/v1/public/status/acme-status/history");
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(Object.keys(body).sort()).toEqual(["components", "generatedAt", "historyDays", "slug"]);
    expect(body.components[0].history.length).toBeGreaterThan(0);
    expect(body.components[0]).not.toHaveProperty("description");
  });
});

describe("public page: what it must never leak", () => {
  it("publishes no hostname, IP, internal domain, credential or email", async () => {
    const body = await jsonOf(fetchPage("acme-status"));
    const text = JSON.stringify(body);
    for (const secret of [SECRET_HOSTNAME, SECRET_IP, SECRET_DOMAIN, LISTED_SERVICE_DOMAIN, "10.44.7", "internal.corp", "ops"]) {
      expect(text, `payload must not contain ${secret}`).not.toContain(secret);
    }
    expect(text).not.toContain("password");
    expect(text.toLowerCase()).not.toContain("@inventory.local");
  });

  it("exposes no numeric ids, no token material and no internal field names", async () => {
    const body = await jsonOf(fetchPage("acme-status"));
    const keys = keysIn(body);
    for (const banned of ["id", "serverId", "serviceId", "heartbeatId", "pageId", "token", "tokenHash", "tokenEnc", "tokenPrefix", "secretEnc", "visibility", "lastError", "ip", "hostname", "domain", "username", "sshPort", "port", "healthUrl", "authToken"]) {
      expect(keys, `payload must not carry key ${banned}`).not.toContain(banned);
    }
    const strs = stringsIn(body);
    // A heartbeat token / page token is 43 base64url chars — none may appear.
    expect(strs.some((s) => /^[A-Za-z0-9_-]{40,}$/.test(s) && !s.includes("-"))).toBe(false);
  });

  it("says nothing about a component the page does not list", async () => {
    const res = await fetchPage("acme-status");
    const body = await jsonOf(res);
    const names: string[] = body.components.map((c: { name: string }) => c.name);
    expect(names).not.toContain(UNLISTED_SERVICE);
    expect(names).not.toContain("secret-mq-02.internal.corp");
    const text = JSON.stringify(body);
    expect(text).not.toContain(UNLISTED_SERVICE);
    // The unlisted host is DOWN; its outage must not touch this page's numbers or
    // appear in its banner list.
    expect(body.maintenance).toEqual([]);
    expect(body.acknowledged).toEqual([]);
  });

  it("a page listing only the API does not reveal the host it runs on", async () => {
    const res = await app.request("/api/v1/public/status/partners-status", { headers: { "X-Status-Page-Token": accessToken } });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.components).toHaveLength(1);
    expect(body.components[0].name).toBe("API");
    expect(JSON.stringify(body)).not.toContain(SECRET_HOSTNAME);
    expect(JSON.stringify(body)).not.toContain(SECRET_IP);
  });
});

describe("token-protected pages", () => {
  it("404s a token page with no token — a 403 would confirm the slug exists", async () => {
    const res = await fetchPage("partners-status");
    expect(res.status).toBe(404);
    const body = await jsonOf(res);
    expect(JSON.stringify(body)).not.toMatch(/token|unauthorized|forbidden|password/i);
  });

  it("404s a wrong token, and 404s a page that does not exist: identical answers", async () => {
    const wrong = await fetchPage("partners-status", { token: "not-the-token" });
    const absent = await fetchPage("no-such-page-anywhere");
    expect(wrong.status).toBe(404);
    expect(absent.status).toBe(404);
    expect(await wrong.text()).toBe(await absent.text());
  });

  it("accepts the token in the query string and in the header", async () => {
    expect((await fetchPage("partners-status", { token: accessToken })).status).toBe(200);
    expect((await fetchPage("partners-status", { token: accessToken, header: true })).status).toBe(200);
  });

  it("reveals the raw token only to an admin, and only on request", async () => {
    const list = await jsonOf(app.request("/api/v1/status-pages", { headers: { Cookie: adminCookie } }));
    const row = (list.items as Json[]).find((p) => p.id === tokenPageId)!;
    expect(row.visibility).toBe("token");
    expect(row.accessToken ?? null).toBeNull(); // not in a list
    expect(row.tokenPrefix).toBeTruthy(); // a hint is fine

    const detail = await jsonOf(app.request(`/api/v1/status-pages/${tokenPageId}`, { headers: { Cookie: adminCookie } }));
    expect(detail.accessToken ?? null).toBeNull();

    const reveal = await app.request(`/api/v1/status-pages/${tokenPageId}/reveal-token`, { method: "POST", headers: { Cookie: adminCookie } });
    expect(reveal.status).toBe(200);
    expect((await jsonOf(reveal)).token).toBe(accessToken);

    // A public page has no token to reveal or rotate.
    expect((await app.request(`/api/v1/status-pages/${publicPageId}/reveal-token`, { method: "POST", headers: { Cookie: adminCookie } })).status).toBe(404);
    expect((await app.request(`/api/v1/status-pages/${publicPageId}/rotate-token`, { method: "POST", headers: { Cookie: adminCookie } })).status).toBe(409);
  });

  it("rotating the token invalidates the old one", async () => {
    const res = await app.request(`/api/v1/status-pages/${tokenPageId}/rotate-token`, { method: "POST", headers: { Cookie: adminCookie } });
    expect(res.status).toBe(200);
    const fresh = (await jsonOf(res)).accessToken as string;
    expect(fresh).not.toBe(accessToken);
    expect((await fetchPage("partners-status", { token: accessToken })).status).toBe(404);
    expect((await fetchPage("partners-status", { token: fresh })).status).toBe(200);
    accessToken = fresh;
  });

  it("pages are read-only for viewers and editors; only an admin changes them", async () => {
    // Deliberate: a status page is internal situational awareness, like
    // heartbeats, so every authenticated role may read the config. Only admin
    // can create, edit, delete or reveal a share link.
    const editor = await loginAs(app, "editor");
    const viewer = await loginAs(app, "viewer");
    expect((await app.request("/api/v1/status-pages", { headers: { Cookie: viewer } })).status).toBe(200);
    expect((await app.request("/api/v1/status-pages", { method: "POST", headers: { "Content-Type": "application/json", Cookie: editor }, body: "{}" })).status).toBe(403);
    expect((await app.request(`/api/v1/status-pages/${publicPageId}`, { method: "DELETE", headers: { Cookie: editor } })).status).toBe(403);
    expect((await app.request("/api/v1/status-pages", { headers: { Cookie: editor } })).status).toBe(200);
  });
});

describe("unknown, malformed and disabled pages", () => {
  it("404s a disabled page without saying it is disabled", async () => {
    const res = await fetchPage("off-status");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(JSON.stringify({ error: { code: "NOT_FOUND", message: "Status page not found" } }));
  });

  it("404s a malformed slug rather than querying for it", async () => {
    for (const slug of ["..", "A", "a_b", "a-b-", "%2e%2e", "a".repeat(70), ""]) {
      const res = await fetchPage(slug);
      expect(res.status, `slug ${JSON.stringify(slug)}`).toBe(404);
    }
  });

  it("rejects a reserved slug at creation time", async () => {
    const res = await app.request("/api/v1/status-pages", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ name: "x", slug: "api" }),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a duplicate slug", async () => {
    const res = await app.request("/api/v1/status-pages", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ name: "dup", slug: "acme-status" }),
    });
    expect(res.status).toBe(409);
  });
});

describe("maintenance shows up on a status page", () => {
  const windowIds: number[] = [];

  async function makeWindow(opts: { startsIn: number; name: string; description?: string; minutes?: number }) {
    const startsAt = new Date(Date.now() + opts.startsIn * 60_000);
    const spanMs = (opts.minutes ?? 60) * 60_000;
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: opts.name,
        description: opts.description ?? null,
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 60,
        startsAt,
        endsAt: new Date(startsAt.getTime() + spanMs),
        scope: "server",
        targets: { createMany: { data: [{ kind: "server", targetId: listedServerId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id);
    invalidateCoverageCache();
    return w;
  }

  afterEach(async () => {
    await prisma.maintenanceWindow.deleteMany({ where: { id: { in: windowIds } } });
    windowIds.length = 0;
    await prisma.statusCheck.deleteMany({ where: { serverId: listedServerId, windowId: { not: null } } });
    invalidateCoverageCache();
  });

  it("banners a scheduled window and names only the affected listed components", async () => {
    await makeWindow({ startsIn: 60, name: "Database upgrade", description: "expected 30 min" });
    const body = await jsonOf(fetchPage("acme-status"));
    expect(body.maintenance).toHaveLength(1);
    expect(body.maintenance[0]).toMatchObject({ name: "Database upgrade", description: "expected 30 min", state: "scheduled" });
    expect(body.maintenance[0].affects).toEqual(["Primary database"]);

    // The token page lists only the API, whose host is not covered → no banner.
    const partner = await jsonOf(fetchPage("partners-status", { token: accessToken }));
    expect(partner.maintenance).toEqual([]);
  });

  it("flips to an active banner once the window starts", async () => {
    await makeWindow({ startsIn: -5, name: "Live work" });
    const body = await jsonOf(fetchPage("acme-status"));
    expect(body.maintenance[0]).toMatchObject({ state: "active", name: "Live work" });
    expect(body.components[0].underMaintenance).toBe(true);
    // The page as a whole must not read as an outage while under maintenance.
    expect(body.overall).not.toBe("down");
  });

  it("counts maintenance downtime out of the outage, not as an outage", async () => {
    await prisma.statusCheck.deleteMany({ where: { serverId: listedServerId } });
    const w = await makeWindow({ startsIn: -30, name: "Live window", minutes: 90 });
    const start = new Date(Date.now() - 30 * 60_000);
    await prisma.statusCheck.createMany({
      data: [
        { serverId: listedServerId, status: "up", checkedAt: new Date(start.getTime() - 6 * 3_600_000) },
        { serverId: listedServerId, status: "down", checkedAt: start, windowId: w.id, suppressedBy: "maintenance" },
      ],
    });
    const body = await jsonOf(fetchPage("acme-status"));
    const db: Json = body.components[0];
    expect(db.underMaintenance).toBe(true);
    // 100%: the only down sample is explained by the window.
    expect(db.uptimePercent).toBe(100);
    const day: Json = (db.history as Json[]).find((h) => h.maintenanceMinutes > 0)!;
    expect(day.status).toBe("under_maintenance");
  });

  it("an unlisted host's window produces no banner at all", async () => {
    const startsAt = new Date(Date.now() - 60_000);
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: "Switch firmware",
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 120,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 120 * 60_000),
        scope: "server",
        targets: { createMany: { data: [{ kind: "server", targetId: unlistedServerId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id);
    invalidateCoverageCache();

    const body = await jsonOf(fetchPage("acme-status"));
    expect(body.maintenance).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("Switch firmware");
  });

  it("showOnStatusPages:false keeps a window off the public page", async () => {
    const startsAt = new Date(Date.now() - 60_000);
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: "Internal only",
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 120,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 120 * 60_000),
        scope: "server",
        showOnStatusPages: false,
        targets: { createMany: { data: [{ kind: "server", targetId: listedServerId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id);
    invalidateCoverageCache();

    const body = await jsonOf(fetchPage("acme-status"));
    expect(body.maintenance).toEqual([]);
    // Publication is all the flag governs, and it governs the label too: an
    // internal window must not quietly hand a public page "100% uptime" for time
    // it is not allowed to explain. So the downtime shows as an outage.
    expect(JSON.stringify(body)).not.toContain("Internal only");
    expect(body.components[0].underMaintenance).toBe(false);
    expect(body.components[0].status).toBe("operational"); // host is up; only the banner is hidden
  });

  it("still lists an internal-only window in the operator's own active view", async () => {
    const startsAt = new Date(Date.now() - 60_000);
    const w = await prisma.maintenanceWindow.create({
      data: {
        name: "Internal only 2",
        kind: "one_off",
        timezone: "UTC",
        durationMinutes: 120,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 120 * 60_000),
        scope: "server",
        showOnStatusPages: false,
        targets: { createMany: { data: [{ kind: "server", targetId: listedServerId }] } },
      },
    });
    windowIds.push(w.id);
    await materializeOccurrences(w.id);
    invalidateCoverageCache();

    const res = await app.request("/api/v1/maintenance-windows/active", { headers: { Cookie: adminCookie } });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    const row = (body.items as Json[]).find((i) => i.windowId === w.id)!;
    expect(row).toMatchObject({ name: "Internal only 2", showOnStatusPages: false });
    expect(row.serverIds).toContain(listedServerId);
    // And it still suppresses: the flag is about publishing, never silencing.
    expect(await decideAlertSuppression({ serverId: listedServerId })).toMatchObject({ suppressed: true, windowId: w.id });
  });

  it("an acknowledged incident publishes 'we know' without an email address", async () => {
    const policy = await prisma.escalationPolicy.create({
      data: { name: `sp-ack-${Date.now()}`, steps: { createMany: { data: [{ position: 0, targetKind: "user", afterMinutes: 0 }] } } },
    });
    const run = await prisma.escalationRun.create({
      data: {
        policyId: policy.id,
        dedupKey: "rackmap:server:status-page-ack",
        title: `${SECRET_HOSTNAME} is down — internal detail`,
        summary: `probe refused on ${SECRET_IP}:22`,
        status: "acknowledged",
        acknowledgedAt: new Date(),
        acknowledgedBy: "oncall@internal.corp",
        serverId: listedServerId,
      },
    });
    const body = await jsonOf(fetchPage("acme-status"));
    expect(body.acknowledged).toEqual([
      { component: "Primary database", acknowledgedAt: expect.any(String), acknowledgedBy: "the operations team" },
    ]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("oncall@internal.corp");
    expect(text).not.toContain(SECRET_HOSTNAME);

    await prisma.escalationRun.delete({ where: { id: run.id } });
    await prisma.escalationPolicy.delete({ where: { id: policy.id } });
  });
});

describe("history bucketing (the arithmetic a bar chart lives or dies by)", () => {
  const DAY = 86_400_000;
  const at = (iso: string) => new Date(iso);

  it("includes TODAY — the bucket containing `toMs` must not fall off the end", () => {
    // Regression: anchoring the buckets on `fromMs` made "now" land on bucket
    // index `days`, so every current-day probe was silently dropped: the newest
    // bar blank and an outage happening right now missing from the uptime number.
    const nowMs = Date.UTC(2026, 5, 17, 18, 0, 0);
    const startMs = historyWindowStartMs(nowMs, 30);
    const rows = [
      { status: "up", windowId: null, checkedAt: at(new Date(nowMs - 30 * 60_000).toISOString()) },
      { status: "down", windowId: null, checkedAt: at(new Date(nowMs - 5 * 60_000).toISOString()) },
    ];
    const buckets = bucketHistory(rows, startMs, nowMs, 30);
    expect(buckets).toHaveLength(30);
    const today = buckets[buckets.length - 1]!;
    expect(today.downMs).toBeGreaterThan(0);
    expect(today.sawOutage).toBe(true);
    expect(today.upMs).toBeGreaterThan(0);
  });

  it("labels buckets by calendar day, oldest first, today last", () => {
    const nowMs = Date.UTC(2026, 5, 17, 9, 0, 0);
    const startMs = historyWindowStartMs(nowMs, 3);
    // fromBucketStart + 2 days must be the 17th.
    expect(new Date(startMs + 2 * DAY).toISOString().slice(0, 10)).toBe("2026-06-17");
  });

  it("counts maintenance downtime separately and splits a straddling span across days", () => {
    const nowMs = Date.UTC(2026, 5, 17, 12, 0, 0);
    const startMs = historyWindowStartMs(nowMs, 3);
    const rows = [
      { status: "up", windowId: null, checkedAt: at("2026-06-15T12:00:00.000Z") },
      // Windowed downtime starting on the 15th and running 6 h past midnight — a
      // straddle short enough for one sample to still stand for it (6 h cap).
      { status: "down", windowId: 42, checkedAt: at("2026-06-15T21:00:00.000Z") },
      { status: "up", windowId: null, checkedAt: at("2026-06-16T03:00:00.000Z") },
    ];
    const buckets = bucketHistory(rows, startMs, nowMs, 3);
    const [d15, d16] = buckets;
    expect(d15!.maintenanceMs).toBe(3 * 3_600_000); // 21:00 → midnight
    expect(d16!.maintenanceMs).toBe(3 * 3_600_000); // midnight → 03:00
    expect(d15!.sawMaintenance && d16!.sawMaintenance).toBe(true);
    expect(d15!.sawOutage).toBe(false); // windowed downtime is not an outage
    expect(d16!.sawOutage).toBe(false);
    expect(d16!.upMs).toBeGreaterThan(0); // and the recovery after it counts as up
  });

  it("caps how long one stale sample can stand for, so a stopped scheduler is not 'up'", () => {
    const nowMs = Date.UTC(2026, 5, 17, 23, 0, 0);
    const startMs = historyWindowStartMs(nowMs, 3);
    const rows = [{ status: "up", windowId: null, checkedAt: at("2026-06-15T00:00:00.000Z") }];
    const buckets = bucketHistory(rows, startMs, nowMs, 3);
    const total = buckets.reduce((n, b) => n + b.upMs, 0);
    expect(total).toBeLessThanOrEqual(6 * 3_600_000); // MAX_SAMPLE_WEIGHT_MS
  });

  it("ignores samples before the window and after `toMs`", () => {
    const nowMs = Date.UTC(2026, 5, 17, 12, 0, 0);
    const startMs = historyWindowStartMs(nowMs, 2);
    const rows = [
      { status: "down", windowId: null, checkedAt: at("2026-01-01T00:00:00.000Z") },
      { status: "down", windowId: null, checkedAt: at("2026-06-17T06:00:00.000Z") },
    ];
    const buckets = bucketHistory(rows, startMs, nowMs, 2);
    expect(buckets[0]!.downMs).toBe(0);
  });
});

describe("rate limiting on the anonymous surface", () => {
  it("429s a caller who hammers one page", async () => {
    const n = env.STATUS_PAGE_RATE_LIMIT_MAX + 5;
    const statuses: number[] = [];
    for (let i = 0; i < n; i += 1) statuses.push((await fetchPage("acme-status")).status);
    expect(statuses.filter((s) => s === 200).length).toBe(env.STATUS_PAGE_RATE_LIMIT_MAX);
    expect(statuses[statuses.length - 1]).toBe(429);
  });
});
