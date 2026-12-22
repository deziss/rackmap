// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { APIError, getIP } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { prisma } from "@inv/api/src/db.js";
import { writeAuditDirect } from "@inv/api/src/lib/audit.js";
import { getEnforcementPolicy, ssoAppliesTo, mfaAppliesTo } from "@inv/api/src/services/auth-policy.service.js";

/**
 * T4-AUTH sign-in enforcement — the better-auth hook pair around /sign-in/email.
 * This is where enforced-SSO and the MFA deadline actually bite, and why here:
 * the brief demands the password door close for accounts the IdP owns, and
 * every other seam (app-level proxy, route guards) runs AFTER better-auth has
 * already minted the session cookie. Only these hooks fire between "password
 * correct" and "here is your session".
 *
 * Fail-open rule in one sentence: if the policy row cannot be READ, the
 * attempt proceeds — an outage of the governance table must not also be an
 * outage of every login. (The enforcement that matters is the row an admin
 * deliberately wrote; being unable to read it is an incident, not a policy.)
 *
 * They are exported as plain async (ctx, next) functions — auth.ts wraps them
 * in createAuthMiddleware with the path matcher, keeping this file free of
 * the plugin's middleware generic soup.
 */

// ── before /sign-in/email: enforced SSO ─────────────────────────────────────

export async function signInEnforcement(ctx: any): Promise<void> {
  const email = (ctx.body as { email?: unknown } | undefined)?.email;
  if (typeof email !== "string" || !email.trim()) return; // body validation rejects it later
  const normalized = email.trim().toLowerCase();

  const policy = await getEnforcementPolicy();
  if (!policy) return; // fail open, see header

  // Refuse password sign-in for governed accounts. The one exception is an
  // account that has a passkey — deliberate: WebAuthn assertions are
  // phishing-resistant proofs (the origin check lives inside the signature),
  // and "phishing-resistant methods stay open, password+nothing closes" is
  // exactly how Entra/Google document enforced-SSO rollouts.
  if (ssoAppliesTo(policy, normalized)) {
    const user = await prisma.user
      .findUnique({ where: { email: normalized }, select: { id: true, passkeys: { select: { id: true }, take: 1 } } })
      .catch(() => null);
    if (!user || user.passkeys.length === 0) {
      void auditRefusal(ctx, user?.id ?? null, normalized, "auth.sso_login_refused", { email: normalized, ssoDomains: policy.ssoDomains });
      throw new APIError("FORBIDDEN", {
        // One message for "unknown email" and "governed email": a sign-in
        // form must never confirm which accounts exist, and enforced-SSO
        // deployments are precisely where enumeration is worth money.
        message: "Password sign-in is disabled for this account. Sign in with your company SSO or a passkey.",
        code: "SSO_REQUIRED",
      });
    }
  }
}

// ── after /sign-in/email: the MFA deadline ──────────────────────────────────

/**
 * Runs after the endpoint produced (or failed to produce) a session — so the
 * refusal only ever lands on someone who KNOWS the password. That ordering is
 * what stops enforcement from doubling as an enumeration oracle: an
 * ungoverned wrong-password 401 and a governed right-password 403 stay
 * indistinguishable to anyone without the credentials.
 *
 * Refusing means KILLING the session better-auth just minted (DB delete) and
 * scrubbing staged Set-Cookie entries — a 403 that also sets a session cookie
 * is a vulnerability, full stop; the twoFactor plugin ships its own
 * removeSetCookieEntries for exactly this class of bug.
 */
