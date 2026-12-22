import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, adminAc } from "better-auth/plugins/admin/access";

/**
 * RBAC single source of truth. Imported by the API (server-side checks)
 * and the web app (UI gating) so the two can never drift.
 */
export const statement = {
  ...defaultStatements,
  server: [
    "read",
    "create",
    "update",
    "delete",
    "restore",
    "revealPassword",
    "check",
    "import",
    "metrics",
    "ssh",
    "discover",
    "osUsers",
    "sudo",
    "logs",
    "atop",
    "cron",
    "systemd",
    "patch",
  ],
  /**
   * DCIM-lite racks (T2-12). Plain inventory CRUD on the same class of data as
   * servers, so the roles that can edit servers can edit racks; placement edits
   * go through `server.update`.
   */
  rack: ["read", "create", "update", "delete"],
  lookup: ["create", "update", "delete"],
  tag: ["create", "delete"],
  audit: ["read"],
  vault: ["init", "unlock", "status", "reset", "unlockGlobal", "persist"],
  alertChannel: ["read", "manage"],
  heartbeat: ["read", "create", "update", "delete"],
  runbook: ["read", "create", "update", "delete", "execute", "approve"],
  maintenance: ["manage"],
  /**
   * Maintenance WINDOWS (alert suppression + acknowledgement). Deliberately not
   * called "maintenance": the existing `maintenance.manage` covers probe-history
   * STORAGE maintenance (/status-history/prune) and means something else.
   */
  maintenanceWindow: ["read", "create", "update", "delete", "acknowledge"],
  escalationPolicy: ["read", "create", "update", "delete"],
  statusPage: ["read", "create", "update", "delete"],
  /**
   * T2-6 webhooks, both directions, in one family: they are one integration
   * surface, and an operator who configures the outbound side has to know what
   * the inbound side is wired to do. The two dangerous halves are still split:
   *  - `manage` edits the wiring. On an inbound source that means choosing which
   *    runbook it may dispatch, so `manage` amounts to "may cause a runbook to be
   *    scheduled" — which is why it is admin-only, like `runbook:create`. Granting
   *    it to an editor would be a privilege-escalation path (editor → webhook
   *    source → root runbook) and that holds even with approval in the loop.
   *  - `rotateToken` covers rotating and revealing an ingest token and rotating an
   *    endpoint's signing secret. Token material is a bearer credential, so it is
   *    a write, never part of a read.
   *  - `read` lists the integrations and both delivery logs. It never returns
   *    secret material (same rule as `alertChannel.read`) — an endpoint's URL
   *    hint can name an internal host, so this stays with the people who can
   *    already see alert-channel configuration.
   */
  webhook: ["read", "manage", "delete", "rotateToken"],
  drift: ["read", "acknowledge"],
  accessGrant: ["read", "create", "revoke"],
  /**
   * T1-2 credential rotation. Deliberately its own family rather than reusing
   * `server.sudo`:
   *  - `read`   see policies and history (never key material or passwords).
   *  - `rotate` run a rotation against a host.
   *  - `manage` create/edit/delete the POLICIES — deciding what rotates how
   *             often. Admin-only for the same reason `runbook:create` is:
   *             weakening a schedule is the attack.
   * A rotation authenticates as the account RackMap already has and only ever
   * writes/removes RackMap-tagged lines, so `rotate` is not general shell access.
   */
  rotation: ["read", "rotate", "manage"],
  gpu: ["read", "manage", "delete"],
  /**
   * Container/workload inventory (T2-13). `read` sees the stored snapshot
   * (which containers run where); `manage` runs the probe against a host.
   * The probe itself is read-only on the host — "manage" is the power to
   * spend an SSH round-trip on demand and refresh stored data, like patch's
   * scan, not the power to change anything on the host.
   */
  container: ["read", "manage"],
  /**
   * T2-7 forecasting. `read` sees the projections; `manage` is the on-demand
   * "recompute this host now" action, which is a read-only SSH metrics fetch
   * plus derived rows — it changes nothing on the target host.
   *
   * NOT licence-gated, following the Tier-1 precedent recorded in
   * modules/gpu/gpu.routes.ts: the roadmap gates on scale and governance, not on
   * monitoring depth, and a 13th LicenseFeature would mean three more maps in
   * license.service.ts for no commercial reason. A tool that hides "your disk
   * fills in 4 days" behind a paywall is a worse product and a worse warranty on
   * the free tier, and this data is computed from samples the install already
   * paid for.
   */
  forecast: ["read", "manage"],
  /**
   * T2-4 compliance policies (desired state). One family, four actions:
   *  - `read` sees policies, stored verdicts, evidence and the fleet score.
   *    Policies reveal your hardening baseline, so this is not public — but it
   *    is the same class of secret as drift, which editor already reads.
   *  - `manage` creates/edits/disables policies and runs scans. Editing a
   *    policy is how you make an audit pass without fixing anything, so it is
   *    deliberately separated from read (an editor can run scans and see
   *    results; only an admin rewrites the law).
   *  - `scan` is split from manage so an on-call editor can hit "scan now"
   *    without being able to weaken a policy; the scan itself is read-only on
   *    the host (the fixed compliance probe).
   *  - `delete` (soft-delete of a policy) stays admin: deleting a policy also
   *    closes its violation history's bookkeeping, and evidence retention is a
   *    governance decision.
   * NOT licence-gated — Tier-1 precedent (gpu.routes.ts header): gate on scale
   * and governance, not on feature depth.
   */
  compliance: ["read", "manage", "delete", "scan"],
  // ── T1-2 SSH certificate authority and session governance ──────────────────
  /**
   * The OpenSSH user CA. `read` exposes the CA *public* key (it is public by
   * design — operators paste it into TrustedUserCAKeys) and the issuance log.
   * `manage` creates/rotates/retires CA keys and is admin-only: whoever holds it
   * can mint credentials for the whole fleet, so it is the same class of power as
   * `user.set-role`. `sign` lets the holder mint a certificate for their OWN
   * verified public key; everyone has it because the real gate is the approval
   * the signature is bound to, which services/ssh-ca.service.ts re-checks.
   */
  sshCa: ["read", "manage", "sign"],
  /** One's own SSH public keys / certificate material: self-service, all roles. */
  sshCredential: ["manage"],
  /**
   * Recorded terminal sessions and their transcripts. `read`/`search`/`download`
   * are the sensitive ones — a recording contains everything typed on a live host
   * — so a non-admin only ever sees their OWN sessions (enforced in the service,
   * not by the statement). `manage`/`purge` (delete a recording, run retention)
   * are admin-only.
   */
  sshSession: ["read", "search", "download", "manage", "purge"],
  /**
   * Command filtering. `bypass` is the **break-glass** permission: its holder's
   * commands skip the deny-list. Deliberately admin-only and never granted to
   * editor — a filter an operator can quietly hand out is not a control.
   */
  commandFilter: ["read", "manage", "bypass"],
  /**
   * T2-5 scheduled reports.
   *
   * Reports re-expose data the holder can already see in the UI, so `read`
   * follows the read permission of the underlying kinds rather than being
   * admin-only: everyone who can read servers can list report DEFINITIONS.
   * What a definition carries that the UI does not is a delivery instruction —
   * the recipient list — so:
   *  - `create`/`update`/`delete` (admin only, like the alerting plumbing that
   *    also decides what leaves the box) govern who and what gets emailed. An
   *    editor must not be able to point a full asset inventory at an external
   *    mailbox; that is the same class of egress decision as `alertChannel:manage`.
   *  - `run` (generate-now) is granted to editor too: running a report writes a
   *    run row, artifacts and audit rows, and emails only to recipients an ADMIN
   *    configured — the runner changes nothing about who receives them. Download
   *    of an artifact is covered by `read` and is audited on every fetch.
   * NOT licence-gated: a report reads rows the install already has (see the
   * Tier-1/forecast precedent — gate on scale/governance, not on visibility),
   * and access review is the compliance answer the free tier should not be
   * without. No 13th LicenseFeature.
   */
  report: ["read", "create", "update", "delete", "run"],
  /**
   * T2-2 out-of-band management (IPMI / Redfish / iLO). This is the first
   * capability in RackMap that MUTATES a machine outside SSH, and it does so
   * when the OS is unavailable, so the family is split three ways:
   *
   *  - `read` sees stored/reported BMC state (power, sensors, event log). It is
   *    situational awareness like `container.read`, and viewers have it.
   *  - `control` performs the probes (a network round-trip to a BMC) and sends
   *    power actions. `on` and read-only work need nothing more, but OFF, CYCLE
   *    and RESET additionally require an approved `bmc_power` access request
   *    granted by a DIFFERENT admin — the same two-person rule as runbook
   *    approval — because they are a hard power cut on a possibly-live
   *    production host and the last chance to stop them. That gate lives in
   *    modules/bmc/bmc-power.service.ts, not in the statement: a permission is
   *    the wrong shape for "only if a second human said so about this one host".
   *  - `manage` creates/edits/deletes BMC credentials and wires a server to one.
   *    Admin-only: a BMC login is the power to turn off or re-image any machine
   *    that accepts it, which makes it the same class of credential as `sshCa.manage`.
   */
  bmc: ["read", "control", "manage"],
  /**
   * T3-A Publish to NetBox (push-side CMDB sync). One family, three actions:
   *  - `read` lists targets (with the auth token masked, never revealed), the
   *    sync-run history and per-object results. The base URL can name an
   *    internal host, so this sits with the other integration-read permissions
   *    (editor has it, viewer does not — same line as `webhook.read`).
   *  - `manage` creates/edits/deletes targets, sets the token and runs the
   *    connection test. Writing a NetBox target is choosing where the whole
   *    floor-plan of your fleet is sent, which is admin-only, like
   *    `alertChannel:manage` and `webhook:manage` before it.
   *  - `sync` applies a sync (the writes to NetBox). Separate from `manage` so
   *    an operator can be allowed to run a previously-approved mapping without
   *    being able to repoint it at another CMDB. It is still not an ordinary
   *    editor permission: a push rewrites the plan-of-record the procurement
   *    paperwork is built on. Admin-only by default; grant it deliberately.
   * Token material is a bearer credential: it is write-only, never part of any
   * read, and appears in no response body or audit row.
   */
  netbox: ["read", "manage", "sync"],
  /**
   * T3-B S3-compatible object storage (off-volume database-dump copies). Split by
   * what each action costs, not by CRUD convenience:
   *
   *  - `read` sees the configuration (with `hasSecret`, never the secret), the
   *    copy records and a remote listing. It is admin-plus-editor rather than
   *    everyone because the endpoint/bucket/prefix triple names where the
   *    organisation's database dumps live — reconnaissance worth withholding from
   *    a read-only account that has no business shipping anything anywhere.
   *  - `test` performs the round trip to the configured endpoint (and, in this
   *    feature, writes a probe object and deletes it). Separated from `read` so a
   *    viewer-or-editor "look at the settings page" never spends an outbound
   *    connection, and separated from `manage` so an editor can diagnose a
   *    failing bucket without being able to repoint RackMap at a bucket of their
   *    own — which is precisely the exfiltration path (`manage` + a bucket the
   *    attacker controls + one nightly dump) this split exists to close.
   *  - `manage` edits the destination and its credentials. Admin-only, like
   *    `bmc.manage` and `alertChannel.manage`: whoever holds it decides what bytes
   *    leave the building and where they go.
   *  - `prune` deletes REMOTE objects. The only irreversible verb. An admin holds
   *    it; an editor does not, because deleting the off-volume copy is deleting
   *    the last copy after a disk loss. Dry runs need only `read` — a dry run
   *    deletes nothing and is how an on-call person checks a retention setting.
   */
  objectStore: ["read", "test", "manage", "prune"],
  /**
   * T5 `files` — the Files feature (file roots + the read-only browser).
   *  * file.read      list/stat inside an enabled root (browser, search).
   *  * file.download  fetch bytes: GET, Range, directory export (fm-ops).
   *  * file.write     upload / mkdir / rename / delete inside writable roots.
   *  * file.manage    create/edit/remove FileRoot rows and run their probe.
   *  * file.backup    the transfer/backup surfaces wave 2 adds (rsync jobs).
   *  * file.command   reserved: run a registered command against a root's
   *                   host (wave 2 wires it — the statement is complete now
   *                   so later waves do not have to touch this block).
   * Viewer gets read+download (content visibility, like reading a doc);
   * write is editor+; manage and backup are admin-only: choosing what the
   * whole tenant can browse is repointing the app at arbitrary filesystems.
   */
  file: ["read", "download", "write", "manage", "backup", "command"],
  /**
   * T3-C active subnet discovery. Admin-only, every action, and deliberately
   * not split for delegation: an active scan is a NETWORK WRITE against hosts
   * that are not in the inventory yet — there is no per-host grant to scope it
   * to, no approval subject to request, and firewalls and IDS on the operator's
   * network will see it. Four statements so the audit log can distinguish them:
   *
   *  - `read` lists scans and results. Scan results name live hosts on the
   *    internal network (address, banner, PTR), which is exactly what a network
   *    mapper sells, so it is not a viewer-visible list.
   *  - `scan` starts and cancels a scan. The target range is additionally
   *    bounded by DISCOVERY_ALLOWED_CIDRS and the metadata/multicast refusal in
   *    lib/outbound-http.ts — permission AND operator configuration, the BMC
   *    pattern, because one compromised operator session must not be able to
   *    point the scanner at a neighbouring tenant.
   *  - `promote` turns results into inventory rows. Promoted servers are
   *    UNAUTHENTICATED (no credential in the payload, and none obtainable from
   *    a scan), so this is inventory `create` with provenance, not a privilege.
   *  - `ignore` records the suppression set, which is a durable triage
   *    decision: an ignored address stays out of every future scan's triage.
   *
   * NOT licence-gated, following the Tier-1/Tier-2 precedent recorded in
   * modules/gpu/gpu.routes.ts and the `forecast`/`compliance` blocks above: no
   * 13th LicenseFeature. Reusing the existing `hardware_discovery` flag would be
   * wrong rather than merely lazy — that flag gates the SSH hardware probe
   * (services/discovery.service.ts), which asks a host you already have
   * credentials for what it is. This feature is onboarding, the thing the free
   * tier needs most, and a paywall on "find my 400 hosts" is the adoption wall
   * the feature exists to remove. The guardrails that matter (allowlist, size
   * ceiling, metadata refusal, rate limit, admin-only) apply on every tier.
   */
  discovery: ["read", "scan", "promote", "ignore"],
  /**
   * T3-C cloud inventory sync. Admin-only because a config row holds a live
   * read credential for somebody's cloud account, and the write it performs is
   * into the shared inventory:
   *
   *  - `read` lists configs, runs and per-instance outcomes. It never returns
   *    credential material (`hasCredential` only) — same rule as `bmc.read`.
   *  - `manage` creates/edits/deletes configs and their credentials, i.e. the
   *    power to point a long-lived cloud token at RackMap. Admin-only like
   *    `bmc.manage` and `sshCa.manage`.
   *  - `run` triggers a sync now. Held separately from `manage` so a future
   *    on-call role can refresh inventory without holding the credential edit
   *    power. Sync never deletes or human-edits anything; the honest limit is
   *    that it CREATES servers, so it is still not a viewer/editor action.
   */
  cloudSync: ["read", "manage", "run"],
  /**
   * T4-MCP: the admin surface for the Model Context Protocol server — the MCP
   * token book and the settings view at /api/v1/mcp. Admin-only: an MCP token
   * is a machine credential that acts AS its owner, and managing who holds one
   * is the same class of power as managing users' roles.
   *
   * NOTE what this family does NOT gate: executing tools. Once a token exists,
   * every tool call is authorised by the OWNER's existing role permissions
   * (server.read, runbook.execute, …) intersected with the token's own scopes.
   * The MCP layer adds zero new authority, so no role needs an `mcp` statement
   * to USE a token — only to create, list or revoke them.
   */
  mcp: ["read", "manage"],

  /**
   * T4-IaC rackmap.yaml (declarative inventory: plan, then apply). One family,
   * three actions, split by what each one costs:
   *
   *  - `read` covers the export and the run history. The export is the same
   *    class of data as the server CSV/JSON export (hostnames, IPs, rack
   *    positions — no credential material, which the format cannot carry even
   *    by accident), so it follows `server.read` rather than being admin-only.
   *    Run history shows who applied what; that belongs with everyone who can
   *    see the inventory it changed.
   *  - `plan` creates a proposal. Planning writes no inventory rows — only one
   *    audit row and the plan record — so it is deliberately NOT the same
   *    permission as apply: an on-call editor must be able to answer "what
   *    would this file do?" without being able to do it.
   *  - `apply` reconciles the file into the database, and with `prune: true`
   *    it DELETES. That is `server:delete` + `rack:delete` + tag and window
   *    writes in one call, so it is admin-only by default and is not granted to
   *    editor at all — exactly the reasoning behind `compliance.manage` ("the
   *    one who rewrites the law is not the one who runs the scan").
   * Apply implies plan in the route layer (an applier can always re-plan),
   * never the reverse.
   *
   * NOT licence-gated, following the Tier-1/forecast precedent: no 13th
   * LicenseFeature.
   */
  iaac: ["read", "plan", "apply"],

  /**
   * T4-AUTH enterprise auth (SSO connections, group mappings, SCIM tokens,
   * enforced-login + MFA policy). One family, two actions, admin-only on both:
   *
   *  - `read` lists IdP connections (with `hasSecret`, never the secret),
   *    mappings, SCIM tokens (metadata only) and the policy row. It is not
   *    viewer/editor-visible because a connection's issuer + clientId enumerate
   *    the identity estate — the same reconnaissance argument as `discovery.read`.
   *  - `manage` edits all of it. Editing an IdP connection is the power to point
   *    "who is who" at an authority of your choosing; editing a group mapping is
   *    the power to hand yourself a role. Both are the privilege-escalation
   *    primitives of the product, so nothing smaller than admin holds this, and
   *    every mutation is audited.
   *
   * The licence gates live on top of this (see services/auth-policy.service.ts):
   * governance features fail CLOSED for writes without a licence; reading your
   * own config always works.
   */
  authConfig: ["read", "manage"],

  /**
   * T4-MSP tenants (per-client contexts). Admin-only, both verbs:
   *  - `read` lists tenants and per-tenant usage. Tenant names are commercial
   *    information about the MSP's customers — a viewer has no business seeing
   *    who the MSP bills.
   *  - `manage` creates/renames/brands/deactivates tenants and assigns user
   *    membership. It is the power to move inventory between clients' contexts,
   *    so it sits next to `user.set-role`, not next to inventory rights.
   * Nothing here grants access to a TENANT's data — that is membership
   * (UserTenantRole), resolved by the tenantScope() seam, never by this
   * statement holding it. An admin without membership sees the default tenant
   * only when MSP mode is on.
   */
  tenant: ["read", "manage"],
} as const;

