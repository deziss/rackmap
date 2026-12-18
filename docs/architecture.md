# 🏗️ Architecture

How RackMap is laid out, how the three things that touch your hosts actually flow, and
what it is built from.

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

## Tech stack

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
