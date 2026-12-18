# Open-core model — **proposal, not policy**

> **Status: PROPOSAL. Nothing here is decided, and nothing in this document has been
> implemented.** No `ee/` directory exists. No feature flag has moved. All twelve flags are
> exactly where
> [`apps/api/src/services/license.service.ts`](../apps/api/src/services/license.service.ts)
> puts them today. The maintainer decides licensing and packaging; this file exists so that
> decision is made against a written argument instead of vibes, and so that a future agent
> does not "helpfully" move a flag on its own.
>
> This document describes (1) the current state, verified from code, and (2) a recommended
> destination with reasoning. The two are clearly separated. If you are here to find out
> what you get for free, read the
> [Licensing Tiers](./licensing.md#-licensing-tiers-licencia) table — **that** is reality.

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

Until 1–3 are decided, `README.md`'s licensing table remains the authoritative description of
what ships, and this file is an argument, not a specification.
