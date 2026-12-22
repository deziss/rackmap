# 💳 Licensing Tiers (Licencia)

What a licence request transmits is in [docs/SECURITY.md](./SECURITY.md);
[open-core.md](./open-core.md) is the policy that decides where the paid line
sits (and Appendix A there defines how the enterprise code is packaged).

Subscription entitlements are backed by [Licencia](https://github.com/deziss/licencia). RackMap runs fully
functional without it — the Free Community Edition is the default when no license is configured.

| Feature / limit | License feature | Free Community | Pro | Enterprise |
|---|---|:---:|:---:|:---:|
| Max managed servers | `unlimited_servers` | 10 | 100 | Unlimited |
| Server, service & SSL inventory, probes, live metrics, logs | — | ✓ | ✓ | ✓ |
| SSH terminal, access requests, audit log, vault | — | ✓ | ✓ | ✓ |
| Viewing OS users, crontabs, systemd units, patch report | — | ✓ | ✓ | ✓ |
| Heartbeats created by hand | — | ✓ | ✓ | ✓ |
| Alert channels | `multi_channel_alerts` | 1 channel ¹ | Unlimited | Unlimited |
| Hardware auto-discovery | `hardware_discovery` | — | ✓ | ✓ |
| ATOP historical replay | `atop_history` | — | ✓ | ✓ |
| OS users: create, edit, delete | `remote_os_users` | — | ✓ | ✓ |
| Automated system updates | `auto_update` | — | ✓ | ✓ |
| Cron editor: save, run now, heartbeat monitoring | `remote_cron` | — | ✓ | ✓ |
| Runbooks & fleet execution | `runbooks` | — | ✓ | ✓ |
| systemd actions (start/stop/restart/…) | `service_manager` | — | ✓ | ✓ |
| Patch scan now & apply | `patch_management` | — | ✓ | ✓ |
| Container/workload inventory (T2-13) | — | ✓ | ✓ | ✓ |
| Drift detection | `drift_detection` | — | ✓ | ✓ |
| Time-boxed access grants | `access_expiry` | — | ✓ | ✓ |
| **GPU fleet mode** (`/api/v1/gpu/*`) | — | ✓ | ✓ | ✓ |
| **Forecasts** (`/api/v1/forecasts/*`) | — | ✓ | ✓ | ✓ |
| **Scheduled reports** (`/api/v1/reports/*`) | — | ✓ | ✓ | ✓ |
| **Compliance policies + evidence pack** (`/api/v1/compliance/*`) | — | ✓ | ✓ | ✓ |
| **Out-of-band management** (`/api/v1/servers/:id/bmc*`, `/api/v1/bmc-credentials`) | — | ✓ | ✓ | ✓ |
| **MSP multi-tenancy** (`/api/v1/tenants/*`, tenancy routing, per-tenant branding) | `msp` | — | — | ✓ |

¹ Free allows one channel of type Slack, Discord, Telegram, email, or webhook, without filters or custom templates,
plus the legacy `NOTIFY_*` channels and per-user email preferences. Pro adds unlimited channels, Microsoft Teams,
PagerDuty, filters, and templates. If a license lapses nothing is deleted; deliveries outside the free allowance are
logged as suppressed.

Manage licenses in **Settings → Subscription & Billing** (admin): view node quota usage, activate an online key, or paste
an offline signed Ed25519 lease token. Activating, deactivating, and checkout are admin-only. Completing a checkout
requires `BILLING_MODE=simulated`, because there is no payment gateway. In production, a license key is accepted only
when Licencia can verify it.

**The table above is entitlement metadata read from a licence key, in the API's
own gate services — which live in the AGPL core** (`apps/api/src/services/`).
Since the Enterprise packaging split, the *paid tenancy and federation surfaces*
(SSO/OIDC+SAML engine, the SCIM server, the admin Authentication API, sign-in
enforcement hooks, the MSP tenant console/branding) have physically moved into a
separate workspace package, [`ee/`](../ee) [`@inv/ee`], published under a
commercial licence ([`ee/LICENSE`](../ee/LICENSE)). Two consequences, both
deliberate and both stated as policy in
[docs/open-core.md](./open-core.md) (Appendix A):

- **the free tier is unchanged** — nothing was demoted to paid to fund the
  split; the same features cost the same licences as before, and free hosts are
  capped by the same quota (`FREE_MAX_SERVERS`), so
- **the open-core tree is genuinely free.** A free install has no `ee/` at all:
  the core does not depend on it and imports it only through a guarded dynamic
  import, so 0 enterprise bytes are shipped, linked, or executed there. The
  gates themselves stayed in the core so that enterprise code can never decide
  whether it is licensed.

For what a licence request actually transmits, see
[docs/SECURITY.md — what the Licencia activation request sends](./SECURITY.md#3-field-by-field-what-the-licencia-activation-request-actually-sends).

---

## 🧭 Customer Portal (`/portal`)

RackMap ships with a public product portal at `/portal`:

- **Product showcase** — agentless SSH architecture, encrypted credential vault, kernel-level ATOP analysis
- **Interactive mock console** — simulated server fleet, ATOP replay, vault unlock, and remote OS user audit
- **Pricing matrix** — monthly vs. annual toggle across Free, Professional, and Enterprise tiers
- **Self-hosting quickstart** — a copyable `docker-compose.yml` snippet
- **FAQ** — envelope encryption, air-gapped activation, supported Linux distributions