export const ac = createAccessControl(statement);

/** Read-only: every authenticated, non-banned user can read. */
export const viewer = ac.newRole({
  server: ["read"],
  rack: ["read"],
  vault: ["status"],
  heartbeat: ["read"],
  gpu: ["read"],
  // Containers: seeing what runs where is situational awareness, like server read.
  container: ["read"],
  // A forecast is derived from data a viewer can already see (metrics, disk
  // usage), so it is readable. Recompute-on-demand is not: it triggers an SSH
  // round-trip against a host.
  forecast: ["read"],
  // Windows and status pages are read-only situational awareness, like heartbeats.
  // Webhook integrations are deliberately NOT in this list: an endpoint's URL hint
  // and an inbound payload can name internal hosts, and a viewer holds neither
  // alertChannel.read nor runbook.read, so the page would be a list of names they
  // cannot act on anyway.
  maintenanceWindow: ["read"],
  // Files: browsing the admin-blessed roots is situational awareness, like
  // every other read. Download is included — if the admin exposed a tree,
  // viewing it implies fetching it. No write verbs.
  file: ["read", "download"],
  escalationPolicy: ["read"],
  statusPage: ["read"],
  // Reports re-expose rows this role can already list (/servers, /patches,
  // /ssl), and the person an auditor wants for an access review IS a viewer:
  // read (and therefore artifact download) is theirs. Recipients, editing and
  // scheduling are not — see the `report` block in `statement`.
  report: ["read"],
  // A viewer reaches a host through an approval, exactly like an editor, so they
  // need to be able to register their own key and mint the certificate that
  // approval authorises. They never see anyone else's recordings.
  sshCa: ["read", "sign"],
  sshCredential: ["manage"],
  commandFilter: ["read"],
  // Seeing a chassis power state is situational awareness, like containers.
  // A viewer triggers nothing: probing and power actions both need `control`.
  bmc: ["read"],
  // Where the database dumps are copied is NOT situational awareness: it names an
  // off-volume destination for the whole database, so viewers see nothing here.
  // (A viewer still restores through an admin, per the deployment runbook.)
});

