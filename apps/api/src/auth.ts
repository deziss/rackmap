import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware, getIP } from "better-auth/api";
import { admin, twoFactor, oneTimeToken } from "better-auth/plugins";
import { resolveSignInEnforcement, resolveSignInEnforcementAfter } from "./lib/ee-hooks.js";
import { prisma } from "./db.js";
import { env } from "./env.js";
import { ac, roles } from "@inv/shared";
import { writeAuditDirect } from "./lib/audit.js";
import { signInAccountKey, signInAccountLimit } from "./middleware/rate-limit.js";

// Better Auth otherwise infers the cookie "secure" flag from baseURL. Set it explicitly so an
// https deployment always gets Secure session cookies, including when BETTER_AUTH_URL is left
// at an internal http:// value behind a TLS-terminating proxy that serves an https WEB_ORIGIN.
/**
 * CIDRs treated as proxies when resolving the client IP. Defaults to loopback
 * plus the RFC1918 ranges, which is where a reverse proxy sits in every
 * deployment shape this project ships.
 */
const trustedProxyCidrs = (env.TRUSTED_PROXY_CIDRS.trim()
  ? env.TRUSTED_PROXY_CIDRS.split(",").map((c) => c.trim()).filter(Boolean)
  : ["127.0.0.0/8", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]);

const useSecureCookies =
  env.BETTER_AUTH_URL.startsWith("https://") || env.WEB_ORIGIN.startsWith("https://");

/**
 * T4-AUTH sign-in enforcement (modules/enterprise-auth/enforcement.ts) — kept
 * as inline wrappers so this file reads as one hook pipeline:
 *   rate-limit → enforced-SSO refusal → [password check] → MFA-deadline refusal
 */
/**
 * Per-account sign-in limit (see signInAccountLimit in middleware/rate-limit.ts).
 * Runs before the password is checked, so a throttled attempt costs no hash.
 *
 * 2FA verification is not covered here: its body carries no email, and the
 * twoFactor plugin already limits /two-factor/* to 3 per 10s per IP. Every
 * fresh 2FA challenge also requires a correct password, which this bounds.
 * (Moved verbatim out of the options literal when T4-AUTH needed a composed
 * before-hook pipeline — behaviour identical.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-auth's middleware context type is structurally heavy; the inline version inferred it, a standalone fn must spell it.
function signInAccountRateLimit(ctx: any): void {
  if (!env.AUTH_RATE_LIMIT_ENABLED || ctx.path !== "/sign-in/email") return;
  const email = (ctx.body as { email?: unknown } | undefined)?.email;
  if (typeof email !== "string" || !email.trim()) return; // body validation rejects it

  const hit = signInAccountLimit.hit(signInAccountKey(email));
  if (hit.allowed) return;

  if (hit.firstRejection) {
    const normalized = email.trim().toLowerCase();
    void writeAuditDirect({
      ctx: {
        actorId: null,
        actorEmail: normalized,
        ip: ctx.request ? getIP(ctx.request, ctx.context.options) : null,
      },
      category: "security",
      action: "security.rate_limited",
      entity: "RateLimit",
      after: {
        route: "POST /api/auth/sign-in/email",
        scope: "account",
        limit: signInAccountLimit.max,
        windowMs: signInAccountLimit.windowMs,
      },
    }).catch(() => {
      /* never fail a request because the audit write failed */
    });
  }

  throw new APIError(
    "TOO_MANY_REQUESTS",
    {
      code: "RATE_LIMITED",
      message: `Too many sign-in attempts for this account. Try again in ${hit.retryAfterSec}s.`,
    },
    { "Retry-After": String(hit.retryAfterSec) },
  );
}

/**
 * T4-AUTH enforced-SSO before-half (thin path guard around the enterprise
 * hook). The hook itself lives in ee/; it is resolved per request through the
 * lib/ee-hooks.ts registry, so this file never imports the commercial package
 * and a free install runs the no-op default.
 */
async function ssoEnforcementBefore(ctx: any): Promise<void> {
  if (ctx.path !== "/sign-in/email") return;
  await resolveSignInEnforcement()(ctx);
}
/**
 * T4-AUTH MFA-deadline after-half — resolved lazily for the same reason.
 * (the wrapper itself lives inline in hooks.after; this function is that hook)
 */
