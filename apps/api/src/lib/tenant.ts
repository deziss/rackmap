import type { Context } from "hono";
import { z } from "zod";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { forbidden, notFound, AppError } from "./errors.js";
import { writeAuditDirect } from "./audit.js";
import { authenticate } from "../middleware/session.js";
import { getLicenseStatus } from "../services/license.service.js";
import type { TenantBranding } from "@inv/shared";
import { DEFAULT_TENANT_SLUG } from "@inv/shared";

/**
 * T4-MSP multi-tenancy: the single enforcement seam.
 *
 * Model: `Tenant` rows are MSP clients. Client-owned tables carry a
 * `tenantId` (narrow scope: servers, services, locations, racks, alert
 * channels/events, BMC credentials, maintenance windows, runbooks + runs,
 * heartbeats, discovery scans/results, cloud-sync configs, compliance
 * policies, status pages). Users stay GLOBAL; where they may act is
 * `UserTenantRole` membership. This file is the ONLY place that decides
 * "which tenant does this request operate in" — every scoped route funnels
 * through `activeTenantId()` here. Exhaustive tests live in
 * tests/msp-isolation.test.ts; if you add a scoped table, extend
 * SCOPED_MODELS there and here.
 *
 * Flag-off invariant (the whole product depends on it): when the `msp`
 * licence flag or MSP_ENABLED is off, `isMspEnabled()` is false, the header
 * and query parameters are NEVER read, `activeTenantId()` returns null for
 * everyone, every scoped filter degrades to `{}` — and the existing queries
 * run literally unchanged. No new 403s, no new keys, byte-identical shapes.
 */

/** The header an operator (or the web switcher) sends to pin the tenant. */
export const TENANT_HEADER = "x-rackmap-tenant";
export const TENANT_QUERY_PARAM = "tenant";

/** Reserved slug/id of the pre-tenancy deployment (migration backfills here). */
export const DEFAULT_TENANT_ID = 1;

declare module "hono" {
  interface ContextVariableMap {
    /** Raw requested tenant slug-or-id from header/query, before validation. */
    requestedTenant: string | undefined;
    /** Resolved effective tenant id for this request (lazy-set). */
    resolvedTenantId: number | null;
  }
}

// ─── The flag ────────────────────────────────────────────────────────────────

const FLAG_CACHE_MS = 60_000;
let flagCache: { at: number; on: boolean } | null = null;

/**
 * True only when the Enterprise `msp` licence feature is on AND the operator
 * has not forced MSP_ENABLED=false. Cached for 60s like alerting/license.ts —
 * this runs on every scoped request, and getLicenseStatus costs two queries.
 */
export async function isMspEnabled(): Promise<boolean> {
  if (!env.MSP_ENABLED) return false;
  const now = Date.now();
  if (flagCache && now - flagCache.at < FLAG_CACHE_MS) return flagCache.on;
  const status = await getLicenseStatus();
  const on = !!status.features["msp"];
  flagCache = { at: now, on };
  return on;
}

/** Drop the cached flag verdict (license activate/deactivate, tests). */
export function invalidateMspFlagCache(): void {
  flagCache = null;
}

// ─── The reserved default tenant ─────────────────────────────────────────────

let defaultTenantChecked = false;

/**
 * The migration inserts `default` (id 1); `prisma db push` databases (tests,
 * dev) skip migrations, so ensure the row exists before anything stamps it.
 * Idempotent and cheap; one SELECT, only until it has succeeded once.
 */
export async function ensureDefaultTenant(): Promise<void> {
  if (defaultTenantChecked) return;
  const existing = await prisma.tenant.findUnique({ where: { id: DEFAULT_TENANT_ID }, select: { id: true } });
  if (!existing) {
    try {
      await prisma.tenant.create({
        data: {
          id: DEFAULT_TENANT_ID,
          name: "Default",
          slug: DEFAULT_TENANT_SLUG,
        },
      });
    } catch {
      // Lost a race against another process — the row exists now either way.
      const after = await prisma.tenant.findUnique({ where: { id: DEFAULT_TENANT_ID }, select: { id: true } });
      if (!after) throw new AppError("INTERNAL", "default tenant missing and could not be created", 500);
    }
  }
  defaultTenantChecked = true;
}

/** Test hook: forget the cached existence check. */
export function resetDefaultTenantCacheForTests(): void {
  defaultTenantChecked = false;
}

// ─── The seam ────────────────────────────────────────────────────────────────

