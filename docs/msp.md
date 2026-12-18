# 🏢 MSP mode — multi-tenancy & white-labelling (T4)

MSP mode lets one RackMap instance serve several customers ("tenants") from a
single deployment: every inventory row belongs to exactly one tenant, no query
ever crosses the boundary, and each customer can brand the surfaces they see
(alert email, their public status page) with their own name, logo and colours.

It is an **Enterprise licence feature** (the `msp` licence flag). An install
without it is *not* "one tenant of a multi-tenant app": with the flag off the
tenant code paths are inert and every response is byte-identical to the
pre-tenancy product. That is enforced by `tests/msp-flag-off.test.ts`, not just
by convention.

## Enable / disable

| Setting | Default | Meaning |
|---|---|---|
| `msp` licence feature | Enterprise only | The real gate. With it, tenancy is live. |
| `MSP_ENABLED` | `true` | Belt-and-braces OFF switch. `false` forces tenancy off even with a valid licence; it can never force it on. |
| `MSP_MAX_TENANTS` | `50` | Ceiling on ENABLED tenants. Creating past it is refused; existing over-limit tenants keep working. |

When MSP is off: every `/api/v1/tenants*` route 404s (the feature reports as
*not installed*, not as forbidden), the tenant header is ignored, the web
switcher and console never render, and all data lives in the single `default`
tenant created by the backfill migration.

## The data model

- **`Tenant`** — name, unique lowercase `slug`, `enabled`, a brand pack
  (`brandingJson`), and the uploaded logo bytes. Migration
  `20261221000000_t4_msp_tenancy` creates it *and* adds `tenantId` to the
  tenant-scoped tables, backfilling every existing row into `default`
  (id 1). Existing deployments upgrade with zero manual steps.
- **Users stay global** (better-auth owns them). `UserTenantRole` assigns a
  per-tenant role (`admin` / `member` / `viewer`). The global `User.role`
  still decides what actions a person may take (RBAC is unchanged); tenancy
  only decides *which rows* a request may touch.
- The tenant-scoped set is **deliberately narrow and honest** — exactly the
  customer-owned families the brief names: `Server`, `Service`, `Location`,
  `Rack`, `AlertChannel`, `AlertEvent`, `Heartbeat`, `MaintenanceWindow`,
  `Runbook`, `RunbookRun`, `StatusPage`, `CompliancePolicy`, `BmcCredential`,
  `DiscoveryScan`, `DiscoveryResult`, `CloudSyncConfig` (+ a nullable tenant
  stamp on `AuditLog`). Every table is backfilled to `default` by the same
  migration; no other table gained a column.

## How a request's tenant is decided

One seam, `tenantScope()` in `apps/api/src/lib/tenant.ts`, is the ONLY place
tenancy is resolved. Order:

1. `x-rackmap-tenant: <slug-or-id>` request header, or the `?tenant=` query
   parameter (header wins).
2. Absent header → the caller's **accessible default tenant**. Everyone,
   including instance admins, lands in `default` with no header. This is why
   flag-on is safe: an old client or script that never sends the header keeps
   seeing exactly what it saw before the upgrade.
3. A header naming a tenant the caller cannot access (unknown id, deactivated,
   not a member, malformed) → **403** "No access to this tenant", and a
   `tenant.forbidden` audit row is written with the raw value and path, so
   probing is visible. There is no silent fallback — a typo pins nothing.

**Instance admins** may work in any enabled tenant; that is what the MSP
operator is. **Non-admins** are confined to tenants they are members of, and
`tenantSetFor()` additionally keeps the default tenant accessible to them
while it is enabled, mirroring pre-MSP behaviour (their rows all live there
after the backfill).

Below `tenantScope()` sit 29 route-level `scopedRowGuard` mounts (app.ts)
that 404 a cross-tenant `:id` — on the detail path *and every sub-path* —
before any handler runs. Guards only check rows that EXIST — a nonexistent
id falls through to the route's own RBAC, preserving each endpoint's
historical 403-before-404 behaviour.

## Working as an MSP operator

- **Web switcher** (sidebar, under the logo): appears only when MSP is on and
  you can see ≥2 tenants. Picking a tenant stores its slug; the web app then
  sends it on every request. "Default" clears it. If your access is revoked
  mid-session the next 403 clears the stored value automatically — you can
  never be locked out of the whole UI by a stale choice.
