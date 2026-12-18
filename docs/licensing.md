# 💳 Licensing Tiers (Licencia)

What a licence request transmits is in [docs/SECURITY.md](./SECURITY.md); the
[open-core proposal](./open-core.md) argues where the paid line should sit.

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

**Everything in this table is AGPL-3.0 source in this repository.** The table above describes
which entitlements a *paid licence* enables; it does not describe a proprietary tree, and there
is no separate enterprise codebase. Where the paid line *should* sit — and a proposal to move
licensed functionality into a physically separate `ee/` tree with unlimited hosts on the free
tier — is argued in [docs/open-core.md](./open-core.md). It is a proposal awaiting the
maintainer's decision, not a description of current behaviour.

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
