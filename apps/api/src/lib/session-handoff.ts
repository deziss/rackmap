import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { AppError } from "../lib/errors.js";

/**
 * T4-AUTH: mint a RackMap session for a user we have just authenticated
 * out-of-band (OIDC callback, passkey assertion) and hand it to the browser
 * through a single-use, short-lived one-time token.
 *
 * ── why this exists ─────────────────────────────────────────────────────────
 * better-auth creates sessions inside its own endpoints. The SSO callback and
 * the passkey ceremony are *our* endpoints (the brief needs our JIT/mapping/
 * enforcement logic in them), so after they succeed we must end with the same
 * cookie session better-auth would produce — WITHOUT re-implementing cookie
 * signing or reaching into a non-exported internalAdapter. The trick is the
 * product's own one-time-token plugin, designed exactly for this handoff
 * (cross-service SSO): the plugin's `/one-time-token/verify` endpoint consumes
 * a Verification row `one-time-token:<hashedToken>` whose value is a session
 * token, looks the session up, and calls the *official* setSessionCookie. So
 * all we do is create the session row (same shape the prismaAdapter writes)
 * plus that Verification row, and the plugin performs every security-relevant
 * step — hashing convention included (base64url of SHA-256, no padding — kept
 * byte-identical to the plugin's defaultKeyHasher).
 *
 * Security properties worth naming:
 *  - the OTT is 60s-lived and single-use (the plugin's consume is
 *    delete-on-read), and callers surface it only in a URL *fragment*
 *    ("#ott=...") — fragments never reach server logs and never ride Referer;
 *  - the session row on its own is inert: sessions authenticate via the
 *    signed cookie, and the OTT converts inside the plugin's verify endpoint
 *    under the normal trusted-origin checks;
 *  - an abandoned handoff leaves an orphan session, which expires with the
 *    normal session TTL and is swept by better-auth's own cleanup.
 */

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // better-auth default session lifetime

const hashOtt = (raw: string): string => createHash("sha256").update(raw).digest("base64url");

export async function mintOneTimeTokenForUser(
  userId: string,
  meta: { ip: string | null; userAgent: string | null },
): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, banned: true } });
  if (!user) throw new AppError("INTERNAL", "session handoff: unknown user", 500);
  if (user.banned === true) throw new AppError("FORBIDDEN", "Account disabled", 403);

  const sessionToken = randomBytes(30).toString("base64url");
  const ott = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  await prisma.$transaction([
    prisma.session.create({
      data: {
        id: randomBytes(24).toString("base64url"),
        token: sessionToken,
        userId,
        expiresAt,
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
      },
    }),
    prisma.verification.create({
      data: {
        id: randomBytes(24).toString("base64url"), // model id has no default; the better-auth adapter normally mints these
        identifier: `one-time-token:${hashOtt(ott)}`,
        value: sessionToken,
        expiresAt: new Date(Date.now() + 60_000),
      },
    }),
  ]);
  return ott;
}
