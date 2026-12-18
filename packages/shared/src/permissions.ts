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
} as const;

export const ac = createAccessControl(statement);

/** Read-only: every authenticated, non-banned user can read. */
export const viewer = ac.newRole({
  server: ["read"],
  vault: ["status"],
  heartbeat: ["read"],
  gpu: ["read"],
  // Containers: seeing what runs where is situational awareness, like server read.
  container: ["read"],
  // Windows and status pages are read-only situational awareness, like heartbeats.
  maintenanceWindow: ["read"],
  escalationPolicy: ["read"],
  statusPage: ["read"],
  // A viewer reaches a host through an approval, exactly like an editor, so they
  // need to be able to register their own key and mint the certificate that
  // approval authorises. They never see anyone else's recordings.
  sshCa: ["read", "sign"],
  sshCredential: ["manage"],
  commandFilter: ["read"],
});

export const editor = ac.newRole({
  server: ["read", "create", "update", "revealPassword", "check", "metrics", "discover", "osUsers", "logs", "atop", "cron", "systemd", "patch"],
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
  maintenanceWindow: ["read", "acknowledge"],
  escalationPolicy: ["read"],
  statusPage: ["read"],
  sshCa: ["read", "sign"],
  sshCredential: ["manage"],
  // Reads their own recordings (the service enforces "their own"); cannot delete
  // or purge evidence, and cannot bypass the command filter.
  sshSession: ["read", "search", "download"],
  commandFilter: ["read"],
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
  drift: ["read", "acknowledge"],
  accessGrant: ["read", "create", "revoke"],
  gpu: ["read", "manage", "delete"],
  sshCa: ["read", "manage", "sign"],
  sshCredential: ["manage"],
  sshSession: ["read", "search", "download", "manage", "purge"],
  // `bypass` is break-glass. Granting it anywhere else turns the deny-list into
  // a suggestion; see the commandFilter block in `statement`.
  commandFilter: ["read", "manage", "bypass"],
});

export const roles = { admin, editor, viewer };

export type PermissionCheck = {
  [K in keyof typeof statement]?: readonly (typeof statement)[K][number][];
};
