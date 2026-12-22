import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";
import { LOCAL_POLICY, useOutboundPolicy } from "./alert-test-utils.js";
import { createSource, ingestPathFor } from "../services/webhooks/inbound.js";

/**
 * Authorization guards and secret redaction for /api/v1/webhooks, plus the
 * mounting contract of the anonymous ingest route.
 *
 * Guards are per route, so every route is listed explicitly — a handler added
 * later without requirePermission fails here. Bodies are deliberately bogus for
 * the refused cases: the guard runs before validation, so a 403 proves the guard
 * fired and a 400 would prove nothing.
 *
 * The permission split being pinned (packages/shared/src/permissions.ts):
 *  - viewer: nothing. A URL hint can name an internal host and an inbound payload
 *    can name one too, so this surface is not on-call reading material.
 *  - editor: `read` only. Wiring a source to a runbook would otherwise be an
 *    editor-to-root escalation path.
 *  - admin: read + manage + delete + rotateToken.
 */

const app = await createApp();
let viewer = "";
let editor = "";
let admin = "";

beforeAll(async () => {
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
  admin = await loginAs(app, "admin");
});

beforeEach(async () => {
  resetRateLimits();
  await prisma.webhookInbound.deleteMany({});
  await prisma.webhookDelivery.deleteMany({});
  await prisma.webhookSource.deleteMany({});
  await prisma.webhookEndpoint.deleteMany({});
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "webhook_" } } });
});

afterAll(async () => {
  useOutboundPolicy(null);
  await prisma.webhookInbound.deleteMany({});
  await prisma.webhookSource.deleteMany({});
  await prisma.webhookEndpoint.deleteMany({});
});

type Case = { name: string; method: string; path: string; body?: unknown };

const endpointDraft = {
  name: "guard probe endpoint",
  secret: { url: "https://hooks.invalid.example/x/a1B2", secret: "guard_probe_secret_0123456789" },
  events: [],
};

const sourceDraft = {
  name: "guard probe source",
  tagIds: [],
  matchField: "none",
};

/** viewer AND editor refused; admin allowed. */
const MANAGE_ROUTES: Case[] = [
  { name: "POST /webhooks/endpoints", method: "POST", path: "/api/v1/webhooks/endpoints", body: endpointDraft },
  { name: "PATCH /webhooks/endpoints/:id", method: "PATCH", path: "/api/v1/webhooks/endpoints/1", body: { enabled: false } },
  { name: "PUT /webhooks/endpoints/:id/quiet-hours", method: "PUT", path: "/api/v1/webhooks/endpoints/1/quiet-hours", body: { quietHours: null, quietTimezone: "UTC" } },
  { name: "POST /webhooks/endpoints/:id/test", method: "POST", path: "/api/v1/webhooks/endpoints/1/test" },
  { name: "POST /webhooks/sources", method: "POST", path: "/api/v1/webhooks/sources", body: sourceDraft },
  { name: "PATCH /webhooks/sources/:id", method: "PATCH", path: "/api/v1/webhooks/sources/1", body: { enabled: false } },
];

const ROTATE_ROUTES: Case[] = [
  { name: "POST /webhooks/endpoints/:id/rotate-secret", method: "POST", path: "/api/v1/webhooks/endpoints/1/rotate-secret" },
  { name: "POST /webhooks/sources/:id/rotate-token", method: "POST", path: "/api/v1/webhooks/sources/1/rotate-token" },
  { name: "POST /webhooks/sources/:id/reveal-token", method: "POST", path: "/api/v1/webhooks/sources/1/reveal-token" },
];

const DELETE_ROUTES: Case[] = [
  // Body present so a route added later without a guard cannot 201 on it.
  { name: "DELETE /webhooks/endpoints/:id", method: "DELETE", path: "/api/v1/webhooks/endpoints/1", body: {} },
  { name: "DELETE /webhooks/sources/:id", method: "DELETE", path: "/api/v1/webhooks/sources/1", body: {} },
];

/** The masked reads: editors and admins may read, viewers may not. */
const READ_ROUTES: Case[] = [
  { name: "GET /webhooks/endpoints", method: "GET", path: "/api/v1/webhooks/endpoints" },
  { name: "GET /webhooks/endpoints/:id", method: "GET", path: "/api/v1/webhooks/endpoints/1" },
  { name: "GET /webhooks/endpoints/:id/deliveries", method: "GET", path: "/api/v1/webhooks/endpoints/1/deliveries" },
  { name: "GET /webhooks/deliveries", method: "GET", path: "/api/v1/webhooks/deliveries" },
  { name: "GET /webhooks/sources", method: "GET", path: "/api/v1/webhooks/sources" },
  { name: "GET /webhooks/sources/:id", method: "GET", path: "/api/v1/webhooks/sources/1" },
  { name: "GET /webhooks/sources/:id/inbound", method: "GET", path: "/api/v1/webhooks/sources/1/inbound" },
  { name: "GET /webhooks/inbound", method: "GET", path: "/api/v1/webhooks/inbound" },
];

