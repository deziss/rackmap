FROM node:24-alpine AS base
RUN corepack enable pnpm

# The default target of this file builds the FREE product: `docker build
# apps/api` (or `docker compose build api`) exports the final `runtime` stage
# below, which contains no `ee/src` at all — that is the artefact-level form
# of "the open core ships zero enterprise code" (docs/open-core.md,
# Appendix A). Enterprise licensees build their own image with
# `--target runtime-ee` (last stage; see notes there). Dockerfile COPY cannot
# be conditioned on a build arg, so which tree ships is expressed by stage
# choice, not an ARG.

# ── deps ─────────────────────────────────────────────────────────────────────
FROM base AS deps
WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/api/package.json ./apps/api/
# Only the enterprise workspace's manifest, never its source — in every build,
# including the free one. This is not a leak, it is pnpm: `ee` is a member of
# the workspace, so pnpm-lock.yaml records it as an importer and
# `pnpm install --frozen-lockfile` refuses to run unless ee/package.json is
# present to match. One metadata file, zero code: the install creates a
# node_modules/@inv/ee link whose entry point (ee/src/index.ts) does not exist
# in this stage, so the core's guarded import fails and the process serves the
# free product. Deliberately NOT copied here: ee/LICENSE or any other ee/ file,
# because the loader's checkout fallback probes for ee/src/index.ts and a free
# image must not present anything resembling an enterprise tree.
COPY ee/package.json ./ee/
# --frozen-lockfile: the image must be reproducible. A build that silently
# resolves different versions than the lockfile is not the thing that was tested.
#
# The retry is not superstition: the most common first-build failure on a home
# or corporate connection is a flaky registry, and pnpm aborts the whole install
# on one EAI_AGAIN/ETIMEDOUT — minutes of downloading thrown away, reported by
# docker as a build failure that reads like a broken app. The lower concurrency
# is for the same reason: 16 parallel sockets is what pushes a weak link over.
# If every attempt fails the build still fails, loudly — this only absorbs a
# blip, it does not paper over a real outage.
RUN for attempt in 1 2 3; do \
      pnpm install --frozen-lockfile \
        --fetch-retries 5 \
        --fetch-retry-maxtimeout 120000 \
        --network-concurrency 8 \
      && exit 0; \
      echo "pnpm install failed (attempt $attempt of 3) — retrying in 15s..." >&2; \
      sleep 15; \
    done; \
    echo "pnpm install failed three times. If the log shows EAI_AGAIN or" >&2; \
    echo "ETIMEDOUT the npm registry was unreachable — check your network or" >&2; \
    echo "proxy and run 'make up' again." >&2; \
    exit 1

# ── build ─────────────────────────────────────────────────────────────────────
FROM deps AS builder
WORKDIR /app
COPY packages/shared ./packages/shared
COPY apps/api ./apps/api
RUN pnpm --filter @inv/shared build
RUN pnpm --filter @inv/api build

# Generate Prisma client
RUN pnpm --filter @inv/api exec prisma generate

# NOTE: the runtime image still carries devDependencies.
#
# `pnpm deploy --prod` prunes them correctly, but under pnpm's isolated
# node_modules layout the generated Prisma client ends up unreachable from the
# pruned tree (`Cannot find module '.prisma/client/default'`), and the Prisma
# CLI — needed at start for `migrate deploy` — is itself a devDependency.
# Shipping a slightly larger image is preferable to shipping a broken one, so
# the full dependency tree is copied below. Revisit when Prisma's pnpm story
# improves.

# ── runtime-ee (opt-in: docker build --target runtime-ee) ────────────────────
# The Enterprise Edition image, for licensees who build their own. Same core
# bundle as `runtime` (built by the same `builder` stage) plus the commercially
# licensed `ee/` tree, so the core's guarded dynamic import resolves and
# registerEnterprise() mounts the enterprise surfaces.
#
# Note what is NOT copied here: pnpm-workspace.yaml is not needed again, and
# nothing from ee is compiled into apps/api/dist — `pnpm --filter @inv/api
# build` produces the identical core bundle in both products (its only trace of
# ee is the loader's specifier string). That identity is the point: the free
# artefact is not a crippled build, it is the same build without the tree.
#
# Because `ee/src` is loaded as TypeScript source (its `exports` field points at
# src/index.ts and it imports core modules as `@inv/api/src/…`), this stage runs
# the server from source under tsx rather than from dist, exactly as vitest does
# in CI. Running dist core + source ee would give every core module two live
# instances — two Prisma clients, two module-level registries — and the
# sign-in-enforcement hooks the core reads would not be the ones ee bound. Only
# the preflight/seed/migrate steps keep running from dist.
#
# Three conditions must all hold for enterprise surfaces to come up, and none
# of them is a capability check inside ee:
#   1. this stage was selected at build time (otherwise ee/src does not exist);
#   2. ENTERPRISE_ENABLED=true is set, else the loader short-circuits before it
#      touches the module system;
#   3. the deployment's licence tier enables the feature, checked per request by
#      the gate services in AGPL core code.
# Run this image without (3) and the gated surfaces answer 403/404 exactly as a
# free host does: the tree ships capabilities, not entitlements.
FROM node:24-alpine AS runtime-ee

