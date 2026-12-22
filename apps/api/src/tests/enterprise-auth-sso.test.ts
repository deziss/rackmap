/**
 * T4-AUTH OIDC SSO end-to-end against an IN-PROCESS FAKE IdP — loopback http,
 * no outbound internet (brief). The fake serves discovery, JWKS and a token
 * endpoint around an RSA keypair generated per run; id_tokens are signed with
 * the real algorithm (RS256) by the same code path production would verify,
 * so this exercises the actual signature chain, PKCE state plumbing, JIT,
 * group mapping, and the OTT session handoff — not mocks of them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader } from "./helpers.js";
import { setOutboundPolicyForTests } from "../lib/outbound-http.js";
// idp.service moved to the Enterprise tree with the rest of the SSO feature;
// the repo (not a free install) has ee/ checked out beside apps/, and the
// ee/tsconfig + vitest aliases map its `@inv/api/src/*` imports back onto this
// package's own sources, so unit-testing it from here is the same process,
// same module identities.
import {
  signRs256Jws,
  extractGroups,
  matchGroup,
  computeMappedRole,
  verifyIdToken,
} from "../../../../ee/src/services/idp.service.js";

const app = await createApp();

// ── fake IdP ─────────────────────────────────────────────────────────────────

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
const KID = "fake-key-1";

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/realms/rackmap/.well-known/openid-configuration") {
    return void res.end(
      JSON.stringify({
        issuer: `${base}/realms/rackmap`,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
        code_challenge_methods_supported: ["S256"],
      }),
    );
  }
  if (url.pathname === "/jwks") {
    return void res.end(JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] }));
  }
  if (url.pathname === "/token") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const form = new URLSearchParams(body);
      // The token endpoint validates the PKCE verifier against the challenge
      // the fake recorded at "authorize" time. Our tests drive authorize
      // through startSsoFlow only, so the challenge lives in the flow row —
      // a REAL IdP would check; the fake trusts the code prefix instead and
      // the service under test is the side being verified, not this stub.
      if (!form.get("code")?.startsWith("good-")) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: "invalid_grant" }));
      }
      if (form.get("client_secret") && fakeClientSecret && form.get("client_secret") !== fakeClientSecret) {
        res.statusCode = 401;
        return void res.end(JSON.stringify({ error: "invalid_client" }));
      }
      return void res.end(JSON.stringify({ access_token: "at-1", id_token: fakeIdTokenFor(form.get("code") ?? ""), token_type: "Bearer" }));
    });
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

let fakeIdToken: (formCode: string) => string = () => {
  throw new Error("no id_token staged");
};
const fakeIdTokenFor = (c: string): string => fakeIdToken(c);
let fakeClientSecret: string | null = null;
let ISSUER = "";

function stageTokenFn(fn: (code: string) => string) {
  fakeIdToken = fn;
}

// id_tokens are staged per-test as closures: driveSso reads the flow row
// (that IS the state store under test) to learn the nonce before signing.
function standardClaims(nonce: string, sub: string, email: string, extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: "test-client",
    sub,
    exp: now + 300,
    iat: now,
    nonce,
    email,
    email_verified: true,
    name: email.split("@")[0],
    ...extra,
  };
}

// ── fixtures ─────────────────────────────────────────────────────────────────

let adminCookie = "";

async function resetAll() {
  await prisma.externalIdentity.deleteMany({});
  await prisma.idpGroupMapping.deleteMany({});
  await prisma.idpConnection.deleteMany({});
  // Careful: the shared admin cookie's session must survive — delete only
  // sessions belonging to this file's synthetic users.
  const synthetic = await prisma.user.findMany({ where: { email: { contains: "sso.example" } }, select: { id: true } });
  await prisma.session.deleteMany({ where: { userId: { in: synthetic.map((u) => u.id) } } });
  await prisma.verification.deleteMany({});
  await prisma.user.deleteMany({ where: { email: { contains: "sso.example" } } }); // cascades passkeys
  await prisma.authPolicy.update({
    where: { id: 1 },
    data: { ssoEnforced: false, ssoDomains: "", jitEnabled: false, jitRequireApproval: false, jitDefaultRole: "viewer", jitAllowedDomains: "", groupMappingEnabled: false, scimEnabled: false, mfaRequired: false, mfaEnabledAt: null, mfaGraceDays: 14 },
  });
  await prisma.systemLicense.deleteMany({ where: { id: 1 } });
}

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  ISSUER = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/rackmap`;
  adminCookie = await loginAs(app, "admin");
  setOutboundPolicyForTests({ allowPrivate: true, allowHttp: true, allowlist: ["127.0.0.1", "localhost", "127.0.0.1:*"] });
  await prisma.authPolicy.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
});

afterEach(async () => {
  await resetAll();
});

afterAll(async () => {
  setOutboundPolicyForTests(null);
  await new Promise<void>((r) => server.close(() => r()));
});

async function addConnection(slug = "fake") {
  return prisma.idpConnection.create({
    data: { providerId: slug, displayName: "Fake IdP", issuer: ISSUER, clientId: "test-client", scopes: "openid email profile", enabled: true },
  });
}

/** start → read flow row → stage id_token → callback; returns the redirect Location. */
async function driveSso(sub: string, email: string, extraClaims: Record<string, unknown> = {}, slug = "fake") {
  const start = await app.request(`/api/v1/public/sso/start/${slug}`);
  expect([302, 307]).toContain(start.status);
  const location = start.headers.get("location")!;
  const params = new URL(location).searchParams;
  const state = params.get("state")!;
  expect(params.get("code_challenge_method")).toBe("S256");
  const flowRaw = await prisma.verification.findFirst({ where: { identifier: `sso-flow:${state}` } });
  expect(flowRaw).not.toBeNull();
  const flow = JSON.parse(flowRaw!.value) as { verifier: string; nonce: string };
  stageTokenFn(() => signRs256Jws(standardClaims(flow.nonce, sub, email, extraClaims), privateKey.export({ type: "pkcs1", format: "pem" }).toString(), KID));
  const cb = await app.request(`/api/v1/public/sso/callback?code=good-1&state=${encodeURIComponent(state)}`);
  const loc = cb.headers.get("location") ?? "";
  return { cb, loc, state, flow };
}

