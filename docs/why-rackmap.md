# Why RackMap?

This page expands the summary in the [README](../README.md): what each neighbour does
better, what RackMap deliberately refuses to be, and the three questions every serious
reader asks about an agentless tool.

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

## 🧭 How it compares

RackMap is not the best tool at most of the things it touches, and several excellent free
tools do one slice of it far better. Here is the honest version — what each neighbour wins on,
not a feature grid where we tick everything.

Star counts are from the GitHub API, **2026-12-17**; commercial prices are as published on
that date and are per-organisation figures worth re-checking before you quote them internally.

| Tool | What it actually is | What it does **better** than RackMap | What RackMap adds |
|---|---|---|---|
| **[Cockpit](https://github.com/cockpit-project/cockpit)** (15.5k★, LGPL) | Per-host web console, shipped in RHEL/Fedora/Debian | **Closest threat to the whole thesis.** Zero install argument on Red Hat-family boxes — it is already there. One host's terminal, storage, services, logs, VMs, in the browser, free, with a decade of polish. No fleet database, but you rarely need one for three hosts | Multi-host fleet view with an inventory DB and topology, request-and-approve plus an audit trail, alerts across channels, runbooks, SSL and patch tracking over many hosts at once |
| **[Uptime Kuma](https://github.com/louislam/uptime-kuma)** (95.6k★, MIT) | Uptime and certificate monitoring | 5-minute install, ~25 notification channels vs our 7, a status-page editor with richer layouts, days-before-expiry views, an enormous user base and free forever | Inventory, SSH execution, browser terminal, patch state, cron/systemd, RBAC with approvals and audit — it watches; RackMap also operates. Our status pages only re-expose probes and SSL checks you already have |
| **[NetBox](https://github.com/netbox-community/netbox)** (22.1k★, Apache-2.0) | The DCIM/IPAM/CMDB standard | Rack modelling done as a system of record: power and weight budgets, cable and circuit records, front/rear elevations you can annotate, IPAM with prefixes and vlan groups, a 300+ plugin ecosystem, and a name procurement recognises. RackMap ships DCIM-*lite* — U position, U size and face per server, a capacity bar and a read-only elevation — and deliberately no power, cabling or IPAM | Live state: metrics over SSH, running processes, container workloads, patch and drift status, a terminal, automation. NetBox is the plan of record; RackMap is what is true right now. Publishing to NetBox beats competing with it |
| **[JumpServer](https://github.com/jumpserver/jumpserver)** (32.1k★, GPLv3) | Full PAM / bastion | Real privileged-access management across a whole protocol estate: SSH **and** RDP **and** databases, ticketing, command filtering enforced as a containment boundary, guacd-quality session replay. Its audit story is a product; ours is a feature | Metrics, GPU inventory, drift, patching, runbooks, cron/systemd — plus an OpenSSH user CA, server-side terminal recording and a command deny-list in a single compose file rather than a PAM programme |
| **[Lansweeper](https://www.lansweeper.com/)** (commercial, from ~$245/mo) | Agent-based + agentless scanning, ITAM | Discovers everything on a mixed OS network including Windows and network gear, deep asset/lifecycle reporting, MSP multi-tenancy, vendor support | Self-hosted flat economics with no per-asset metering, agentless, Linux-only by design, AGPL source you can read |
| **[Pulseway](https://www.pulseway.com/)** (commercial, per-endpoint + onboarding fee) | Classic RMM | Windows/macOS/Linux from one console, mobile app built for on-call, remote desktop, patch orchestration, an actual support contract | No agent on your servers, no per-endpoint growth tax, no vendor dependency, your data never leaves your network |
| **[Vuls](https://github.com/future-architect/vuls)** (12.4k★, GPL-3.0) | Agentless CVE/patch scanning, SSH | Far deeper vulnerability data — OVAL/advisory feeds, per-CVE severity, needed-reboot detection, report integrations. If patching is the only thing you need, use it | Everything around the patch report: inventory, terminal, runbooks, drift, alerts, approvals |

Two further honest notes:

- **Teleport** (21.2k★, AGPL) and **JumpServer** mint **short-lived certificates** for access;
  RackMap stores reusable credentials and reveals them under approval. Short-lived certs are
  strictly stronger, because afterwards there is nothing left to leak. Our planned answer is an
  OpenSSH signing CA plus session recording. That answer **now ships**: the CA mints
  short-lived, principals- and validity-limited user certificates (the host opts in with one
  `TrustedUserCAKeys` line — still no agent), recordings are asciicast files you can replay,
  and a command deny-list refuses and records before keystrokes reach the host. It is opt-in,
  so until a host has the CA installed and reusable keys removed from `authorized_keys`, both
  paths exist. See ["Why SSH, and no agent"](#-why-ssh-and-no-agent) and
  [docs/SECURITY.md](./SECURITY.md).
- A wave of young agentless-SSH consoles launched in 2026 (`pantau` 57★ MIT, `vortex` 111★
  MIT, `LiteDeck` 50★ Apache-2.0, `LemonSees` 48★ MIT, `suar` and `shelldeck` AGPL) — none with
  traction, most handing away for free what our paid tiers currently gate. If you are comparing us to those, read
  [docs/open-core.md](./open-core.md) — adopted as policy, with the enterprise-gated
  surfaces packaged separately under `ee/` while the core stays 100% AGPL, and the
  [licensing table](./licensing.md#-licensing-tiers-licencia) is what actually ships today.

---

## 🚫 What RackMap is not

Checked before you waste an evaluation cycle on us:

- **Not an agent platform.** No agent, daemon, collector, "lightweight probe", or push
  binary — ever. That guarantee is the product; anything that weakened it would break the point.
- **Not a general APM, tracing, or log-analytics platform.** Grafana, Signoz, OpenLIT, Datadog
  and Netdata will always out-analyse us. RackMap emits Prometheus series and ships a Grafana
  dashboard because it wants to *feed* those tools, not replace them.
- **Not a Kubernetes operator or container-orchestration UI.** It records `k8s` services and
  NodePorts as inventory, and it will list the docker/podman workloads actually running on a
  host (image, state, restarts, and what changed since the last poll) — but it will not
  schedule a pod, scale a deployment or become Rancher or Portainer. Reading `docker ps` over
  SSH is inventory; reconciling a desired state is not what we do.
- **Not for Windows or macOS targets. Not MDM, not remote desktop, not a ticketing/PSA
  system.** Linux over SSH only. If the fleet is mostly Windows, Tactical RMM, MeshCentral or
  Pulseway will serve you much better.
- **Not a SaaS, and not a telemetry endpoint.** No hosted control plane, no account required,
  no sign-up wall, no phone-home, no update check. Nothing is sent to us except the four
  optional licence/billing calls in [docs/SECURITY.md](./SECURITY.md), all inert unless you
  configure `LICENCIA_URL`; the only other connections the API opens are to hosts you
  registered (alerts, probes, SMTP, SSH).
- **Not an AI copilot that wants your inventory.** No third-party model call exists in the
  codebase. If AI UX ever ships, it stays local-model or metadata-only, stated up front.
- **Not a NetBox replacement for deep DCIM/IPAM.** Racks are real — U position, U size and
  face per server, capacity bars, read-only front/back elevations — but there are no power or
  weight budgets, no cabling or circuit records, and no IPAM. Also: no SNMP switch/PDU
  inventory, and no rack-aware scheduling.
- **Not yet multi-tenant.** One instance is one team, with a flat role model — no
  organisations, per-client tenancy, white-labelling, SCIM, SSO/SAML/OIDC or passkeys.
  There are also no SFTP panels, no subnet scan for onboarding, no OpenAPI spec and no i18n.
- **Not an SSH gateway that stores no secrets.** RackMap keeps reusable SSH credentials in an
  encrypted vault and reveals them under approval. It now also offers an OpenSSH user CA,
  server-side session recording and a command deny-list, which is the start of a
  short-lived-credential story rather than the end of one. It is not a hard containment
  boundary: the command filter is a signal on command text, not a sandbox
  ([why](./SECURITY.md#5-threat-model-in-the-projects-own-words)), and credential rotation on
  the hosts themselves is still manual.
- **Not a supported product with an SLA.** It is AGPL software without warranty. There is a
  published security-fix commitment in [docs/SECURITY.md](./SECURITY.md) and a paid support
  line is *proposed*, not sold.

---

## 🔌 Why SSH, and no agent

Three questions every serious reader asks. These are the real answers, with the file names so
you can verify them.

### Why no agent?

Because the cost of an agent is not the binary — it is the rollout, the package you own
forever, the CVE you patch on 400 hosts, the daemon that has to survive upgrades, and the
security review you must pass before it is allowed anywhere. Agent-based RMM is a fine
product category; it is just sold to a different buyer than the one who says *"I refuse to
install software on other people's servers."*

So RackMap connects over SSH, runs commands that already exist on a stock Linux box
(`nvidia-smi`, `journalctl`, `crontab -l`, `systemctl`, `ss`, `apt`/`dnf`/`zypper`,
`chage`), parses the text, and disconnects. What that buys: same-day coverage of hosts you do
not control (colo, customer hardware, an estate you cannot get a change ticket into). What it
costs, honestly: **agent fidelity is better.** A Netdata or Telegraf agent samples continuously
with far higher resolution and retention; RackMap samples on a poll, so a 200 ms spike and a
process that came and went between polls are invisible unless the host runs `atop`. There is a
reason "ATOP historical replay" exists as a feature. Judge us on inventory + zero-install
coverage + governance, not as a metrics database.

### How the encryption actually works

Two tiers, and neither key lives in the database.

**At-rest field encryption** (`apps/api/src/lib/crypto.ts`) — server passwords, tokens,
secrets are sealed with **AES-256-GCM** under a key derived from `APP_ENCRYPTION_KEY` (or
`APP_ENCRYPTION_PASSPHRASE`) with **scrypt**, using a random per-blob salt; blobs are versioned
(`v3` is current) so older records can be transparently re-sealed under the modern KDF.
`passwordEnc` is stripped from every server and service response and redacted in the audit log;
plaintext only ever crosses the wire through the deliberate, audited reveal path.

**The credential vault** (`apps/api/src/services/vault.service.ts`) — classic envelope
encryption, stored as `v2.<iv>.<tag>.<cipher>`:

1. **PBKDF2-HMAC-SHA512, 100,000 iterations, on the server** derives a 256-bit *key-encryption
   key* from your master passphrase and a random salt.
2. An ephemeral random 256-bit *data-encryption key* seals the secrets with AES-256-GCM.
3. The DEK is wrapped by the KEK. The database holds the salt, the wrapped DEK, and a verifier
   — **never the passphrase.**
4. Unlock happens server-side: the passphrase is sent over the connection, so run RackMap
   behind TLS (auto-unlock via `VAULT_PASSPHRASE` writes it to `.env` on the host, mode 600;
   ephemeral unlocks are per-operator and expire after 30 minutes).

Two consequences worth knowing: a stolen database dump is not a set of credentials, and a lost
passphrase is genuinely terminal — the recovery path (`forceDestroy`) mints a new DEK and makes
everything under the old one permanently unreadable, behind an explicit checkbox rather than an
accident. See [Encryption & Credential Vault](./encryption.md#-encryption--credential-vault).

### What the licence ping sends

Nothing by itself. There is no periodic licence ping, no boot-time beacon, and no usage
telemetry — activation is one HTTP `POST` made **only** when an admin clicks *Activate*, and
only if `LICENCIA_URL` is set. Its entire body is five fields
(`apps/api/src/services/license.service.ts`):

```json
{ "key": "<the key you pasted>", "hardwareId": "<32 hex chars of SHA-256(hostname:MAC) of the RackMap API host>",
  "deviceName": "<os.hostname() of the RackMap API host>", "os": "linux", "appVersion": "1.2.0" }
```

No managed server's hostname, IP, port, credential, inventory row, metric or secret is ever
included — and no host *count* either, since activation is per-install rather than per-host.
It does send the **RackMap API host's own** cleartext hostname to your licence server, which is
more than we would like; the fix (a random persisted install id instead) is documented as an
open item rather than papered over in [docs/SECURITY.md](./SECURITY.md#3-field-by-field-what-the-licencia-activation-request-actually-sends).

No network? Fine. A paid tier activates **offline** with an Ed25519-signed lease token that the
install verifies locally against `LICENCIA_PUBLIC_KEY` (`apps/api/src/services/licencia-crypto.ts`:
signature, issuer `licencia`, token type, and `exp`), so the token itself carries the
entitlements. Same shape as n8n's `N8N_LICENSE_ACTIVATION_KEY` / `N8N_LICENSE_CERT` split. When
it expires, the instance drops to Free limits and deletes nothing.