function requestedRaw(c: Context): string | undefined {
  return c.get("requestedTenant");
}

const NUMERIC = /^\d{1,9}$/;

async function resolveRequested(raw: string): Promise<{ id: number } | null> {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (NUMERIC.test(trimmed)) {
    const t = await prisma.tenant.findUnique({ where: { id: Number(trimmed) }, select: { id: true, slug: true, enabled: true } });
    return t ? { id: t.id } : null;
  }
  const t = await prisma.tenant.findUnique({ where: { slug: trimmed.toLowerCase() }, select: { id: true, slug: true, enabled: true } });
  return t ? { id: t.id } : null;
}

/**
 * Tenant ids the caller may act in, and their per-tenant role.
 *
 *  - Global admins (instance staff) reach every ENABLED tenant without
 *    membership rows — they are the MSP running the console.
 *  - Everyone else: the default tenant (the MSP's own + everything predating
 *    tenancy, so an in-place upgrade breaks nobody) plus the ENABLED tenants
 *    they hold a UserTenantRole row for.
 */
export async function tenantSetFor(user: { id: string; role: string }): Promise<{ ids: Set<number>; roleByTenant: Map<number, string> }> {
  await ensureDefaultTenant();
  const memberships = await prisma.userTenantRole.findMany({
    where: { userId: user.id },
    select: { tenantId: true, role: true },
  });
  const roleByTenant = new Map(memberships.map((m) => [m.tenantId, m.role]));
  const candidateIds = user.role === "admin"
    ? (await prisma.tenant.findMany({ where: { enabled: true }, select: { id: true } })).map((t) => t.id)
    : memberships.map((m) => m.tenantId);
  const enabled = await prisma.tenant.findMany({
    where: { id: { in: [...new Set([...candidateIds, DEFAULT_TENANT_ID])] } , enabled: true },
    select: { id: true },
  });
  const enabledIds = new Set(enabled.map((t) => t.id));
  const ids = new Set<number>(user.role === "admin" ? candidateIds : candidateIds.filter((id) => enabledIds.has(id)));
  // Non-admins always keep the default tenant while it is enabled (see above);
  // admins get it automatically through candidateIds since it is enabled.
  if (user.role !== "admin" && enabledIds.has(DEFAULT_TENANT_ID)) ids.add(DEFAULT_TENANT_ID);
  return { ids, roleByTenant };
}

