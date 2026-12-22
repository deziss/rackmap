<div align="center">

# RackMap

**Agentless infrastructure inventory, monitoring, automation, and access control — for bare metal, cloud, and everything in between.**

Track every server, service, and certificate you own. Watch live CPU, memory, disk, network, and GPU metrics over plain
SSH. Edit crontabs, run runbooks across the fleet, manage Linux accounts and systemd units, catch configuration drift
and compliance violations, and keep a complete audit trail — **without installing a single agent on a target host.**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/deziss/rackmap?sort=semver)](https://github.com/deziss/rackmap/releases)
[![CI](https://github.com/deziss/rackmap/actions/workflows/ci.yml/badge.svg)](https://github.com/deziss/rackmap/actions/workflows/ci.yml)
[![Docker Publish](https://github.com/deziss/rackmap/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/deziss/rackmap/actions/workflows/docker-publish.yml)
[![GHCR](https://img.shields.io/badge/GHCR-ghcr.io%2Fdeziss%2Frackmap-24292e?logo=github)](https://github.com/deziss/rackmap/pkgs/container/rackmap%2Fapi)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql&logoColor=white)](docs/deployment.md)
[![Self-hosted](https://img.shields.io/badge/deploy-self--hosted-0db7ed?logo=docker&logoColor=white)](#-quick-start)

[Quick Start](#-quick-start) · [Docs](#-documentation) · [Features](docs/features.md) · [User Guide](USER_GUIDE.md) · [Configuration](docs/CONFIGURATION.md) · [Deployment](docs/deployment.md) · [API](docs/api.md) · [Upgrading](MIGRATION.md) · [Contributing](CONTRIBUTING.md)

[![RackMap 60-second demo — dashboard, server inventory and detail page, live SFTP browser, GPU fleet economics, custom cloud-sync provider form, compliance and audit log](docs/screenshots/README-demo.gif)](docs/screenshots/README-demo.webm)

**60-second demo** (it runs 75 s — nothing is skipped): sign in, walk the fleet, open a server,
browse a real host's filesystem over SFTP, price the GPU fleet, wire a custom cloud provider,
read the audit trail. Recorded against a live instance; the [same run as WebM](docs/screenshots/README-demo.webm)
is the crisp one.

![RackMap dashboard — fleet overview with live status, environment split, project allocation, and GPU inventory](docs/screenshots/dashboard.png)

<details open>
<summary><b>How it compares</b> — condensed from <a href="docs/why-rackmap.md#-how-it-compares">the full comparison in docs/why-rackmap.md</a>, which lists sources; ✅ yes, ✅✅ best-in-class here, — absent, "partially" means it exists but thin.</summary>

| | Agentless SSH inventory | Agent-based inventory | Network / PDU DCIM | GPU fleet economics | Governance: SSH CA + session recording | Maintenance windows & escalation | Uptime monitoring | NetBox / upstream sync | Ops actions from inside the tool | Licence & self-host posture |
|---|---|---|---|---|---|---|---|---|---|---|
| **RackMap** | ✅ core | — | ✅ racks, PDUs, ports | ✅ utilisation, idleness, right-sizing | ✅ short-lived certs + recorded, searchable sessions | ✅ | ✅ heartbeats + public status pages | ✅ optional | ✅ terminal, runbooks, SFTP, patching | AGPL-3.0 core, self-host |
| **NetBox** | — | via plugins | ✅✅ the DCIM layer | — | — | — | — | it *is* the upstream | ❌ a data system, not a place you act | Apache-2.0, self-host |
| **Lansweeper** | ✅ | ✅✅ core | — | — | — | — | — | ❌ | ✅ | Proprietary, freemium |
| **Pulseway** | — | ✅✅ core | — | — | — | partially | ✅ | ❌ | ✅ | Proprietary, per-node pricing |
| **JumpServer** | — | — | — | — | ✅✅ PAM is the whole product | — | — | ❌ | ✅✅ terminal is the whole UI | GPLv3, heavier to self-host |
| **Uptime Kuma** | — | — | — | — | — | partially | ✅✅ that is what it is for | ❌ | ❌ | MIT, self-host |

</details>

</div>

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
[enable the SSH terminal](docs/CONFIGURATION.md#browser-ssh-terminal-admin-only), or [set up alert channels](USER_GUIDE.md#alert-channels--notifications).
Every setting is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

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

## 🆕 Since 1.8.0

RackMap 1.8.0 closes the launch gaps with three big additions. **Scheduled
credential rotation** for legacy hosts: a policy per host that either deploys
a freshly generated ed25519 deploy keypair into `authorized_keys` or changes a
vault-backed password on a cron — the new credential is verified with a real
login before the old one is removed after a grace window, everything audited,
and the secret itself never stored. **An OpenAPI 3.1 document** served at
`/api/openapi.json` with a self-hosted reference page at `/api/docs` (zero
third-party assets), generated from the live router so it can't drift. And an
**`ee/` tree**: SSO, SCIM and the MSP tenant console now live in a separately
licensed enterprise package that the AGPL core loads only via a guarded
dynamic import — a free install physically contains zero enterprise code.
Behind the scenes the whole API gained integration tests for the spec, and the
test suite is fully order-independent again.

Details in the [Changelog](CHANGELOG.md).

---

## ✨ What you get

The complete catalogue, with its caveats, is [docs/features.md](docs/features.md). The shape of it:

| | |
|---|---|
| **Inventory** | Servers, services, SSL certificates, tags, lookups, GPU and inference-endpoint topology, DCIM-lite racks with U positions and front/back elevations, Excel and JSON import/export |
| **Monitoring** | TCP probes with history, agentless live CPU / memory / disk / network / per-process metrics, multi-vendor GPU metrics (NVIDIA, AMD, Intel), `journalctl` and ATOP forensics, disk-full forecasts, public status pages |
| **Automation** | Per-host cron editor, cron heartbeats, parameterised runbooks with two-person approval, bulk fleet actions, systemd units, patch scan and apply, drift detection, compliance policies, container inventory, scheduled PDF/CSV reports |
| **Alerting** | Slack, Teams, Discord, PagerDuty, Telegram, email and HMAC-signed webhooks; maintenance windows with escalation chains and quiet hours; inbound ingest; a Prometheus exporter and service discovery |
| **Access** | RBAC with request-and-approve, TOTP, scoped API keys, an envelope-encrypted credential vault, an OpenSSH user CA minting short-lived certificates, a recorded browser terminal, a command deny-list, out-of-band BMC control, scheduled credential rotation for legacy hosts (a fresh ed25519 deploy keypair or vault password on a cron, with a grace window before the old one is removed) |
| **Governance** | An audit log of every mutation, root action and auth event with before/after state; access grants that expire on the host as well as in the database; time-boxed temporary accounts |

RackMap is **Linux over SSH only**. Windows and macOS targets, Kubernetes orchestration, deep DCIM/IPAM,
multi-tenancy and SSO are out of scope — [what RackMap is not](docs/why-rackmap.md#-what-rackmap-is-not)
says so before you spend an evaluation cycle, and [how it compares](docs/why-rackmap.md#-how-it-compares)
covers what Cockpit, Uptime Kuma, NetBox, JumpServer, Lansweeper, Pulseway and Vuls each do better.

---

## 📚 Documentation

| Document | What’s in it |
|----------|--------------|
| **[User Guide](USER_GUIDE.md)** | Day-to-day usage: every page, every feature, roles, troubleshooting |
| **[Feature reference](docs/features.md)** | Every feature with its behaviour notes and caveats, incl. GPU and metrics detail |
| **[Files](docs/files.md)** | The file manager: roots and jails, the version store, archives, transfer commands, backup jobs, one-click hardened SFTP access |
| **[Why RackMap](docs/why-rackmap.md)** | How it compares, what it is not, why no agent, what the licence ping sends |
| **[Configuration](docs/CONFIGURATION.md)** | Every environment variable: which file it goes in, defaults, long-form notes |
| **[Deployment](docs/deployment.md)** | Docker Compose, external PostgreSQL, bare metal / PM2 / systemd, backups, replicas, CI |
| **[Upgrading & migration](MIGRATION.md)** | Breaking changes between versions, SQLite → PostgreSQL, moving to a new server |
| **[API overview](docs/api.md)** | Every REST endpoint group and the role or permission it demands |
| **API reference (served)** | `GET /api/openapi.json` — OpenAPI 3.1 for every route; `GET /api/docs` — self-hosted browsable docs, no CDN |
| **[Roles and permissions](docs/rbac.md)** | The full admin / editor / viewer matrix and the approval flows |
| **[Encryption & vault](docs/encryption.md)** | At-rest encryption, envelope encryption, passphrase change and recovery |
| **[Authentication](docs/auth.md)** | Passkeys, OIDC SSO (Keycloak/Entra/Google/Okta recipes), JIT + group mapping, SCIM 2.0, MFA enforcement, break-glass runbook |
| **[Architecture](docs/architecture.md)** | Monorepo layout, data flows, tech stack |
| **[Webhooks](docs/webhooks.md)** | Inbound and outbound trust model, signing, replay, the runbook mark |
| **[API keys & integrations](docs/integrations.md)** | Scoped keys, Ansible dynamic inventory, Prometheus exporter and SD |
| **[Licensing tiers](docs/licensing.md)** | What each paid tier unlocks, the customer portal, managing a licence |
| **[Integrations kit](contrib/README.md)** | Ansible inventory script, Prometheus scrape config, Grafana dashboard |
| **[Contributing](CONTRIBUTING.md)** | Dev setup, tests, migrations, branch and commit conventions, PR checklist |
| **[Security policy](SECURITY.md)** | Supported versions, CVE commitment, scope, how to report a vulnerability |
| **[Security, telemetry & the licence ping](docs/SECURITY.md)** | Threat model, the no-telemetry claim, activation payload, air-gap activation |
| **[Open-core model](docs/open-core.md)** | **Policy** — how licensed functionality is organised, what each tier gates, and how enterprise code is packaged (`ee/`) |
| **[Changelog](CHANGELOG.md)** | What changed in each release |

---

## ⚙️ Configuration

Everything is environment-driven, and [**docs/CONFIGURATION.md**](docs/CONFIGURATION.md) is the
reference for every variable: defaults, which file each belongs in, and why. `make up`
generates a working `.env`, so you never need to read it to get started.

**Two files, two readers.** Docker Compose reads `.env` in the repository root
([`.env.example`](.env.example)); the API process and the Prisma CLI read `apps/api/.env`
([`apps/api/.env.example`](apps/api/.env.example)) from their working directory. Same variable
names, not interchangeable: a value in the wrong one is silently ignored. Compose forwards
only what `services.api.environment` lists.

The five that matter on a first run:

| Variable | Why |
|----------|-----|
| `POSTGRES_PASSWORD` | **Docker Compose, required.** Any characters; it is percent-encoded into the connection URL |
| `APP_ENCRYPTION_KEY` *or* `APP_ENCRYPTION_PASSPHRASE` | At-rest key for every stored credential (`openssl rand -base64 32`) |
| `BETTER_AUTH_SECRET` | Session-signing secret, min 16 characters (`openssl rand -hex 32`) |
| `WEB_ORIGIN` | The URL you actually browse to. Must match `PORT`, or sign-in returns 403 "Invalid origin" |
| `SEED_ADMIN_PASSWORD` | First admin, created only on an empty database. In production: min 12 characters, no published default |

`SSH_ENABLED` is `false` by default and gates the **interactive browser terminal only** —
metrics, discovery, logs, cron, systemd, patches, drift and runbooks still run commands over
SSH with it off. `make doctor` checks all of this without starting anything.

---

## 🛡️ Security

- **Credentials encrypted at rest** — AES-256-GCM, plus an optional envelope-encryption vault whose master passphrase is never stored in the database ([details](docs/encryption.md))
- **Nothing sent to the client, nothing on the command line** — `passwordEnc` fields are stripped from every response; root scripts upload over stdin and sudo passwords reach only sudo’s stdin
- **SSRF-guarded outbound calls** — webhook and probe targets are resolved, socket-pinned, and refused on private, link-local and metadata ranges; redirects are never followed
- **SSH terminal off by default** — requires `SSH_ENABLED=true` *and* admin (or an approved access request); the WebSocket re-validates session, ban status and RBAC
- **No telemetry** — no hosted control plane, no update check, no phone-home. The complete outbound surface is documented in [docs/SECURITY.md](docs/SECURITY.md)
- **Non-root container** — the API image runs as `node` (uid 1000); CORS is locked to `WEB_ORIGIN`

Roles are admin / editor / viewer with request-and-approve for the terminal, password reveal
and sensitive runbooks — the full matrix is [docs/rbac.md](docs/rbac.md). Found a
vulnerability? Follow [SECURITY.md](SECURITY.md); please do not open a public issue.

---

## 🚀 Deployment

```bash
make doctor   # Docker, ports, .env sanity
make up       # builds, starts, waits for health, prints the login
```

Full documentation: [Docker Compose and volumes, reverse proxy, external PostgreSQL, bare
metal with PM2 or systemd, backups and restore, multiple replicas,
CI](docs/deployment.md). Updating is `git pull && make up` (always rebuilds). Upgrading
across versions, including 0.8.x and the SQLite removal, is [MIGRATION.md](MIGRATION.md).

---

## 🧑‍💻 Development

```bash
pnpm install
cp apps/api/.env.example apps/api/.env   # then set BETTER_AUTH_SECRET and APP_ENCRYPTION_KEY
pnpm --filter @inv/api db:generate && pnpm --filter @inv/api db:deploy && pnpm --filter @inv/api db:seed
pnpm dev            # API → http://localhost:3001, web → http://localhost:5173
```

| Command | What it does |
|---------|--------------|
| `pnpm build` | Build every workspace. Run it **before** `pnpm typecheck` — it generates the web route tree |
| `pnpm typecheck` | Type-check every workspace |
| `pnpm test` | The Vitest suite, against PostgreSQL (`TEST_DATABASE_URL`, a database whose name ends in `_test`) |
| `pnpm e2e` | Playwright end-to-end tests against a running instance |

Node.js 24, pnpm 10, PostgreSQL 18. [CONTRIBUTING.md](CONTRIBUTING.md) covers the dev
database, writing migrations, branch naming, commit conventions and the PR checklist.

---

## 🤝 Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), and please read the
[Code of Conduct](CODE_OF_CONDUCT.md).

- 🐛 [Report a bug](https://github.com/deziss/rackmap/issues/new?template=bug_report.yml)
- 💡 [Request a feature](https://github.com/deziss/rackmap/issues/new?template=feature_request.yml)
- 🔒 [Report a vulnerability](SECURITY.md) — privately, please

## 📄 License

RackMap is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**.
See [LICENSE](LICENSE) for the full text. The `ee/` directory is the sole exception: it
holds Enterprise Edition code under its own commercial licence
([`ee/LICENSE`](ee/LICENSE)) and is not part of the AGPL grant — the open-core tree does
not depend on it, so free installs contain only AGPL source. See
[docs/open-core.md](docs/open-core.md), Appendix A.

In short: you may use, modify, and self-host RackMap freely. If you run a modified version as a
network service, you must make your source available to its users under the same license.
