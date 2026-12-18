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
  escalationPolicy: ["read"],
  statusPage: ["read"],
  // A viewer reaches a host through an approval, exactly like an editor, so they
  // need to be able to register their own key and mint the certificate that
  // approval authorises. They never see anyone else's recordings.
  sshCa: ["read", "sign"],
  sshCredential: ["manage"],
  commandFilter: ["read"],
  // Seeing a chassis power state is situational awareness, like containers.
  // A viewer triggers nothing: probing and power actions both need `control`.
  bmc: ["read"],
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
  accessGrant: ["read", "create"],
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
  accessGrant: ["read", "create", "revoke"],
  gpu: ["read", "manage", "delete"],
  forecast: ["read", "manage"],
  sshCa: ["read", "manage", "sign"],
  sshCredential: ["manage"],
  sshSession: ["read", "search", "download", "manage", "purge"],
  // `bypass` is break-glass. Granting it anywhere else turns the deny-list into
  // a suggestion; see the commandFilter block in `statement`.
  commandFilter: ["read", "manage", "bypass"],
  bmc: ["read", "control", "manage"],
});

export const roles = { admin, editor, viewer };

export type PermissionCheck = {
  [K in keyof typeof statement]?: readonly (typeof statement)[K][number][];
};