async function auditForbidden(c: Context, raw: string): Promise<void> {
  const user = c.get("user");
  writeAuditDirect({
    ctx: { actorId: user?.id ?? null, actorEmail: user?.email ?? null, ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip") ?? null },
    category: "security",
    action: "tenant.forbidden",
    entity: "Tenant",
    entityId: raw.slice(0, 60),
    after: { path: new URL(c.req.url).pathname },
  }).catch(() => {/* non-blocking */});
}

/**
 * Resolve the effective tenant for this request. Returns null when MSP mode
 * is OFF for anyone — callers must treat null as "no tenant filter at all".
 *
 * Resolution order: header X-RackMap-Tenant → ?tenant= → the accessible
 * default tenant. A header/query naming a tenant outside the caller's set,
 * disabled, or unknown is a 403 (plus a security-audit row) — it must never
 * fall back silently, and it must never answer differently for a tenant that
 * exists vs one that does not beyond the 403 shape itself.
 */
export async function activeTenantId(c: Context): Promise<number | null> {
  if (!(await isMspEnabled())) return null;
  // `null` is a meaningful cached answer ("enabled, but this request has no
  // tenant scope" — unauthenticated). undefined = not resolved yet.
  const cached = c.get("resolvedTenantId");
  if (cached !== undefined) return cached;

  const user = c.get("user");
  if (!user) {
    // Public/unauthenticated surfaces never scope here (public status pages
    // resolve tenancy from the page row itself, see status-page.service).
    // Deliberately NOT cached: a global middleware can run this before
    // requireSession has populated the user; caching null would then pin the
    // whole request to "unscoped" for every later decision.
    return null;
  }

  const set = await tenantSetFor(user);
  const raw = requestedRaw(c);
  let effective: number | null = null;

  if (raw !== undefined && raw.trim() !== "") {
    const r = await resolveRequested(raw);
    if (!r || !set.ids.has(r.id)) {
      await auditForbidden(c, raw);
      throw forbidden("No access to this tenant");
    }
    effective = r.id;
  } else if (set.ids.has(DEFAULT_TENANT_ID)) {
    effective = DEFAULT_TENANT_ID;
  } else if (set.ids.size > 0) {
    effective = Math.min(...set.ids);
  } else {
    await auditForbidden(c, "<none accessible>");
    throw forbidden("No tenant access for this account");
  }

  c.set("resolvedTenantId", effective);
  return effective;
}

/**
 * The WHERE fragment scoped routes add to their queries. Flag-off this is
 * `{}` — the query the route ran last week, character for character.
 */
export async function tenantWhere(c: Context): Promise<{ tenantId: number } | Record<string, never>> {
  const t = await activeTenantId(c);
  return t === null ? {} : { tenantId: t };
}

/** Row-loaded guard for detail/mutation routes: 404, never 403-with-info. */
export async function assertRowTenant(
  c: Context,
  row: { tenantId: number | null } | null | undefined,
  entity = "Resource",
): Promise<void> {
  const t = await activeTenantId(c);
  if (t === null) return; // flag off: no scoping exists
  if (!row) throw notFound(entity);
  if (row.tenantId !== t) throw notFound(entity);
}

/**
 * Route-level middleware factory: guards EVERY `/:id/...` path under a
 * scoped mount with one row fetch. Mounted AFTER requireSession inside each
 * scoped module, so `c.get("user")` exists. Flag-off this is a boolean check
 * and `next()` — no query, no decision, byte-identical behaviour.
 *
 * Cross-tenant ids answer 404 with the module's own entity wording, exactly
 * what the route's own notFound would have produced for a missing row: the
 * response cannot distinguish "not yours" from "does not exist".
 */
export function scopedRowGuard(
  fetch: (id: number) => Promise<{ tenantId: number | null } | null>,
  entity = "Resource",
  paramName = "id",
) {
  return async (c: Context, next: () => Promise<void>) => {
    if (!(await isMspEnabled())) return next();
    const raw = c.req.param(paramName);
    if (raw === undefined) return next(); // collection path, nothing to guard
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1) return next(); // route validators will 400
    // Guards run at mount level, possibly before requireSession — resolve the
    // caller first (same 401/403 semantics; apiKeyAuth callers are a no-op).
    const err = await authenticate(c);
    if (err) return err;
    const row = await fetch(id);
    // Only guard EXISTING rows. A missing row falls through so the route's
    // own authz runs first — exactly the pre-tenancy ordering (a caller
    // without read permission on a missing id still gets 403 before 404).
    // Cross-tenant rows answer 404 here in every case.
    if (row) await assertRowTenant(c, row, entity);
    return next();
  };
}

/**
 * Middleware: captures the requested tenant raw string WITHOUT touching
 * permissions (validation happens in activeTenantId, lazily, where a user is
 * guaranteed). Mounted globally after apiKeyAuth; flag-off it is one env-var
 * read and no database work.
 */
export async function captureRequestedTenant(c: Context, next: () => Promise<void>): Promise<void> {
  if (env.MSP_ENABLED) {
    const raw = c.req.header(TENANT_HEADER) ?? c.req.query(TENANT_QUERY_PARAM);
    if (raw !== undefined) c.set("requestedTenant", String(raw).slice(0, 128));
  }
  await next();
}

// ─── Tenant management (console service) ─────────────────────────────────────

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$/;

export function parseBranding(raw: string): TenantBranding {
  try {
    const parsed = z.record(z.string(), z.string()).safeParse(JSON.parse(raw));
    if (!parsed.success) return {};
    const b = TenantBrandingLoose.safeParse(parsed.data);
    return b.success ? b.data : {};
  } catch {
    return {};
  }
}

// Lenient at READ time: a hand-edited brandingJson with a bad accent must not
// 500 the console; invalid fields are simply dropped. Writes use the strict
// TenantBrandUpdateInput from @inv/shared.
const TenantBrandingLoose = z.object({
  displayName: z.string().min(1).max(80).optional(),
  logoUrl: z.string().max(300).optional(),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  emailFromName: z.string().min(1).max(80).optional(),
  emailFooter: z.string().max(300).optional(),
  statusPageBrand: z.string().max(120).optional(),
});

export interface TenantRow {
  id: number;
  name: string;
  slug: string;
  brandingJson: string;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function toTenantDto(row: TenantRow, myRole: string, hostCount?: number) {
  return {
    id: String(row.id),
    name: row.name,
    slug: row.slug,
    enabled: row.enabled,
    branding: parseBranding(row.brandingJson),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    myRole,
    ...(hostCount !== undefined ? { hostCount } : {}),
  };
}