const REFUSED_EVERYWHERE = [...MANAGE_ROUTES, ...ROTATE_ROUTES, ...DELETE_ROUTES, ...READ_ROUTES];

function request(c: Case, cookie?: string) {
  return app.request(c.path, {
    method: c.method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
  });
}

describe("webhook admin route guards", () => {
  it.each(REFUSED_EVERYWHERE)("rejects an unauthenticated caller: $name", async (c) => {
    expect((await request(c)).status).toBe(401);
  });

  // The whole family is above viewer: no webhook route is viewer-readable.
  it.each(REFUSED_EVERYWHERE)("rejects a viewer: $name", async (c) => {
    expect((await request(c, viewer)).status).toBe(403);
  });

  it.each([...MANAGE_ROUTES, ...ROTATE_ROUTES, ...DELETE_ROUTES])("rejects an editor: $name", async (c) => {
    expect((await request(c, editor)).status).toBe(403);
  });

  it.each(READ_ROUTES)("lets an editor through the read guard: $name", async (c) => {
    const status = (await request(c, editor)).status;
    // 404 = a fixture id that need not exist; the point is it is not 401/403.
    expect([200, 404]).toContain(status);
  });

  it.each(READ_ROUTES)("lets an admin through the read guard: $name", async (c) => {
    expect([200, 404]).toContain((await request(c, admin)).status);
  });

  it("an editor cannot smuggle a read past the write guards", async () => {
    // Confirms the split is per route and not a router-wide rule: the same
    // actor, on the sibling paths, may read but not write or rotate.
    const id = (await seededSource()).id;
    expect((await app.request(`/api/v1/webhooks/sources/${id}`, { headers: { Cookie: editor } })).status).toBe(200);
    expect((await app.request(`/api/v1/webhooks/sources/${id}/rotate-token`, { method: "POST", headers: { Cookie: editor } })).status).toBe(403);
    expect((await app.request(`/api/v1/webhooks/sources/${id}/reveal-token`, { method: "POST", headers: { Cookie: editor } })).status).toBe(403);
  });
});

// ─── The anonymous ingest route: never an auth challenge ────────────────────

describe("anonymous ingest route mounting", () => {
  /**
   * The property that made this router a security decision rather than a
   * routing one: a sender that sends its OWN `Authorization` header (where many
   * third parties put their HMAC key material) must reach the ingest handler.
   * If this route were mounted after apiKeyAuth it would answer 401 there.
   */
  it("answers a valid token even when the sender sends its own Authorization header", async () => {
    const created = await createSource({ name: `mount-${Math.random().toString(36).slice(2, 8)}`, tagIds: [], matchField: "none" }, null);
    const res = await app.request(ingestPathFor(created.token), {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer something-the-sender-invents", "X-Api-Key": "not-a-rackmap-key" },
      body: JSON.stringify({ ok: 1 }),
    });
    expect(res.status, "RackMap's API-key layer must not get first refusal").toBe(200);
  });

  it("never answers 401, whatever the caller does", async () => {
    const created = await createSource({ name: `no401-${Math.random().toString(36).slice(2, 8)}`, tagIds: [], matchField: "none", requireSignature: true, secret: "no401_probe_secret_0123456789" }, null);
    const attempts: Array<{ path: string; init: RequestInit }> = [
      { path: ingestPathFor(created.token), init: { method: "POST", body: "{}" } },
      { path: ingestPathFor("u".repeat(43)), init: { method: "POST", body: "{}" } }, // unknown token
      { path: ingestPathFor("u".repeat(43)), init: { method: "POST", headers: { Authorization: "Basic Zm9vOmJhcg==" }, body: "{}" } },
      { path: ingestPathFor(created.token), init: { method: "POST", headers: { "content-type": "application/json", "X-RackMap-Timestamp": "1", "X-RackMap-Signature": "sha256=deadbeef" }, body: "{}" } },
      { path: ingestPathFor(created.token), init: { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "99999999" }, body: "{}" } },
      { path: ingestPathFor("too-short"), init: { method: "POST", body: "{}" } },
      { path: ingestPathFor(created.token), init: { method: "GET" } },
    ];
    for (const a of attempts) {
      const res = await app.request(a.path, a.init);
      expect(res.status, a.path + " " + a.init.method).not.toBe(401);
      expect(res.status, a.path).not.toBe(403);
      // Only the documented vocabulary.
      expect([200, 400, 404, 405, 413, 429]).toContain(res.status);
    }
  });

  it("a GET on the ingest path is a plain 404, not a login prompt", async () => {
    // Hono has no automatic 405: an unmatched method on a mounted path falls
    // through to the notFound handler. What matters — and what this pins — is
    // that it never becomes 401/403, i.e. the caller is not being auth-challenged.
    const created = await createSource({ name: `get404-${Math.random().toString(36).slice(2, 8)}`, tagIds: [], matchField: "none" }, null);
    const res = await app.request(ingestPathFor(created.token));
    expect(res.status).toBe(404);
    expect((await res.text()).toLowerCase()).not.toMatch(/unauthor|forbidden|login/);
  });
});

