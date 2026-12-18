import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { PasskeyRegVerifySchema, PasskeyAuthVerifySchema } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { AppError } from "../../lib/errors.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { requireSession } from "../../middleware/session.js";
import { getEnforcementPolicy } from "../../services/auth-policy.service.js";
import { mintOneTimeTokenForUser } from "../../lib/session-handoff.js";
import { randomChallenge, verifyRegistration, verifyAuthentication } from "../../lib/webauthn.js";

/**
 * T4-AUTH passkeys — free for everyone, always (the brief's dual-gate rule:
 * the free tier must not be worse than password-only, and passkeys are the one
 * feature here that *replaces* passwords rather than governing them).
 *
 * Sessionless WebAuthn needs two round-trips per ceremony (start → browser →
 * finish) and the challenge must be single-use and tied to the ceremony, so
 * the Verification table (the repo's existing single-use store, which
 * better-auth itself uses for exactly this shape) holds:
 *   passkey-reg:<userId>     registration, requires a session
 *   passkey-auth:<challenge> authentication, sessionless by design
 * TTL 5 minutes either way. The options endpoint derives rpId/origin per
 * request (see below); the verify endpoint derives them the same way and
 * webauthn.ts does the exact-match checks.
 */

const CHALLENGE_TTL_MS = 5 * 60_000;

/** rpId: explicit env wins, else the request origin's hostname. WebAuthn binds
 *  a credential to a *domain*, so an install reachable under two names breaks
 *  passkeys on one of them — AUTH_WEBAUTHN_RP_ID exists to pin the truth. */
export function rpIdFor(originHeader: string | undefined): string {
  if (env.AUTH_WEBAUTHN_RP_ID) return env.AUTH_WEBAUTHN_RP_ID;
  if (originHeader) {
    try {
      const h = new URL(originHeader).hostname;
      if (h) return h;
    } catch {
      /* fall through */
    }
  }
  try {
    return new URL(env.BETTER_AUTH_URL).hostname;
  } catch {
    return "localhost";
  }
}
export function originFor(originHeader: string | undefined): string {
  if (originHeader) return originHeader.replace(/\/+$/, "");
  try {
    return new URL(env.BETTER_AUTH_URL).origin;
  } catch {
    return "http://localhost:3000";
  }
}

async function putChallenge(identifier: string, value: string) {
  await prisma.verification.deleteMany({ where: { identifier } });
  await prisma.verification.create({
    data: { id: randomBytes(24).toString("base64url"), identifier, value, expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) },
  });
}
async function takeChallenge(identifier: string): Promise<string | null> {
  const row = await prisma.verification.findFirst({ where: { identifier } });
  if (!row) return null;
  await prisma.verification.delete({ where: { id: row.id } });
  return row.expiresAt >= new Date() ? row.value : null;
}

export async function listPasskeys(userId: string) {
  const rows = await prisma.passkey.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  return rows.map((r) => ({
    id: String(r.id),
    name: r.name,
    aaguid: r.aaguid,
    createdAt: r.createdAt.toISOString(),
    lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    signCount: Number(r.signCount),
  }));
}

export const passkeyRoutes = new Hono();

// GET /passkeys — own keys (requires a session)
passkeyRoutes.get("/", requireSession, async (c) => c.json(await listPasskeys(c.get("user").id)));

// POST /passkeys/register/options — requires a session: who else would decide
// which account a new key belongs to?
passkeyRoutes.post("/register/options", requireSession, async (c) => {
  const user = c.get("user");
  const challenge = randomChallenge();
  await putChallenge(`passkey-reg:${user.id}`, challenge);
  const existing = await prisma.passkey.findMany({ where: { userId: user.id }, select: { credentialId: true } });
  return c.json({
    challenge,
    timeout: 60_000,
    rp: { id: rpIdFor(c.req.header("origin")), name: env.AUTH_WEBAUTHN_RP_NAME },
    user: { id: user.id, name: user.email, displayName: user.name },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 }, // ES256: what every platform authenticator does
      { type: "public-key", alg: -257 }, // RS256: security keys
    ],
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    attestation: "none",
    excludeCredentials: existing.map((k) => ({ id: k.credentialId, type: "public-key" as const })),
  });
});

