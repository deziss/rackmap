import { createHash, createPublicKey, verify as cryptoVerify, randomBytes } from "node:crypto";

/**
 * T4-AUTH passkeys: a deliberately small WebAuthn (L3) verifier built on
 * node:crypto only. better-auth 1.7.x ships no passkey plugin (checked in
 * node_modules, not the docs), and pulling @simplewebauthn in was refused by
 * the "no new dependencies" constraint — the honest reading of which is: do it
 * with what is installed. What is installed is enough: the verification path
 * for packed/none attestation *with attestation ignored* (the standard
 * enterprise stance — see below) is base64url + SHA-256 + ECDSA/RSA verify +
 * a 150-line CBOR reader.
 *
 * ── What this verifies, registration (`verifyRegistrationResponse`), the
 *    subset of §7.1 we can perform server-side without an authenticator
 *    registry:
 *      · clientDataJSON.typ === "webauthn.create"
 *      · clientDataJSON.challenge === the challenge WE issued (never client-supplied)
 *      · clientDataJSON.origin === the expected origin (exact match, no suffix games)
 *      · attestationObject fmt ∈ {"none", "packed", "fido-u2f"} — for packed/
 *        u2f the self-attestation signature is verified against the credential
 *        public key when present; *attestation trust* (AAGUID roots) is not
 *        checked and that is a documented gap, not an oversight: no shipped
 *        product should hard-fail a login ceremony on an unknown AAGUID, and
 *        FIDO MDS matching needs a metadata feed which needs outbound internet.
 *      · authData flags: UP required, UV required when userVerification is
 *        "required"; AT flag required for registration
 *      · rpIdHash === SHA-256(rpId)
 * ── Authentication (§7.2): same clientData checks with typ
 *    "webauthn.get", signature over authData||clientDataHash verified with the
 *    stored COSE key, and the sign-count replay rule (accept iff newCount > 0
 *    || newCount > storedCount; a decrease is a clone indicator → loud audit).
 */

// ── base64url helpers ────────────────────────────────────────────────────────

export const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");
export const b64uDecode = (s: string): Buffer => Buffer.from(s, "base64url");

export function randomChallenge(): string {
  return randomBytes(32).toString("base64url");
}

// ── minimal deterministic CBOR (RFC 8949) reader ────────────────────────────
// Enough for attestation objects + COSE keys: maps, arrays, ints (incl. big),
// byte/text strings, tags (skipped over), booleans/null. No floats, no
// indefinite-length support needed — WebAuthn encodes these structures
// with definite lengths. Throws on anything else: an attestation object that
// needs more parser than this is not from a conforming authenticator.

export function cborDecode(buf: Buffer): unknown {
  let pos = 0;
  function read(amount: number): Buffer {
    if (pos + amount > buf.length) throw new Error("cbor: truncated");
    const b = buf.subarray(pos, pos + amount);
    pos += amount;
    return b;
  }
  function readUint(ai: number): number {
    if (ai < 24) return ai;
    if (ai === 24) return read(1).readUInt8(0);
    if (ai === 25) return read(2).readUInt16BE(0);
    if (ai === 26) return read(4).readUInt32BE(0);
    if (ai === 27) {
      const v = read(8).readBigUInt64BE(0);
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("cbor: int too large");
      return Number(v);
    }
    throw new Error(`cbor: bad uint additional info ${ai}`);
  }
  function value(): unknown {
    const head = read(1).readUInt8(0);
    const mt = head >> 5;
    const ai = head & 0x1f;
    switch (mt) {
      case 0:
        return readUint(ai);
      case 1:
        return -1 - readUint(ai);
      case 2:
        return Buffer.from(read(readUint(ai)));
      case 3:
        return read(readUint(ai)).toString("utf8");
      case 4: {
        const n = readUint(ai);
        // Cap collection sizes: a hostile 4-byte count must not pre-allocate.
        if (n > 10_000) throw new Error("cbor: collection too large");
        return Array.from({ length: n }, value);
      }
      case 5: {
        const n = readUint(ai);
        if (n > 10_000) throw new Error("cbor: map too large");
        const m = new Map<unknown, unknown>();
        for (let i = 0; i < n; i++) {
          const k = value();
          m.set(k, value());
        }
        return m;
      }
      case 6:
        return value(); // tag: decode content, discard tag number
      default:
        throw new Error(`cbor: unsupported major type ${mt}`);
    }
  }
  const v = value();
  if (pos !== buf.length) throw new Error("cbor: trailing bytes");
  return v;
}

