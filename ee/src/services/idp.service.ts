// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { createHash, createPublicKey, createSign, randomBytes, randomUUID, verify as cryptoVerify } from "node:crypto";
import { prisma } from "@inv/api/src/db.js";
import { env } from "@inv/api/src/env.js";
import { AppError } from "@inv/api/src/lib/errors.js";
import { getBounded, postJson, OutboundBlockedError, OutboundNetworkError } from "@inv/api/src/lib/outbound-http.js";
import { encryptPasswordWithVault, decryptPasswordWithVault } from "@inv/api/src/services/vault.service.js";
import { currentVaultSessionToken } from "@inv/api/src/lib/vault-context.js";
import { writeAuditDirect } from "@inv/api/src/lib/audit.js";
import { getEnforcementPolicy, type EnforcementPolicy } from "@inv/api/src/services/auth-policy.service.js";
import type { CreateIdpConnectionInput, IdpConnection, UpdateIdpConnectionInput, GroupMappingPreview } from "@inv/shared";

/**
 * T4-AUTH OIDC relying-party layer + IdP connection CRUD.
 *
 * ── Why hand-rolled instead of better-auth's genericOAuth ──────────────────
 * genericOAuth takes a *static* provider config baked into the betterAuth
 * options at boot. Ours lives in the database with vault-sealed secrets,
 * changes without a restart, supports N providers, and the brief wants our own
 * JIT/group-mapping/enforcement logic in the callback path — none of which fit
 * inside a plugin we do not control. The flow below is the standard
 * authorization-code + PKCE + discovery + JWKS dance and is deliberately small:
 * every outbound hop goes through the "idp" outbound rule, tokens are verified
 * against the issuer's own JWKS (RS256/ES256 only — the alg is read from the
 * token header and must match the JWK type, so `alg:none` and the key-confusion
 * HS256-from-public-key attack are structurally refused), and iss/aud/exp/
 * nonce are all pinned. The fake IdP in the test suite is an http server on
 * loopback speaking the same protocol — no internet egress in tests.
 *
 * ── Sealed secrets ─────────────────────────────────────────────────────────
 * `secretEnc` uses the same vault envelope as NetBox/object-store credentials:
 * the DEK only exists while the system vault is unlocked, so a stolen DB dump
 * is not a stolen IdP client secret, and every DTO exposes `hasSecret` only.
 * A side effect worth documenting: while the vault is LOCKED an SSO login for
 * a confidential client cannot complete (nothing can decrypt the secret to
 * exchange the code); PKCE public clients (secretless) keep working. That is
 * the correct fail direction — locking the vault is an emergency brake for SSO.
 */

const CLOCK_SKEW_SECONDS = 120;
const JWKS_MAX_BYTES = 256 * 1024;
const DISCOVERY_MAX_BYTES = 64 * 1024;

// ── DTO mapping ──────────────────────────────────────────────────────────────

type IdpRow = NonNullable<Awaited<ReturnType<typeof prisma.idpConnection.findFirst>>>;