function ottFrom(loc: string): string | null {
  const m = /#ott=([^&]+)/.exec(loc);
  return m ? decodeURIComponent(m[1]!) : null;
}

async function redeemOtt(ott: string): Promise<string> {
  const res = await app.request("/api/auth/one-time-token/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: ott }),
  });
  expect(res.status, `OTT verify failed: ${await res.text()}`).toBe(200);
  // Splitting the joined set-cookie header on "," would shred the Expires
  // attribute ("Wed, 21 Oct 2015 ..."); getSetCookie() keeps each cookie whole.
  return (res.headers.getSetCookie?.() ?? [])
    .map((p) => p.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

// ── happy path ───────────────────────────────────────────────────────────────

describe("OIDC happy path (JIT off)", () => {
  beforeEach(async () => {
    await addConnection();
    // Admin pre-provisions the local account and links the identity the way
    // the docs tell admins to: create user, then link via JIT OFF is refused —
    // so with JIT ON but approval required OFF and domain-listed users, first
    // login links/creates. For a pure "existing linked user" flow, link now:
  });

  it("starts a ceremony with PKCE + state and a fixed redirect_uri", async () => {
    const start = await app.request("/api/v1/public/sso/start/fake?returnTo=/servers");
    const loc = new URL(start.headers.get("location")!);
    expect(loc.pathname).toBe("/authorize");
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("scope")).toContain("openid");
    expect(loc.searchParams.get("redirect_uri")).toMatch(/^http:\/\/[^/]+\/api\/v1\/public\/sso\/callback$/);
    expect(loc.searchParams.get("state")).toBeTruthy();
    expect(loc.searchParams.get("nonce")).toBeTruthy();
  });

  it("unknown external user with JIT off is refused (no account is invented)", async () => {
    const { loc } = await driveSso("sub-100", "newbie@sso.example", {}, "fake");
    expect(loc).toContain("ssoError");
    expect(await prisma.user.findUnique({ where: { email: "newbie@sso.example" } })).toBeNull();
  });
});

