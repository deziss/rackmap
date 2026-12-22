/**
 * T4-AUTH passkeys. There is no WebAuthn authenticator in Node, so this file
 * ships a FAKE ONE: a small CBOR encoder plus authData assembly, driven by
 * real ES256 keypairs from node:crypto. Everything the server actually
 * enforces — clientData type/challenge/origin binding, rpIdHash, UP/UV flags,
 * the rawId-inside-signed-authData rule, packed self-attestation signature,
 * COSE-key import, sign-count clone detection, single-use challenges — runs
 * against genuine bytes, not against a mock of the verifier.
 *
 * Zero outbound traffic; zero new dependencies.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { loginAs, authHeader } from "./helpers.js";
import { rpIdFor, originFor } from "../modules/enterprise-auth/passkey.routes.js";

const app = await createApp();

// The server derives rpId/origin per request; with no Origin header it falls
// back to BETTER_AUTH_URL. Deriving them the same way here keeps the fake
// authenticator honest about the *actual* configuration under test (including
// a pinned AUTH_WEBAUTHN_RP_ID, if the environment sets one).
const ORIGIN = originFor(undefined);
const RP_ID = rpIdFor(undefined);

// ── minimal CBOR writer (the verifier ships the matching reader) ─────────────

function head(mt: number, ai: number): Buffer {
  if (ai < 24) return Buffer.from([(mt << 5) | ai]);
  if (ai < 0x100) return Buffer.from([(mt << 5) | 24, ai]);
  if (ai < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (mt << 5) | 25;
    b.writeUInt16BE(ai, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (mt << 5) | 26;
  b.writeUInt32BE(ai, 1);
  return b;
}

function cbor(v: unknown): Buffer {
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error("cbor: float unsupported");
    return v >= 0 ? head(0, v) : head(1, -1 - v);
  }
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8");
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const b = Buffer.from(v);
    return Buffer.concat([head(2, b.length), b]);
  }
  if (v === null) return Buffer.from([0xf6]);
  if (v instanceof Map) {
    const parts = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return Buffer.concat(parts);
  }
  if (Array.isArray(v)) {
    const parts = [head(4, v.length)];
    for (const item of v) parts.push(cbor(item));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: unsupported value ${typeof v}`);
}

// ── fake authenticator helpers ───────────────────────────────────────────────

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();

interface FakeKey {
  credentialId: Buffer;
  privatePem: string;
  jwk: { kty: string; crv: string; x: string; y: string };
  /** COSE EC2 key encoding of the public half. */
  cose: Buffer;
}

function makeEcKey(): FakeKey {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = (publicKey as KeyObject).export({ format: "jwk" }) as unknown as FakeKey["jwk"];
  return {
    credentialId: randomBytes(32),
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    jwk,
    cose: cbor(
      new Map<number, unknown>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, Buffer.from(jwk.x, "base64url")],
        [-3, Buffer.from(jwk.y, "base64url")],
      ]),
    ),
  };
}

/** DER ECDSA signature → RFC 7518 fixed-width r||s (what WebAuthn asserts). */
function derToRaw(der: Buffer, width: number): Buffer {
  if (der[0] !== 0x30) throw new Error("expected DER sequence");
  let i = 2;
  if (der[i] !== 0x02) throw new Error("expected INTEGER r");
  const rLen = der[i + 1]!;
  const r = der.subarray(i + 2, i + 2 + rLen);
  i += 2 + rLen;
  if (der[i] !== 0x02) throw new Error("expected INTEGER s");
  const sLen = der[i + 1]!;
  const s = der.subarray(i + 2, i + 2 + sLen);
  const trim = (b: Buffer) => {
    let k = 0;
    while (k < b.length - 1 && b[k] === 0) k++;
    return b.subarray(k);
  };
  const pad = (b: Buffer) => Buffer.concat([Buffer.alloc(width - trim(b).length), trim(b)]);
  return Buffer.concat([pad(r), pad(s)]);
}

