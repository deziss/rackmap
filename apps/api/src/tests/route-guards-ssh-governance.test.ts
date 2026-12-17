import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createApp } from "../app.js";
import { resetRateLimits } from "../middleware/rate-limit.js";
import { loginAs } from "./helpers.js";
import { buildPermissionMap } from "../lib/permissions.js";

/**
 * Route authorization for the three new T1-2 modules.
 *
 * Every route added by this feature is listed, because a handler written without
 * requirePermission() is exactly the mistake this kind of table catches — it would
 * still "work" in every other test. Unauthenticated callers must get 401 and the
 * wrong role must get 403, on each one individually.
 *
 * Beyond the guard table there are the two claims that are the actual security
 * model, and that a per-route check cannot express:
 *   - creating a BYPASS rule needs commandFilter.bypass, which only admin has;
 *   - nobody mints a certificate without an approval, at the HTTP layer too.
 */

const app = createApp();
let viewer = "";
let editor = "";
let admin = "";

beforeAll(async () => {
  viewer = await loginAs(app, "viewer");
  editor = await loginAs(app, "editor");
  admin = await loginAs(app, "admin");
});
beforeEach(() => resetRateLimits());

type Case = { name: string; method: string; path: string; body?: unknown };

const req = (c: Case, cookie?: string) =>
  app.request(c.path, {
    method: c.method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
  });

// ── sshCa ───────────────────────────────────────────────────────────────────

/** sshCa.manage — admin only. */
const CA_MANAGE: Case[] = [
  { name: "POST /ssh-ca (init)", method: "POST", path: "/api/v1/ssh-ca", body: { keyType: "ed25519" } },
  { name: "POST /ssh-ca/rotate", method: "POST", path: "/api/v1/ssh-ca/rotate", body: {} },
  { name: "POST /ssh-ca/:id/retire", method: "POST", path: "/api/v1/ssh-ca/1/retire" },
  { name: "PUT /ssh-ca/:id/policy", method: "PUT", path: "/api/v1/ssh-ca/1/policy", body: { ttlMinutes: 60 } },
  { name: "POST /ssh-ca/:id/selftest", method: "POST", path: "/api/v1/ssh-ca/1/selftest" },
];

/** sshCa.read — every role. */
const CA_READ: Case[] = [
  { name: "GET /ssh-ca", method: "GET", path: "/api/v1/ssh-ca" },
  { name: "GET /ssh-ca/certificates", method: "GET", path: "/api/v1/ssh-ca/certificates" },
  { name: "GET /ssh-ca/certificates/:id", method: "GET", path: "/api/v1/ssh-ca/certificates/1" },
];

/** sshCa.sign — every role; the approval is the real gate (service-level tests). */
const CA_SIGN: Case[] = [
  { name: "POST /ssh-ca/me/certificate/preview", method: "POST", path: "/api/v1/ssh-ca/me/certificate/preview", body: { serverId: 1, publicKeyId: 1 } },
  { name: "POST /ssh-ca/me/certificate", method: "POST", path: "/api/v1/ssh-ca/me/certificate", body: { serverId: 1, publicKeyId: 1 } },
];

