// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { AppError } from "@inv/api/src/lib/errors.js";
import { getAuditCtx, writeAuditDirect } from "@inv/api/src/lib/audit.js";
import { startSsoFlow, completeSsoFlow } from "../../services/idp.service.js";
import { mintOneTimeTokenForUser } from "@inv/api/src/lib/session-handoff.js";
import { env } from "@inv/api/src/env.js";

/**
 * T4-AUTH SSO sign-in routes — PUBLIC, mounted under /api/v1/public before
 * apiKeyAuth (the sign-in page calls them from an unauthenticated browser).
 *
 *   GET  /sso/start/:providerId   → 302 to the IdP (or redirect with #error)
 *   GET  /sso/callback            → code+state → session → redirect home/OTT
 *
 * Both endpoints only ever hand out things that are safe by themselves (an
 * authorize URL; an OTT that converts once inside better-auth's own verify
 * endpoint under trusted-origin checks). Errors redirect to the web app's
 * /login page with a code in the URL *fragment* — fragments never hit server
 * logs or Referer headers, and a raw error page would echo attack-controlled
 * text into HTML.
 */

export const ssoPublicRoutes = new Hono();

function webLogin(error: string | null): string {
  const base = env.WEB_ORIGIN || "http://localhost:5173";
  return `${base}/login${error ? `#ssoError=${encodeURIComponent(error)}` : ""}`;
}

ssoPublicRoutes.get("/sso/start/:providerId", async (c) => {
  // SSO *availability* is per-connection `enabled`; the enforced-SSO gate lives
  // exclusively on the password side (that is what it closes).
  const idp = await getIdpBySlug(c.req.param("providerId"));
  const origin = new URL(c.req.url).origin;
  try {
    const { redirect } = await startSsoFlow(idp.id, c.req.query("returnTo") ?? null, origin);
    return c.redirect(redirect, 302);
  } catch (e) {
    const msg = e instanceof AppError ? e.message : "SSO unavailable";
    return c.redirect(webLogin(msg.slice(0, 160)));
  }
});

async function getIdpBySlug(slug: string) {
  const { prisma } = await import("@inv/api/src/db.js");
  const r = await prisma.idpConnection.findUnique({ where: { providerId: slug } });
  if (!r || !r.enabled) throw new AppError("NOT_FOUND", "SSO provider not found", 404);
  return r;
}

const CallbackQuery = z.object({
  code: z.string().min(1).max(2048).optional(),
  state: z.string().min(1).max(2048).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(500).optional(),
});

ssoPublicRoutes.get("/sso/callback", zValidator("query", CallbackQuery), async (c) => {
  const q = c.req.valid("query");
  if (q.error) {
    // The IdP said no; its description is attacker-influenced text — never
    // echoed to the browser beyond a fixed code.
    return c.redirect(webLogin("idp-refused"));
  }
  if (!q.code || !q.state) return c.redirect(webLogin("missing-params"));
  try {
    const result = await completeSsoFlow({ code: q.code, state: q.state });
    if (result.status === "pending") {
      // JIT approval queue: the account exists but is inert. Telling the
      // browser exactly that is safe and useful (the person needs to go bug
      // an admin); it confirms the IdP identity exists on this instance,
      // which the person already proved by completing the IdP's login.
      return c.redirect(`${env.WEB_ORIGIN || "http://localhost:5173"}/login#ssoPending=1`);
    }
    const ott = await mintOneTimeTokenForUser(result.userId, {
      ip: getAuditCtx(c).ip ?? null,
      userAgent: c.req.header("user-agent") ?? null,
    });
    await writeAuditDirect({
      ctx: { actorId: result.userId, actorEmail: result.email, ip: getAuditCtx(c).ip },
      category: "auth",
      action: "auth.sign_in_sso",
      entity: "user",
      entityId: result.userId,
      after: { email: result.email, provisioned: result.provisioned },
    }).catch(() => undefined);
    const target = (result.returnTo ?? "/").startsWith("/") ? result.returnTo! : "/";
    return c.redirect(`${env.WEB_ORIGIN || "http://localhost:5173"}${target}#ott=${encodeURIComponent(ott)}`);
  } catch (e) {
    const msg = e instanceof AppError ? e.message : "SSO failed";
    return c.redirect(webLogin(msg.slice(0, 160)));
  }
});
