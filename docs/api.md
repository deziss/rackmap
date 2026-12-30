# 🔌 API Overview

Create a key with the least privilege that works — see
[API keys and integrations](./integrations.md). The full who-may-do-what matrix is in
[roles and permissions](./rbac.md).

Every endpoint requires an authenticated Better Auth session cookie or an `Authorization: Bearer sk_…` API key,
except `/health/*`, `/api/auth/*`, `/api/v1/public/config`, and the heartbeat check-in `/api/v1/ping/:token`.
Role notes below are the minimum role; "Pro" marks a license feature. Root actions accept an optional
`X-Sudo-Password` header (never stored) when the stored password is rejected by sudo.

## Machine-readable spec and docs UI

- `GET /api/openapi.json` — the OpenAPI 3.1 document for every route in the table below. Unauthenticated;
  it contains no secrets (a test enforces that).
- `GET /api/docs` — a self-hosted HTML reference for the same document. No CDN, no third-party assets.
- The spec is generated from the live router, not handwritten: `pnpm --filter @inv/api openapi:generate`
  (from the repo root; needs a dev database) regenerates it and fails if a mounted route would be dropped.
  Regenerate it in the same PR as any route change.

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
GET    /api/v1/servers/:id/os-users/:username/aging   Password status and expiry (never the hash)
PATCH  /api/v1/servers/:id/os-users/:username/aging   Password ageing, account expiry, force change (chage)
GET    /api/v1/servers/:id/os-groups             List groups, members, root-equivalent flag
POST   /api/v1/servers/:id/os-groups             Create a group
PATCH  /api/v1/servers/:id/os-groups/:group      Add/remove members, rename
DELETE /api/v1/servers/:id/os-groups/:group      Delete a group
GET    /api/v1/servers/:id/access/policy         Effective sshd login rules and login.defs defaults
POST   /api/v1/servers/:id/access/check          Can this user read/write/execute this path? (admin)
POST   /api/v1/servers/:id/access/audit          Scan for setuid, world-writable, unowned files (admin)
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
# Fleet onboarding (T3), admin-only. discovery:read / :scan / :promote / :ignore
# No route in either family is delegated by role: a scan sends packets, promotion
# writes inventory, a sync config holds a live provider token.
GET    /api/v1/discovery/limits          This install's ceilings + allow posture (the UI validates against this)
POST   /api/v1/discovery/scans           Start a scan {cidr, ports, sshBannerPorts?} -> 202 (6/min/user)
                                          400 INVALID_CIDR | 403 OUTBOUND_BLOCKED | 413 SCAN_TOO_LARGE | 503 DISABLED
GET    /api/v1/discovery/scans[/:id]     History + live progress (probesDone / totalProbes / reachableCount)
POST   /api/v1/discovery/scans/:id/cancel  Durable DB flag + local signal, both
GET    /api/v1/discovery/scans/:id/results  ?reachableOnly=&promotionState=new|promoted|ignored
                                          Rows carry knownServerId/Hostname for side-by-side triage
POST   /api/v1/discovery/results/promote {resultIds, hostname?, username?, locationId?, purpose?} — NO credential field
                                          201 if anything was created, else 200 with per-result reasons
POST   /api/v1/discovery/results/ignore  {resultIds, reason?} — durable per (address, port)
GET    /api/v1/discovery/ignored         The suppression set
DELETE /api/v1/discovery/ignored/:address/:port

# Cloud inventory sync (cloudSync:read / :manage / :run). A credential travels once
# and returns never: no endpoint here reads one back.
GET    /api/v1/cloud-sync/providers      Implemented dialects + requiredCredentialKeys + maturity ("full" | "beta")
GET    /api/v1/cloud-sync/configs        List; `hasCredential` only
POST   /api/v1/cloud-sync/configs        Create {name, provider, cloudProviderName?, regions?, credential?, endpointOverride?}
GET    /api/v1/cloud-sync/configs/:id
PUT    /api/v1/cloud-sync/configs/:id     Omitted credential = unchanged; null = cleared; provider change refused
DELETE /api/v1/cloud-sync/configs/:id     Servers it created STAY (they are inventory)
POST   /api/v1/cloud-sync/configs/:id/test  One authenticated list call; names the exact URL, never the headers
POST   /api/v1/cloud-sync/configs/:id/sync  Sync now -> 201 with {runId, status, summary}
                                          A FAILED sync is still a 201: "it ran and the provider said no" is data