// ─── Redaction: what a read response may and may not contain ────────────────

/**
 * Created through the route, not the service: the audit row the redaction tests
 * inspect is written by the route, so going through the service would leave
 * those assertions checking an empty result set.
 */
async function seededSource() {
  const res = await app.request("/api/v1/webhooks/sources", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: admin },
    body: JSON.stringify({ name: `redact-${Math.random().toString(36).slice(2, 8)}`, tagIds: [], matchField: "none", secret: "src_signing_secret_0123456789ab", requireSignature: true }),
  });
  expect(res.status).toBe(201);
  const dto = (await res.json()) as { id: number; tokenPrefix: string | null; ingestPath: string | null; token?: string };
  return { dto, token: dto.token!, id: dto.id };
}

const ENDPOINT_URL = "http://127.0.0.1:9/a-long-s3cr3t-path";

async function seededEndpoint() {
  useOutboundPolicy(LOCAL_POLICY);
  try {
    const res = await app.request("/api/v1/webhooks/endpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: admin },
      body: JSON.stringify({
        name: `redact-ep-${Math.random().toString(36).slice(2, 8)}`,
        secret: { url: ENDPOINT_URL, secret: "ep_hmac_secret_0123456789abcd", headers: { "x-customer-key": "header-secret-value" } },
        events: [],
      }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: number; urlHint: string | null; hasSecret: boolean; hasHeaders: boolean };
  } finally {
    useOutboundPolicy(null);
  }
}

describe("webhook secret redaction", () => {
  it("create is the only read that carries the ingest token, and the audit row does not", async () => {
    const { dto, token, id } = await seededSource();
    expect(dto.ingestPath).toContain(token);
    const list = (await (await app.request("/api/v1/webhooks/sources", { headers: { Cookie: admin } })).json()) as { items: Record<string, unknown>[] };
    const row = list.items.find((r) => r.id === id)!;
    expect(row.ingestPath, "a list must never repeat a bearer token").toBeNull();
    expect(JSON.stringify(row)).not.toContain(token);

    const get = (await (await app.request(`/api/v1/webhooks/sources/${id}`, { headers: { Cookie: admin } })).json()) as Record<string, unknown>;
    expect(JSON.stringify(get)).not.toContain(token);
    expect(get).toMatchObject({ tokenPrefix: dto.tokenPrefix, hasSecret: true });
    expect(get).not.toHaveProperty("secretEnc");
    expect(get).not.toHaveProperty("tokenEnc");
    expect(get).not.toHaveProperty("tokenHash");

    const audits = await prisma.auditLog.findMany({ where: { entityId: String(id) } });
    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits) {
      const text = `${a.afterJson ?? ""}${a.beforeJson ?? ""}${a.diffJson ?? ""}`;
      expect(text, `audit row ${a.action} must not repeat the token`).not.toContain(token);
      expect(text).not.toContain("src_signing_secret_0123456789ab");
    }
  });

  it("reveal and rotate are the only other ways a token surfaces, and both are audited", async () => {
    const { id } = await seededSource();
    const revealed = (await (await app.request(`/api/v1/webhooks/sources/${id}/reveal-token`, { method: "POST", headers: { Cookie: admin } })).json()) as { token: string; ingestPath: string };
    expect(revealed.token).toHaveLength(43);
    expect(revealed.ingestPath).toContain(revealed.token);
    expect((await prisma.auditLog.findFirst({ where: { action: "webhook_source.reveal_token", entityId: String(id) }, orderBy: { id: "desc" } }))?.afterJson).toContain("revealed");

    const rotated = (await (await app.request(`/api/v1/webhooks/sources/${id}/rotate-token`, { method: "POST", headers: { Cookie: admin } })).json()) as { ingestPath?: string; token?: string };
    expect(rotated.token, "rotate-token's response must not leak a `token` field by accident").toBeUndefined();
    expect(rotated.ingestPath, "the new token rides in the ingest path of this one response").toBeTruthy();
    const newToken = rotated.ingestPath!.split("/").pop()!;
    expect(newToken).not.toBe(revealed.token);

    const audit = await prisma.auditLog.findFirst({ where: { action: "webhook_source.rotate_token", entityId: String(id) }, orderBy: { id: "desc" } });
    const text = `${audit?.beforeJson ?? ""}${audit?.afterJson ?? ""}`;
    expect(text).not.toContain(newToken);
    expect(text).not.toContain(revealed.token);

    // And the old token is dead. A 404 means "no such source"; the new token is
    // recognised, so it gets past identity and is refused only for the missing
    // signature this source requires. 404 vs 400 is the whole distinction.
    expect((await app.request(rotateTokenPath(revealed.token), { method: "POST", body: "{}" })).status).toBe(404);
    expect((await app.request(rotateTokenPath(newToken), { method: "POST", body: "{}" })).status).toBe(400);
  });

  it("an endpoint read exposes a URL hint only: no URL, no HMAC secret, no custom headers", async () => {
    const dto = await seededEndpoint();
    const body = (await (await app.request(`/api/v1/webhooks/endpoints/${dto.id}`, { headers: { Cookie: admin } })).json()) as Record<string, unknown>;
    const text = JSON.stringify(body);
    expect(text).not.toContain("s3cr3t-path");
    expect(text).not.toContain("ep_hmac_secret_0123456789abcd");
    expect(text).not.toContain("header-secret-value");
    expect(body.urlHint, "the hint is host/…/last4, never the real path").toBe("127.0.0.1:9/…/path");
    expect(body).toMatchObject({ hasSecret: true, hasHeaders: true });
    expect(body).not.toHaveProperty("secretEnc");
    expect(body).not.toHaveProperty("url");
    expect(body).not.toHaveProperty("headers");
    expect(typeof body.urlHint).toBe("string");

    const list = (await (await app.request("/api/v1/webhooks/endpoints", { headers: { Cookie: admin } })).json()) as { items: Record<string, unknown>[] };
    expect(JSON.stringify(list)).not.toContain("s3cr3t-path");
    expect(JSON.stringify(list)).not.toContain("header-secret-value");

    const audits = await prisma.auditLog.findMany({ where: { entityId: String(dto.id) } });
    for (const a of audits) {
      const t = `${a.afterJson ?? ""}${a.beforeJson ?? ""}`;
      expect(t).not.toContain("s3cr3t-path");
      expect(t).not.toContain("ep_hmac_secret_0123456789abcd");
      expect(t).not.toContain("header-secret-value");
    }
  });

  it("rotating an endpoint secret returns it once and never again", async () => {
    const dto = await seededEndpoint();
    const res = await app.request(`/api/v1/webhooks/endpoints/${dto.id}/rotate-secret`, { method: "POST", headers: { Cookie: admin } });
    const rotated = (await res.json()) as { secret?: string };
    expect(typeof rotated.secret).toBe("string");
    expect((rotated.secret ?? "").length).toBeGreaterThanOrEqual(16);

    const after = (await (await app.request(`/api/v1/webhooks/endpoints/${dto.id}`, { headers: { Cookie: admin } })).json()) as Record<string, unknown>;
    expect(JSON.stringify(after)).not.toContain(rotated.secret ?? "!!!missing");
    expect(after).not.toHaveProperty("secret");

    const audit = await prisma.auditLog.findFirst({ where: { action: "webhook_endpoint.rotate_secret", entityId: String(dto.id) } });
    expect(audit?.afterJson).toContain("rotated");
    expect(audit?.afterJson ?? "").not.toContain(rotated.secret ?? "!!!missing");
  });

  it("the inbound log is readable without exposing anything a sender must not see", async () => {
    const created = await createSource({ name: `log-${Math.random().toString(36).slice(2, 8)}`, tagIds: [], matchField: "none" }, null);
    await app.request(ingestPathFor(created.token), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hello: "world" }) });
    const page = (await (await app.request(`/api/v1/webhooks/sources/${created.dto.id}/inbound`, { headers: { Cookie: admin } })).json()) as {
      items: Record<string, unknown>[];
      nextCursor: number | null;
    };
    expect(page.items).toHaveLength(1);
    const text = JSON.stringify(page);
    expect(text).not.toContain(created.token);
    expect(page.items[0]).toMatchObject({ outcome: "accepted", statusCode: 200 });
  });
});

function rotateTokenPath(token: string) {
  return ingestPathFor(token);
}
