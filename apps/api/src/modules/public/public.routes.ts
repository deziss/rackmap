import { Hono } from "hono";
import { env } from "../../env.js";
import { prisma } from "../../db.js";

/**
 * Unauthenticated configuration the sign-in page needs before a session exists.
 *
 * Only advertise flags that change what the login UI should offer. Nothing here
 * may reveal deployment details — this endpoint is reachable by anyone who can
 * reach the API.
 *
 * T4-AUTH additions:
 *  - `passkeys`: whether the login page offers the passkey button. Read from
 *    the DB policy only if the row already exists (a login page must not
 *    bootstrap rows or fail when the DB is briefly down — default true, the
 *    ceremony itself is the authority and the *server* enforces the policy).
 *  - `sso`: display names of ENABLED connections. Names are safe pre-login in
 *    the same way an IdP's own login page lists RPs: they disclose that this
 *    deployment trusts "Okta", not any client id, issuer or endpoint. The list
 *    is intentionally name+slug only — that is the enumeration budget we are
 *    willing to spend, and only slugs appear in /sso/start URLs anyway.
 */
export const publicRoutes = new Hono().get("/config", async (c) => {
  let sso: { id: string; displayName: string }[] = [];
  try {
    sso = await prisma.idpConnection.findMany({
      where: { enabled: true },
      select: { providerId: true, displayName: true },
      orderBy: { displayName: "asc" },
      take: 10,
    }).then((rows) => rows.map((r) => ({ id: r.providerId, displayName: r.displayName })));
  } catch {
    /* DB briefly unavailable: the login page still renders with password. */
  }
  return c.json({
    allowSelfSignup: env.ALLOW_SELF_SIGNUP,
    // Online checkout only works with a payment backend; with BILLING_MODE
    // "disabled" the UI offers license-key activation instead.
    billingEnabled: env.BILLING_MODE === "simulated",
    passkeys: true, // free for all; ceremony enforces what it can
    sso,
  });
});
