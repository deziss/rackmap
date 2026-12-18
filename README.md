<div align="center">

# RackMap

**Agentless infrastructure inventory, monitoring, automation, and access control — for bare metal, cloud, and everything in between.**

Track every server, service, and certificate you own. Watch live CPU, memory, disk, network, and GPU metrics over plain SSH.
Edit crontabs, run runbooks across the fleet, manage Linux accounts and systemd units, catch configuration drift, and keep a
complete audit trail — **without installing a single agent on a target host.**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/deziss/rackmap?sort=semver)](https://github.com/deziss/rackmap/releases)
[![CI](https://github.com/deziss/rackmap/actions/workflows/ci.yml/badge.svg)](https://github.com/deziss/rackmap/actions/workflows/ci.yml)
[![Docker Publish](https://github.com/deziss/rackmap/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/deziss/rackmap/actions/workflows/docker-publish.yml)
[![GHCR](https://img.shields.io/badge/GHCR-ghcr.io%2Fdeziss%2Frackmap-24292e?logo=github)](https://github.com/deziss/rackmap/pkgs/container/rackmap%2Fapi)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql&logoColor=white)](#-deployment)
[![Self-hosted](https://img.shields.io/badge/deploy-self--hosted-0db7ed?logo=docker&logoColor=white)](#-quick-start)

[Quick Start](#-quick-start) · [What's New](#-whats-new-in-12) · [Features](#-features) · [User Guide](USER_GUIDE.md) · [Configuration](#%EF%B8%8F-configuration) · [Deployment](#-deployment) · [API](#-api-overview) · [Upgrading](MIGRATION.md) · [Contributing](CONTRIBUTING.md)

![RackMap dashboard — fleet overview with live status, environment split, project allocation, and GPU inventory](docs/screenshots/dashboard.png)

<!-- HERO GIF SLOT (launch kit) — replace this HTML comment with ONE image line once the
     ~60-second demo is recorded and committed, e.g.:

     ![RackMap demo — fleet dashboard, live GPU metrics, browser SSH terminal, runbook approval](docs/screenshots/rackmap-demo.gif)

     Intended content: dashboard → live metrics on a GPU host → browser terminal → a runbook
     run with the second-admin approval step → the audit entry it writes. Until the file
     actually exists, do NOT add the image line: a broken hero image is worse than none. -->

</div>

---

## Why RackMap?

Most infrastructure tools want an agent on every box. That means a rollout, a package to maintain, a daemon to
patch, and a security review before you can see a single CPU graph.

RackMap takes the opposite approach. **It connects over SSH, runs what it needs, parses the output, and disconnects.**
Nothing is installed on the machines you manage. That makes it a good fit for:

- **Mixed fleets** — bare metal, VMs, and cloud instances side by side, on standard or non-standard SSH ports
- **GPU and AI infrastructure** — NVIDIA, AMD, and Intel accelerators, plus vLLM / Ollama / llama.cpp endpoints as first-class inventory
- **Environments you don't fully control** — customer hardware, colo racks, or hosts where installing an agent is not an option
- **Teams that need an audit trail** — inventory changes, access approvals, credential reveals, root actions and auth events are recorded with before/after state

| | |
|---|---|
| **No agents** | Plain SSH. Nothing to install, patch, or roll back on target hosts. |
| **Credentials encrypted at rest** | AES-256-GCM, plus an optional envelope-encryption vault (PBKDF2 → KEK → DEK) whose passphrase is never stored in the database. |
| **RBAC + approvals** | admin / editor / viewer, request-and-approve for SSH and password reveal, and a second admin to approve sensitive runbook runs. |
| **Self-hosted, AGPL-3.0** | Your inventory stays on your infrastructure. One `make up`, PostgreSQL 18 included. |

---

## 🧭 How it compares

RackMap is not the best tool at most of the things it touches, and several excellent free
tools do one slice of it far better. Here is the honest version — what each neighbour wins on,
not a feature grid where we tick everything.

Star counts are from the GitHub API, **2026-12-17**; commercial prices are as published on
that date and are per-organisation figures worth re-checking before you quote them internally.

| Tool | What it actually is | What it does **better** than RackMap | What RackMap adds |
|---|---|---|---|
| **[Cockpit](https://github.com/cockpit-project/cockpit)** (15.5k★, LGPL) | Per-host web console, shipped in RHEL/Fedora/Debian | **Closest threat to the whole thesis.** Zero install argument on Red Hat-family boxes — it is already there. One host's terminal, storage, services, logs, VMs, in the browser, free, with a decade of polish. No fleet database, but you rarely need one for three hosts | Multi-host fleet view with an inventory DB and topology, request-and-approve plus an audit trail, alerts across channels, runbooks, SSL and patch tracking over many hosts at once |
| **[Uptime Kuma](https://github.com/louislam/uptime-kuma)** (95.6k★, MIT) | Uptime and certificate monitoring | 5-minute install, ~25 notification channels vs our 7, public status pages, days-before-expiry views, an enormous user base and free forever | Inventory, SSH execution, browser terminal, patch state, cron/systemd, RBAC with approvals and audit — it watches; RackMap also operates |
| **[NetBox](https://github.com/netbox-community/netbox)** (22.1k★, Apache-2.0) | The DCIM/IPAM/CMDB standard | Rack U-position modelling, front/rear elevations, power, cable and circuit records, IPAM done properly, a 300+ plugin ecosystem, and a name procurement recognises. **RackMap has no rack-position model at all** (`Server` has location, type and network fields — no U position, no U size) | Live state: metrics over SSH, running processes, patch and drift status, a terminal, automation. NetBox is the plan of record; RackMap is what is true right now. Publishing to NetBox beats competing with it |
| **[JumpServer](https://github.com/jumpserver/jumpserver)** (32.1k★, GPLv3) | Full PAM / bastion | Real privileged-access management: SSH **and** RDP **and** databases, ticketing, command filtering, **session recording and replay**. Our approval flow is a fraction of what its audit story is | Metrics, GPU inventory, drift, patching, runbooks, cron/systemd — and a single compose file rather than a PAM programme |
| **[Lansweeper](https://www.lansweeper.com/)** (commercial, from ~$245/mo) | Agent-based + agentless scanning, ITAM | Discovers everything on a mixed OS network including Windows and network gear, deep asset/lifecycle reporting, MSP multi-tenancy, vendor support | Self-hosted flat economics with no per-asset metering, agentless, Linux-only by design, AGPL source you can read |
| **[Pulseway](https://www.pulseway.com/)** (commercial, per-endpoint + onboarding fee) | Classic RMM | Windows/macOS/Linux from one console, mobile app built for on-call, remote desktop, patch orchestration, an actual support contract | No agent on your servers, no per-endpoint growth tax, no vendor dependency, your data never leaves your network |
| **[Vuls](https://github.com/future-architect/vuls)** (12.4k★, GPL-3.0) | Agentless CVE/patch scanning, SSH | Far deeper vulnerability data — OVAL/advisory feeds, per-CVE severity, needed-reboot detection, report integrations. If patching is the only thing you need, use it | Everything around the patch report: inventory, terminal, runbooks, drift, alerts, approvals |

Two further honest notes:

- **Teleport** (21.2k★, AGPL) and **JumpServer** mint **short-lived certificates** for access;
  RackMap stores reusable credentials and reveals them under approval. Short-lived certs are
  strictly stronger, because afterwards there is nothing left to leak. Our planned answer is an
  OpenSSH signing CA plus session recording — [see "Why SSH, and no agent"](#-why-ssh-and-no-agent)
  and [docs/SECURITY.md](docs/SECURITY.md).
- A wave of young agentless-SSH consoles launched in 2026 (`pantau` 57★ MIT, `vortex` 111★
  MIT, `LiteDeck` 50★ Apache-2.0, `LemonSees` 48★ MIT, `suar` and `shelldeck` AGPL) — none with
  traction, most handing away for free what our paid tiers currently gate. If you are comparing us to those, read
  [docs/open-core.md](docs/open-core.md) — the packaging argument there is a proposal the
  maintainer has not yet accepted, and the
  [licensing table](#-licensing-tiers-licencia) is what actually ships today.

---

## 🚫 What RackMap is not

Checked before you waste an evaluation cycle on us:

- **Not an agent platform.** No agent, daemon, collector, "lightweight probe", or push
  binary — ever. That guarantee is the product; anything that weakened it would break the point.
- **Not a general APM, tracing, or log-analytics platform.** Grafana, Signoz, OpenLIT, Datadog
  and Netdata will always out-analyse us. RackMap emits Prometheus series and ships a Grafana
  dashboard because it wants to *feed* those tools, not replace them.
- **Not a Kubernetes operator or container-orchestration UI.** It records `k8s` services and
  NodePorts as inventory; it will not schedule a pod or become Rancher. No container/podman
  workload inventory exists yet either.
- **Not for Windows or macOS targets. Not MDM, not remote desktop, not a ticketing/PSA
  system.** Linux over SSH only. If the fleet is mostly Windows, Tactical RMM, MeshCentral or
  Pulseway will serve you much better.
- **Not a SaaS, and not a telemetry endpoint.** No hosted control plane, no account required,
  no sign-up wall, no phone-home, no update check. Nothing is sent to us except the four
  optional licence/billing calls in [docs/SECURITY.md](docs/SECURITY.md), all inert unless you
  configure `LICENCIA_URL`; the only other connections the API opens are to hosts you
  registered (alerts, probes, SMTP, SSH).
- **Not an AI copilot that wants your inventory.** No third-party model call exists in the
  codebase. If AI UX ever ships, it stays local-model or metadata-only, stated up front.
- **Not a NetBox replacement for deep DCIM/IPAM** — no rack U positions, no elevations, no
  cabling, no power. Also: no SNMP switch/PDU inventory, no IPMI/Redfish/iLO out-of-band
  control (there is no way to wake a dead host over SSH), no rack-aware scheduling.
- **Not yet multi-tenant.** One instance is one team, with a flat role model — no
  organisations, per-client tenancy, white-labelling, SCIM, SSO/SAML/OIDC or passkeys.
  There are also no public status pages, no maintenance/suppression windows, no SFTP panel,
  no subnet scan for onboarding, no OpenAPI spec, no i18n, and no credential rotation. Session recording and command filtering do not exist either:
  the browser terminal counts auth failures and nothing else.
- **Not a supported product with an SLA.** It is AGPL software without warranty. There is a
  published security-fix commitment in [docs/SECURITY.md](docs/SECURITY.md) and a paid support
  line is *proposed*, not sold.

---

## 🔌 Why SSH, and no agent

Three questions every serious reader asks. These are the real answers, with the file names so
you can verify them.

### Why no agent?

Because the cost of an agent is not the binary — it is the rollout, the package you own
forever, the CVE you patch on 400 hosts, the daemon that has to survive upgrades, and the
security review you must pass before it is allowed anywhere. Agent-based RMM is a fine
product category; it is just sold to a different buyer than the one who says *"I refuse to
install software on other people's servers."*

So RackMap connects over SSH, runs commands that already exist on a stock Linux box
(`nvidia-smi`, `journalctl`, `crontab -l`, `systemctl`, `ss`, `apt`/`dnf`/`zypper`,
`chage`), parses the text, and disconnects. What that buys: same-day coverage of hosts you do
not control (colo, customer hardware, an estate you cannot get a change ticket into). What it
costs, honestly: **agent fidelity is better.** A Netdata or Telegraf agent samples continuously
with far higher resolution and retention; RackMap samples on a poll, so a 200 ms spike and a
process that came and went between polls are invisible unless the host runs `atop`. There is a
reason "ATOP historical replay" exists as a feature. Judge us on inventory + zero-install
coverage + governance, not as a metrics database.

### How the encryption actually works

Two tiers, and neither key lives in the database.

**At-rest field encryption** (`apps/api/src/lib/crypto.ts`) — server passwords, tokens,
secrets are sealed with **AES-256-GCM** under a key derived from `APP_ENCRYPTION_KEY` (or
`APP_ENCRYPTION_PASSPHRASE`) with **scrypt**, using a random per-blob salt; blobs are versioned
(`v3` is current) so older records can be transparently re-sealed under the modern KDF.
`passwordEnc` is stripped from every server and service response and redacted in the audit log;
plaintext only ever crosses the wire through the deliberate, audited reveal path.

**The credential vault** (`apps/api/src/services/vault.service.ts`) — classic envelope
encryption, stored as `v2.<iv>.<tag>.<cipher>`:

1. **PBKDF2-HMAC-SHA512, 100,000 iterations, on the server** derives a 256-bit *key-encryption
   key* from your master passphrase and a random salt.
2. An ephemeral random 256-bit *data-encryption key* seals the secrets with AES-256-GCM.
3. The DEK is wrapped by the KEK. The database holds the salt, the wrapped DEK, and a verifier
   — **never the passphrase.**
4. Unlock happens server-side: the passphrase is sent over the connection, so run RackMap
   behind TLS (auto-unlock via `VAULT_PASSPHRASE` writes it to `.env` on the host, mode 600;
   ephemeral unlocks are per-operator and expire after 30 minutes).

Two consequences worth knowing: a stolen database dump is not a set of credentials, and a lost
passphrase is genuinely terminal — the recovery path (`forceDestroy`) mints a new DEK and makes
everything under the old one permanently unreadable, behind an explicit checkbox rather than an
accident. See [Encryption & Credential Vault](#-encryption--credential-vault).

### What the licence ping sends

Nothing by itself. There is no periodic licence ping, no boot-time beacon, and no usage
telemetry — activation is one HTTP `POST` made **only** when an admin clicks *Activate*, and
only if `LICENCIA_URL` is set. Its entire body is five fields
(`apps/api/src/services/license.service.ts`):

```json
{ "key": "<the key you pasted>", "hardwareId": "<32 hex chars of SHA-256(hostname:MAC) of the RackMap API host>",
  "deviceName": "<os.hostname() of the RackMap API host>", "os": "linux", "appVersion": "1.2.0" }
```

No managed server's hostname, IP, port, credential, inventory row, metric or secret is ever
included — and no host *count* either, since activation is per-install rather than per-host.
It does send the **RackMap API host's own** cleartext hostname to your licence server, which is
more than we would like; the fix (a random persisted install id instead) is documented as an
open item rather than papered over in [docs/SECURITY.md](docs/SECURITY.md#3-field-by-field-what-the-licencia-activation-request-actually-sends).

No network? Fine. A paid tier activates **offline** with an Ed25519-signed lease token that the
install verifies locally against `LICENCIA_PUBLIC_KEY` (`apps/api/src/services/licencia-crypto.ts`:
signature, issuer `licencia`, token type, and `exp`), so the token itself carries the
entitlements. Same shape as n8n's `N8N_LICENSE_ACTIVATION_KEY` / `N8N_LICENSE_CERT` split. When
it expires, the instance drops to Free limits and deletes nothing.

---

## 🆕 What's new in 1.2

RackMap 1.2 introduces a refreshed brand identity, enhanced UI responsiveness, and hardened loopback probe routing.

- **Brand identity & logo:** New custom vector geometric RackMap logo with rack chassis detailing and telemetry accents, integrated into the sidebar, authentication, customer portal, and modern SVG favicon.
- **Layout & dialog overhaul:** Redesigned dialog views across service configuration, alert channels, access grants, runbooks, and heartbeats with responsive scaling and pinned actions.
- **High-contrast dark mode:** Hardened contrast across all typography, form inputs, placeholder text, and status badges for legibility in dark mode.
- **Docker bridge loopback probe routing:** Automatic mapping of loopback addresses (`localhost`, `127.0.0.1`) to the Docker host gateway (`host.docker.internal`) during HTTP service and SSL certificate checks, preventing false-positive probe failures.

The full list is in the [Changelog](CHANGELOG.md).

---

## 🆕 What's new in 1.0

RackMap 1.0 turns the inventory into an operations console and settles on one database.

- **PostgreSQL 18 only.** SQLite support is gone. Docker Compose runs PostgreSQL for you (set `POSTGRES_PASSWORD`),
  and scheduled `pg_dump` backups are built in. **Upgrading from 0.8.x has breaking changes — read
  [MIGRATION.md](MIGRATION.md) first.**
- **Agentless automation:** a per-server cron editor, cron heartbeat monitoring, runbooks with fleet execution and
  two-person approval, a systemd Services tab, patch management, drift detection, and time-boxed access grants.
- **Alert channels:** Slack, Microsoft Teams, Discord, PagerDuty, Telegram, email, and HMAC-signed webhooks, with
  retries and a delivery log. SSL certificates are scanned daily and alert 30, 14, 7, and 1 days before expiry.
- **Prometheus service discovery** (`/api/v1/prometheus/sd`), more exporter series, and a Grafana dashboard in
  [`contrib/`](contrib/README.md).
- **Fixes and hardening:** creating, editing, and deleting OS users no longer hangs. Editors can no longer grant
  root-equivalent access. Any root action asks for the sudo password when the stored one is stale, and can save it. There is a new
  per-account sign-in limit. Status history is lighter and admins can clean it under **Settings → Maintenance**. The
  v0.8.0 nginx bug that left the Servers page empty is fixed.

The full list is in the [Changelog](CHANGELOG.md).

---

## ⚡ Quick Start

**Requirements:** Docker and Docker Compose. Nothing else.

```bash
git clone https://github.com/deziss/rackmap.git
cd rackmap
make up
```

`make up` generates a `.env` with fresh secrets (mode 600; it never touches an existing one), builds the images,
starts everything, waits until it is healthy, and then prints the URL and the admin login. The first build takes a
few minutes, and the first start also runs the database migrations.

Open **http://localhost:8080** and sign in with the credentials it printed — `make credentials` shows them again.
In production mode the first start refuses to create the admin with a published default password or one shorter
than 12 characters.

| Command | What it does |
|---------|--------------|
| `make up` | Start RackMap, building first. Use it after every `git pull` too |
| `make start` | Start without rebuilding |
| `make logs` | Follow the logs |
| `make ps` | Container status |
| `make down` | Stop. Your data is kept |
| `make restart` | Stop and start again |
| `make doctor` | Check the configuration without starting anything |
| `make credentials` | Print the URL and the seeded admin login |
| `make reset CONFIRM=yes` | **Destructive** — delete the database, `/data` and the backups, then start fresh |

`make help` lists every target.

<details>
<summary><strong>No <code>make</code>?</strong> The scripts under <code>scripts/</code> do the real work, so they also run on their own.</summary>

```bash
./scripts/setup-env.sh              # generate .env with fresh secrets (mode 600)
./scripts/doctor.sh                 # optional: check Docker, ports, and .env
docker compose up -d --build --wait
```

Or write `.env` yourself. Any `POSTGRES_PASSWORD` works — it is percent-encoded into the connection URL for you.
(Before 1.1.0 it was spliced in raw, so a `/` in the password broke startup; `openssl rand -base64 32` emits one
most of the time. Hence the `-hex` below, and the fix.)

```bash
cat > .env <<EOF
NODE_ENV=production
PORT=8080
WEB_ORIGIN=http://localhost:8080
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_ENCRYPTION_KEY=$(openssl rand -base64 32)
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
SEED_ADMIN_EMAIL=admin@example.com
SEED_ADMIN_PASSWORD=$(openssl rand -hex 12)
EOF
chmod 600 .env

docker compose up -d --build
```

`--build` is not an optimisation: the api image carries the entrypoint that assembles `DATABASE_URL`.

</details>

Everything below is an edit to `.env` followed by `make up`. `make doctor` checks the first two for you.

- **Port 8080 or 5432 already in use?** The web UI is published on `8080` and the bundled PostgreSQL on
  `127.0.0.1:5432`. Set `PORT=8081` and/or `POSTGRES_HOST_PORT=5433` (or any free port). If you change `PORT`,
  change `WEB_ORIGIN` to match.
- **Reaching RackMap by another name or port?** Set `WEB_ORIGIN` to that URL. If you use several, list them all in
  `TRUSTED_ORIGINS`. `localhost`, `127.0.0.1`, `[::1]` and `0.0.0.0` count as the same address and need no extra
  configuration; a LAN IP or hostname does.
- **Sign-in fails with "Invalid origin" (403)?** The address in your browser is not one the server trusts. Use the
  URL in `WEB_ORIGIN`, or add the one you are using to `TRUSTED_ORIGINS`.
- **Using cron heartbeats?** Set `PUBLIC_BASE_URL` to an address your managed hosts can reach.

Next steps: [add your first server](USER_GUIDE.md#adding-a-server),
[enable the SSH terminal](#optional--ssh), or [set up alert channels](USER_GUIDE.md#alert-channels--notifications).
Every setting is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

---

## 📚 Documentation

| Document | What's in it |
|----------|--------------|
| **[User Guide](USER_GUIDE.md)** | Day-to-day usage: every page, every feature, roles, troubleshooting |
| **[Upgrading & migration](MIGRATION.md)** | Upgrading 0.8.x → 1.0.0 (breaking changes), SQLite → PostgreSQL, moving to a new server, backups & restore |
| **[Configuration](docs/CONFIGURATION.md)** | Every environment variable: which file it goes in, defaults, and the long-form notes |
| **[Encryption Guide](#-encryption--credential-vault)** | At-rest encryption, the credential vault, passphrase recovery |
| **[Deployment](#-deployment)** | Docker Compose, external PostgreSQL, bare metal / PM2 / systemd, backups |
| **[API Overview](#-api-overview)** | REST endpoints and required roles |
| **[Integrations](contrib/README.md)** | Ansible dynamic inventory, Prometheus scrape config and service discovery, Grafana dashboard |
| **[Contributing](CONTRIBUTING.md)** | Dev setup, tests, migrations, branch and commit conventions, PR checklist |
| **[Security Policy](SECURITY.md)** | Supported versions, CVE commitment, scope, and how to report a vulnerability |
| **[Security, telemetry & the licence ping](docs/SECURITY.md)** | Threat model, the no-telemetry statement, field-by-field activation payload, offline / air-gap activation |
| **[Open-core model](docs/open-core.md)** | **Proposal** — how licensed functionality is organised, and what each tier should gate |
| **[Changelog](CHANGELOG.md)** | What changed in each release |

---

## ✨ Features

<details open>
<summary><b>Inventory & topology</b></summary>

- **Server CRUD & specifications** — hostname, IP, SSH port (standard and non-standard, e.g. 7722), credentials (AES-256-GCM encrypted at rest), tags, and metadata with dedicated columns for CPU, RAM, storage, OS, and hardware accelerators (H100, H200, RTX PRO 6000, RTX 4090)
- **Service-first multi-hosting model** — track microservices and applications by runtime environment: `server` (host-native systemd services such as Mattermost, Jenkins, GitLab, Zabbix), `docker` (containerized workloads), and `k8s` (Kubernetes deployments with NodePort tracking)
- **AI model & inference topology** — first-class tracking for vLLM, Ollama, and llama.cpp deployments with designated ports, host bindings, and AES-256-GCM encrypted API bearer tokens
- **Backup policy tracking** — backup script paths, destination storage (NVMe, central NFS), cron schedules, retention windows, and data categories
- **Lookup tables** — Cloud Provider, GPU Type, Allocated To, Location, Server Type, and Network Type dropdowns, all admin-managed
- **DCIM-lite racks** — mount servers into a rack at a U position, size and face (front/back/both) with overlap and fit validation; a rack list with capacity bars and a read-only front/back elevation view answering "where is it" — deliberately not a NetBox replacement
- **Hardware auto-discovery** — detect and persist CPU, RAM, storage, and OS over SSH in one click
- **Import / export** — Excel import with column mapping and dry run; Excel and JSON export that respects the active search filter; PDF and JSON reports

</details>

<details open>
<summary><b>Monitoring & observability</b></summary>

- **Live status monitoring** — TCP probe on a configurable interval, with alerts to every configured channel. History is sampled (a row per status change, otherwise one per 15 minutes) and capped, and admins can review and clean it under **Settings → Maintenance**
- **Maintenance windows & escalation** — one-off or recurring (cron-expressed, per-window timezone) windows scoped to a server, a tag or the whole fleet. A window mutes **alert delivery only**: probes keep running and downtime keeps being stored, labelled *maintenance* rather than an outage. Dependent suppression silences a down host's services, person→person→channel escalation chains stop the moment somebody acknowledges, and each channel can have its own quiet hours. Nothing on the target host changes
- **Public status pages** — branded uptime page per selection of services: uptime percentage, per-service daily history, SSL expiry and maintenance banners, built purely from data already collected. Public or token-protected (a token page answers 404 to anyone without the token) and it never exposes a hostname, IP or anything about an unlisted component, so `https://your-instance/status/slug` is safe to hand to customers
- **Agentless live metrics** — CPU load, memory, disk, network I/O, and per-process tables, collected via a single SSH exec
- **Multi-vendor GPU metrics** — NVIDIA (`nvidia-smi`, plus `dcgmi` when a host engine already runs), AMD ROCm (`rocm-smi`, `amd-smi`) and sysfs (`amdgpu`), and Intel (`intel_gpu_top`, `xpu-smi`) — including XID errors, ECC counts and NVLink state
- **Forensic logs & storage footprint** — query `journalctl`, syslog, `auth.log`, and kernel `dmesg` with live `/var/log` size and journal disk usage badges, evidence search, auto-refresh (5s / 10s / 30s / 60s / manual), and `.log` export
- **ATOP historical replay** — browse historical activity dates and interval snapshots, and extract top CPU / memory / disk processes per interval
- **Forecasts — disk-full prediction from history you already store** — a per-mount days-until-full projection (least-squares slope over the retained samples, MAD-based outlier rejection, and a confidence band) plus a 14-day per-core load baseline with abnormal-load flags. No ML and no new dependencies: slope, MAD, and honest uncertainty. Outcomes `insufficient_data`, `flat`, `not_filling` and `uncertain` are shown as themselves, never as "no risk"; a projection built on 7 days of samples says so instead of looking like a 90-day forecast. Risky projections flow into the normal alert pipeline as `forecast_risk` (fires once, deduped, suppressed by a maintenance window, auto-resolved)
- **Out-of-band management (IPMI / Redfish)** — the one thing SSH cannot do: reach a machine whose operating system is down. A per-server BMC address plus an encrypted BMC login gives you chassis power state, power-supply and thermal sanity, and the System Event Log (the chassis-side journal: power losses, PSU and fan faults, threshold trips) — plus `power on` / `off` / `cycle` / `reset`, where the three destructive actions need a second admin's single-use approval before a packet is sent. IPMI (`lanplus`, UDP 623) runs through `ipmitool` with an argv array and no shell; Redfish is HTTPS with no new dependency. Nothing is reachable until you list the networks in `BMC_OUTBOUND_ALLOWLIST` (empty by default), an unresponsive BMC is reported as *"no answer"*, never as *"powered off"*, and there is no way to read a stored BMC password back out
- **SSL certificate monitoring** — auto-discovered and manual domains, wildcard support, expiry badges, and a daily scan that alerts 30, 14, 7, and 1 days before expiry
- **Scheduled reports** — asset-inventory, patch-compliance, SSL-expiry and access-review reports rendered to PDF/CSV on a cron (wall-clock in each report's own timezone) and emailed through your SMTP relay, reusing the exact queries the UI screens run. The access review answers the recurring audit question — who still has SSH access, who approved it, when does it expire — and deliberately carries no host account names, IPs, or credential material. Every run, send and download is audited; artifacts live outside the checkout with a retention window
- **Prometheus** — a fleet exporter at `/api/v1/metrics`, `http_sd_configs` service discovery at `/api/v1/prometheus/sd`, and a ready-made scrape config and Grafana dashboard

</details>

<details open>
<summary><b>Automation</b></summary>

- **Cron job editor** — view and edit every crontab on a host (user crontabs, `/etc/crontab`, `/etc/cron.d`) from the server page, with a schedule builder, plain-English descriptions, next run times in the host's time zone, a raw editor, diff preview before saving, and "run now". Saves are refused if the file changed on the host since you loaded it, and the previous version is backed up on the host. systemd timers are listed read-only
- **Cron heartbeat monitoring** — one switch wraps a cron job so it checks in with RackMap after every run; a missed, late, or failing run raises an alert. Heartbeats also work for anything that can call a URL (systemd `OnFailure=`, Kubernetes CronJobs, scripts)
- **Runbooks** — saved, parameterised scripts run across a set of servers chosen by tag, environment, location, or name, with a target preview, dry run, per-host live output, cancel/rerun, schedules, and a two-person approval step for root or sensitive runs
- **Bulk / fleet actions** — multi-select hosts in the servers table and run one existing operation over the whole selection: add/remove tags, check health now, mute or resume monitoring (every heartbeat on each host), book one maintenance window over the fleet, or run a patch scan. The API also accepts a selection by tag, environment, location or rack (the runbook-target semantics operators already know), with individual hosts excludable. Each action is the same service the single-host button calls, so bulk behaviour cannot drift from single-host behaviour, and the API demands exactly the permission the single-host equivalent demands before any host is touched. Every run answers with one row per host — succeeded / failed (with the host's own error) / skipped (with the machine reason: already muted, no heartbeats, no tag change) — so "checked 200 servers" never hides the three that were unreachable. Selections larger than `BULK_MAX_TARGETS` are refused with the count named, never quietly truncated. Bulk credential rotation is deliberately absent: safely changing a login password on N hosts is its own feature, not a fan-out (see roadmap T2-3).
- **Alert channels** — Slack, Microsoft Teams, Discord, PagerDuty, Telegram, email, and signed webhooks, each subscribing to the events it cares about, with retries, a delivery log, and a test button. PagerDuty incidents open and resolve automatically
- **Webhooks, both directions** — a generic outbound event bus that POSTs every alert event to your own receivers with HMAC signing, retries and a delivery log, and inbound ingest that lets a monitoring system or partner annotate the inventory or trigger an explicitly-marked runbook. See [Webhooks (both directions)](#-webhooks-both-directions)
- **systemd services** — a Services tab per server lists units with their state and boot setting, shows details and the journal, and can start/stop/restart/reload/enable/disable them. Protected units (SSH, networking, D-Bus, Docker, systemd-*, targets, mounts) need an admin
- **Patch management** — a nightly fleet scan (apt, dnf, yum, zypper) of pending and security updates, reboot-required hosts, and running vs installed kernel, with "scan now" and admin-only apply (security-only or all; never reboots)
- **Container / workload inventory** — a read-only SSH probe asks each host's own runtime (`docker ps`/`inspect`, `podman ps`, or `crictl` where present) what it is running: name, image, state, health, restarts, ports, mounts, and the compose project from labels. A Containers tab per server and a fleet view answer "what runs on this box" and "which box runs this image". Zero rows come with the probe's own reason ("docker not found", "permission denied — is the SSH user in the docker group?"), never a plausible-looking zero. It stores current state plus a bounded change log (added/removed/restarted) — no time series; periodic sweeps are opt-in (`CONTAINER_SCAN_ENABLED`, default off). Kubernetes orchestration is explicitly out of scope; a K8s node is inventoried as its CRI runtime reports it.
- **Drift detection** — nightly snapshots of accounts, privileged group members, sudoers rules, crontabs, listening ports, enabled units, and authorized SSH keys, compared with an accepted baseline; a new root key, sudoers rule, uid-0 account or privileged member is flagged critical
- **Compliance policies (desired state)** — where drift answers *"what changed on this host?"*, compliance answers *"what must be true on every applicable host, and who is violating it right now?"*. A policy asserts exactly one thing from a **closed** set — `sshd PermitRootLogin`/`PasswordAuthentication`/`PermitEmptyPasswords`/`X11Forwarding` = a specific value, NTP synchronised, or the host timezone equals an IANA zone — applied to every server, or those matching a tag, environment or location. You choose what must hold; you can never type a command, because each kind maps to a fixed read-only probe (`sshd -T`, falling back to `/etc/ssh/sshd_config`; `timedatectl`, `chronyc`, `ntpq`, `readlink /etc/localtime`). One SSH exec per host evaluates every applicable policy, one verdict is stored per (policy, host), and a transition into `fail` opens exactly one violation that only a genuinely passing scan closes.
- **The part that makes the score trustworthy** — a verdict is `pass`, `fail`, `unsupported` or `unknown`, and the fleet score is `pass / (pass + fail)`: a host the probe cannot read (`no sshd -T` and no readable `sshd_config`, no time daemon, a value the engine refuses to interpret) is **never** counted as passing, and a host that did not answer is not counted as failing either. Both instead lower **coverage**, which is shown next to the score everywhere — 92 % at 40 % coverage is not a result, and the UI refuses to present it as one. A score with nothing judgeable is `—`, never 0 % or 100 %
- **Evidence pack** — `GET /api/v1/compliance/evidence.csv` exports every stored verdict with its policy, host, the exact fixed command, whether the raw capture was truncated, and the engine's one-line reading of it. `unsupported` and `unknown` are their own rows, never blank-or-pass rows. The export is audited like any other data export, so "who handed which version of the report to the auditor, when" is in the log
- **Time-boxed access** — temporary OS accounts and SSH keys that RackMap locks, deletes, or removes at expiry, with the expiry also enforced on the host (`chage`, and `expiry-time` on OpenSSH 8.2+)
- **Automated system updates** — check, enable, disable, or remove `unattended-upgrades` per server

</details>

<details open>
<summary><b>Access & security</b></summary>

- **RBAC** — admin / editor / viewer roles via Better Auth, with two-factor authentication (TOTP) and scoped API keys
- **Access requests** — viewers and editors request SSH access or password reveal; admins approve with an expiry window
- **Credential vault** — envelope encryption (PBKDF2, 100k iterations, SHA-512) where the master passphrase is never stored in the database. Unlocking sends the passphrase to the server, which performs the key derivation, so run RackMap behind TLS. Opting in to auto-unlock writes the passphrase to `.env` on the host
- **SSH dual-mode auth** — public key first, with automatic fallback to password and PAM keyboard-interactive; host keys are pinned per endpoint (`SSH_HOST_POLICY`)
- **Browser SSH terminal** — full xterm.js terminal over WebSocket, admin-only, off by default behind `SSH_ENABLED`
- **SSH certificate authority** — OpenSSH user CA with short-lived certificates (`SSH_CA_DEFAULT_TTL_MINUTES`, default 8 h) instead of long-lived keys in `authorized_keys`. Operators register their own public key and prove possession by signing a challenge; the certificate is capped by the expiry of the access request it belongs to. On the host the only change is one `TrustedUserCAKeys` line — **no agent, no package, nothing installed**. `ssh-keygen` does all the crypto
- **Session recording** — every browser terminal session is recorded server-side as asciicast v1.1 (`asciinema play` reads it; so can `grep`). Replayable in-app, searchable transcripts, download as `.cast`, an hourly retention sweep (`SSH_RECORDING_RETENTION_DAYS`, default 90 days), a per-file byte cap, and every read and search is itself audited
- **Command filtering** — an optional deny-list evaluated on the command text in the terminal before it reaches the host, with every refusal recorded and the matching rule named. It is a policy signal that stops the obvious catastrophic typo, and the product says so in its own banner: it cannot see history recall or an interpreter, so it is **not** a sandbox
- **OS user & sudoers management** — create, update, lock/unlock, and delete Linux accounts with full options (`-m`, `-r`, custom shells, secondary groups, custom UID/GID, sudoers rules). Root work runs as an uploaded script with sudo probed first, so the password never appears on the remote command line. Editors cannot grant sudo or privileged groups or touch root-equivalent accounts. If sudo rejects the stored password, the dialog asks for it once, and the password is never stored
- **Sign-in protection** — per-IP and per-account sign-in rate limits
- **Audit log** — every data mutation, root action, and auth event with actor, IP, and a before/after JSON diff viewer

</details>

<details open>
<summary><b>Workflow & UX</b></summary>

- **Universal pagination** — rows-per-page selector (10 / 25 / 50 / 100), range display, and numbered pages across every table
- **Saved views** — save and reuse server-list filters
- **Customer portal** — a public dark-mode product showcase at `/portal` with an interactive mock console and pricing comparison
- **Single-command deploy** — `make up` for production, with PostgreSQL 18 and nightly `pg_dump` backups included

</details>

---

## 🔗 Webhooks (both directions)

Outbound, RackMap POSTs its alert events to URLs you register. Inbound, systems you
do not control POST events to RackMap. They share a UI (sidebar → Webhooks), a
secret-handling convention, and nothing else. The full trust model is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#webhooks-inbound-and-outbound-t2-6);
the parts people get wrong are these:

**Outbound endpoints.** The destination URL is admin configuration that the server
POSTs to unattended, which is a request-forgery primitive unless guarded, so an
endpoint URL never goes anywhere except through the same outbound guard as alert
webhooks: every resolved address checked, socket pinned to it, link-local and
cloud-metadata ranges always refused, redirects never followed, response body capped.
They reuse the `ALERT_OUTBOUND_*` policy, deliberately — not the probe policy. The
URL and the HMAC secret are sealed at rest and cannot be read back by anyone; the UI
shows a masked hint (`hooks.example.com/…/c123`). Read the hint, rotate on doubt.

**Inbound sources.** The caller is anonymous on the open internet, so say exactly
what is and is not true of it:

- The ingest URL contains a **bearer token**. Whoever holds it can post as that
  source. It is not an identity. Losing it means Rotate, not a password reset.
- An HMAC signature (`X-RackMap-Signature: sha256=HMAC(secret, timestamp + "." + rawBody)`,
  verified over the raw body) proves the sender **knows the secret**. It does not
  prove who they are. It is replay protection and tamper-evidence, not authentication
  in the identity sense.
- **Replay protection is a clock window, exactly `WEBHOOK_INBOUND_MAX_SKEW_SECONDS`
  (default 300 s), enforced in both directions when a signature timestamp is present.
  There is no nonce cache.** A captured request can be replayed inside that window.
  Per-source dedupe (admin-named path, else `X-RackMap-Event-Id`) keeps the damage
  from a duplicate at one recorded row and zero repeated actions, which is
  best-effort — it is not replay protection and is not sold as such.
- A payload can never name a server, an action, or a runbook. An admin chose each
  when wiring the source; the payload supplies *values* for payload paths the admin
  already named. So the most a hostile (or compromised) sender can do is exactly what
  you wired — repeatedly, up to the rate limits.
- The runbook mark is the invariant: `PUT /runbooks/:id/webhook-dispatchable` is the
  only way a source gets runbook power; the mark is admin-only, re-read on every
  request (unmarking is an immediate kill switch), and grants nothing by itself —
  the runbook's `requireApproval`/`runAs` still apply, and a webhook run has
  `requestedById: null`, making self-approval structurally impossible.
- The ingest route is mounted **before** API-key auth, deliberately: webhooks carry
  secrets in headers (`Authorization` is where many senders put their HMAC key);
  it never answers 401 — unknown or revoked tokens 404 and are not even recorded, so
  token guessing cannot fill your log or burn your rate limit per token.

**Maintenance windows.** Outbound webhook delivery is a delivery, so it obeys the
alert rules: suppression decided once at emission time, resolves never suppressed,
`escalation` events exempt. **Inbound ingest is never suppressed by a maintenance
window** — recording what someone told you is not the same as notifying them, and a
silent drop during your own maintenance would lose their evidence. Per-endpoint quiet
hours defer deliveries instead of dropping them.

## 🏗️ Architecture

```
apps/
  api/       Hono (Node.js 24) — REST API + WebSocket SSH, Prisma schema and migrations
  web/       React (Vite) — SPA served by Nginx in Docker
packages/
  shared/    Types, schemas, permissions, and constants shared between apps
contrib/     Ansible inventory, Prometheus config, Grafana dashboard
```

**Data flow — metrics**

```
Browser → GET /api/v1/servers/:id/metrics
  → API SSHs into the target server
  → Runs one compound shell command (~1s, includes a sleep for network sampling)
  → Parses output → returns typed JSON
  → Browser polls every 5s while the detail view is open
```

**Data flow — SSH terminal**

```
Browser WebSocket → API WS upgrade (validates session + RBAC)
  → API opens an SSH connection to the target
  → Bidirectional pipe (browser PTY ↔ remote shell)
```

**Data flow — root actions** (OS users, cron, systemd, patches, drift, access grants, runbooks)

```
API opens SSH → uploads the script over stdin into a private temp file
  → probes `sudo -n` first; sends a password to sudo's stdin only if needed
  → runs the script, captures exit code and output, removes the temp file → audit log
```

### Tech stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js 24 |
| API framework | [Hono](https://hono.dev) |
| ORM | [Prisma](https://prisma.io) |
| Database | PostgreSQL 18 |
| Auth | [Better Auth](https://better-auth.com) with RBAC |
| SSH | [`ssh2`](https://github.com/mscdex/ssh2) |
| Frontend | React 19 + Vite |
| Routing | [TanStack Router](https://tanstack.com/router) |
| Data fetching | [TanStack Query](https://tanstack.com/query) |
| UI components | [shadcn/ui](https://ui.shadcn.com) + Tailwind CSS |
| Charts | [Recharts](https://recharts.org) |
| Terminal | [xterm.js](https://xtermjs.org) |
| Containerization | Docker + Nginx |

---

## ⚙️ Configuration

All configuration is environment-driven. The tables below are a quick reference; the exhaustive version, with the
long-form notes and migration paths, is [**docs/CONFIGURATION.md**](docs/CONFIGURATION.md). Defaults below are the
API's built-in defaults from `apps/api/src/env.ts`, with the Docker Compose value noted where Compose overrides it.

**Where the file goes.** Docker Compose reads `.env` in the repository root — start from
[`.env.example`](.env.example), or let `make up` generate it. A bare-metal or development API reads `apps/api/.env`,
from its working directory — start from [`apps/api/.env.example`](apps/api/.env.example). The systemd unit and PM2
config in this repository both point there. The two files use the same variable names and are read by different
programs, so a value in the wrong one is silently ignored.

**Docker Compose passes through only the variables listed under `services.api.environment` in
`docker-compose.yml`.** Every variable below is listed there except those marked **‡**, which only apply to bare-metal
installs. To pass another variable through, add it to that section as a bare key (e.g. `MY_VAR:`) and set the value
in `.env`. A bare key, not `${MY_VAR:-}`: an empty string fails validation for the numeric and URL variables and the
API refuses to start. `DATABASE_URL` is the exception — in Docker the api entrypoint builds it, and any value in the
root `.env` is ignored. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md#2-how-docker-compose-passes-variables-through).

### Required

| Variable | Description |
|----------|-------------|
| `BETTER_AUTH_SECRET` | Session-signing secret, at least 16 characters. Generate with `openssl rand -hex 32` |
| `APP_ENCRYPTION_KEY` *or* `APP_ENCRYPTION_PASSPHRASE` | Master key or passphrase for at-rest encryption (AES-256-GCM). Accepts a 32-byte base64 value (`openssl rand -base64 32`) or any passphrase of at least 8 characters |
| `POSTGRES_PASSWORD` | **Docker Compose.** Password for the bundled PostgreSQL. Compose refuses to start without it. Any characters are fine — it is percent-encoded into the connection URL. `make setup` generates one with `openssl rand -hex 24` |
| `DATABASE_URL` | **Bare metal.** PostgreSQL 18 connection URL. Percent-encode special characters in the password |
| `SEED_ADMIN_PASSWORD` | Password for the first admin, created on an empty database only. With `NODE_ENV=production` it must be at least 12 characters and not a published default |

### Database & Docker Compose

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/server_inventory?schema=public` | Connection URL. In Compose it is built from `POSTGRES_*` (or `DOCKER_DATABASE_URL`) and any value in `.env` is ignored |
| `POSTGRES_USER` | `rackmap` | Compose: database role for the bundled PostgreSQL |
| `POSTGRES_DB` | `rackmap` | Compose: database name |
| `POSTGRES_HOST_PORT` | `5432` | Compose: host port the bundled PostgreSQL is published on. Change it if the host already runs PostgreSQL |
| `POSTGRES_BIND` | `127.0.0.1` | Compose: host address the database port is bound to. Keep it on loopback unless you need remote access |
| `DOCKER_DATABASE_URL` | — | Compose: use an external PostgreSQL 18 instead of the bundled one |
| `JOB_LOCK_TTL_MS` | `120000` | Lease TTL for background jobs, so that on multiple replicas each job runs on exactly one of them |

### Core & web

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` (Compose: `8080`) | Bare metal: the port the API listens on. **In Compose it is the host port for the web UI.** The API listens on 3001 inside the network |
| `NODE_ENV` | `development` (Compose: `production`) | `production` enables the seed's password check, skips demo data, and refuses unverified license keys |
| `WEB_ORIGIN` | `http://localhost:5173` (Compose: `http://localhost:8080`) | URL the web app is reached at, used for CORS and auth cookies |
| `TRUSTED_ORIGINS` | = `WEB_ORIGIN` | Comma-separated origins allowed to call the API. Loopback entries also match their other spellings (`localhost` / `127.0.0.1` / `[::1]` / `0.0.0.0` on the same scheme and port); other hosts match exactly. `*` reflects any origin and disables origin checks; use it only on a trusted private network |
| `BETTER_AUTH_URL` | `http://localhost:5173` (Compose: `http://api:3001`) | Base URL Better Auth uses. Compose sets it; bare metal usually matches `WEB_ORIGIN` |
| `PUBLIC_BASE_URL` | — | Externally reachable URL of this instance, such as `https://rackmap.example.com`. Managed hosts use it for heartbeat check-ins, and alerts use it for links. Leave it unset rather than empty |
| `SERVE_STATIC_DIR` ‡ | — | Bare metal: serve the built web app (`apps/web/dist`) from the API process |
| `SEED_ADMIN_EMAIL` | `admin@example.com` (Compose and `.env.example`) | First-run admin email |
| `SEED_DEMO_DATA` | `false` | Create demo accounts and sample servers. The demo accounts' credentials are published, so never enable it in production. Outside production, demo data is always seeded |
| `VAULT_PASSPHRASE` | — | Master credential-vault passphrase. When set, the vault unlocks at startup so background jobs can decrypt credentials |
| `VITE_API_URL` | — | Web build-time API base URL. Leave empty for same-origin via the proxy |
| `VITE_SECURITY_LOCK` | `false` | Web build argument (Compose): `true` disables copy and right-click in the UI |

### Authentication & rate limiting

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTH_RATE_LIMIT_ENABLED` | `true` | Enable Better Auth rate limiting |
| `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW` | `200` / `60` | General auth requests per window (seconds) |
| `AUTH_LOGIN_RATE_LIMIT_MAX` / `AUTH_LOGIN_RATE_LIMIT_WINDOW` | `60` / `60` | Sign-in attempts per client IP per window |
| `AUTH_LOGIN_ACCOUNT_RATE_LIMIT_MAX` / `AUTH_LOGIN_ACCOUNT_RATE_LIMIT_WINDOW` | `10` / `60` | Sign-in attempts per account (email) per window, whatever the source address |
| `ALLOW_SELF_SIGNUP` | `false` | Let anyone reaching the API create their own `viewer` account |
| `TRUST_PROXY` | `false` (Compose: `true`) | Honour `X-Forwarded-For` / `X-Real-IP`. Enable **only** behind a reverse proxy you control, because these headers set the audit-log IP and the rate-limit bucket |
| `TRUSTED_PROXY_CIDRS` | loopback + RFC 1918 | Comma-separated CIDRs of the proxies in front of RackMap (with `TRUST_PROXY`). Set it when a CDN or more than one proxy hop is in front |

### Scheduler & status history

| Variable | Default | Description |
|----------|---------|-------------|
| `SCHEDULER_ENABLED` | `true` | Enable the background probe scheduler |
| `PING_INTERVAL_MS` | `60000` | Probe frequency (minimum 5000) |
| `PING_TIMEOUT_MS` | `3000` | Per-server TCP probe timeout |
| `PING_CONCURRENCY` | `10` | Maximum simultaneous probes |
| `STATUS_FLIP_THRESHOLD` | `2` | Consecutive failures before the status changes |
| `STATUS_RETENTION_DAYS` | `30` | Days of probe history to keep |
| `STATUS_SAMPLE_INTERVAL_MS` | `900000` | Store a probe result only on a status change or once per interval (`0` = every probe) |
| `STATUS_MAX_ROWS` | `10000` | Cap on stored probe history across all servers; the oldest rows beyond it are pruned (`0` = no cap). Admins can also clean it under **Settings → Maintenance** |
| `MAINTENANCE_SWEEP_INTERVAL_MS` | `30000` | How often occurrences are materialised, banners opened/closed and escalation runs advanced (`MAINTENANCE_SWEEP_ENABLED=false` disables the loop) |
| `MAINTENANCE_MAX_WINDOW_SPAN_DAYS` | `31` | Longest window the API accepts — a window lasting over a month is a forgotten outage, not a plan |
| `MAINTENANCE_RENOTIFY_ON_CLOSE` | `true` | Re-arm incidents suppressed by a window when it closes, so anything still down alerts |
| `STATUS_PAGE_CACHE_SECONDS` | `30` | Cache lifetime for a public status-page payload (`0` disables it) |
| `STATUS_PAGE_RATE_LIMIT_MAX` | `120` | Anonymous status-page requests per peer per minute |

### Backups

| Variable | Default | Description |
|----------|---------|-------------|
| `BACKUP_DIR` | — (Compose: `/backups`) | Where `pg_dump` backups are written. Unset disables backups |
| `BACKUP_CRON` | `0 2 * * *` | 5-field cron, in the API process's local time zone (UTC in the Docker image) |
| `BACKUP_KEEP` | `14` | Number of newest `rackmap-*.dump` files kept |

### Live metrics & thresholds

| Variable | Default | Description |
|----------|---------|-------------|
| `METRICS_ENABLED` | `true` | Enable agentless SSH metrics collection |
| `METRICS_SSH_TIMEOUT_MS` | `10000` | SSH exec timeout for metrics collection |
| `METRICS_ALERT_ENABLED` | `true` | Send alerts when a threshold is crossed |
| `METRICS_ALERT_INTERVAL_MS` | `300000` | Minimum interval between repeat alerts (minimum 60000) |
| `ALERT_THRESHOLD_CPU` / `ALERT_THRESHOLD_RAM` / `ALERT_THRESHOLD_DISK` | `90` / `95` / `90` | Alert thresholds, in percent |

### Forecasts

The forecast series is stored by the metrics alert sweep, so it depends on
`METRICS_ALERT_ENABLED`. It has its own retention — 14 days — because that is the
horizon a default install can honestly support; see
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#forecasting--disk-full-projection-and-load-baseline)
for all 21 variables and the retention table.

| Variable | Default | Description |
|----------|---------|-------------|
| `FORECAST_SAMPLE_ENABLED` | `true` | Store `df` + load readings from the metrics sweep (no extra SSH round-trip) |
| `FORECAST_SAMPLE_INTERVAL_MS` | `900000` | Thinning: the sweep may run every 60 s; only one row per interval is stored |
| `FORECAST_SAMPLE_RETENTION_DAYS` | `14` | Retention of the source series, and therefore the limit on any horizon |
| `FORECAST_INTERVAL_MS` / `FORECAST_ALERT_ENABLED` | `3600000` / `true` | Recompute cadence and whether risky projections raise `forecast_risk` |
| `FORECAST_MIN_SAMPLES` / `FORECAST_MIN_SPAN_DAYS` / `FORECAST_MIN_HISTORY_DAYS` | `8` / `3` / `14` | What a series must have before a number is produced at all |
| `FORECAST_ALERT_DAYS` | `14` | Alert when a projection is at or under this many days |
| `FORECAST_LOAD_Z_THRESHOLD` | `4` | Robust z-score above which current load is "abnormal" |

### Alert channels & notifications

Alert channels (Slack, Teams, Discord, PagerDuty, Telegram, email, webhooks) are managed by admins under
**Settings → Alerts**. The `NOTIFY_*` variables are still honoured and appear there as read-only channels.

| Variable | Default | Description |
|----------|---------|-------------|
| `ALERT_DISPATCH_ENABLED` | `true` | Run the alert delivery worker |
| `ALERT_DISPATCH_INTERVAL_MS` | `5000` | How often the delivery outbox is polled |
| `ALERT_OUTBOUND_TIMEOUT_MS` | `10000` | Timeout for each outbound delivery |
| `ALERT_OUTBOUND_ALLOW_PRIVATE` | `false` | Allow webhook targets on private address ranges. Link-local and cloud-metadata addresses are always refused |
| `ALERT_OUTBOUND_ALLOW_HTTP` | `false` | Allow plain-`http` webhook targets |
| `ALERT_OUTBOUND_ALLOWLIST` | — | Comma-separated hosts or CIDRs allowed despite the two rules above |
| `ALERT_DELIVERY_RETENTION_DAYS` | `30` | Days of delivery log to keep |
| `ALERT_MAX_EVENT_AGE_MS` | `21600000` | Events older than this (6 hours) are marked expired instead of being sent late |
| `SSL_SCAN_CRON` | `0 6 * * *` | Daily SSL certificate scan (API process local time) |
| `NOTIFY_WEBHOOK_URL` | — | Legacy HTTP POST target for up/down alerts (read-only channel) |
| `WEBHOOK_DISPATCH_ENABLED` | `true` | Run the outbound webhook event bus (T2-6); see [docs/CONFIGURATION.md](docs/CONFIGURATION.md#webhooks-inbound-and-outbound-t2-6) for the other 14 `WEBHOOK_*` variables |
| `NOTIFY_TELEGRAM_BOT_TOKEN` / `NOTIFY_TELEGRAM_CHAT_ID` | — | Legacy Telegram bot and chat (read-only channel) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | — / `587` / — / — / `rackmap@example.com` | SMTP for email channels, email preferences, and certificate-expiry mail |

### Heartbeats, runbooks & ops automation

| Variable | Default | Description |
|----------|---------|-------------|
| `HEARTBEAT_SWEEP_INTERVAL_MS` | `30000` | How often late and missed heartbeats are detected |
| `HEARTBEAT_PING_KEEP` | `200` | Check-ins kept per heartbeat |
| `HEARTBEAT_PING_RETENTION_DAYS` | `30` | Days of check-ins kept |
| `HEARTBEAT_PING_MAX_BODY_BYTES` | `10240` | Largest check-in body stored (maximum 1 MiB) |
| `RUNBOOK_WORKER_ENABLED` | `true` | Run the runbook worker |
| `RUNBOOK_MAX_CONCURRENT_RUNS` | `2` | Runs executing at the same time |
| `RUNBOOK_MAX_SSH_SESSIONS` | `20` | SSH sessions across all runs |
| `RUNBOOK_MAX_TARGETS` | `500` | Largest target set a run may resolve to |
| `RUNBOOK_OUTPUT_MAX_BYTES` | `262144` | Output kept per host |
| `RUNBOOK_APPROVAL_TTL_HOURS` | `24` | Pending approvals expire after this many hours |
| `PATCH_SCAN_CRON` | `0 3 * * *` | Nightly fleet patch scan |
| `PATCH_SCAN_CONCURRENCY` | `5` | Hosts scanned at a time (1–50) |
| `BULK_MAX_TARGETS` | `200` | Largest host set one bulk/fleet action may touch (refusal naming the count, never truncation) |
| `BULK_CONCURRENCY` | `5` | Hosts a bulk SSH-bound action fans out at a time (1–50) |
| `CONTAINER_SCAN_ENABLED` | `false` | Optional periodic container inventory sweep (manual "discover now" always works) |
| `CONTAINER_SCAN_INTERVAL_MS` | `21600000` | Sweep interval when enabled (min 5 min) |
| `CONTAINER_SCAN_CONCURRENCY` | `5` | Hosts probed at a time (1–50) |
| `DRIFT_SCAN_CRON` | `30 3 * * *` | Nightly configuration snapshot for drift detection |
| `DRIFT_SNAPSHOT_KEEP` | `30` | Snapshots kept per server (minimum 2) |
| `COMPLIANCE_SCAN_ENABLED` | `false` | Optional scheduled compliance fleet sweep. Off by default: each sweep is a fresh read-only SSH exec per host, and a compliance score only pays for it when someone reads it. Manual "Scan now" always works |
| `COMPLIANCE_SCAN_CRON` | `0 4 * * *` | 5-field cron for that sweep, under the `compliance:scan` job lock |
| `ACCESS_EXPIRY_SWEEP_INTERVAL_MS` | `60000` | How often expired access grants are revoked on their hosts |
| `PROMETHEUS_SD_DEFAULT_PORT` | `9100` | Scrape port advertised by `/api/v1/prometheus/sd` (node_exporter) |

### Out-of-band management (BMC)

RackMap contacts **no** BMC until you list one. Full notes, including the IPMI
install suggestion and the self-signed-certificate fix order, are in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#out-of-band-management--ipmi--redfish-bmc).

| Variable | Default | Description |
|----------|---------|-------------|
| `BMC_OUTBOUND_ALLOWLIST` | *(empty)* | The only addresses RackMap may reach out to: hostnames, `*.suffix`, IPs, CIDRs. Empty means the feature contacts nothing. No `..._ALLOW_PRIVATE` sibling exists on purpose |
| `BMC_TLS_INSECURE_DEFAULT` | `false` | Fleet-wide switch to skip Redfish certificate verification. Prefer a real certificate; this and the per-credential opt-in are both audited |
| `BMC_IPMITOOL_PATH` | `ipmitool` | Not installed in the image. If absent, IPMI returns a clean "not installed" result rather than failing oddly |
| `BMC_IPMITOOL_TIMEOUT_MS` | `20000` | Wall-clock cap on one `ipmitool` call. BMCs hang; a probe must not |
| `BMC_REDFISH_TIMEOUT_MS` | `8000` | Per-request Redfish budget |
| `BMC_REDFISH_MAX_RESPONSE_BYTES` | `524288` | Largest Redfish response read |
| `BMC_SEL_MAX_ENTRIES` | `300` | Most SEL entries requested from a BMC (the UI asks for at most 200) |

### Optional — SSH

| Variable | Default | Description |
|----------|---------|-------------|
| `SSH_ENABLED` | `false` | Set to `true` to enable the browser SSH terminal (admin-only). This gates **only** the interactive terminal. Metrics, discovery, logs, ATOP, OS users, cron, systemd, patches, drift, access grants, and runbooks still run commands over SSH when it is `false` |
| `SSH_CONNECT_TIMEOUT_MS` | `10000` | SSH connection timeout |
| `SSH_IDLE_TIMEOUT_MS` | `300000` | Idle terminal timeout (5 minutes) |
| `SSH_MAX_SESSION_MS` | `3600000` | Maximum terminal session duration (1 hour) |
| `SSH_MAX_CONCURRENT` | `5` | Maximum simultaneous SSH terminal sessions |
| `SSH_REAUTH_INTERVAL_MS` | `60000` | How often a live terminal re-checks that the operator is still authorised |
| `SSH_HOST_POLICY` | `accept-any` | Host-key verification. `accept-any` pins keys and warns loudly on a change but still connects; `tofu` refuses the connection. See below |
| `SSH_PRIVATE_KEY_PATH` | — | Private key tried first. If unset, `/data`, `/root/.ssh`, and the API user's `~/.ssh` are probed |
| `SSH_CA_ENABLED` | `true` | Gate on certificate **signing**. With it off you can still initialise and read the CA, so you can prepare `TrustedUserCAKeys` before switching it on |
| `SSH_CA_DEFAULT_TTL_MINUTES` | `480` | Certificate lifetime, 5 minutes to 7 days. Short on purpose — the credential dying is the feature. An approval that expires sooner wins |
| `SSH_CA_WORK_DIR` | OS temp dir | Scratch directory for the decrypted CA key during one signing call. A path inside the checkout is refused at boot |
| `SSH_RECORDING_ENABLED` | `true` | Record browser terminal sessions |
| `SSH_RECORDING_DIR` | `<BACKUP_DIR>/ssh-recordings` | Where `.cast` files live. Created `0700`, files `0600`. A path inside the checkout is refused at boot |
| `SSH_RECORDING_RETENTION_DAYS` | `90` | Age-based deletion, swept hourly. `0` disables it |
| `SSH_RECORDING_MAX_BYTES` | `33554432` | Per-recording ceiling; a runaway `yes` truncates the recording with a visible marker instead of filling the volume |
| `SSH_RECORDING_READ_LIMIT_BYTES` | `2147483648` | Refuse to stream a recording larger than this into a browser |
| `SSH_RECORDING_FLUSH_EVENTS` | `64` | Captured events buffered before a flush |
| `SSH_COMMAND_FILTER_ENABLED` | `true` | Consult the command deny-list. Off stops the evaluation only — rules and audit plumbing stay |
| `DOCKER_HOST_OVERRIDE` / `HOST_GATEWAY` | — | Advanced: the address used when a server's IP is loopback and the API runs in a container. By default it is detected from `host.docker.internal` or the default route |

### SSH host-key verification

RackMap pins each endpoint's host key on first contact and compares it on every
later connection. Verification runs during key exchange, **before** any
credential is offered, so a changed key cannot harvest your password.

`accept-any` (the default) pins and warns but still connects — it exists so an
existing fleet can populate the store without an outage. `tofu` refuses.

**Migrating an existing fleet:**

1. Run on `accept-any` until every server has been contacted at least once. Servers that are never polled need a
   manual connection test, otherwise they are simply absent from the store.
2. Review what was pinned, and compare against the hosts themselves:
   ```bash
   curl -H "Authorization: Bearer sk_..." https://rackmap.example.com/api/v1/ssh-host-keys
   ssh <host> 'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done'
   ```
   Fingerprints are standard OpenSSH `SHA256:` values, so they compare directly.

   Each entry carries `sharedWithOtherEndpoints`. Expected for a cluster built from one image, worth
   investigating otherwise — it means one key is answering for several addresses. Narrow it down with
   `?fingerprint=SHA256:...`.
3. Resolve anything unexpected, then set `SSH_HOST_POLICY=tofu` and restart.

After a legitimate rebuild or reimage, forget the pin so the next connection re-pins it. Admin only,
and audited with the fingerprint being discarded:

```bash
curl -X DELETE -H "Authorization: Bearer sk_..." \
  https://rackmap.example.com/api/v1/ssh-host-keys/<id>
```

A mismatch never overwrites the stored key — self-healing would erase the evidence.

### Optional — licensing & billing

| Variable | Default | Description |
|----------|---------|-------------|
| `LICENCIA_URL` | — (Compose: `http://host.docker.internal:3003`) | Base URL of the Licencia server |
| `LICENCIA_API_KEY` | — | Tenant API key (`lic_live_...`) |
| `LICENCIA_LICENSE_KEY` | — | Master license key (`LIC-PRO-...`), activated on startup |
| `LICENCIA_PUBLIC_KEY` | — | Ed25519 SPKI public key for offline, air-gapped token verification |
| `BILLING_MODE` | `disabled` | `disabled`: completing a checkout returns 501, and in production a license key is accepted only if Licencia can verify it. `simulated` marks orders paid without payment and accepts any key. Use it for local demos only |

### SSH dual-mode authentication

RackMap supports hybrid fleets where some hosts require key pairs and others enforce password or PAM authentication.

- **Automatic fallback** — public key first (`/data/id_ed25519` plus custom uploaded keys). If the target rejects the key, it falls back to password and PAM keyboard-interactive without failing.
- **Server detail controls** (`/servers/:id`) — *Test Key Login* (reports round-trip latency), *Test Password Login*, and *Set / Change Password*, which stores the credential encrypted in the vault.
- **Auto-prompt on auth failure** — if discovery, ATOP, logs, or metrics hit an unauthorized host, a password dialog appears and the operation retries.
- **Sudo password prompt** — root actions (OS users, cron, systemd, patches, drift, access grants, auto-update) use the stored password only for `sudo`. If sudo rejects it or has none, one app-wide prompt asks for it and retries with an `X-Sudo-Password` header; it can be remembered in memory for the session or saved as the server's password (so background jobs work). It is never logged. Passwordless sudo on the host avoids the prompt entirely — see the User Guide.

---

## 🔐 Encryption & Credential Vault

RackMap uses a two-tier cryptographic architecture to protect infrastructure credentials.

### Tier 1 — application at-rest encryption

Set `APP_ENCRYPTION_KEY` (or `APP_ENCRYPTION_PASSPHRASE`) in `.env`. It encrypts sensitive database fields —
server passwords, tokens, secrets — with AES-256-GCM.

```bash
# Recommended: maximum entropy
APP_ENCRYPTION_KEY=$(openssl rand -base64 32)

# Or a human-readable passphrase (a 32-byte AES key is derived from it)
APP_ENCRYPTION_PASSPHRASE="YourSecurePassphraseHere123!"
```

### Tier 2 — credential vault (envelope encryption)

Envelope encryption (`v2.<iv>.<tag>.<cipher>`) using PBKDF2 (100,000 iterations, SHA-512) to derive a 256-bit
key-encryption key that wraps an ephemeral 256-bit data-encryption key. **The master passphrase is never stored in the
database** — only a random salt and a verifier. Key derivation happens on the server, so the passphrase travels over
the connection on unlock: terminate TLS in front of RackMap. Option A below deliberately writes it to `.env`.

Three ways to unlock it:

| Option | Where | Best for |
|--------|-------|----------|
| **A — automated unlock** | `VAULT_PASSPHRASE` in `.env` | Production. Unlocks at API startup, so discovery, metrics, scheduled runbooks, patch and drift scans, and access-grant revocation can decrypt credentials unattended |
| **B — global unlock via UI** | **Settings → Vault Security** | Admins unlocking for the whole instance. Optionally tick *Keep unlocked permanently* (saves the passphrase to `.env`) to survive restarts |
| **C — ephemeral session** | Header of any server detail page | Per-operator, time-boxed unlock (30 minutes) |

### Changing or recovering the master passphrase

There are two distinct operations, and only one of them destroys data.

**Change the passphrase (safe).** Requires the current passphrase. The data-encryption key is re-wrapped under
the new passphrase, so every stored credential keeps working.

```bash
curl -X POST https://rackmap.example.com/api/v1/vault/reset \
  -H "Content-Type: application/json" \
  -H "Cookie: better-auth.session_token=<admin-session>" \
  -d '{"currentPassphrase":"OldPassphrase!","newPassphrase":"NewSecureMasterPassphrase!"}'
```

**Recover a forgotten passphrase (destructive).** Only when the current passphrase is genuinely lost. This mints
a brand-new data-encryption key.

```bash
curl -X POST https://rackmap.example.com/api/v1/vault/reset \
  -H "Content-Type: application/json" \
  -H "Cookie: better-auth.session_token=<admin-session>" \
  -d '{"newPassphrase":"NewSecureMasterPassphrase!","forceDestroy":true}'
```

> **`forceDestroy` is irreversible.** Every credential encrypted under the old passphrase becomes permanently
> unreadable and must be re-entered. A request that supplies neither `currentPassphrase` nor `forceDestroy` is
> rejected — the API will not guess which one you meant.

In the UI: **Settings → Vault Security → Reset / Change Passphrase**, **Security → Master Credential Vault**, or the
**Vault** badge in any server header.
The destructive path is behind an explicit checkbox.

---

## 🛡️ Security

- **Passwords encrypted at rest** — AES-256-GCM, keyed by `APP_ENCRYPTION_KEY`
- **Passwords never sent to the client** — `passwordEnc` fields are stripped from every API response
- **No passwords on remote command lines** — root scripts are uploaded over stdin; sudo passwords only reach sudo's stdin
- **SSH terminal off by default** — requires `SSH_ENABLED=true` *and* admin role (or an approved access request)
- **WebSocket auth** — the WS upgrade validates the Better Auth session, ban status, and RBAC before opening SSH
- **Outbound SSRF guard** — alert webhooks are pinned to the DNS-checked address, never follow redirects, and refuse private, link-local, and metadata addresses by default
- **Audit trail** — every write, root action, and auth event recorded with actor, IP, and before/after state
- **CORS** — locked to `WEB_ORIGIN` unless `TRUSTED_ORIGINS` says otherwise; set it explicitly in production
- **Non-root container** — the API image runs as `node` (uid 1000)

Found a vulnerability? Please follow our [Security Policy](SECURITY.md) — do not open a public issue.

---

## 👥 RBAC

Permissions are defined once in [`packages/shared/src/permissions.ts`](packages/shared/src/permissions.ts) and enforced
by the API; the UI hides what you cannot do.

| Permission | admin | editor | viewer |
|-----------|:-----:|:------:|:------:|
| View servers, services, SSL certificates, tags, lookups | ✓ | ✓ | ✓ |
| Create / update servers, services, and SSL entries | ✓ | ✓ | — |
| Delete / restore servers, services, and SSL entries | ✓ | — | — |
| Reveal SSH password | ✓ | ✓ | request |
| Probes, live metrics, logs, ATOP, hardware discovery | ✓ | ✓ | — |
| SSH terminal | ✓ | request | request |
| OS users: list, create, edit, lock, delete | ✓ | ✓ ¹ | — |
| Sudoers rules and privileged groups | ✓ | — | — |
| Cron editor | ✓ | ✓ ² | — |
| systemd services | ✓ | ✓ ³ | — |
| Patch report | ✓ | ✓ | ✓ |
| Patch scan | ✓ | ✓ | — |
| Container inventory (`container.read`): per-server and fleet views, change log | ✓ | ✓ | ✓ |
| Container discovery (`container.manage`): "discover now" per server, fleet sweep | ✓ | ✓ | — |
| Apply patches | ✓ | — | — |
| GPU fleet: report, idle list, CSV, endpoints, prices (view) | ✓ | ✓ | ✓ |
| GPU fleet: collect now, probe endpoint, manage endpoints & prices | ✓ | ✓ | — |
| GPU fleet: delete endpoint or price | ✓ | — | — |
| Forecasts: view projections and load baseline | ✓ | ✓ | ✓ |
| Forecasts: sample and recompute a host now | ✓ | ✓ | — |
| Reports (`report.read`): list, view run history, download artifacts | ✓ | ✓ | ✓ |
| Reports: generate now (`report.run`) | ✓ | ✓ | — |
| Reports: create/edit/delete recipients & schedules | ✓ | — | — |
| Out-of-band (`bmc.read`): chassis status, sensors, SEL | ✓ | ✓ | ✓ |
| Out-of-band (`bmc.control`): power on, and off/cycle/reset **with another admin's approval** | ✓ | ✓ | — |
| Out-of-band (`bmc.manage`): attach/detach BMC, credential book | ✓ | — | — |
| Drift: view, scan, acknowledge | ✓ | ✓ | — |
| Drift: accept a new baseline | ✓ | — | — |
| Compliance (`compliance.read` / `compliance.scan`): policies, verdicts, score, evidence CSV, scan now | ✓ | ✓ | — |
| Compliance (`compliance.manage`): create, edit, enable or disable a policy | ✓ | — | — |
| Compliance (`compliance.delete`): delete a policy (closes its open violations) | ✓ | — | — |
| Access grants: create; extend or revoke your own | ✓ | ✓ ¹ | — |
| Access grants: extend or revoke anyone's | ✓ | — | — |
| Heartbeats: view | ✓ | ✓ | ✓ |
| Heartbeats: create, edit, pause, rotate token | ✓ | ✓ | — |
| Heartbeats: delete | ✓ | — | — |
| Runbooks: view, preview targets, run, cancel, rerun | ✓ | ✓ ⁴ | — |
| Runbooks: author, edit, delete | ✓ | — | — |
| Runbooks: approve a run (not your own) | ✓ | — | — |
| Alert channels: view | ✓ | ✓ | — |
| Alert channels: manage, test, delivery log; server test alert | ✓ | — | — |
| Tags: create | ✓ | ✓ | — |
| Tags: delete | ✓ | — | — |
| Lookups: create / edit | ✓ | ✓ | — |
| Lookups: delete | ✓ | — | — |
| Racks and elevations: view | ✓ | ✓ | ✓ |
| Racks: create, edit (mounting a server rides on `server.update`) | ✓ | ✓ | — |
| Racks: delete | ✓ | — | — |
| Vault: unlock for your session | ✓ | ✓ | — |
| Vault: initialise, global unlock, change passphrase | ✓ | — | — |
| Settings → Maintenance (status history) | ✓ | — | — |
| Maintenance windows, escalation policies, status pages: view | ✓ | ✓ | ✓ |
| Acknowledge an alert or stop an escalation chain | ✓ | ✓ | — |
| Maintenance windows & escalation policies: create, edit, delete | ✓ | — | — |
| Bulk / fleet actions: tags, health check, monitoring mute/unmute, patch scan (each needs the single-host permission) | ✓ | ✓ | — |
| Bulk maintenance window (booking fleet suppression = `maintenanceWindow:create`) | ✓ | — | — |
| Status pages: create, edit, delete, reveal / rotate token | ✓ | — | — |
| Users, license, checkout, audit log | ✓ | — | — |
| Approve access requests | ✓ | — | — |
| SSH CA: view status, public key and certificates | ✓ | ✓ | ✓ |
| SSH CA: issue a certificate for your own verified key | ✓ | ✓ | ✓ |
| SSH CA: initialise, rotate, retire, set policy, self-test | ✓ | — | — |
| Your own SSH public keys: register, verify, revoke | ✓ | ✓ | ✓ |
| Session recordings: list, search, replay, download | all | own | — |
| Session recordings: delete a recording | ✓ | — | — |
| Command filter: view rules and block events | ✓ | ✓ | ✓ |
| Command filter: create, edit, delete rules | ✓ | — | — |
| Command filter: create a `bypass` rule (break-glass) | ✓ | — | — |

¹ Not root, root-equivalent accounts (uid 0, a privileged group, or any sudoers rule), sudo, or privileged groups
(`sudo`, `wheel`, `admin`, `docker`, `lxd`, `disk`, `root`, `adm`, `shadow`, plus any group a `%group` sudoers rule or
gid 0 makes root-equivalent on that host).
² Ordinary users' crontabs only. Root's crontab, `/etc/crontab`, `/etc/cron.d`, and root-equivalent users need an admin.
³ Not protected units (SSH, networking, D-Bus, Docker, `systemd-*`, targets, mounts).
⁴ Root runs requested by editors, and runbooks marked *requires approval*, wait for a different admin to approve.

Viewers and editors submit access requests for the SSH terminal and password reveal; admins approve or reject with an
expiry window. Several features also need a Pro license — see [Licensing tiers](#-licensing-tiers-licencia).

---

## 📡 Agentless Metrics

Nothing is installed on monitored servers. Each poll:

1. SSHs into the target using the stored (encrypted) credentials
2. Runs a single read-only compound shell command reading from `/proc`, `ps`, `df`, and whatever GPU tools that host already has
3. Parses the output server-side and returns typed JSON
4. The browser polls every 5 seconds while the detail view is open

### GPU vendor support

Detection is per host and per vendor: the probe script checks what exists and runs
only that. A host with no GPU, a tool that is missing, or a tool that errors
produces **no rows and a reason** — never a 0%-utilisation row invented from
nothing.

| Priority | Vendor | Detection | Tools used |
|:--------:|--------|-----------|------------|
| 1 | NVIDIA | `nvidia-smi -L` | `nvidia-smi` (CSV + `-q -d ECC` + `nvlink -s`), `dcgmi` when a host engine already runs |
| 2 | AMD (ROCm) | `rocm-smi` on `PATH` | `rocm-smi --showcsv`, `amd-smi` |
| 3 | AMD (sysfs) | `/sys/class/drm/card*/device/gpu_busy_percent` | kernel `amdgpu` driver — no extra tools |
| 4 | Intel | `intel_gpu_top` / `xpu-smi` on `PATH`, or `/sys/class/drm` | `intel_gpu_top -c 1 -J`, `xpu-smi dump` |
| — | Identity only | `/sys/bus/pci/devices` vendor+device ids | none — a present card you cannot read is still counted, with the reason recorded |

Every vendor normalizes to **utilization %, VRAM used/total (MiB), temperature and
junction temperature, power draw and power limit, P-state and clocks, ECC
correctable/uncorrectable (NVIDIA volatile *and* aggregate, plus row-remap state),
XID codes read from the host kernel log, per-link NVLink state, and the compute
processes on each card** — with `null` rather than 0 wherever the vendor could not
answer. The `source` label on the Prometheus export records which tool produced a
number, which is how you tell "idle" from "this is all that host would report".

Everything is read-only and nothing is installed: the probe excludes every
`nvidia-smi` flag that changes host state (`-am`, `-pm`, `-rac`, `-lgc`, `-pl`,
`-c`, `--reset*`, `--clear-*`), every `dcgmi health/action/diag` subcommand and all
`DCGM_FI_PROF_*` fields (profiling mode has to be enabled on the host), all
`rocm-smi --set*` / `amd-smi set`, and the streaming mode of `intel_gpu_top`. A
capability that needs a host change is left out rather than silently enabled.

### GPU fleet economics and inference endpoints

`GET /api/v1/gpu/report` (and the **GPU fleet** page) joins the inventory you
already keep — `Server.gpuCount`, `Server.gpuType`, `Allocated To` — with sample
history:

- **idle GPUs** — at or below `GPU_IDLE_UTIL_PCT` (5%) for `GPU_IDLE_SUSTAINED_HOURS`
  (6 h) continuously, with an alert on the same rule; a gap in the data reads as
  "unknown", never "idle", so an unmonitored card is never silently reclaimed
- **$/GPU-hour and $/month** from prices **you** enter — RackMap ships no price
  index and never fetches one, so an unpriced type contributes utilisation but no
  dollars, and costs are never understated as $0
- **$/token** from the endpoint's measured throughput
- **right-size this fleet** — how many GPUs carry today's load at
  `GPU_RIGHTSIZING_TARGET_UTIL_PCT`, and what that saves per month

Inference endpoints are polled agentlessly over HTTP: **vLLM** `/metrics`, **Ollama**
`/_/metrics`, **llama.cpp** `/metrics` + `/v1/models`, giving queue depth, KV-cache
utilisation, tokens/sec and time-to-first-token. Probes go through the same SSRF /
timeout / size-cap discipline as alert webhooks, under separate `INFERENCE_OUTBOUND_*`
switches, so monitoring a LAN inference server never widens what a webhook may reach.
Prometheus series and the Grafana panels are documented in
[contrib/README.md](contrib/README.md).

---

## 🔌 API Overview

Every endpoint requires an authenticated Better Auth session cookie or an `Authorization: Bearer sk_…` API key,
except `/health/*`, `/api/auth/*`, `/api/v1/public/config`, and the heartbeat check-in `/api/v1/ping/:token`.
Role notes below are the minimum role; "Pro" marks a license feature. Root actions accept an optional
`X-Sudo-Password` header (never stored) when the stored password is rejected by sudo.

```
# Auth
POST   /api/auth/sign-in/email
POST   /api/auth/sign-out

# Servers
GET    /api/v1/servers                     List + search + paginate (page, limit)
POST   /api/v1/servers                     Create (editor+)
GET    /api/v1/servers/:id                 Detail
PATCH  /api/v1/servers/:id                 Update (editor+)
DELETE /api/v1/servers/:id                 Soft-delete (admin)
POST   /api/v1/servers/:id/restore         Restore a soft-deleted server (admin)
POST   /api/v1/servers/:id/reveal-password Reveal the SSH password (editor+, or an approved request; audited)
GET    /api/v1/servers/:id/status-history  Recent probe results
POST   /api/v1/servers/:id/check           Probe now (editor+)
POST   /api/v1/servers/check-all           Probe every server now (editor+)
GET    /api/v1/servers/:id/metrics         Live SSH metrics (editor+)
POST   /api/v1/servers/:id/auto-discover   Detect and persist CPU, RAM, storage, OS (editor+, Pro)
POST   /api/v1/servers/:id/recalculate-storage   (editor+)
GET|POST /api/v1/servers/:id/auto-update   unattended-upgrades status / enable, disable, remove (editor+; POST is Pro)
POST   /api/v1/servers/:id/ssh-keys/test   Test key login (editor+)
GET    /api/v1/servers/:id/alert-channels  Channels routed to this server (editor+)
POST   /api/v1/servers/:id/test-alert      Queue a test event for those channels (admin)
POST   /api/v1/servers/import              Excel import, with dryRun (editor+)
GET    /api/v1/servers/export.xlsx         Export to Excel
GET    /api/v1/servers/export.json         Export to JSON
WS     /api/v1/servers/:id/ssh             Browser terminal (SSH_ENABLED; admin or approved request)

# OS users & sudoers (editor+; create/update/delete are Pro)
GET    /api/v1/servers/:id/os-users              List accounts, UIDs, shells, groups, sudo privileges
POST   /api/v1/servers/:id/os-users              Create a Linux user
PATCH  /api/v1/servers/:id/os-users/:username    Update shell, home, groups, password, lock state, sudo rules
DELETE /api/v1/servers/:id/os-users/:username    Delete a user (root/SSH safeguards apply)
POST   /api/v1/servers/:id/os-users/sudo         Atomic sudoers update (/etc/sudoers.d/rackmap_*) (admin)
# Granting sudo or a privileged group, or touching a root-equivalent account, requires admin.

# Cron (editor+; saving and run-now are Pro; root, /etc/crontab, /etc/cron.d and root-equivalent users need admin)
GET    /api/v1/servers/:id/cron                  All crontabs + systemd timers on the host
PUT    /api/v1/servers/:id/cron                  Replace one crontab (compare-and-set on its hash)
POST   /api/v1/servers/:id/cron/run              Run one entry now as its user
POST   /api/v1/servers/:id/cron/monitor          Wrap an entry with a heartbeat (Pro)
POST   /api/v1/servers/:id/cron/unmonitor        Remove the heartbeat wrapper (Pro)

# Heartbeats
GET|POST       /api/v1/heartbeats                List (all roles) / create (editor+)
GET    /api/v1/heartbeats/config                 Ping base URL (null until PUBLIC_BASE_URL is set)
GET|PATCH|DELETE /api/v1/heartbeats/:id          Detail, update (editor+), delete (admin)
GET    /api/v1/heartbeats/:id/pings              Recent check-ins
POST   /api/v1/heartbeats/:id/{pause,resume,rotate-token}   (editor+)
GET|POST /api/v1/ping/:token[/start|/fail|/log|/<exit code>]   Check-in (no auth — the token is the credential)

# Runbooks (Pro)
GET|POST       /api/v1/runbooks                  List (editor+) / create (admin)
GET|PATCH|DELETE /api/v1/runbooks/:id            Detail (editor+), update, soft-delete (admin)
POST   /api/v1/runbooks/:id/preview-targets      Resolve the target servers first (editor+)
POST   /api/v1/runbooks/:id/runs                 Start a run (editor+; root runs by editors need approval)
GET    /api/v1/runbook-runs[/:id]                Run history and per-host status
GET    /api/v1/runbook-runs/pending-count        Runs awaiting approval (admin)
GET    /api/v1/runbook-runs/:id/hosts/:serverId/output   Incremental output
POST   /api/v1/runbook-runs/:id/{approve,reject}  (admin, not the requester)
POST   /api/v1/runbook-runs/:id/{cancel,rerun}    (editor+)

# Alert channels (admin; editors can list and view)
GET|POST       /api/v1/alert-channels
POST   /api/v1/alert-channels/test               Test an unsaved configuration
GET|PATCH|DELETE /api/v1/alert-channels/:id
POST   /api/v1/alert-channels/:id/test
GET    /api/v1/alert-channels/:id/deliveries     Delivery log (admin)
GET    /api/v1/alert-events                      Alert events (admin)

# systemd (editor+; actions are Pro; protected units need admin)
GET    /api/v1/servers/:id/systemd/units[/:unit[/logs]]
POST   /api/v1/servers/:id/systemd/units/:unit/action   {action: start|stop|restart|reload|enable|disable}

# Patches
GET    /api/v1/patches[/summary]                     Fleet report (all roles)
POST   /api/v1/patches/scan                          Queue scans (editor+, Pro)
GET    /api/v1/servers/:id/patches
POST   /api/v1/servers/:id/patches/scan              (editor+, Pro)
POST   /api/v1/servers/:id/patches/apply             {mode: security|all} (admin, Pro)

# Containers (container:read to view; container:manage to discover; read-only probe, ungated by license)
GET    /api/v1/containers[/summary|/changes]         Fleet inventory, tiles, change log
POST   /api/v1/containers/scan                       Queue sweeps (editor+)
GET    /api/v1/servers/:id/containers[/changes]
POST   /api/v1/servers/:id/containers/scan           Discover now (editor+, audited)

# Drift (editor+; scans are Pro; accepting a baseline needs admin)
GET    /api/v1/drift/events | /api/v1/drift/summary
POST   /api/v1/drift/events/:id/acknowledge
GET    /api/v1/servers/:id/drift
POST   /api/v1/servers/:id/drift/{scan,baseline}

# Compliance policies (compliance:read to read; :scan to probe; :manage writes policy; :delete is admin)
GET    /api/v1/compliance/policies
POST   /api/v1/compliance/policies                   Closed check kinds only; shell is not expressible (audited)
PUT    /api/v1/compliance/policies/:id               Disabling closes that policy's open violations (audited)
DELETE /api/v1/compliance/policies/:id               Soft delete; stored evidence survives (audited)
GET    /api/v1/compliance/results                    Latest verdict per (policy, host), with evidence
GET    /api/v1/compliance/violations                 ?open=true|false
GET    /api/v1/compliance/score                      pass/(pass+fail) + coverage, per policy and per host
POST   /api/v1/compliance/scan/:serverId             Read-only probe now (audited)
POST   /api/v1/compliance/scan                       Fleet sweep, optionally {serverIds} (audited)
GET    /api/v1/compliance/evidence.csv               The evidence pack: unsupported/unknown are their own rows (audited)
GET    /api/v1/servers/:id/compliance                One host's verdicts, violations and score
POST   /api/v1/servers/:id/compliance/scan           Same probe from the server page (audited)

# Access grants (editor+, Pro; root or privileged targets need admin)
GET    /api/v1/access-grants[/:id]
POST   /api/v1/access-grants/{users,keys}            Temporary account / SSH key
POST   /api/v1/access-grants/:id/{extend,revoke}     Creator or admin

# Status history (admin)
GET    /api/v1/status-history/stats
POST   /api/v1/status-history/prune                  {olderThanDays?, keepNewest?}

# Forecasts (forecast:read on GET; forecast:manage on the recalc action)
GET    /api/v1/forecasts                 Latest projection per server+mount, by urgency, + what this install's retention can support
GET    /api/v1/forecasts/:serverId       One host's per-mount projections and load baseline
POST   /api/v1/forecasts/:serverId/recalculate   Sample over SSH and recompute now (audited; 503 if metrics disabled)

# Scheduled reports (T2-5). Reads report:read; run report:run; manage admin. Mutations, runs and DOWNLOADS audited
GET    /api/v1/reports[/:id]             Definitions (+ /catalog for the kind list)
POST   /api/v1/reports                    Create (admin; recipients are audited)
PATCH  /api/v1/reports/:id                 Update (audited before+after)
DELETE /api/v1/reports/:id                 Delete (run history survives)
GET    /api/v1/reports/runs[?definitionId=]  Run history: status, rows, delivery, recipients snapshot
POST   /api/v1/reports/:id/run             Generate now (never reconfigures recipients)
POST   /api/v1/reports/run                 Ad hoc run from a kind (cannot carry recipients)
GET    /api/v1/reports/runs/:runId/artifacts/:artifactId   Download (audited per fetch)
# Out-of-band management / BMC (bmc:read to read, bmc:manage to wire, bmc:control to power)
GET    /api/v1/servers/:id/bmc             Stored wiring only: no network, no decryption; per-action approval types
PATCH  /api/v1/servers/:id/bmc             Attach/detach address + credential (admin; audits old -> new)
GET    /api/v1/servers/:id/bmc/status      Power state, PSU state, sensor sanity (30/min/user; a failure is a 200 with reachable:false)
GET    /api/v1/servers/:id/bmc/sel         System Event Log, up to 200 entries
POST   /api/v1/servers/:id/bmc/power       on | off | cycle | reset — off/cycle/reset also need another admin's single-use approval
GET    /api/v1/bmc-credentials             List; `hasPassword`, never the secret
POST   /api/v1/bmc-credentials             Create (admin)   |  PATCH|DELETE /api/v1/bmc-credentials/:id
# There is deliberately no reveal endpoint for a BMC password.

# GPU / AI-inference fleet (gpu:read / gpu:manage / gpu:delete)
GET    /api/v1/gpu/report                Inventory x history x price table, incl. right-sizing
GET    /api/v1/gpu/idle                  Per-GPU sustained-idle verdicts and the rule behind them
GET    /api/v1/gpu/utilization.csv       Raw window for Grafana or a spreadsheet
POST   /api/v1/gpu/collect/:serverId     Run the read-only SSH GPU probe now
GET|POST            /api/v1/gpu/endpoints               Inference endpoints (vLLM/Ollama/llama.cpp)
GET|PATCH|DELETE    /api/v1/gpu/endpoints/:id
POST   /api/v1/gpu/endpoints/:id/probe   Probe now (a policy refusal is a 200, not a 500)
GET|PUT             /api/v1/gpu/prices                  Operator-entered $/GPU-hour (empty by default)
DELETE /api/v1/gpu/prices/:id
# Maintenance windows & escalation
GET    /api/v1/maintenance-windows                   List (read)
GET    /api/v1/maintenance-windows/active            Live windows incl. coversEverything
GET    /api/v1/maintenance-windows/:id               Detail with targets + occurrences
GET    /api/v1/maintenance-windows/:id/occurrences   Materialised occurrences
POST   /api/v1/maintenance-windows                   Create (create; audited, 409 on overlap unless ?force)
PATCH  /api/v1/maintenance-windows/:id               Update (update; audited; partial)
DELETE /api/v1/maintenance-windows/:id               Delete (delete; audited)
POST   /api/v1/maintenance-windows/ack               Acknowledge an alert or escalation step
GET    /api/v1/maintenance-windows/acks/list         Acknowledgements
GET    /api/v1/servers/:id/maintenance               Per-host maintenance state (badges)
GET    /api/v1/services/:id/maintenance              Per-service state incl. dependent suppression
GET    /api/v1/escalation-policies[/:id]             List / detail with steps
POST   /api/v1/escalation-policies                   Create (create; audited)
PATCH  /api/v1/escalation-policies/:id               Update steps / targets (update; audited)
DELETE /api/v1/escalation-policies/:id               Delete (delete; audited)
GET    /api/v1/escalation-runs[/:id]                 Open and past runs with steps
POST   /api/v1/escalation-runs/:id/ack               Acknowledge — stops the chain (audited)
POST   /api/v1/escalation-runs/:id/cancel            Cancel (audited)

# Bulk / fleet actions (T2-3). One operation over a selection of hosts; every
# operation demands exactly the permission its single-host equivalent demands,
# checked once before any host is touched. Selections are never empty (an empty
# selection must not mean "every server") and are capped by BULK_MAX_TARGETS.
GET    /api/v1/bulk/actions                  Action menu: labels + whether this role+licence may run each
POST   /api/v1/bulk/preview                  Resolve a selection to hostnames; reports overCap (server:read)
POST   /api/v1/bulk/execute                  Run one operation; returns one result row per host (audited)
#   operations: tag_add · tag_remove (server:update) · check (server:check)
#   monitoring_mute · monitoring_unmute (heartbeat:update) — pause/resume the
#   host's heartbeats · maintenance_window (maintenanceWindow:create) — ONE
#   window over the whole selection, 409 on overlap unless ?force=true ·
#   patch_scan (server:patch + patch_management licence)

# Webhooks (T2-6). Reads webhook:read; writes webhook:manage; rotate/reveal webhook:rotateToken;
# deletes webhook:delete. All admin-tier above editor-read; every mutating call is audited.
GET|POST       /api/v1/webhooks/endpoints               Outbound endpoints (create returns the HMAC secret once)
GET|PATCH|DELETE /api/v1/webhooks/endpoints/:id         Detail (masked URL hint), update, delete
PUT    /api/v1/webhooks/endpoints/:id/quiet-hours        Defer, never drop, deliveries in a span (manage)
POST   /api/v1/webhooks/endpoints/:id/test              One signed test POST, synchronously (manage, 10/5min per user)
POST   /api/v1/webhooks/endpoints/:id/rotate-secret      New HMAC secret, old one dead immediately (rotated once, audited)
GET    /api/v1/webhooks/endpoints/:id/deliveries         Per-endpoint delivery log (read)
GET    /api/v1/webhooks/deliveries                       Recent deliveries across every endpoint (read)
GET|POST       /api/v1/webhooks/sources                  Inbound sources (create returns the ingest token once)
GET|PATCH|DELETE /api/v1/webhooks/sources/:id            Detail, update, delete
POST   /api/v1/webhooks/sources/:id/rotate-token         New ingest token, old one 404s immediately (audited)
POST   /api/v1/webhooks/sources/:id/reveal-token         Show the existing token again (audited as a security event)
GET    /api/v1/webhooks/sources/:id/inbound               Per-source inbound log (read)
GET    /api/v1/webhooks/inbound                          Recent inbound POSTs across every source (read)
PUT    /api/v1/runbooks/:id/webhook-dispatchable          The admin's mark that lets a wired source run THIS runbook (runbook:update)

# Inbound ingest (anonymous; mounted BEFORE API-key auth so a sender's own
# Authorization / X-Api-Key header is payload, not a credential RackMap checks)
POST   /api/v1/events/ingest/:token                       Record, annotate, tag or dispatch. Never 401/403:
                                                        unknown or revoked token -> 404, refused POST -> 400/413/429

# Status pages (authenticated admin UI)
GET    /api/v1/status-pages[/:id]                    List / detail
POST   /api/v1/status-pages                          Create (statusPage; audited)
PATCH  /api/v1/status-pages/:id                      Update (statusPage; audited)
DELETE /api/v1/status-pages/:id                      Delete (statusPage; audited)
POST   /api/v1/status-pages/:id/{rotate-token,reveal-token}   Token handling, always audited
GET    /api/v1/status-pages/:id/view                 Authenticated preview of the public payload

# Public status pages (anonymous, rate limited; token pages 404 without the token)
GET    /api/v1/public/status/:slug                   Uptime, history, SSL, maintenance banners
GET    /api/v1/public/status/:slug/history           History buckets only

# Prometheus (session or API key; viewer is enough)
GET    /api/v1/metrics                                Exporter
GET    /api/v1/prometheus/sd                          http_sd_configs targets

# Logs & ATOP forensics (editor+; ATOP history is Pro)
POST   /api/v1/servers/:id/logs                  Query journalctl/syslog by priority and unit
GET    /api/v1/servers/:id/atop/dates            List historical ATOP activity dates
POST   /api/v1/servers/:id/atop/snapshots        Query ATOP interval snapshots
POST   /api/v1/servers/:id/atop/interval-processes   Processes in one interval
POST   /api/v1/servers/:id/atop/top-processes    Top CPU/memory/disk processes per interval

# Services (same permission model as servers)
GET|POST       /api/v1/services
GET|PATCH|DELETE /api/v1/services/:id
POST   /api/v1/services/:id/{restore,reveal-password,check}
POST   /api/v1/services/check-all
POST   /api/v1/services/import  ·  GET /api/v1/services/export.{xlsx,json}

# SSL certificates
GET    /api/v1/ssl
POST   /api/v1/ssl                        Add a domain (editor+)
PATCH  /api/v1/ssl/:id                    (editor+)
DELETE /api/v1/ssl/:id                    (admin)
POST   /api/v1/ssl/:id/restore            (admin)
POST   /api/v1/ssl/scan | /api/v1/ssl/:id/scan   Scan now (editor+)

# SSH keys and host keys
GET|POST /api/v1/ssh-keys                 Custom private keys tried before password auth (editor+)
DELETE /api/v1/ssh-keys/:id               (admin)
POST   /api/v1/ssh-keys/test-server/:serverId   (editor+)
GET    /api/v1/ssh-host-keys              Review pinned host keys (editor+); ?serverId= / ?fingerprint=
DELETE /api/v1/ssh-host-keys/:id          Forget a pin so the next connection re-pins (admin, audited)

# SSH certificate authority (OpenSSH user CA — ssh-keygen only, no agent on the host)
GET    /api/v1/ssh-ca                     Status + public key (sshCa.read)
POST   /api/v1/ssh-ca                     Initialise the CA (sshCa.manage)
POST   /api/v1/ssh-ca/rotate              New CA key (sshCa.manage)
POST   /api/v1/ssh-ca/:id/retire          Stop issuing from a CA (sshCa.manage)
PUT    /api/v1/ssh-ca/:id/policy          Principals, extensions, TTL cap (sshCa.manage)
POST   /api/v1/ssh-ca/:id/selftest        Round-trip the CA through ssh-keygen (sshCa.manage)
GET    /api/v1/ssh-ca/certificates        Issued certificates (sshCa.read; non-managers see their own)
GET    /api/v1/ssh-ca/certificates/:id    Detail with parsed validity (sshCa.read)
GET|POST /api/v1/ssh-ca/me                Your registered public keys (sshCredential.manage)
DELETE /api/v1/ssh-ca/me/:id              Revoke one of your keys (sshCredential.manage)
POST   /api/v1/ssh-ca/me/challenge        Proof-of-possession challenge (sshCredential.manage)
POST   /api/v1/ssh-ca/me/verify           Complete proof of possession (sshCredential.manage)
POST   /api/v1/ssh-ca/me/certificate/preview  Show what would be issued, sign nothing (sshCa.sign)
POST   /api/v1/ssh-ca/me/certificate      Mint a certificate (sshCa.sign, audited)

# Recorded terminal sessions (reads and downloads are audited)
GET    /api/v1/ssh-sessions              List (sshSession.read)
GET    /api/v1/ssh-sessions/search       Search transcripts (sshSession.search)
GET    /api/v1/ssh-sessions/live/active  Who is on a host right now (sshSession.read)
GET    /api/v1/ssh-sessions/:id          Metadata + command verdicts + transcript (sshSession.read)
GET    /api/v1/ssh-sessions/:id/events   Recorded events (sshSession.read)
GET    /api/v1/ssh-sessions/:id/cast     Download the .cast (sshSession.download)
DELETE /api/v1/ssh-sessions/:id          Delete a recording (sshSession.manage, audited)

# Command filter (a deny-list, not a sandbox)
GET    /api/v1/ssh-command-filter         Rules + counts (commandFilter.read)
POST   /api/v1/ssh-command-filter         Create (commandFilter.manage; a bypass rule needs commandFilter.bypass)
PUT    /api/v1/ssh-command-filter/:id     Update (commandFilter.manage)
DELETE /api/v1/ssh-command-filter/:id     Delete (commandFilter.manage)
GET    /api/v1/ssh-command-filter/events  Block events (commandFilter.read)

# Credential vault
GET    /api/v1/vault/status
POST   /api/v1/vault/unlock | /api/v1/vault/lock          Your session (unlock: editor+)
POST   /api/v1/vault/{init,unlock-global,lock-global,reset}   (admin)

# Lookup tables — :type is cloud-providers, gpu-types, allocated-to, locations, server-types, network-types
GET    /api/v1/lookups/:type              (all roles)
POST   /api/v1/lookups/:type              (editor+)
PATCH  /api/v1/lookups/:type/:id          (editor+)
DELETE /api/v1/lookups/:type/:id          (admin)

# Tags
GET    /api/v1/tags  ·  POST /api/v1/tags (editor+)  ·  DELETE /api/v1/tags/:id (admin)

# Racks (DCIM-lite)
GET|POST       /api/v1/racks                List + capacity (all roles) / create (rack.create, editor+)
GET|PATCH|DELETE /api/v1/racks/:id          Detail (all roles), update (editor+), delete (admin); audited
GET    /api/v1/racks/:id/elevation          Read-only U map, per face, top-down
# Server placement fields (server.update): rackId, rackUnitStart, rackSize, rackFace — validated
# for fit, location match and face-aware overlap; import/export carry RACK / RACK_UNIT_START /
# RACK_SIZE_U / RACK_FACE.

# Users (admin) — listing and creation go through Better Auth's admin API
PATCH  /api/v1/users/:id
POST   /api/v1/users/:id/set-password
POST   /api/v1/users/:id/ban
POST   /api/v1/users/:id/unban
PATCH  /api/v1/users/:id/role
DELETE /api/v1/users/:id

# Access requests
POST   /api/v1/access-requests
GET    /api/v1/access-requests            Admin: all; others: their own
GET    /api/v1/access-requests/check      Does the caller hold an approval for a server/service?
GET    /api/v1/access-requests/pending-count   (admin)
PATCH  /api/v1/access-requests/:id        Approve or reject (admin)
DELETE /api/v1/access-requests/:id        (admin)

# API keys, saved views, current user
GET|POST /api/v1/api-keys  ·  DELETE /api/v1/api-keys/:id
GET|POST /api/v1/views  ·  PATCH|DELETE /api/v1/views/:id
GET    /api/v1/me  ·  GET|PATCH /api/v1/me/preferences

# License & checkout
GET    /api/v1/license
POST   /api/v1/license/{activate,deactivate}     (admin)
GET    /api/v1/checkout/plans
POST   /api/v1/checkout/session                  (admin)
POST   /api/v1/checkout/complete                 (admin; 501 unless BILLING_MODE=simulated)
GET    /api/v1/checkout/orders[/:id]

# Audit
GET    /api/v1/audit                  Paginated audit log (admin, cursor-based)

# Health
GET    /health/live                   {"status":"ok"} while the process is up
GET    /health/ready                  Database check (503 when unreachable) + backup status
```

---

## 🚀 Deployment

### Docker Compose (recommended)

1. **Prepare the environment.** `make setup` writes a `.env` with fresh secrets and stops there, so you can edit it
   before the first start. (`make up` does the same thing and then starts, which is fine if the defaults suit you.)
   `POSTGRES_PASSWORD` is required and Compose refuses to start without it. It is embedded in a connection URL, so
   any characters are fine (it is percent-encoded for you); `make setup` uses `openssl rand -hex 24`. For a public deployment also
   set:

   ```ini
   WEB_ORIGIN=https://rackmap.example.com
   PUBLIC_BASE_URL=https://rackmap.example.com   # needed for cron heartbeats
   ```

2. **Pick ports.** The web UI is published on `8080` by default; override with `PORT`. PostgreSQL is published on
   `127.0.0.1:5432`; override with `POSTGRES_HOST_PORT` if the host already runs PostgreSQL.

3. **Start:**

   ```bash
   make doctor   # Docker, compose, .env mode, free ports, WEB_ORIGIN vs PORT
   make up       # builds, starts, waits for health, prints the login
   make ps       # postgres, api and web should be "healthy"
   ```

   The API container runs migrations (`prisma migrate deploy`) and the seed on every start. The seed only acts on an
   empty database.

   For a one-off command in the api image, use `docker compose run --rm api …`, not `exec`: `exec` skips the
   entrypoint, so the process has no `DATABASE_URL`.

4. **Volumes.**

   | Volume | Mounted at | Holds |
   |--------|-----------|-------|
   | `pgdata` | `/var/lib/postgresql` (postgres) | The PostgreSQL 18 data directory |
   | `backups` | `/backups` (api) | Nightly `pg_dump` backups |
   | `sqlite_data` | `/data` (api) | SSH keys, plus the old `inventory.db` on installs upgraded from SQLite. The name is kept so an upgrade does not detach your keys |

   The API runs as the non-root `node` user (uid 1000). A volume first created by a root-run image (before 0.7), or
   files copied into it as root, must be handed over once:

   ```bash
   docker run --rm --user root -v <project>_sqlite_data:/data <api-image> chown -R node:node /data
   ```

   `<project>` is the Compose project name (the directory name by default) and `<api-image>` is the image shown by
   `docker compose images api`.

5. **Reverse proxy (recommended).** Put RackMap behind Nginx, Caddy, or Traefik with TLS termination. The API and
   web UI are already combined behind the web container's Nginx, so one upstream (`PORT`) is enough. Give the SSH
   terminal path WebSocket upgrade headers, and allow long reads: RackMap's own Nginx gives the terminal 24 hours and
   host actions such as patch apply 30 minutes.

**External PostgreSQL.** Set `DOCKER_DATABASE_URL=postgresql://rackmap:<password>@db.example.com:5432/rackmap`. The
bundled `postgres` service still starts and still needs `POSTGRES_PASSWORD`, but the API does not use it.

**Updating.** `git pull && make up`.

> **Rebuilding is mandatory for this release.** The api image now carries an entrypoint that assembles
> `DATABASE_URL` from `POSTGRES_*`; the compose file no longer sets it. An older image run against the new compose
> file gets no database URL at all and will not start. `make up` always passes `--build`; if you drive Compose
> yourself, use `docker compose up -d --build`, not a restart. The web image also carries the Nginx configuration,
> so rebuild both.

### Bare metal / VPS

**Requirements:** Node.js 24, pnpm 10 (`corepack enable pnpm`), PostgreSQL 18, and `postgresql-client-18` if you want
backups.

```bash
# 1. Database
sudo -u postgres psql -c "CREATE ROLE rackmap WITH LOGIN PASSWORD '<strong-password>';"
sudo -u postgres psql -c "CREATE DATABASE rackmap OWNER rackmap;"

# 2. Configuration — the API reads apps/api/.env from its working directory
#    (the root .env is Docker Compose's, and is not read here)
cp apps/api/.env.example apps/api/.env
#    then set at least: NODE_ENV=production, DATABASE_URL, APP_ENCRYPTION_KEY, BETTER_AUTH_SECRET,
#    SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD, WEB_ORIGIN, BETTER_AUTH_URL, PORT
#    and optionally BACKUP_DIR=/backups, SERVE_STATIC_DIR=<repo>/apps/web/dist

# 3. Build, migrate, seed
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @inv/api db:deploy
(cd apps/api && node dist/seed.js)

# 4a. PM2
pm2 start ecosystem.config.cjs

# 4b. or systemd (expects the checkout at /opt/server-inventory; edit User= and paths to suit)
sudo cp server-inventory.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now server-inventory
```

A typical `DATABASE_URL` is `postgresql://rackmap:<password>@127.0.0.1:5432/rackmap?schema=public`. Either serve
`apps/web/dist` with your own web server and proxy `/api/` and `/health/` to the API, or set `SERVE_STATIC_DIR` to
let the API serve it. [MIGRATION.md](MIGRATION.md#option-b-bare-metal--systemd-deployment-host-postgresql-18) has a
full walkthrough, including the PostgreSQL 18 apt repository and an Nginx example.

### Upgrading from 0.8.x (and from SQLite)

1.0.0 has breaking changes. SQLite is gone, `POSTGRES_PASSWORD` is now required, and some permissions and license
checks have moved. Follow the checklist in [MIGRATION.md](MIGRATION.md#upgrading-08x--100) before pulling the new
images. It covers copying an existing SQLite database into PostgreSQL with
`pnpm --filter @inv/api db:migrate:postgres`.

### Backups & restore

With `BACKUP_DIR` set (Compose sets it to `/backups`), the API writes `pg_dump --format=custom` backups named
`rackmap-<timestamp>.dump` on `BACKUP_CRON` (default `0 2 * * *`) and keeps the newest `BACKUP_KEEP` (default 14).
The API image includes the PostgreSQL 18 client. `/health/ready` reports the last backup as `backup.status`
(`ok`, `degraded` with a reason, or `disabled`) without failing readiness.

Restore into the bundled database (stop the API first so nothing writes during the restore):

```bash
docker compose cp api:/backups/rackmap-<timestamp>.dump ./restore.dump
docker compose stop api
docker compose exec -T postgres pg_restore -U rackmap -d rackmap --clean --if-exists --no-owner < restore.dump
docker compose start api
```

Bare metal: `pg_restore -h 127.0.0.1 -U rackmap -d rackmap --clean --if-exists --no-owner rackmap-<timestamp>.dump`.

A backup is only as good as the secrets that decrypt it: keep `APP_ENCRYPTION_KEY` and `VAULT_PASSPHRASE` somewhere
other than the backup volume.

### Multiple replicas

Background jobs (probes, alerts, backups, scans, sweeps) take a lease row in the database before running, so each job
runs on exactly one replica. No configuration is needed; `JOB_LOCK_TTL_MS` controls how quickly another replica takes
over from one that died.

---

## 🤖 Automation & API keys

RackMap is meant to be the source of truth for your fleet, so machine clients are
first-class. Create an **API key** under **Security → API Keys** and use it as a
bearer token:

```bash
curl -H "Authorization: Bearer sk_..." https://rackmap.example.com/api/v1/servers
```

Keys carry a **role ceiling** (`scopeRole`) and an optional expiry. A key can never
exceed the role of whoever created it, and it is capped again at request time
against the owner's *current* role — so demoting or banning a user immediately
demotes their keys. Keys default to `viewer`; mint the least privilege that works.

```bash
# A read-only key that expires in 90 days
curl -X POST https://rackmap.example.com/api/v1/api-keys \
  -H "Content-Type: application/json" \
  -H "Cookie: better-auth.session_token=<your session>" \
  -d '{"name":"ansible","scopeRole":"viewer","expiresInDays":90}'
```

The raw key is returned **once**.

### Ansible dynamic inventory

[`contrib/rackmap-inventory.py`](contrib/rackmap-inventory.py) turns your RackMap
inventory into an Ansible one, so you stop maintaining the fleet in two places:

```bash
export RACKMAP_URL=https://rackmap.example.com
export RACKMAP_API_KEY=sk_...
ansible -i contrib/rackmap-inventory.py gpu -m ping
```

Hosts are grouped by environment, cloud provider, location, server type, owning
team, tag, probe status, and whether they have GPUs. See [contrib/README.md](contrib/README.md).

### Prometheus

`GET /api/v1/metrics` exposes fleet state in the Prometheus text format. RackMap
deliberately does not store a time series of its own — Prometheus does that job
better than an inventory database would. The single exception is GPU sample
history, because idle detection and cost are windowed questions with no answer
from a snapshot; it is pruned on `GPU_SAMPLE_RETENTION_DAYS` so it stays a buffer
rather than becoming a TSDB.

```yaml
scrape_configs:
  - job_name: rackmap
    metrics_path: /api/v1/metrics
    scheme: https
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/rackmap.key
    static_configs:
      - targets: ["rackmap.example.com"]
```

Exports server/service/certificate counts by status, per-host up/down and probe
latency, probe staleness (a rising `rackmap_server_last_probe_age_seconds` means
the scheduler has stopped), GPU counts, days remaining on every tracked
certificate, heartbeats, runbook runs, alert deliveries, pending/security
updates, reboot-required hosts, open drift events, and active access grants.

**Service discovery.** `GET /api/v1/prometheus/sd` returns `http_sd_configs`
targets for every server (default port `PROMETHEUS_SD_DEFAULT_PORT`, 9100 for
node_exporter) with `rackmap_*` labels, filterable by environment, location, tag,
or status. Both endpoints accept a viewer-scoped API key as a Bearer token.
`contrib/prometheus/prometheus.yml` has a ready scrape config and
`contrib/grafana/rackmap-fleet.json` an importable dashboard.

---

## 🧑‍💻 Development

**Prerequisites:** Node.js 24, pnpm 10, and a local PostgreSQL 18.

```bash
pnpm install
cp apps/api/.env.example apps/api/.env   # already set for a local dev database on :5432 and PORT=3001
#   then fill in BETTER_AUTH_SECRET and APP_ENCRYPTION_KEY (generators are in the file)
pnpm --filter @inv/api db:generate
pnpm --filter @inv/api db:deploy   # apply migrations to your dev database
pnpm --filter @inv/api db:seed     # admin + demo accounts (development only)
pnpm dev
#   API → http://localhost:3001   (the Vite dev server proxies /api and /health here)
#   Web → http://localhost:5173
```

| Command | What it does |
|---------|--------------|
| `pnpm dev` | Run API and web in watch mode |
| `pnpm build` | Build every workspace. Run it before `pnpm typecheck`, because it generates the web route tree |
| `pnpm typecheck` | Type-check every workspace |
| `pnpm test` | Run the Vitest suite against PostgreSQL (`TEST_DATABASE_URL`, a database whose name ends in `_test`) |
| `pnpm e2e` | Run Playwright end-to-end tests against a running instance |
| `pnpm e2e:ui` | Playwright in interactive UI mode |
| `pnpm db:studio` | Open Prisma Studio |

See [CONTRIBUTING.md](CONTRIBUTING.md) for the test database, writing migrations, branch naming, commit conventions,
and the PR checklist.

---

## 🧭 Customer Portal (`/portal`)

RackMap ships with a public product portal at `/portal`:

- **Product showcase** — agentless SSH architecture, encrypted credential vault, kernel-level ATOP analysis
- **Interactive mock console** — simulated server fleet, ATOP replay, vault unlock, and remote OS user audit
- **Pricing matrix** — monthly vs. annual toggle across Free, Professional, and Enterprise tiers
- **Self-hosting quickstart** — a copyable `docker-compose.yml` snippet
- **FAQ** — envelope encryption, air-gapped activation, supported Linux distributions

## 💳 Licensing Tiers (Licencia)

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
tier — is argued in [docs/open-core.md](docs/open-core.md). It is a proposal awaiting the
maintainer's decision, not a description of current behaviour.

For what a licence request actually transmits, see
[docs/SECURITY.md — what the Licencia activation request sends](docs/SECURITY.md#3-field-by-field-what-the-licencia-activation-request-actually-sends).

---

## 🔄 CI/CD & Container Images

Two GitHub Actions workflows ship with the repository:

- **[`ci.yml`](.github/workflows/ci.yml)** — on every push to `main` and every PR, against a PostgreSQL 18 service: a
  migration drift check (`prisma migrate diff --exit-code`), build, typecheck, and the full test suite
- **[`docker-publish.yml`](.github/workflows/docker-publish.yml)** — build and publish multi-stage production images

| Trigger | Result |
|---------|--------|
| Push to `main` | Images tagged `latest` and `sha-<commit>` |
| Git tag `v*.*.*` | Images tagged with the semantic version (`1.0.0`, `1.0`) |
| Pull request | Test build of both containers, nothing pushed |
| Manual dispatch | Choose target registries via `push_to_dockerhub` / `push_to_ghcr` |

**Registries**

- **GHCR** — zero configuration via `GITHUB_TOKEN`. Images: `ghcr.io/<owner>/rackmap/api` and `ghcr.io/<owner>/rackmap/web`
- **Docker Hub** — enabled when `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` repository secrets are set

---

## 🤝 Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and please read our
[Code of Conduct](CODE_OF_CONDUCT.md).

- 🐛 [Report a bug](https://github.com/deziss/rackmap/issues/new?template=bug_report.yml)
- 💡 [Request a feature](https://github.com/deziss/rackmap/issues/new?template=feature_request.yml)
- 🔒 [Report a vulnerability](SECURITY.md) — privately, please

---

## 📄 License

RackMap is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**.
See [LICENSE](LICENSE) for the full text.

In short: you may use, modify, and self-host RackMap freely. If you run a modified version as a
network service, you must make your source available to its users under the same license.
