# 👥 RBAC

Several rows are also license features — see [licensing tiers](./licensing.md).

Permissions are defined once in [`packages/shared/src/permissions.ts`](../packages/shared/src/permissions.ts) and enforced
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
| Discovery (`discovery.read`): scan history, triage rows, ignore set | ✓ | — | — |
| Discovery (`discovery.scan` / `.promote` / `.ignore`): start a scan, write inventory from it, suppress a host | ✓ | — | — |
| Cloud sync (`cloudSync.read`): configs, runs, per-instance outcomes — `hasCredential` only, never the token | ✓ | — | — |
| Cloud sync (`cloudSync.run`): test a connection, sync now | ✓ | — | — |
| Cloud sync (`cloudSync.manage`): create/edit/delete a config and its provider credential | ✓ | — | — |
| Out-of-band (`bmc.read`): chassis status, sensors, SEL | ✓ | ✓ | ✓ |
| Out-of-band (`bmc.control`): power on, and off/cycle/reset **with another admin's approval** | ✓ | ✓ | — |
| Out-of-band (`bmc.manage`): attach/detach BMC, credential book | ✓ | — | — |
| Publish to NetBox (`netbox.read`): targets (masked), preview diff, test connection, run history | ✓ | ✓ | — |
| Publish to NetBox (`netbox.manage`): target CRUD — attach/replace the sealed CMDB token | ✓ | — | — |
| Publish to NetBox (`netbox.sync`): start and cancel a sync run | ✓ | — | — |
| IaC (`iaac.read`): export `rackmap.yaml`, plan/apply run history — the export is secret-free by construction | ✓ | ✓ | — |
| IaC (`iaac.plan`): dry-run a `rackmap.yaml` (writes nothing but the plan record) | ✓ | ✓ | — |
| IaC (`iaac.apply`): consume a plan and change inventory; with `prune`, delete rows iaac itself created (also needs `IAC_ALLOW_PRUNE`) — a hand-created row is never deletable by anyone | ✓ | — | — |
| Object storage (`objectStore.read`): where dumps go, copy counts, bucket listing, retention DRY run | ✓ | ✓ | — |
| Object storage (`objectStore.test`): connection test, ship now (outbound calls) | ✓ | ✓ | — |
| Object storage (`objectStore.manage`): point RackMap at a different bucket/endpoint | ✓ | — | — |
| Object storage (`objectStore.prune`): delete objects from the bucket | ✓ | — | — |
| Files (`file.read` / `file.download`): browse the enabled roots an admin created, fetch bytes incl. partial range requests (every fetch audited) | ✓ | ✓ | ✓ |
| Files (`file.write`): upload, mkdir, rename, delete inside a root that is NOT `readOnly` (the root's switch subtracts this per root, for everyone) | ✓ | ✓ | — |
| Files: change modes and ACLs as the SSH user (`file.write`) | ✓ | ✓ | — |
| Files: run permission changes as root, change owner/group, setuid/setgid files, attributes, SELinux, capabilities, access checks (`server.sudo`) | ✓ | — | — |
| OS groups and password expiry (`server.osUsers`); root-equivalent accounts, privileged and system groups need an admin¹ | ✓ | ✓ | — |
| Permission audit and access check on a server (`server.sudo`) | ✓ | — | — |
| Files (`file.manage`): create/edit/delete FileRoot rows, run their probe — decides what the tenant may browse at all | ✓ | — | — |
| Files (`file.backup`, `file.command`): reserved verbs for the transfer wave; granted now so that wave never touches the matrix | ✓ | — | — |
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
| Authentication (`authConfig.read`): policy, IdP connections (`hasSecret` only, never the secret), mappings, JIT approvals, SCIM tokens | ✓ | — | — |
| Authentication (`authConfig.manage`): policy writes, IdP CRUD + secret rotation, mapping CRUD, approve/reject JIT, issue/revoke SCIM tokens | ✓ | — | — |
| Your own passkeys: register, list, remove; sign in with a passkey | ✓ | ✓ | ✓ |
| Tracing: exporter stats (`/api/v1/otel/stats`, `runbook.read`) | ✓ | ✓ | — |
| Tracing: dev span tail (`/api/v1/otel/tail`; admin, and only with `OTEL_TAIL_RING_ENABLED`) | ✓ | — | — |
| MCP: view settings & token book, `/api/v1/mcp-admin` reads (`mcp.read`) | ✓ | — | — |
| MCP: mint / revoke MCP tokens (`mcp.manage`) — a token can only ever do what its owner may do | ✓ | — | — |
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
| MSP tenants (`tenant.read`): list tenants, per-tenant usage | ✓ ⁵ | — | — |
| MSP tenants (`tenant.manage`): create, brand, deactivate, assign members | ✓ ⁵ | — | — |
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
⁵ `tenant.*` exists on every install but is inert while MSP mode is off: every `/api/v1/tenants*` endpoint 404s (Enterprise
`msp` licence flag and `MSP_ENABLED`, see [MSP tenancy](./msp.md)). What a user sees *inside* a tenant is governed by the
same admin/editor/viewer map — tenancy scopes which rows those permissions reach, it does not widen them.

Viewers and editors submit access requests for the SSH terminal and password reveal; admins approve or reject with an
expiry window. Several features also need a Pro license — see [Licensing tiers](./licensing.md#-licensing-tiers-licencia).

**Two T3 families are admin-only end to end, and deliberately not split further.** Subnet discovery
(`discovery.*`) sends real packets at the customer's network and promotes rows into shared inventory; cloud sync
(`cloudSync.*`) holds a live read credential for somebody's cloud account. "Editor can scan but not promote" sounds
sensible and ends with an editor generating firewall alerts and half-owned inventory nobody claims, so the module does
not offer that narrower shape — an install that wants it should add it deliberately. Neither family is licence-gated:
the `hardware_discovery` licence flag gates the SSH hardware probe (a host you already hold credentials for), and
paywalling "find my 400 hosts" would be the adoption wall these features exist to remove. The guardrails that matter —
allowlist, size ceiling, metadata refusal, rate limits — apply on every tier.
