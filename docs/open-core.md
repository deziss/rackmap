# The open-core model — **policy**

> **Status: POLICY, adopted with the Enterprise packaging split (branch
> `gap/ee-tree`, `ee/` workspace package).** The status of this file changed
> from proposal to policy when the gated surfaces it argued for were moved
> into `ee/` under a separate commercial licence and the core stopped
> containing them. Concretely, what is now settled:
>
> - the tier boundaries in §3–§4 (implemented by the feature tables in
>   `apps/api/src/services/license.service.ts` and
>   `apps/api/src/services/auth-policy.service.ts` — those two files, not
>   prose, are the gate),
> - the security position in §5 (authentication/authorisation/tenant isolation
>   stay free; the *gates* are core code and read a licence they cannot
>   self-issue),
> - the packaging rule in **Appendix A**: enterprise-only code lives in `ee/`,
>   the AGPL core never statically imports it, and a free install contains zero
>   enterprise bytes. Appendix A is the enforceable contract; treat it as
>   policy.
>
> Changing a tier boundary is a policy change, and it moves through the shared
> tier tables (`packages/shared/src/schemas/license.ts`,
> `packages/shared/src/schemas/auth.ts`) plus their tests — not by editing this
> file. "Free forever" (§2) means what it says: the free tier is a complete
> product, not a decayed trial.
>
> The sections below keep their proposal-era wording in places; where prose and
> code disagree, the code plus Appendix A win. For end-user pricing, read the
> [Licensing Tiers](./licensing.md#-licensing-tiers-licencia) table.

---

## 1. Why propose anything at all

Two independent pressures, one legal/distributive and one commercial, and they agree:

**a) Curated-list eligibility.** awesome-selfhosted's main list requires the listed artefact
to be **100% Free Software**. Feature flags that disable functionality inside the AGPL tree
are, by their standards, a limited edition — which belongs in their separate `non-free.md`,
whose preamble warns readers that such software "may contain anti user-freedom features".
Their guidance for open-core projects is effectively: keep paid functionality in a
**physically separate `ee/`-style tree**, as Docmost does — verbatim from Docmost's README:

> "Docmost core is licensed under the open-source AGPL 3.0 license. Enterprise features are
> available under an enterprise license (Enterprise Edition). All files in the following
> directories are licensed under the Docmost Enterprise license… `apps/server/src/ee`,
> `apps/client/src/ee`, `packages/ee`"

Today every line of RackMap — including every gated feature — is in the AGPL tree and is
therefore *yours to take*, with the flags a matter of configuration rather than law. That is
also the honest way to say it: **the paywall is a courtesy, not a wall.**

**b) The free tier is currently losing to hobby projects.** Free today keeps inventory,
probes, metrics, the terminal, the vault and the audit log, but has **runbooks, patch
scan/apply, cron save, systemd actions, OS-user writes, drift detection, hardware discovery
and multi-channel alerts all disabled**. Meanwhile `pantau` (57★, MIT), `vortex` (111★,
MIT), `LiteDeck` (50★, Apache-2.0), `LemonSees` (48★, MIT) and `suar` (AGPL, 2★) give all of
that away for free with no revenue model whatsoever — some of them with less polish, none of
them with a maintenance contract. The free tier is competing on *features* in a market where
features are free, while the paid value sits behind the one wall this audience is most
allergic to.

So: move the paid line **off features a single admin uses every day, and onto scale,
governance, air-gap and support** — which is also the line that n8n, GitLab, Cal.com,
Netdata, Checkmk, Zabbix and Bitwarden all actually monetise (see §4).

## 2. Current state, verified from code

Tiers as configured today (`checkout.routes.ts` prices, `license.service.ts` entitlement
tables, `FREE_MAX_SERVERS = 10`):

| Tier | Price (as listed) | `max_servers` |
|---|---|---|
| Free Community | $0 | 10 |
| Pro | $39/mo ($31 annual) | 100 |
| Enterprise | $249/mo ($199 annual) | −1 (unlimited) |

Enforcement is `assertFeatureEnabled(feature)` (24 call sites across
`access-grant.routes.ts`, `cron.routes.ts`, `cron-monitor.routes.ts`,
`heartbeat.routes.ts`, `server-drift.routes.ts`, `patch.routes.ts`,
`server-patch.routes.ts`, `runbook.service.ts`, `runbook-scheduler.ts`,
`server.routes.ts`, `systemd.routes.ts`) plus `assertCanAddServer()` on server creation,
plus a separate alerting-specific gate in `services/alerting/license.ts` (1 free UI channel,
no Teams/PagerDuty, no filters or templates; env-managed `NOTIFY_*` channels always allowed;
lapsed licences mark deliveries `suppressed` rather than deleting channels).

