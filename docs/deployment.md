# 🚀 Deployment

Upgrading between versions — including the 0.8.x and SQLite jumps — is
[MIGRATION.md](../MIGRATION.md); running it locally to hack on it is
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Docker Compose (recommended)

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

## Bare metal / VPS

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
let the API serve it. [MIGRATION.md](../MIGRATION.md#option-b-bare-metal--systemd-deployment-host-postgresql-18) has a
full walkthrough, including the PostgreSQL 18 apt repository and an Nginx example.

## Upgrading from 0.8.x (and from SQLite)

1.0.0 has breaking changes. SQLite is gone, `POSTGRES_PASSWORD` is now required, and some permissions and license
checks have moved. Follow the checklist in [MIGRATION.md](../MIGRATION.md#upgrading-08x--100) before pulling the new
images. It covers copying an existing SQLite database into PostgreSQL with
`pnpm --filter @inv/api db:migrate:postgres`.

## Backups & restore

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

## Multiple replicas

Background jobs (probes, alerts, backups, scans, sweeps) take a lease row in the database before running, so each job
runs on exactly one replica. No configuration is needed; `JOB_LOCK_TTL_MS` controls how quickly another replica takes
over from one that died.

---

## 🔄 CI/CD & Container Images

Two GitHub Actions workflows ship with the repository:

- **[`ci.yml`](../.github/workflows/ci.yml)** — on every push to `main` and every PR, against a PostgreSQL 18 service: a
  migration drift check (`prisma migrate diff --exit-code`), build, typecheck, and the full test suite
- **[`docker-publish.yml`](../.github/workflows/docker-publish.yml)** — build and publish multi-stage production images

| Trigger | Result |
|---------|--------|
| Push to `main` | Images tagged `latest` and `sha-<commit>` |
| Git tag `v*.*.*` | Images tagged with the semantic version (`1.0.0`, `1.0`) |
| Pull request | Test build of both containers, nothing pushed |
| Manual dispatch | Choose target registries via `push_to_dockerhub` / `push_to_ghcr` |

**Registries**

- **GHCR** — zero configuration via `GITHUB_TOKEN`. Images: `ghcr.io/<owner>/rackmap/api` and `ghcr.io/<owner>/rackmap/web`
- **Docker Hub** — enabled when `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` repository secrets are set