export function toIdpDto(r: IdpRow): IdpConnection {
  return {
    id: r.id,
    providerId: r.providerId,
    displayName: r.displayName,
    issuer: r.issuer,
    clientId: r.clientId,
    scopes: r.scopes.split(/\s+/).filter(Boolean),
    subjectClaim: r.subjectClaim,
    groupClaim: r.groupClaim,
    jitUpdateProfile: r.jitUpdateProfile,
    enabled: r.enabled,
    hasSecret: r.secretEnc !== null && r.secretEnc !== "",
    lastCheckAt: r.lastCheckAt ? r.lastCheckAt.toISOString() : null,
    lastCheckOk: r.lastCheckOk,
    lastCheckNote: r.lastCheckNote,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** Secret-free projection for audit payloads (redact() only knows
 *  passwordEnc/password; secretEnc must be hand-excluded everywhere). */
export function idpAuditProjection(r: IdpRow | null) {
  if (!r) return null;
  return {
    id: r.id,
    providerId: r.providerId,
    displayName: r.displayName,
    issuer: r.issuer,
    clientId: r.clientId,
    scopes: r.scopes,
    enabled: r.enabled,
    subjectClaim: r.subjectClaim,
    groupClaim: r.groupClaim,
    jitUpdateProfile: r.jitUpdateProfile,
  };
}

export async function listIdps(): Promise<IdpConnection[]> {
  const rows = await prisma.idpConnection.findMany({ orderBy: { displayName: "asc" } });
  return rows.map(toIdpDto);
}

export async function getIdp(id: number): Promise<IdpConnection> {
  const r = await prisma.idpConnection.findUnique({ where: { id } });
  if (!r) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  return toIdpDto(r);
}

export async function getIdpRow(id: number): Promise<IdpRow> {
  const r = await prisma.idpConnection.findUnique({ where: { id } });
  if (!r) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  return r;
}

async function sealSecret(plain: string | undefined | null): Promise<string | null> {
  if (plain === undefined || plain === null || plain === "") return null;
  const token = currentVaultSessionToken();
  if (!token) throw new AppError("CONFLICT", "System vault is locked; unlock it before storing an IdP secret", 409);
  return encryptPasswordWithVault(plain, token);
}

export async function unsealSecret(secretEnc: string | null): Promise<string | null> {
  if (!secretEnc) return null;
  return decryptPasswordWithVault(secretEnc, currentVaultSessionToken());
}

/**
 * Create: sealed insert, then a discovery probe (skipProbe for imports/tests).
 * The probe result lands on the row either way — a connection nobody ever
 * tested shows lastCheckOk=null and the UI nudges a test run.
 */
export async function createIdp(input: CreateIdpConnectionInput, opts: { skipProbe?: boolean } = {}): Promise<IdpConnection> {
  const scopes = normalizeScopes(input.scopes);
  const secretEnc = await sealSecret(input.clientSecret);
  try {
    const row = await prisma.idpConnection.create({
      data: {
        providerId: input.providerId,
        displayName: input.displayName,
        issuer: trimSlash(input.issuer),
        clientId: input.clientId,
        secretEnc,
        scopes,
        subjectClaim: input.subjectClaim,
        groupClaim: input.groupClaim,
        jitUpdateProfile: input.jitUpdateProfile,
        enabled: input.enabled,
      },
    });
    if (!opts.skipProbe) await probeIdp(row.id);
    return await getIdp(row.id);
  } catch (e) {
    if (e && typeof e === "object" && (e as { code?: string }).code === "P2002") {
      throw new AppError("CONFLICT", `Provider id "${input.providerId}" already exists`, 409);
    }
    throw e;
  }
}

export async function updateIdp(id: number, input: UpdateIdpConnectionInput): Promise<IdpConnection> {
  const existing = await prisma.idpConnection.findUnique({ where: { id } });
  if (!existing) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  let secretEnc = existing.secretEnc;
  if (input.clientSecret !== undefined) {
    secretEnc = input.clientSecret === "" ? null : await sealSecret(input.clientSecret);
  }
  const row = await prisma.idpConnection.update({
    where: { id },
    data: {
      displayName: input.displayName ?? existing.displayName,
      issuer: input.issuer ? trimSlash(input.issuer) : existing.issuer,
      clientId: input.clientId ?? existing.clientId,
      scopes: input.scopes ? normalizeScopes(input.scopes) : existing.scopes,
      subjectClaim: input.subjectClaim ?? existing.subjectClaim,
      groupClaim: input.groupClaim ?? existing.groupClaim,
      jitUpdateProfile: input.jitUpdateProfile ?? existing.jitUpdateProfile,
      enabled: input.enabled ?? existing.enabled,
      secretEnc,
    },
  });
  // Changing issuer/clientId invalidates the previous probe result.
  if ((input.issuer && input.issuer !== existing.issuer) || (input.clientId && input.clientId !== existing.clientId)) {
    const reset = await prisma.idpConnection.update({ where: { id }, data: { lastCheckAt: null, lastCheckOk: null, lastCheckNote: null } });
    return toIdpDto(reset);
  }
  return toIdpDto(row);
}

export async function deleteIdp(id: number): Promise<void> {
  const existing = await prisma.idpConnection.findUnique({ where: { id } });
  if (!existing) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  // Cascade removes ExternalIdentity + group mappings. Users persist (that is
  // the whole JIT point); removing an IdP must not mass-delete accounts.
  await prisma.idpConnection.delete({ where: { id } });
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, "");
}
function normalizeScopes(scopes: string[]): string {
  const set = new Set(scopes.map((s) => s.trim()).filter(Boolean));
  set.add("openid");
  return [...set].join(" ");
}

// ── Discovery / connection test ──────────────────────────────────────────────

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  id_token_signing_alg_values_supported?: string[];
  code_challenge_methods_supported?: string[];
}

async function idpGet(url: string, maxResponseBytes = DISCOVERY_MAX_BYTES): Promise<unknown> {
  const res = await getBounded(url, { rule: "idp", maxResponseBytes, timeoutMs: env.AUTH_IDP_TIMEOUT_MS });
  if (res.status < 200 || res.status >= 300) {
    throw new AppError("UPSTREAM", `IdP returned HTTP ${res.status}`, 502);
  }
  try {
    return JSON.parse(res.body);
  } catch {
    throw new AppError("UPSTREAM", "IdP returned non-JSON", 502);
  }
}

/**
 * Run OIDC discovery against a connection. The issuer in the response MUST
 * match the stored issuer exactly: a discovery document naming a different
 * issuer is a provider mix-up (or someone redirecting trust) and the OIDC
 * spec says the client terminates. Throws AppError("UPSTREAM") on any failure;
 * `probeIdp` catches and records instead.
 */