GET    /api/v1/cloud-sync/runs[?configId=]   Run history totals (created/updated/unchanged/skipped/absent)
GET    /api/v1/cloud-sync/runs/:id[?/]results  Per-instance outcome + reason, ?outcome= filterable

# Out-of-band management / BMC (bmc:read to read, bmc:manage to wire, bmc:control to power)
GET    /api/v1/servers/:id/bmc             Stored wiring only: no network, no decryption; per-action approval types
PATCH  /api/v1/servers/:id/bmc             Attach/detach address + credential (admin; audits old -> new)
GET    /api/v1/servers/:id/bmc/status      Power state, PSU state, sensor sanity (30/min/user; a failure is a 200 with reachable:false)
GET    /api/v1/servers/:id/bmc/sel         System Event Log, up to 200 entries
POST   /api/v1/servers/:id/bmc/power       on | off | cycle | reset — off/cycle/reset also need another admin's single-use approval
GET    /api/v1/bmc-credentials             List; `hasPassword`, never the secret
POST   /api/v1/bmc-credentials             Create (admin)   |  PATCH|DELETE /api/v1/bmc-credentials/:id
# There is deliberately no reveal endpoint for a BMC password.

# Object storage / off-volume backups (T3-B). Read objectStore:read; probe+ship objectStore:test;
# changing the destination admin (objectStore:manage); deleting remote objects admin (objectStore:prune)
GET    /api/v1/object-store/config         Endpoint, bucket, prefix, `hasSecret` — never the secret
PUT    /api/v1/object-store/config         Save/repoint the destination (admin; audited before+after; secret write-only)
POST   /api/v1/object-store/test           Reachability + signature acceptance + WRITABILITY + TLS flag (6/min/user)
GET    /api/v1/object-store/summary        Verified / failed / unverified copy counts for the last 7 days
GET    /api/v1/object-store/copies         Per-dump copy records: status, key, bytes, error, verifiedAt
GET    /api/v1/object-store/backups        Live listing of the configured prefix only (30/min/user; audited)
POST   /api/v1/object-store/ship           Copy local dumps that have no verified copy yet (3/min/user)
POST   /api/v1/object-store/retention      Dry run by default (read). Deleting needs dryRun:false + prune; prefix guard applies
GET    /api/v1/object-store/backups/:file  Download a dump (10/min/user, audited incl. failures, OBJECTSTORE_MAX_DOWNLOAD_MB;
                                           genuine rackmap-<timestamp>.dump names only — not a general bucket reader)
# There is deliberately no reveal endpoint for the secret access key, and no presigned URL:
# a copy is fetched through this audited route or with an external client holding the key.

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

# Publish to NetBox (T3-A). Reads netbox:read; target CRUD netbox:manage; start/cancel netbox:sync.
# No response ever carries the API token (DTO has `hasToken` only); blocked/skipped results are data.
GET|POST       /api/v1/netbox                              Target list (masked) / create (201; URL guard-checked on save)
GET|PATCH|DELETE /api/v1/netbox/:id                        Detail, update (token replace/clear), delete (forgets mappings; deletes NOTHING in NetBox)
POST   /api/v1/netbox/:id/test                            One guarded GET /api/status/ (10/5min per user; audited)
POST   /api/v1/netbox/:id/preview                         Dry-run diff: create/update/no-op/skip/delete-candidate (10/5min; audited; writes nothing)
POST   /api/v1/netbox/:id/sync                             Start a background applied sync (re-plans first; 3/min per user; 202 + runId)
GET    /api/v1/netbox/:id/syncs                            Run history (newest first)
GET    /api/v1/netbox/syncs/:runId                         One run's counters
GET    /api/v1/netbox/syncs/:runId/items                   Per-object results, in apply order, with exact payloads sent
POST   /api/v1/netbox/syncs/:runId/cancel                  Cooperative cancel at the next object boundary