// POST /passkeys/register/verify
passkeyRoutes.post("/register/verify", requireSession, zValidator("json", PasskeyRegVerifySchema), async (c) => {
  const user = c.get("user");
  const body = c.req.valid("json");
  const challenge = await takeChallenge(`passkey-reg:${user.id}`);
  if (!challenge) throw new AppError("UNAUTHORIZED", "Passkey registration expired; start again", 401);

  let verified;
  try {
    verified = verifyRegistration({
      rawId: body.rawId,
      attestationObjectB64: body.response.attestationObject,
      clientDataJsonB64: body.response.clientDataJSON,
      challenge,
      origin: originFor(c.req.header("origin")),
      rpId: rpIdFor(c.req.header("origin")),
      requireUserVerification: true,
    });
  } catch (e) {
    // Verification failures are 401s with the (already redacted — webauthn.ts
    // never echoes key material) reason, AND audited: a flood of failed
    // registrations against one account is worth a forensic trail.
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "auth",
      action: "auth.passkey_create",
      entity: "passkey",
      after: { ok: false, reason: (e as Error).message.slice(0, 120) },
    }).catch(() => undefined);
    throw new AppError("UNAUTHORIZED", `Passkey verification failed: ${(e as Error).message}`, 401);
  }

  const clash = await prisma.passkey.findUnique({ where: { credentialId: verified.credentialId } });
  if (clash) throw new AppError("CONFLICT", "This authenticator is already registered", 409);

  const row = await prisma.passkey.create({
    data: {
      userId: user.id,
      name: body.name,
      credentialId: verified.credentialId,
      publicKeyCbor: verified.publicKeyJwk,
      signCount: BigInt(verified.signCount),
      aaguid: verified.aaguid,
    },
  });
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.passkey_create",
    entity: "passkey",
    entityId: String(row.id),
    after: { name: row.name, aaguid: row.aaguid, credentialPrefix: row.credentialId.slice(0, 16) },
  });
  return c.json({ id: String(row.id), name: row.name }, 201);
});

// DELETE /passkeys/:id — own key only
passkeyRoutes.delete("/:id", requireSession, async (c) => {
  const user = c.get("user");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) throw new AppError("NOT_FOUND", "Passkey not found", 404);
  const key = await prisma.passkey.findFirst({ where: { id, userId: user.id } });
  if (!key) throw new AppError("NOT_FOUND", "Passkey not found", 404);
  await prisma.passkey.delete({ where: { id } });
  await writeAuditDirect({
    ctx: getAuditCtx(c),
    category: "auth",
    action: "auth.passkey_delete",
    entity: "passkey",
    entityId: String(id),
    after: { name: key.name },
  });
  return c.json({ ok: true });
});

// ── Sessionless sign-in ──────────────────────────────────────────────────────

const StartAuthSchema = z.object({
  /** Ask for the keys of one account (login form knows the email). */
  email: z.string().trim().max(320).optional(),
  /** Or the ids an allowCredentials-driven browser reported back. */
  names: z.array(z.string().min(8).max(1024)).max(20).optional(),
});

// POST /passkeys/authenticate/options  (no session — this IS the login)
passkeyRoutes.post("/authenticate/options", zValidator("json", StartAuthSchema), async (c) => {
  const body = c.req.valid("json");
  const where = body.names?.length
    ? { credentialId: { in: body.names } }
    : body.email
      ? { user: { email: body.email.toLowerCase() } }
      : {};
  const keys = await prisma.passkey.findMany({ where, select: { credentialId: true }, take: 20 });
  const challenge = randomChallenge();
  await putChallenge(`passkey-auth:${challenge}`, challenge);
  return c.json({
    challenge,
    timeout: 60_000,
    rpId: rpIdFor(c.req.header("origin")),
    allowCredentials: keys.map((k) => ({ id: k.credentialId, type: "public-key" as const })),
    userVerification: "required",
  });
});