export async function discoverIdp(connection: { issuer: string }): Promise<OidcDiscovery> {
  const doc = (await idpGet(`${trimSlash(connection.issuer)}/.well-known/openid-configuration`)) as Partial<OidcDiscovery> | null;
  if (!doc || typeof doc !== "object") throw new AppError("UPSTREAM", "Discovery document missing", 502);
  if (typeof doc.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string" || typeof doc.jwks_uri !== "string") {
    throw new AppError("UPSTREAM", "Discovery document is missing required endpoints", 502);
  }
  if (trimSlash(String(doc.issuer ?? "")) !== trimSlash(connection.issuer)) {
    throw new AppError("UPSTREAM", "Discovery document issuer does not match the configured issuer", 502);
  }
  for (const u of [doc.authorization_endpoint, doc.token_endpoint, doc.jwks_uri]) {
    if (!/^https:\/\//.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(u)) {
      throw new AppError("UPSTREAM", "IdP endpoints must be https (http only for localhost)", 502);
    }
  }
  return doc as OidcDiscovery;
}

/**
 * Admin "test connection". Records the outcome on the row (the route audits
 * with the actor's ctx). Never throws for reachability/policy failures — the
 * whole point is to surface them as data in the list view.
 */
export async function probeIdp(id: number): Promise<IdpConnection> {
  const r = await prisma.idpConnection.findUnique({ where: { id } });
  if (!r) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  let ok = false;
  let note = "";
  try {
    const doc = await discoverIdp(r);
    const jwks = (await idpGet(doc.jwks_uri, JWKS_MAX_BYTES)) as { keys?: unknown[] };
    const n = Array.isArray(jwks?.keys) ? jwks.keys.length : 0;
    if (n === 0) throw new AppError("UPSTREAM", "JWKS contains no keys", 502);
    ok = true;
    note = `discovery ok, ${n} signing key(s)`;
    if (!(doc.code_challenge_methods_supported ?? []).includes("S256")) note += "; provider does not advertise PKCE S256 (public clients may fail)";
  } catch (e) {
    note = describeProbeFailure(e);
  }
  await prisma.idpConnection.update({
    where: { id },
    data: { lastCheckAt: new Date(), lastCheckOk: ok, lastCheckNote: note.slice(0, 400) },
  });
  return getIdp(id);
}

/** Redacted on purpose: OutboundBlockedError messages are written to avoid
 *  echoing URLs precisely because probe notes show up in the UI, and a raw
 *  network error can carry an address. Keep failures categorical. */
export function describeProbeFailure(e: unknown): string {
  if (e instanceof OutboundBlockedError) return "blocked by outbound policy (AUTH_IDP_OUTBOUND_*)";
  if (e instanceof OutboundNetworkError) return "network failure / timeout";
  if (e instanceof AppError) return e.message;
  return "unexpected error";
}

// ── Authorization request (PKCE + state + nonce) ────────────────────────────

/** Redirect URI is fixed per deployment (env PUBLIC_BASE_URL, else the
 *  request origin) — the OAuth BCP allow-list rule: the redirect_uri used at
 *  start and callback is always *this server's* constant, never anything the
 *  IdP or browser controls. */
export function redirectUri(requestOrigin?: string): string {
  const base = (env.PUBLIC_BASE_URL || requestOrigin || "http://localhost:3000").replace(/\/+$/, "");
  return `${base}/api/v1/public/sso/callback`;
}

function sanitizeReturnTo(v: string | null): string | null {
  if (!v) return null;
  // Site-relative paths only; no protocol-relative "//host".
  return v.startsWith("/") && !v.startsWith("//") && v.length <= 200 ? v : null;
}

/**
 * Builds the IdP authorize URL and stashes {idpId, verifier, nonce, returnTo}
 * in a Verification row ("sso-flow:<state>", TTL 10 min). The state is the
 * only thing that crosses the browser between start and callback; the PKCE
 * verifier never touches the user agent. Same one-shot Verification-table
 * mechanics the OTT plugin uses.
 */