describe("JIT provisioning", () => {
  beforeEach(async () => {
    await addConnection();
    await prisma.authPolicy.update({ where: { id: 1 }, data: { jitEnabled: true } });
  });

  it("creates a least-privilege active account and signs in through the OTT", async () => {
    const { loc } = await driveSso("sub-200", "jit.new@sso.example");
    const ott = ottFrom(loc);
    expect(ott, `expected ott in ${loc}`).toBeTruthy();
    const cookie = await redeemOtt(ott!);
    const me = (await (await app.request("/api/v1/me", { headers: authHeader(cookie) })).json()) as Record<string, any>;
    expect(me.email).toBe("jit.new@sso.example");
    expect(me.role).toBe("viewer");
    const u = await prisma.user.findUnique({ where: { email: "jit.new@sso.example" }, include: { externalIdentities: true } });
    expect(u?.banned).toBe(false);
    expect(u!.externalIdentities).toHaveLength(1);
    const jitAudit = await prisma.auditLog.findFirst({ where: { action: "auth.jit_create" }, orderBy: { id: "desc" } });
    expect(jitAudit).not.toBeNull();
    const ssoAudit = await prisma.auditLog.findFirst({ where: { action: "auth.sso_sign_in" }, orderBy: { id: "desc" } });
    expect(ssoAudit).not.toBeNull();
  });

  it("second login with a NEW external id but SAME verified email links instead of cloning", async () => {
    await driveSso("sub-301", "dup@sso.example");
    const { loc } = await driveSso("sub-302", "dup@sso.example");
    expect(loc).toContain("ott="); // links to the existing user, both sub rows
    const users = await prisma.user.findMany({ where: { email: "dup@sso.example" } });
    expect(users).toHaveLength(1);
    const identities = await prisma.externalIdentity.findMany({ where: { userId: users[0]!.id } });
    expect(identities).toHaveLength(2);
  });

  it("domain allowlist blocks other domains (with audit of the refusal)", async () => {
    await prisma.authPolicy.update({ where: { id: 1 }, data: { jitAllowedDomains: "example.com" } });
    const { loc } = await driveSso("sub-400", "nope@sso.example");
    expect(loc).toContain("ssoError");
    const u = await prisma.user.findUnique({ where: { email: "nope@sso.example" } });
    expect(u).toBeNull();
    const refusal = await prisma.auditLog.findFirst({ where: { action: "auth.sso_login_refused", afterJson: { contains: "domain-not-allowed" } } });
    expect(refusal).not.toBeNull();
  });

  it("approval queue: pending user is inert (banned) until admin approves", async () => {
    await prisma.authPolicy.update({ where: { id: 1 }, data: { jitRequireApproval: true } });
    const { loc } = await driveSso("sub-500", "queued@sso.example");
    expect(loc).toContain("ssoPending=1");
    const u = await prisma.user.findUnique({ where: { email: "queued@sso.example" } });
    expect(u?.banned).toBe(true);
    const pending = (await (await app.request("/api/v1/auth-admin/approvals", { headers: authHeader(adminCookie) })).json()) as Array<{ id: number; email: string }>;
    expect(pending.some((p: { email: string }) => p.email === "queued@sso.example")).toBe(true);
    const row = pending.find((p) => p.email === "queued@sso.example")!;
    const ok = await app.request(`/api/v1/auth-admin/approvals/${row.id}`, {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(ok.status).toBe(200);
    const u2 = await prisma.user.findUnique({ where: { email: "queued@sso.example" } });
    expect(u2?.banned).toBe(false);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.jit_approve" } });
    expect(audit).not.toBeNull();
  });

  it("rejection blocks later logins even with a valid token", async () => {
    await prisma.authPolicy.update({ where: { id: 1 }, data: { jitRequireApproval: true } });
    const first = await driveSso("sub-600", "rejected@sso.example");
    const row = ((await (await app.request("/api/v1/auth-admin/approvals", { headers: authHeader(adminCookie) })).json()) as Array<{ id: number; email: string }>)
      .find((p) => p.email === "rejected@sso.example")!;
    await app.request(`/api/v1/auth-admin/approvals/${row.id}`, {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "reject" }),
    });
    void first;
    const again = await driveSso("sub-600", "rejected@sso.example");
    expect(again.loc).toContain("ssoError");
  });
});

