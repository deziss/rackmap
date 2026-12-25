# RackMap — Configuration Reference

Every RackMap setting is an environment variable. This document is the exhaustive
list — the README keeps only the handful a first run needs. This is the file you
come back to: the defaults, the long-form notes, the migration paths, and the
reasoning.

If you just want RackMap running, you do not need this file: `make up` generates a
`.env` with working values.

- [1. Which file goes where](#1-which-file-goes-where)
- [2. How Docker Compose passes variables through](#2-how-docker-compose-passes-variables-through)
- [3. Every setting](#3-every-setting)

---

## 1. Which file goes where

There are two environment files, they have the same variable names, and they are
read by **different programs**. Putting a value in the wrong one is the single
most common configuration mistake.

| File | Read by | Use it for |
|------|---------|-----------|
| `.env` (repository root) | **Docker Compose**, for `${VAR}` interpolation in `docker-compose.yml` | Every Docker deployment. Start from [`.env.example`](../.env.example), or let `make up` generate it |
| `apps/api/.env` | **The API process and the Prisma CLI**, from their working directory | Bare metal, VPS, and local development. Start from [`apps/api/.env.example`](../apps/api/.env.example) |

The systemd unit (`server-inventory.service`) and the PM2 config
(`ecosystem.config.cjs`) in this repository both run the API from the checkout, so
they both pick up `apps/api/.env`.

In Docker the API container has **no** `apps/api/.env`. Everything it sees is
passed in by Compose from the root `.env`, so a variable Compose does not forward
never reaches it — see [section 2](#2-how-docker-compose-passes-variables-through).

### `.env` beats your shell — the `override: true` gotcha

The top of `apps/api/src/env.ts` loads the file with dotenv's `override` flag on:

```ts
// Load .env with override so shell's empty exported vars don't shadow file values
configDotenv({ override: process.env.NODE_ENV !== "test" });
```

That means **a value in `apps/api/.env` wins over the same variable exported in
your shell**, which is the opposite of the usual dotenv behaviour. This trips
people up in exactly one way:

```bash
export DATABASE_URL="postgresql://…/other_db"
pnpm --filter @inv/api dev      # still uses the DATABASE_URL from apps/api/.env
```

To point a run at something else, edit `apps/api/.env` or delete the line from it.
The one exception is `NODE_ENV=test`, where override is off so the test harness's
`TEST_DATABASE_URL` and friends work as you would expect.

### Secrets hygiene

- `.env` and `apps/api/.env` are gitignored. Only the two `.env.example` files are
  committed. `scripts/setup-env.sh` writes `.env` with `umask 077` and `chmod 600`;
  `make doctor` warns if the mode has drifted.
- `APP_ENCRYPTION_KEY` is the **only** copy of the key that decrypts stored server
  credentials. Back it up somewhere other than the backup volume. Losing it makes
  every stored credential permanently unreadable — there is no recovery path.
- `setup-env.sh` never merges into or overwrites an existing `.env`, for that
  reason: silently rotating the key would orphan your data.

---

## 2. How Docker Compose passes variables through

Compose does not hand the API container your whole `.env`. It builds the
container's environment from the `services.api.environment` list in
`docker-compose.yml`, and nothing else. A variable you set in `.env` that is not
listed there is read by Compose, used for interpolation, and then dropped.

Two styles appear in that list:

```yaml
    environment:
      NODE_ENV: ${NODE_ENV:-production}   # explicit, with a default
      …
      # ── Passed through from .env only when set ────────────────────────────
      # A bare key (no value) forwards the variable if .env or the shell sets
      # it, and otherwise leaves it unset in the container so the default in
      # apps/api/src/env.ts applies. Do not write `${VAR:-}` for these: an
      # empty string fails validation for the numeric and URL variables and the
      # API refuses to start.
      PUBLIC_BASE_URL:
      BACKUP_CRON:
```

The bare-key form matters. `${VAR:-}` resolves to an empty string when `VAR` is
unset, and an empty string is not a valid number or URL — `PUBLIC_BASE_URL=` fails
Zod validation and the API will not boot. A bare key leaves the variable out of the
container entirely, so `apps/api/src/env.ts` applies its own default.

**To make Compose forward a variable it does not currently forward,** add it as a
bare key under `services.api.environment` and set the value in `.env`:

```yaml
      STATUS_MAX_ROWS:
```

### What the entrypoint assembles

`DATABASE_URL` is **not** in that list, and any `DATABASE_URL` you put in the root
`.env` is ignored in Docker. `apps/api/entrypoint.sh` builds it before handing off
to the command:

1. `DOCKER_DATABASE_URL` if set — passed through untouched, so you own the
   encoding of a URL you wrote yourself.
2. Otherwise `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` /
   `POSTGRES_HOST` / `POSTGRES_PORT`, percent-encoded into a URL.
3. Otherwise it exits with an error naming both options.

This used to be done by string interpolation in `docker-compose.yml`. Compose
cannot percent-encode, so a password containing `/`, `?` or `#` produced a corrupt
URL: `/` terminates the authority early, so
`postgresql://user:ab/cd@postgres:5432/db` parses host `user` and port `ab`, and
Prisma reports *"invalid port number in database URL"*. `openssl rand -base64 32`
emits `/` in roughly 70% of draws, so this was easy to hit and hard to diagnose —
PostgreSQL itself never parses the password as a URL, so the database container
stayed green while the API crash-looped.

Two consequences:

- **Any `POSTGRES_PASSWORD` is now safe** — the entrypoint percent-encodes it.
  `make setup` still generates hex, because a URL-safe value is one less thing
  to reason about when reading a connection string by eye.
- **One-off commands must use `docker compose run --rm api …`, not `exec`.**
  `exec` starts a process inside the running container without the entrypoint, so
  it has no `DATABASE_URL`.

### Compose-only variables

These are read by `docker-compose.yml` itself and never reach the API:

| Variable | Default | Description |
|----------|---------|-------------|
| `POSTGRES_BIND` | `127.0.0.1` | Host address the bundled PostgreSQL port is bound to. Keep it on loopback: the API reaches PostgreSQL over the internal network, so publishing it wider only adds exposure |
| `POSTGRES_HOST_PORT` | `5432` | Host port PostgreSQL is published on. Change it if the host already runs its own |
| `PORT` | `8080` | **Host port for the web UI.** Unlike bare metal, this is not the API's port — the API listens on 3001 inside the network |
| `VITE_SECURITY_LOCK` | `false` | Build argument for the web image. `true` disables copy and right-click in the UI |

`TRUST_PROXY` is a third case: Compose sets it to `true` by default
(`${TRUST_PROXY:-true}`), because the bundled nginx terminates in front of the API
and its forwarding headers can be trusted. The API's own default is `false`. Do not
copy `TRUST_PROXY=false` into a Docker `.env` unless you have removed the web
container.

---

## 3. Every setting

Defaults below are the API's built-in defaults from `apps/api/src/env.ts`, with the
Docker Compose value noted where Compose overrides it.

### Database

RackMap requires PostgreSQL 18. SQLite is no longer supported — to move an old
SQLite install over, see [MIGRATION.md](../MIGRATION.md) (`db:migrate:postgres`).

```ini
# Local / bare-metal: the API connects with DATABASE_URL. Percent-encode any
# special characters in the password.
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/server_inventory?schema=public
```

In Docker the bundled `postgres` service always runs, and the API's `DATABASE_URL`
is built from the parts below by `apps/api/entrypoint.sh`. `POSTGRES_PASSWORD` is
**required**: `docker compose up` refuses to start without it. It is embedded in a
URL, but the entrypoint percent-encodes it, so any characters are safe. `make setup` uses `openssl rand -hex 24`.

```ini
POSTGRES_USER=rackmap
POSTGRES_PASSWORD=
POSTGRES_DB=rackmap

# Postgres is published on the host's loopback only. Change the host port if the
# host already runs its own PostgreSQL on 5432.
# POSTGRES_BIND=127.0.0.1
# POSTGRES_HOST_PORT=5432

# Use an external PostgreSQL 18 instead of the bundled one:
# DOCKER_DATABASE_URL=postgresql://rackmap:<password>@db.example.com:5432/rackmap
```

`DOCKER_DATABASE_URL` is used verbatim, so percent-encode its password yourself.
The bundled `postgres` service still starts and still needs `POSTGRES_PASSWORD`,
but the API does not use it.

### Core & web

```ini
PORT=3000
NODE_ENV=development
BETTER_AUTH_URL=http://localhost:5173
WEB_ORIGIN=http://localhost:5173
```

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` (Compose: `8080`) | Bare metal: the port the API listens on. In Compose it is the **host port for the web UI**; the API listens on 3001 inside the network |
| `NODE_ENV` | `development` (Compose: `production`) | `production` enables the seed's password check, skips demo data, and refuses unverified license keys |
| `WEB_ORIGIN` | `http://localhost:5173` (Compose: `http://localhost:8080`) | URL the web app is reached at, used for CORS and auth cookies. It must agree with `PORT`, or sign-in is rejected |
| `BETTER_AUTH_URL` | `http://localhost:5173` (Compose: `http://api:3001`) | Base URL Better Auth uses. Compose sets it; bare metal usually matches `WEB_ORIGIN` |
| `SHUTDOWN_DRAIN_MS` | `750` | How long a graceful shutdown waits after closing the listener so in-flight best-effort writes (audit rows, usage counters, the SSH session row) can land before the pool closes. Keep it well under `docker stop`'s grace period / systemd's `TimeoutStopSec`, or the drain is killed mid-flight anyway |

### Public URL

Externally reachable base URL of this instance. Managed hosts use it for heartbeat
check-ins and alert messages use it for links. In Docker, `BETTER_AUTH_URL` is the
internal `http://api:3001`, so it cannot stand in. **Leave it commented out rather
than empty: an empty value fails validation.**

```ini
# PUBLIC_BASE_URL=https://rackmap.example.com
```

### Origins and proxies

```ini
# Comma-separated list of origins allowed to call the API (CORS + Better Auth origin checks).
# Leave unset and it defaults to WEB_ORIGIN. Set it explicitly when the web app is served from
# a different host/port than WEB_ORIGIN, e.g.
#   TRUSTED_ORIGINS=https://rackmap.example.com,https://rackmap.internal.example.com
#
# A loopback origin covers its aliases: WEB_ORIGIN=http://localhost:8080 also accepts
# http://127.0.0.1:8080, http://[::1]:8080 and http://0.0.0.0:8080, because they are four
# names for the same interface and a browser sends whichever one is in the address bar. This
# expansion applies to loopback only — a LAN IP, a hostname or a domain still has to be listed
# here in full, scheme and port included, or sign-in returns 403 "Invalid origin".
# "*" is an opt-in wildcard that reflects ANY origin back with credentials enabled and disables
# Better Auth origin validation (CSRF). Only for a trusted private network; it warns at boot.
TRUSTED_ORIGINS=

# Trust X-Forwarded-For / X-Real-IP for the client IP (audit log, rate-limit buckets).
# false (default) = the headers are ignored and the real socket address is used. Leave it
# false whenever the API is directly reachable: otherwise any client can forge its own
# audit-log IP and mint an unlimited rate-limit bucket by rotating the header.
# Set true ONLY when a reverse proxy you control sits in front and overwrites the header.
# The bundled docker-compose.yml puts nginx in front of the API, so a standard Docker
# deployment wants TRUST_PROXY=true — and Compose already defaults it to true.
TRUST_PROXY=false

# CIDRs of the proxies in front of RackMap (comma-separated, any order). Only
# consulted when TRUST_PROXY=true. There is NO default: empty means "single hop,
# the proxy immediately in front", and the right-most X-Forwarded-For entry is
# taken as the client. That is correct for the bundled nginx and for any
# single-proxy setup, and it is deliberately not pre-populated with loopback or
# RFC1918 — those ranges are where an attacker standing on your LAN would have
# to be, so trusting them by default would hand the header to them.
#
# Set this explicitly when there is more than one hop (CDN with public egress,
# an ingress in front of nginx, a corporate LB). List every hop, or the hop that
# is not listed becomes the recorded client and everyone behind it shares one
# rate-limit bucket. Example for Cloudflare in front of nginx:
#   TRUSTED_PROXY_CIDRS=172.64.0.0/13,173.245.48.0/20,10.0.0.0/8
TRUSTED_PROXY_CIDRS=
```

### Authentication & rate limiting

```ini
AUTH_RATE_LIMIT_ENABLED=true
AUTH_RATE_LIMIT_MAX=200
AUTH_RATE_LIMIT_WINDOW=60

# Sign-in, per client IP. Generous so an office behind one NAT is not locked out.
AUTH_LOGIN_RATE_LIMIT_MAX=60
AUTH_LOGIN_RATE_LIMIT_WINDOW=60

# Sign-in, per ACCOUNT (email), whatever the source address. This is what bounds
# password guessing against one user. Window in seconds.
AUTH_LOGIN_ACCOUNT_RATE_LIMIT_MAX=10
AUTH_LOGIN_ACCOUNT_RATE_LIMIT_WINDOW=60

# Allow visitors to create their own account (assigned the "viewer" role).
# false (default) = signup endpoint disabled; an admin invites/creates users instead.
ALLOW_SELF_SIGNUP=false
```

### Enterprise authentication (passkeys, SSO, SCIM, MFA)

Everything here is **off by default** — with these unset, RackMap behaves exactly as
it did before enterprise auth existed. These values seed the policy row on first use;
after that, **Admin → Authentication** edits the row and the page shows which fields
these variables keep pinned. IdP sign-in, SSO enforcement, JIT, group mapping, SCIM
and MFA enforcement additionally require the licence tier named in
[docs/auth.md](auth.md#licence-gates); passkeys are free and always on.

```ini
# Policy defaults (the admin page is the source of truth afterwards).
AUTH_OIDC_ENABLED=false
AUTH_SSO_ENFORCED=false
AUTH_JIT_PROVISIONING=false
AUTH_JIT_REQUIRE_APPROVAL=true
AUTH_DEFAULT_JIT_ROLE=viewer
AUTH_GROUP_MAPPING_ENABLED=false
AUTH_SCIM_ENABLED=false
AUTH_MFA_REQUIRED=false
AUTH_MFA_GRACE_DAYS=14

# Comma-separated. UNSET/empty = any domain may still use a password
# (pre-enterprise behaviour). Set it before turning on SSO enforcement.
# AUTH_ALLOWED_EMAIL_DOMAINS=corp.example.com

# One email exempt from SSO + MFA enforcement. Last-resort door: read fresh on
# every sign-in, so setting it and restarting the API recovers a lockout with no
# DB access. Unset it again once the IdP is healthy.
# AUTH_BREAK_GLASS_USER=you@corp.example.com

# Passkey rpId/name. Set AUTH_WEBAUTHN_RP_ID when a CDN or several hostnames
# front the instance; otherwise the request origin's host is used.
# AUTH_WEBAUTHN_RP_ID=rackmap.example.com
AUTH_WEBAUTHN_RP_NAME=RackMap

# Outbound policy for IdP traffic (discovery, JWKS, token exchange). Default is
# closed: an admin-typed issuer reaching 169.254.169.254 is an SSRF that steals
# cloud credentials. A private/self-hosted IdP is an explicit opt-in.
AUTH_IDP_OUTBOUND_ALLOW_PRIVATE=false
AUTH_IDP_OUTBOUND_ALLOW_HTTP=false
# AUTH_IDP_OUTBOUND_ALLOWLIST=idp.internal.example.com
AUTH_IDP_TIMEOUT_MS=5000
```

The OIDC redirect URI to register at the IdP is
`https://<your-rackmap-origin>/api/v1/public/sso/callback`, and SCIM lives at
`https://<your-rackmap-origin>/scim/v2` — the SCIM base URL must therefore be
reachable by the IdP without an `/api/v1` rewrite. Per-IdP recipes (Keycloak, Entra
ID, Google Workspace, Okta), the break-glass runbook and SCIM curl examples are in
[docs/auth.md](auth.md).

### Encryption & passphrases

**Tier 1 — database at-rest encryption.** Accepts either a 32-byte base64 key
(`openssl rand -base64 32`) **or** any human-readable passphrase (minimum 8
characters).

```ini
APP_ENCRYPTION_KEY=
# Alternatively, specify a passphrase directly:
# APP_ENCRYPTION_PASSPHRASE=MySuperSecretAppPassphrase123!
```

**Tier 2 — zero-knowledge credential vault.** Master vault passphrase (minimum 8
characters), optional in `.env`:

- If **set**: the server auto-initializes and unlocks the vault at startup,
  enabling background auto-discovery and SSH jobs.
- If **unset**: unlocked interactively per session in the web UI via the Credential
  Vault dialog (auto-locks after 30 minutes).

```ini
VAULT_PASSPHRASE=

# Min 16 chars — generate: openssl rand -hex 32
BETTER_AUTH_SECRET=
```

`BETTER_AUTH_SECRET` never enters a URL, so base64 would also be safe here — hex is
recommended anyway so that there is one generator idiom to copy, and it is what
`scripts/setup-env.sh` writes.

### Scheduler & status history

```ini
SCHEDULER_ENABLED=true
PING_INTERVAL_MS=60000
PING_TIMEOUT_MS=3000
PING_CONCURRENCY=10
STATUS_RETENTION_DAYS=30

# Probe history is sampled: one row per status change, otherwise one per interval
# (0 = store every probe). STATUS_MAX_ROWS caps the table (0 = no cap).
STATUS_SAMPLE_INTERVAL_MS=900000
STATUS_MAX_ROWS=10000
STATUS_FLIP_THRESHOLD=2
```

### Distributed job locking (multi-replica deployments)

The background loops (ping sweep, metrics alerts, nightly backup) take a lease row
in the database before running, so only one replica runs each job per tick. Run
more than one API instance without this and every server is probed twice, every
alert fires twice, and two replicas dump the database at the same time.

`JOB_LOCK_TTL_MS` is the TTL of that lease in milliseconds. It is renewed every
TTL/3 while a job is running, so it only really expires when the holding process
dies — at which point another replica picks the job up at most this long
afterwards. No setting is needed to run a single instance; the lease is simply
always won by that one process.

```ini
JOB_LOCK_TTL_MS=120000
```

### Notifications (optional)

```ini
NOTIFY_WEBHOOK_URL=
NOTIFY_TELEGRAM_BOT_TOKEN=
NOTIFY_TELEGRAM_CHAT_ID=

SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
SMTP_FROM=rackmap@example.com
```

### Live metrics & alert thresholds

```ini
METRICS_ENABLED=true
METRICS_SSH_TIMEOUT_MS=10000

METRICS_ALERT_ENABLED=true
METRICS_ALERT_INTERVAL_MS=300000
ALERT_THRESHOLD_CPU=90
ALERT_THRESHOLD_RAM=95
ALERT_THRESHOLD_DISK=90
```

### GPU / AI-inference fleet mode

GPU utilisation, ECC, XID and NVLink state are read **agentless**: one fixed,
read-only shell script over the same SSH path as the live metrics, which runs
whatever vendor tools already exist on the host. Nothing is installed, nothing is
enabled, and RackMap never opens a shell string built from host data — the script
is a constant with no interpolation.

The one thing RackMap stores here is GPU sample history, because "under 5% for six
hours" and "what did this fleet cost" have no answer from a snapshot.
`GPU_SAMPLE_RETENTION_DAYS` is what keeps that from becoming the TSDB the project
avoids, and it must cover `GPU_IDLE_SUSTAINED_HOURS` with margin (the idle rule
also refuses to guess when less than half the window has samples).

```ini
GPU_COLLECT_ENABLED=true
GPU_SSH_TIMEOUT_MS=12000
GPU_SAMPLE_INTERVAL_MS=300000
# "gpu" only probes hosts the inventory says have GPUs; "all" probes every server,
# so a newly added card is found without an inventory edit.
GPU_SAMPLE_TARGETS=gpu
GPU_SAMPLE_RETENTION_DAYS=14

# The idle rule: at or below this percent for this many consecutive hours.
GPU_IDLE_UTIL_PCT=5
GPU_IDLE_SUSTAINED_HOURS=6
GPU_IDLE_ALERT_ENABLED=true
# Right-sizing: the utilisation a shrunk fleet should be able to carry.
GPU_RIGHTSIZING_TARGET_UTIL_PCT=70
# Currency label only — every dollar figure is unitless maths.
GPU_PRICE_CURRENCY=USD
```

Prices are **operator-entered and empty by default**. RackMap ships no price index
and never fetches one (no phone-home), so an unpriced GPU type contributes its
utilisation but no money; dollar figures stay `null` rather than reporting a
fleet as free. Set them under **GPU fleet → Price table** or `PUT /api/v1/gpu/prices`,
matched against `GpuType` names case-insensitively.

#### Inference endpoint probing

vLLM (`/metrics`), Ollama (`/_/metrics`) and llama.cpp (`/metrics`, `/v1/models`)
are polled for queue depth, KV-cache utilisation, tokens/sec and
time-to-first-token. Probes go through the same outbound-HTTP policy as alert
webhooks — the same address classes, the same DNS-rebinding pin, the same response
cap and no redirect following — but have their **own** switches, so allowing a
private inference server does not widen what a webhook may reach:

```ini
INFERENCE_ENABLED=true
INFERENCE_PROBE_INTERVAL_MS=60000
INFERENCE_PROBE_TIMEOUT_MS=5000
# A busy vLLM serves MBs of metrics; only a prefix is parsed.
INFERENCE_MAX_RESPONSE_BYTES=1048576
INFERENCE_SAMPLE_RETENTION_DAYS=14
# Defaults differ from ALERT_OUTBOUND_* on purpose: vLLM and Ollama are plain
# http on a LAN address almost always, and the URL is typed in by the operator
# exactly like a server IP.
INFERENCE_OUTBOUND_ALLOW_PRIVATE=true
INFERENCE_OUTBOUND_ALLOW_HTTP=true
INFERENCE_OUTBOUND_ALLOWLIST=
```

Always refused regardless of these settings: link-local, cloud-metadata, multicast
and reserved addresses; a checked address that differs from the pinned one;
redirects; and bodies larger than `INFERENCE_MAX_RESPONSE_BYTES`. A refused probe
is stored as `lastStatus=blocked` with a `policyMessage` naming the variable to
change — it is not an outage and not a 500.

### Forecasting — disk-full projection and load baseline

RackMap predicts from history it already stores, with plain maths: a
least-squares slope, MAD-based outlier rejection, and a confidence band. No ML,
no new dependencies, no external service.

Before you set the windows below, understand what a **default install actually
retains**, because that — not `FORECAST_MAX_HORIZON_DAYS` — is what limits a
prediction:

| History | Default retention | Contains disk? | Contains load? |
| --- | --- | --- | --- |
| `StatusCheck` (uptime scheduler) | `STATUS_RETENTION_DAYS=30` **and** `STATUS_MAX_ROWS=10000` rows total, whichever bites first; probed every `PING_INTERVAL_MS=60000` but stored at most once per `STATUS_SAMPLE_INTERVAL_MS=900000` | no — status + latency only | no |
| `GpuMetricSample` | `GPU_SAMPLE_RETENTION_DAYS=14` | no | no |
| `InferenceSample` | `INFERENCE_SAMPLE_RETENTION_DAYS=14` | no | no |
| Live metrics / atop CPU+disk | **not stored at all** before this feature — read, compared to thresholds, discarded | — | — |

So a default install held **zero** disk and **zero** load history, and `atop` is
read live and not required to be installed. This feature therefore stores those
two series itself, in `DiskMetricSample` and `LoadMetricSample`, with its own
retention:

- **Disk projection horizon: up to ~14 days of observed history**, matching
  `FORECAST_SAMPLE_RETENTION_DAYS=14`. A projection further out than the data
  span is still shown, but with the `limitation` sentence attached — a forecast
  built on 7 days of samples is not a 90-day forecast and must not look like
  one. On an install younger than `FORECAST_MIN_HISTORY_DAYS` you get
  `insufficient_data` / a `limitation` naming the minimum verbatim — e.g. *"needs
  ≥14 days of history for a 365-day outlook; this host has 4.2 and this install
  retains 14"* — never an invented number. Below `FORECAST_MIN_SPAN_DAYS` the text
  is *"needs ≥3 days of history; 1.2 available (5 samples)"*.
- **Load baseline window: 14 days** (`FORECAST_BASELINE_DAYS=14`), which is what
  the roadmap's "CPU baselines over 14 days" means and the ceiling this retention
  can support. It is **not** seasonality-aware: the baseline is typical-vs-current
  with a robust z-score, so a host that legitimately compiles every night at 02:00
  will be flagged then. The UI says so rather than letting the flag look smarter
  than it is.

The samples are captured by **piggybacking on the existing metrics alert
sweep** — the `df` and `loadavg` readings already arrive there and were being
thrown away, so storing them costs no extra SSH round-trip.

```ini
# The source series.
FORECAST_SAMPLE_ENABLED=true
# Thinning only: the sweep may run every 60s; one row per mount per minute for
# 200 hosts is ~60M rows/day. 15 min => ~3.4k rows per mount over the window.
FORECAST_SAMPLE_INTERVAL_MS=900000
FORECAST_SAMPLE_RETENTION_DAYS=14
FORECAST_MAX_ROWS=500000
FORECAST_DISK_EXCLUDE_PREFIXES=/snap,/boot/efi,/var/lib/containers

# The recompute + alert sweep.
FORECAST_INTERVAL_MS=3600000
FORECAST_ALERT_ENABLED=true

# When a number is allowed to be produced at all.
FORECAST_MIN_SAMPLES=8
FORECAST_MIN_SPAN_DAYS=3
FORECAST_MIN_HISTORY_DAYS=14

# The maths.
FORECAST_FLAT_EPSILON_PCT_PER_DAY=0.01
FORECAST_MAD_SIGMA=3.5
FORECAST_BAND_SIGMA=2
FORECAST_FULL_PCT=95
FORECAST_MAX_HORIZON_DAYS=365
FORECAST_ALERT_DAYS=14

# Abnormal load (per-core, robust z-score).
FORECAST_LOAD_Z_THRESHOLD=4
FORECAST_LOAD_MIN_SAMPLES=12
FORECAST_LOAD_MIN_SPREAD=0.25
FORECAST_LOAD_MAX_AGE_HOURS=6
FORECAST_BASELINE_DAYS=14
```

**`FORECAST_SAMPLE_ENABLED` depends on `METRICS_ALERT_ENABLED`.** If metrics
alerting is off, no sweep runs, the series stops growing, and forecasts decay
into `insufficient_data`. That combination is logged at boot and reported as
`sampleSourceActive: false` by `GET /api/v1/forecasts`, and the Forecasts page
shows a named cause instead of an empty table. A private sampler of the
forecast's own was rejected: it would double the fleet's SSH load purely to feed
a prediction.

**`FORECAST_FULL_PCT=95`, not 100** — ext4 reserves about 5% for root, so a
volume at 95% is functionally full for the services writing to it.

Outcomes are deliberately distinct, and `insufficient_data`, `flat`,
`not_filling` and `uncertain` are **not** "no risk" — a disk that was cleaned
yesterday and a disk with two days of samples both refuse to yield a number, for
opposite reasons, and the UI says which:

| `outcome` | Meaning |
| --- | --- |
| `projection` | Robust slope is positive and significant → `daysRemaining` plus a band |
| `flat` | Slope inside `FORECAST_FLAT_EPSILON_PCT_PER_DAY` |
| `not_filling` | Slope is negative (usage is shrinking) |
| `uncertain` | Slope positive but the band is too wide to act on, or the recent regime disagrees with the whole-window fit |
| `insufficient_data` | Too few samples / too short a span; names the required minimum |

Forecast risks reach the normal alert pipeline as the `forecast_risk` event
type with a per-mount dedup key, so "disk fills in 6 days" fires once, is
delivered through your existing channels, is **suppressed inside a maintenance
window** like any other alert, and auto-resolves when the projection moves out
of range or the volume is cleaned.

Endpoints: `GET /api/v1/forecasts` (`forecast.read`),
`GET /api/v1/forecasts/:serverId` (`forecast.read`), and
`POST /api/v1/forecasts/:serverId/recalculate` (`forecast:manage`, audited as
`forecast.recalculate` — it performs an on-demand SSH round-trip, so it is not a
read permission).

### Scheduled reports (T2-5)

Four report kinds (asset inventory, patch/compliance status, SSL expiry, access
review) rendered to CSV and/or PDF on a cron and emailed through the **same SMTP
settings as the alert e-mail channel**: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
`SMTP_PASS`, `SMTP_FROM` (see Notifications above). If `SMTP_HOST` is unset,
report *building* still works and artifacts stay downloadable — but any
definition WITH recipients records its runs as `deliveryStatus: failed` with
that reason. Sends are never silently dropped.

**A report is an egress of infrastructure data.** What a report contains:

- **Asset inventory / patch status**: hostnames, IP addresses, environment,
  location, tags, OS/CPU/RAM, patch counts.
- **SSL expiry**: domains, expiry dates, linked server/service, team.
- **Access review**: which person holds access to which host, the reason, the
  expiry, the approver, and public SSH key fingerprints. It deliberately does
  **not** contain host account names, IP addresses, or anything from the vault.

No report ever contains credentials, passwords, vault material or private keys.

With recipients configured, that content leaves the box over whatever SMTP relay
you pointed at — over TLS/STARTTLS only if your relay uses it; a plaintext SMTP
relay carries the attachment in plaintext. Treat recipient lists as data-sharing
decisions: editing them is admin-only, audited with the before/after addresses,
and every artifact download is audited too.

| Variable | Default | Meaning |
| --- | --- | --- |
| `REPORT_ENABLED` | `true` | Master switch. `false` disarms every schedule and the retention pass without deleting definitions — a way to halt e-mailing without re-approving recipients. |
| `REPORT_DIR` | unset | Where artifacts are written. Unset or inside the app directory falls back to `$BACKUP_DIR/rackmap-reports`, then `<os tmpdir>/rackmap-reports` (an artifact must never live in a git checkout). Directories are `0700`, files `0600`. |
| `REPORT_RETENTION_DAYS` | `90` | How long generated files stay on disk. Run history (rows, recipients, statuses) is kept permanently; only the bytes expire. 0 days is rejected; minimum 1. |
| `REPORT_MAX_ROWS` | `20000` | Row cap per run. When hit, the artifact states “truncated at 20000 rows” — honestly incomplete beats OOM or a rejected 40 MB attachment. |
| `REPORT_RECONCILE_INTERVAL_MS` | `60000` | How often the scheduler re-reads definitions and re-arms croners. A schedule edit takes effect within one interval (plus the fixed 5s boot delay). |

Scheduling semantics: schedules are 5-field crontab in the definition's IANA
timezone. Croner 11 DST behaviour (tested): a fixed time that falls inside a
spring-forward gap fires at the first valid instant; the repeated hour on
fall-back fires once. Missed fires (box was off) are not back-filled — use
"Generate now".

Permissions: `report.read` (list/view/download — readers can already see the
data in the UI), `report.run` (generate now; editor and admin),
`report.create/update/delete` (admin only, because recipients are an egress
decision). Every change, run and download is audited
(`report.create/update/delete/run/download/retention`).

### Alert channels

Deliveries go through a database outbox and are retried with backoff. Outbound
request policy: link-local and cloud-metadata addresses are always refused; private
ranges and plain `http` are refused unless enabled here or the host/CIDR is on the
comma-separated allowlist.

```ini
ALERT_DISPATCH_ENABLED=true
ALERT_DISPATCH_INTERVAL_MS=5000
ALERT_OUTBOUND_TIMEOUT_MS=10000
ALERT_OUTBOUND_ALLOW_PRIVATE=false
ALERT_OUTBOUND_ALLOW_HTTP=false
ALERT_OUTBOUND_ALLOWLIST=
ALERT_DELIVERY_RETENTION_DAYS=30
# Events older than this (ms) are marked expired instead of being sent late.
ALERT_MAX_EVENT_AGE_MS=21600000
```

### Maintenance windows, escalation and quiet hours

A window suppresses **alert delivery only**. Probes keep running and the downtime
keeps being stored — it is labelled `maintenance` (or `dependent_host`) in status
history, never dropped. Windows are one-off or recurring (croner expressions in a
per-window IANA timezone); the sweeper materialises upcoming occurrences.
Quiet hours **defer** a delivery (the outbox row is rescheduled to the next awake
instant) rather than dropping it, and `ALERT_MAX_EVENT_AGE_MS` still bounds the
wait. An `escalation` event is exempt from *window* suppression — a chain someone
wrote on purpose is not silently muted — but a channel's quiet hours still defer it.

```ini
MAINTENANCE_SWEEP_ENABLED=true
MAINTENANCE_SWEEP_INTERVAL_MS=30000
# How far ahead recurring occurrences are materialised. Must exceed the longest
# window duration plus one sweep interval, or a long nightly window can be missed.
MAINTENANCE_OCCURRENCE_HORIZON_HOURS=48
# Longest accepted window (or single occurrence). A window that lasts a year is a
# forgotten outage, not a maintenance plan.
MAINTENANCE_MAX_WINDOW_SPAN_DAYS=31
# When a window closes, previously-suppressed incidents are re-armed so anything
# still down alerts again. Set false to leave them silent until the status flips.
MAINTENANCE_RENOTIFY_ON_CLOSE=true
```

Dependent suppression (host down ⇒ silence the services on it) and quiet hours are
configured **per window**, not here: a window carries `suppressDependents`, while
per-channel `AlertChannel.quietHours` / `quietTimezone` are set in Settings → Alerts
(DST is handled by croner — a fixed time falling in a spring-forward gap fires at
the first valid instant, so a `30 2 * * *` schedule in `America/New_York` fires
once at 03:00 on the day the clocks jump).

### Public status pages

Status pages are branded, read-only re-exposures of data RackMap already collects
(probes, services, heartbeats) — no new collection at all. Pages are `public` or
`token` protected; a token page **404`s** without the exact `X-Status-Page-Token`,
so an unauthorised visitor cannot tell it exists. The anonymous projection never
includes hostnames, IPs, credentials or anything about unlisted components.

```ini
# The history bar is one bucket per calendar day, length = the page's historyDays.
# There is deliberately no bucket-count knob: a partial-day bucket made the first
# bar look healthier than it was, and an axis that moves with a knob is not an axis.
STATUS_PAGE_CACHE_SECONDS=30      # 0 disables the cache
STATUS_PAGE_RATE_LIMIT_MAX=120    # anonymous requests per peer per minute
```

### MSP multi-tenancy (T4)

Turns one install into several white-labelled client contexts ("tenants"). The
real gate is the Enterprise `msp` licence flag; `MSP_ENABLED` is only a
belt-and-braces OFF switch — `false` forces tenancy off even with a valid
licence, and `true` can never switch it on by itself. With the flag off this
instance behaves exactly as a non-MSP RackMap: no header is read, every query
is untouched, and `MSP_MAX_TENANTS` changes nothing.

```ini
# Forced-off switch (default true = "licence decides").
MSP_ENABLED=true
# Ceiling on ENABLED tenants; creating past it is refused with 403. Existing
# over-limit tenants keep working — a limit change never deletes anything.
MSP_MAX_TENANTS=50
```

Users stay global; per-tenant access is a role assignment (admin/editor/viewer)
made in the tenant console. Routing comes from the `X-Rackmap-Tenant` header
(slug or id) that the web switcher sends, falling back to `?tenant=` and then
the default tenant. Cross-tenant ids answer 404, indistinguishable from
non-existent rows. Per-tenant branding (name, logo, accent, e-mail from-address,
status-page brand) and the tenant console are documented in
[docs/msp.md](./msp.md), including the list of tables that are tenant-scoped
and the subsystems that deliberately remain global.

### Webhooks (inbound and outbound, T2-6)

Two independent halves that share nothing but a name and one secret-rotation
convention.

**Outbound endpoints** are RackMap POSTing its own alert events to a URL of yours
on a timer, with retries and backoff. They reuse the *existing* alerting outbound
policy — `ALERT_OUTBOUND_ALLOW_PRIVATE`, `ALERT_OUTBOUND_ALLOW_HTTP` and
`ALERT_OUTBOUND_ALLOWLIST` (see [Alert channels](#alert-channels)) and the same
SSRF guard (`lib/outbound-http.ts`: every resolved address checked, socket pinned
to it, link-local and cloud-metadata ranges always refused, redirects never
followed, response capped). They deliberately do **not** use `INFERENCE_OUTBOUND_*`,
which is the separate probe policy. Loosening either is a decision about the
probe surface, not about webhooks.

**Inbound sources** are your systems POSTing a JSON payload to an anonymous URL.
Trust model, stated exactly as implemented — no more:

- The ingest token in the URL is a **bearer secret**. Anyone holding it can post
  as that source. It is not an identity and not a user.
- An HMAC signature proves only that the sender knows the source's signing
  secret. It proves nothing about *who* they are — and, without the timestamp
  window below, nothing about *when* the message was meant to arrive.
- `X-RackMap-Signature: sha256=HMAC(secret, timestamp + "." + rawBody)` is
  verified **over the raw body**, and the `X-RackMap-Timestamp` must be within
  `WEBHOOK_INBOUND_MAX_SKEW_SECONDS` of RackMap's clock, in either direction.
  **That window is the entire replay defence.** There is deliberately no nonce or
  replay cache: a captured request *can* be replayed inside the window. Per-source
  dedupe (`dedupePath`, else the `X-RackMap-Event-Id` header) reduces the damage a
  duplicate causes but is best-effort, not a guarantee. Raising the window widens
  the replay hole; a sender with a skewed clock is the usual reason anyone is
  tempted — fix its clock with NTP instead.
- A payload can never name a server, an action or a runbook. An admin chose all
  three when wiring the source; the payload can only supply a *value* for a
  payload path the admin already named.
- Wiring a source to a runbook permits nothing on its own. The runbook must
  separately carry `webhookDispatchable` (admin-only mark, `runbook:update`,
  re-read on every request so unmarking is an immediate kill switch), the
  runbook's own approval rules still apply, and a webhook-dispatched run has no
  requester — `requestedById` is null — so self-approval is structurally
  impossible. `runAs: "root"` runs land in the approval queue for the same reason.

```ini
# ── Outbound delivery loop ───────────────────────────────────────────────────
WEBHOOK_DISPATCH_ENABLED=true          # master switch for the delivery loop
WEBHOOK_DISPATCH_INTERVAL_MS=3000      # tick; minimum 1000
WEBHOOK_SEND_CONCURRENCY=4             # in-flight POSTs per tick, 1-20
WEBHOOK_OUTBOUND_TIMEOUT_MS=10000      # per-POST timeout, minimum 1000
WEBHOOK_RESPONSE_MAX_BYTES=2048        # receiver body captured into the log, 0-65536 (0 = capture nothing)
WEBHOOK_DELIVERY_RETENTION_DAYS=30     # delivery rows kept, minimum 1
WEBHOOK_MAX_EVENT_AGE_MS=21600000      # older than this (6h) an event is `expired`, not delivered late; min 60000
WEBHOOK_RATE_LIMIT_PER_MINUTE=60       # per-endpoint token bucket, 1-1000

# ── Inbound ingest ───────────────────────────────────────────────────────────
WEBHOOK_INBOUND_MAX_BODY_BYTES=65536   # hard ceiling per POST, 0-1048576; a source may only LOWER it
WEBHOOK_INBOUND_KEEP_BYTES=8192        # stored payload prefix, 0-262144 (0 = store no body at all); true length still recorded
WEBHOOK_INBOUND_MAX_SKEW_SECONDS=300   # THE replay window, 30-86400. See the note above before raising it.
WEBHOOK_INBOUND_RATE_LIMIT_MAX=120     # per minute per source token, 1-100000
WEBHOOK_INBOUND_PEER_RATE_LIMIT_MAX=300 # per minute per peer across ALL tokens — this is what makes token guessing pointless
WEBHOOK_INBOUND_RETENTION_DAYS=30      # inbound log age limit, minimum 1
WEBHOOK_INBOUND_KEEP=1000              # inbound rows kept per source in addition to the age limit, minimum 10
```

Retries use a fixed backoff ladder (immediate, 30s, 2m, 10m, 30m, 2h) with ±20%
jitter so a fleet of receivers does not synchronise, bounded by each endpoint's
`maxAttempts` (1-8, default 4). A receiver's error text and response body are
stored **sanitized**: URLs and token-shaped values replaced with `[url]`/`[token]`,
control characters collapsed to spaces, length bounded.

**Maintenance-window suppression, which is the question everyone asks.** Outbound
webhook delivery is a delivery, so it obeys the v1.3.0 rule: suppression is decided
once at emission time against a covering maintenance window and is never
re-evaluated at send time; a `resolve` for an alert that was already delivered is
never suppressed (an incident must close on your side); and `escalation` events
bypass window suppression entirely — that exemption is v1.3.0 alerting behaviour which
the bus inherits through the shared rule (`services/webhooks/suppression.ts`), so the
two surfaces can never disagree about what a window silences.
**Inbound ingest is not suppressed by maintenance windows at all** — a POST is a
record of something someone else observed, not a RackMap notification, and
silently discarding it would lose inventory evidence. A test pins that decision;
if you change the semantics, change the test on purpose rather than by accident.

Per-endpoint quiet hours (set in the UI) *defer* deliveries instead of dropping
them, exactly like alert-channel quiet hours, and are independent of windows.

### Out-of-band management — IPMI / Redfish (BMC)

Talks to a baseboard management controller instead of the operating system, so it
still works when the host is down. Two providers: **IPMI** over `lanplus` (UDP 623)
via the `ipmitool` binary, and **Redfish** over HTTPS built into RackMap.

```ini
# Addresses RackMap is allowed to reach out to. MANDATORY for anything to work:
# the default is EMPTY, which means RackMap contacts no BMC at all. Comma-separated
# hostnames, *.suffix wildcards, plain IPs and CIDRs.
#   BMC_OUTBOUND_ALLOWLIST="10.20.0.0/24,idrac-01.dc.example.com,*.bmc.dc3.example.com"
BMC_OUTBOUND_ALLOWLIST=

# Fleet-wide opt-in to SKIP TLS certificate verification for Redfish. Leave it
# false. See the note below before turning it on.
BMC_TLS_INSECURE_DEFAULT=false

# Path to the ipmitool binary. It is NOT in the RackMap image. Leaving this unset
# is supported: IPMI probes then return a plain "ipmitool is not installed" result
# (errorCode IPMITOOL_MISSING) instead of failing oddly.
BMC_IPMITOOL_PATH=ipmitool

# Timeouts and budgets. A hung BMC must not hang a request, so every call is capped.
BMC_IPMITOOL_TIMEOUT_MS=20000
BMC_REDFISH_TIMEOUT_MS=8000
BMC_REDFISH_MAX_RESPONSE_BYTES=524288

# Most SEL entries a single listing asks the BMC for. The UI caps lower (200).
BMC_SEL_MAX_ENTRIES=300
```

**Why the allowlist has no "allow private ranges" sibling.** Alert channels and
inference endpoints each have an `..._ALLOW_PRIVATE` escape hatch, because there the
target is a URL an admin pasted into an admin-only screen. A BMC address is
different: it is stored per-server, and anyone with `bmc.control` can point a server
at one. A blanket "private is fine" switch would therefore let that permission walk
the internal network with an attacker-chosen login. So reaching a BMC needs the
permission **and** an address listed here, with no way to relax the second half.
Blocked targets come back as a structured
`OUTBOUND_BLOCKED` result naming this variable — not an error page, and never a
silent retry.

**Installing ipmitool.** RackMap does not ship it: it is a setuid-adjacent native
binary with a long CVE history, and pulling it into the image on principle would make
every deployment carry that surface whether or not anyone uses IPMI. To enable IPMI,
install it in the API runtime image and point `BMC_IPMITOOL_PATH` at it. For the
stock Alpine-based image (its runtime stage currently runs
`apk add --no-cache postgresql18-client openssh-keygen`), that means:

```dockerfile
# Suggestion only — this repository does NOT install ipmitool by default.
RUN apk add --no-cache ipmitool
```

Rebuild after changing the image. Redfish needs nothing installed.

**TLS, and the self-signed-BMC problem.** BMC firmware historically ships a
self-signed certificate, so verification fails on first use. That is correct
behaviour and it should stay fixed rather than switched off, because this connection
carries a login that can power-cycle the chassis. In order of preference: install a
certificate from your own CA on the BMC; else add the issuing CA to the API
container's trust store (`NODE_EXTRA_CA_CERTS`); else set `tlsMode: "insecure"` on
that one credential in the UI; last, `BMC_TLS_INSECURE_DEFAULT=true`. The last two
options are audited (`bmc.tls_insecure_enabled`) — an operator weakening TLS is
traceable, which is the point. The fleet flag affects the `bmc` rule only and cannot
loosen any other outbound policy.

**Four-eyes power.** `bmc.control` allows `power on` alone. `off`, `cycle` and
`reset` additionally need an `AccessRequest` of type `bmc_power_off` /
`bmc_power_cycle` / `bmc_power_reset` for that server, approved by a **different**
admin, and one approval authorises exactly one action. Self-approval is refused both
when the approval is granted and when it is consumed.

### Publish to NetBox (T3-A)

RackMap can PUSH its inventory (locations → sites, racks, servers → devices,
server IPs → IPAM addresses, services, tags) into a NetBox CMDB. This is a
push-only sync: RackMap never reads edits back out of NetBox and **never deletes
in NetBox** — objects that disappeared from RackMap are listed as
delete-CANDIDATES only. See the mapping contract in
`apps/api/src/services/netbox/netbox.map.ts` and [features: Publish to NetBox](./features.md).

```ini
# NetBox instances RackMap is allowed to reach. MANDATORY for anything to work:
# the default is EMPTY, which means RackMap contacts no NetBox at all.
# Comma-separated hostnames, *.suffix wildcards, plain IPs and CIDRs — the same
# grammar as BMC_OUTBOUND_ALLOWLIST, and the same rule: an address must appear
# HERE whatever its class, and link-local/metadata/reserved addresses are refused
# even when allowlisted.
#   NETBOX_ALLOWED_CIDRS="10.30.0.0/24,netbox.dc.example.com,*.cmdb.corp.example.com"
NETBOX_ALLOWED_CIDRS=

# Allow plain http:// NetBox URLs. Leave false: the API token would travel in
# plaintext. For a lab box on loopback, know exactly what you are opting into.
NETBOX_ALLOW_HTTP=false

# Skip TLS certificate verification for NetBox. Same warnings as
# BMC_TLS_INSECURE_DEFAULT (see above); it loosens the `netbox` rule only and
# cannot help any other outbound purpose. Turning it on is auditable.
NETBOX_TLS_INSECURE=false

# Per-request budget for every NetBox call (probe, preview reads, writes).
NETBOX_TIMEOUT_MS=10000
NETBOX_MAX_RESPONSE_BYTES=1048576

# Background sync behaviour. Concurrent capped READS (truth + indexes); writes
# are sequential, parents first, always. A plan bigger than NETBOX_SYNC_MAX_OBJECTS
# servers is refused before anything is written. NETBOX_RUN_HISTORY runs per
# target are kept; older run rows are pruned (the map and audit rows are not).
NETBOX_SYNC_CONCURRENCY=2
NETBOX_RUN_HISTORY=20
NETBOX_SYNC_MAX_OBJECTS=5000
```

**Why no `_ALLOW_PRIVATE` sibling.** Same reasoning as the BMC allowlist: a NetBox
target holds a WRITE token for the CMDB, and the URL is checked at save time and
again on every single request. Reaching a NetBox needs the `netbox.manage` /
`netbox.sync` permission **and** an address listed here, with no way to relax
the second half. A blocked URL is refused on save (the operator is told to add
it here) and a blocked request audits as `netbox.target_blocked`.

**The token.** The NetBox API token is sealed into the vault envelope like a BMC
password: no endpoint ever returns it, deleting/replacing is the only rotation,
and a locked vault makes the sync fail loudly instead of guessing. The vault
must be globally unlocked (`VAULT_PASSPHRASE`) for background syncs to decrypt
it — a session-unlocked vault only covers interactive test/preview calls.

### Fleet onboarding — subnet discovery and cloud sync (T3)

Two ways to get a large fleet into inventory without typing it in. They share one
principle: both produce **metadata only**. A scan proves an open port and a cloud
provider proves an instance exists; neither proves a login works, so neither ever
creates a server with a credential attached.

#### Active subnet discovery

```ini
# Master switch. false (the default) means the API refuses every scan with 503
# DISABLED. Off by default on purpose: this feature sends TCP SYNs to other
# people's machines, and an install should decide that, not inherit it.
DISCOVERY_ENABLED=false

# Which ranges may be scanned AT ALL. Empty means "private space only"
# (RFC1918 + IPv6 ULA) and every public address is refused. NON-EMPTY flips the
# posture: then ONLY the listed ranges are scannable, including public ones you
# name. Comma-separated CIDRs; host bits are normalised (10.0.5.7/24 -> 10.0.5.0/24).
#   DISCOVERY_ALLOWED_CIDRS="10.20.0.0/16,fd00:5::/64"
DISCOVERY_ALLOWED_CIDRS=

# Biggest range per scan, in ADDRESSES (a /22 is 1024). Probes = addresses x
# ports, so a /22 with 4 ports is 4096 probes. Refused with 413 SCAN_TOO_LARGE and
# an error naming the largest range that WOULD fit — raise this deliberately.
DISCOVERY_MAX_SCAN_ADDRESSES=1024

# Connect timeout per probe. Low-numbered ports on a live host answer in
# milliseconds; a filtered port burns the whole timeout, so raising this is what
# makes a big scan slow, not the address count.
DISCOVERY_PROBE_TIMEOUT_MS=2000

# Concurrent sockets in this process. The token bucket below, not this, is the
# real throttle on the network — this only bounds local fd use.
DISCOVERY_MAX_CONCURRENCY=64

# Hard rate ceiling, probes per second. 100/s is "a slow, polite scan" that a
# firewall's SYN-flood heuristic will not file as an attack. Going to 1000/s will.
DISCOVERY_MAX_PROBES_PER_SECOND=100

# Wall-clock ceiling for one scan; a scan that hits it is recorded `timeout` with
# whatever it found, not thrown away.
DISCOVERY_SCAN_TIMEOUT_MS=900000

# Cap on the SSH banner that gets read and STORED (first bytes, only if they start
# with "SSH-"). Banners are a soft information leak; this is why the stored value
# is a version string rather than whatever the port emitted.
DISCOVERY_BANNER_MAX_BYTES=4096

# Reverse-resolve each reachable address. Costs a DNS query per hit and sends your
# internal addresses to whatever resolver is configured — off by default.
DISCOVERY_REVERSE_DNS=false
```

**What cannot be configured.** Cloud metadata and link-local addresses
(`169.254.169.254`, `fd00:ec2::254`, `::ffff:169.254.169.254`, `0.0.0.0/8`,
`fe80::/10`, multicast, 240/4) are refused **even when explicitly allowlisted**, and
a range whose block merely *overlaps* refused space is refused whole. There is no
env var for any of that: the reason a self-hosted tool scans subnets is not to end
up holding an IAM credential it never asked for.

Every *reachable* answer is also re-checked per address at probe time, not just once
when the scan was accepted, so a DNS or route change mid-scan can't widen the range.

A scan is **active and observable**: a firewall, IDS or cloud security group on the
path sees it and may alarm. Start one during a change window, tell whoever owns the
firewall the range and the rate, and start with a range smaller than you think you
need. Scans are rate-limited per user (6 starts/minute) and one live scan per range.

Permission model: `discovery.read` / `.scan` / `.promote` / `.ignore`, **admin only**,
not licence-gated. Promotion writes inventory rows, and scanning is an outbound
action, so neither is delegated by role — an "editor can scan but not promote" split
ends with someone generating firewall alerts and half-owned inventory.

The ignore set is per `(address, port)` and is applied when a result row is
**written**, so an ignored host stays out of every later scan's triage rather than
being a filter you have to re-apply.

#### Cloud inventory sync

```ini
# Per-request timeout for a provider API call, and the response cap. The cap is
# large because a big account's aggregated list legitimately is large; if it ever
# truncates, the run FAILS as "response was not JSON" rather than importing a
# partial fleet and reporting the rest as absent.
CLOUD_SYNC_TIMEOUT_MS=10000
CLOUD_SYNC_MAX_RESPONSE_BYTES=8388608

# Hosts RackMap may call, in addition to the built-in vendor list
# (api.hetzner.cloud, api.digitalocean.com, eu/ca/us.api.ovh.com,
# ec2.<region>.amazonaws.com, compute.googleapis.com, oauth2.googleapis.com).
# For an operator-run endpoint (a private UCK, an S3-compatible mirror):
#   CLOUD_SYNC_ALLOWLIST="cloud.internal.example"
# https only, with no env opt-out, and a bare IP is refused unless named exactly.
CLOUD_SYNC_ALLOWLIST=
```

**Providers and what "beta" means.** `hetzner`, `digitalocean` and `ovh` are labelled
`full`: their paging, token auth and error mapping are exercised end-to-end in CI
against a local HTTPS stand-in that speaks their wire format. `aws` and `gcp` are
labelled `beta` — SigV4 and the RS256 JWT-bearer assertion are implemented and
verified against published canonical-request vectors and an independent key
derivation, but no live-account round-trip runs in CI. If an AWS config answers
`AUTH_FAILED`, check the IAM policy and region first; the label exists so that is the
first hypothesis rather than "the tool is broken".

**What a sync writes and refuses to write.** Identity is the **provider's own
instance id** (`cloudProviderKey`), never the IP or hostname — a stopped instance
comes back with a new address, and operators rename hosts. A row created by sync is
`cloudSyncManaged: true`; the first human edit through the normal server route clears
that flag and from then on the instance is reported `skipped_manually_edited` on
every run. A vanished instance increments `absent` and **nothing is deleted**,
because an outage, a revoked read scope, a wrong region list and a terminated
instance are indistinguishable from here.

Credentials are sealed with `APP_ENCRYPTION_KEY` like webhook and alert-channel
secrets, are returned by no endpoint (`hasCredential` only), and appear in no audit
row — audits record `keyCount` plus only key names that don't look secret. Changing
`APP_ENCRYPTION_KEY` makes existing cloud credentials unreadable; re-enter them.

Permissions `cloudSync.read` / `.manage` / `.run`, **admin only**, and deliberately
split: `manage` is the half that holds a live provider token; `run` is "sync now", so
a duty role can refresh inventory without the power to retarget a token. Manual syncs
are limited to 8/minute/user — a config-level lock already prevents overlap, and this
limit exists so a fleet of configs doesn't trip the *provider's* rate limit and make a
healthy account look broken.

Periodic sync is not wired into the scheduler in this build: run it from the UI, or
`POST /api/v1/cloud-sync/configs/:id/sync` from cron with an API token. The `trigger:
"scheduled"` path exists in the service for whoever wires it.

### Infrastructure as Code — `rackmap.yaml` (T4)

```ini
# Master switch for the declarative-inventory feature (/api/v1/iaac, the iaac
# CLI). false (not the default) makes every route answer 403 — the cheapest
# "make this install inert" lever while a GitOps pipeline is being reviewed.
IAC_ENABLED=true

# Ceiling on the byte size of one rackmap.yaml, applied BEFORE parsing. 1 MiB
# covers a 5000-host file with room for comments. Raise deliberately.
IAC_MAX_FILE_BYTES=1048576

# Second lock on deletion (the first is `prune: true` on the request, the
# third is the iaac.apply permission). false means a prune NEVER deletes:
# managed rows missing from the file are reported `protected` instead. Set it
# false on an install where nothing may ever be deleted by a robot.
IAC_ALLOW_PRUNE=true

# How long a plan stays applicable. An expired plan is refused, not applied.
IAC_PLAN_TTL_MINUTES=30

# Most objects one plan (and therefore one apply) may cover.
IAC_MAX_OBJECTS=10000
```

The file never carries secrets: any credential-looking key name refuses the
whole document, and `credential: vault:<name>` is a by-name annotation that
apply never resolves. Deletion (prune) touches only rows this feature created
— a hand-created or human-taken-over row is protected by construction. Full
format spec, semantics and the honest list of v1 limits:
[iac.md](iac.md).

### Browser SSH terminal (admin-only)

`SSH_ENABLED` gates **only** the interactive terminal; other features still run
commands over SSH when it is `false`.

```ini
SSH_ENABLED=false
SSH_CONNECT_TIMEOUT_MS=10000
SSH_IDLE_TIMEOUT_MS=300000
SSH_MAX_SESSION_MS=3600000
SSH_MAX_CONCURRENT=5

# How often a live browser-terminal WebSocket re-checks that the operator is still
# authorized (session valid, not banned, role still grants SSH, approved access request
# not expired). Without this the check only ran once, at connection upgrade.
SSH_REAUTH_INTERVAL_MS=60000
```

### SSH keys

```ini
# Absolute path to a private key tried FIRST when connecting to managed servers.
# If unset, well-known locations are probed (/data, /root/.ssh, then the API user's ~/.ssh).
SSH_PRIVATE_KEY_PATH=
```

**Dual-mode authentication.** The auth chain is key first, then password, then PAM
`keyboard-interactive`, so a fleet that mixes key-only and password-enforcing hosts
needs no per-server switch. If every method is rejected during discovery, ATOP, or
metrics, the UI asks for the password once and retries. Root actions use the stored
password only for `sudo`; when `sudo` rejects it or none is stored, one app-wide
prompt appears and the answer is retried on the `X-Sudo-Password` header — never
logged, never placed on the remote command line, and optionally saved as the
server's password so unattended jobs work too. The operator-facing details are in
the [User Guide](../USER_GUIDE.md).

### SSH host-key verification

`SSH_HOST_POLICY` is the host-key verification policy for **every** outbound SSH
connection (metrics, logs, atop, os-users, discovery, auto-update, key testing and
the browser terminal all share one connect path). Host keys are pinned per
(host, port) endpoint in the `ssh_host_key` table using the real OpenSSH SHA-256
fingerprint — the same string `ssh-keygen -lf` prints — so you can diff them
against the hosts directly.

| Value | Behaviour |
|-------|-----------|
| `tofu` **(default)** | Trust on first use. A first sighting is pinned and accepted; a later mismatch aborts the handshake during key exchange, BEFORE any authentication method is offered — so the stored password is never sent to the impostor. (The auth chain falls back to keyboard-interactive and answers every prompt with that password, so a spoofed host would otherwise harvest it once per prompt) |
| `accept-any` | Record and log, never refuse. A first sighting is pinned with a warning; a CHANGED key logs a loud error and the connection is still allowed. Use this to populate and review the store, or to ride out a fleet rebuild. Not the default: this product answers `keyboard-interactive` with the decrypted root password, so accepting a mismatched key means handing credentials to whoever is intercepting. Setting it prints a startup warning |

`SSH_HOST_KEY_ALLOW_REPIN` (default `false`) is the escape hatch *inside*
`accept-any`: when true, a key that does not match the pinned one is accepted
rather than merely logged. It is ignored under `tofu`, which always refuses a
mismatch — that refusal is the entire point of the setting. Both flags set
together is the credential-disclosure configuration the startup warning shouts
about; treat it as a temporary migration state only.

**Why the default changed.** Earlier releases shipped `accept-any` to be
first-run-friendly, with the hardening checklist telling you to switch. That
puts the insecure setting in the default install and makes safety an action
nobody took. `tofu` is now the default, so a fresh install is safe by default
and `accept-any` is a deliberate opt-in.

**Migration path for an existing fleet** — if you upgraded from a release that
defaulted to `accept-any` and never pinned your hosts, moving to `tofu` is
still the right end state, but do it in order. Do not flip straight to `tofu`
on a fleet with no pinned keys: every connection would be a "first sighting" of
whatever answers, which pins the impostor instead of catching it.

1. Set `SSH_HOST_POLICY=accept-any` explicitly for the duration. Leave it
   running until every server has been contacted at least once — a full
   metrics/ping cycle plus one manual terminal or "test connection" per server
   that is not polled.
2. Review what got pinned:

   ```sql
   SELECT host, port, key_type, fingerprint, first_seen_at, last_seen_at
   FROM ssh_host_key ORDER BY first_seen_at;
   ```

   Compare each fingerprint against the host itself:

   ```bash
   ssh <host> 'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done'
   ```

   Anything you cannot account for is exactly what this feature exists to catch —
   resolve it before step 4.
3. Confirm coverage: any server missing from the table has never been reached, and
   will TOFU-pin on its first connection after the switch. Reach it first if you can.
4. Set `SSH_HOST_POLICY=tofu` and restart.

Review and manage pins through the API rather than the database. Each entry carries
`sharedWithOtherEndpoints` — expected for a cluster built from one image, worth
investigating otherwise, because it means one key is answering for several
addresses. Narrow the list with `?serverId=` or `?fingerprint=`:

```
GET    /api/v1/ssh-host-keys       (editor+) — ?serverId= / ?fingerprint= / sharedWithOtherEndpoints
DELETE /api/v1/ssh-host-keys/:id   (admin, audited) — after a legitimate reimage
```

After a legitimate rebuild or reimage, delete that endpoint's row so the next
connection re-pins it:

```sql
DELETE FROM ssh_host_key WHERE host='192.0.2.10' AND port=22;
```

A mismatch never rewrites the stored row — not even `last_seen_at` — so the
evidence survives until you clear it deliberately.

Keep `SSH_HOST_POLICY=tofu` and delete the row, above. Setting the policy down
to `accept-any` (optionally with `SSH_HOST_KEY_ALLOW_REPIN=true` to accept the
mismatch outright) is the shortcut, but it disables the check fleet-wide rather
than for one endpoint, so anything else being intercepted at that moment is
missed too:

```ini
# Temporary, and only if you cannot delete the row:
SSH_HOST_POLICY=accept-any
SSH_HOST_KEY_ALLOW_REPIN=true
```

### SSH certificate authority

Instead of pasting a long-lived operator key into every host's
`authorized_keys`, RackMap runs a short-lived **OpenSSH user CA**: an operator
registers their own public key, proves they hold the private half by signing a
challenge, and then mints a certificate valid for `SSH_CA_DEFAULT_TTL_MINUTES`.
When it expires, access expires — there is nothing to hunt down and remove.

Everything is done with `ssh-keygen` and `sshd`'s own `TrustedUserCAKeys`.
**Nothing is installed on the target host.** Per host you set one line in
`sshd_config`:

```
TrustedUserCAKeys /etc/ssh/rackmap_user_ca.pub
```

…paste the CA public key RackMap prints, and `systemctl reload sshd`. That is the
entire on-host change. `SSH_CA_ENABLED=false` still lets an operator initialise
and read the CA public key (so you can prepare `TrustedUserCAKeys` in advance)
but mints no certificate.

RackMap holds the CA private key encrypted in the database with the existing
vault; it is decrypted only into a `0700`/`0600` file in `SSH_CA_WORK_DIR` for
the length of one signing call and removed in a `finally`. A path inside the
application directory is **refused at boot** — a CA key added to git by
`git add -A` is unrecoverable — and the OS temp directory is used instead.

Rotating or retiring the CA does not revoke already-issued certificates: OpenSSH
certificates are stateless. Retiring stops new issuance; a certificate minted
earlier lives out its own `valid-to`. Short TTLs are the mitigation.

```ini
SSH_CA_ENABLED=true
# Lifetime of a minted certificate (5 minutes .. 7 days). An approved access
# request whose own expiry is sooner wins: the certificate is capped by
# min(this, approval expiry).
SSH_CA_DEFAULT_TTL_MINUTES=480
# Directory for the throwaway files a signing operation needs. Defaults to the
# OS temp directory. Must be outside the checkout.
SSH_CA_WORK_DIR=
```

Requires `ssh-keygen` on the API host. The API image installs it via Alpine's
`openssh-keygen` (deliberately not the `openssh` metapackage, which would also
drag an `sshd` server into a container that has no business running one); a
bare-metal install that lacks it gets an explicit "binary not found" from the CA
endpoints rather than a certificate that was never signed. Outbound SSH uses the
`ssh2` library and needs no OpenSSH binaries at all, so this is the only place
they matter.

```
GET    /api/v1/ssh-ca                     CA status + public key (sshCa.read)
POST   /api/v1/ssh-ca                     Initialise (sshCa.manage)
POST   /api/v1/ssh-ca/rotate              New CA key (sshCa.manage, audited)
POST   /api/v1/ssh-ca/:id/retire          Stop issuing from this CA (sshCa.manage)
PUT    /api/v1/ssh-ca/:id/policy          Principals / extensions / TTL (sshCa.manage)
POST   /api/v1/ssh-ca/:id/selftest        Round-trip through ssh-keygen (sshCa.manage)
GET    /api/v1/ssh-ca/certificates        Issued certificates (sshCa.read; non-managers see their own)
GET    /api/v1/ssh-ca/certificates/:id    Detail incl. parsed validity (sshCa.read)
GET    /api/v1/ssh-ca/me                  Your registered public keys (sshCredential.manage)
POST   /api/v1/ssh-ca/me                  Register a public key (sshCredential.manage)
DELETE /api/v1/ssh-ca/me/:id              Revoke your key (sshCredential.manage)
POST   /api/v1/ssh-ca/me/challenge        Get the proof-of-possession challenge (sshCredential.manage)
POST   /api/v1/ssh-ca/me/verify           Complete verification (sshCredential.manage)
POST   /api/v1/ssh-ca/me/certificate/preview  What WOULD be issued — signs nothing (sshCa.sign)
POST   /api/v1/ssh-ca/me/certificate      Mint the certificate (sshCa.sign, audited)
```

### Session recording

Every browser terminal session is recorded in asciicast v1.1 — the plain
JSON-lines format `asciinema` understands, so an export is readable without
RackMap. Recording happens on the **server side of
the WebSocket**, in the same path that already relays keystrokes; on the target
host it is indistinguishable from any other SSH session.

Recordings are metadata + a `.cast` file under `SSH_RECORDING_DIR`. That
directory is created `0700`, files are written `0600`, and an existing file is
never opened without `O_EXCL` — a recording is a full record of what somebody
typed on a production host, and overwriting one is destroying evidence. Default
location is `<BACKUP_DIR>/ssh-recordings`, so the existing volume backup practice
picks recordings up automatically.

They are also deleted. An hourly sweep removes recordings older than
`SSH_RECORDING_RETENTION_DAYS` (the same practice as the existing status-history
retention). Set it to `0` to disable age-based deletion — the per-file byte cap
below still applies.

One honest limitation: a recording captures the **terminal stream**, not the
shell's notion of commands. The reconstructed command list is a best-effort text
transcript — see the command-filtering section for exactly what it cannot see.

```ini
SSH_RECORDING_ENABLED=true
# Defaults to <BACKUP_DIR>/ssh-recordings, else <OS temp dir>/rackmap-ssh-recordings.
# Must be outside the checkout.
SSH_RECORDING_DIR=
# Age-based deletion. 0 disables it (the byte cap still applies).
SSH_RECORDING_RETENTION_DAYS=90
# Hard ceiling per recording: a stray `yes` on a live host must not fill the
# volume. The recording is truncated with a visible marker instead.
SSH_RECORDING_MAX_BYTES=33554432
# Guard on the replay/download path so a huge file cannot be streamed whole.
SSH_RECORDING_READ_LIMIT_BYTES=2147483648
# Captured events buffered in memory before a flush.
SSH_RECORDING_FLUSH_EVENTS=64
```

```
GET    /api/v1/ssh-sessions              List (sshSession.read)
GET    /api/v1/ssh-sessions/search       Full-text transcript search (sshSession.search)
GET    /api/v1/ssh-sessions/live/active  Currently open sessions (sshSession.read)
GET    /api/v1/ssh-sessions/:id          Metadata + command hits + transcript (sshSession.read)
GET    /api/v1/ssh-sessions/:id/events   Recorded events (sshSession.read)
GET    /api/v1/ssh-sessions/:id/cast     Download the .cast (sshSession.download)
DELETE /api/v1/ssh-sessions/:id          Delete one recording (sshSession.manage, audited)
```

Reading a recording is itself audited — detail, transcript search and download
each write an audit entry (search collapses into one entry per query rather than
one per hit, so searching does not bury the audit log). `live/active` — who is on
a host right now — is deliberately **not** an evidence channel and writes
nothing.

### Command filtering

A deny-list evaluated on the command text in the terminal **before** the
keystrokes reach the host, with the refusal and the matching rule recorded. It is
a policy signal, not a boundary — in the product's own words:

> Command filtering is a deny-list on the text of a command before it reaches the
> host. It stops the obvious catastrophic typo and records every refusal, but it
> cannot see commands recalled from shell history or produced by an interpreter.
> It is not a sandbox and must not be relied on to contain a malicious operator.

That sentence is `FILTER_DISCLAIMER` in `lib/command-filter.ts`, shown verbatim
in the terminal banner and the UI, so the claim users see and the claim the code
makes cannot drift apart. Do not present filtering upstream as containment.

Rules are regular expressions evaluated with a ReDoS guard (a pattern that
cannot be decided within the time budget fails **closed** for that command and
is reported, rather than hanging the session). `action=bypass` rules exist to
exempt a known-safe path from a broader deny rule and need the separate
`commandFilter.bypass` permission to create.

```ini
# Set to false to stop consulting the evaluator at all. Rules, the terminal
# banner and the audit plumbing stay in place; only the evaluation stops.
SSH_COMMAND_FILTER_ENABLED=true
```

```
GET    /api/v1/ssh-command-filter         Rules + counts (commandFilter.read)
POST   /api/v1/ssh-command-filter         Create (commandFilter.manage; bypass needs commandFilter.bypass)
PUT    /api/v1/ssh-command-filter/:id     Update (commandFilter.manage)
DELETE /api/v1/ssh-command-filter/:id     Delete (commandFilter.manage)
GET    /api/v1/ssh-command-filter/events  Block events (commandFilter.read)
```

### Backups

`pg_dump` (custom format — restore with `pg_restore`) into `BACKUP_DIR` on
`BACKUP_CRON`. Unset `BACKUP_DIR` = no backups. Docker sets `BACKUP_DIR=/backups`
(the `backups` volume) and ships `pg_dump`; bare metal needs a PostgreSQL client
whose major version is >= the server's (`postgresql-client-18`). The password is
passed to `pg_dump` through `PGPASSWORD`, never on its command line.

```ini
BACKUP_DIR=
# 5-field cron, in the API process's local time zone (UTC in the Docker image).
BACKUP_CRON=0 2 * * *
# Number of newest rackmap-*.dump files kept; older ones are deleted after each
# successful dump. Other files in BACKUP_DIR are never touched.
BACKUP_KEEP=14
```

### Object storage — off-volume backup copies (T3-B)

Copies each `rackmap-*.dump` to an **S3-compatible bucket** after the nightly
dump, so a dead disk does not take the database and its backups together. Any
S3-compatible endpoint works — AWS S3, MinIO, Backblaze B2, Cloudflare R2,
Wasabi, Ceph RGW — because RackMap speaks the wire protocol directly (its own
AWS Signature Version 4 signer, verified against the published test vectors)
rather than depending on an SDK. There is no `OBJECTSTORE_ENDPOINT` variable:
the destination itself (endpoint, bucket, prefix, keys, retention) is saved in
**Settings → Object Storage** and the secret is sealed like a BMC credential.
What lives in the environment is the **outbound policy** for this one rule and
the numeric bounds.

An object counts as a copy only once a fresh `HEAD` has confirmed its size (and
its ETag when the store returned one). That is the `verified` state the Settings
panel and `GET /api/v1/object-store/summary` report. `/health/ready` still
reports only the local dump status (`backup.status`) — off-volume copies are not
part of readiness, so a bucket outage cannot take the UI down. An accepted `PUT`
that was never confirmed is reported as unverified, not as a backup.

```ini
# Reaching a PRIVATE address (RFC1918, loopback, fc00::/7). Default false, which
# means a LAN MinIO is refused with OBJECTSTORE_BLOCKED naming this variable.
# Link-local and the cloud metadata addresses (169.254.169.254, fd00::ec40:…)
# stay refused whatever this says.
OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE=false

# Allow a plain http:// endpoint. Default false. Read the plaintext warning below
# before turning it on.
OBJECTSTORE_OUTBOUND_ALLOW_HTTP=false

# Hostname/CIDR allowlist, like BMC_OUTBOUND_ALLOWLIST. Empty = "no extra allow",
# NOT "allow everything" — with both switches above false, only public https
# endpoints are reachable.
OBJECTSTORE_OUTBOUND_ALLOWLIST=

# One request/response round trip. A 4 GB multipart part wants this raised.
OBJECTSTORE_TIMEOUT_MS=30000

# Ceiling for one buffered upload. BOUNDS MEMORY, NOT THE BUCKET: a dump larger
# than this is NOT shipped, and the failure is recorded with the reason rather
# than the API being OOM-killed. Raise it with the process's memory available.
OBJECTSTORE_MAX_UPLOAD_MB=512
# Ceiling for one buffered download (the in-app "save" of a remote dump).
OBJECTSTORE_MAX_DOWNLOAD_MB=512

# Above this size a dump ships as a multipart upload instead of one PUT
# (multipart moves the bytes in OBJECTSTORE_PART_MB pieces).
OBJECTSTORE_MULTIPART_MIN_MB=64
OBJECTSTORE_PART_MB=32

# Default remote age after which retention considers an object deletable, when
# the per-config retention days is 0. The UI's own per-run override is still
# floored at 1 day. Nothing is deleted on a schedule — see below.
OBJECTSTORE_RETENTION_DAYS=30
```

**This is the one outbound rule that can leave the building with everything.**
A database dump holds every row RackMap has: hostnames, IP addresses, users, and
all the credential material (vault-sealed, but the seal is not part of the dump's
encryption). Three consequences are worth stating rather than discovering later:

- **Transport.** With `https` and SSE enabled, the copy is encrypted in transit
  and at rest by the endpoint. `https` is required unless you set
  `OBJECTSTORE_OUTBOUND_ALLOW_HTTP=true`, and no SSE is sent unless you choose
  `AES256` / `aws:kms` in the UI. RackMap does **not** encrypt the dump itself
  before upload — there is no client-side encryption in this feature — so with
  plain HTTP and no SSE the bytes cross the wire readable. Use TLS, and prefer
  the provider's encryption.
- **The key.** Give RackMap a key scoped to that one bucket and, ideally, to the
  configured prefix, with `PutObject`/`GetObject`/`ListBucket` and — only if you
  plan to use RackMap's retention — `DeleteObject`. RackMap never asks for more.
  There is no presigned URL and no anonymous access anywhere in this feature.
  One caveat about `DeleteObject`: a connection test writes and re-reads one small
  probe object (`.rackmap-connection-test` under your prefix) to prove the bucket is
  really writable, and tries to delete it afterwards. With a key that cannot delete,
  `writable: true` is still correct but that one object is left behind; a read-only
  key instead shows up as `writable: false`, which is the answer you wanted anyway.
- **Who can change it.** Saving the destination is `objectStore.manage` (admin
  only) precisely because repointing the destination is a one-click way to copy
  every future dump into an attacker's bucket. It is audited with before/after
  values, and the secret is never part of the audit or the DTO.

**The address policy is this rule's own.** Turning on
`OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE` does not widen what an alert webhook, a
BMC probe or an inference probe may reach, and vice versa. All three opt-ins
still leave link-local and metadata addresses refused (SSRF defense).

**What gets shipped:** database dumps only. Recorded terminal sessions are the
most sensitive bytes RackMap holds and the least valuable off-volume, so they
are deliberately not uploaded; report artifacts are not shipped in this slice
either, and their retention stays on `REPORT_RETENTION_DAYS`.

**Nothing is deleted on a schedule.** Retention runs when a person runs it from
Settings (or `POST /api/v1/object-store/retention`). A dry run needs
`objectStore.read`; real deletes need `objectStore.prune`, which only admin has.
Three guardrails, because a wrong prefix deletes somebody else's data:

| Guard | Behaviour |
| --- | --- |
| Prefix guard | An empty prefix, `/`, `.`, `..`, anything with a `..` segment, a wildcard, or a prefix containing whitespace is **refused outright**, with zero list calls and zero deletes, and an `object_store.retention_refused` audit row. |
| Age floor | A cutoff in the future or under 1 day is clamped to 1 day; the audit row records `effectiveFloorApplied: true`. |
| Per-run cap | At most `maxDeletes` (default 50) deletions per run; the result says "Only 2 of 5" when the cap binds. Objects without a `Last-Modified` are never deleted. |

If your provider has lifecycle rules, prefer them: they keep working when
RackMap is down. Nothing deletes remotely on a schedule in this slice, so the
choice really is "run it here or run it there", and a lifecycle rule needs no
`DeleteObject` permission in RackMap's key — which is the smaller credential to
have to rotate.

Permissions and audit: `objectStore.read` (see the destination, the counters, the
listing, run a dry run), `objectStore.test` (connection test and "Ship now" — an
outbound action), `objectStore.manage` (save the destination, admin),
`objectStore.prune` (delete remote objects, admin). Audit actions:
`object_store.config_update`, `.connection_test`, `.shipping_pass`,
`.retention_prune`, `.retention_refused`, `.backup_download` — the last written
for failed downloads too, so "who probed for a dump" is answerable. Downloads are
limited to genuine `rackmap-<timestamp>.dump` names and are rate-limited, so this
route cannot become a general reader for whatever else a shared bucket holds.

**Restore from the bucket:** see
[deployment.md → Restoring from an off-volume copy](deployment.md).

### Cron heartbeat monitoring

```ini
HEARTBEAT_SWEEP_INTERVAL_MS=30000
HEARTBEAT_PING_KEEP=200
HEARTBEAT_PING_RETENTION_DAYS=30
HEARTBEAT_PING_MAX_BODY_BYTES=10240
```

### Runbooks / fleet command execution

```ini
RUNBOOK_WORKER_ENABLED=true
RUNBOOK_MAX_CONCURRENT_RUNS=2
RUNBOOK_MAX_SSH_SESSIONS=20
RUNBOOK_MAX_TARGETS=500
RUNBOOK_OUTPUT_MAX_BYTES=262144
# Pending approvals expire after this many hours.
RUNBOOK_APPROVAL_TTL_HOURS=24
```

### Tracing (OpenTelemetry, T3-OTEL)

RackMap can emit OpenTelemetry **traces of runbook execution** to your collector
over OTLP/HTTP (JSON). It is **off by default**: with `OTEL_ENABLED=false` (the
shipped default) the process behaves byte-for-byte as it did before this feature
and opens no connection to any collector.

What a trace contains: one root span per run and one span per host attempt —
run/runbook ids and name, host id + hostname, timings (including the time spent
waiting on the per-run and global SSH concurrency limits, which is where "the
run was slow" usually actually lives), exit codes, the `errorCode` enum, counts.
**What it never contains: script text, commands, parameter values, stdout/stderr,
credentials.** Parameter *names* only, and only if you explicitly turn
`RUNBOOK_OTEL_ATTRIBUTE_PARAMS` on (their values may be secrets, so the default
and the recommendation are both off). Read this list before pointing traces at a
collector you do not fully control: it ships run ids, runbook names and
hostnames, and a webhook-triggered run continues the *sender's* trace id.

```ini
OTEL_ENABLED=false
# Base URL of your collector; /v1/traces is appended if not already the path.
# e.g. http://otel-collector:4318  |  https://otlp.honeycomb.io
OTEL_EXPORTER_OTLP_ENDPOINT=
# Static request headers ("k=v,k2=v2") — how you send a collector token.
# It lives in .env like every other credential here; keep .env at 0600.
OTEL_EXPORTER_OTLP_HEADERS=
OTEL_SERVICE_NAME=rackmap
# Recorded as service.version when set; empty omits it (invented versions lie).
OTEL_SERVICE_VERSION=
# Extra resource attributes ("k=v,k2=v2"), the standard OTLP name.
OTEL_RESOURCE_ATTRIBUTES=
# Head sampling for runs that start their own trace ([0,1]; empty = all).
# Webhook-continued traces honor the SENDER's sampled flag instead.
OTEL_TRACES_SAMPLER_ARG=

# Bounded batch exporter (in-memory; spans are dropped, never blocked, when the
# collector is down — drop counters are on /api/v1/metrics as rackmap_otel_*).
OTEL_BSP_MAX_QUEUE_SIZE=4096
OTEL_BSP_MAX_EXPORT_BATCH_SIZE=128
OTEL_BSP_SCHEDULE_DELAY_MS=5000
OTEL_BSP_EXPORT_TIMEOUT_MS=10000
# 1 = never retry. 429/503 retry ONCE, honouring Retry-After.
OTEL_BSP_MAX_ATTEMPTS=2
OTEL_BSP_RETRY_BACKOFF_MS=1000
OTEL_BSP_MAX_RETRY_WAIT_MS=10000
OTEL_MAX_RESPONSE_BYTES=4096

# Collector destination policy — its own knobs, like INFERENCE_*/BMC_*.
# Self-hosted collectors usually live on private ranges, so both default true
# (a collector on a PUBLIC host still needs at least allow-private semantics:
# link-local/metadata addresses are refused whatever you set here).
OTEL_OUTBOUND_ALLOW_PRIVATE=true
OTEL_OUTBOUND_ALLOW_HTTP=true
OTEL_OUTBOUND_ALLOWLIST=

# Dev aid: keep the last 200 serialized spans in memory for
# GET /api/v1/otel/tail (session + runbook:read). Costs one extra serialization
# per span on every replica; leave off in production.
OTEL_TAIL_RING_ENABLED=false

# Names-only escape hatch, off by default (see the warning above).
RUNBOOK_OTEL_ATTRIBUTE_PARAMS=false
```

Verified at boot, fail-closed: `OTEL_ENABLED=true` with a missing,
unparseable, non-http(s) or credential-bearing endpoint **disables export** and
logs the reason once — it never crashes the API and never sends anywhere.
Tracing is also correlation, both directions: the run detail page shows the run's
trace id (and the API exposes it as `traceParent` on the run DTO), so a ticket
quoting run #123 can be opened directly in Tempo/Jaeger. This is not a trace
backend: there is no span UI in RackMap, no metrics or logs exporter, and no
gRPC/protobuf — OTLP/HTTP-JSON traces only, hand-rolled on purpose
(zero new dependencies).

### MCP server and llms.txt (T4-MCP)

RackMap embeds a [Model Context Protocol](https://modelcontextprotocol.io) server
at `/api/v1/mcp` (JSON-RPC 2.0 over streamable HTTP) so AI agents — Claude, IDE
assistants, your own scripts — can query and operate the fleet through the same
RBAC, approval and audit rules a human is subject to. Hand-rolled on purpose:
zero new dependencies. The full guide, including token scopes and the tool
catalogue, is [MCP for AI agents](mcp.md).

```ini
# Master switch for /api/v1/mcp. Default true, deliberately: with zero MCP
# tokens minted the endpoint answers 401 to everything, so "on" only means
# "an admin MAY create tokens". Set false and the endpoint answers 404 —
# it does not exist. Revocation of existing tokens is immediate (per request).
MCP_ENABLED=true
# Per-token tool-call budget per minute. The threat model is a runaway agent
# loop; a careful one burns 1–2 calls a minute. Only tools/call spends the
# budget — initialize / ping / tools/list are free, so a liveness probe cannot
# starve the token. Exhaustion: HTTP 429 + JSON-RPC -32003 + Retry-After.
MCP_MAX_CALLS_PER_MINUTE=60
# Whether the `dispatch_runbook` tool exists at all. OFF by default: an AI
# agent executing fleet-wide commands is the single scariest thing this
# feature can do, so it is opt-in even for a properly scoped token. When on,
# dispatch still goes through the normal runbook service — approval rules,
# concurrency and audit apply unchanged (a run that needs approval is parked
# as pending_approval, never run).
MCP_RUNBOOK_DISPATCH_ENABLED=false
# Hard cap on one JSON-RPC request body. The MCP spec sets no limit; 64 KB is
# generous for a tool call and cheap to enforce. Oversize → 413.
MCP_MAX_JSON_BYTES=65536
# Hard cap on the number of requests inside one JSON-RPC *batch* array. The body
# cap alone is not enough: a 64 KB batch can still carry dozens of small calls,
# each of which opens a DB connection and performs tool dispatch, so one request
# multiplies into many. Oversize → 413 + JSON-RPC -32600, rejected before any
# member is dispatched. Raise it only if a real client batches legitimately.
MCP_MAX_BATCH_SIZE=10
# Serve the public /llms.txt and /llms-full.txt (plain-text descriptions of
# what RackMap is and which MCP tools exist — the same facts README.md states).
# No personal data, no endpoints, no tokens. Operators who do not want LLM
# crawlers pointed at the deployment set this false (both answer 404).
MCP_LLMS_TXT_ENABLED=true
```

Tokens themselves are minted in Settings → MCP (or `POST /api/v1/mcp-admin/tokens`)
and carry a scope (`mcp:read` / `mcp:operate` / `mcp:runbook`) **on top of** the
creating user's role — the layer adds no new authority. Every call is audited
(`mcp.tool_call`) with tool name and argument NAMES only; argument values
(queries, params) never reach the audit log.

### Files (T5)

Off by default. When `FILES_ENABLED=false` every `/api/v1/files*` route answers
a bare 404 and the sidebar entry is hidden — the feature does not exist. The
full design (three backends, the capability table, the jail, the honest limits)
is [files.md](files.md); this is just the variable list.

```ini
FILES_ENABLED=false

# Absolute parent directories a LOCAL file root may live under, comma-separated.
# The control that decides blast radius: a root is registered AND RE-OPENED
# through it, every time (rotating this list bites without a restart; roots that
# fall out answer errors instead of deleting themselves). Empty = no local roots
# at all. `/proc` `/sys` `/dev` `/run` `/boot` are refused even inside an
# allow-listed parent; a base that is itself a symlink is refused; a base OUTSIDE
# every listed parent is refused — all at registration AND at every open.
FILES_ROOT_ALLOW_DIRS=

# Where version blobs (fm-edit) and archive scratch space (fm-ops) live. Falls
# back to the OS temp dir if it would land inside the checkout; created 0700.
# Core (wave 1) never writes here — the variable exists so enabling later waves
# is an env edit, not a schema change.
FILES_PRIVATE_DIR=

# Listing page size / s3 max-keys / readdir cap per call. Bounded so one browse
# cannot pin a core on a 200k-entry directory. 1..20000
FILES_MAX_LIST=2000

# Hard download cap. Files LARGER than this are refused with 413 BEFORE any byte
# streams — the head/stat is checked first, exactly so a 40 GB file cannot make
# the API hold a response open. 1..8192 MB
FILES_MAX_DOWNLOAD_MB=512

# The buffered-read ceiling: `Vfs.readBytes(path, max)` and the preview path are
# capped at this; bigger files must go through the streaming download. This is
# what protects a 14 GB box from a curious browser tab. It is ALSO the inline-
# preview cap: /preview checks the size before opening the file and answers
# 413 {code, download, maxBytes, bytes} over it, and a Range window is clamped to
# the same limit — an inline response and a 900 MB video must not meet. 1..1024 MB
FILES_MAX_PREVIEW_MB=32

# SSH file roots: how long a connection may take to establish. The SAME
# credentials/host-key policy the Terminal uses connectToServer() with — Files
# adds no second SSH stack. 1000..120000 ms
FILES_SSH_TIMEOUT_MS=20000

# SSH file roots: keep-alive connection pool. A warm browse reuses the
# authenticated connection instead of paying a full handshake per click.
# Reuse is gated on the pinned host key, Server.updatedAt and soft-deletion
# being unchanged (re-checked on EVERY reuse); endpoints without a host-key
# pin are never pooled. false restores a fresh connection per call.
FILES_SSH_POOL_ENABLED=auto
# How long an idle pooled connection stays open before being closed.
# 5000..3600000 ms
FILES_SSH_POOL_IDLE_TTL_MS=120000
# Max pooled connections across all servers (LRU eviction beyond it). 1..64
FILES_SSH_POOL_MAX=8

# Files roots: per-operation cap on a live sftp/local read dir/list. Keeps a
# hung sshd from parking request workers indefinitely.
FILES_READ_DIR_TIMEOUT_MS=15000

# Search (`GET /r/:ident/search`) is a LIVE walk of the root — there is no
# index, because a root points at storage that changes without us. These are the
# budgets ONE query (across all its pages) may cost; a walk that runs out returns
# what it found with `budgetStopped: true` rather than pretending the tree ended.
# Server-owned: no query parameter raises any of them (files.md §17).
# Directories one search may list. 1..100000
FILES_SEARCH_MAX_DIRS=5000

# Entries one search may read across all of its dir listings. 1..2000000
FILES_SEARCH_MAX_ENTRIES=300000

# Wall-clock slice ONE search request gets before it answers with what it found
# (marked partial). Without it one slow ssh root turns a search into a parked
# request worker. 500..120000 ms
FILES_SEARCH_TIME_BUDGET_MS=8000

# Matches per page when `?limit=` is omitted. `?limit=` itself is bounded by the
# route schema at 500 whatever this says, and above 500 is a 400, not a bigger
# response. 1..500
FILES_SEARCH_PAGE_SIZE=100
```

#### Editor & version store (T5 wave 2)

Nine more variables shape the editor and the local version store
([files.md §12](files.md)). Everything here is OFF-or-conservative by design:
with `FILES_EDIT_ENABLED=false` the whole surface 404s even though browsing is
on — "expose bytes" and "expose saves" are different decisions.

```ini
# Tri-state sub-switch: unset/"auto" follows FILES_ENABLED; "true"/"false" pin
# it. When false every /roots/:id/text|versions route 404s and the editor pane
# is hidden — browse-only deployments stay browse-only.
FILES_EDIT_ENABLED=auto

# THE editor cap: GET .../text refuses anything larger with 413 (body carries
# the download URL + an rsync/scp hint). A CodeMirror document is comfortable
# to ~2 MB, and an unbounded buffered read on a 14 GB box is a self-inflicted
# outage (CWE-400). 1024..67108864 bytes
FILES_TEXT_MAX_BYTES=2097152

# Ceiling for ONE version blob — a version of a 256 MB file is already
# pathological, and this is what a hostile/broken writer cannot push past.
# 1024..8589934592 bytes
FILES_VERSION_MAX_BYTES=268435456

# S3 lifecycle `NoncurrentDays` analogue: age-prune noncurrent versions older
# than this (current, pins, newest-real-under-a-marker and restore-causality
# are always protected). 0 disables the age rule. 0..3650 days
FILES_VERSION_KEEP_DAYS=30

# S3 `NewerNoncurrentVersions` analogue: keep the newest N noncurrent versions
# per path regardless of age. AWS caps at 100, so we do too — past 100 nobody
# diffs the 137th revision, they restore a backup. 0..100
FILES_VERSION_KEEP_COUNT=20

# Budget for ALL version blobs on this instance. Over it, each sweep revokes
# protection from oldest-protected-exempt versions until the store fits
# (current pointers and pins are NEVER revoked) and raises an alert event.
# 1 MiB..1 TiB
FILES_STORE_MAX_BYTES=5368709120

# Blob-deletion grace (S3 deletes "asynchronously"): a blob is only unlinked
# when it is unreferenced AND its mtime is older than this — which is what
# makes rows-before-blobs crash-safe and a concurrent diff never lose bytes
# mid-read. 1..10080 minutes
FILES_GC_GRACE_MINUTES=60

# Nightly prune+GC schedule (croner, server local time). GC runs inside this
# sweep; there is no second scheduler. Change "15 4 * * *" to whatever quiet
# hour fits the instance.
FILES_PRUNE_CRON="15 4 * * *"

# Debounce for MACHINE writes (authorKind backup-job): a write inside this
# window is dropped before hashing. 0 = off, the default; a manual editor save
# is never debounced. 0..86400 seconds
FILES_VERSION_MIN_INTERVAL_SEC=0
```

#### Where the version blobs live: `FILES_VERSION_STORE` (optional S3 / RustFS)

The version store's **medium**, not its rules ([files.md §12.1](files.md)).
`local` (the default) is the disk store under `FILES_PRIVATE_DIR` that every
install has always used; `s3` puts the same content-addressed objects in a
self-hosted S3-compatible endpoint — the optional `rustfs` service in
`docker-compose.yml`, or your own RustFS/MinIO/Ceph RGW.

```ini
# local (default) | s3. local needs nothing else set, and is what runs when this
# variable is absent — an upgrade changes nothing.
FILES_VERSION_STORE=local

# --- Required when FILES_VERSION_STORE=s3 (the API refuses to start and names
# each one that is missing; there are no defaults for these on purpose, a
# half-configured version store would silently lose history) ---

# The endpoint, path-style. Inside the compose stack: http://rustfs:9000
# FILES_VERSION_S3_ENDPOINT=http://rustfs:9000
# The bucket. IT MUST ALREADY EXIST: RackMap never creates a bucket, and RustFS
# does not create one on the first PUT either — a write against a missing bucket
# fails with "the bucket does not exist". Create it once, from the RustFS console
# on :9001 or with any S3 client.
# FILES_VERSION_S3_BUCKET=rackmap-versions
# SigV4 region. RustFS/MinIO accept any non-empty value; keep it truthful.
# FILES_VERSION_S3_REGION=us-east-1
# FILES_VERSION_S3_ACCESS_KEY_ID=
# FILES_VERSION_S3_SECRET_ACCESS_KEY=

# --- Optional ---
# Path style endpoint/bucket/key (default true) — what RustFS, MinIO and Ceph
# speak, and the only style that works for an IP-literal endpoint.
# FILES_VERSION_S3_FORCE_PATH_STYLE=true
# Key prefix inside the bucket; default `versions` when unset. Never empty in
# practice, so a shared bucket stays scoped and the GC sweep can only ever see
# RackMap's own keys. Keys look like versions/<hash[0:2]>/<hash>, raw bytes.
# FILES_VERSION_S3_PREFIX=versions
```

**Integrity does not become configurable.** sha256 is still the address,
`readBlob` still re-hashes whatever the endpoint returned and raises
`BlobIntegrityError` on a mismatch, a HEAD miss is still reported exactly like a
stat miss, and a refusal or an unreachable endpoint is deliberately NOT reported
as a missing blob — otherwise one transient 403 would teach the GC sweep that
your history is gone. A write is additionally confirmed by a HEAD (a PUT whose
object cannot be read back fails the commit instead of leaving a row pointing at
nothing). `x-amz-content-sha256` rides on every request, so the endpoint
verifies the body too.

**Switching media is not a migration.** Existing local blobs stay on disk,
unreachable while `s3` is in effect: their versions still list in history,
report `blobPresent: false`, and their bytes come back if you set
`FILES_VERSION_STORE=local` again. Copying across is out of band and not a
one-command `sync`, because the disk layout is `blobs/ab/cd/<hash>` and the
bucket layout is `<prefix>/ab/<hash>` — see files.md §12.1, which also says what
to verify afterwards. There is no UI for the store's totals: `storeUsage()` and
`listBlobs()` exist in code (the GC sweep and the prune report use them).

**Env-only by design.** Unlike Settings → Object Storage (the T3-B
backup/artifact copies, a DB row with a sealed secret), the version store is
infrastructure the process needs at module load: it sits under every version
read, so it is not a per-request config lookup and not editable in the UI. This
credential therefore lives in the environment like `POSTGRES_PASSWORD` does —
protect `.env` accordingly.

**The endpoint must be reachable through the SSRF guard** (the `objectstore`
rule, [Object storage — off-volume backup copies](#object-storage--off-volume-backup-copies-t3-b)). A hostname
on `OBJECTSTORE_OUTBOUND_ALLOWLIST` is exempt from BOTH the https-only and the
private-address rules, so that single entry is what makes `http://rustfs:9000`
on the compose network work — you do NOT need to open
`OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE` or `..._ALLOW_HTTP`, which are shared with
the backup-copy feature and should stay false. `docker-compose.yml` defaults
that variable to `rustfs`; if you set it yourself, keep the endpoint's hostname
in it or version reads fail with `OBJECTSTORE_BLOCKED` naming the variable. Note
what that default means: RackMap will speak plaintext http to a host named
`rustfs` on the internal network. If you do not use the bundled service, set
`OBJECTSTORE_OUTBOUND_ALLOWLIST=` (empty) or your own host list.

```yaml
# docker-compose.yml, in one line: opt in, and the stack gains the service.
# `depends_on: rustfs: {condition: service_healthy, required: false}` is why
# this works both ways — with the profile off, RustFS is not in the project at
# all and the default stack is unchanged.
COMPOSE_PROFILES=versionstore
```

The bundled service is pinned `rustfs/rustfs:1.1.0` (the docs show `latest`;
a moving tag on the thing holding your only copy of file history is a restart
hazard), single-node with `/data` as its only argument, S3 API on 9000 and the
console on 9001 — both published on `127.0.0.1` only, overridable with
`RUSTFS_BIND`/`RUSTFS_HOST_PORT`/`RUSTFS_CONSOLE_BIND`/`RUSTFS_CONSOLE_HOST_PORT`.
Data lives in the named volume `rustfs_data`: the container runs as uid 10001
and a named volume is chowned by the image's entrypoint, which a bind mount is
not. Its credential variables are RustFS's own `RUSTFS_ACCESS_KEY` /
`RUSTFS_SECRET_KEY` (not MinIO's `MINIO_ROOT_*`), fed from compose
interpolation:

```ini
# Set BOTH for anything holding real history — the compose file carries a
# published placeholder pair (same public-in-the-repo status as the demo
# accounts) because compose interpolates every service even when a profile is
# off, so a `${VAR:?…}` there would break the default `make up`.
#   RUSTFS_ROOT_USER=$(openssl rand -hex 8)      # >=8 chars
#   RUSTFS_ROOT_PASSWORD=$(openssl rand -hex 24) # >=8 chars
RUSTFS_ROOT_USER=
RUSTFS_ROOT_PASSWORD=
# Give FILES_VERSION_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY the same pair.
```

Readiness is RustFS's documented `GET :9000/health/ready` (200 only when
storage/IAM/lock are ready), which is what the healthcheck and the API's
`service_healthy` dependency use. Verified against RustFS 1.1.0: image tag and
manifest on Docker Hub, both listeners, the credential variable names, `/data`
as the single-node argument, named-volume ownership under uid 10001, the health
endpoints, and a full put → stat → read → dedup → list → delete round trip
through this exact code path.

```ini
# --- Transfer UI (T5 wave 4). Generates rsync/scp/tar/rclone/aws commands and
# the short pull token; RackMap never runs the commands itself. ---

# Tri-state sub-switch like the editor: unset/"auto" follows FILES_ENABLED.
# Off = the transfer routes 404 and the dialog stays closed; browsing is
# unaffected.
FILES_TRANSFER_ENABLED=auto

# Lifetime of a minted pull token (the curl + ${RACKMAP_TOKEN} flow). It rides
# the API-keys seam: hashed at rest, viewer-scoped, revocable at Profile →
# API tokens. 1..1440 minutes — a transfer credential that outlives the
# transfer is how standing secrets are born, hence the 24 h ceiling.
FILES_TRANSFER_TOKEN_TTL_MIN=15

# Paths per generated request (1..200). A 10 000-argument rsync line is not a
# copy-pasteable command, it is an ARG_MAX incident; the dialog renders one
# block per path, so this bounds the response too.
FILES_TRANSFER_MAX_PATHS=200
```

No variable here grants anything. Who browses (`file.read`), who fetches
(`file.download`), who writes (`file.write`), and who may create roots at all
(`file.manage`) is in [rbac.md](rbac.md) — and a root's own `readOnly` switch
subtracts write verbs per root regardless of role.

#### Mutations & archives (T5 wave 3)

Mutations (`mkdir`/`rename`/`copy`/`move`/`delete`/`batch`/`upload`) need no new
knob beyond the RBAC of the paragraph above; the ten below govern **size and
time**, and the archive ones are the reason a hostile `.zip` cannot take the box
down ([files.md §13](files.md)). Every breach is `413 ARCHIVE_LIMIT` with
`details.cap` naming the exact variable to raise.

```ini
# Upload total for ONE multipart request, counted on bytes OBSERVED while the
# body is pumped (a client-declared length, or an outrageous Content-Length, is
# refused before the body is read). Kept equal to FILES_MAX_DOWNLOAD_MB so what
# you can pull is what you can push. 1..8192 MB
FILES_MAX_UPLOAD_MB=512

# Size of one archive, in BOTH directions: the largest artefact compress may
# write and the largest file extract may read (checked against the declared size
# first, then against observed bytes). 1 MiB..8 GiB
FILES_MAX_ARCHIVE_BYTES=2147483648

# Sum of member bytes for ONE extract/`?as=` stream — the zip-bomb ceiling
# (CWE-400/409). Cross-checked twice: against the lengths the container declares
# and again against bytes actually produced, so a lying header stops at the
# first byte past the limit. 1 MiB..16 GiB
FILES_MAX_EXTRACTED_BYTES=4294967296

# Max inflated/compressed ratio for a single entry, judged once the entry is
# big enough to judge (a 30 KB member cannot prove anything). A 200:1 ceiling
# passes real text/logs and stops the 1000:1 synthetic bombs. 2..100000
FILES_MAX_ENTRY_RATIO=200

# Member count per archive. 100k files is a lot of legitimate config tree and
# still bounded CPU/inodes on a shared box. 1..10000000
FILES_MAX_ENTRIES=100000

# Directory members per archive. Independent of ENTRIES because a directory-only
# flood is its own attack (inode exhaustion without a single byte of content).
# 1..1000000
FILES_MAX_DIRS=10000

# Path depth per member — the same ceiling `tree` uses, plus the practical
# reason: deep paths fail on PATH_MAX *mid-write*, which is how a partial
# extraction happens. 1..32
FILES_MAX_DEPTH=32

# UTF-8 byte length of one member name. 255 is Linux NAME_MAX; a longer name
# cannot be created locally, so refusing it early is honesty, not a limit.
# 16..4096
FILES_MAX_MEMBER_NAME_BYTES=255

# Wall-clock deadline for ONE pack/unpack, checked between members. A tar bomb
# that stays under every byte cap still has to stop. 5..3600 seconds
FILES_EXTRACT_DEADLINE_SEC=300

# s3 has no rename, so renaming a "directory" is copy+delete per key. This is
# how many keys one such rename may touch; above it the request is REFUSED with
# 409 rather than left half-moved. 1..100000
FILES_S3_RENAME_MAX_KEYS=5000
```

Nothing here replaces `FILES_ENABLED`/`FILES_EDIT_ENABLED`: off is off, and a
root's `readOnly` flag rejects every mutation with 409 before any of these caps
are consulted.

#### Scheduled backups (T5 wave 5)

The Jobs subsystem (`files.md` §15, `api.md` Files → jobs block) reads exactly
the eleven variables below. Nothing here grants anything — writes are the
`file.backup` verb, reads `file.read` — and every cap below is a CEILING a
per-job option may only lower. All defaults shown are what ships.

```ini
# Master switch for backup jobs, UNDER FILES_ENABLED (it means nothing without
# it). Off — the default — and /api/v1/files/jobs* answers 404, the nav entry
# is gone and /me carries features.backupEnabled=false.
FILES_BACKUP_ENABLED=false

# Shortest interval a schedule may fire at, measured between the next 5
# scheduled instants; a tighter expression is a 400 at save time, never an
# incident at 03:00. 1..1440 minutes
FILES_BACKUP_MIN_INTERVAL_MIN=5

# Files one run may copy before it stops as partial + stopReason "maxFiles".
# A job's options.maxFiles may only LOWER this. 1..5000000
FILES_BACKUP_MAX_FILES=200000

# The same ceiling in bytes (64 GiB). partial + stopReason "maxBytes"; a run
# that stops early SAYS so — a backup whose completeness is a guess is worth
# nothing at restore time. 1048576..68719476736
FILES_BACKUP_MAX_BYTES=68719476736

# Wall-clock budget per run; over it the run aborts as deadline/partial and
# the job lease frees. Unbounded lets one stalled ssh root hold its schedule
# forever. 1..1440 minutes
FILES_BACKUP_TIMEOUT_MIN=120

# Where compressed runs stage the archive before placing it on the destination
# (hash + size off-destination, so a crash never leaves a file that looks like
# a good backup). The dir is <this>/<name> under the sensitive-parent rule the
# version store uses: "" — the default — means the OS temp dir; a configured
# path inside the checkout is refused the same way (a scratch volume that can
# be committed is a secret leak). If even the fallback throws, the run streams
# straight to the destination instead, and the verification rules do not
# change — staging is an optimization, not the safety mechanism.
FILES_BACKUP_TEMP_DIR=

# N consecutive failed runs before the job pages the alert channels once
# (dedup key rackmap:files:backup:<id>; a later non-failed run resolves it).
# One transient failure pages nobody; a silently-dead nightly pages. 1..100
FILES_BACKUP_ALERT_AFTER_FAILURES=2

# How many run ROWS each job's history keeps (the newest survive; files are
# untouched — per-job keep is rotation, this is bookkeeping). 5..10000
FILES_BACKUP_RUN_KEEP=200

# How often every replica re-reads the enabled jobs and re-arms croners
# (schedule edits and deletes propagate through this loop). 5000..3600000 ms
FILES_BACKUP_RECONCILE_INTERVAL_MS=60000

# Per-item detail rows a run records (a longer list stores the head and marks
# detailTruncated — the UI says when the list is not the whole truth). 1..10000
FILES_BACKUP_DETAIL_MAX_ITEMS=200

# Entries ONE POST /jobs/preview may examine before it reports truncated +
# stopReason "scan-budget" with the partial honest numbers. 100..2000000
FILES_BACKUP_PREVIEW_SCAN_MAX=100000
```

Note what is NOT here: the archive caps (`FILES_MAX_ARCHIVE_BYTES`,
`FILES_MAX_ENTRIES`, …) apply to job-produced archives through the same
`archiveCaps()` as browser compresses — breach is a failed run, not a new knob —
and there is deliberately **no retry/backfill switch**: a missed fire is never
made up, which is the same policy report schedules took and for the same
reason.

### Bulk / fleet actions (T2-3)

```ini
# Largest host set one bulk action may touch. Over the cap the API REFUSES the
# request with the count named — it never quietly truncates, because a silently
# shortened fleet action would leave operators believing hosts were tagged,
# muted or scanned when they never were.
BULK_MAX_TARGETS=200
# SSH-bound bulk operations (patch scan) fan out at this width (1–50). Same
# default as the fleet patch scan, the closest workload.
BULK_CONCURRENCY=5
```

### SSL certificate scan

```ini
# 5-field cron, API process local time.
SSL_SCAN_CRON=0 6 * * *
```

### Ops automation

```ini
# Fleet patch scan (pending / security updates, reboot-required), N hosts at a time.
PATCH_SCAN_CRON=0 3 * * *
PATCH_SCAN_CONCURRENCY=5
# Container/workload inventory sweep. OPT-IN and OFF by default: each sweep is
# a fresh read-only SSH exec per host, and container inventories change on
# deploys, not on clocks — "Discover now" answers when asked. Turn this on only
# if you want the inventory kept fresh without anyone asking.
CONTAINER_SCAN_ENABLED=false
# Interval between sweeps when enabled (min 300000).
CONTAINER_SCAN_INTERVAL_MS=21600000
# Hosts scanned at a time (1–50).
CONTAINER_SCAN_CONCURRENCY=5
# Nightly configuration snapshot for drift detection; snapshots kept per server.
DRIFT_SCAN_CRON=30 3 * * *
DRIFT_SNAPSHOT_KEEP=30
# Compliance policy fleet sweep (T2-4). OPT-IN and OFF by default, unlike the
# nightly drift scan: a compliance sweep is a fresh read-only SSH exec against
# every host, and its output (a score nobody is obliged to read) pays for that
# cost only when someone looks at it. Manual "Scan now" — per host or fleet —
# always works whatever this is set to. Each run takes the `compliance:scan`
# job lock, so multiple replicas never sweep the fleet twice for one tick.
COMPLIANCE_SCAN_ENABLED=false
# 5-field cron expression for that sweep.
COMPLIANCE_SCAN_CRON=0 4 * * *
# How often expired temporary accounts / SSH keys are revoked on their hosts.
ACCESS_EXPIRY_SWEEP_INTERVAL_MS=60000
# Scrape port advertised by GET /api/v1/prometheus/sd (node_exporter default).
PROMETHEUS_SD_DEFAULT_PORT=9100
```

### Seed (`prisma/seed.ts` only)

```ini
SEED_ADMIN_EMAIL=admin@example.com
SEED_ADMIN_PASSWORD=Change-Me-Now-123!
```

The seed only acts on an empty database. With `NODE_ENV=production` it refuses a
published default (such as `Change-Me-Now-123!` or `Admin123!`) or anything shorter
than 12 characters, and the API container stops.

`SEED_DEMO_DATA` creates demo accounts (`editor@`/`viewer@`) and sample servers.
Never in production — the credentials are published in this repository. Outside
production, demo data is always seeded.

```ini
# SEED_DEMO_DATA=false
```

### Bare-metal static serving

```ini
# Single-process bare-metal: serve web dist from api
SERVE_STATIC_DIR=
```

Point it at `<repo>/apps/web/dist` to let the API process serve the built web app,
instead of running a separate web server.

### apps/web (Vite build-time only)

```ini
# Leave empty for same-origin via proxy
VITE_API_URL=
```

### Licencia licensing & subscription

```ini
# Licencia Server URL (e.g. http://host.docker.internal:3003 in Docker or https://licencia.example.com)
LICENCIA_URL=
LICENCIA_API_KEY=
LICENCIA_LICENSE_KEY=
LICENCIA_PUBLIC_KEY=
```

Checkout / billing — there is no payment gateway integration. Checkout is
admin-only in both modes.

| `BILLING_MODE` | Behaviour |
|----------------|-----------|
| `disabled` (default) | `POST /checkout/complete` returns 501, and in production a license key is only accepted when Licencia (`LICENCIA_URL` or `LICENCIA_PUBLIC_KEY`) can verify it |
| `simulated` | Marks orders paid without taking payment and accepts any key string. Local demos only — never on a reachable instance |

```ini
BILLING_MODE=disabled
```

### Advanced

| Variable | Default | Description |
|----------|---------|-------------|
| `DOCKER_HOST_OVERRIDE` / `HOST_GATEWAY` | — | The address used when a server's IP is loopback and the API runs in a container. By default it is detected from `host.docker.internal` or the default route |

---

## Checking your configuration

```bash
make doctor          # host-side checks: Docker, compose, .env mode, ports, WEB_ORIGIN
docker compose config -q   # what `make doctor` runs to validate interpolation
make credentials     # the URL and the seeded admin login from .env
```

`make doctor` warns about the failure modes that are invisible until sign-in: a
`.env` that is not mode 600, a `PORT` or `POSTGRES_HOST_PORT` already taken by
something else, a `WEB_ORIGIN` that disagrees with `PORT`, and a `NODE_ENV` that is
not `production` (which seeds demo accounts with published credentials).