export async function startSsoFlow(connectionId: number, returnTo: string | null, requestOrigin?: string): Promise<{ redirect: string }> {
  const r = await prisma.idpConnection.findUnique({ where: { id: connectionId } });
  if (!r || !r.enabled) throw new AppError("NOT_FOUND", "IdP connection not found or disabled", 404);
  const doc = await discoverIdp(r);

  const state = randomBytes(24).toString("base64url");
  const nonce = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  await prisma.verification.create({
    data: {
      id: randomBytes(24).toString("base64url"), // see session-handoff.ts: verification ids are minted by callers
      identifier: `sso-flow:${state}`,
      value: JSON.stringify({ idpId: r.id, verifier, nonce, returnTo: sanitizeReturnTo(returnTo), redirectUri: redirectUri(requestOrigin) }),
      expiresAt: new Date(Date.now() + 10 * 60_000),
    },
  });

  const url = new URL(doc.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", r.clientId);
  url.searchParams.set("redirect_uri", redirectUri(requestOrigin));
  url.searchParams.set("scope", r.scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { redirect: url.toString() };
}

// ── Token verification ───────────────────────────────────────────────────────

interface Jwk {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
}

const RSA_ALGS = ["RS256", "RS384", "RS512"];
const EC_ALGS = ["ES256", "ES384"];

/** RFC 7518 §3.4: JWS ECDSA signatures are the fixed-width concatenation of
 *  r and s. node:crypto's ECDSA verification wants DER. Convert; a wrong-width
 *  input throws, which the caller treats as "this key did not verify". */
function jwtEcdsaSigToDer(sig: Buffer, alg: string): Buffer {
  const half = alg === "ES256" ? 32 : 30;
  if (sig.length !== half * 2) throw new Error("bad ECDSA signature width");
  const encodeInt = (i: Buffer): Buffer => {
    const buf = Buffer.from(i);
    let start = 0;
    while (start < buf.length - 1 && buf[start] === 0) start++;
    const body = buf.subarray(start);
    const prefixed = body[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body;
    return Buffer.concat([Buffer.from([0x02, prefixed.length]), prefixed]);
  };
  const r = encodeInt(sig.subarray(0, half));
  const s = encodeInt(sig.subarray(half));
  const body = Buffer.concat([r, s]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

async function fetchJwks(jwksUri: string): Promise<Jwk[]> {
  const doc = (await idpGet(jwksUri, JWKS_MAX_BYTES)) as { keys?: Jwk[] };
  return Array.isArray(doc?.keys) ? doc.keys : [];
}

/**
 * Verify a JWS compact id_token and return its payload. Refused outright:
 * "none" and any HMAC (HS*) — accepting HMAC verification with a provider's
 * public key is the classic key-confusion attack — and PS* (no demand from
 * Keycloak/Entra/Google/Okta and no reason to widen the crypto surface).
 */
export async function verifyIdToken(
  idToken: string,
  opts: { issuer: string; clientId: string; nonce: string; jwks: Jwk[] },
): Promise<Record<string, unknown>> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new AppError("UNAUTHORIZED", "Malformed id_token", 401);
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  } catch {
    throw new AppError("UNAUTHORIZED", "Malformed id_token", 401);
  }
  const alg = header.alg ?? "";
  if (!RSA_ALGS.includes(alg) && !EC_ALGS.includes(alg)) {
    throw new AppError("UNAUTHORIZED", "id_token signature algorithm not allowed", 401);
  }
  const candidates = opts.jwks.filter(
    (k) => (!header.kid || k.kid === header.kid) && (k.kty === "RSA" ? RSA_ALGS : k.kty === "EC" ? EC_ALGS : []).includes(alg),
  );
  if (candidates.length === 0) throw new AppError("UNAUTHORIZED", "No matching IdP signing key", 401);
  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2]!, "base64url");
  let verified = false;
  for (const jwk of candidates) {
    try {
      const key = createPublicKey({ key: jwk as never, format: "jwk" });
      // Re-bind alg to the *parsed* key type: a JWK lying about kty must not
      // get to validate an algorithm its real key type cannot provide.
      const kt = key.asymmetricKeyType;
      if (alg.startsWith("RS") && kt !== "rsa") continue;
      if (alg.startsWith("ES") && kt !== "ec") continue;
      const digest = alg.endsWith("256") ? "sha256" : alg.endsWith("384") ? "sha384" : "sha512";
      // RFC 7518 encodes ECDSA signatures as fixed-width r||s; node:crypto
      // verifies ECDSA over DER. Converting (rather than refusing ES*) keeps
      // the algorithm set honest — the fake IdP exercises both paths.
      const sig = kt === "ec" ? jwtEcdsaSigToDer(signature, alg) : signature;
      if (cryptoVerify(digest as never, Buffer.from(signingInput), key as never, sig)) {
        verified = true;
        break;
      }
    } catch {
      // Malformed/unsupported JWK entry: skip it, providers ship mixed sets.
      continue;
    }
  }
  if (!verified) throw new AppError("UNAUTHORIZED", "id_token signature invalid", 401);

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === "number" && payload.exp + CLOCK_SKEW_SECONDS < now) throw new AppError("UNAUTHORIZED", "id_token expired", 401);
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > now) throw new AppError("UNAUTHORIZED", "id_token not yet valid", 401);
  if (typeof payload.iat === "number" && payload.iat - CLOCK_SKEW_SECONDS > now) throw new AppError("UNAUTHORIZED", "id_token issued in the future", 401);
  if (trimSlash(String(payload.iss ?? "")) !== trimSlash(opts.issuer)) throw new AppError("UNAUTHORIZED", "id_token issuer mismatch", 401);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.map(String).includes(opts.clientId)) throw new AppError("UNAUTHORIZED", "id_token audience mismatch", 401);
  if (payload.nonce !== opts.nonce) throw new AppError("UNAUTHORIZED", "id_token nonce mismatch", 401);
  return payload;
}

// ── Callback orchestration ───────────────────────────────────────────────────

export interface SsoCallbackResult {
  userId: string;
  email: string;
  role: string;
  status: "active" | "pending";
  returnTo: string | null;
  provisioned: boolean;
  /** True when the local user has twoFactorEnabled and the flow can complete. */
  mfaEnforced: boolean;
}

/**
 * The full callback: consume flow state → code+PKCE token exchange → id_token
 * verified against JWKS → identity matched or JIT-created → group mapping
 * applied → audit. Returns the local user for the route to convert into a
 * session (OTT hand-off) — this file stays free of better-auth cookie plumbing.
 */
