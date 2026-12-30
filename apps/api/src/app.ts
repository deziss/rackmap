import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { env } from "./env.js";
import { auth } from "./auth.js";
import { onError } from "./lib/errors.js";
import { prisma } from "./db.js";
import { writeAuditDirect } from "./lib/audit.js";
import { withVaultSession } from "./lib/vault-context.js";
import { withSudoOverride } from "./lib/sudo-context.js";
import { apiKeyAuth } from "./modules/api-keys/api-key.routes.js";
import { metricsExportRoutes } from "./modules/metrics-export/metrics-export.routes.js";
import { sshHostKeyRoutes } from "./modules/ssh-host-keys/ssh-host-key.routes.js";
import { publicRoutes } from "./modules/public/public.routes.js";
import { registerOpenApiDocsRoutes } from "./openapi/routes.js";
import { healthRoutes } from "./modules/health/health.routes.js";
import { meRoutes } from "./modules/me/me.routes.js";
import { lookupRoutes } from "./modules/lookups/lookup.routes.js";
import { serverRoutes } from "./modules/servers/server.routes.js";
import { osAccessRoutes } from "./modules/servers/os-access.routes.js";
import { tagRoutes } from "./modules/tags/tag.routes.js";
import { auditRoutes } from "./modules/audit/audit.routes.js";
import { viewRoutes } from "./modules/views/view.routes.js";
import { importRoutes } from "./modules/import-export/import.routes.js";
import { serviceImportRoutes } from "./modules/import-export/service-import.routes.js";
import { apiKeyRoutes } from "./modules/api-keys/api-key.routes.js";
import { userRoutes } from "./modules/users/user.routes.js";
import { accessRequestRoutes } from "./modules/access-requests/access-request.routes.js";
import { serviceRoutes } from "./modules/services/service.routes.js";
import { sslRoutes } from "./modules/ssl/ssl.routes.js";
import { vaultRoutes } from "./modules/vault/vault.routes.js";
import { commandFilterRoutes } from "./modules/ssh-command-filter/command-filter.routes.js";
import { sshSessionRoutes } from "./modules/ssh-sessions/ssh-sessions.routes.js";
import { sshCaRoutes } from "./modules/ssh-ca/ssh-ca.routes.js";
import { sshKeyRoutes } from "./modules/ssh-keys/ssh-key.routes.js";
import { licenseRoutes } from "./modules/license/license.routes.js";
import { checkoutRoutes } from "./modules/checkout/checkout.routes.js";
import { statusHistoryRoutes } from "./modules/status-history/status-history.routes.js";
import { systemdRoutes } from "./modules/systemd/systemd.routes.js";
import { patchRoutes } from "./modules/patches/patch.routes.js";
import { serverPatchRoutes } from "./modules/patches/server-patch.routes.js";
import { serverContainerRoutes } from "./modules/containers/server-container.routes.js";
import { containerRoutes } from "./modules/containers/container.routes.js";
import { driftRoutes } from "./modules/drift/drift.routes.js";
import { serverDriftRoutes } from "./modules/drift/server-drift.routes.js";
import { accessGrantRoutes } from "./modules/access-grants/access-grant.routes.js";
import { rotationRoutes } from "./modules/rotation/rotation.routes.js";
import { prometheusSdRoutes } from "./modules/prometheus/prometheus-sd.routes.js";
import { cronRoutes } from "./modules/cron/cron.routes.js";
import { alertChannelRoutes } from "./modules/alert-channels/alert-channel.routes.js";
import { alertEventRoutes } from "./modules/alert-channels/alert-event.routes.js";
import { heartbeatPingRoutes } from "./modules/heartbeats/heartbeat-ping.routes.js";
import { heartbeatRoutes } from "./modules/heartbeats/heartbeat.routes.js";
import { cronMonitorRoutes } from "./modules/heartbeats/cron-monitor.routes.js";
import { runbookRoutes } from "./modules/runbooks/runbook.routes.js";
import { runbookRunRoutes } from "./modules/runbooks/runbook-run.routes.js";
import { gpuRoutes } from "./modules/gpu/gpu.routes.js";
import { maintenanceWindowRoutes, serviceMaintenanceRoutes, serverMaintenanceRoutes } from "./modules/maintenance/maintenance-window.routes.js";
import { escalationPolicyRoutes, escalationRunRoutes } from "./modules/maintenance/escalation.routes.js";
import { statusPageRoutes } from "./modules/maintenance/status-page.routes.js";
import { publicStatusRoutes } from "./modules/public/public-status.routes.js";
import { rackRoutes } from "./modules/racks/rack.routes.js";
import { webhookIngestRoutes } from "./modules/webhooks/ingest.routes.js";
import { webhookRoutes } from "./modules/webhooks/webhook.routes.js";
import { discoveryRoutes } from "./modules/discovery/discovery.routes.js";
import { cloudSyncRoutes } from "./modules/cloud-sync/cloud-sync.routes.js";
import { forecastRoutes } from "./modules/forecasts/forecast.routes.js";
import { reportRoutes } from "./modules/reports/report.routes.js";
import { bulkRoutes } from "./modules/bulk/bulk.routes.js";
import { complianceRoutes } from "./modules/compliance/compliance.routes.js";
import { serverComplianceRoutes } from "./modules/compliance/server-compliance.routes.js";
import { serverBmcRoutes, bmcCredentialRoutes } from "./modules/bmc/bmc.routes.js";
import { netboxRoutes } from "./modules/netbox/netbox.routes.js";
import { iaacRoutes } from "./modules/iaac/iaac.routes.js";
import { objectStoreRoutes, objectStoreBackupRoutes } from "./modules/object-store/object-store.routes.js";
import { filesRoutes } from "./modules/files/files.routes.js";