async function mfaEnforcementAfter(ctx: any): Promise<void> {
  await resolveSignInEnforcementAfter()(ctx);
}

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  // TRUSTED_ORIGINS defaults to WEB_ORIGIN (see env.ts). "*" is an explicit opt-in wildcard that
  // makes validateOrigin accept everything — env.ts warns loudly at boot when it is in effect.
  trustedOrigins:
    env.TRUSTED_ORIGINS === "*"
      ? ["*"]
      : env.TRUSTED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),

  emailAndPassword: {
    enabled: true,
    // Self-signup is off unless ALLOW_SELF_SIGNUP=true; admins create accounts instead.
    // When it is on, the admin plugin assigns "viewer" as the default role.
    disableSignUp: !env.ALLOW_SELF_SIGNUP,
    minPasswordLength: 8,
    autoSignIn: true,
  },

  session: {
    // The cookie cache lets Better Auth reconstruct a session from a signed
    // cookie without a DB read. Banning a user deletes their DB sessions but
    // cannot invalidate an already-issued cache entry, so the window here is
    // how long a ban or role downgrade could go unnoticed on paths that use
    // the cache. requireSession passes disableCookieCache, so authenticated
    // API routes always read through; this window applies to Better Auth's own
    // endpoints only. Kept short regardless.
    cookieCache: { enabled: true, maxAge: 60 },
  },

  advanced: {
    useSecureCookies,
    ipAddress: {
      // Better Auth keys its rate limiter on the client IP. By default it reads
      // X-Forwarded-For with no proxy-trust check, so rotating that header gives
      // an attacker an unlimited sign-in bucket. Only honour forwarding headers
      // when the operator has declared there is a trusted proxy in front.
      ipAddressHeaders: env.TRUST_PROXY ? ["x-forwarded-for", "x-real-ip"] : [],
      // Without this, Better Auth returns null for any X-Forwarded-For carrying
      // more than one value rather than guessing which hop is the client — and
      // the rate limiter then falls back to one shared bucket for every caller.
      // Defaulting to the private ranges covers the bundled nginx and the usual
      // ingress/LB case; override for a CDN whose egress is public.
      ...(env.TRUST_PROXY ? { trustedProxies: trustedProxyCidrs } : {}),
    },
  },

  // Per client IP. Kept generous for sign-in so a shared-NAT office is not
  // locked out; the per-ACCOUNT limit in `hooks.before` below is what bounds
  // password guessing against any one user.
  rateLimit: {
    enabled: env.AUTH_RATE_LIMIT_ENABLED,
    window: env.AUTH_RATE_LIMIT_WINDOW,
    max: env.AUTH_RATE_LIMIT_MAX,
    customRules: {
      "/sign-in/email": {
        window: env.AUTH_LOGIN_RATE_LIMIT_WINDOW,
        max: env.AUTH_LOGIN_RATE_LIMIT_MAX,
      },
    },
  },

  hooks: {
    // better-auth runs ONE middleware per hooks slot; this composed before-
    // chain keeps the order intentional: the per-account rate limiter first (a
    // throttled attempt pays for no policy DB read), then the T4-AUTH
    // enforced-SSO refusal. Both run before the password is checked; both
    // return immediately for every path except /sign-in/email.
    before: createAuthMiddleware(async (ctx) => {
      signInAccountRateLimit(ctx);
      await ssoEnforcementBefore(ctx);
    }),
    // T4-AUTH: once (and only once) the password has verified and a session
    // exists, enforce the MFA deadline — refusing there (not before) is what
    // stops the hook from doubling as an account-enumeration oracle.
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-in/email") return;
      await mfaEnforcementAfter(ctx);
    }),
  },

  plugins: [
    admin({
      ac,
      roles,
      defaultRole: "viewer",
    }),
    twoFactor(),
    // T4-AUTH: one-time-token is the session handoff used by the SSO callback
    // and passkey sign-in (see lib/session-handoff.ts). The browser redeems
    // the OTT through this plugin's own /one-time-token/verify endpoint, so
    // session cookies are only ever written by better-auth itself.
    // storeToken:"hashed" — the Verification row keeps only a hash of the
    // OTT; a DB read alone cannot mint sessions. disableClientRequest is NOT
    // set: generate stays usable by authenticated callers (token-exchange
    // style redirects), verify is the flow our handoff needs.
    oneTimeToken({ storeToken: "hashed" }),
  ],

  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          await prisma.notificationPreference.create({
            data: { userId: user.id },
          }).catch((err) => console.error("[auth] failed to create default pref:", err));

          const { notifyUserRegistered } = await import("./services/notify.service.js");
          notifyUserRegistered({ id: user.id, email: user.email, name: user.name || "User" }).catch((err) => console.error("[notify] failed:", err));

          await writeAuditDirect({
            ctx: { actorId: user.id, actorEmail: user.email, ip: null },
            category: "auth",
            action: "user.create",
            entity: "User",
            entityId: user.id,
            after: { email: user.email },
          });
        },
      },
    },
  },
});

export type Auth = typeof auth;