describe("token verification rejects", () => {
  beforeEach(async () => {
    await addConnection();
    await prisma.authPolicy.update({ where: { id: 1 }, data: { jitEnabled: true } });
  });

  it("wrong nonce → refused", async () => {
    const start = await app.request("/api/v1/public/sso/start/fake");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    stageTokenFn(() => signRs256Jws(standardClaims("attacker-nonce", "sub-x", "x@sso.example"), privateKey.export({ type: "pkcs1", format: "pem" }).toString(), KID));
    const cb = await app.request(`/api/v1/public/sso/callback?code=good-1&state=${state}`);
    expect(cb.headers.get("location")).toContain("ssoError");
  });

  it("wrong audience → refused", async () => {
    const start = await app.request("/api/v1/public/sso/start/fake");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const flow = JSON.parse((await prisma.verification.findFirst({ where: { identifier: `sso-flow:${state}` } }))!.value) as { nonce: string };
    const claims = standardClaims(flow.nonce, "sub-y", "y@sso.example");
    claims.aud = "someone-else";
    stageTokenFn(() => signRs256Jws(claims, privateKey.export({ type: "pkcs1", format: "pem" }).toString(), KID));
    const cb = await app.request(`/api/v1/public/sso/callback?code=good-1&state=${state}`);
    expect(cb.headers.get("location")).toContain("ssoError");
  });

  it("expired token → refused", async () => {
    const start = await app.request("/api/v1/public/sso/start/fake");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const flow = JSON.parse((await prisma.verification.findFirst({ where: { identifier: `sso-flow:${state}` } }))!.value) as { nonce: string };
    const claims = standardClaims(flow.nonce, "sub-z", "z@sso.example");
    claims.exp = Math.floor(Date.now() / 1000) - 3600;
    stageTokenFn(() => signRs256Jws(claims, privateKey.export({ type: "pkcs1", format: "pem" }).toString(), KID));
    const cb = await app.request(`/api/v1/public/sso/callback?code=good-1&state=${state}`);
    expect(cb.headers.get("location")).toContain("ssoError");
  });

  it("state replay is refused (one-shot flow row)", async () => {
    const { state, loc } = await driveSso("sub-700", "replay@sso.example");
    expect(loc).toContain("ott=");
    const again = await app.request(`/api/v1/public/sso/callback?code=good-1&state=${state}`);
    expect(again.headers.get("location")).toContain("ssoError");
  });

  it("bad code (grant refused) → friendly ssoError, no internals echoed", async () => {
    const start = await app.request("/api/v1/public/sso/start/fake");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    stageTokenFn(() => "irrelevant");
    const cb = await app.request(`/api/v1/public/sso/callback?code=BAD&state=${state}`);
    const loc = cb.headers.get("location") ?? "";
    expect(loc).toContain("ssoError");
    expect(loc).not.toContain("invalid_grant");
  });

  it("alg=none is refused outright", async () => {
    const unsigned = (payload: object) => {
      const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      return `${enc({ alg: "none", typ: "JWT" })}.${enc(payload)}.`;
    };
    await expect(
      verifyIdToken(unsigned({ iss: ISSUER, aud: "test-client", sub: "1", exp: Math.floor(Date.now() / 1000) + 60, nonce: "n" }), {
        issuer: ISSUER,
        clientId: "test-client",
        nonce: "n",
        jwks: [{ ...(jwk as { kty: string }), kid: KID }],
      }),
    ).rejects.toMatchObject({ status: 401 });
  });
});