import { otelRoutes } from "./modules/otel/otel.routes.js";
// T4-MCP: the MCP endpoint, its admin book, and the public llms.txt pair.
import { mcpRoutes, llmsRoutes } from "./modules/mcp/mcp.routes.js";
import { mcpAdminRoutes } from "./modules/mcp/mcp-admin.routes.js";

// ── T4-AUTH enterprise auth ──────────────────────────────────────────────
// Passkeys are licensed to the free tier, so their routes stay in the AGPL
// core. The gated halves of this feature family — SSO (sso_saml), SCIM
// (scim_provisioning), the admin Authentication surface, and the MSP tenant
// console (tenant_api/branding domains) — moved to the separately-licensed
// ee/ package and are mounted at runtime by registerEnterprise(); see
// lib/ee.ts and docs/open-core.md Appendix A. The core never statically
// imports them.
import { passkeyRoutes } from "./modules/enterprise-auth/passkey.routes.js";

import { captureRequestedTenant, scopedRowGuard } from "./lib/tenant.js";
import { loadEnterprise } from "./lib/ee.js";

/** One-column existence probe used by the /api/v1/* tenant row guards. */
function dbRow<T extends { findFirst: (a: any) => Promise<any> }>(model: T, id: number) {
  return model.findFirst({ where: { id }, select: { tenantId: true } });
}