export async function completeSsoFlow(params: { code: string; state: string }): Promise<SsoCallbackResult> {
  const row = await prisma.verification.findFirst({ where: { identifier: `sso-flow:${params.state}` } });
  if (!row) throw new AppError("UNAUTHORIZED", "Unknown or expired SSO attempt", 401);
  await prisma.verification.delete({ where: { id: row.id } }); // one-shot, even on later failure
  if (row.expiresAt < new Date()) throw new AppError("UNAUTHORIZED", "SSO attempt expired", 401);
  let flow: { idpId: number; verifier: string; nonce: string; returnTo: string | null; redirectUri?: string };
  try {
    flow = JSON.parse(row.value);
  } catch {
    throw new AppError("UNAUTHORIZED", "Corrupt SSO attempt", 401);
  }

  const r = await prisma.idpConnection.findUnique({ where: { id: flow.idpId } });
  if (!r || !r.enabled) throw new AppError("UNAUTHORIZED", "IdP unavailable", 401);
  const doc = await discoverIdp(r);

  const secret = await unsealSecret(r.secretEnc);
  if (r.secretEnc && secret === null) {
    throw new AppError("CONFLICT", "System vault is locked; unlock it to complete SSO for this confidential client", 409);
  }
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    // The URI sent at exchange MUST equal the one sent at authorize or the IdP
    // rejects the code; using the stored copy is the only correct source.
    redirect_uri: flow.redirectUri ?? redirectUri(),
    client_id: r.clientId,
    code_verifier: flow.verifier,
  });
  if (secret) form.set("client_secret", secret);
  const tokenRes = await postJson(doc.token_endpoint, form.toString(), {
    rule: "idp",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    timeoutMs: env.AUTH_IDP_TIMEOUT_MS,
    maxResponseBytes: 64 * 1024,
  });
  if (tokenRes.status < 200 || tokenRes.status >= 300) {
    // Deliberately vague: IdP error JSON can echo the code or tokens and this
    // message reaches a user-facing redirect notice.
    throw new AppError("UPSTREAM", "IdP rejected the authorization code", 502);
  }
  let tokens: { id_token?: string };
  try {
    tokens = JSON.parse(tokenRes.body);
  } catch {
    throw new AppError("UPSTREAM", "IdP token response was not JSON", 502);
  }
  if (!tokens.id_token) throw new AppError("UPSTREAM", "IdP response lacked an id_token", 502);

  const jwks = await fetchJwks(doc.jwks_uri);
  const claims = await verifyIdToken(tokens.id_token, { issuer: r.issuer, clientId: r.clientId, nonce: flow.nonce, jwks });

  const externalId = String(claims[r.subjectClaim] ?? "").trim();
  if (!externalId || externalId === "undefined") {
    throw new AppError("UPSTREAM", `id_token missing subject claim "${r.subjectClaim}"`, 502);
  }
  const email = typeof claims.email === "string" ? claims.email.toLowerCase().trim() : "";
  const verifiedByProvider = claims.email_verified === true || ["google", "entra", "okta"].includes(r.providerId);
  const name = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim().slice(0, 120) : email;
  const groups = extractGroups(claims, r.groupClaim);

  const outcome = await resolveOrProvision({
    idpId: r.id,
    externalId,
    email,
    name,
    emailVerifiedByProvider: verifiedByProvider,
    groups,
  });

  await prisma.externalIdentity.update({
    where: { id: outcome.externalIdentityId },
    data: { lastLoginAt: new Date(), lastGroupsJson: JSON.stringify(groups).slice(0, 8000) },
  });

  const user = await prisma.user.findUnique({ where: { id: outcome.userId } });
  await writeAuditDirect({
    ctx: { actorId: user?.id ?? null, actorEmail: user?.email ?? (email || null), ip: null },
    category: "auth",
    action: "auth.sso_sign_in",
    entity: "user",
    entityId: outcome.userId,
    after: {
      idpId: r.id,
      providerId: r.providerId,
      externalId,
      status: outcome.status,
      provisioned: outcome.provisioned,
      role: outcome.role,
      groups: groups.slice(0, 20),
    },
  }).catch(() => undefined);

  return {
    userId: outcome.userId,
    email,
    role: outcome.role,
    status: outcome.status,
    returnTo: flow.returnTo,
    provisioned: outcome.provisioned,
    mfaEnforced: user?.twoFactorEnabled === true,
  };
}

export function extractGroups(claims: Record<string, unknown>, groupClaim: string): string[] {
  const v = claims[groupClaim];
  if (Array.isArray(v)) return v.map((x) => String(x)).slice(0, 200);
  if (typeof v === "string" && v.trim()) return [v];
  return [];
}

export interface ResolveResult {
  userId: string;
  role: string;
  status: "active" | "pending";
  externalIdentityId: number;
  provisioned: boolean;
}