- **`/tenants` console** (admin-only, hidden unless MSP is on): create tenants
  (name + slug), rename, deactivate/reactivate, edit the brand pack, upload a
  logo (PNG/JPEG/WEBP ≤ 256 KiB), manage members by email, and see per-tenant
  usage (hosts, services, heartbeats, status pages).
- **Deactivation is the only "delete".** The tenant vanishes from lists, the
  switcher, public status pages and email branding; its rows are never
  touched, and reactivating restores everything. Destroying a customer's
  inventory is deliberately not a button.
- **API clients** pin a tenant with `x-rackmap-tenant: <slug>`.

## Branding

Each tenant has a brand pack: display name, accent colour, logo, email
From-name, email footer, status-page brand line. Where each appears:

- **Alert email** — From display name becomes the tenant's (the envelope
  sender stays `SMTP_FROM`; many relays reject other envelope addresses), and
  the footer line is appended. Subject prefix uses the tenant brand too.
- **Public status pages** — the payload gains a `brand` field (only when MSP
  is on); the footer shows it instead of "RackMap". Logo:
  `/api/v1/public/tenant-logo/<id>/logo.png` (anonymous, sniffed-type,
  cacheable).
- **Web console** shows tenant names/logos in the switcher and console. Accent
  colour and logo are stored today and rendered on email/status surfaces;
  full console theming is intentionally not part of T4 (the console brands
  itself as your product, not each customer's).

## Licence accounting

RackMap's server licence stays **instance-global by design**: one flat
multi-client licence, hosts counted across every tenant
(`assertCanAddServer()` never sees `tenantId`). The per-tenant host counts in
the console and `/api/v1/tenants` are **display and capacity-planning
visibility, never enforcement** — an MSP buys `unlimited_servers` once and
sees where the hosts are. Per-tenant licence splitting is not built and is
listed in Omissions below.

## What is NOT tenant-scoped (deliberate or deferred)

**Stated design (global namespaces):** tags (a shared vocabulary — tag names
are globally unique by design), the discovery ignore list, API keys,
users/roles/licence itself, and compliance check *results* (scoped through
their policy and server instead of duplicating the column).

**Scoped narrowly by the brief — still global today:** escalation policies,
SSL certificate entries, webhooks, scheduled reports, SSH
sessions/recordings/CA/keys, command filters, containers, patch status,
drift, GPU, forecasts, object store and NetBox integrations, backups,
access requests and lookups other than locations. Their LIST/detail routes
were not in T4's contract. Two cross-boundary references this leaves,
stated plainly:

- an **escalation step can name another tenant's alert-channel id** (the
  step→channel reference is validated globally today), and policy reads show
  that channel's name;
- an **SSL entry can reference another tenant's server**, so server hostnames
  appear in the (session-visible) SSL list.

Closing these means adding `tenantId` to those tables or validating
references against the target's tenant — deferred deliberately so the
enforced boundary stays small, testable, and provable rather than
half-hearted everywhere. Treat non-contracted modules as instance-staff
surfaces for now.

Deferred, honest list:

- **Custom domains / TLS per tenant.** Status pages stay
  `/status/<slug>` on the instance domain; branding is in-page. Per-customer
  domains need cert automation (Caddy on-demand TLS or equivalent) and is its
  own project.
- **Per-tenant licence quotas/billing split** (see above).
- **Per-tenant web-console theming.**
- **Cross-tenant queries for the operator** (single fleet-wide dashboard).
  Admins switch tenants rather than aggregate across them, so no code path
  can accidentally merge scopes.
- **Hard tenant deletion** (only deactivation).
- Status-page *history*, ssh sessions/recordings and lookups stay global
  namespaces.

## Security model, short version

Tenancy is enforced where data is *read*, not where it is written: every list
query filters by the request's tenant, every `:id` lookup goes through the
scoped guard or an explicit `tenantId` predicate, and background jobs iterate
per tenant. The verification suite is written as *leak attempts*:
`tests/msp-isolation.test.ts` (62 tests) probes every API family as user A of
tenant RHO trying every plausible route into tenant SIGMA's fixtures — including
id guessing, header spoofing, cross-tenant bulk, webhook/status/email paths.
The web UI has no security role: hide whatever the API already refuses.