export const editor = ac.newRole({
  server: ["read", "create", "update", "revealPassword", "check", "metrics", "discover", "osUsers", "logs", "atop", "cron", "systemd", "patch"],
  // Same shape as editor's server rights: racks are editable inventory, deletion stays admin-only.
  rack: ["read", "create", "update"],
  lookup: ["create", "update"],
  tag: ["create"],
  vault: ["unlock", "status"],
  alertChannel: ["read"],
  heartbeat: ["read", "create", "update"],
  runbook: ["read", "execute"],
  drift: ["read", "acknowledge"],
  // Editors run scans and read verdicts; they cannot edit or delete the
  // policies themselves (that is how a baseline gets quietly weakened).
  compliance: ["read", "scan"],
  accessGrant: ["read", "create"],
  // T1-2: editors may see rotation history and trigger a rotation against hosts
  // they can already administer; they cannot edit or delete the POLICIES —
  // weakening a schedule is how rotation gets silently disabled.
  rotation: ["read", "rotate"],
  gpu: ["read", "manage"],
  // Editors run the (read-only) container probe against hosts.
  container: ["read", "manage"],
  // Editors read forecasts and may recompute one, so an "insufficient data"
  // state after a fix does not have to wait for an admin.
  forecast: ["read", "manage"],
  maintenanceWindow: ["read", "acknowledge"],
  escalationPolicy: ["read"],
  statusPage: ["read"],
  // Editors can read the integration wiring and both delivery logs, exactly as
  // they can read (masked) alert channels. They cannot edit it: a webhook source
  // is an anonymous door into RackMap whose wiring chooses which runbook gets
  // dispatched, so handing `manage` to an editor would be an escalation path from
  // ``can execute runbooks`` to ``can schedule any runbook from the internet``.
  webhook: ["read"],
  // Editors may read reports and trigger a run now (the recipients an email
  // goes to are whatever an ADMIN configured — triggering changes nothing about
  // delivery). Creating/editing/deleting definitions — i.e. choosing who gets
  // inventory data emailed — stays admin-only, next to alertChannel:manage.
  report: ["read", "run"],
  sshCa: ["read", "sign"],
  sshCredential: ["manage"],
  // Reads their own recordings (the service enforces "their own"); cannot delete
  // or purge evidence, and cannot bypass the command filter.
  sshSession: ["read", "search", "download"],
  commandFilter: ["read"],
  // Editors probe BMCs and may send power actions, but they cannot create or
  // edit BMC credentials (that is `manage`, admin-only) and every destructive
  // action still needs an approval from a different admin.
  bmc: ["read", "control"],
  // Editors see NetBox targets and run history (masked, like webhook wiring);
  // they do not repoint targets and do not push (see the `netbox` statement).
  netbox: ["read"],
  // Editors can see where dumps are shipped and test that destination (a nightly
  // failure is an operational problem they have to diagnose), but cannot repoint
  // RackMap at another bucket and cannot delete remote objects. See `objectStore`
  // in `statement` for why `test` is split from `manage`.
  objectStore: ["read", "test"],
  // Files: editors browse and fetch like viewers, plus they can place files
  // inside roots that are not readOnly (the admin controls both halves).
  // Never file.manage — creating a root decides what tenant data is exposed.
  file: ["read", "download", "write"],
  // Editors run the rackmap.yaml export and produce plans (dry runs change
  // nothing) — the GitOps operator's daily loop. Apply is admin-only: one call
  // reconciles servers, racks, tags and windows, and prunes. See `iaac`.
  iaac: ["read", "plan"],
});