/**
 * Identity resolution + JIT provisioning — the "who may exist here" policy:
 *   existing link → allowed subject to approval/ban status;
 *   new link → JIT off → refusal; JIT on → create subject to the domain
 *   allowlist, the role clamp (never admin), the provider-verified-email rule,
 *   and the optional approval queue (created banned+pending — per better-auth
 *   admin semantics `banned` makes any session inert, which is exactly the
 *   "account exists but cannot get in" state we need).
 * Group mapping runs at login rather than provisioning because group membership
 * changes without any provisioning event to hook.
 */
export async function resolveOrProvision(params: {
  idpId: number;
  externalId: string;
  email: string;
  name: string;
  emailVerifiedByProvider: boolean;
  groups: string[];
}): Promise<ResolveResult> {
  const policy = await getEnforcementPolicy();
  const link = await prisma.externalIdentity.findUnique({
    where: { idpId_externalId: { idpId: params.idpId, externalId: params.externalId } },
  });

  if (link) {
    if (link.status === "rejected") {
      await auditSsoRefusal(params.email, "identity-rejected");
      throw new AppError("FORBIDDEN", "This SSO identity was rejected by an administrator", 403);
    }
    const user = await prisma.user.findUnique({ where: { id: link.userId } });
    if (!user) return provision(params, policy); // user deleted under the link → treat as new
    if (link.status === "pending") {
      // Still in the approval queue: keep the account inert on every attempt.
      await prisma.user.update({ where: { id: user.id }, data: { banned: true, banReason: "Awaiting SSO approval (JIT queue)" } });
      return { userId: user.id, role: user.role ?? "viewer", status: "pending", externalIdentityId: link.id, provisioned: false };
    }
    if (user.banned === true) {
      await auditSsoRefusal(user.email, "user-banned");
      throw new AppError("FORBIDDEN", user.banReason ? `Account disabled: ${user.banReason}` : "Account disabled", 403);
    }
    if (params.emailVerifiedByProvider && user.emailVerified !== true) {
      await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    }
    const role = await applyGroupMappingAtLogin(params.idpId, params.groups, user, policy);
    await stampMfaDeadline(user.id, policy);
    return { userId: user.id, role, status: "active", externalIdentityId: link.id, provisioned: false };
  }
  return provision(params, policy);
}

async function provision(
  params: { idpId: number; externalId: string; email: string; name: string; emailVerifiedByProvider: boolean; groups: string[] },
  policy: EnforcementPolicy | null,
): Promise<ResolveResult> {
  if (!policy || !policy.jitEnabled) {
    await auditSsoRefusal(params.email, "jit-disabled");
    throw new AppError("FORBIDDEN", "No account is linked to this SSO identity; ask an administrator to provision it", 403);
  }
  if (!params.email) {
    await auditSsoRefusal("", "no-email-claim");
    throw new AppError("FORBIDDEN", "The SSO provider did not release an email address; provisioning needs one", 403);
  }
  const domain = params.email.split("@")[1] ?? "";
  if (policy.jitAllowedDomains.length > 0 && !policy.jitAllowedDomains.includes(domain)) {
    await auditSsoRefusal(params.email, `domain-not-allowed:${domain}`);
    throw new AppError("FORBIDDEN", "Your email domain is not provisioned for SSO accounts", 403);
  }

  const existing = await prisma.user.findUnique({ where: { email: params.email } });
  if (existing) {
    // The account-exists path: someone who had a password account before SSO,
    // or whom an admin pre-created. Linking it on first SSO login is safe ONLY
    // because the IdP asserted ownership of that mailbox — so we require the
    // email to be provider-verified. (A pre-banned account stays banned.)
    if (!params.emailVerifiedByProvider) {
      await auditSsoRefusal(params.email, "email-not-provider-verified");
      throw new AppError("FORBIDDEN", "The SSO provider did not verify this email; an administrator must link the account manually", 403);
    }
    if (existing.banned === true) {
      await auditSsoRefusal(existing.email, "user-banned");
      throw new AppError("FORBIDDEN", existing.banReason ? `Account disabled: ${existing.banReason}` : "Account disabled", 403);
    }
    const link = await prisma.externalIdentity.create({
      data: { idpId: params.idpId, externalId: params.externalId, userId: existing.id, status: "active" },
    });
    const role = await applyGroupMappingAtLogin(params.idpId, params.groups, existing, policy);
    await stampMfaDeadline(existing.id, policy);
    return { userId: existing.id, role, status: "active", externalIdentityId: link.id, provisioned: false };
  }

  const needsApproval = policy.jitRequireApproval;
  const baseRole = policy.jitDefaultRole === "editor" ? "editor" : "viewer"; // hard clamp; admin via mapping only
  const user = await prisma.user.create({
    data: {
      id: randomUUID(),
      name: params.name || params.email,
      email: params.email,
      emailVerified: params.emailVerifiedByProvider,
      role: baseRole,
      banned: needsApproval,
      banReason: needsApproval ? "Awaiting SSO approval (JIT queue)" : null,
    },
  });
  const link = await prisma.externalIdentity.create({
    data: { idpId: params.idpId, externalId: params.externalId, userId: user.id, status: needsApproval ? "pending" : "active" },
  });
  await prisma.notificationPreference.create({ data: { userId: user.id } }).catch(() => undefined);
  await stampMfaDeadline(user.id, policy);

  await writeAuditDirect({
    ctx: { actorId: user.id, actorEmail: user.email, ip: null },
    category: "auth",
    action: "auth.jit_create",
    entity: "user",
    entityId: user.id,
    after: { email: user.email, role: baseRole, idpId: params.idpId, status: needsApproval ? "pending" : "active" },
  }).catch(() => undefined);

  if (needsApproval) {
    return { userId: user.id, role: baseRole, status: "pending", externalIdentityId: link.id, provisioned: true };
  }
  const role = await applyGroupMappingAtLogin(params.idpId, params.groups, user, policy);
  return { userId: user.id, role, status: "active", externalIdentityId: link.id, provisioned: true };
}