# Infrastructure as Code (T4, iaac:read / :plan / :apply). rackmap.yaml IN: the file
# is reconciled into RackMap. The plan is mandatory reading — apply consumes a planId
# (or re-plans the same document) and needs confirm:true. No request or response ever
# carries a secret value: a credential-looking KEY refuses the whole document (paths
# only are echoed); credential: vault:<name> is a by-name annotation. Prune deletes
# ONLY rows iaac created (provenance); a hand-created row is reported `protected`.
# All three routes answer 403 unless IAC_ENABLED. docs/iac.md.
POST   /api/v1/iaac/plan                                {text | document} (+prune?) -> diff + counts + planId (20/5min; audited; writes nothing but the plan record)
POST   /api/v1/iaac/apply                               {planId | text/document} + confirm:true (+prune?) -> per-object results (5/10min; audited; plan usable once)
GET    /api/v1/iaac/export                              Deterministic secret-free rackmap.yaml (?location=&tag=) (application/yaml attachment; 30/5min; audited)
GET    /api/v1/iaac/runs                                Plan/apply history, newest first
GET    /api/v1/iaac/runs/:planId                        One run: counts, per-object outcomes with reasons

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
GET    /api/v1/metrics                                Exporter (incl. rackmap_otel_* drop counters when tracing runs)
GET    /api/v1/prometheus/sd                          http_sd_configs targets

# Tracing diagnostics (T3-OTEL; session or API key)
GET    /api/v1/otel/stats                             Exporter counters + config verdict (runbook read)
GET    /api/v1/otel/tail                              Last ≤200 spans (ADMIN; dev ring, 404 unless OTEL_TAIL_RING_ENABLED)

# MCP server (T4-MCP) — machine endpoint, authenticated with a `mcp_…` token, NOT a session/API key.
# JSON-RPC 2.0 (initialize / ping / tools/list / tools/call). See mcp.md for the tool catalogue.
POST   /api/v1/mcp                                    JSON-RPC (404 unless MCP_ENABLED; 413 over MCP_MAX_JSON_BYTES; 429 on budget)
GET|DELETE /api/v1/mcp                                405 — no SSE streams, no server sessions (documented limitation)