export const admin = ac.newRole({
  ...adminAc.statements,
  server: [
    "read",
    "create",
    "update",
    "delete",
    "restore",
    "revealPassword",
    "check",
    "import",
    "metrics",
    "ssh",
    "discover",
    "osUsers",
    "sudo",
    "logs",
    "atop",
    "cron",
    "systemd",
    "patch",
  ],
  rack: ["read", "create", "update", "delete"],
  container: ["read", "manage"],
  lookup: ["create", "update", "delete"],
  tag: ["create", "delete"],
  audit: ["read"],
  vault: ["init", "unlock", "status", "reset", "unlockGlobal", "persist"],
  alertChannel: ["read", "manage"],
  heartbeat: ["read", "create", "update", "delete"],
  runbook: ["read", "create", "update", "delete", "execute", "approve"],
  maintenance: ["manage"],
  maintenanceWindow: ["read", "create", "update", "delete", "acknowledge"],
  escalationPolicy: ["read", "create", "update", "delete"],
  statusPage: ["read", "create", "update", "delete"],
  // See the `webhook` block in `statement`: manage/rotateToken are the halves that
  // choose which runbook an anonymous caller can schedule.
  webhook: ["read", "manage", "delete", "rotateToken"],
  drift: ["read", "acknowledge"],
  compliance: ["read", "manage", "delete", "scan"],
  accessGrant: ["read", "create", "revoke"],
  // T1-2: admins own the policies (create/edit/delete schedules) and rotation.
  rotation: ["read", "rotate", "manage"],
  gpu: ["read", "manage", "delete"],
  forecast: ["read", "manage"],
  sshCa: ["read", "manage", "sign"],
  sshCredential: ["manage"],
  sshSession: ["read", "search", "download", "manage", "purge"],
  // `bypass` is break-glass. Granting it anywhere else turns the deny-list into
  // a suggestion; see the commandFilter block in `statement`.
  commandFilter: ["read", "manage", "bypass"],
  report: ["read", "create", "update", "delete", "run"],
  bmc: ["read", "control", "manage"],
  netbox: ["read", "manage", "sync"],
  // All four verbs. `prune` deliberately lives here and nowhere else: it deletes
  // the off-volume copy, which after a disk loss IS the only copy.
  objectStore: ["read", "test", "manage", "prune"],
  // Files: all six verbs (see the `file` statement block for the rationale).
  file: ["read", "download", "write", "manage", "backup", "command"],

  // T3-C: admin-only on both halves — see the `discovery` and `cloudSync`
  // blocks in `statement`. Not granted to editor or viewer at all.
  discovery: ["read", "scan", "promote", "ignore"],
  cloudSync: ["read", "manage", "run"],
  // T4-MCP: who may mint and revoke MCP tokens. Admin-only (see `statement.mcp`);
  // editors/viewers need nothing here because tool execution rides on their
  // NORMAL role permissions, not on an `mcp` statement.
  mcp: ["read", "manage"],

  // All three verbs; apply is the reconciling write and prune lives behind it
  // (plus IAC_ALLOW_PRUNE). See the `iaac` block in `statement`.
  iaac: ["read", "plan", "apply"],

  // T4-AUTH: see the `authConfig` statement — both halves are admin-only.
  authConfig: ["read", "manage"],

  // T4-MSP: admin-only — see the `tenant` block in `statement`.
  tenant: ["read", "manage"],
});

export const roles = { admin, editor, viewer };

export type PermissionCheck = {
  [K in keyof typeof statement]?: readonly (typeof statement)[K][number][];
};