function signEs256(pem: string, data: Buffer): Buffer {
  const sign = createSign("sha256");
  sign.update(data);
  sign.end();
  return sign.sign({ key: pem, dsaEncoding: "der" } as never);
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

function buildAuthData(opts: {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credential?: { id: Buffer; cose: Buffer };
}): Buffer {
  const headBuf = Buffer.alloc(37);
  opts.rpIdHash.copy(headBuf, 0);
  headBuf[32] = opts.flags;
  headBuf.writeUInt32BE(opts.signCount >>> 0, 33);
  if (!opts.credential) return headBuf;
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(opts.credential.id.length, 0);
  return Buffer.concat([headBuf, Buffer.alloc(16), idLen, opts.credential.id, opts.credential.cose]);
}

interface RegBodyParams {
  key: FakeKey;
  challenge: string;
  origin?: string;
  rpId?: string;
  rpIdHash?: Buffer;
  flags?: number;
  typ?: string;
  fmt?: string;
  signCount?: number;
  /** credential id to place INSIDE authData (defaults to the key's own). */
  signedCredentialId?: Buffer;
  /** flip a byte of the packed self-attestation signature */
  breakSelfAttestation?: boolean;
}

function buildRegistration(params: RegBodyParams) {
  const origin = params.origin ?? ORIGIN;
  const rpId = params.rpId ?? RP_ID;
  const rpIdHash = params.rpIdHash ?? sha256(Buffer.from(rpId, "utf8"));
  const clientData = b64u(
    Buffer.from(JSON.stringify({ type: params.typ ?? "webauthn.create", challenge: params.challenge, origin, crossOrigin: false })),
  );
  const authData = buildAuthData({
    rpIdHash,
    flags: params.flags ?? FLAG_UP | FLAG_UV | FLAG_AT,
    signCount: params.signCount ?? 1,
    credential: { id: params.signedCredentialId ?? params.key.credentialId, cose: params.key.cose },
  });
  const cdHash = sha256(Buffer.from(clientData, "base64url"));
  let att: Map<unknown, unknown>;
  if (params.fmt === "packed") {
    const der = signEs256(params.key.privatePem, Buffer.concat([authData, cdHash]));
    att = new Map<unknown, unknown>([
      ["fmt", "packed"],
      ["authData", authData],
      ["alg", -7],
      ["sig", params.breakSelfAttestation ? Buffer.concat([der.subarray(0, -1), Buffer.from([der[der.length - 1]! ^ 0xff])]) : der],
    ]);
  } else if (params.fmt === "tpm") {
    att = new Map<unknown, unknown>([
      ["fmt", "tpm"],
      ["authData", authData],
    ]);
  } else {
    att = new Map<unknown, unknown>([
      ["fmt", "none"],
      ["authData", authData],
    ]);
  }
  const rawId = b64u(params.key.credentialId);
  return {
    rawId,
    body: {
      name: "Test key",
      id: rawId,
      rawId,
      type: "public-key" as const,
      response: { attestationObject: b64u(cbor(att)), clientDataJSON: clientData },
    },
  };
}

interface AuthBodyParams {
  key: FakeKey;
  credentialIdB64u: string;
  challenge: string;
  origin?: string;
  rpId?: string;
  flags?: number;
  signCount?: number;
  typ?: string;
  badSignature?: boolean;
}

function buildAuthentication(params: AuthBodyParams) {
  const origin = params.origin ?? ORIGIN;
  const rpId = params.rpId ?? RP_ID;
  const clientData = b64u(
    Buffer.from(JSON.stringify({ type: params.typ ?? "webauthn.get", challenge: params.challenge, origin, crossOrigin: false })),
  );
  const authData = buildAuthData({
    rpIdHash: sha256(Buffer.from(rpId, "utf8")),
    flags: params.flags ?? FLAG_UP | FLAG_UV,
    signCount: params.signCount ?? 1,
  });
  const input = Buffer.concat([authData, sha256(Buffer.from(clientData, "base64url"))]);
  let raw = derToRaw(signEs256(params.key.privatePem, input), 32);
  if (params.badSignature) raw = Buffer.concat([raw.subarray(0, -1), Buffer.from([raw[raw.length - 1]! ^ 0x01])]);
  return {
    rawId: params.credentialIdB64u,
    body: {
      id: params.credentialIdB64u,
      rawId: params.credentialIdB64u,
      type: "public-key" as const,
      response: { authenticatorData: b64u(authData), clientDataJSON: clientData, signature: b64u(raw) },
    },
  };
}

/** End-to-end registration through the real routes. */
async function registerViaHttp(cookie: string, key: FakeKey, overrides: Partial<RegBodyParams> = {}) {
  const optRes = await app.request("/api/v1/passkeys/register/options", { method: "POST", headers: { ...authHeader(cookie) } });
  expect(optRes.status, "register/options failed").toBe(200);
  const options = (await optRes.json()) as { challenge: string };
  const { body } = buildRegistration({ key, challenge: options.challenge, ...overrides });
  return app.request("/api/v1/passkeys/register/verify", {
    method: "POST",
    headers: { ...authHeader(cookie), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function authenticationOptions(payload: unknown) {
  const res = await app.request("/api/v1/passkeys/authenticate/options", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const json = res.ok ? ((await res.json()) as Record<string, any>) : {};
  return { res, options: json as { challenge?: string; userVerification?: string }, body: json };
}

function authenticationVerify(body: unknown) {
  return app.request("/api/v1/passkeys/authenticate/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function redeemOtt(token: string): Promise<string> {
  const res = await app.request("/api/auth/one-time-token/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  expect(res.status, `OTT verify failed: ${await res.text()}`).toBe(200);
  return (res.headers.getSetCookie?.() ?? [])
    .map((p) => p.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

/** A user + passkey row installed directly, for cases (banned, sign-count)
 *  that should not depend on the happy registration path. */
async function seedRawUser(email: string, extra: Record<string, unknown> = {}) {
  const key = makeEcKey();
  const user = await prisma.user.create({
    data: { id: randomUUID(), name: email.split("@")[0] ?? email, email, role: "viewer", ...extra },
  });
  const row = await prisma.passkey.create({
    data: { userId: user.id, name: "seeded", credentialId: b64u(key.credentialId), publicKeyCbor: JSON.stringify(key.jwk) },
  });
  return { user, key, row };
}

let viewerCookie = "";
const EMAILS = ["pk-seed1@example.test", "pk-seed2@example.test", "pk-seed3@example.test", "pk-seed4@example.test"];

beforeAll(async () => {
  viewerCookie = await loginAs(app, "viewer");
});

async function cleanup() {
  const users = await prisma.user.findMany({ where: { email: { in: [...EMAILS, "viewer@inventory.local"] } }, select: { id: true } });
  await prisma.passkey.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } });
  await prisma.user.deleteMany({ where: { email: { in: EMAILS } } });
  await prisma.verification.deleteMany({ where: { identifier: { startsWith: "passkey-" } } });
  await prisma.user.updateMany({ where: { email: "viewer@inventory.local" }, data: { banned: false, banReason: null, mfaDeadlineAt: null } });
  await prisma.authPolicy.update({ where: { id: 1 }, data: { mfaRequired: false, mfaEnabledAt: null, mfaGraceDays: 14 } }).catch(() => undefined);
}

beforeEach(cleanup);
afterAll(cleanup);

// ── configuration sanity ─────────────────────────────────────────────────────

describe("passkey relying party config", () => {
  it("derives a usable rpId and origin with no Origin header present", () => {
    expect(RP_ID).toBeTruthy();
    expect(ORIGIN).toMatch(/^https?:\/\//);
    expect(new URL(ORIGIN).hostname).toBeTruthy();
  });

  it("an explicit Origin header becomes the expected origin exactly (no suffix games)", () => {
    expect(originFor("https://rack.example")).toBe("https://rack.example");
    expect(originFor("https://rack.example/")).toBe("https://rack.example");
    expect(rpIdFor("https://rack.example:8443")).toBe("rack.example");
  });
});

// ── registration ─────────────────────────────────────────────────────────────

describe("passkey registration", () => {
  it("needs a session for list, options and verify", async () => {
    expect((await app.request("/api/v1/passkeys")).status).toBe(401);
    expect((await app.request("/api/v1/passkeys/register/options", { method: "POST" })).status).toBe(401);
    expect(
      (
        await app.request("/api/v1/passkeys/register/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "x",
            id: "aaaaaaaaaaaa",
            rawId: "aaaaaaaaaaaa",
            type: "public-key",
            response: { attestationObject: "aaaaaaaaaaaaaaaaaaaaaaaaaa", clientDataJSON: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
          }),
        })
      ).status,
    ).toBe(401);
  });

  it("options returns a WebAuthn shape and stores a single-use challenge", async () => {
    const res = await app.request("/api/v1/passkeys/register/options", { method: "POST", headers: authHeader(viewerCookie) });
    const options = (await res.json()) as Record<string, any>;
    expect(res.status).toBe(200);
    expect(options.challenge).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(options.rp.id).toBe(RP_ID);
    expect(options.attestation).toBe("none");
    expect(options.authenticatorSelection.userVerification).toBe("required");
    expect(options.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toContain(-7);
    const row = await prisma.verification.findFirst({ where: { identifier: { startsWith: "passkey-reg:" } } });
    expect(row?.value).toBe(options.challenge);
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("registers a fmt=none credential, stores an importable key, audits it", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key);
    const body = (await res.json()) as Record<string, any>;
    expect(res.status).toBe(201);
    const stored = await prisma.passkey.findUnique({ where: { credentialId: b64u(key.credentialId) } });
    expect(stored).not.toBeNull();
    expect(String(body.id)).toBe(String(stored!.id));
    const jwk = JSON.parse(stored!.publicKeyCbor) as { kty: string; crv: string };
    expect([jwk.kty, jwk.crv]).toEqual(["EC", "P-256"]);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.passkey_create", entityId: String(stored!.id) } });
    expect(audit).not.toBeNull();
    const list = (await (await app.request("/api/v1/passkeys", { headers: authHeader(viewerCookie) })).json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]!["name"]).toBe("Test key");
  });

  it("accepts a packed self-attestation whose signature checks out", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { fmt: "packed" });
    expect(res.status).toBe(201);
  });

  it("rejects a packed self-attestation with a flipped signature byte", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { fmt: "packed", breakSelfAttestation: true });
    expect(res.status).toBe(401);
    expect(await prisma.passkey.findUnique({ where: { credentialId: b64u(key.credentialId) } })).toBeNull();
  });

  it("refuses an attestation format it cannot verify (tpm)", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { fmt: "tpm" });
    expect(res.status).toBe(401);
    expect((await res.json()) as Record<string, any>).toMatchObject({ error: { code: "UNAUTHORIZED" } });
  });

  it("rejects a wrong challenge", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { challenge: "AAAA".repeat(11) });
    expect(res.status).toBe(401);
  });

  it("the challenge is single-use: replaying the verify body fails", async () => {
    const key = makeEcKey();
    const optRes = await app.request("/api/v1/passkeys/register/options", { method: "POST", headers: authHeader(viewerCookie) });
    const options = (await optRes.json()) as { challenge: string };
    const { body } = buildRegistration({ key, challenge: options.challenge });
    const post = () =>
      app.request("/api/v1/passkeys/register/verify", {
        method: "POST",
        headers: { ...authHeader(viewerCookie), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(401);
  });

  it("rejects a clientData origin that is not this deployment", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { origin: "https://attacker.example" });
    expect(res.status).toBe(401);
  });

  it("rejects a rpIdHash for a different relying party", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { rpIdHash: sha256(Buffer.from("other.example", "utf8")) });
    expect(res.status).toBe(401);
  });

  it("rejects a ceremony without user verification (UV flag)", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { flags: FLAG_UP | FLAG_AT });
    expect(res.status).toBe(401);
  });

  it("rejects a ceremony without user presence (UP flag)", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { flags: FLAG_UV | FLAG_AT });
    expect(res.status).toBe(401);
  });

  it("rejects a registration clientData typed as an assertion (cross-ceremony replay)", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { typ: "webauthn.get" });
    expect(res.status).toBe(401);
  });

  it("rejects a rawId that does not match the credential id inside signed authData", async () => {
    const key = makeEcKey();
    const res = await registerViaHttp(viewerCookie, key, { signedCredentialId: randomBytes(32) });
    expect(res.status).toBe(401);
  });

  it("one credential cannot be enrolled under a second account", async () => {
    const key = makeEcKey();
    expect((await registerViaHttp(viewerCookie, key)).status).toBe(201);
    const adminCookie = await loginAs(app, "admin");
    const second = await registerViaHttp(adminCookie, key);
    expect(second.status).toBe(409);
    const rows = await prisma.passkey.findMany({ where: { credentialId: b64u(key.credentialId) } });
    expect(rows).toHaveLength(1);
  });

  it("excludeCredentials grows as keys are added", async () => {
    await registerViaHttp(viewerCookie, makeEcKey());
    await registerViaHttp(viewerCookie, makeEcKey());
    const res = await app.request("/api/v1/passkeys/register/options", { method: "POST", headers: authHeader(viewerCookie) });
    const options = (await res.json()) as { excludeCredentials: unknown[] };
    expect(options.excludeCredentials).toHaveLength(2);
  });

  it("lists only my own keys and deletes only my own keys", async () => {
    const mine = makeEcKey();
    const mineId = (await (await registerViaHttp(viewerCookie, mine)).json()) as { id: string };
    const other = await seedRawUser(EMAILS[0]!);
    expect((await app.request(`/api/v1/passkeys/${other.row.id}`, { method: "DELETE", headers: authHeader(viewerCookie) })).status).toBe(404);
    expect((await app.request(`/api/v1/passkeys/${mineId.id}`, { method: "DELETE", headers: authHeader(viewerCookie) })).status).toBe(200);
    expect(await prisma.passkey.findUnique({ where: { id: Number(mineId.id) } })).toBeNull();
    expect(await prisma.auditLog.findFirst({ where: { action: "auth.passkey_delete", entityId: String(mineId.id) } })).not.toBeNull();
  });

  it("a bogus delete id is 404, not a crash", async () => {
    for (const id of ["abc", "-1", "99999999", "1.5"]) {
      expect((await app.request(`/api/v1/passkeys/${id}`, { method: "DELETE", headers: authHeader(viewerCookie) })).status).toBe(404);
    }
  });
});