export async function signInEnforcementAfter(ctx: any): Promise<void> {
  // better-auth runs this AFTER the endpoint produced (or failed to produce)
  // a session; ctx.context.newSession is the outcome to judge.
  const session = ctx.context.newSession;
  if (!session) return; // wrong password / banned: nothing to enforce on

  const policy = await getEnforcementPolicy();
  if (!policy) return;

  const full = await prisma.user
    .findUnique({
      where: { id: session.user.id },
      select: { id: true, email: true, twoFactorEnabled: true, mfaDeadlineAt: true, createdAt: true },
    })
    .catch(() => null);
  if (!full) return;

  // Stamp the grace clock on first contact after the policy turned on. Anchor
  // is policy.mfaEnabledAt (NOT now) so enabling the policy last month does
  // not hand out fresh grace on each login.
  if (policy.mfaRequired && full.twoFactorEnabled !== true && !full.mfaDeadlineAt) {
    const anchor = policy.mfaEnabledAt ?? full.createdAt;
    await prisma.user
      .update({ where: { id: full.id }, data: { mfaDeadlineAt: new Date(anchor.getTime() + policy.mfaGraceDays * 86_400_000) } })
      .catch(() => undefined);
  }

  if (!mfaAppliesTo(policy, full.email)) return;
  // Users with twoFactorEnabled run better-auth's own 2FA flow (untouched —
  // backward compatible per the brief). Enforcement here is only for people
  // the policy governs who have no second factor at all.
  if (full.twoFactorEnabled === true) return;
  if (full.email.toLowerCase() === policy.breakGlassEmail?.toLowerCase()) return;

  const deadline =
    full.mfaDeadlineAt ?? new Date((policy.mfaEnabledAt ?? full.createdAt).getTime() + policy.mfaGraceDays * 86_400_000);
  if (deadline > new Date()) return; // still in grace — login proceeds, UI nudges

  try {
    await prisma.session.deleteMany({ where: { token: session.session.token } });
  } catch {
    /* token already gone: the refusal still stands */
  }
  // Official cookie API (better-auth/cookies — the same call the twoFactor
  // plugin's after-hook makes when it kills a pre-2FA session): removes the
  // staged/expired Set-Cookie entries including chunked variants, so the 403
  // cannot smuggle a live session cookie onto the wire.
  deleteSessionCookie(ctx, true);
  // deleteSessionCookie appends *expired* Set-Cookie entries; a raw-headers
  // reader (proxy logs, observability) earlier in the stream could still see
  // the valid value the endpoint staged. For a refusal we scrub every session
  // cookie entry on this response entirely — better-auth's own plugin does
  // this internally (removeSetCookieEntries, not exported) for the 2FA case.
  scrubSessionCookieEntries(ctx);
  ctx.context.setNewSession(null);
  void auditRefusal(ctx, full.id, full.email, "auth.mfa_enforced_refused", { email: full.email });
  throw new APIError("FORBIDDEN", {
    message:
      "Two-factor authentication is required for your account and the grace period has ended. Register an authenticator app or a passkey, or contact your administrator.",
    code: "MFA_REQUIRED",
  });
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Drop ALL session-cookie Set-Cookie entries (exact + chunked ".0" variants)
 *  staged on this response's header bags, regardless of value. */
function scrubSessionCookieEntries(ctx: any): void {
  const name: string | undefined = ctx?.context?.authCookies?.sessionToken?.name;
  if (!name) return;
  const bags = new Set<Headers>();
  if (ctx?.responseHeaders) bags.add(ctx.responseHeaders as Headers);
  if (ctx?.context?.responseHeaders) bags.add(ctx.context.responseHeaders as Headers);
  for (const headers of bags) {
    const kept = headers.getSetCookie().filter((cookie) => {
      const eq = cookie.indexOf("=");
      const cookieName = eq === -1 ? cookie : cookie.slice(0, eq);
      return !(cookieName === name || cookieName.startsWith(`${name}.`));
    });
    headers.delete("set-cookie");
    for (const c of kept) headers.append("set-cookie", c);
  }
}

/** Fire-and-forget: a failing audit write must never turn a correct refusal
 *  into a successful login, nor into a 500. */
async function auditRefusal(
  ctx: any,
  userId: string | null,
  email: string,
  action: "auth.sso_login_refused" | "auth.mfa_enforced_refused",
  detail: Record<string, unknown>,
): Promise<void> {
  await writeAuditDirect({
    ctx: { actorId: userId, actorEmail: email, ip: ctx.request ? getIP(ctx.request, ctx.context?.options) : null },
    category: "auth",
    action,
    entity: "user",
    entityId: userId ?? undefined,
    after: detail,
  }).catch(() => undefined);
}
