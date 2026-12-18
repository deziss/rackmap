# Contributing to RackMap

Thanks for taking the time to contribute. This document covers everything you need to get a change merged.

## Code of Conduct

This project ships a [Code of Conduct](CODE_OF_CONDUCT.md). By participating you agree to uphold it.

## Ways to contribute

- **Report a bug** — use the [bug report template](https://github.com/deziss/rackmap/issues/new?template=bug_report.yml). Include your deployment mode (Docker or bare metal), RackMap version, and the relevant logs.
- **Request a feature** — use the [feature request template](https://github.com/deziss/rackmap/issues/new?template=feature_request.yml). Describe the operational problem, not just the proposed solution.
- **Improve documentation** — corrections to `README.md`, `USER_GUIDE.md`, and `MIGRATION.md` are always welcome.
- **Submit code** — see below.

> **Never open a public issue for a security vulnerability.** Follow the [Security Policy](SECURITY.md) instead.

## Development setup

**Prerequisites:** Node.js 24 (the version used by CI and the Docker images), pnpm 10 (`corepack enable pnpm`), and
PostgreSQL 18. SQLite is not supported.

```bash
git clone https://github.com/deziss/rackmap.git
cd rackmap
pnpm install

# 1. A local PostgreSQL 18, e.g. in Docker (use -p 127.0.0.1:5433:5432 if 5432 is taken, and adjust the URLs)
docker run -d --name rackmap-dev-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:18
docker exec rackmap-dev-pg psql -U postgres \
  -c 'CREATE DATABASE server_inventory' \
  -c 'CREATE DATABASE server_inventory_test' \
  -c 'CREATE DATABASE server_inventory_shadow'

# 2. API configuration — the API and the Prisma CLI read apps/api/.env
cp apps/api/.env.example apps/api/.env
echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)" >> apps/api/.env
echo "APP_ENCRYPTION_KEY=$(openssl rand -base64 32)" >> apps/api/.env
# These two fill in the blanks the example leaves: dotenv takes the last value for a key,
# so the appended lines win. Everything else is already set for this layout — PORT=3001
# (the Vite dev server proxies /api and /health there) and a DATABASE_URL pointing at
# postgres:postgres@localhost:5432/server_inventory.

# 3. Schema and seed data
pnpm --filter @inv/api db:generate
pnpm --filter @inv/api db:deploy
pnpm --filter @inv/api db:seed    # the SEED_ADMIN_* admin, plus demo editor/viewer accounts (see prisma/seed.ts)

pnpm dev   # API on :3001, web on http://localhost:5173
```

The root `.env` is Docker Compose's, and the API never reads it — see
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#1-which-file-goes-where). Outside production the seed accepts the
example admin password and always adds demo accounts, so never point a development `apps/api/.env` at a real
database.

`apps/api/src/env.ts` loads the file with dotenv's `override` flag on, so a value in `apps/api/.env` beats the same
variable exported in your shell. To point a run somewhere else, edit the file rather than exporting.

## Project layout

```
apps/api/         Hono REST API, Prisma schema and migrations, WebSocket SSH, background jobs
apps/web/         React + Vite SPA (TanStack Router/Query, shadcn/ui)
packages/shared/  Zod schemas, permissions (RBAC), license features, and constants shared by both apps
contrib/          Ansible inventory, Prometheus config, Grafana dashboard
e2e/              Playwright end-to-end specs
```

## Tests

The API suite (about 1,300 tests, Vitest) runs against a real PostgreSQL database:

```bash
export TEST_DATABASE_URL="postgresql://postgres:postgres@localhost:5432/server_inventory_test?schema=public"
pnpm test
```

- The database name **must end in `_test`**. The suite refuses anything else, because it brings the schema up to date
  with `prisma db push` and **truncates every table** once per run. Unset, it defaults to
  `postgresql://postgres:postgres@localhost:5432/server_inventory_test`.
- Spec files run one at a time, each in its own fork, and share that database, so each file seeds the rows it needs.
- CI runs the same suite against a `postgres:18` service. Tests must pass; do not skip or disable a test to get a
  green build.

## Before you open a pull request

Run the full local gate — CI runs the same commands, in this order:

```bash
pnpm build       # first: generates apps/web/src/routeTree.gen.ts (not committed), which typecheck needs
pnpm typecheck   # type-checks every workspace
pnpm test        # needs TEST_DATABASE_URL (see above)
pnpm e2e         # optional; Playwright against a running instance at http://localhost:3123 (playwright.config.ts)
```

`make build`, `make typecheck`, and `make test` are thin wrappers around the first three, if you prefer them.

## Database changes and migrations

Migrations live in `apps/api/prisma/migrations/` and are applied with `prisma migrate deploy` (the Docker image does
this on every start). To change the schema:

1. Edit `apps/api/prisma/schema.prisma`.
2. Generate the SQL with `prisma migrate diff`, writing the file with **`--output`**. Do not use shell redirection
   (`> migration.sql`): it can capture tool output or leave a partial file when the command fails. A truncated
   migration once shipped that way.

   ```bash
   cd apps/api
   export SHADOW_DATABASE_URL="postgresql://postgres:postgres@localhost:5432/server_inventory_shadow?schema=public"
   NAME=$(date -u +%Y%m%d%H%M%S)_add_widget_table
   pnpm exec prisma migrate diff \
     --from-migrations prisma/migrations \
     --to-schema prisma/schema.prisma \
     --script --output /tmp/migration.sql
   mkdir prisma/migrations/$NAME && mv /tmp/migration.sql prisma/migrations/$NAME/migration.sql
   ```

   The shadow database is scratch space that Prisma wipes; never point it at real data. Prisma 7 has no
   `--shadow-database-url` flag: it reads `SHADOW_DATABASE_URL` through `prisma.config.ts`, so the export above is
   what takes effect. It also renamed `--to-schema-datamodel` to `--to-schema`. Prisma refuses to run when the
   shadow and main URLs name the same database, so `DATABASE_URL` must point somewhere else.
3. Read the generated SQL, then apply it to your dev database with `pnpm --filter @inv/api db:deploy`.
4. Confirm there is no drift left. This is the check CI runs, and it fails the build on any difference (exit code 2):

   ```bash
   pnpm exec prisma migrate diff \
     --from-migrations prisma/migrations \
     --to-schema prisma/schema.prisma \
     --exit-code
   ```

Never edit a migration that has been released; add a new one instead.

## Branches and commits

Branch from `main` using a descriptive prefix:

```
feat/ssl-wildcard-grouping
fix/metrics-gpu-null-temp
docs/deployment-postgres
chore/bump-prisma
```

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(servers): add sticky hostname column
fix(ssh): fall back to keyboard-interactive when key auth is rejected
docs(readme): document VAULT_PASSPHRASE unlock modes
chore(deps): bump prisma to 6.2
```

Common scopes: `api`, `web`, `shared`, `db`, `ssh`, `ssl`, `servers`, `services`, `logs`, `auth`, `cron`,
`heartbeats`, `runbooks`, `alerts`, `systemd`, `patches`, `drift`, `access-grants`, `ops`, `ci`, `docker`.

## Pull request checklist

- [ ] `pnpm build`, `pnpm typecheck`, and `pnpm test` all pass
- [ ] New or changed behaviour is covered by a test where practical
- [ ] Database changes include a migration generated with `prisma migrate diff --output`, and the drift check passes
- [ ] New permissions go in `packages/shared/src/permissions.ts`, and new license features in
      `packages/shared/src/schemas/license.ts`, with the RBAC table in `docs/rbac.md` and the
      licensing table in `docs/licensing.md` updated
- [ ] New environment variables are added to `apps/api/src/env.ts`, `docs/CONFIGURATION.md`, the README configuration
      table, and, if Docker users need them, the api service's `environment` list in `docker-compose.yml` (as a bare
      key, not `${VAR:-}`). The two `.env.example` files stay minimal — add to them only a setting a first run needs
- [ ] User-facing changes are reflected in `USER_GUIDE.md`; breaking changes in `MIGRATION.md`
- [ ] No secrets, real hostnames, internal IP addresses, or customer data in code, fixtures, tests, or screenshots
      (use `example.com` and the documentation ranges `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`)
- [ ] `CHANGELOG.md` updated under `## [Unreleased]`

## Things that will block a merge

- Committing a real `.env`, private key, certificate, or database file
- Screenshots or test fixtures containing production hostnames, IPs, or account names
- Schema changes without a migration, or a migration that fails the drift check
- Disabling a test rather than fixing it

## License

By contributing, you agree that your contributions are licensed under the
[GNU AGPL-3.0](LICENSE), the same license that covers this project. The repository is
`AGPL-3.0-only` — declared as `"license": "AGPL-3.0-only"` in the root and every workspace
`package.json`, and as the full canonical GNU text in [`LICENSE`](LICENSE) (the file must stay
byte-identical to <https://www.gnu.org/licenses/agpl-3.0.txt>; GitHub's license detector
fingerprints it, and a reflowed or trimmed copy reports `NOASSERTION` instead of AGPL-3.0).

### SPDX headers

Source files do **not** carry license headers today, and we are not mass-editing the ~370
TypeScript, TSX, Python and `.mjs` files to add them. The convention going forward, one line at
the top of a new file:

```ts
// SPDX-License-Identifier: AGPL-3.0-only
```

Add it when you are already editing a file's first lines; do not open a header-only PR. If a
separately-licensed tree is ever introduced (the `ee/` proposal in
[docs/open-core.md](docs/open-core.md)), files in it use that tree's identifier instead —
headers are how the boundary stays auditable.
