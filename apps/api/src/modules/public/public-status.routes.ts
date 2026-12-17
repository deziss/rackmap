import { Hono, type Context } from "hono";
import { timingSafeEqual, createHash } from "node:crypto";
import { STATUS_PAGE_SLUG_PATTERN } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { fixedWindowCounter, rateLimit, callerIdentity } from "../../middleware/rate-limit.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { STATUS_PAGE_SELECT, buildPublicPage, hashStatusPageToken, type StatusPageRow } from "../../services/status-page.service.js";

/**
 * Public status pages — mounted at /api/v1/public/status, UNAUTHENTICATED and
 * before apiKeyAuth, like the heartbeat ping surface.
 *
 *   GET /api/v1/public/status/:slug              page payload
 *   GET /api/v1/public/status/:slug/history      the same payload's history only
 *
 * Visibility:
 *  - `public` pages answer anyone.
 *  - `token` pages require the access token in `?token=` or the
 *    `X-Status-Page-Token` header. A missing or wrong token is a plain 404, not
 *    401/403: the difference would confirm a slug exists, and a slug is the only
 *    identifier this surface publishes.
 *
 * Two independent rate limits, mirroring heartbeat-ping.routes.ts:
 *  - per page+peer, so one visitor or dashboard polling every 30 s costs nothing;
 *  - per peer across all slugs, which is what bounds slug guessing.
 *
 * Single-process limiter: the same caveat as middleware/rate-limit.ts. Status
 * pages are the first anonymous *read* surface, so the read is cached for
 * STATUS_PAGE_CACHE_SECONDS via Cache-Control as well — the limiter protects the
 * database, the header protects it from honest refresh storms.
 *
 * ── What this can say ──────────────────────────────────────────────────────
 * Everything the caller gets is built by `buildPublicPage`, field by field, from
 * explicit `select`s. It contains no hostname, IP, port, domain, email, token or
 * credential, no component ids, and nothing about a component the page does not
 * list. The only name published for a component is the operator-written
 * `displayName`.
 */

const MINUTE_MS = 60_000;

/** Hono path-parameter guard: the slug shape, inline. `/status/anything-else` 404s before a query. */
const SLUG = "{[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])}";

/**
 * `env` is parsed once at import, so the limit is fixed for the process lifetime
 * like every other limiter in this repo; changing it takes a restart.
 */
const PAGE_LIMIT_MAX = env.STATUS_PAGE_RATE_LIMIT_MAX;

/** Keyed on the hashed slug so an attempted slug does not become a map key in clear. */
const pageLimit = rateLimit({
  windowMs: MINUTE_MS,
  max: PAGE_LIMIT_MAX,
  key: (c: Context) => `sp:${callerIdentity(c)}:${slugHash(c)}`,
  message: "Too many requests for this status page. Try again shortly.",
});

/** Per peer across all pages: this is the one that makes slug guessing pointless. */
const peerLimit = rateLimit({
  windowMs: MINUTE_MS,
  max: 300,
  key: (c: Context) => `spper:${callerIdentity(c)}`,
  message: "Too many requests. Try again shortly.",
});

function slugHash(c: Context): string {
  return createHash("sha256").update(c.req.param("slug") ?? "").digest("hex").slice(0, 16);
}

/**
 * Denied-access audit, on its own counter: the request itself is already allowed
 * through the limiter, and a row per rejection would let whoever is probing for
 * slugs flood the audit table — the same trap middleware/rate-limit.ts documents
 * for blocked requests. The FIRST denial per peer+slug per window is written;
 * enough to spot a sweep, useless as a denial-of-storage weapon.
 */
const denialAuditBudget = fixedWindowCounter({ windowMs: MINUTE_MS, max: 1 });

/** 404 for "no such page, and I am not telling you why". */
function hidden(c: Context, slug: string, reason: "missing" | "disabled" | "token") {
  const key = `${callerIdentity(c)}|${slugHash(c)}|${reason}`;
  if (denialAuditBudget.hit(key).allowed) {
    void writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "status_page.access_denied",
      entity: "StatusPage",
      entityId: slug.slice(0, 60),
      after: { reason },
    }).catch(() => {
      /* never fail a request because the audit write failed */
    });
  }
  return c.json({ error: { code: "NOT_FOUND", message: "Status page not found" } }, 404);
}

/**
 * Compares the sha256 of the supplied token with the stored hash.
 *
 * Constant-time over the hashes: the stored value is already a hash, so a
 * timing side channel here would reveal nothing about the token — but the
 * comparison is free to be strict anyway, and `timingSafeEqual` throws on a
 * length mismatch, which the guard below handles.
 */
function tokenOk(supplied: string | null, storedHash: string | null): boolean {
  if (!supplied || !storedHash) return false;
  const candidate = hashStatusPageToken(supplied);
  if (candidate.length !== storedHash.length) return false;
  return timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(storedHash, "hex"));
}

function suppliedToken(c: Context): string | null {
  const header = c.req.header("x-status-page-token");
  if (header && header.length <= 200) return header;
  const query = c.req.query("token");
  return query && query.length <= 200 ? query : null;
}

async function loadPage(slug: string): Promise<StatusPageRow | null> {
  if (!STATUS_PAGE_SLUG_PATTERN.test(slug)) return null;
  const row = await prisma.statusPage.findUnique({ where: { slug }, select: STATUS_PAGE_SELECT });
  return row ? (row as unknown as StatusPageRow) : null;
}

async function render(c: Context, slug: string, historyOnly: boolean) {
  const row = await loadPage(slug);
  if (!row || !row.enabled) return hidden(c, slug, row ? "disabled" : "missing");
  if (row.visibility === "token" && !tokenOk(suppliedToken(c), row.tokenHash)) {
    return hidden(c, slug, "token");
  }

  const { payload, maxAgeSeconds } = await buildPublicPage(row);
  if (maxAgeSeconds > 0) {
    // `private` on purpose: a shared cache in front of RackMap must not serve one
    // customer's token-protected page to another visitor who happens to hit the
    // same URL.
    c.header("Cache-Control", `private, max-age=${maxAgeSeconds}`);
  } else {
    c.header("Cache-Control", "no-store");
  }

  if (!historyOnly) return c.json(payload);
  // The history-only view is a smaller answer to the same question, not a second
  // trust boundary: identical projection rules, fewer bytes for a widget.
  return c.json({
    slug: payload.slug,
    generatedAt: payload.generatedAt,
    historyDays: payload.historyDays,
    components: payload.components.map((comp) => ({
      name: comp.name,
      status: comp.status,
      uptimePercent: comp.uptimePercent,
      hasData: comp.hasData,
      history: comp.history,
    })),
  });
}

export const publicStatusRoutes = new Hono()
  .get(`/:slug${SLUG}`, pageLimit, peerLimit, (c) => render(c, c.req.param("slug") ?? "", false))
  .get(`/:slug${SLUG}/history`, pageLimit, peerLimit, (c) => render(c, c.req.param("slug") ?? "", true));
