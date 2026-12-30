# ✨ Features

Using each screen day-to-day is the [User Guide](../USER_GUIDE.md); what each endpoint
demands is the [API overview](./api.md); the honest limitations are in
[Why RackMap](./why-rackmap.md#-what-rackmap-is-not).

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
- **Infrastructure as Code — `rackmap.yaml` (T4)** — reconcile RackMap **from** a file kept in Git: locations, racks, servers, services, tags and maintenance windows declared by human names (hostname, `rack@location`), never database ids. Like the NetBox push before it, the **plan is the product**: every apply runs through a dry-run plan you read (per-object create/update/restore/delete/skip with field-level diffs and stated reasons), then consumes it exactly once before it expires. Three hard rules: the file can carry **no secrets** (a credential-looking key name refuses the whole document before values are read; `credential: vault:<name>` is a by-name annotation only, and export never emits credentials, so the file is always safe for Git); **deletion is opt-in twice over** (`prune` on the request AND `IAC_ALLOW_PRUNE`, and then only for rows this feature itself created — a hand-created row is *protected by construction*, and a human edit through the normal UI/API revokes a managed row's prune eligibility the moment it happens); servers and services are only ever **soft-deleted** by a prune, and re-adding one restores the same row instead of twin-creating. The export (`iaac pull`) is deterministic (`git diff` on it shows only real changes) and secret-free by construction. The YAML parser is hand-rolled and refuses anchors, aliases, multi-document streams, flow mappings and every ambiguous scalar with a line number — a smaller, safer surface than a general YAML library. Full format and the honest v1 limits: [iac.md](iac.md)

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
- **OpenTelemetry traces of runbook execution** — opt-in (`OTEL_ENABLED=false` by default) OTLP/HTTP-JSON export of one span tree per run: a root span per run and one per host attempt, with the p-limit concurrency waits, approval waits, timeouts and exit codes as attributes/events — the answer to "why did the 200-host run take 40 minutes", in the Tempo/Jaeger/Honeycomb you already run. Spans carry ids, names, hostnames, durations and error enums; they categorically never carry script text, parameter values, command output, or credentials (poison-marker tested). Webhook-triggered runs continue the sender's W3C trace, and each run's trace id is stored on the run and shown on the run detail page. No dependencies added, drop counters on `/api/v1/metrics`, and a failed or absent collector never delays or fails a run
- **Bulk / fleet actions** — multi-select hosts in the servers table and run one existing operation over the whole selection: add/remove tags, check health now, mute or resume monitoring (every heartbeat on each host), book one maintenance window over the fleet, or run a patch scan. The API also accepts a selection by tag, environment, location or rack (the runbook-target semantics operators already know), with individual hosts excludable. Each action is the same service the single-host button calls, so bulk behaviour cannot drift from single-host behaviour, and the API demands exactly the permission the single-host equivalent demands before any host is touched. Every run answers with one row per host — succeeded / failed (with the host's own error) / skipped (with the machine reason: already muted, no heartbeats, no tag change) — so "checked 200 servers" never hides the three that were unreachable. Selections larger than `BULK_MAX_TARGETS` are refused with the count named, never quietly truncated. Bulk credential rotation is deliberately absent: safely changing a login password on N hosts is its own feature, not a fan-out (see roadmap T2-3).
- **Alert channels** — Slack, Microsoft Teams, Discord, PagerDuty, Telegram, email, and signed webhooks, each subscribing to the events it cares about, with retries, a delivery log, and a test button. PagerDuty incidents open and resolve automatically
- **Webhooks, both directions** — a generic outbound event bus that POSTs every alert event to your own receivers with HMAC signing, retries and a delivery log, and inbound ingest that lets a monitoring system or partner annotate the inventory or trigger an explicitly-marked runbook. See [Webhooks (both directions)](./webhooks.md#-webhooks-both-directions)
- **MCP server for AI agents (T4)** — `/api/v1/mcp` speaks Model Context Protocol (JSON-RPC 2.0 over streamable HTTP, hand-rolled, zero new dependencies), so Claude, an IDE assistant or your own script can ask "which hosts are overheating" or "what's pending approval" and get the *same* DTOs the UI renders. It adds **no new authority**: every call runs as a real user, through the same RBAC, approval and audit rules — a tool a role may not use is not "denied", it is absent from that token's `tools/list`, so probing discloses nothing. 18 tools: thirteen read-only (inventory, live-but-stored metrics, search, alerts, incidents, runbooks and run history, racks, compliance score *with coverage*, services, heartbeats), four operate (SSH metrics probe, create an SSH-key-only host, book a ≤24 h maintenance window, ack an incident) and `dispatch_runbook`, which **does not exist unless `MCP_RUNBOOK_DISPATCH_ENABLED=true`** and even then only *requests* a run — a run needing approval is parked as `pending_approval`, never executed. Access is via `mcp_…` bearer tokens minted in Settings → MCP: scope (`read`/`operate`/`runbook`) layered on the owner's role, optional role cap and expiry, stored as a SHA-256 hash, plaintext shown exactly once, revocation effective on the next request. Per-token call budget (`MCP_MAX_CALLS_PER_MINUTE`, only `tools/call` spends it), body-size cap, and `mcp.tool_call` audit rows carrying argument **names** only — queries and runbook parameter values never reach the log. Also ships `/llms.txt` + `/llms-full.txt`. Deliberate omissions: no SSE or server-held sessions (stateless request/response), no MCP resources/prompts, no Windows-host tools. See [MCP for AI agents](mcp.md)
- **Publish to NetBox (CMDB sync)** — RackMap becomes the collection layer for a NetBox CMDB: it **pushes** locations → sites, racks → racks, servers → devices, server IPs → IPAM addresses, services and tags into NetBox. **Push-only by design**: RackMap never reads edits back, and a human who renames a device in NetBox creates drift that the next sync's diff shows rather than reverts — the map is keyed on RackMap's numeric ids (never names), so the renamed object is updated, not duplicated. Every sync is **previewed first** (an exact create/update/no-op/skip/delete-candidate diff, per object, with the reason a skip carries), then applied in the background with one recorded row per object and the exact payload sent. Rules that keep the CMDB honest: RackMap **does not invent device types or device roles** (an unmapped ServerType makes that one device skip with the reason stated, never a plausible-looking create), **sends no `asset_tag`** it does not have, sends device tags on create only so a sync never clobbers tags added in NetBox, and **never deletes in NetBox** — disappeared objects appear as delete-*candidates* forever untouched. Tags that already exist remotely are adopted instead of duplicated; a changed server IP is reported, not patched, because NetBox makes addresses immutable. The target's API token is sealed like a BMC password (never returned by any endpoint), its URL must be on `NETBOX_ALLOWED_CIDRS` (a URL NetBox cannot reach is refused on save and re-checked on every request), and viewers see none of it. Deliberate omissions: no pull path, no NetBox job queues, no circuit/power/cable objects (RackMap has no such data), no rack water-filling, no license gate.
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
- **Passkeys (WebAuthn)** — register a passkey per account on Settings → Security and sign in with one from the login page; free on every tier. Written on `node:crypto` (no new dependency), scoped to the serving origin, and each credential's signature counter is remembered so a cloned authenticator is detected and the passkey disabled. Sign-in hands the browser a single-use, hashed, ~60-second token in a URL fragment rather than a session cookie
- **Enterprise sign-in** — OIDC single sign-on (admin-managed connections, PKCE + `state` + `nonce`, JWKS-verified `id_token`; the IdP client secret is sealed in the vault envelope and no endpoint can return it), create-on-login JIT provisioning with an admin approval queue, IdP group → role mapping with a claims preview, enforced SSO for IdP-owned domains with a passkey and a break-glass exception, and a SCIM 2.0 server (`/scim/v2`) for directory-driven lifecycle with instant-revocation bearer tokens (Pro/Enterprise tiers — see [docs/auth.md](auth.md))
- **Access requests** — viewers and editors request SSH access or password reveal; admins approve with an expiry window
- **Credential vault** — envelope encryption (PBKDF2, 100k iterations, SHA-512) where the master passphrase is never stored in the database. Unlocking sends the passphrase to the server, which performs the key derivation, so run RackMap behind TLS. Opting in to auto-unlock writes the passphrase to `.env` on the host
- **SSH dual-mode auth** — public key first, with automatic fallback to password and PAM keyboard-interactive; host keys are pinned per endpoint (`SSH_HOST_POLICY`)
- **Browser SSH terminal** — full xterm.js terminal over WebSocket, admin-only, off by default behind `SSH_ENABLED`
- **Credential rotation** — a scheduled fresh ed25519 deploy keypair (or a fresh vault-backed password) on hosts that still trust a static credential: install-and-verify, keep the previous credential alive for a grace window, remove it automatically, audit every run including failures. One policy per host, cron'd or on-demand
- **SSH certificate authority** — OpenSSH user CA with short-lived certificates (`SSH_CA_DEFAULT_TTL_MINUTES`, default 8 h) instead of long-lived keys in `authorized_keys`. Operators register their own public key and prove possession by signing a challenge; the certificate is capped by the expiry of the access request it belongs to. On the host the only change is one `TrustedUserCAKeys` line — **no agent, no package, nothing installed**. `ssh-keygen` does all the crypto
- **Session recording** — every browser terminal session is recorded server-side as asciicast v1.1 (`asciinema play` reads it; so can `grep`). Replayable in-app, searchable transcripts, download as `.cast`, an hourly retention sweep (`SSH_RECORDING_RETENTION_DAYS`, default 90 days), a per-file byte cap, and every read and search is itself audited
- **Command filtering** — an optional deny-list evaluated on the command text in the terminal before it reaches the host, with every refusal recorded and the matching rule named. It is a policy signal that stops the obvious catastrophic typo, and the product says so in its own banner: it cannot see history recall or an interpreter, so it is **not** a sandbox
- **OS user & sudoers management** — create, update, lock/unlock, and delete Linux accounts with full options (`-m`, `-r`, custom shells, secondary groups, custom UID/GID, sudoers rules). Root work runs as an uploaded script with sudo probed first, so the password never appears on the remote command line. Editors cannot grant sudo or privileged groups or touch root-equivalent accounts. If sudo rejects the stored password, the dialog asks for it once, and the password is never stored
- **Linux access administration** — local groups and their members, password and account expiry (`chage`), the effective sshd login rules and account defaults, and an audit for setuid, world-writable and unowned files, all on the server page's OS Users tab
- **File permissions and ACLs** — mode, owner and group, POSIX ACLs with inherited defaults, immutable and append-only flags, SELinux labels and file capabilities on SSH file roots, for one item, a selection or a whole tree; plus "can this user reach this path?", answered by the host. Root-level changes need `server:sudo`. See [files.md](files.md)
- **Sign-in protection** — per-IP and per-account sign-in rate limits
- **Audit log** — every data mutation, root action, and auth event with actor, IP, and a before/after JSON diff viewer

</details>

<details open>
<summary><b>Workflow & UX</b></summary>

- **Universal pagination** — rows-per-page selector (10 / 25 / 50 / 100), range display, and numbered pages across every table
- **Saved views** — save and reuse server-list filters
- **Customer portal** — a public dark-mode product showcase at `/portal` with an interactive mock console and pricing comparison
- **Single-command deploy** — `make up` for production, with PostgreSQL 18 and nightly `pg_dump` backups included
- **Off-volume backup copies** — each nightly dump is copied to any S3-compatible bucket (AWS S3, MinIO, R2, Wasabi, B2, Ceph RGW) and counted as a copy only once the store confirms its byte size; verified/failed counters, a live bucket listing, a download path and prefix-guarded retention live in Settings → Object Storage
- **Files (T5)** — one browser for the places files actually live: an allow-listed directory on the RackMap host, a prefix of an S3-compatible bucket, or a path on a server RackMap already manages (over SFTP — nothing is installed on the remote, and a host without the SFTP subsystem is refused rather than probed with `exec`). Admins register **FileRoots**; anyone with `file.read` lists, stats, tree-walks and downloads inside them. `FILES_ROOT_ALLOW_DIRS` defaults to empty, so exposing a host directory is always a deliberate act, and a symlink is listed as metadata but never followed. Disabled by default: with `FILES_ENABLED=false`, `/api/v1/files*` 404s and the nav item is gone. Previews are allow-listed from **magic bytes**, never from a file name or stored metadata — images, audio, video, PDF and clean UTF-8 text render inline (in a gallery view and a keyboard-driven lightbox); `html`/`xhtml`/`xml` never do, and SVG is inline only when a static scan finds nothing scriptable, otherwise it downloads. A managed server can also be asked what it has mounted (`df` + `lsblk` over the same SSH seam, read-only, agentless — raw devices are metadata and are never browsable).  Editing is a CodeMirror text pane over a **local, content-addressed version store**: every save is an immutable `sha256`-addressed version, deletes are S3-style markers, restores replay as new versions, retention (count + age + store budget) with a grace-window GC sweeper runs nightly, and saves are compare-and-set (`If-Match`, 409 conflicts shown as yours/theirs/diff) — undo and redo restore exact bytes, and nothing outside RackMap can change history. Files also **arranges** bytes: mkdir, rename, copy, move, delete (S3-style marker deletes), batch, upload, and `compress`/`extract` for tar, tar.gz and zip (tar.zst where the engine supports it) — self-contained, so the container needs no `tar` or `gzip`. A **transfer** dialog turns a multi-selected tree plus filter rules into the exact `rsync`/`scp`/tar-over-ssh/`rclone`/`aws s3` command (quoting per remote OS, one `.gitignore`-syntax `--exclude-from` file) with a live matched-files preview, and RackMap deliberately hands you the command instead of proxying the bytes. **Scheduled backup jobs** fire on croner, reuse that one filter engine (so the preview you approved at creation *is* the run), verify every archive, rotate keep-N, and raise an alerting incident after consecutive failures. Ops and backups are each off by default (`FILES_*` caps and `FILES_BACKUP_ENABLED`). See [files.md](files.md)

</details>

---

## 🛰️ Fleet onboarding — discovery and cloud sync (T3)

Getting 400 hosts into inventory one text box at a time is the reason a console like
this never gets adopted, so there are two ways in. Both produce **metadata only**: an
open TCP port and a listed cloud instance are not evidence that a login works, so
**nothing here ever creates a server with a credential attached.**

**Active subnet discovery** (`/discovery`) does a TCP connect scan of one CIDR range
with a plain Node `net` socket — no nmap, no setuid helper, no new dependency. What
it will not do is configurable at all, on purpose:

- Cloud metadata and link-local addresses (`169.254.169.254`, `fd00:ec2::254`,
  embedded-IPv4 forms, `fe80::/10`, multicast, 240/4) are refused **even when an
  allowlist names them**, and a range that merely *overlaps* refused space is refused
  whole. Reachable addresses are re-checked per probe, not once at admission.
- Defaults are the conservative end: disabled until switched on, private ranges only
  until an allowlist says otherwise, ≤1024 addresses, 100 probes/s, 2 s connect
  timeout, one live scan per range, 6 starts/min/user.
- Results are triaged, not auto-imported. A row that matches an inventory address is
  shown as *already known* at decision time; promotion creates a server with no
  password; ignoring is a durable per-`(address, port)` suppression applied when the
  result row is **written**, so it holds against every future scan too.

This is an **active** scan: a firewall, IDS or security group on the path will see it
and may alarm. That sentence is on the page, above the button. See
[CONFIGURATION.md](CONFIGURATION.md#fleet-onboarding--subnet-discovery-and-cloud-sync-t3).

**Cloud inventory sync** (`/cloud-sync`) reads an instance list from Hetzner,
DigitalOcean, OVH (labelled *full*: exercised end-to-end in CI against a stand-in
speaking their wire format) and AWS + GCP (labelled *beta*: signing verified against
published canonical-request vectors, no live-account round-trip in CI). All five go
through the same policy-checked outbound transport as everything else — https only
with no env opt-out, vendor-host allowlist, and provider APIs that cannot be steered
into the LAN or the metadata service even by `endpointOverride`.

- Identity is the **provider's own instance id**, never IP or hostname: a stopped
  instance returns with a new address and operators rename hosts. Running twice is
  therefore correct, which is the difference between a sync and a duplication engine.
- Sync never wins an argument with a human. The first hand edit through the normal
  server route clears `cloudSyncManaged`, and that instance is reported
  `skipped_manually_edited` on that run and every later one.
- A disappeared instance is counted `absent` and **left alone**. An outage, a revoked
  read scope, a wrong region list and a terminated instance all look the same from
  here; only one of the four would justify deleting inventory, and RackMap cannot
  tell them apart — so it never guesses.
- The provider token is sealed like every other secret, returned by no endpoint
  (`hasCredential` only) and written to no audit row; audits record `keyCount`.

`cloudSync.manage` (holds a token) and `cloudSync.run` (refresh inventory) are
separate permissions, admin-only, both halves. Periodic sync is not wired into the
scheduler in this build — trigger it from the UI, or from cron via
`POST /api/v1/cloud-sync/configs/:id/sync`.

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
[contrib/README.md](../contrib/README.md).

---

## 🔐 Credential rotation for legacy hosts

Certificate authorities and secrets managers are the right answer for hosts you
control. Most fleets also carry the other kind: the box whose deploy key has been
in `authorized_keys` since 2019, or the service account whose password has never
changed. Rotation covers those hosts without an agent.

A **policy** is per host (a unique index enforces it) and is one of two types:

- **`deploy_keypair`** — RackMap generates a fresh ed25519 keypair, installs it in
  the host's `authorized_keys` (`%h`/`%u` escapes supported, path configurable),
  verifies a real login with the new key, *then* demotes the credential it
  previously installed to `previous` and removes it once `graceMinutes` elapse.
  Lines are matched on algorithm + key material, never on comment or line number,
  and every line RackMap did not write is preserved byte for byte
- **`vault_password`** — a new password generated to your length/symbol policy,
  changed on the host, and stored in the credential vault; the previous password
  stays usable for the same grace window and is never returned to the UI

Everything else is scheduling hygiene: a standard 5-field cron in the policy's own
IANA timezone, a retention limit (keep N keys or N days of history), optional SSH
port rotation (new port verified with a real login before `Server.sshPort` is
persisted, otherwise the old port is restored and the run fails loudly), and an
enable switch per policy.

**Why it cannot double-rotate or lock you out.** The scheduler ticks every
`ROTATION_TICK_INTERVAL_MS` (default 60 s) inside `withJobLock("rotation:tick")`,
so N API replicas race on one Postgres lock and only one of them runs a tick; a
tick passes `force: false`, so a duplicated or late tick finds the policy not due
and returns a no-op instead of rotating twice. A rotation authenticates as the
account RackMap already has, and every failure mode — unreachable host, wrong
sudo password, rollback that could not restore the previous port — is a
result-shaped answer (`ok: false` + reason) persisted on the policy as
`lastStatus` / `lastError`, never a thrown 500 or a silently half-installed key.
Writes are compare-and-set on `version`, so a stale editor tab gets `412` instead
of overwriting a schedule someone tightened a minute ago. Deleting a policy does
**not** touch the host: installed keys stay installed until you remove them
explicitly, because silently revoking access is worse than a stale schedule.

**Audit.** Policy create/update/delete, every run (manual, scheduled or sweep) and
every manual key removal write an audit entry with actor, ip, reason and the
fingerprint / revision / superseded-fingerprint of what changed. Secret material
is never placed in the audit payload, and `GET /rotation/policies/:id/history`
returns fingerprints and revisions only.

`rotation.read` sees the schedules and history, `rotation.rotate` runs them
(editors have both, so an operator can fix a host whose credential is about to
expire), `rotation.manage` writes the policies themselves — weakening a schedule
is how rotation gets silently disabled, so that stays with admins. The feature is
gated by the `credential_rotation` plan flag (Pro/Enterprise).