### The twelve flags as they stand, and where each should sit

"Today" = `FREE_FEATURES` / `PRO_FEATURES` in `license.service.ts`. "Recommended" is the
proposal in §3. **No flag moves without the maintainer's decision.**

| # | Flag | What it gates (call sites) | Today | Recommended | Why |
|---|---|---|---|---|---|
| 1 | `hardware_discovery` | One-click detect+persist CPU/RAM/disk/OS/accelerators over SSH | Pro | **Community** | Onboarding is the funnel. A free user with 10 manually-typed servers never sees the product's best property: 40 rows with specs filled in after clicking one button. Gating it optimises for people who already committed. |
| 2 | `atop_history` | ATOP historical replay (dates, intervals, top procs per interval) | Pro | **Pro** | Genuine scale/depth feature: forensics across a fleet is what a team pays a vendor for, and `atop` install/read stays available. The one flag whose paid placement is defensible today *as a feature*. |
| 3 | `remote_os_users` | Create/update/lock/delete Linux accounts and sudoers rules | Pro | **Community** (root-equivalent targets stay admin-gated by RBAC, unchanged) | Account management is a single-admin daily operation. A hobby MIT project hands it over free, and it is already RBAC-protected — permission, not wallet, is the right control. |
| 4 | `auto_update` | Enable/disable/remove `unattended-upgrades` per server | Pro | **Community** | Security hygiene. Gating "let your hosts patch themselves automatically" behind a paywall is the single worst-reading gate in the whole list to a self-hosted audience, and it is the sort of thing a HN comment turns into a five-minute thread. |
| 5 | `multi_channel_alerts` | Channels beyond 1 UI channel; Teams, PagerDuty, filters, custom webhook templates | Pro | **Pro** | Correct gate. Keep unlimited env-managed `NOTIFY_*` channels free (they already are) so the free tier still alerts. Channel count and enterprise notifiers are a team/scale concern, and this is how every alerting-adjacent FOSS project draws it. |
| 6 | `unlimited_servers` | `max_servers` beyond the free cap | Pro/Ent | **Keep, but re-cut as the primary gate:** Community = **unlimited hosts** | This is the flag to *retire* from Community (see §3): per-host metering is exactly the "growth tax" the Zabbix framing attacks, and a 10-host cap hands every competitor with 57 stars the line "it costs money after ten machines". Host count comes back only for the paid tiers' *support scope* and the MSP licence, or as soft telemetry-free tiers if revenue requires it. |
| 7 | `remote_cron` | Cron editor save/run-now, cron-monitor heartbeat wrapping | Pro | **Community** (read/list stays free) | Crontab editing over SSH is the founding use case, and it is what a reviewer tries in the first 60 seconds. A read-only crontab viewer that refuses to save reads as a demo, and demos get 1 HN point. |
| 8 | `runbooks` | Saved scripts run across the fleet, dry run, schedules, two-person approval | Pro | **Community for execution; Pro for fleet-scale conveniences** (schedule at volume, per-tag bulk targeting, retained run output beyond N days) | This is the most valuable flag to ungate: **governed execution with second-admin approval is RackMap's actual moat**, and a free tier that cannot demonstrate it cannot sell it. Two-person approval is worth more as a free taste than as a paywall feature, and the moat argument (research §2) depends on it being seen. Move only the retention/volume edges to Pro. |
| 9 | `service_manager` | systemd start/stop/restart/reload/enable/disable (protected units already admin-only) | Pro | **Community** | Another daily single-admin operation, free in every MIT competitor. |
| 10 | `patch_management` | "Scan now" and apply (security-only or all; nightly report already free) | Pro | **Community for scan + apply (admin-only), Pro for fleet reporting + retention** | Patch *application* is table stakes that pantau and suar give away. Patch *policy reporting across a fleet* (the "which 60 of 400 hosts need a reboot" export) is the invoiceable artefact — Katello sells patch *content*, nobody sane sells the ability to run `apt upgrade`. |
| 11 | `drift_detection` | Nightly snapshot scans, compare, acknowledge (baseline acceptance admin-only) | Pro | **Community for snapshots + diffs; Pro/Enterprise for policy checks and evidence packs** | Passive drift snapshots are the free taste; desired-state *policy* with exported evidence is the compliance artefact (B.2 pattern #2: keep the audit artefact free, sell the *export*). LemonSees out-niches us on compliance evidence already — better to give away the snapshot and sell the audit pack. |
| 12 | `access_expiry` | Time-boxed access grants (expiring OS accounts/keys, host-side `chage` + `expiry-time`) | Pro | **Community** | It is a *safety* control — it shortens how long credentials remain valid. Gating a control that reduces exposure is a bad look, and it is already RBAC-gated. Sell recording/filtering/rotation around it later; never the expiry itself. |

Unchanged: pricing is per-instance (no per-seat tax), activation, deactivation, and checkout
remain admin-only, and `assertFeatureEnabled` never gates a *security control* (an
unlicensed instance must never become less safe) — today true, and worth writing down as a
constraint so it stays true.

## 3. Recommended tier model

| | **Community** (free, AGPL, all features a single admin uses) | **Pro** (per instance) | **Enterprise** (per instance) |
|---|---|---|---|
| Hosts | **Unlimited** | 25 / 100 / 250 tiers | 250+, unlimited |
| Inventory, probes, live metrics, GPU, logs, SSL | ✓ | ✓ | ✓ |
| Browser terminal, vault, RBAC, audit log, 2FA | ✓ | ✓ | ✓ |
| Runbook execution + two-person approval | ✓ | ✓ | ✓ |
| Cron editor, systemd actions, OS users, patch scan/apply, drift snapshots, access grants, discovery, auto-update, heartbeats, ATOP read | ✓ | ✓ | ✓ |
| Notifications | 1 UI channel + unlimited `NOTIFY_*` env channels | unlimited channels, Teams, PagerDuty, filters, templates | ✓ + SIEM/log-stream export |
| Retention | 30 days of status history / run output | extended | custom + immutable |
| Reports | CSV of current views | scheduled PDF/CSV reports, patch & access-review packs | compliance evidence packs |
| Status pages | — | ✓ | ✓ + white-label |
| Container/workload inventory | — | ✓ | ✓ |
| SSO (SAML/OIDC *sign-in*) | ✓ (never gate bare SSO — free in several FOSS rivals) | SCIM, group mapping, enforced SSO, JIT | ✓ |
| Governance | request/approve, expiry | ✓ | **SSH CA with session recording + command filtering**, compliance policy |
| Air-gap | **free, fully offline activation of the Community tier** (a public key is not required to run free software) | — | **signed lease certificate, priced above standard** |
| Support & CVE SLA | Community (best effort, this repo) | Response-time targets on commercial issues | Contractual CVE response time, named engineer, upgrade assistance |
| Multi-tenancy / MSP | — | — | Per-client tenancy, white-label terminal + approval e-mails + status pages, one flat multi-client licence |

Three naming constraints to keep, because they are what makes the above credible rather than
generous-but-hollow:
1. **"Free" must not mean "nagware".** Unlimited hosts with 30-day retention and one UI alert
   channel is a complete daily driver, and the README, this file and the pricing page must be
   able to say so without an asterisk. Do not gate anything a free user would consider
   baseline (their own data, their own credentials, exports of what they entered).
2. **Gate on scale, governance, air-gap and support** — the four proven levers (n8n
   Business/Enterprise, GitLab Premium/Ultimate, Checkmk Pro/Ultimate, Zabbix support
   subscriptions, Netdata Cloud On-Premises, Bitwarden Enterprise), and none of them is
   "single-admin feature X".
3. **Say "no license fees, no growth tax" only if the host gate is truly gone.** Zabbix's
   framing earns trust because it is literally true. If a host-count gate stays, describe
   tiers in hosts honestly rather than borrowing the slogan.

## 3b. Enterprise auth as actually shipped (Tier 4)

The auth gates are a **second axis** keyed off the same licence row, not a 13th
`LicenseFeature` — `AuthFeature` in `packages/shared/src/schemas/auth.ts`, resolved in
`apps/api/src/services/auth-policy.service.ts` with the same table-driven shape as
`PRO_FEATURES` above. Shipped today:

| `AuthFeature` | Free | Pro | Enterprise | Rationale |
|---|---|---|---|---|
| `passkeys` | ✓ | ✓ | ✓ | Constraint #1 verbatim: your own credentials are baseline. A paywalled security upgrade is a security downgrade, and every FOSS rival gives passkeys away. |
| `sso_oidc` | — | ✓ | ✓ | Consistent with the "never gate bare SSO" instinct in the table above *if* the free tier grows an org tier; today Pro is the first org tier, and this is the row most likely to move to Community if the free tier is ever re-cut. Re-read constraint #1 before shipping that change. |
| `jit_provisioning` | — | ✓ | ✓ | Scale/automation (no human creates the account). |
| `sso_enforced` | — | — | ✓ | Governance: refusing one login method estate-wide is a policy control, and it is the single highest-risk toggle in the feature. |
| `group_mapping` | — | — | ✓ | Governance: IdP-authored roles, i.e. delegation of authority. |
| `scim` | — | — | ✓ | Governance + scale: out-of-band lifecycle writes from the customer's directory. |
| `mfa_enforced` | — | — | ✓ | Governance: it can lock a customer's own people out. Never free-gated in a way that lets a *third party* (an IdP, a SCIM sweep) turn it on. |

Non-negotiable properties of this gate, which keep constraint #1 true even on the paid
rows: a free instance keeps working entirely with passwords + its own 2FA; **downgrade
never disables auth** — gated *writes* get a `403` with an upgrade sentence while every
read still works, so a lapsed customer can always inspect and fix their own login
config; the break-glass account remains reachable on every tier; and no gate is
enforced client-side only.

## 4. The physical separation (the part awesome-selfhosted actually checks)

Recommended layout, Docmost's pattern, per-file licence rather than per-directory vibes:

```
apps/api/src/                # AGPL-3.0-only — everything a Community install needs
ee/                          # NEW: Enterprise Edition, own licence header + LICENSE_EE.md
  README.md                  # what is here, and under what licence it is available
  src/
    ssh-ca/                  # cert CA, session recording, command filter (research T1-2)
    compliance/              # policy engine, evidence packs
    msp/                     # tenancy, white-label
    airgap/                  # signed lease-token issuance / monitoring helper
LICENSE                      # AGPL-3.0-only  (canonical GNU text — untouched)
LICENSE_EE                   # Enterprise licence text, referenced by ee/** headers
```

Rules that make the claim defensible:

- Every file under `ee/` carries `// SPDX-License-Identifier: LicenseRef-RackMap-EE` (or
  similar) and a pointer to `LICENSE_EE`; every file outside it keeps
  `SPDX-License-Identifier: AGPL-3.0-only` (see
  [CONTRIBUTING.md](../CONTRIBUTING.md) for the header convention).
- The **free build must not import `ee/`**. A Community tarball with `ee/` deleted must type,
  build, boot and pass its tests. That is the one property a maintainer of a curated list can
  check in ten minutes, and it is what "100% free software, physically" means.
- Gate the EE code behind *module registration*, not `assertFeatureEnabled` inside AGPL
  files. Feature-flag-in-AGPL-tree is what we are proposing to move away from: the flag
  checks in `license.service.ts` stay for the *scale* gates (host count, retention, channels)
  and stop being how *functionality* is withheld.
- **`license.service.ts` itself stays AGPL** — free users deserve to read exactly how their
  tier is computed. Only `ee/` is separately licensed.
- Add a CI check that no file outside `ee/` imports from `ee/`, and that no file inside `ee/`
  is reachable from a Community entrypoint. (Cheap, and it is the proof behind the sentence.)

### What this costs, honestly

- **Migration work**: the 24 `assertFeatureEnabled` call sites need review, several flags need
  deleting or repurposing, and each moved feature needs a UI affordance (a disabled control
  with a reason beats a hidden one — the alerting module's "suppressed with a reason"
  precedent is the right UX pattern).
- **Revenue risk, stated as risk**: today a 12-host fleet must pay. Under this proposal it
  would not. Anyone running those 12 hosts today keeps their licence. If host-metering
  revenue turns out to matter more than the distribution this buys, the counter-proposal is
  soft *tiers* (25/100/250) rather than a 10-host cliff — but that is a judgement call for
  whoever owns the P&L, not for a documentation change.
- **AGPL does not stop a fork of the Community tree** and this proposal does not pretend
  otherwise. What stops a competing hosted service is AGPL §13, and what stops *repackaging*
  a paid SKU is `ee/`. Expect a Vaultwarden-style community fork of the free tier to exist
  eventually; plan for it as goodwill, not as theft.

## 5. Items deliberately *not* recommended

- **No two-product "free agentless + paid agent" split.** The agentless guarantee *is* the
  brand; every competitor with an agent is weaker precisely in the buyer's stated preference.
- **No fair-code/FSL relicensing.** It would move the entry into awesome-selfhosted's
  `non-free.md` and forfeit the community's main reason to help. The AGPL procurement
  objection is answered the MinIO way — a clear obligations page plus a *commercial licence
  certificate* on the existing Licencia mechanism (which doubles as the air-gap SKU), not by
  changing the licence.
- **No gating of SSO sign-in itself.** Gate SCIM + group mapping + enforced-SSO + JIT; SAML
  sign-in stays free, because SSO being paid is the one gate that reliably produces a
  negative thread in this audience, and several FOSS rivals ship it gratis.
- **No paywall on the air-gap *capability* of the free tier** — running Community with no
  network is a feature of the product, not a SKU. The paid air-gap item is the *signed
  enterprise certificate* and its ceremony.
- **No gating of security controls.** An unlicensed customer must never be less safe than a
  licensed one; if a control reduces exposure (2FA, audit, expiry, host-key pinning, patch
  application), it is free.

## 6. What the maintainer must decide, in order

1. Approve or reject moving flags 1, 3, 4, 7, 8, 9, 10, 11 (snapshots), 12 to Community and
   retiring the free host cap → this changes `license.service.ts`, which is outside a
   documentation change and may be under edit by another work.
2. Approve or reject creating `ee/` + `LICENSE_EE` and the CI import boundary (a structural
   change: directory layout, build config, Docker targets).
3. Whether the offline lease token becomes install-bound (`sub`/`hardwareId` in the signed
   payload) — related and independent of tier design; see
   [docs/SECURITY.md](SECURITY.md) §3.5.
4. Whether to publish an FAQ sentence stating the truth plainly: today all functionality is
   AGPL and the paid tiers are support + scale + enterprise features behind a feature flag.

Resolution of this list, at the time of the EE split: **(2) is decided — done.**
`ee/` exists, carries its own commercial `LICENSE`, and the import boundary is enforced
structurally (the core has no dependency edge on `ee/` and imports it only through the
guarded dynamic loader), as specified in **Appendix A** below. (1) and (3) remain open
questions of tier design and token binding, not of packaging; (4) is answered by
[Licensing Tiers](./licensing.md) plus Appendix A, which now state plainly what ships
where.


---

# Appendix A — The Enterprise packaging contract (**policy**)

This appendix is the gate INVENTORY plus the mechanical rules that keep the
free/open-source product 100% AGPL. Unlike the tier tables above (a commercial
choice), this is a correctness statement about the build: it is either true in
the code or the claim is false. Every claim below was verified against this
tree; each has a check command.

## A.1 Layout and dependency direction

| | |
|---|---|
| Open core | `apps/api`, `apps/web`, `packages/shared` — AGPL-3.0-only, unchanged |
| Enterprise | `ee/` — workspace package `@inv/ee`, proprietary licence ([`ee/LICENSE`](../ee/LICENSE)), per-file commercial headers |
| Core → ee | **No dependency edge, ever.** `@inv/ee` appears in no `package.json` of the core. The only reference is the runtime dynamic import in [`apps/api/src/lib/ee.ts`](../apps/api/src/lib/ee.ts) |
| ee → core | one-way (`@inv/ee` depends on `@inv/api` as the host it mounts into). Enterprise files import core modules as `@inv/api/src/<path>.js`, resolved to the core's own sources by tsconfig `paths` (type time, dev via pnpm workspace link) and by vitest aliases (tests) — one module instance per process, never a copy |

The free-install audit, in one line:

```bash
grep -rn "@inv/ee" apps packages --include=package.json   # → no match
grep -rln "ee/src\|@inv/ee" apps/api/src --include="*.ts" \
  | grep -v "lib/ee.ts\|lib/ee-hooks.ts\|tests"          # → no match
```

## A.2 The load path (why the core is clean even when built)

1. **Static boundary.** The core contains exactly one reference to the
   package: `loadEnterprise()` in `apps/api/src/lib/ee.ts`. The import
   specifier is *computed* (`"@inv/" + "ee"`), so bundlers never chase it into
   a core artifact. Check: after `pnpm --filter @inv/api build`,
   `grep -c "RackMap Enterprise Edition\|bindEnterpriseSignInEnforcement" apps/api/dist/index.js` → `0`
   (the bundle contains the loader's strings, never ee's code).
2. **Environment short-circuit.** `ENTERPRISE_ENABLED` (default `false`)
   returns `null` before the module system is touched. On a free install the
   package is also *physically absent* — two independent reasons a free
   process cannot run enterprise code. The loader has a second resolution
   path for a source checkout (a sibling `ee/src/index.ts` is imported only
   after `existsSync` proves it is there, so running `pnpm dev`/`tsx` from
   this repository needs no install step); the packaging rule in A.7 is what
   keeps that fallback inert in a distributed artifact.
3. **Graceful / strict modes.** A missing package on an
   `ENTERPRISE_ENABLED=true` install logs `[ee] enterprise disabled: …` and
   continues as the free product; with `ENTERPRISE_REQUIRE=true` the boot
   aborts instead of silently serving free-mode answers on a paid deployment.
4. **Registration point.** `createApp()` became `async` and awaits
   `loadEnterprise()` + `registerEnterprise(app)` as its **last** step, before
   the first request can be served (server boot, background dispatchers, and
   vitest all construct the app before use).

## A.3 Why registration is mounts + hooks only (Hono mechanics)

Hono attaches middleware only to routes registered **after** it. Verified
empirically on hono ^5.0.3 in this repo's setup:

- a late `app.route(prefix, sub)` works — including re-mounting an
  already-used prefix (`/api/v1/public`) and brand-new prefixes (`/scim/v2`);
- a late `app.use(...)` **never fires for routes already registered** — it
  silently guards nothing (probe: expected 403, got 200).

Therefore:

- `registerEnterprise()` performs **route mounts and hook binding only**; it
  registers no middleware. Any middleware that must police enterprise routes
  (`apiKeyAuth`, `captureRequestedTenant`, the `mspGuard` family, CORS,
  logging) is core code registered earlier in `createApp()` — which also means
  an enterprise mount **cannot escape a core guard**; it can only be wrapped
  by one more than before.
- The middleware an enterprise feature genuinely needs internally is mounted
  *inside its own sub-app* (e.g. `tenantRoutes.use(requireSession)` before
  its handlers) — same-prefix middleware runs before same-sub-app routes, so
  ordering stays correct.
- Behaviour deltas checked route-by-route: SSO public routes now run *under*
  `apiKeyAuth` + `captureRequestedTenant`; both are inert for that traffic
  (`apiKeyAuth` passes through anything that is not `Bearer sk_…` — SCIM
  senders carry `Bearer scim_…` and live on `/scim/v2`, outside the wrap
  before and after the split; `captureRequestedTenant` only reads an optional
  header). SSO's protection is PKCE + server-side flow state inside the
  service; SCIM authenticates its own bearer token; every admin surface keeps
  `requireSession`/`requirePermission`.

## A.4 Sign-in enforcement seam

`apps/api/auth.ts` used to import the enterprise enforcement hooks directly.
It now imports **`lib/ee-hooks.ts`** (core, no-ops by default); ee binds the
real hooks inside `registerEnterprise()`, and auth.ts *resolves per request*,
so module-evaluation order can never strand a stale no-op. A free install runs
the no-ops; an enterprise install runs identical hooks to the pre-split core.

## A.5 Gate inventory — licence-tier-gated features, exact gate sites

Two independent gate systems, **both in AGPL core code**, and each feature's
*own implementation* stays in core too — only the tenancy/SSO/SCIM *surfaces*
moved (A.6). Both systems fail **closed for writes**; a missing/expired licence
resolves to `free`. `license.service.ts` additionally enforces the
`FREE_MAX_SERVERS = 10` cap (`services/license.service.ts:18` (in `apps/api/src/`)). Verified by grep, not by grep-and-trust: `grep -rn 'assertFeatureEnabled("\|assertAuthFeatureEnabled(' apps/api/src --include='*.ts'` reproduces the tables below (call-site lists as of this split; the gate *functions* are:

- `assertFeatureEnabled(feature)` — `apps/api/src/services/license.service.ts:375`,
  tables `FREE_FEATURES`/`PRO_FEATURES`/`ENTERPRISE_FEATURES` (:20/:37/:53;
  every `LicenseFeature` in `packages/shared/src/schemas/license.ts:6`);
  channel-count/template licensing resolves `multi_channel_alerts` in
  `apps/api/src/services/alerting/license.ts:109` (`assertChannelAllowed`);
- `assertAuthFeatureEnabled(feature)` — `apps/api/src/services/auth-policy.service.ts:105`
  via `FEATURE_TABLES` (:47); the admin policy flips gate at :224–:228
  (`sso_enforced`, `jit_provisioning`, `group_mapping`, `scim`, `mfa_enforced`);
  tier lists in `packages/shared/src/schemas/auth.ts`
  (`FREE_AUTH_FEATURES = ["passkeys"]` — passkeys are free by design, no gate,
  routes stay in core).

| Gated key | Enforced at (file:line, all `apps/api/src/`) | Code lives |
|---|---|---|
| `hardware_discovery` | `modules/servers/server.routes.ts:310` | core |
| `atop_history` | `modules/servers/server.routes.ts:469` | core |
| `remote_os_users` | `modules/servers/server.routes.ts:360,389,411` | core |
| `auto_update` | `modules/servers/server.routes.ts:567` | core |
| `multi_channel_alerts` | `services/alerting/license.ts:109` (write gate `assertChannelAllowed`, called from `services/alert-channel.service.ts:250,308`) | core |
| `remote_cron` | `modules/cron/cron.routes.ts:76,98`; `modules/heartbeats/cron-monitor.routes.ts:58,74`; `modules/heartbeats/heartbeat.routes.ts:340` | core |
| `runbooks` | `modules/runbooks/runbook.service.ts:272,517,652,923`; scheduled auto-runs degrade rather than throw: `services/runbook-scheduler.ts:94` | core |
| `service_manager` | `modules/systemd/systemd.routes.ts:108` | core |
| `patch_management` | `modules/patches/patch.routes.ts:37`; `modules/patches/server-patch.routes.ts:50,92` | core |
| `drift_detection` | `modules/drift/server-drift.routes.ts:43,75` | core |
| `access_expiry` | `modules/access-grants/access-grant.routes.ts:93,111,134` | core |
| `msp` (tenancy + white-labelling — branding/tenants share this one key; there is no separate `branding`/`tenant_api` feature key) | `lib/tenant.ts` `isMspEnabled()` (licence `msp` flag ∧ `MSP_ENABLED` env), consumed by core row-guard middleware and by every ee handler via `requireMsp()` (`ee/src/modules/tenants/tenant.routes.ts:53`) | guard plumbing + row guards **core**; tenant console + public logo **`ee/`** |
| `unlimited_servers` | enforced as the `FREE_MAX_SERVERS` counter, not a named call: `services/license.service.ts:84-85,103-104`; server-create handler consults `canAddServer` | core |
| `sso_enforced` | gate: `services/auth-policy.service.ts:224` (flip); sign-in enforcement | gate core; enforcement `ee/` (`modules/enterprise-auth/enforcement.ts`) |
| `jit_provisioning` | :225; JIT sign-up logic | gate core; `ee/` (`services/idp.service.ts`) |
| `group_mapping` | :226; re-checked at connection level in `ee/src/modules/enterprise-auth/auth-admin.routes.ts` | gate core; `ee/` |
| `scim` | :227; token mint re-checks the gate: `ee/src/services/scim.service.ts` `mintToken` | gate core; server `ee/` |
| `mfa_enforced` | :228; deadline sign-in hook | gate core; `ee/` (enforcement hooks) |

(`ee/` files re-check these gates themselves via dynamic import of the core
gate service — enterprise code never trusts its own presence, and the gate
decision is always read from core state per request.)

## A.6 What moved, what stayed

Note that the paid line runs *through* the auth features, so the two tables use
different tiers: `sso_oidc` and `jit_provisioning` are **Pro**, while
`sso_enforced`, `group_mapping`, `scim` and `mfa_enforced` are **Enterprise**
(`packages/shared/src/schemas/auth.ts:38-50`). `ee/` is the commercially-licensed
tree, i.e. the tree holding the surfaces of *both* paid tiers — a feature's tier
still decides which licence unlocks it (A.4), nothing was promoted to a higher
tier to justify the packaging.

Moved (`git mv`, contents preserved — only imports repointed):

| From (core) | To (`ee/`) | Why it is not in the free core |
|---|---|---|
| `modules/enterprise-auth/sso.routes.ts` | `ee/src/modules/enterprise-auth/sso.routes.ts` | SSO is §3's paid line; gated by `sso_oidc`/`sso_enforced` |
| `modules/enterprise-auth/scim.routes.ts` | `ee/src/…same…` | `scim` key, enterprise tier |
| `modules/enterprise-auth/auth-admin.routes.ts` | `ee/src/…same…` | admin surface that exists to configure gated features |
| `modules/enterprise-auth/enforcement.ts` | `ee/src/…same…` | enforced-SSO / MFA-deadline hooks (`sso_enforced`, `mfa_enforced`) |
| `modules/tenants/tenant.routes.ts` | `ee/src/modules/tenants/tenant.routes.ts` | tenant console + logo: `msp` (tenancy and white-labelling are one key; branding data is the `Tenant.brandingJson` column, not a licence key) |
| `services/scim.service.ts` | `ee/src/services/scim.service.ts` | SCIM provisioning |
| `services/idp.service.ts` | `ee/src/services/idp.service.ts` | OIDC/SAML federation engine |

Deliberately **left in the core** (entanglement is accepted, with reasons):

- `lib/tenant.ts` — tenancy *plumbing* (session scoping, `scopedRowGuard`,
  `activeTenantId`, branding parse/DTO). ~40 core importers: every core module
  query-scopes through it. Its gates (`isMspEnabled`) must remain core or the
  guards an enterprise mount cannot bypass would move with the mount. §5.
- The `mspGuard` `app.use(...)` family and `captureRequestedTenant` in
  `app.ts` — core-mounted middleware is the *only* thing that can police both
  core and ee routes (A.3).
- `license.service.ts`, `auth-policy.service.ts`, the tier tables,
  `/api/v1/license` routes — the gates themselves; a gate inside the paid
  code could be removed by paying for it.
- `passkeys`, all `enterprise-auth/passkey.*` — free tier.
- Status pages, webhooks, alerting, discovery runbooks, web UI — features
  whose *paid sub-capabilities* are flags checked at call sites above; moving
  them would gut the free product §2 promises.
- `packages/shared` SCIM/SSO/tenant DTO + feature-key schemas — small type
  surface shared with the web UI's "render nothing on 404" handling; DTOs are
  not the gated functionality. (The web app's tenant/SSO clients keep working
  unchanged: on a free install the ee routes do not exist and those clients
  already treat 404 as "feature not installed".)

## A.7 Operations notes

- Enterprise deployments set `ENTERPRISE_ENABLED=true` on the API, provide a
  valid licence key (`msp` flag for the tenant console etc.); with
  `ENTERPRISE_REQUIRE=true` a missing/broken ee package aborts boot loudly.
- Tests (`apps/api/src/tests/setup.ts`) set both flags for the *repo* checkout,
  which always contains `ee/`; production defaults stay `false`.
- `apps/api/src/tests/ee-registration.test.ts` pins the two branches reachable
  from a repo checkout: switch off → `loadEnterprise()` returns `null`; switch
  on → `createApp()` answers on ee-owned paths with guard responses (401/403)
  rather than a free-tier 404. The degrade-to-free branch and the
  `ENTERPRISE_REQUIRE` abort branch need an ee-less filesystem, so they are
  verified out-of-band: move `ee/` aside, boot the core, expect enterprise
  paths to 404 and core paths to stay live.
- `ee/` is a pnpm workspace member so editors, `pnpm -r typecheck` and vitest
  aliases can see it; that is visibility, not a dependency. Free builds and
  free installs never resolve a byte of it (A.2).

### Packaging rules (what makes the claims hold for an artifact)

- **`apps/api/Dockerfile` has two runtime stages.** `runtime` is the last
  stage, so a plain `docker build apps/api` / `docker compose build api`
  exports the free product: `ee/` is not copied, and although
  `ee/package.json` must be present for `pnpm install --frozen-lockfile` to
  accept the workspace importer, its entry point is not in the image.
  `runtime-ee` (build explicitly with `--target runtime-ee`) adds `ee/` and
  runs the server from source under `tsx`, because `ee` imports core modules
  as `@inv/api/src/…`; compiling the core bundle *and* loading source core
  would run two instances of every core module — two Prisma clients, two hook
  registries — and the enforcement hooks ee binds would not be the ones core
  reads. Do not move `runtime` above `runtime-ee`.
- **Ship one product per artifact.** The fallback in A.2 keys off the
  *existence* of `ee/src/index.ts`, not off a licence, so an artifact must
  contain either the free tree or the enterprise tree, never both. A tarball
  of this whole repository is an enterprise distribution, not a free one:
  `docker build` with the default target stays correct, but running
  `pnpm dev` against it comes up with enterprise surfaces mounted.
- **`ENTERPRISE_ENABLED=true` is an opt-in, not a licence.** The gates stay in
  AGPL core code (`license.service.ts`, `auth-policy.service.ts`), checked per
  request, so an enterprise-capable image running without a valid
  `msp`/`sso`/`scim` entitlement answers 403/404 on exactly the same routes a
  free host does. The tree ships capabilities, not entitlements.
- **Image builds were not executed** in the branch that introduced this split
  (a `docker build` of the shared api tag would have overwritten the image the
  running-stack containers use). Each mechanism it depends on was verified
  directly instead: frozen-lockfile install with only the workspace manifests,
  `NODE_OPTIONS=--import tsx` boot with the core seam resolving `@inv/ee`, and
  the route-by-route behaviour in A.3.
