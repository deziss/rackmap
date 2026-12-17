FROM node:24-alpine AS base
RUN corepack enable pnpm

# ── deps ─────────────────────────────────────────────────────────────────────
FROM base AS deps
WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/api/package.json ./apps/api/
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

# ── runtime ───────────────────────────────────────────────────────────────────
FROM node:24-alpine AS runtime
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