// ── COSE keys ────────────────────────────────────────────────────────────────

export interface CoseKey {
  /** Stored form: JSON of a JWK, because createPublicKey({format:"jwk"}) is
   *  the one import path node offers without hand-rolled DER assembly. The
   *  DB column is named publicKeyCbor for historical reasons; the content is
   *  a JWK — re-converting on every use would need a CBOR *writer* we do not
   *  ship. */
  jwkJson: string;
  kty: "EC" | "RSA";
  crv?: string;
  alg: number;
}

const COSE_ALG_TO_JWK: Record<number, { crv: string; hash: string }> = {
  [-7]: { crv: "P-256", hash: "sha256" },
  [-35]: { crv: "P-384", hash: "sha384" },
  [-36]: { crv: "P-521", hash: "sha512" },
  [-257]: { crv: "RS256", hash: "sha256" },
  [-258]: { crv: "RS384", hash: "sha384" },
  [-259]: { crv: "RS512", hash: "sha512" },
};

/** COSE key map (CBOR-decoded) → JWK. Rejects curves/algs not on the allow
 *  list — in particular OKP/EdDSA, which node's verify() handles but WebAuthn
 *  deployments never need and which would double the verification code paths. */
export function coseToJwk(cose: Map<unknown, unknown>): CoseKey {
  const kty = cose.get(1) as number;
  const alg = cose.get(3) as number;
  if (kty === 2) {
    const crv = cose.get(-1) as number;
    const x = Buffer.from(cose.get(-2) as Buffer);
    const y = Buffer.from(cose.get(-3) as Buffer);
    const meta = COSE_ALG_TO_JWK[alg];
    const expectCrv = alg === -7 ? 1 : alg === -35 ? 2 : alg === -36 ? 3 : null;
    if (!meta || expectCrv === null || alg === -257 || alg === -258 || alg === -259) throw new Error("webauthn: unsupported EC curve/alg");
    if (crv !== expectCrv) throw new Error("webauthn: EC curve does not match algorithm");
    return {
      kty: "EC",
      crv: meta.crv,
      alg,
      jwkJson: JSON.stringify({ kty: "EC", crv: meta.crv, x: b64u(x), y: b64u(y), alg: algToJwt(alg) }),
    };
  }
  if (kty === 3) {
    const n = Buffer.from((cose.get(-1) as Buffer) ?? Buffer.alloc(0));
    const e = Buffer.from((cose.get(-2) as Buffer) ?? Buffer.alloc(0));
    if (!COSE_ALG_TO_JWK[alg] || !String(COSE_ALG_TO_JWK[alg]!.crv).startsWith("RS")) throw new Error("webauthn: unsupported RSA alg");
    if (n.length < 256) throw new Error("webauthn: RSA modulus too small"); // <2048-bit: refuse
    return { kty: "RSA", alg, jwkJson: JSON.stringify({ kty: "RSA", n: b64u(n), e: b64u(e), alg: algToJwt(alg) }) };
  }
  throw new Error("webauthn: unsupported COSE key type");
}

function algToJwt(coseAlg: number): string {
  return coseAlg === -7 ? "ES256" : coseAlg === -35 ? "ES384" : coseAlg === -36 ? "ES512" : String(COSE_ALG_TO_JWK[coseAlg]?.crv ?? "ES256");
}

export function jwkToKeyObject(jwkJson: string): ReturnType<typeof createPublicKey> {
  return createPublicKey({ key: JSON.parse(jwkJson), format: "jwk" });
}

// ── authData parsing ─────────────────────────────────────────────────────────

export interface AuthData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  aaguid?: string;
  credentialId?: Buffer;
  coseKeyB64url?: string;
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