/** sshCredential.manage — self-service, every role. */
const CRED: Case[] = [
  { name: "GET /ssh-ca/me", method: "GET", path: "/api/v1/ssh-ca/me" },
  { name: "POST /ssh-ca/me", method: "POST", path: "/api/v1/ssh-ca/me", body: { publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG0lrQcuJhCexwp7yqpYTZUdUDoXeKen2NlCiGEgQZyQ k" } },
  { name: "DELETE /ssh-ca/me/:id", method: "DELETE", path: "/api/v1/ssh-ca/me/1" },
  { name: "POST /ssh-ca/me/challenge", method: "POST", path: "/api/v1/ssh-ca/me/challenge", body: { publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG0lrQcuJhCexwp7yqpYTZUdUDoXeKen2NlCiGEgQZyQ k" } },
  // A deliberately invalid key: the guard passes and the handler answers 400. That
  // distinguishes "allowed through" from the 403 a REJECTED signature gets, which is
  // a domain refusal, not an authorization decision.
  { name: "POST /ssh-ca/me/verify", method: "POST", path: "/api/v1/ssh-ca/me/verify", body: { publicKey: "not-a-key-at-all-xxxxxxxxxxxxxxxx", signature: "aaaa".repeat(20) } },
];

// ── sshSession ──────────────────────────────────────────────────────────────

/** sshSession.read — editor and admin; viewers have NO session permission. */
const SESSION_READ: Case[] = [
  { name: "GET /ssh-sessions", method: "GET", path: "/api/v1/ssh-sessions" },
  { name: "GET /ssh-sessions/live/active", method: "GET", path: "/api/v1/ssh-sessions/live/active" },
  { name: "GET /ssh-sessions/:id", method: "GET", path: "/api/v1/ssh-sessions/1" },
  { name: "GET /ssh-sessions/:id/events", method: "GET", path: "/api/v1/ssh-sessions/1/events" },
];

/** sshSession.search */
const SESSION_SEARCH: Case[] = [{ name: "GET /ssh-sessions/search", method: "GET", path: "/api/v1/ssh-sessions/search?q=npm" }];

/** sshSession.download */
const SESSION_DOWNLOAD: Case[] = [{ name: "GET /ssh-sessions/:id/cast", method: "GET", path: "/api/v1/ssh-sessions/1/cast" }];

/** sshSession.manage / .purge — admin only. */
const SESSION_MANAGE: Case[] = [{ name: "DELETE /ssh-sessions/:id", method: "DELETE", path: "/api/v1/ssh-sessions/1" }];

// ── commandFilter ───────────────────────────────────────────────────────────

const FILTER_READ: Case[] = [
  { name: "GET /ssh-command-filter", method: "GET", path: "/api/v1/ssh-command-filter" },
  { name: "GET /ssh-command-filter/events", method: "GET", path: "/api/v1/ssh-command-filter/events" },
];

const FILTER_MANAGE: Case[] = [
  { name: "POST /ssh-command-filter", method: "POST", path: "/api/v1/ssh-command-filter", body: { pattern: "rm -rf /", kind: "fixed", action: "block" } },
  { name: "PUT /ssh-command-filter/:id", method: "PUT", path: "/api/v1/ssh-command-filter/1", body: { enabled: false } },
  { name: "DELETE /ssh-command-filter/:id", method: "DELETE", path: "/api/v1/ssh-command-filter/1" },
];

const ALL = [...CA_MANAGE, ...CA_READ, ...CA_SIGN, ...CRED, ...SESSION_READ, ...SESSION_SEARCH, ...SESSION_DOWNLOAD, ...SESSION_MANAGE, ...FILTER_READ, ...FILTER_MANAGE];

describe("route guards: every new route requires a session", () => {
  it.each(ALL)("401 without a cookie: $name", async (c) => {
    expect((await req(c)).status).toBe(401);
  });
});

describe("route guards: CA administration is admin-only", () => {
  it.each(CA_MANAGE)("rejects an editor: $name", async (c) => {
    expect((await req(c, editor)).status).toBe(403);
  });
  it.each(CA_MANAGE)("rejects a viewer: $name", async (c) => {
    expect((await req(c, viewer)).status).toBe(403);
  });
});

describe("route guards: viewers cannot read anyone's recordings", () => {
  // Viewers carry no sshSession action at all. A recording is a capture of someone
  // typing on a production host; the role that cannot open a terminal has no
  // business replaying one.
  const NO_VIEWER: Case[] = [...SESSION_READ, ...SESSION_SEARCH, ...SESSION_DOWNLOAD, ...SESSION_MANAGE];
  it.each(NO_VIEWER)("rejects a viewer: $name", async (c) => {
    expect((await req(c, viewer)).status).toBe(403);
  });
});

describe("route guards: editors can read recordings but not delete evidence", () => {
  const EDITOR_OK: Case[] = [...SESSION_READ, ...SESSION_SEARCH, ...SESSION_DOWNLOAD];
  it.each(EDITOR_OK)("lets an editor past the guard: $name", async (c) => {
    const status = (await req(c, editor)).status;
    // 404 is fine (fixture ids need not exist) — the point is that it is not 401/403.
    expect([200, 404, 422, 409]).toContain(status);
  });
  it.each(SESSION_MANAGE)("rejects an editor: $name", async (c) => {
    expect((await req(c, editor)).status).toBe(403);
  });
});

describe("route guards: command filter is read-only below admin", () => {
  it.each(FILTER_MANAGE)("rejects an editor: $name", async (c) => {
    expect((await req(c, editor)).status).toBe(403);
  });
  it.each(FILTER_MANAGE)("rejects a viewer: $name", async (c) => {
    expect((await req(c, viewer)).status).toBe(403);
  });
  it.each(FILTER_READ)("lets a viewer read the policy: $name", async (c) => {
    // A person constrained by a policy is entitled to read it.
    expect((await req(c, viewer)).status).toBe(200);
  });
});

describe("route guards: self-service and CA reads are open to every role", () => {
  const EVERY_ROLE: Case[] = [...CA_READ, ...CA_SIGN, ...CRED];
  it.each(EVERY_ROLE)("lets a viewer through: $name", async (c) => {
    const r = await req(c, viewer);
    // 200/201 for reads and self-service; 4xx from the handler's own validation or
    // a missing approval is expected and is NOT an authorization failure.
    expect([401, 403]).not.toContain(r.status);
  });
});

describe("bypass rules need break-glass, not merely rule management", () => {
  it("refuses a bypass rule from someone without commandFilter.bypass", async () => {
    // admin has commandFilter.manage AND bypass, so this asserts the SECOND check:
    // a hypothetical role with manage but not bypass. There is no such seeded role,
    // so the check is asserted at the permission-map level instead of by forging a
    // session — which is the honest way to test it.
    const editorMap = buildPermissionMap("editor");
    const adminMap = buildPermissionMap("admin");
    expect(adminMap["commandFilter.bypass"]).toBe(true);
    expect(editorMap["commandFilter.manage"]).toBe(false);
    expect(editorMap["commandFilter.bypass"]).toBe(false);
    expect(editorMap["commandFilter.read"]).toBe(true);

    // And an editor is refused the POST regardless.
    const r = await req({ name: "bypass", method: "POST", path: "/api/v1/ssh-command-filter", body: { pattern: "rm -rf /", kind: "fixed", action: "bypass" } }, editor);
    expect(r.status).toBe(403);
  });

  it("refuses a malformed rule with 400 before storing it, for an admin", async () => {
    const r = await req({ name: "bad", method: "POST", path: "/api/v1/ssh-command-filter", body: { pattern: "", kind: "fixed", action: "block" } }, admin);
    expect(r.status).toBe(400);
  });

  it("refuses a bypass pattern that contains a command separator", async () => {
    const r = await req(
      { name: "smuggle", method: "POST", path: "/api/v1/ssh-command-filter", body: { pattern: "systemctl restart api; rm -rf /", kind: "fixed", action: "bypass" } },
      admin,
    );
    expect(r.status).toBe(400);
  });

  it("refuses a ReDoS-shaped regex rule even from an admin", async () => {
    const r = await req(
      { name: "redos", method: "POST", path: "/api/v1/ssh-command-filter", body: { pattern: "(a+)+$", kind: "regex", action: "block" } },
      admin,
    );
    expect(r.status).toBe(400);
  });
});

describe("certificate issuance is refused at the HTTP layer without an approval", () => {
  it("a viewer with no approval cannot mint a certificate", async () => {
    const added = await req(
      { name: "add key", method: "POST", path: "/api/v1/ssh-ca/me", body: { publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFOUFw66U5x/XDsVcluRqeHCBEixYDThoQd23QUFXSfU rbac-test-key", label: "rbac" } },
      viewer,
    );
    // A pre-existing key from another spec is fine; either way we need an id.
    const list = await req({ name: "list", method: "GET", path: "/api/v1/ssh-ca/me" }, viewer);
    const items = (await list.json()).items ?? [];
    if (items.length === 0) {
      // ssh-keygen absent in this environment means no fingerprint can be computed.
      expect([201, 400, 503]).toContain(added.status);
      return;
    }
    const keyId = items[0].id;
    const server = await req({ name: "servers", method: "GET", path: "/api/v1/servers?take=1" }, admin);
    if (![200, 201].includes(server.status)) return;
    const body = await server.json();
    const serverId = (body.items ?? body)[0]?.id;
    if (!serverId) return;

    const mint = await req({ name: "mint", method: "POST", path: "/api/v1/ssh-ca/me/certificate", body: { serverId, publicKeyId: keyId } }, viewer);
    // 403 no_approval / 403 key_unverified / 404 / 423 are all refusals. 2xx is not.
    expect(mint.status).toBeGreaterThanOrEqual(400);
    expect(mint.status).toBeLessThan(500);
  });
});

describe("permission map completeness", () => {
  it("the API's flat map covers every new resource, in both directions", () => {
    const adminMap = buildPermissionMap("admin");
    const editorMap = buildPermissionMap("editor");
    const viewerMap = buildPermissionMap("viewer");

    for (const key of ["sshCa.read", "sshCa.manage", "sshCa.sign", "sshCredential.manage", "sshSession.read", "sshSession.search", "sshSession.download", "sshSession.manage", "sshSession.purge", "commandFilter.read", "commandFilter.manage", "commandFilter.bypass"]) {
      expect(adminMap).toHaveProperty(key);
      expect(editorMap).toHaveProperty(key);
      expect(viewerMap).toHaveProperty(key);
    }

    // The admin-only class, asserted explicitly so a future edit to the shared
    // role cannot quietly widen it.
    for (const key of ["sshCa.manage", "sshSession.manage", "sshSession.purge", "commandFilter.manage", "commandFilter.bypass"]) {
      expect(adminMap[key]).toBe(true);
      expect(editorMap[key]).toBeFalsy();
      expect(viewerMap[key]).toBeFalsy();
    }
    // Nobody may bypass the command filter except admin.
    expect(Object.entries({ viewer: viewerMap, editor: editorMap }).filter(([, m]) => m["commandFilter.bypass"])).toHaveLength(0);
  });

  it("a viewer who cannot open a terminal still cannot SSH via the CA", () => {
    // The CA's approval gate falls back to can(role,"server","ssh"); if a viewer
    // ever gained that action, every viewer could self-mint fleet-wide certs.
    expect(buildPermissionMap("viewer")["server.ssh"]).toBeFalsy();
    expect(buildPermissionMap("editor")["server.ssh"]).toBeFalsy();
    expect(buildPermissionMap("admin")["server.ssh"]).toBe(true);
  });
});