/**
 * Apply the mapping engine at login. Mapping OFF (licence-off / policy-off):
 * the user keeps whatever role they have — SSO never promotes without the
 * licensed engine, and never silently demotes a hand-managed admin either.
 * Mapping ON: the computed role replaces the current one (including
 * *downgrades* when somebody leaves the "rack-admins" group — that behaviour
 * is the whole compliance story of group mapping).
 */
async function applyGroupMappingAtLogin(
  idpId: number,
  groups: string[],
  user: { id: string; role: string | null },
  policy: EnforcementPolicy | null,
): Promise<string> {
  const current = user.role ?? "viewer";
  if (!policy || !policy.groupMappingEnabled) return current;
  // With the engine ON, an unmatched user resolves to the JIT default role —
  // that is the demotion path: leave "rack-admins", drop back to the baseline
  // on your next login (which is why mapping ON never keeps stale grants).
  const target = (await computeMappedRole(idpId, groups)) ?? (policy.jitDefaultRole === "editor" ? "editor" : "viewer");
  if (target === current) return current;
  await prisma.user.update({ where: { id: user.id }, data: { role: target } });
  await writeAuditDirect({
    ctx: { actorId: user.id, actorEmail: null, ip: null },
    category: "auth",
    // Reuse of user.role_change keeps role analytics whole; the `via` field
    // distinguishes mapping-driven transitions from admin clicks.
    action: "user.role_change" as never,
    entity: "user",
    entityId: user.id,
    before: { role: current },
    after: { role: target, via: "group-mapping", groups: groups.slice(0, 20) },
  }).catch(() => undefined);
  return target;
}

export interface MappingMatch {
  mappingId: number;
  groupValue: string;
  role: "viewer" | "editor" | "admin";
  precedence: number;
}

/**
 * The mapping engine. Match rules: exact claim value, or a stored
 * "prefix:*" value matching any group starting with "prefix:". Highest
 * precedence wins; ties fall toward the MORE RESTRICTIVE role. Rows granting
 * "admin" are INERT unless allowSuperAdmin=true — a bulk CSV import of IdP
 * groups can therefore never mint admins by accident; enabling that is a
 * deliberate, per-row, audited checkbox.
 */
export async function computeMappedRole(idpId: number, groups: string[]): Promise<"viewer" | "editor" | "admin" | null> {
  if (groups.length === 0) return null;
  const rows = await prisma.idpGroupMapping.findMany({ where: { idpId, enabled: true } });
  const matched = rows.filter((m) => groups.some((g) => matchGroup(m.groupValue, g)));
  if (matched.length === 0) return null;
  matched.sort((a, b) => b.precedence - a.precedence || roleRank(a.role) - roleRank(b.role));
  for (const m of matched) {
    if (m.role === "admin" && !m.allowSuperAdmin) continue; // inert row: skip down the list
    return m.role as "viewer" | "editor" | "admin";
  }
  return null;
}

export function matchGroup(pattern: string, value: string): boolean {
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -2);
    return value === prefix || value.startsWith(`${prefix}/`);
  }
  return value === pattern;
}

/** Lower = more restrictive; ascending tie-break = fail toward least. */
function roleRank(role: string): number {
  return role === "admin" ? 3 : role === "editor" ? 2 : 1;
}

async function auditSsoRefusal(email: string, reason: string): Promise<void> {
  await writeAuditDirect({
    ctx: { actorId: null, actorEmail: email || null, ip: null },
    category: "auth",
    action: "auth.sso_login_refused",
    after: { reason, email: email || null },
  }).catch(() => undefined);
}

/** Grace anchor: when MFA is required and the user has no deadline stamped
 *  yet, set one at mfaEnabledAt + grace (NOT now + grace — enabling a policy
 *  last month must not hand out fresh grace on each login). */
async function stampMfaDeadline(userId: string, policy: EnforcementPolicy | null): Promise<void> {
  if (!policy || !policy.mfaRequired) return;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { mfaDeadlineAt: true, twoFactorEnabled: true } });
  if (!user || user.twoFactorEnabled === true || user.mfaDeadlineAt) return;
  const anchor = policy.mfaEnabledAt ?? new Date();
  await prisma.user.update({ where: { id: userId }, data: { mfaDeadlineAt: new Date(anchor.getTime() + policy.mfaGraceDays * 86_400_000) } });
}