// Async because the enterprise registration step is a DYNAMIC import (see
// lib/ee.ts): on a free install loadEnterprise() short-circuits on the
// ENTERPRISE_ENABLED flag without touching the module system, and the core
// binary/graph never contains an import of ee/ at build time — that is what
// keeps the "100% free AGPL core" claim inspectable rather than aspirational
// (docs/open-core.md Appendix A). Every caller already runs in an async
// context (server boot, background dispatchers, vitest).
export async function createApp() {
  const app = new Hono();

  app.use(logger());
  // Make the caller's vault session token available to code far from the
  // request, so an operator who unlocked only their own session can still open
  // SSH connections. See lib/vault-context.ts.
  app.use(withVaultSession);
  app.use(withSudoOverride);
  // TRUSTED_ORIGINS defaults to WEB_ORIGIN (see env.ts), so an unconfigured deployment is
  // locked to its own web origin. "*" is an explicit opt-in that reflects any IP/hostname back
  // — with credentials:true CORS can't send a literal "*", so the caller's origin is echoed.
  // env.ts emits a boot warning whenever that wildcard is active.
  const trustedList =
    env.TRUSTED_ORIGINS === "*"
      ? null
      : env.TRUSTED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean);
  app.use(
    cors({
      origin: trustedList ? trustedList : (origin) => origin,
      credentials: true,
      allowHeaders: ["Content-Type", "Authorization", "X-SSH-Password", "X-Sudo-Password"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    }),
  );

  // Audit sign-in: proxy before the wildcard, clone body so auth.handler can still read it
  app.post("/api/auth/sign-in/email", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const cloned = new Request(c.req.url, {
      method: "POST",
      headers: c.req.raw.headers,
      body: JSON.stringify(body),
    });
    const ip = c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip") ?? null;
    const email = typeof body.email === "string" ? body.email.toLowerCase() : null;
    const response = await auth.handler(cloned);
    if (email) {
      if (response.status === 200) {
        prisma.user.findUnique({ where: { email } }).then((user) => {
          if (user) {
            return writeAuditDirect({
              ctx: { actorId: user.id, actorEmail: user.email, ip },
              category: "auth",
              action: "auth.sign_in",
              entity: "User",
              entityId: user.id,
            });
          }
        }).catch(() => {/* non-blocking */});
      } else if (response.status === 401 || response.status === 400) {
        writeAuditDirect({
          ctx: { actorId: null, actorEmail: email, ip },
          category: "auth",
          action: "auth.sign_in_failed",
          entity: "User",
          entityId: undefined,
          after: { email, status: response.status },
        }).catch(() => {/* non-blocking */});
      }
    }
    return response;
  });

  // Audit sign-out: read session before auth.handler invalidates it
  app.post("/api/auth/sign-out", async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
    const response = await auth.handler(c.req.raw);
    if (response.status === 200 && session?.user) {
      writeAuditDirect({
        ctx: { actorId: session.user.id, actorEmail: session.user.email, ip: c.req.header("x-forwarded-for") ?? c.req.header("x-real-ip") ?? null },
        category: "auth",
        action: "auth.sign_out",
        entity: "User",
        entityId: session.user.id,
      }).catch(() => {/* non-blocking */});
    }
    return response;
  });

  // Better Auth handler — handles all other /api/auth/* paths
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  // Health (no auth)
  app.route("/health", healthRoutes);

  // API contract: the OpenAPI 3.1 document and its browser viewer. Unauthenticated
  // by design (mounted before `apiKeyAuth`), because the document is generated from
  // the router and its schemas and carries no deployment data — see
  // `src/openapi/routes.ts` and `scripts/generate-openapi.ts`.
  registerOpenApiDocsRoutes(app);

  // T4-MCP: /llms.txt and /llms-full.txt at the SITE ROOT, because that is the
  // only path an LLM crawler asks for. Unauthenticated by design — the content
  // is product documentation rendered from constants and the tool registry, and
  // it deliberately says nothing about THIS deployment (no version, no host, no
  // feature-flag state). Also mounted here rather than shipped as a static file
  // in apps/web/public so the tool list cannot drift from the tools that exist.
  app.route("/", llmsRoutes);

  // Unauthenticated: what the login screen needs before a session exists.
  app.route("/api/v1/public", publicRoutes);
  // Public status pages (T1-4): UNAUTHENTICATED, before apiKeyAuth, and their own
  // rate limits — same shape as the ping surface below. They answer with a
  // projection that carries no hostname, IP or id of anything unlisted.
  app.route("/api/v1/public/status", publicStatusRoutes);
  // T4-MSP: the tenant logo (anonymous half of white-labelling) moved to ee/;
  // registerEnterprise() mounts it here at /api/v1/public/tenant-logo when an
  // enterprise licence is enabled. On free installs the route simply 404s, the
  // same answer the core gave with MSP mode off.

  // Unauthenticated heartbeat check-ins from cron jobs on managed hosts. The
  // token in the path is the credential. Mounted before apiKeyAuth so a stray
  // Authorization header on a ping can never turn it into a 401.
  app.route("/api/v1/ping", heartbeatPingRoutes);
  // T4-MCP: the Model Context Protocol endpoint. Mounted BEFORE `apiKeyAuth` on
  // purpose — it authenticates itself against the MCP token book, and a request
  // carrying an `sk_` API key must be refused by the MCP layer rather than
  // silently authenticated as a browser-grade session by the general key
  // middleware. It speaks JSON-RPC, not REST, and answers 404 when disabled.
  app.route("/api/v1/mcp", mcpRoutes);

  // Inbound webhooks (T2-6): the third unauthenticated surface. Same rule as the
  // two above — mounted BEFORE apiKeyAuth, because the path token is the whole
  // credential and a sender that also sends its own `Authorization` header (very
  // common: that is where the HMAC key often lives) must never be answered with a
  // 401 by RackMap's API-key layer before the ingest handler sees the token.
  app.route("/api/v1/events/ingest", webhookIngestRoutes);

  // T4-AUTH SSO entry/callbacks (/api/v1/public) and the SCIM 2.0 server
  // (/scim/v2) moved to ee/. registerEnterprise() mounts both as the last
  // step of createApp(). This is behaviourally identical on a free install
  // (the routes simply do not exist) and on an enterprise install the two
  // global /api/v1/* middlewares that now wrap the reused /api/v1/public
  // prefix are provably inert for this traffic: apiKeyAuth passes anything
  // that is not a well-formed `Bearer sk_...` header straight through (SCIM
  // senders carry a `Bearer scim_...` token on a DIFFERENT prefix that is,
  // and always was, outside the /api/v1/* wrap), and captureRequestedTenant
  // only reads an optional header. Neither SSO nor SCIM relied on a core
  // middleware for its own protection: SSO validates PKCE/state inside the
  // flow, SCIM authenticates the sender's token, and the admin surfaces these
  // sub-apps talk to carry `requireSession`. See docs/open-core.md Appendix A.

  // Accept `Authorization: Bearer sk_...` anywhere under /api/v1. This only
  // ATTACHES a user when a valid key is presented; `requireSession` on each
  // route group still decides whether authentication is required, so public
  // routes stay public and cookie traffic is unchanged.
  app.use("/api/v1/*", apiKeyAuth);
  // T4-MSP: capture the requested tenant (header X-RackMap-Tenant / ?tenant=)
  // without validating it — validation happens lazily at the single
  // enforcement seam (lib/tenant.ts activeTenantId). With MSP_ENABLED=false
  // this reads one env var and touches nothing. Public surfaces are mounted
  // above and are never wrapped by this.
  app.use("/api/v1/*", captureRequestedTenant);

  // T4-MSP: row-level tenant guards at the middleware layer. Hono runs every
  // middleware whose pattern matches a request BEFORE the matched handler,
  // so `app.use("/api/v1/servers/:id/*", ...)` covers servers/:id and every
  // sub-path under it (ssh, metrics, bulk-targets, BMC, maintenance ...),
  // including the other Hono instances mounted at the same prefix. One row
  // read per request, ONLY when MSP is on; cross-tenant ids answer 404 there,
  // indistinguishable from non-existent rows. Flag-off: next(), untouched.
  const mspGuard = {
    server: scopedRowGuard((id) => dbRow(prisma.server, id), "Server"),
    serverId: scopedRowGuard((id) => dbRow(prisma.server, id), "Server", "serverId"),
    rack: scopedRowGuard((id) => dbRow(prisma.rack, id), "Rack"),
    location: scopedRowGuard((id) => dbRow(prisma.location, id), "Lookup entry"),
    alertChannel: scopedRowGuard((id) => dbRow(prisma.alertChannel, id), "Alert channel"),
    window: scopedRowGuard((id) => dbRow(prisma.maintenanceWindow, id), "Maintenance window"),
    runbook: scopedRowGuard((id) => dbRow(prisma.runbook, id), "Runbook"),
    runbookRun: scopedRowGuard((id) => dbRow(prisma.runbookRun, id), "Run"),
    scan: scopedRowGuard((id) => dbRow(prisma.discoveryScan, id), "Scan"),
    config: scopedRowGuard((id) => dbRow(prisma.cloudSyncConfig, id), "Cloud config"),
    policy: scopedRowGuard((id) => dbRow(prisma.compliancePolicy, id), "Policy"),
    statusPage: scopedRowGuard((id) => dbRow(prisma.statusPage, id), "Status page"),
    bmcCredential: scopedRowGuard((id) => dbRow(prisma.bmcCredential, id), "BMC credential"),
    service: scopedRowGuard((id) => dbRow(prisma.service, id), "Service"),
    heartbeat: scopedRowGuard((id) => dbRow(prisma.heartbeat, id), "Heartbeat"),
    rotationPolicy: scopedRowGuard((id) => dbRow(prisma.rotationPolicy, id), "Rotation policy"),
    // /rotation/servers/:id/password names the host param `id`, not `serverId`,
    // so it needs its own key rather than reusing the `serverId` guard.
    rotationServer: scopedRowGuard((id) => dbRow(prisma.server, id), "Server", "id"),
  };
  app.use("/api/v1/servers/:id/*", mspGuard.server);
  app.use("/api/v1/servers/:id", mspGuard.server);
  app.use("/api/v1/racks/:id/*", mspGuard.rack);
  app.use("/api/v1/racks/:id", mspGuard.rack);
  app.use("/api/v1/services/:id/*", mspGuard.service);
  app.use("/api/v1/services/:id", mspGuard.service);
  app.use("/api/v1/lookups/locations/:id/*", mspGuard.location);
  app.use("/api/v1/lookups/locations/:id", mspGuard.location);
  app.use("/api/v1/alert-channels/:id/*", mspGuard.alertChannel);
  app.use("/api/v1/alert-channels/:id", mspGuard.alertChannel);
  app.use("/api/v1/maintenance-windows/:id/*", mspGuard.window);
  app.use("/api/v1/maintenance-windows/:id", mspGuard.window);
  app.use("/api/v1/runbooks/:id/*", mspGuard.runbook);
  app.use("/api/v1/runbooks/:id", mspGuard.runbook);
  app.use("/api/v1/runbook-runs/:id/*", mspGuard.runbookRun);
  app.use("/api/v1/runbook-runs/:id", mspGuard.runbookRun);
  app.use("/api/v1/discovery/scans/:id/*", mspGuard.scan);
  app.use("/api/v1/discovery/scans/:id", mspGuard.scan);
  app.use("/api/v1/cloud-sync/configs/:id/*", mspGuard.config);
  app.use("/api/v1/cloud-sync/configs/:id", mspGuard.config);
  app.use("/api/v1/compliance/policies/:id/*", mspGuard.policy);
  app.use("/api/v1/compliance/policies/:id", mspGuard.policy);
  app.use("/api/v1/compliance/scan/:serverId", mspGuard.serverId);
  app.use("/api/v1/status-pages/:id/*", mspGuard.statusPage);
  app.use("/api/v1/status-pages/:id", mspGuard.statusPage);
  app.use("/api/v1/bmc-credentials/:id/*", mspGuard.bmcCredential);
  app.use("/api/v1/bmc-credentials/:id", mspGuard.bmcCredential);
  app.use("/api/v1/heartbeats/:id/*", mspGuard.heartbeat);
  app.use("/api/v1/heartbeats/:id", mspGuard.heartbeat);
  // Credential rotation (added in v1.8.0) was the one module whose routes were
  // written without any tenant predicate. Its `:id` is a RotationPolicy for
  // everything under /policies, but a Server for /servers/:id/password — which
  // changes the *login password on a host*, so it needed its own row guard.
  app.use("/api/v1/rotation/policies/:id/*", mspGuard.rotationPolicy);
  app.use("/api/v1/rotation/policies/:id", mspGuard.rotationPolicy);
  app.use("/api/v1/rotation/servers/:id/*", mspGuard.rotationServer);
  app.use("/api/v1/rotation/servers/:id", mspGuard.rotationServer);
  // SFTP provisioning runs a root script on the host and writes a FileRoot row,
  // and its service loaded the server with a bare `findUnique`. The other
  // /files/servers/:serverId/* route (mounts) scopes via scopedTenantId instead.
  app.use("/api/v1/files/servers/:id/*", mspGuard.server);
  app.use("/api/v1/files/servers/:id", mspGuard.server);

  // Authenticated app routes
  app.route("/api/v1/metrics", metricsExportRoutes);
  app.route("/api/v1/me", meRoutes);
  app.route("/api/v1/lookups", lookupRoutes);
  // importRoutes must be before serverRoutes — /export.xlsx and /export.json are
  // specific paths that would otherwise be swallowed by serverRoutes' /:id pattern.
  app.route("/api/v1/servers", importRoutes);
  app.route("/api/v1/servers", serverRoutes);
  app.route("/api/v1/servers", osAccessRoutes);
  app.route("/api/v1/servers", cronRoutes);
  app.route("/api/v1/servers", cronMonitorRoutes);
  app.route("/api/v1/servers", systemdRoutes);
  app.route("/api/v1/servers", serverPatchRoutes);
  app.route("/api/v1/servers", serverContainerRoutes);
  app.route("/api/v1/servers", serverDriftRoutes);
  app.route("/api/v1/servers", serverComplianceRoutes);
  // T2-2 out-of-band management (IPMI / Redfish): probes and power on the server
  // resource, credential book on its own path. Per-route guards; power actions
  // additionally require a consumed approval (lib/bmc-approval.ts).
  app.route("/api/v1/servers", serverBmcRoutes);
  app.route("/api/v1/bmc-credentials", bmcCredentialRoutes);

  // T3-B S3-compatible object storage: where nightly dumps go off-volume. The
  // bucket is a DESTINATION chosen by an admin, so config and deletion are
  // admin-only; the download route is separate because it returns bytes and is
  // audited per file (modules/object-store/object-store.routes.ts).
  app.route("/api/v1/files", filesRoutes);
  app.route("/api/v1/object-store", objectStoreRoutes);
  app.route("/api/v1/object-store/backups", objectStoreBackupRoutes);

  // Same for services
  app.route("/api/v1/services", serviceImportRoutes);
  app.route("/api/v1/services", serviceRoutes);

  app.route("/api/v1/tags", tagRoutes);
  app.route("/api/v1/racks", rackRoutes);
  app.route("/api/v1/audit", auditRoutes);
  app.route("/api/v1/views", viewRoutes);
  app.route("/api/v1/api-keys", apiKeyRoutes);
  app.route("/api/v1/users", userRoutes);
  app.route("/api/v1/access-requests", accessRequestRoutes);
  app.route("/api/v1/ssl", sslRoutes);
  app.route("/api/v1/vault", vaultRoutes);
  app.route("/api/v1/ssh-command-filter", commandFilterRoutes);
  app.route("/api/v1/ssh-sessions", sshSessionRoutes);
  app.route("/api/v1/ssh-ca", sshCaRoutes);
  app.route("/api/v1/ssh-keys", sshKeyRoutes);
  app.route("/api/v1/ssh-host-keys", sshHostKeyRoutes);
  app.route("/api/v1/license", licenseRoutes);
  app.route("/api/v1/checkout", checkoutRoutes);
  app.route("/api/v1/status-history", statusHistoryRoutes);
  app.route("/api/v1/patches", patchRoutes);
  app.route("/api/v1/containers", containerRoutes);
  app.route("/api/v1/drift", driftRoutes);
  app.route("/api/v1/access-grants", accessGrantRoutes);
  app.route("/api/v1/rotation", rotationRoutes);
  app.route("/api/v1/prometheus", prometheusSdRoutes);
  app.route("/api/v1/alert-channels", alertChannelRoutes);
  app.route("/api/v1/alert-events", alertEventRoutes);
  app.route("/api/v1/heartbeats", heartbeatRoutes);
  app.route("/api/v1/runbooks", runbookRoutes);
  app.route("/api/v1/runbook-runs", runbookRunRoutes);
  app.route("/api/v1/gpu", gpuRoutes);
  app.route("/api/v1/maintenance-windows", maintenanceWindowRoutes);
  app.route("/api/v1/escalation-policies", escalationPolicyRoutes);
  app.route("/api/v1/escalation-runs", escalationRunRoutes);
  app.route("/api/v1/status-pages", statusPageRoutes);
  // Webhook administration (T2-6): endpoints (outbound) + sources (inbound) and
  // both delivery logs. Authenticated and permission-guarded per route; the
  // anonymous half of the feature is mounted above, before apiKeyAuth.
  app.route("/api/v1/webhooks", webhookRoutes);
  // T2-7 forecasting: latest projection per server/mount plus load baselines.
  app.route("/api/v1/forecasts", forecastRoutes);
  // T2-5 scheduled reports: definition CRUD, run history, generate-now, download.
  app.route("/api/v1/reports", reportRoutes);
  // T2-3 bulk / fleet actions: one operation over a selection. Permission-gated
  // per operation in the module; the guards run before the fan-out, not inside it.
  app.route("/api/v1/bulk", bulkRoutes);
  // T3-A publish-to-NetBox: target book (sealed tokens), dry-run preview,
  // background sync runs. Authenticated, per-route permission-guarded.
  app.route("/api/v1/netbox", netboxRoutes);
  // T2-4 compliance policies: desired state, fleet score, evidence pack.
  app.route("/api/v1/compliance", complianceRoutes);
  // T3-C subnet discovery: active range scans and the promote/ignore triage on
  // top of them. Admin-only family; see the module header for why.
  app.route("/api/v1/discovery", discoveryRoutes);
  // T3-C cloud inventory sync: provider configs, connection test, sync runs.
  // `manage` (holds a token) is deliberately separate from `run`.
  app.route("/api/v1/cloud-sync", cloudSyncRoutes);
  // T4-IaC declarative inventory: rackmap.yaml plan/apply/export. The file
  // never carries secrets; apply is admin-only and re-plans before writing.
  app.route("/api/v1/iaac", iaacRoutes);

  // T3-OTEL: exporter stats + (opt-in) dev-only span tail. Session + runbook:read.
  app.route("/api/v1/otel", otelRoutes);
  // T4-MCP: admin book for MCP tokens + the settings view. Session + `mcp:read`
  // /`mcp:manage` per route; the machine-facing half is mounted above.
  app.route("/api/v1/mcp-admin", mcpAdminRoutes);

  // T4-AUTH: the user-facing passkey list — free tier (see license.service).
  // The admin Authentication surface (/api/v1/auth-admin) moved to ee/ and is
  // mounted by registerEnterprise() below.
  app.route("/api/v1/passkeys", passkeyRoutes);

  // "under maintenance" badges, off the resource's own path.
  app.route("/api/v1/servers", serverMaintenanceRoutes);
  app.route("/api/v1/services", serviceMaintenanceRoutes);

  app.onError(onError);

  // ── Enterprise Edition (ee/) ─────────────────────────────────────────────
  // Last, so every enterprise mount sits after ALL core middleware (the
  // `use()` guards above have already been registered and, crucially, so has
  // the code that runs before them). Hono applies middleware only to routes
  // registered after it, so this is also the only correct place: a guard that
  // must wrap an ee route is registered here in core, before this call.
  // registerEnterprise() contains route mounts and hook binding only — no
  // middleware — and lives entirely in ee/ under a commercial licence.
  const ee = await loadEnterprise();
  if (ee) await ee.registerEnterprise(app);

  return app;
}

export type AppType = Awaited<ReturnType<typeof createApp>>;
