// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. The AGPL open core never imports this package
// statically; it is loaded at runtime by apps/api/src/lib/ee.ts (dynamic
// import, docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import type { Hono } from "hono";

import { bindEnterpriseSignInEnforcement } from "@inv/api/src/lib/ee-hooks.js";

import { ssoPublicRoutes } from "./modules/enterprise-auth/sso.routes.js";
import { scimRoutes } from "./modules/enterprise-auth/scim.routes.js";
import { authAdminRoutes } from "./modules/enterprise-auth/auth-admin.routes.js";
import { signInEnforcement, signInEnforcementAfter } from "./modules/enterprise-auth/enforcement.js";
import { tenantRoutes, tenantPublicLogoRoutes } from "./modules/tenants/tenant.routes.js";

/**
 * The single entry point the open core calls, once per process, as the LAST
 * registration step inside `createApp()` (i.e. before the server accepts a
 * request or a test issues one).
 *
 * Contract — MOUNTS AND HOOK BINDING ONLY, no `app.use()`:
 *   Hono attaches middleware only to routes registered *after* it, so a
 *   middleware registered here could never guard the core routes it is meant
 *   to police, and would silently apply to nothing. Every middleware that has
 *   to wrap enterprise routes (`apiKeyAuth`, `captureRequestedTenant`, the
 *   `mspGuard` family, the with-session CSRF wrap) is registered in the core
 *   `createApp()` before this call, exactly as it was when these routes lived
 *   in the core. The licence/feature gates themselves are unchanged and still
 *   core code (`license.service.ts`, `auth-policy.service.ts`), so an
 *   enterprise mount can never bypass a gate.
 *
 * Every route below keeps its original prefix and handler. A licence check
 * that fails answers 404 (tenant console) / 403 (gated features), which is
 * precisely what the same code did while it lived in the core; what changes is
 * only that a *free* install no longer contains the code at all, and therefore
 * answers 404 from the router.
 */
export function registerEnterprise(app: Hono): void {
  // T4-MSP: tenant logo — anonymous half of white-labelling; public status
  // pages render it, so it is served pre-auth. 404 unless tenancy is on; only
  // sniffed image types are ever stored.
  app.route("/api/v1/public/tenant-logo", tenantPublicLogoRoutes);

  // T4-AUTH SSO entry/callbacks: PUBLIC (an unauthenticated browser starts a
  // sign-in), and still inside /api/v1/public, the same prefix the core mounts
  // pre-authentication — so the core's public-surface guarantee is unchanged.
  app.route("/api/v1/public", ssoPublicRoutes);

  // T4-AUTH SCIM 2.0 server: its own prefix, authenticated by the sender's
  // `Bearer scim_...` token. `apiKeyAuth` — which now runs before this mount —
  // ignores any Authorization header that is not `Bearer sk_...`, so SCIM
  // senders reach the handler unchanged. The gate inside re-checks
  // licence/policy per request; a disabled server validates nothing at all.
  app.route("/scim/v2", scimRoutes);

  // T4-AUTH: admin Authentication page surface (SSO/SCIM/forced-MFA config).
  app.route("/api/v1/auth-admin", authAdminRoutes);

  // T4-MSP: tenant console. Entirely 404s when the Enterprise `msp` licence
  // flag (or MSP_ENABLED) is off — see modules/tenants/tenant.routes.ts.
  app.route("/api/v1/tenants", tenantRoutes);

  // Sign-in pipeline hooks: swap the core's no-op defaults for the enforced-SSO
  // and MFA-deadline hooks. auth.ts resolves these per request, so binding
  // here (before the first served request) is sufficient.
  bindEnterpriseSignInEnforcement({
    signIn: signInEnforcement,
    signInAfter: signInEnforcementAfter,
  });
}

export default { registerEnterprise };