export { stampMfaDeadline };

// ── JIT approval queue ───────────────────────────────────────────────────────

export async function pendingApprovals() {
  const rows = await prisma.externalIdentity.findMany({
    where: { status: "pending" },
    include: { user: { select: { id: true, email: true, name: true } }, idp: { select: { id: true, displayName: true } } },
    orderBy: { createdAt: "asc" },
    take: 200,
  });
  return rows.map((r) => ({
    id: r.id,
    userId: r.user.id,
    email: r.user.email,
    name: r.user.name,
    idpId: r.idp.id,
    idpName: r.idp.displayName,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function resolveApproval(
  externalIdentityId: number,
  decision: "approve" | "reject",
  actor: { id: string; email: string },
  ip: string | null,
) {
  const link = await prisma.externalIdentity.findUnique({ where: { id: externalIdentityId }, include: { user: true } });
  if (!link || link.status !== "pending") throw new AppError("NOT_FOUND", "Approval request not found", 404);
  if (decision === "approve") {
    // Keep the role the queue gave it (jitDefaultRole, clamped); approval is
    // yes/no, not a role-picking moment — that is what mappings are for.
    await prisma.$transaction([
      prisma.externalIdentity.update({ where: { id: link.id }, data: { status: "active" } }),
      prisma.user.update({ where: { id: link.userId }, data: { banned: false, banReason: null } }),
    ]);
  } else {
    await prisma.$transaction([
      prisma.externalIdentity.update({ where: { id: link.id }, data: { status: "rejected" } }),
      prisma.user.update({ where: { id: link.userId }, data: { banned: true, banReason: "SSO provisioning rejected" } }),
    ]);
  }
  const fresh = await prisma.user.findUnique({ where: { id: link.userId } });
  await writeAuditDirect({
    ctx: { actorId: actor.id, actorEmail: actor.email, ip },
    category: "auth",
    action: decision === "approve" ? "auth.jit_approve" : "auth.jit_reject",
    entity: "user",
    entityId: link.userId,
    after: { email: fresh?.email, decision, role: fresh?.role },
  });
  return { id: link.id, userId: link.userId, status: decision === "approve" ? "active" : "rejected" };
}

// ── Mapping preview (dry-run of the engine, zero writes) ────────────────────

/**
 * Runs the mapping engine over pasted claims with no side effects. Ships in
 * the admin UI because the failure mode of group mapping is SILENT (a typo in
 * the claim path maps nobody), and the honest test of a mapping table should
 * be one click, not one real SSO login.
 */
export async function previewGroupMapping(idpId: number, claimsJson: string, groupsOverride?: string[]): Promise<GroupMappingPreview> {
  const r = await prisma.idpConnection.findUnique({ where: { id: idpId } });
  if (!r) throw new AppError("NOT_FOUND", "IdP connection not found", 404);
  let claims: Record<string, unknown> = {};
  if (claimsJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(claimsJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      claims = parsed as Record<string, unknown>;
    } catch (e) {
      throw new AppError("VALIDATION_ERROR", `claims must be a JSON object (${(e as Error).message})`, 400);
    }
  }
  const groups = groupsOverride?.length ? groupsOverride : extractGroups(claims, r.groupClaim);
  const policy = await getEnforcementPolicy();
  if (!policy?.groupMappingEnabled) {
    return { resolvedRole: "none", matched: [], note: "group mapping disabled in policy" };
  }
  const rows = await prisma.idpGroupMapping.findMany({ where: { idpId, enabled: true } });
  const matched = rows
    .filter((m) => groups.some((g) => matchGroup(m.groupValue, g)))
    .sort((a, b) => b.precedence - a.precedence || roleRank(a.role) - roleRank(b.role))
    .map((m) => ({ mappingId: m.id, groupValue: m.groupValue, role: m.role as "viewer" | "editor" | "admin", precedence: m.precedence }));
  const resolved = await computeMappedRole(idpId, groups);
  const inertAdminSkipped = matched.some(
    (m) => m.role === "admin" && !rows.find((x) => x.id === m.mappingId)?.allowSuperAdmin,
  );
  return {
    resolvedRole: resolved ?? "none",
    matched,
    note: groups.length === 0 ? "no groups found in claims" : inertAdminSkipped ? "admin match ignored (allowSuperAdmin not ticked)" : null,
  };
}

/** Signs an RS256 JWS — used ONLY by the fake IdP in tests; lives here so the
 *  test fake and this module agree on exactly what a "real" token looks like. */
export function signRs256Jws(payload: Record<string, unknown>, privateKeyPem: string, keyId: string): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const signingInput = `${enc({ alg: "RS256", typ: "JWT", kid: keyId })}.${enc(payload)}`;
  const sign = createSign("RSA-SHA256");
  sign.update(signingInput);
  sign.end();
  return `${signingInput}.${sign.sign(privateKeyPem).toString("base64url")}`;
}