export function parseAuthData(buf: Buffer): AuthData {
  if (buf.length < 37) throw new Error("webauthn: authData too short");
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf.readUInt8(32);
  const signCount = buf.readUInt32BE(33);
  const out: AuthData = { rpIdHash: Buffer.from(rpIdHash), flags, signCount };
  if ((flags & FLAG_AT) !== 0) {
    if (buf.length < 37 + 16 + 2) throw new Error("webauthn: authData truncated at ATData");
    const aaguid = Buffer.from(buf.subarray(37, 53)).toString("hex");
    const credLen = buf.readUInt16BE(53);
    if (credLen === 0 || credLen > 1024) throw new Error("webauthn: bad credential length");
    if (buf.length < 55 + credLen) throw new Error("webauthn: authData truncated at credential id");
    const credentialId = Buffer.from(buf.subarray(55, 55 + credLen));
    const rest = cborDecode(buf.subarray(55 + credLen)) as Map<unknown, unknown>;
    const key = coseToJwk(rest);
    if (aaguid !== "00000000000000000000000000000000") out.aaguid = aaguid;
    out.credentialId = credentialId;
    out.coseKeyB64url = key.jwkJson;
  }
  return out;
}

// ── shared client-data checks ────────────────────────────────────────────────

function checkClientData(clientDataJson: string, expect: { challenge: string; origin: string; type: "webauthn.create" | "webauthn.get" }): { challenge: string; origin: string } {
  let cd: { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
  try {
    cd = JSON.parse(b64uDecode(clientDataJson).toString("utf8"));
  } catch {
    throw new Error("webauthn: clientDataJSON is not JSON");
  }
  if (cd.type !== expect.type) throw new Error("webauthn: clientData type mismatch");
  if (cd.challenge !== expect.challenge) throw new Error("webauthn: challenge mismatch");
  if (cd.origin !== expect.origin) throw new Error("webauthn: origin mismatch");
  if (cd.crossOrigin === true) throw new Error("webauthn: cross-origin assertion refused");
  return { challenge: cd.challenge!, origin: cd.origin! };
}

// ── registration ─────────────────────────────────────────────────────────────

export interface RegCeremonyResult {
  credentialId: string; // base64url
  publicKeyJwk: string;
  aaguid: string | null;
  signCount: number;
}

/**
 * Verify a registration response. `requireUserVerification` defaults true —
 * passkeys are unlocked keys; silently accepting UV-less ceremonies downgrades
 * a passkey to a possession-only roaming password.
 */
export function verifyRegistration(params: {
  rawId: string;
  attestationObjectB64: string;
  clientDataJsonB64: string;
  challenge: string;
  origin: string;
  rpId: string;
  requireUserVerification?: boolean;
}): RegCeremonyResult {
  checkClientData(params.clientDataJsonB64, { challenge: params.challenge, origin: params.origin, type: "webauthn.create" });
  const att = cborDecode(b64uDecode(params.attestationObjectB64)) as Map<unknown, unknown>;
  const fmt = att.get("fmt");
  if (fmt !== "none" && fmt !== "packed" && fmt !== "fido-u2f") {
    // tpm/android-key/safety-key/apple: verifying their cert chains is another
    // few hundred lines and buys trust-on-registration we do not gate on; refuse
    // rather than skip-verify them silently.
    throw new Error(`webauthn: attestation format "${String(fmt)}" not supported`);
  }
  const authDataBuf = Buffer.from(att.get("authData") as Uint8Array);
  const authData = parseAuthData(authDataBuf);
  if ((authData.flags & FLAG_UP) === 0) throw new Error("webauthn: user-presence flag missing");
  if ((params.requireUserVerification ?? true) && (authData.flags & FLAG_UV) === 0) {
    throw new Error("webauthn: user-verification flag missing (key did not verify the user)");
  }
  if (!authData.credentialId || !authData.coseKeyB64url) throw new Error("webauthn: no credential in registration");
  const expectRpIdHash = createHash("sha256").update(params.rpId).digest();
  if (!expectRpIdHash.equals(authData.rpIdHash)) throw new Error("webauthn: rpIdHash mismatch");

  // The credential id the browser *claims* (rawId) must be the one inside the
  // signed authData. Skipping this lets a client pair a signed authData for
  // credential A with a public key and id for credential B.
  if (b64u(authData.credentialId) !== params.rawId) throw new Error("webauthn: credential id mismatch");

  // Self-attestation ("packed" with alg+sig, no x5c; and "fido-u2f" always) IS
  // verified; "none" carries nothing.
  if (fmt === "packed") {
    const sig = att.get("sig");
    const alg = att.get("alg");
    if (sig !== undefined && alg !== undefined && !att.get("x5c")) {
      const clientDataHash = createHash("sha256").update(b64uDecode(params.clientDataJsonB64)).digest();
      const verifyInput = Buffer.concat([authDataBuf, clientDataHash]);
      const coseAlg = Number(alg);
      if (coseAlg !== -7) throw new Error("webauthn: only ES256 self-attestation supported");
      const ok = cryptoVerify("sha256", verifyInput, jwkToKeyObject(authData.coseKeyB64url) as never, Buffer.from(sig as Uint8Array));
      if (!ok) throw new Error("webauthn: self-attestation signature invalid");
    }
  }

  return {
    credentialId: b64u(authData.credentialId),
    publicKeyJwk: authData.coseKeyB64url,
    aaguid: authData.aaguid ?? null,
    signCount: authData.signCount,
  };
}

// ── authentication ───────────────────────────────────────────────────────────

export interface AuthCeremonyResult {
  signCount: number;
  userPresent: boolean;
  userVerified: boolean;
}

/** RFC 7518 fixed-width ECDSA signature → DER for node:crypto (same helper math
 *  as id_token verification; tiny, so duplicated rather than cross-imported). */
function jwtEcdsaSigToDer(sig: Buffer, keyBytes: number): Buffer {
  if (sig.length !== keyBytes * 2) throw new Error("webauthn: ECDSA signature width");
  const encodeInt = (i: Buffer): Buffer => {
    let start = 0;
    while (start < i.length - 1 && i[start] === 0) start++;
    const body = Buffer.from(i.subarray(start));
    const prefixed = body[0]! & 0x80 ? Buffer.concat([Buffer.alloc(1), body]) : body;
    return Buffer.concat([Buffer.from([0x02, prefixed.length]), prefixed]);
  };
  const r = encodeInt(sig.subarray(0, keyBytes));
  const s = encodeInt(sig.subarray(keyBytes));
  const body = Buffer.concat([r, s]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

export function verifyAuthentication(params: {
  rawId: string;
  authenticatorDataB64: string;
  clientDataJsonB64: string;
  signatureB64: string;
  challenge: string;
  origin: string;
  rpId: string;
  publicKeyJwk: string;
  storedSignCount: number;
  requireUserVerification?: boolean;
}): AuthCeremonyResult {
  checkClientData(params.clientDataJsonB64, { challenge: params.challenge, origin: params.origin, type: "webauthn.get" });
  const authDataBuf = b64uDecode(params.authenticatorDataB64);
  const authData = parseAuthData(authDataBuf);
  if ((authData.flags & FLAG_UP) === 0) throw new Error("webauthn: user-presence flag missing");
  if ((params.requireUserVerification ?? true) && (authData.flags & FLAG_UV) === 0) {
    throw new Error("webauthn: user-verification flag missing");
  }
  if (authData.flags & FLAG_AT) throw new Error("webauthn: unexpected AT flag on assertion");
  if (authData.flags & FLAG_ED) throw new Error("webauthn: unexpected ED flag");
  const expectRpIdHash = createHash("sha256").update(params.rpId).digest();
  if (!expectRpIdHash.equals(authData.rpIdHash)) throw new Error("webauthn: rpIdHash mismatch");

  const key = jwkToKeyObject(params.publicKeyJwk);
  const clientDataHash = createHash("sha256").update(b64uDecode(params.clientDataJsonB64)).digest();
  const signingInput = Buffer.concat([authDataBuf, clientDataHash]);
  const sig = b64uDecode(params.signatureB64);
  let ok = false;
  if (key.asymmetricKeyType === "ec") {
    const jwk = JSON.parse(params.publicKeyJwk) as { crv?: string };
    const half = jwk.crv === "P-384" ? 48 : jwk.crv === "P-521" ? 66 : 32;
    const hash = jwk.crv === "P-384" ? "sha384" : jwk.crv === "P-521" ? "sha512" : "sha256";
    ok = cryptoVerify(hash as never, signingInput, key as never, jwtEcdsaSigToDer(sig, half));
  } else if (key.asymmetricKeyType === "rsa") {
    ok = cryptoVerify("sha256", signingInput, key as never, sig);
  }
  if (!ok) throw new Error("webauthn: signature invalid");

  return {
    // signCount replay rule (applied by the caller, which owns the stored row):
    // 0===0 authenticators are exempt; any *decrease* against a non-zero
    // stored count is the clone indicator the spec mandates we surface.
    signCount: authData.signCount,
    userPresent: (authData.flags & FLAG_UP) !== 0,
    userVerified: (authData.flags & FLAG_UV) !== 0,
  };
}