describe("group mapping", () => {
  it("matchGroup semantics: exact and prefix wildcards", () => {
    expect(matchGroup("rack-admins", "rack-admins")).toBe(true);
    expect(matchGroup("rack-admins", "rack-users")).toBe(false);
    expect(matchGroup("ops:*", "ops")).toBe(true);
    expect(matchGroup("ops:*", "ops/infra")).toBe(true);
    expect(matchGroup("ops:*", "opsx")).toBe(false);
    expect(extractGroups({ groups: ["a", "b"] }, "groups")).toEqual(["a", "b"]);
    expect(extractGroups({ roles: "single" }, "roles")).toEqual(["single"]);
    expect(extractGroups({}, "groups")).toEqual([]);
  });

  it("engine: precedence wins, admin rows inert without allowSuperAdmin", async () => {
    const idp = await addConnection();
    await prisma.idpGroupMapping.create({ data: { idpId: idp.id, groupValue: "everyone", role: "viewer", precedence: 1 } });
    await prisma.idpGroupMapping.create({ data: { idpId: idp.id, groupValue: "ops:devs", role: "editor", precedence: 5 } });
    await prisma.idpGroupMapping.create({ data: { idpId: idp.id, groupValue: "rack-admins", role: "admin", precedence: 9, allowSuperAdmin: false } });
    expect(await computeMappedRole(idp.id, ["everyone", "ops:devs"])).toBe("editor");
    // Highest-precedence row is an inert admin → falls to next effective.
    expect(await computeMappedRole(idp.id, ["rack-admins", "everyone"])).toBe("viewer");
    await prisma.idpGroupMapping.updateMany({ where: { idpId: idp.id, role: "admin" }, data: { allowSuperAdmin: true } });
    expect(await computeMappedRole(idp.id, ["rack-admins"])).toBe("admin");
  });

  it("live SSO login applies mapping (and demotes on later login without the group)", async () => {
    const idp = await addConnection();
    await prisma.authPolicy.update({ where: { id: 1 }, data: { jitEnabled: true, groupMappingEnabled: true } });
    await prisma.idpGroupMapping.create({ data: { idpId: idp.id, groupValue: "rack-admins", role: "editor", precedence: 5, allowSuperAdmin: true } });
    const { loc } = await driveSso("sub-map", "mapped@sso.example", { groups: ["rack-admins"] });
    const cookie = await redeemOtt(ottFrom(loc)!);
    const me = (await (await app.request("/api/v1/me", { headers: authHeader(cookie) })).json()) as Record<string, any>;
    expect(me.role).toBe("editor");
    // Next login WITHOUT the group: mapping ON means the demotion is applied.
    const { loc: loc2 } = await driveSso("sub-map", "mapped@sso.example", { groups: [] });
    expect(loc2).toContain("ott=");
    const u = await prisma.user.findUnique({ where: { email: "mapped@sso.example" } });
    expect(u?.role).toBe("viewer");
  });

  it("preview endpoint runs the engine without writes", async () => {
    const idp = await addConnection();
    await prisma.authPolicy.update({ where: { id: 1 }, data: { groupMappingEnabled: true } });
    await prisma.idpGroupMapping.create({ data: { idpId: idp.id, groupValue: "everyone", role: "editor", precedence: 1 } });
    const r = await app.request("/api/v1/auth-admin/mappings/preview", {
      method: "POST",
      headers: { ...authHeader(adminCookie), "Content-Type": "application/json" },
      body: JSON.stringify({ idpId: idp.id, claimsJson: JSON.stringify({ groups: ["everyone", "other"] }) }),
    });
    const body = (await r.json()) as Record<string, any>;
    expect(r.status).toBe(200);
    expect(body.resolvedRole).toBe("editor");
    expect(body.matched).toHaveLength(1);
  });
});
