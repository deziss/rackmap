# RackMap — Security, telemetry and the licence ping

Audience: the person who has to answer for giving this tool the SSH credentials to their
whole fleet. This page is deliberately specific. Where it makes a promise, it names the
file that implements it, so you can check rather than trust.

- Reporting a vulnerability, scope, and the operator hardening checklist:
  **[SECURITY.md](../SECURITY.md)** (repo root — GitHub only renders a root `SECURITY.md`
  in its "Report a vulnerability" UI, so that is where the reporting form lives).
- How the credential vault's envelope encryption works:
  [Encryption & Credential Vault](./encryption.md#-encryption--credential-vault).
- Every environment variable: [docs/CONFIGURATION.md](CONFIGURATION.md).

---

## 1. Supported versions and our CVE commitment

RackMap is a single-maintainer project, and we would rather state an honest number we can
hit than a grand one we cannot. Zabbix publishes "5 years of guaranteed security fixes" and
can honour it with a company behind it; we cannot say that yet, so we do not.

| Version line | Status | Security-fix commitment |
|---|---|---|
| **Latest minor** (currently 1.9.x) | ✅ Active | Fixed regardless of severity. Critical/High target: **7 days** from a reproducible report or public disclosure. Medium: next scheduled release. Low: best effort. |
| **Previous minor** (currently 1.8.x) | ⚠️ Security fixes only | Critical and High only, target **21 days**. Apply the upgrade path instead when you can. |
| **Older 1.x and 0.8.x** | ⚠️ Best effort | Critical only, no deadline. 1.0.0 dropped SQLite — [upgrade notes](../MIGRATION.md). |
| **< 0.8** | ❌ | Not supported. |

Restated as a policy:

1. **Every supported release carries security fixes for at least 12 months after its own
   release date**, and the latest minor always carries them regardless of age.
2. We commit to a **published advisory** (GitHub Security Advisory, with a CVE request when
   the impact warrants one) for anything exploitable by an unauthenticated user or by a
   lower-privileged role. We will not silently patch a remote-exploitable bug and stay quiet.
3. We commit to **not shipping known-exploitable dependencies**: Dependabot runs on this
   repo, and a `Critical`/`High` advisory in a runtime dependency is fixed or the release is
   held.
4. **What is *not* promised:** an SLA on feature bugs, back-ports to EOL lines, a formal
   pen-test cadence, SOC 2 / ISO 27001, or a contractual response time. RackMap is AGPL
   software with no warranty (see [`LICENSE`](../LICENSE), §16). A paid support subscription
   with a contractual CVE response time is a *proposed* tier — see
   [docs/open-core.md](open-core.md) — not something you have today.

If a version line goes more than 6 months without a release, treat it as end-of-life in
practice and say so in your risk register; curated lists like awesome-selfhosted
automatically remove projects inactive for 6–12 months, so a stale branch is not a secret
safety net.

## 2. No telemetry. Here is the entire outbound surface.

RackMap ships **no analytics, no crash reporting, no update check, no "phone home" on boot,
no unique install identifier beaconing, and no metrics shipped anywhere**. There is no
first-party usage telemetry to disable, because there is none to enable.

That claim is checkable. RackMap makes **two kinds** of outbound connection, and both are
enumerable: **(a)** four optional Licencia calls, all inert unless `LICENCIA_URL` is set, and
**(b)** the destinations *you* configured (alert channels, SMTP, and the SSH connections to
your own hosts). There is no third category, and nothing in either category runs on a timer for
vendor benefit.

Category (a), in full — `grep -rn "fetch(" apps/api/src --include='*.ts' | grep -v /tests/`
returns exactly these two files and no other:

| # | Where | Destination | When it fires | Auth header |
|---|---|---|---|---|
| 1 | `services/license.service.ts` → `activateLicense()` | `${LICENCIA_URL}/api/v1/licenses/validate` | **Only** when an admin clicks *Activate*, or at boot when `LICENCIA_LICENSE_KEY` is set | `x-api-key` when `LICENCIA_API_KEY` is set |
| 2 | `services/license.service.ts` → `deactivateLicense()` | `${LICENCIA_URL}/api/v1/licenses/deactivate` | Only when an admin clicks *Deactivate* | same |
| 3 | `services/checkout.service.ts` → `createCheckoutSession()` | `${LICENCIA_URL}/api/v1/customers` | Only during an admin-initiated checkout | same |
| 4 | `services/checkout.service.ts` → `completeCheckout()` | `${LICENCIA_URL}/api/v1/licenses` | Only when completing a checkout | same |

All four are **no-ops unless `LICENCIA_URL` is configured**, and there is **no periodic
renewal ping, no scheduler job, and no background revalidation of the licence**. The licence
is evaluated locally against the database row (`system_license`) and, for offline tokens,
against the Ed25519 public key. `grep` the schedulers: none of the `startX()` jobs in
`apps/api/src/index.ts` touch licensing.

The other outbound traffic is all **you** pointing RackMap at things you asked for:

- **Alert webhooks / Slack / Teams / Discord / PagerDuty / Telegram** — to the URLs and
  servers you configured, through a guarded HTTP client (`lib/outbound-http.ts`, `node:http` /
  `node:https`, not `fetch`) that resolves and pins the DNS answer, refuses redirects, and by
  default refuses private, link-local and cloud-metadata addresses unless you explicitly set
  `ALERT_OUTBOUND_ALLOW_PRIVATE`, `ALERT_OUTBOUND_ALLOW_HTTP`, or a narrow
  `ALERT_OUTBOUND_ALLOWLIST`.
- **Service probes and SSL-certificate checks** — TCP connects and `tls.connect` handshakes to
  the hosts and domains *you* registered, on the ports *you* entered.
- **Out-of-band BMC traffic (IPMI / Redfish)** — to the `bmcAddress` you attached to a server,
  on the management network. This lane is **stricter** than the alert rule and has no
  `..._ALLOW_PRIVATE` sibling: `BMC_OUTBOUND_ALLOWLIST` is empty by default, so a stock install
  contacts no BMC at all, and there is no switch that makes "any private range" reachable. That
  asymmetry is deliberate — a BMC address is per-server and writable with `bmc.control`, so a
  blanket private-range allowance would turn that permission into an internal-network scanner
  carrying an attacker-chosen login. Redfish verifies certificates by default
  (`BMC_TLS_INSECURE_DEFAULT=false`), and both that flag and the per-credential
  `tlsMode: "insecure"` opt-in write audit rows. `docs/CONFIGURATION.md` has the reasoning.
  `bmcAddress` is **not** writable through the ordinary `PATCH /servers/:id`; attaching a BMC
  needs `bmc.manage`.
- **SMTP** — the relay in your `SMTP_*` settings.
- **Object storage (backup copies)** — the S3-compatible endpoint you configured in
  Settings → Object Storage. This is the one lane that carries **a full database dump**, so
  unlike the others it is deliberately https-by-default rather than merely
  private-address-gated: `OBJECTSTORE_OUTBOUND_ALLOW_HTTP=false` and
  `OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE=false` in a stock install, and link-local /
  cloud-metadata addresses stay refused whatever those say. TLS verification has no
  insecure opt-in for this rule. It has its own switch set, so running MinIO on a LAN does
  not widen what a webhook or a BMC probe may reach. There is **no** client-side encryption:
  at-rest encryption is whatever `AES256` / `aws:kms` the endpoint honours, which is not the
  same as holding the keys, so the recommendation is TLS plus SSE plus a bucket nobody else
  can read. Saving the destination is admin-only (`objectStore.manage`) because repointing
  it is a one-click exfiltration path, the secret access key is sealed at rest and has no
  reveal endpoint, every dump download is audited and rate-limited, and remote deletes
  (`objectStore.prune`) are refused for a prefix that could mean the whole bucket.
- **SSH to your hosts** — your configured ports, out of necessity, using stock remote
  commands; nothing is installed on them (this is the product's core guarantee).

**Air-gap check:** with no `LICENCIA_URL`, a fully offline RackMap makes no outbound request to
any third party of its own accord — the only connections it opens are to hosts you registered.
Set `LICENCIA_URL=` (empty) and, if you want certainty, run the container with no route to the
internet — every feature except paid-tier activation keeps working. See §4 for activating a paid
tier with no network at all.

> ⚠️ Docker Compose currently defaults `LICENCIA_URL` to
> `http://host.docker.internal:3003` when unset
> ([docker-compose.yml](../docker-compose.yml), `LICENCIA_URL: ${LICENCIA_URL:-...}`).
> With no Licencia server listening on the host that request simply fails and nothing
> changes — but it is a real DNS/connect attempt rather than a true no-op, and "we are AGPL
> and make zero connections" deserves better than a connection attempt to a localhost port
> in the default config. **Proposed fix, not applied here** (out of scope for a docs
> change): default `LICENCIA_URL` to the empty string in Compose, and gate
> `autoInitLicenseFromEnv()` on an explicitly-set value. Until then, set `LICENCIA_URL=`
> in your `.env` if you want zero connection attempts.

## 3. Field-by-field: what the Licencia activation request actually sends

This is the section that decides the air-gap sale, so it is written as an enumeration of
literal request bodies in the current source, not as an aspiration. Cited lines are from
`apps/api/src/services/license.service.ts` and `apps/api/src/services/checkout.service.ts`
on the current `main`/branch tip.

### 3.1 `POST /api/v1/licenses/validate` (licence activation) — the "ping"

```jsonc
{
  "key":         "<the licence key the admin pasted>",   // sent back to us, verbatim
  "hardwareId":  "<first 32 hex chars of SHA-256(hostname + ':' + first non-internal MAC)>",
  "deviceName":  "<os.hostname() of the machine running the RackMap API>",
  "os":          "linux",            // process.platform
  "appVersion":  "1.2.0"             // apps/api/package.json version
}
```

Five fields. That is the whole activation ping. Note honestly what one of them is:

| Field | Contains your data? | Notes |
|---|---|---|
| `key` | no | The licence key itself; it is a credential *for* us, not customer data. Sent over HTTPS to `LICENCIA_URL`. |
| `hardwareId` | indirectly, weakly | A one-way hash (`licencia-crypto.ts` → `generateHardwareFingerprint()`), and it **does** derive from the API host's real hostname and a MAC address — so it is a persistent install fingerprint, and a determined holder of the hostname+MAC could confirm a match. It is *not* one of your managed hosts' names. Comparable to n8n's published `deviceFingerprint`, which is described as a hash derived from the instance's encryption key; ours is derived from host identity instead. See §3.5 for the gap this creates. |
| `deviceName` | **yes** | `os.hostname()` in the clear, of the **RackMap API host**. This is the machine running the container, not a managed server. |
| `os` | no | `process.platform`, e.g. `linux`. |
| `appVersion` | no | Used for support triage. |

**It never sends: any managed server's hostname, IP address, port, SSH credential, vault
contents, inventory rows, metric samples, audit-log content, usernames, e-mail addresses, or
any secret.** Verified by inspection — the only values in that body are the five literal
expressions above, all sourced from `node:os`, `process.platform`, the package version, and
the admin's pasted input.

### 3.2 `POST /api/v1/licenses/deactivate`

```jsonc
{ "key": "<current key>", "hardwareId": "<same hash as above>" }
```

### 3.3 `POST /api/v1/customers` (only when an admin starts a checkout)

```jsonc
{ "email": "<admin user's email>", "name": "<admin user's name>", "company": "<optional, typed by admin>" }
```

This is a *billing* call, not an activation call, and it **does** send personal data — the
name and email of the purchasing account, which is exactly what a seller needs to make an
invoice. It only happens when an admin initiates a purchase. If billing is disabled
(`BILLING_MODE=disabled`, the default) no checkout is possible and this call is unreachable.

### 3.4 `POST /api/v1/licenses` (only when completing a checkout)

```jsonc
{
  "type": "SUBSCRIPTION" | "PERPETUAL",
  "maxActivations": 3 | 10,
  "metadata": { "tier": "<plan>", "customerEmail": "<as above>", "orderId": "<local order id>", "product": "rackmap" }
}
```

### 3.5 The requirement this page exists to enforce — and where reality falls short

The standard RackMap commits to in writing:

> A licence check must disclose every field it sends, must send at most a **count** of
> managed hosts, and must never send hostnames, IP addresses, secrets, or inventory content.

Against that standard:

- ✅ No managed-host identifiers are sent. No secrets, no inventory, no metrics. Verified
  field-by-field above against current code — and there is no periodic ping to widen.
- ✅ No host *count* is sent either. Activation is per-install (via the `hardwareId` hash),
  not per-managed-host, so we do not need the count and chose not to send it. If a future
  release adds metering (e.g. to enforce a 100-host Pro tier server-side), the count is the
  most it may send; that change would need to update this page and be announced.
- ⚠️ **Gap, stated plainly:** `deviceName` is a cleartext hostname, and `hardwareId` is a
  hash of hostname+MAC — both referring to the *RackMap API host itself*, not to managed
  fleets. We are documenting this as-mismatched rather than relabelling it as fine. The
  minimal fix (a code change, deliberately not made in this docs-only slice — tracked as
  open item 3 in §6): send a random, persisted per-install `installId` (n8n's approach) and
  drop `deviceName`, keeping hostname details only in local logs. A customer can then
  allowlist one opaque UUID forever.
- ⚠️ Activation is the *only* path to a paid tier today, so an air-gapped site currently has
  to choose between no paid features and a network call. §4 closes that with the offline
  certificate, which already works offline today but is rougher to operate.
- ⚠️ **Licence-key format weakness, disclosed for completeness.** In `license.service.ts`,
  when `LICENCIA_URL` is unreachable the code falls back to granting a paid tier for **any**
  key string — but only when `BILLING_MODE=simulated` or `NODE_ENV !== "production"`; in
  production with `BILLING_MODE=disabled` (the Docker default) that path throws instead. A
  reachable instance running `NODE_ENV=development` or `BILLING_MODE=simulated` therefore
  has no licence enforcement at all — which is intended (demos) but is a support-scam and
  billing-abuse surface. Related and worse: when verifying an **offline** Ed25519 token,
  `subMatches()` (which binds a token to the specific licence key, `sha256(key)[0..16]`) is
  imported and **never called**, and `verifyLicenseToken()` is called with no
  `expectedTenantId`. A validly-signed token from *any* customer of the Licencia
  infrastructure is therefore accepted by *any* RackMap install that has the public key
  configured, and an Enterprise-tier token minted by the issuer is not bound to one install
  (`header.typ` is checked against `LIC`/`LEA`/`ACT`, expiry is checked, tenant/subject
  binding is not). That is a licensing-integrity finding, not a security control bypass —
  the signature, issuer and expiry checks are real, and no security feature is gated on
  licensing — but a signed-token leak is a permanent unbounded licence leak. We are
  reporting it to ourselves here as the first honest entry of this kind in this repo.

## 4. Offline / air-gap activation (works today; the n8n `N8N_LICENSE_CERT` pattern)

Air-gapped use is not a degraded experience in RackMap: the free tier runs fully offline,
and a **paid** tier can be activated with no network access at all, because verification is
done locally against a public key rather than by asking a server.

**Online install (default path).** Set `LICENCIA_URL` (and `LICENCIA_API_KEY` if used),
paste the key in **Settings → Subscription & Billing → Activate**, done. Payload as in §3.1.

**Air-gapped install.** Two artefacts, never both — the same shape n8n documents with
`N8N_LICENSE_ACTIVATION_KEY` vs `N8N_LICENSE_CERT`:

1. **Online licence key** → not usable (no network), and deliberately *not* substituted by
   a weaker fallback in production.
2. **Offline signed lease token** → the air-gap artefact. A base64url, three-part
   `header.payload.signature` blob signed with the vendor's **Ed25519** key, verified by
   `services/licencia-crypto.ts` (`verifyLicenseToken()`), which checks: exactly three
   parts, Ed25519 signature over `header.payload`, `iss == "licencia"`, `typ ∈ {LIC, LEA,
   ACT}`, and `exp` in the future. Entitlements come from the payload —
   `ent.tier`, `ent.features` (the 12 feature flags as a JSON object),
   `ent.limits.max_servers` — so the token *is* the licence.

Operationally, for an isolated customer:

```
customer → (offline channel: e-mail, PDF portal) → vendor issues a lease token
vendor issues: LICENCIA_PUBLIC_KEY (SPKI PEM, public) + the signed token (with expiry)
customer:      sets LICENCIA_PUBLIC_KEY in .env, pastes the token into
               Settings → Subscription & Billing, or sets LICENCIA_LICENSE_KEY
               = the token for headless activation at boot
```

Zero outbound requests. Renewal = a new token, pasted again; when `exp` passes,
`getLicenseStatus()` reports `Free Community Edition (License Expired)` and nothing about
the data is deleted. Because the customer pastes a *public* key, it is worth stating what
that does and does not allow: it lets the install verify tokens signed by the matching
private key, and grants it nothing else.

**Known rough edges of the offline path, stated so nobody is surprised:**

- `LICENCIA_URL` is set in your environment → activation attempts the *online* call first
  (`deviceName` etc. as in §3.1) and only then falls back to the offline token when the
  fetch fails with a network error. On a truly isolated box that means a connection attempt
  (and its timeout) before your token is honoured. **Set `LICENCIA_URL=` empty and
  `LICENCIA_PUBLIC_KEY` when activating offline**, and the offline path is used directly.
- Token validity is not bound to your install (§3.5): a leaked token is not crippled to one
  machine, and there is no revocation list for offline tokens — only `exp`. Mitigation:
  issue short-lived renewals for air-gapped sites until install binding lands (paste the
  `hardwareId` from **Settings → Subscription**, which the UI already shows, into the token the
  vendor signs for that install). The token payload declares a `gra` grace field in
  `licencia-crypto.ts`'s type but nothing in RackMap reads it, so `exp` is the only real limit.
- **Offline licences are priced above standard**, in this repo's proposal, not because the
  certificate costs more to make but because it transfers signing-ceremony liability and
  because that is how n8n prices it (air-gapped licences cost more than standard ones, and
  usage reporting from air-gapped instances is Enterprise-only). If you need an
  inventory-free *usage* attestation without a network, run your own reporting rather than
  asking RackMap to send one — it will not.

## 5. Threat model, in the project's own words

**What RackMap is, security-wise:** a *privileged credential broker*. It holds reusable
SSH credentials (encrypted) for every host you register, derives keys from a master
passphrase, runs root-level scripts over SSH, and exposes a browser terminal. It is *not* a
bastion host, not a secrets manager, and not a zero-trust access plane. Model it as "the
one box that would hurt most to lose, which you should firewall hardest".

**Assets:**

1. Fleet SSH credentials (server passwords/keys in `Server.passwordEnc`, vault-wrapped
   secrets, uploaded private keys, AI-inference bearer tokens) — the crown jewels.
2. The inventory itself (hostnames, IPs, ports, topology, GPU fleet, owners) — a map for an
   attacker even with no credentials.
3. Remote execution as an *authenticated* capability (runbooks, OS-user writes, cron saves,
   systemd actions, patch apply, access-grant creation) — the intended feature, and therefore
   the highest-value thing to protect from abuse.
4. The audit trail — its absence is how an intrusion becomes undetectable.

**Adversaries in scope:**

| Adversary | Primary defences (implemented) |
|---|---|
| Unauthenticated network attacker | Better Auth sessions, per-IP **and** per-account sign-in rate limits, WS upgrade re-validates session + ban + RBAC, CORS locked to `WEB_ORIGIN`, unauthenticated surface is only `/api/v1/ping/:token` (Heartbeat token check-ins) and auth endpoints |
| Authenticated `viewer` / `editor` escalating to root | RBAC defined once (`packages/shared/src/permissions.ts`) and enforced API-side per route; editors are hard-blocked from root / root-equivalent accounts, sudoers, privileged groups (`sudo`, `wheel`, `docker`, …), root's crontab and `/etc/cron.d`, protected systemd units, and from approving their own sensitive runs; uid-0 / `chage`-style host-side expiry on grants |
| Stolen credential / stolen session | TOTP 2FA for accounts; scoped API keys with expiry and minimum `scopeRole`; short, expiring access grants; password reveal is admin-or-approved-request only and audit-logged; sessions revocable |
| Stolen licence/tenant secret | (licensing only — signature + issuer + expiry enforced; install binding outstanding, §3.5) |
| Attacker who owns the RackMap **host/container** | Out of scope by construction — the box can decrypt. That is why §6 says to firewall this host the way you firewall a jump host: DB on `127.0.0.1` (`POSTGRES_BIND`, default), secrets in `.env` (mode 600), TLS from a reverse proxy you control |
| Attacker who owns the database dump alone | Passwords are AES-256-GCM under `APP_ENCRYPTION_KEY`, and vault-wrapped secrets additionally need `VAULT_PASSPHRASE`, which is *not* in the DB (only salt + verifier). Keep either key out of the backup set — and remember the dump now usually exists in **two** places, `BACKUP_DIR` and the bucket, with RackMap holding no encryption key of its own for the copy |
| SSRF via alert webhooks | Pin-to-resolved-IP, no redirects, private/link-local/metadata refused by default, explicit narrow allowlists; webhook signing with an `X-Rackmap-Delivery` id |
| Command injection into managed hosts | Root work runs as a script uploaded over **stdin** (`X-Sudo-Password` reaches only sudo's stdin; nothing sensitive goes on a remote command line) plus shell-escaping helpers (`services/shell-escape.ts`); runbook scripts are authored only by admins, optionally gated on a second admin's approval, with before/after audit state |
| Rogue/changed SSH server | Per-endpoint host-key pinning, `SSH_HOST_POLICY=accept-any|tofu`. The default is `tofu`, so a changed key aborts the handshake before any credential is offered; `accept-any` is an explicit opt-in and prints a startup warning |
| Supply chain | Dependabot, pinned lockfile, multi-stage non-root images (API runs as `node`, uid 1000). No SBOM artefact is published yet — see open items |

**Trust boundaries you own:** the reverse proxy in front of RackMap, anything that can read
`.env`, the backup volume, the backup bucket (and the object-store key that writes to it), and every admin account. There is no SSO/SAML/OIDC, no SCIM, no
passkeys and no multi-tenancy today — a single flat instance is the assumption, which is
fine for one team and a design limit for service providers, called out in
[What RackMap is not](./why-rackmap.md#-what-rackmap-is-not).

**Known architectural objection, answered honestly:** RackMap stores *reusable* credentials
and reveals them under approval. Teleport, JumpServer and Warpgate mint short-lived
certificates instead, which is strictly stronger, because after the fact nothing remains to
leak. RackMap's answer is an OpenSSH signing CA (post-approval principals- and
validity-limited certificates, hosts opting in via `TrustedUserCAKeys`), plus server-side
session recording and a command deny-list — still agentless, and it *can remove* reusable
credentials from the fleet once every operator has migrated to certificates. That answer
ships today (see "SSH certificate authority", "Session recording" and "Command filtering" in
[docs/CONFIGURATION.md](CONFIGURATION.md)), but it is opt-in: until a host has
`TrustedUserCAKeys` set and its operators' keys are gone from `authorized_keys`, both paths
exist and the weaker one still governs. This page is not going to pretend the objection was
wrong, only that it is now partly answered.

## 6. Open security work items (honest, and deliberately unclosed)

Not a disclosure — an admission of what is missing, so nobody has to discover it:

1. **No SBOM, no published pen test, no OpenSSF Scorecard badge yet.** Nothing to point at;
   each is a documentation-grade trust artefact we intend to produce.
2. **No SBOM / pen test tooling behind the artefacts in item 1.** The machine-readable
   contract answer to "how do I audit your auth surface?" is now the OpenAPI 3.1 document
   served at `/api/openapi.json` (reference UI at `/api/docs`), generated from the live
   router so it cannot drift; [docs/api.md](api.md) remains the prose narrative.
3. **Install binding for offline licences and dropping `deviceName`** (§3.5, §4) — the two
   changes that would make the licence ping match the promise in §3 verbatim. Code changes,
   intentionally not made in a docs slice.
4. **`LICENCIA_URL` defaulting to `host.docker.internal:3003`** in Compose (§2 box).
5. **The recording and filtering that shipped are aids, not boundaries.** Sessions are
   recorded (asciicast) and a command deny-list refuses and records obvious damage, but neither
   can see history-recalled or interpreter-generated commands, and neither contains a willing
   operator. Credential *rotation* on the target hosts is still a manual act — the vault
   reveals, it does not roll. For regulated buyers the remaining gap is the last one.
6. **Maintenance windows suppress delivery, not the probe.** Planned work is labelled
   maintenance in status history and escalation stops on acknowledgement, but a window only
   mutes outbound notification; inbound webhook ingest is deliberately never suppressed, so a
   monitoring system paging RackMap directly bypasses the window.
7. **No MFA enforcement policy** (TOTP exists but cannot be mandated per role), no SSO, and
   no IP allowlists at the application layer.
8. **Host-key pinning still has no visual diff for a rebuilt fleet.** The default is now
   `tofu` (it used to be `accept-any`, which was a MITM-by-default posture until an
   operator noticed the checklist), so a changed key is refused before any credential is
   offered. The remaining sharp edge is operational rather than cryptographic: a fleet
   that legitimately rebuilds its hosts has to re-pin deliberately, and `accept-any` +
   `SSH_HOST_KEY_ALLOW_REPIN=true` is still available as the deliberately-insecure escape
   hatch that makes exactly that class of mistake invisible.

## 7. Attesting this page for your own review

Everything above is falsifiable in a few minutes:

```bash
# 1. Optional vendor calls (expect only the two Licencia files) …
grep -rn "fetch(" apps/api/src --include='*.ts' | grep -v /tests/
# … and the users of the one guarded outbound client (alert channels + probes only)
grep -rln "lib/outbound-http" apps/api/src --include='*.ts' | grep -v /tests/
# … plus the SSL checker, which does its own tls.connect to domains you registered
grep -rln "tls.connect" apps/api/src --include='*.ts' | grep -v /tests/

# 2. No scheduler job touches licensing
grep -rn "getLicenseStatus\|activateLicense" apps/api/src/index.ts apps/api/src/services/*.ts | grep -i start

# 3. The activation body, verbatim
sed -n '/licenses\/validate/,/^      }/p' apps/api/src/services/license.service.ts

# 4. Offline verification logic
sed -n '1,120p' apps/api/src/services/licencia-crypto.ts

# 5. Licence state is local and has no renewal timer
grep -n "SystemLicense" -A 14 apps/api/prisma/schema.prisma
```

Corrections to this page are Pull Requests, not e-mails: if reality and this document
disagree, the document is wrong, and we would like to know.