ENV NODE_ENV=production
ENV PYTHONDONTWRITEBYTECODE=1

WORKDIR /app

RUN corepack enable pnpm && apk add --no-cache postgresql18-client openssh-keygen

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/pnpm-workspace.yaml ./
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/ee/node_modules ./ee/node_modules
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/prisma ./apps/api/prisma
COPY --from=builder /app/apps/api/prisma.config.ts ./apps/api/prisma.config.ts
COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/src ./apps/api/src
COPY --chmod=755 apps/api/entrypoint.sh ./apps/api/entrypoint.sh
COPY ee ./ee
COPY LICENSE ./LICENSE
COPY ee/LICENSE ./ee/LICENSE
COPY LICENSE-image.txt ./LICENSE.txt

# tsx must be importable before node evaluates the entry point, and the
# ee/api packages resolve TypeScript sources rather than a bundle.
ENV NODE_OPTIONS="--import tsx"

WORKDIR /app/apps/api

RUN mkdir -p /data /backups && chown -R node:node /app /data /backups
VOLUME ["/data"]

ENV PORT=3001
EXPOSE 3001

USER node

ENTRYPOINT ["./entrypoint.sh"]
CMD ["sh", "-c", "node dist/preflight.js && node prisma/ensure-baseline.mjs && pnpm exec prisma migrate deploy && node dist/seed.js && node src/index.ts"]

# ── runtime ──────────────────────────────────────────────────────────────────

FROM node:24-alpine AS runtime
# LAST stage on purpose: `docker build` without --target exports THIS stage, so
# the default artefact of this repository is the free product. Keep `runtime`
# last when editing; moving `runtime-ee` below it would silently change what a
# plain `docker build` publishes.
#
# pg_dump for the scheduled backups (services/backup.service.ts). Its major
# version must be >= the server's: pg_dump refuses to dump a newer server.
# postgresql18-client is in Alpine 3.23+; node:24-alpine is currently 3.24.
# openssh-keygen supplies ssh-keygen: the SSH certificate authority (services/
# ssh-ca.service.ts) delegates every byte of certificate cryptography to it
# rather than hand-rolling the wire format, so the CA is unavailable without it.
# The -keygen subpackage is deliberate: plain `openssh` is a metapackage that also
# installs an sshd server, which this container has no business running.
# Outbound SSH itself uses the ssh2 library and needs none of this.
RUN corepack enable pnpm && apk add --no-cache postgresql18-client openssh-keygen
WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/pnpm-workspace.yaml ./
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/prisma ./apps/api/prisma
# Prisma 7 moved the CLI's connection URL out of schema.prisma and into this
# file. `migrate deploy` below cannot find a database without it.
COPY --from=builder /app/apps/api/prisma.config.ts ./apps/api/prisma.config.ts
COPY --chmod=755 apps/api/entrypoint.sh ./apps/api/entrypoint.sh

WORKDIR /app/apps/api

# /data holds the SSH keys the operator drops in (and, on installs upgraded from
# SQLite, the old inventory.db); /backups receives the pg_dump backups. Both must
# be writable by the unprivileged user the process runs as.
RUN mkdir -p /data /backups && chown -R node:node /app /data /backups
VOLUME ["/data"]

# No DATABASE_URL default: the database is PostgreSQL, and a baked-in URL could
# only ever be wrong. entrypoint.sh builds it from POSTGRES_* at start, with the
# password percent-encoded — see the comment there for why that cannot be done
# in docker-compose.yml.
ENV PORT=3001
EXPOSE 3001

# Drop root. Nothing here needs privileged ports or privileged files.
USER node

# `migrate deploy` applies the committed migration history and refuses to
# proceed on drift. The previous `db push --accept-data-loss` silently dropped
# columns, and it meant the Docker and systemd paths built different schemas.
#
# ensure-baseline adopts databases created by the old `db push` image into the
# migration history first, so an upgrade does not abort on "table already
# exists". Seeding is idempotent and self-limiting (see seed.ts).
ENTRYPOINT ["./entrypoint.sh"]
CMD ["sh", "-c", "node dist/preflight.js && node prisma/ensure-baseline.mjs && pnpm exec prisma migrate deploy && node dist/seed.js && node dist/index.js"]