// ── sessionless sign-in ──────────────────────────────────────────────────────

describe("passkey sign-in", () => {
  it("authenticate/options works without a session and targets the account's keys by email", async () => {
    const { user, row } = await seedRawUser(EMAILS[1]!);
    const { res, options, body } = await authenticationOptions({ email: user.email });
    expect(res.status).toBe(200);
    expect(options.challenge).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(options.userVerification).toBe("required");
    expect(body.allowCredentials).toEqual([{ id: row.credentialId, type: "public-key" }]);
  });

  it("full ceremony yields a one-time token that redeems into a real session", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[2]!);
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge! });
    const verify = await authenticationVerify(body);
    const verifyText = await verify.text();
    expect(verify.status, verifyText).toBe(200);
    const res = JSON.parse(verifyText) as { ott: string; userId: string };
    expect(res.userId).toBe(user.id);
    const cookie = await redeemOtt(res.ott);
    const me = (await (await app.request("/api/v1/me", { headers: authHeader(cookie) })).json()) as Record<string, any>;
    expect(me.email).toBe(user.email);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.sign_in_passkey" }, orderBy: { id: "desc" } });
    expect(audit!.actorId).toBe(user.id);
    // One-shot: the OTT verification row is gone after redemption.
    expect(await prisma.verification.findFirst({ where: { identifier: { startsWith: "one-time-token:" } } })).toBeNull();
  });

  it("the same assertion cannot be replayed (challenge consumed before crypto)", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[3]!);
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge! });
    expect((await authenticationVerify(body)).status).toBe(200);
    expect((await authenticationVerify(body)).status).toBe(401);
  });

  it("a bad signature is refused and audited as a failed attempt", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[0]!);
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge!, badSignature: true });
    expect((await authenticationVerify(body)).status).toBe(401);
    const audit = await prisma.auditLog.findFirst({ where: { action: "auth.passkey_authenticate" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.afterJson as string)).toMatchObject({ ok: false });
  });

  it("a UV-less assertion is refused", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[1]!);
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge!, flags: FLAG_UP });
    expect((await authenticationVerify(body)).status).toBe(401);
  });

  it("a registration-typed clientData cannot be used to sign in", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[2]!);
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge!, typ: "webauthn.create" });
    expect((await authenticationVerify(body)).status).toBe(401);
  });

  it("a foreign origin and a foreign rp are both refused", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[3]!);
    const { options } = await authenticationOptions({ email: user.email });
    const bad = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge!, origin: "https://evil.example" });
    expect((await authenticationVerify(bad.body)).status).toBe(401);
    const { options: o2 } = await authenticationOptions({ email: user.email });
    const badRp = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: o2.challenge!, rpId: "evil.example" });
    expect((await authenticationVerify(badRp.body)).status).toBe(401);
  });

  it("an unknown credential id is refused after the challenge is burned", async () => {
    const { options } = await authenticationOptions({});
    const key = makeEcKey();
    const { body } = buildAuthentication({ key, credentialIdB64u: b64u(key.credentialId), challenge: options.challenge! });
    expect((await authenticationVerify(body)).status).toBe(401);
    expect(await prisma.verification.findFirst({ where: { identifier: `passkey-auth:${options.challenge}` } })).toBeNull();
  });

  it("a disabled account cannot sign in with a valid passkey", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[1]!, { banned: true, banReason: "offboarded" });
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge! });
    const res = await authenticationVerify(body);
    expect(res.status).toBe(403);
    expect((await res.json()) as Record<string, any>).toMatchObject({ error: { code: "FORBIDDEN" } });
  });

  it("malformed clientDataJSON is a 4xx, never a 500", async () => {
    const r1 = await authenticationVerify({
      id: "a".repeat(20),
      rawId: "a".repeat(20),
      type: "public-key",
      response: { authenticatorData: "a".repeat(60), clientDataJSON: "!!!not base64!!!", signature: "a".repeat(20) },
    });
    expect([400, 401, 422]).toContain(r1.status);
    const r2 = await authenticationVerify({
      id: "a".repeat(20),
      rawId: "a".repeat(20),
      type: "public-key",
      response: { authenticatorData: "a".repeat(60), clientDataJSON: Buffer.from(`{oops${"x".repeat(60)}}`).toString("base64url"), signature: "a".repeat(20) },
    });
    expect(r2.status).toBe(401);
  });

  it("a decreasing sign counter raises the clone alarm but still signs in", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[2]!);
    await prisma.passkey.update({ where: { id: row.id }, data: { signCount: BigInt(500) } });
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge!, signCount: 7 });
    const verify = await authenticationVerify(body);
    const vt = await verify.text();
    expect(verify.status, vt).toBe(200);
    const alarm = await prisma.auditLog.findFirst({ where: { action: "security.sign_count_anomaly", entityId: String(row.id) }, orderBy: { id: "desc" } });
    expect(alarm).not.toBeNull();
    expect(JSON.parse(alarm!.afterJson as string)).toMatchObject({ stored: 500, seen: 7, userId: user.id });
    const after = await prisma.passkey.findUnique({ where: { id: row.id } });
    expect(Number(after!.signCount)).toBe(500); // never decreases
    expect(after!.lastUsedAt).not.toBeNull();
  });

  it("a normal increasing counter advances the stored value without an alarm", async () => {
    const { user, key, row } = await seedRawUser(EMAILS[3]!);
    for (const count of [5, 6]) {
      const { options } = await authenticationOptions({ email: user.email });
      const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge!, signCount: count });
      expect((await authenticationVerify(body)).status).toBe(200);
    }
    expect(Number((await prisma.passkey.findUnique({ where: { id: row.id } }))!.signCount)).toBe(6);
    expect(await prisma.auditLog.findFirst({ where: { action: "security.sign_count_anomaly", entityId: String(row.id) } })).toBeNull();
  });

  it("allowCredentials honoured: names drive the ceremony without an email", async () => {
    const { key, row } = await seedRawUser(EMAILS[1]!);
    const { options } = await authenticationOptions({ names: [row.credentialId] });
    expect(options.challenge).toBeTruthy();
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge! });
    expect((await authenticationVerify(body)).status).toBe(200);
  });

  it("an unknown email yields no allowCredentials", async () => {
    const res = await app.request("/api/v1/passkeys/authenticate/options", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "ghost@nowhere.example" }),
    });
    const body = (await res.json()) as { allowCredentials: unknown[] };
    expect(res.status).toBe(200);
    expect(body.allowCredentials).toEqual([]);
  });

  it("oversized / malformed options payloads are refused", async () => {
    expect((await authenticationOptions({ names: ["short"] })).res.status).toBe(400);
    expect((await authenticationOptions({ names: Array.from({ length: 21 }, (_, i) => `key-${i}-${"z".repeat(10)}`) })).res.status).toBe(400);
  });

  it("an active MFA policy stamps the deadline for a passkey login (grace bookkeeping)", async () => {
    const anchored = new Date("2026-01-01T00:00:00Z");
    await prisma.authPolicy.update({ where: { id: 1 }, data: { mfaRequired: true, mfaEnabledAt: anchored, mfaGraceDays: 7 } });
    const { user, key, row } = await seedRawUser(EMAILS[2]!);
    const { options } = await authenticationOptions({ email: user.email });
    const { body } = buildAuthentication({ key, credentialIdB64u: row.credentialId, challenge: options.challenge! });
    expect((await authenticationVerify(body)).status).toBe(200);
    const after = await prisma.user.findUnique({ where: { id: user.id } });
    expect(after!.mfaDeadlineAt?.toISOString()).toBe(new Date(anchored.getTime() + 7 * 86_400_000).toISOString());
  });
});