# MCP admin (T4-MCP; session only; mcp.read to view / mcp.manage to mint-revoke; admin)
GET    /api/v1/mcp-admin                              Env flags + per-scope tool counts (read-only)
GET    /api/v1/mcp-admin/tokens                       Token book — prefix + hashes only, plaintext never returns
POST   /api/v1/mcp-admin/tokens                       Mint (scopes, optional role cap, optional expiry); plaintext shown ONCE
DELETE /api/v1/mcp-admin/tokens/:id                   Revoke (takes effect on the token's very next request)

# LLM-facing documentation (anonymous, public; 404 unless MCP_LLMS_TXT_ENABLED)
GET    /llms.txt                                      What RackMap is + the MCP tool list
GET    /llms-full.txt                                 The above plus scope/protocol detail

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

# Files (T5, file:read / :download / :write / :manage). Storage-agnostic roots; every
# route 404s unless FILES_ENABLED. A local root may only be registered — and re-opened on
# every request — under FILES_ROOT_ALLOW_DIRS (`""` registers nothing). `:ident` is id or
# slug; cross-tenant is 404, kind is immutable. Symlinks are listed, never followed.
GET|POST        /api/v1/files/roots       Picker list / register a root (manage; kind-conditional body)
GET             /api/v1/files/roots/defaults  Allow-dirs, s3 configs, managed servers for the form (manage)
GET|PATCH|DELETE /api/v1/files/roots/:ident
POST            /api/v1/files/roots/:ident/probe   One-page live listing; stores ok|error + scrubbed msg
GET             /api/v1/files/r/:ident/list?dir=&token=&limit=&hidden=   One level + continuation token
GET             /api/v1/files/r/:ident/stat?path=  One entry; path= (empty) is the root itself
GET             /api/v1/files/r/:ident/tree?path=&depth=&entries=        Bounded DFS, `truncated` flag
GET             /api/v1/files/r/:ident/download?path=   Range (single), 413 over FILES_MAX_DOWNLOAD_MB
GET|HEAD        /api/v1/files/r/:ident/preview?path=    THE ONLY INLINE RESPONSE IN THE APP (file.read).
                Type from magic bytes only, INLINE allowlist; 415 PREVIEW_UNSUPPORTED {download,reason}
                otherwise; 413 PREVIEW_TOO_LARGE over FILES_MAX_PREVIEW_MB (before any read);
                304 on If-None-Match; single Range -> 206/416; CSP sandbox; X-RackMap-Root: slug
GET             /api/v1/files/servers/:id/mounts        Read-only df+lsblk over SSH (server:read).
                ?refresh=true is rate-floored to one probe per 5 s; cache 60 s; devices are metadata
                (browsable:false); transport ok|partial|error + credential-free note
# This wave adds reads that RENDER, under one rule: inline only from an explicit allowlist of
# sniffed types (images/audio/video/pdf + text/plain|csv|json whose bytes decode as clean UTF-8).
# html/xhtml/xml are never inline; .html/.htm/.xhtml/.xml/.svg names are refused inline even when
# the probe bytes look benign. SVG is scanned and REFUSED-if-suspicious, never rewritten, and is
# mounted in an <img> under `default-src 'none'; sandbox` only. Downloads stay attachment-only and
# still downgrade html/xhtml/svg/xml to application/octet-stream — preview changes nothing there.

# Edit & versions (T5 wave 2; FILES_EDIT_ENABLED, defaults to FILES_ENABLED; 404 when off).
# `:ident` = id or slug. The CAS token is the file's `sha256:` content hash — GET /text
# returns it as `etag`; every write presents it via If-Match. All body/path rules of the
# browse block (jail, symlinks, tenant 404, octet-stream downgrade) apply unchanged.
GET|PUT|DELETE  /api/v1/files/r/:ident/text?path=[&versionId=]
                read / write / write — UTF-8 text for the editor (413 over FILES_TEXT_MAX_BYTES with a
                download hint, 415 binary); PUT requires If-Match (missing → 428 + fresh token,
                stale → 409 with yours/theirs); DELETE writes an S3-style delete marker (history
                kept; twice-deleted is `already`). readOnly root → 409 on any write
GET             /api/v1/files/r/:ident/versions?path=&before=&limit=    History page (read)
GET             /api/v1/files/r/:ident/versions/diff?path=&a=&b=        Server unified diff + stats (read; 409 marker, 415 binary; immutable cache)
GET             /api/v1/files/r/:ident/versions/:verId?path=            One version's metadata + blobPresent (read)
GET             /api/v1/files/r/:ident/versions/:verId/raw?path=        Immutable bytes of one version (read; attachment-only headers)
POST            /api/v1/files/r/:ident/versions/:verId/restore?path=    Replay as NEW version (write; CAS like a save; refused on s3 roots)
POST            /api/v1/files/r/:ident/versions/pin         {path,versionId,keepForever} keepForever exempt from prune+GC (write)
POST            /api/v1/files/r/:ident/versions/prune       Run retention + blob GC sweep now (manage; audited)

# Mutations & archives (T5 fm-ops; gated by FILES_ENABLED, 404 when off; every route is
# `file:write` + audited as file.<op>; readOnly roots 409 before anything else runs).
# One request = one root (`:ident`); there is no cross-root move/copy — that is an offline
# concern, not a half-wired transaction. Paths obey the same jail as browse (symlinks and
# virtualDir entries are refused, never resolved through).
POST            /api/v1/files/r/:ident/mkdir      {path}                              201 | 207 per-op
POST            /api/v1/files/r/:ident/rename     {from,to}                           200 | 207; `atomic` per backend
POST            /api/v1/files/r/:ident/copy       {from,to,overwrite=false}           200, or 207 + `partial` + `skipped[]`
POST            /api/v1/files/r/:ident/move       {from,to,overwrite=false}           200 | 207 (s3 dir rename is copy+delete)
POST            /api/v1/files/r/:ident/delete     {paths[],recursive=false}           200 | 207; single failure → its real status
                (a dir without `recursive` is 409 CONFLICT "...is a directory; pass recursive:true", never a silent recurse)
POST            /api/v1/files/r/:ident/batch      {ops:[mkdir|rename|copy|move|delete]}  1..200 ops, run in ORDER; 207 if any failed
POST            /api/v1/files/r/:ident/upload     multipart {dir, files[]}            200 | 207 {results[]} per file; caps
                FILES_MAX_UPLOAD_MB across the WHOLE request on OBSERVED bytes (mid-stream stops that file, marks it
                PAYLOAD_TOO_LARGE, and continues with the next); Content-Type is ignored (re-sniffed on download);
                names that the sanitizer would rewrite are refused, never "cleaned"; writes go through a temp `.partial` +
                rename, so an interrupt never leaves a half file at the final name
POST            /api/v1/files/r/:ident/compress   {paths[],dest,format?}              201 {bytes,files,dirs,atomic,skipped[]}
                format = tar|tar.gz|tar.zst|zip, else guessed from `dest` suffix, else tar.gz; tar.zst → 422 ARCHIVE_UNSUPPORTED
                on runtimes without zstd; every cap breach is 413 ARCHIVE_LIMIT with `details.cap` and nothing is left at `dest`
POST            /api/v1/files/r/:ident/extract    {archive,dest,dryRun=false,stripComponents?,refuseLinks?}
                201 (207 partial) — {format,container,entries,dirs,totalBytes,skipped[],duplicates[],files,bytes,failed[]}.
                `dryRun:true` plans and writes nothing (the UI's confirm preview). Container comes from the FILENAME,
                compression from the magic bytes; absolute/`..`/percent-encoded member names are refused outright (never
                rewritten), symlink/fifo/device members are SKIPPED (`refuseLinks:true` makes that a 422).
GET             /api/v1/files/r/:ident/download?path=&as=dir.tar.gz                   Same URL as the plain download; `as` names the
                container (zip|tar|tar.gz|tgz|tar.zst|tzst) and packs `path` on the fly through the same caps. `file:download`.
# 207 MULTI_STATUS envelopes: `{results:[{op,ok,path,error?:{code,message}}]}` (batch/delete) or the single-op shape with
# `partial:true` + `skipped[]`. A partial result is NEVER reported as success; the UI shows it as a warning with the per-item
# reasons. Archive caps: ARCHIVE_LIMIT (413) always carries `details.cap` ∈ archiveBytes|rawBytes|extractedBytes|ratio|
# entries|dirs|depth|memberNameBytes|deadline.

# Transfer UI (T5 wave 4, thin consumer of the command engine; FILES_TRANSFER_ENABLED, defaults to
# FILES_ENABLED; 404 when off). RackMap GENERATES commands and never runs them. The body has NO
# host/port/user/bucket/endpoint/credential field — every object .strict() — command truth is rows.
POST            /api/v1/files/roots/:ident/transfer-commands
                file.command (+ file.download for a download, + file.write for an upload). Body:
                { direction, path | paths[≤FILES_TRANSFER_MAX_PATHS],
                  peer:{kind:"ssh",serverId,path}|{kind:"local",path}|{kind:"s3",prefix},
                  sourceMode?,tool?(auto|rsync|scp|tar-ssh|rclone|aws-s3),filters?,deleteExtra?,
                  maxDelete?,checksum?,compressWire?,bandwidthKbps?,perms?,times?,owner?,
                  delayUpdates?,ignoreExisting?,hardLinks?,filterStyle?(auto|args|file|files-from),
                  dryRun? } → a TransferPlan: commands[] in RUN ORDER (every dry-run twin immediately
                before its executable twin), refusals[] verbatim (command/argv stay empty), requires[],
                containerMissingTools[], preamble[], placeholders[], deleteGuard{maxDelete,dryRunFirst},
                httpPull{url,curl ${RACKMAP_TOKEN}}, token{ttlMinutes,scopeRole:"viewer"}. readOnly
                root + upload → 400; disabled root → 403; invalid filters are a REFUSAL in the plan,
                not a 400. Audited (file.command) with the REDACTED display text only.
POST            /api/v1/files/roots/:ident/transfer-token   file.command + file.download. Shown-once sk_… token via the existing API-keys seam:
                viewer-scoped, TTL FILES_TRANSFER_TOKEN_TTL_MIN, ≤10 live per user, revoke = existing
                DELETE /api/v1/api-keys/:id. Audited (file.transfer_token) as public 10-char prefix +
                expiry — the raw key exists in exactly one response body, never in an audit row.

# Files — one-click hardened SFTP access (T5 wave 6). 404 when FILES_ENABLED is off. Provisioning
# rewrites sshd state on the host, so writes need file.manage AND server:update TOGETHER.
POST            /api/v1/files/servers/:id/sftp-setup   Provision (or re-provision with a fresh key) a
                key-only, SFTP-only, chrooted account: hardened sshd drop-in gated by `sshd -t` before
                reload, verified by a real SFTP login with ONLY the new key (realpath proves the jail).
                Body optional and strict: {username?,chrootDir?,startDir?,sourceIp?,rootName?}; jail
                paths on /proc,/sys,/dev,/run,/boot,/etc/ssh are 400. x-ssh-password header like the
                OS-user routes. 200 dto: {username,chrootDir,startDir,publicKey,fingerprint,status,
                steps[],fileRootId} — the generated FileRoot is auto-registered. Verified failure =
                host rolled back + status "failed" (409). No route ever returns the private key.
GET             /api/v1/files/servers/:id/sftp-setup   file.read. Status of a past setup + step report
                + fingerprint; 404 when nothing was provisioned. Never any key material.
DELETE          /api/v1/files/servers/:id/sftp-setup   Tear down: drop-in removed, config-tested reload,
                account locked (deleteAccount=true removes it), dedicated root + row deleted.
                Idempotent host-side. Audited (file.sftp_setup / file.sftp_revoke) with no secrets.

# Files — scheduled backup jobs (T5 wave 5). Extra gate: the WHOLE subtree 404s unless
# FILES_ENABLED *and* FILES_BACKUP_ENABLED (and /me's features.backupEnabled says which).
# Reads are file.read; every write (create/edit/delete/enable/disable/run) is file.backup.
GET|POST        /api/v1/files/jobs         List (file.read) / create (file.backup, 201).
                Body has NO path/host/prefix/credential field — storage is addressed by ROOT IDS
                only, and the schema .strict()s the attempt away. Schedule below the
                FILES_BACKUP_MIN_INTERVAL_MIN floor, never-firing day/weekday combos, destPath
                inside a source path (same root) and read-only destinations are 400/409. A job names
                a SET of paths: sourcePaths[] (1..200), legacy sourcePath still accepted as [0];
                duplicates and a selection where one path contains another are 400 (twice-archived).
GET|PATCH|DELETE /api/v1/files/jobs/:id    Patches validate against the MERGED job (a schedule-only
                edit still meets the stored timezone; a path edit still dodges the source subtree).
                DELETE removes rows only — the job's existing backup FILES stay on the destination.
POST            /api/v1/files/jobs/:id/enable|disable   (file.backup) arms/disarms the croner job.
POST            /api/v1/files/jobs/:id/run  Run now (file.backup). 202 = a run happened, whose
                ok/partial/failed verdict lives in the BODY (never inferred from 2xx); 409 = the
                per-job lease is held (a run is in progress) — and even that refusal writes a
                skipped-overlap run row. Audited (file.backup_run): trigger, sha256, status,
                rotation counts — never an absolute path or a credential.
GET             /api/v1/files/jobs/:id/runs?before=&limit=  Keyset-paged history (file.read).
                Bytes are DECIMAL STRINGS (a backup set exceeds 2^53); counts are null until the
                run got far enough to have them (null != 0: "never looked" vs "looked, found none").
GET             /api/v1/files/jobs/runs/:runId   One run WITH its bounded per-item detail +
                detailTruncated + notes[] (non-fatal warnings explaining an ok/partial verdict, e.g.
                which selected path vanished) + the filter snapshot taken AT RUN CREATION (editing
                the job afterwards never rewrites history).
POST            /api/v1/files/jobs/preview  file.read. Runs THE SAME enumerator the job runs
                (previewMatch over compileFilter — one engine, no second matcher): matched,
                totalBytes, scanned, 50-path sample, truncated, dirsPruned, stopReason and
                describe() lines, under FILES_BACKUP_PREVIEW_SCAN_MAX. Accepts a stored jobId or an
                ad-hoc {sourceRootId, sourcePaths, filters} — a form previews what it is about to save,
                including missing[]: selected paths that do not exist, each with its reason.
GET             /api/v1/files/jobs/validate-schedule?expr=&tz=&count=  Croner's honest next N fires
                + minGapMinutes + the floor verdict. Even an expression this deployment would refuse
                to save gets its real nextRuns, plus an error naming FILES_BACKUP_MIN_INTERVAL_MIN —
                advisory here, strict at save time.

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