// POST /passkeys/authenticate/verify  (no session)
passkeyRoutes.post("/authenticate/verify", zValidator("json", PasskeyAuthVerifySchema), async (c) => {
  // The challenge is read from INSIDE the signed clientDataJSON, and the
  // challenge row (passkey-auth:<challenge>) is consumed before any crypto.
  // This ordering is what makes the row single-use — an attacker who replays
  // the whole request body a second time hits a missing row, not the verifier.
  let sentChallenge: string;
  try {
    const cd = JSON.parse(Buffer.from(c.req.valid("json").response.clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown };
    sentChallenge = typeof cd.challenge === "string" ? cd.challenge : "";
  } catch {
    throw new AppError("UNAUTHORIZED", "Malformed client data", 401);
  }
  const body = c.req.valid("json");
  const consumed = await takeChallenge(`passkey-auth:${sentChallenge}`);
  if (!consumed) throw new AppError("UNAUTHORIZED", "Sign-in attempt expired; try again", 401);

  const key = await prisma.passkey.findUnique({ where: { credentialId: body.rawId }, include: { user: true } });
  if (!key) throw new AppError("UNAUTHORIZED", "Unknown passkey", 401);
  if (key.user.banned === true) throw new AppError("FORBIDDEN", "Account disabled", 403);

  let result;
  try {
    result = verifyAuthentication({
      rawId: body.rawId,
      authenticatorDataB64: body.response.authenticatorData,
      clientDataJsonB64: body.response.clientDataJSON,
      signatureB64: body.response.signature,
      challenge: sentChallenge,
      origin: originFor(c.req.header("origin")),
      rpId: rpIdFor(c.req.header("origin")),
      publicKeyJwk: key.publicKeyCbor,
      storedSignCount: Number(key.signCount),
      requireUserVerification: true,
    });
  } catch (e) {
    await writeAuditDirect({
      ctx: { actorId: key.userId, actorEmail: key.user.email, ip: null },
      category: "auth",
      action: "auth.passkey_authenticate",
      entity: "passkey",
      entityId: String(key.id),
      after: { ok: false, reason: (e as Error).message.slice(0, 120) },
    }).catch(() => undefined);
    throw new AppError("UNAUTHORIZED", "Passkey verification failed", 401);
  }

  // Clone detection (spec §7.2 step 21): a non-zero signCount that DECREASED
  // against the stored value is the signature of a cloned authenticator.
  // Loud audit, still login-through: bricking the user's only key on a false
  // positive (some pass managers mishandle counters) is the worse failure.
  const stored = Number(key.signCount);
  if (stored > 0 && result.signCount > 0 && result.signCount <= stored) {
    await writeAuditDirect({
      ctx: { actorId: key.userId, actorEmail: key.user.email, ip: null },
      category: "security",
      action: "security.sign_count_anomaly",
      entity: "passkey",
      entityId: String(key.id),
      after: { what: "passkey-sign-count-decrease", userId: key.userId, stored, seen: result.signCount },
    }).catch(() => undefined);
  }
  await prisma.passkey.update({
    where: { id: key.id },
    data: { lastUsedAt: new Date(), signCount: BigInt(Math.max(result.signCount, stored)) },
  });

  // MFA policy: a passkey always SATISFIES an MFA requirement (it is
  // possession+inheritably-verification), but it does not set twoFactorEnabled
  // (that flag belongs to better-auth's TOTP flow). Still stamp the deadline
  // bookkeeping so the Security page reminder reflects reality for everyone.
  const policy = await getEnforcementPolicy();
  if (policy?.mfaRequired && key.user.twoFactorEnabled !== true && !key.user.mfaDeadlineAt) {
    const anchor = policy.mfaEnabledAt ?? key.user.createdAt;
    await prisma.user
      .update({ where: { id: key.user.id }, data: { mfaDeadlineAt: new Date(anchor.getTime() + policy.mfaGraceDays * 86_400_000) } })
      .catch(() => undefined);
  }

  await writeAuditDirect({
    ctx: { actorId: key.userId, actorEmail: key.user.email, ip: null },
    category: "auth",
    action: "auth.sign_in_passkey",
    entity: "user",
    entityId: key.userId,
    after: { email: key.user.email, passkeyId: key.id, name: key.name },
  }).catch(() => undefined);

  // Session minting: same one-time-token handoff as SSO; this endpoint hands
  // back a token the SPA redeems via better-auth's /one-time-token/verify to
  // receive a normal cookie session. One session-creation path, not two.
  const ott = await mintOneTimeTokenForUser(key.userId, { ip: null, userAgent: c.req.header("user-agent") ?? null });
  return c.json({ ott, userId: key.userId });
});
