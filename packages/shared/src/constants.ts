export const ROLES = ["admin", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const SERVER_STATUS = ["up", "down", "unknown"] as const;
export type ServerStatus = (typeof SERVER_STATUS)[number];

export const PROBE_ERROR_CODES = [
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "UNKNOWN",
] as const;
export type ProbeErrorCode = (typeof PROBE_ERROR_CODES)[number];

/** URL segment -> display label for the dropdown lookup tables. */
export const LOOKUP_TYPES = {
  "cloud-providers": "Cloud Provider",
  "gpu-types": "GPU Type",
  "allocated-to": "Allocated To",
  locations: "Location",
  "server-types": "Server Type",
  "network-types": "Network Type",
} as const;
export type LookupType = keyof typeof LOOKUP_TYPES;
export const LOOKUP_TYPE_KEYS = Object.keys(LOOKUP_TYPES) as LookupType[];

export const AUDIT_CATEGORIES = ["data", "auth", "notification", "security"] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_ACTIONS = [
  "server.create",
  "server.update",
  "server.delete",
  "server.restore",
  "server.password_reveal",
  "server.update_network",
  "server.reassign",
  "server.import",
  "server.metrics_view",
  "server.ssh_open",
  "server.ssh_close",
  "server.auto_discover",
  "server.sudo_permission",
  "server.os_user_create",
  "server.os_user_update",
  "server.os_user_delete",
  "server.os_group_create",
  "server.os_group_update",
  "server.os_group_delete",
  "server.password_aging",
  "server.permission_audit",
  "server.access_check",
  "service.create",
  "service.update",
  "service.delete",
  "service.restore",
  "service.password_reveal",
  "lookup.create",
  "lookup.update",
  "lookup.delete",
  "server.recalculate_storage",
  "server.auto_update_change",
  "server.ssh_test_success",
  "server.ssh_test_failed",
  "server.export",
  "service.export",
  "ssl.create",
  "ssl.update",
  "ssl.delete",
  "ssl.restore",
  "ssl.scan_all",
  "ssh_key.add",
  "ssh_key.remove",
  "api_key.create",
  "api_key.revoke",
  "tag.create",
  "tag.delete",
  "vault.init",
  "vault.unlock",
  "vault.lock",
  "vault.reset",
  "vault.unlock_global",
  "vault.lock_global",
  "license.activate",
  "license.deactivate",
  "checkout.complete",
  "auth.sign_in",
  "auth.sign_in_failed",
  "auth.sign_out",
  "user.create",
  "user.update",
  "user.role_change",
  "user.ban",
  "user.unban",
  "user.remove",
  "auth.password_reset_by_admin",
  "access_request.create",
  "access_request.approved",
  "access_request.rejected",
  "access_request.delete",
  "email_sent",
  "server.ssh_auth_failed",
  "security.rate_limited",
  "vault.reset_destructive",
  "ssh_host_key.forget",
  "server.cron_update",
  "server.cron_run",
  "server.cron_monitor",
  "server.cron_unmonitor",
  "alert_channel.create",
  "alert_channel.update",
  "alert_channel.delete",
  "alert_channel.test",
  "heartbeat.create",
  "heartbeat.update",
  "heartbeat.delete",
  "heartbeat.pause",
  "heartbeat.resume",
  "heartbeat.rotate_token",
  "runbook.create",
  "runbook.update",
  "runbook.delete",
  "runbook.run_request",
  "runbook.run_approve",
  "runbook.run_reject",
  "runbook.run_cancel",
  "runbook.run_scheduled",
  "runbook.run_finished",
  "status_history.prune",
  "server.systemd_action",
  "server.patch_scan",
  "server.patch_apply",
  "server.container_scan",
  "drift.acknowledge",
  "drift.baseline",
  // ── T2-4 compliance ──
  "compliance.policy_create",
  "compliance.policy_update",
  "compliance.policy_delete",
  "compliance.scan",
  "compliance.report_export",
  "gpu.endpoint_create",
  "gpu.endpoint_update",
  "gpu.endpoint_delete",
  "gpu.endpoint_probe",
  "gpu.price_set",
  "gpu.price_delete",
  "gpu.report_export",
  "gpu.collect",
  /**
   * T2-7. One audit row per on-demand recompute: it performs an SSH round-trip
   * against a host and rewrites that host's forecast rows, so "who made the
   * forecast change / why does this number look fresh?" is answerable from the
   * audit log. Payload carries derived numbers only.
   */
  "forecast.recalculate",
  "access_grant.create",
  "access_grant.extend",
  "access_grant.revoke",
  // ── T1-2 credential rotation ──
  // Policy CRUD is one action each; `rotation.run` covers BOTH a manual
  // "Rotate now" and a scheduled run, because the audit question is "did this
  // host's credential change and why", not "who clicked". The payload carries
  // fingerprints only — never a key or a password.
  "rotation.policy_create",
  "rotation.policy_update",
  "rotation.policy_delete",
  "rotation.run",
  "rotation.key_removed",
  "rotation.key_expired",
  "maintenance_window.create",
  "maintenance_window.update",
  "maintenance_window.delete",
  "maintenance_window.acknowledge",
  "maintenance_window.occurrence_generate",
  "escalation_policy.create",
  "escalation_policy.update",
  "escalation_policy.delete",
  "escalation.acknowledge",
  "escalation.resolve",
  "status_page.create",
  "status_page.update",
  "status_page.delete",
  "status_page.rotate_token",
  /** Denied anonymous access to a token-protected page. Bounded by the limiter. */
  "status_page.access_denied",
  // ── T1-2 SSH certificate authority ──
  "ssh_ca.init",
  "ssh_ca.rotate",
  "ssh_ca.retire",
  "ssh_ca.update",
  "ssh_cert.issue",
  "ssh_cert.attempt_denied",
  "ssh_public_key.add",
  "ssh_public_key.verify",
  "ssh_public_key.revoke",
  // ── T1-2 session recording ──
  "ssh_session.start",
  "ssh_session.finish",
  "ssh_session.read",
  "ssh_session.download",
  "ssh_session.search",
  "ssh_session.purge",
  "ssh_session.retention",
  // ── T1-2 command filtering ──
  "ssh_command.block",
  "ssh_command_rule.create",
  "ssh_command_rule.update",
  "ssh_command_rule.delete",
  "ssh_command.break_glass_use",
  // ── T2-12 DCIM-lite racks ──
  "rack.create",
  "rack.update",
  "rack.delete",
  /** Placement (rack/U/face) changed on a server — reported old → new. */
  "server.placement_update",
  // ── T2-6 webhooks ──
  // Endpoint wiring and source wiring are separate actions because they are
  // dangerous in opposite directions: an endpoint is an URL the API POSTs to from
  // inside the perimeter, a source is an anonymous door whose wiring decides which
  // runbook may be dispatched. `token` covers rotate AND reveal: bearer material
  // moving is always worth a row, unlike an ordinary read.
  "webhook_endpoint.create",
  "webhook_endpoint.update",
  "webhook_endpoint.delete",
  "webhook_endpoint.rotate_secret",
  "webhook_endpoint.test",
  "webhook_source.create",
  "webhook_source.update",
  "webhook_source.delete",
  "webhook_source.rotate_token",
  "webhook_source.reveal_token",
  /** Inbound wiring refused to dispatch a runbook (not dispatchable, params bad). */
  "webhook_source.runbook_blocked",
  /** Inbound POST authenticated and was acted on. High-cardinality by design: see the limiter in inbound.ts. */
  "webhook_source.ingest",
  /** Anonymous ingest attempt that was refused. Bounded per source+peer by the limiter. */
  "webhook_source.ingest_denied",
  /** An admin let inbound webhooks dispatch this runbook (or took the mark away). */
  "runbook.webhook_dispatch",
  // ── T2-5 scheduled reports ───────────────────────────────────────────────
  // Definition edits are recorded because a recipient list is an instruction to
  // mail fleet data to specific addresses; `run` covers scheduler AND manual
  // runs; `download` is audited because an emailed/derived inventory file is
  // sensitive fleet data and "who pulled the access review" is itself a
  // compliance question; `retention` records artifact pruning.
  "report.create",
  "report.update",
  "report.delete",
  "report.run",
  "report.download",
  "report.retention",
  // ── T2-3 bulk / fleet actions ──
  // One summary row per bulk request: which operation, which hosts, what the
  // per-host outcomes were. The individual mutations keep auditing themselves
  // (`server.update`, `heartbeat.pause`, `maintenance_window.create`,
  // `server.patch_scan`…), so this row is the "who ran this over the fleet"
  // anchor the per-host rows are found next to.
  "bulk.execute",
  // ── T2-2 out-of-band management (IPMI / Redfish / iLO) ──
  // EVERY BMC action is audited, including reads. Reads are audited here (and
  // not throttled like server.metrics_view) because out-of-band probing is
  // low-frequency by nature and because "who reached the iDRAC of this box" is
  // exactly the question an incident review asks.
  "bmc.credential_create",
  "bmc.credential_update",
  "bmc.credential_delete",
  /** Server attached to / detached from a BMC address + credential. */
  "bmc.config_update",
  /** An on-demand status probe (Redfish GET or ipmitool chassis status). */
  "bmc.status_probe",
  /** A SEL fetch. Read-only, but it is a live round-trip to a management controller. */
  "bmc.sel_read",
  /**
   * A chassis power action, `on` included. The `after` payload always carries
   * action, whether an approval backed it, and the resulting state; for the
   * destructive three it also carries the approval id and the requester's reason.
   */
  "bmc.power_action",
  /** A destructive power action refused for lack of a valid, separate approval. */
  "bmc.power_denied",
  /** The outbound-SSRF policy refused a BMC target. Kept separate so a policy bug is visible. */
  "bmc.target_blocked",
  /**
   * Certificate verification was switched off on a Redfish credential — or the
   * deployment-wide BMC_TLS_INSECURE_DEFAULT opt-in was used. Loud on purpose:
   * the default is verify, and every deviation gets a row.
   */
  "bmc.tls_insecure_enabled",
  // ── T3-A Publish to NetBox ──
  // Target CRUD is admin-only and carries a bearer token, so it audits like the
  // other credential-bearing books (before/after never carry token material —
  // the service builds those payloads from masked fields only).
  "netbox.target_create",
  "netbox.target_update",
  "netbox.target_delete",
  /** A live GET /api/status/ probe against a target (like a BMC status probe). */
  "netbox.target_test",
  /** The outbound policy refused a NetBox target. Separate so a policy bug is visible. */
  "netbox.target_blocked",
  /** A dry-run diff was computed against a target (reads NetBox; writes nothing). */
  "netbox.preview",
  /** An applied sync run against a target; per-object results are in netbox_sync_item. */
  "netbox.sync_start",
  "netbox.sync_finish",
  /** An operator requested cancellation of a running sync. */
  "netbox.sync_cancel",

  // ── T3-B S3-compatible object storage (off-volume backup copies) ──────────
  /**
   * Saving the singleton object-storage configuration. The `after` payload is a
   * field-name list plus non-secret values; the secret access key is never part
   * of before/after because it is never held in plaintext here.
   */
  "object_store.config_update",
  /** A "test connection" round trip, including its outcome and write capability. */
  "object_store.test",
  /** The outbound policy refused the configured endpoint. Separate so a refusal is greppable. */
  "object_store.target_blocked",
  /** One dump copied off-volume and VERIFIED (or the failure). `after` carries sizes, never keys with credentials. */
  "object_store.backup_copy",
  /** A remote object was downloaded through RackMap — i.e. someone fetched a database dump. */
  "object_store.backup_download",
  "file.root_create",
  "file.root_update",
  "file.root_delete",
  "file.root_probe",
  /** T5-FILES hardened SFTP setup/teardown on a managed host. */
  "file.sftp_setup",
  "file.sftp_revoke",
  "file.download",
  "file.upload",
  "file.delete",
  "file.mkdir",
  "file.rename",
  // T5-FM-OPS: the mutation plane. copy/move carry from→to + bytes (never
  // content); compress/extract name the archive, the destination and the
  // counts (entries/dirs/bytes/skipped) because a half-extracted tree MUST be
  // reconstructible from the audit row alone; batch carries per-op ok/error
  // counts, paths only.
  "file.copy",
  "file.move",
  "file.compress",
  "file.extract",
  "file.batch",
  // Mode, owner, ACL, attribute, SELinux and capability changes: paths plus the requested change.
  "file.permissions",
  "file.access_check",
  "file.read_denied",
  // T5-FM-EDIT: the editor + version store. `file.save` carries the CAS token
  // pair (hashes only — never content); `file.version_diff` carries +/− stats
  // computed server-side so the audit row itself is diff-evidence; prune/gc
  // rows name counts and reclaimed bytes, never paths (an audit payload must
  // not leak what inside a root was versioned when the reader lacks file:read).
  "file.save",
  "file.save_rejected",
  "file.version_restore",
  "file.version_pin",
  "file.version_prune",
  "file.version_diff",
  "file.blob_gc",
  "file.store_over_budget",
  // T5-FM-TRANSFER: generated transfer commands and the short-lived download
  // tokens that make them runnable. `file.command` names the tool set, the
  // direction and the REDACTED command text (see auditSafeText — the same
  // function the response DTO passes through, so there is one redaction and
  // therefore one thing to audit). Paths are included on purpose: a command can
  // only be generated where the operator can already browse.
  "file.command",
  /** A short-lived (default 15 min) viewer-scoped download token was minted.
   * Revocation is NOT a files action: it goes through DELETE /api/v1/api-keys
   * /:id and audits api_key.revoke like every other token, so there is no
   * second revoke verb here. */
  "file.transfer_token",
  // T5-FM-JOBS: scheduled backup jobs. `file.backup_run` covers BOTH a real
  // execution and a refused (overlap) trigger, because the audit question is
  // "what happened with this job", and the row's payload carries the status.
  "file.backup_job_create",
  "file.backup_job_update",
  "file.backup_job_delete",
  "file.backup_job_enable",
  "file.backup_job_disable",
  "file.backup_run",
  /** Remote retention run. Emitted once per run (dry-run included) with prefix, age and outcomes. */
  "object_store.retention_prune",
  /** Retention refused to run (missing/unsafe prefix, disabled destination). A near-miss worth keeping. */
  "object_store.retention_refused",

  // ── T3-C subnet discovery ─────────────────────────────────────────────────
  // Active scanning is a NETWORK WRITE against third-party hosts, so every
  // lifecycle event is audited and the scan-start row names the exact range.
  "discovery.scan_start",
  "discovery.scan_cancel",
  /** The scan engine finished a scan (status/count deltas live in `after`). */
  "discovery.scan_finish",
  /** Policy refused a range or address — kept separate so a policy bug is visible. */
  "discovery.target_blocked",
  /** Results promoted to unauthenticated servers; names the server ids. */
  "discovery.promote",
  "discovery.ignore",
  "discovery.ignore_remove",
  // ── T3-C cloud inventory sync ─────────────────────────────────────────────
  // Config edits are audited WITHOUT credential material (writeAudit's
  // REDACTED_FIELDS plus the service never putting it in the payload).
  "cloud_sync.config_create",
  "cloud_sync.config_update",
  "cloud_sync.config_delete",
  /** The probe call itself; `after` names the exact API call and outcome. */
  "cloud_sync.test",
  /** A completed sync run; the per-instance detail is queryable, this is the anchor. */
  "cloud_sync.run",
  // ── T4-MCP: Model Context Protocol server ──────────────────────────────────
  /** Admin minted an MCP token. `after` carries name, start, scopes — never the token. */
  "mcp.token_create",
  /** Admin revoked an MCP token. */
  "mcp.token_revoke",
  /**
   * A MUTATING tool call through MCP (`tools/call` on an operate/runbook tool).
   * One row per call carrying the tool name, the token's id/start and a
   * redacted summary of the arguments. Read tools are deliberately NOT audited
   * individually — inventory polling by an agent would bury the log, and the
   * reads go through the same paths the UI uses un-audited. Every write the MCP
   * layer can cause gets its own first-class row (server.create,
   * runbook.run_request, …) from the underlying service anyway; mcp.tool_call
   * is the "which door did it come through" row next to it.
   */
  "mcp.tool_call",
  /** An MCP token hit its per-minute tool-call budget. Audited once per window. */
  "mcp.rate_limited",

  // ── T4-IaC declarative inventory (rackmap.yaml) ────────────────────────────
  /** A dry-run plan was computed from a document. `after` carries the counts,
   * never the document bytes — the file itself may name assets. */
  "iaac.plan",
  /** An apply run finished; per-object results are queryable in iac_run_item.
   * The anchor row names the planId, the prune flag and the outcome counts. */
  "iaac.apply",
  /** An inventory export was downloaded — a read, but of EVERYTHING, so it is
   * audited like the other bulk reads. */
  "iaac.export",

  // ── T4-AUTH enterprise auth ───────────────────────────────────────────────
  // IdP connection edits are audited WITHOUT secret material (secretEnc never
  // enters the payload; DTOs carry hasSecret only).
  "auth.idp_create",
  "auth.idp_update",
  "auth.idp_delete",
  "auth.idp_test",
  "auth.group_mapping_create",
  "auth.group_mapping_delete",
  "auth.policy_update",
  "auth.scim_token_create",
  "auth.scim_token_revoke",
  /** SCIM write that landed (create/update/delete of a user or group member). */
  "auth.scim_write",
  "auth.passkey_create",
  "auth.passkey_delete",
  /** A passkey assertion (success or failure; failures carry the reason). */
  "auth.passkey_authenticate",
  /** A login that completed with a passkey instead of a password. */
  "auth.sign_in_passkey",
  /** A login that completed through SSO *session handoff* (audit anchor for
   *  the callback route; auth.sso_sign_in carries the IdP-side detail). */
  "auth.sign_in_sso",
  /** Clone indicator: a passkey's sign counter went DOWN (spec §7.2). */
  "security.sign_count_anomaly",
  /** A sign-in that completed through an IdP rather than a password. */
  "auth.sso_sign_in",
  /** Password login refused by enforced-SSO; the refusal itself is the event. */
  "auth.sso_login_refused",
  /** JIT provisioning created an account (pending or active). */
  "auth.jit_create",
  "auth.jit_approve",
  "auth.jit_reject",
  /** Password login refused because the org MFA policy passed its deadline. */
  "auth.mfa_enforced_refused",
  "auth.recovery_codes_regenerate",

  // ── T4-MSP multi-tenancy ──────────────────────────────────────────────────
  // Tenant lifecycle + membership. Branding edits are audited because a logo
  // or email-footer change is a white-label change (what customers see).
  "tenant.create",
  "tenant.update",
  "tenant.deactivate",
  "tenant.reactivate",
  "tenant.brand_update",
  "tenant.member_grant",
  "tenant.member_revoke",
  /** A request was refused because the caller holds no right on that tenant. */
  "tenant.forbidden",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * The kinds of access request the approval queue understands. The BMC actions
 * are spelled PER ACTION (`bmc_power_cycle`, not `bmc_power`) on purpose: an
 * approval must authorise exactly one thing, so an approval to power-cycle a
 * box can never later be presented as authorisation to reset it. They live here
 * rather than inline in each caller so the API's schema and the UI labels
 * cannot drift.
 */
export const ACCESS_REQUEST_TYPES = [
  "ssh",
  "password_reveal",
  "service_password_reveal",
  "bmc_power_off",
  "bmc_power_cycle",
  "bmc_power_reset",
] as const;
export type AccessRequestType = (typeof ACCESS_REQUEST_TYPES)[number];

/**
 * Narrows a stored / query-string `type` column to the known family. Rows in
 * `AccessRequest.type` come from a text column (and from a query parameter in
 * GET /access-requests/check), and the notification labels are indexed by this
 * union, so the boundary needs a real guard rather than an `as`.
 */
export function isAccessRequestType(value: unknown): value is AccessRequestType {
  return typeof value === "string" && (ACCESS_REQUEST_TYPES as readonly string[]).includes(value);
}

/** Access-request types that authorise a destructive chassis power action. */
export const BMC_POWER_REQUEST_TYPES = ["bmc_power_off", "bmc_power_cycle", "bmc_power_reset"] as const;
export type BmcPowerRequestType = (typeof BMC_POWER_REQUEST_TYPES)[number];

/** Delivery targets an alert channel can post to. */
export const ALERT_CHANNEL_TYPES = ["slack", "teams", "discord", "pagerduty", "telegram", "webhook", "email"] as const;
export type AlertChannelType = (typeof ALERT_CHANNEL_TYPES)[number];

/** Every event the alerting outbox can carry; channels subscribe to a subset. */
export const ALERT_EVENT_TYPES = [
  "server_down",
  "server_up",
  "service_down",
  "service_up",
  "metric_alert",
  /**
   * T2-7 forecasting: a projected disk-full date inside the alert window, or a
   * current load the retained baseline calls abnormal. Separate from
   * `metric_alert` on purpose: that one says a threshold is crossed NOW, this
   * one says a projection says it will be crossed SOON. Different audience
   * action (order a disk vs. go look), so an operator must be able to subscribe
   * to one and not the other. Both are ordinary suppressible events — see
   * services/alerting/emit.ts, whose only type-specific exception remains
   * `escalation`.
   */
  "forecast_risk",
  "access_request",
  "heartbeat_late",
  "heartbeat_fail",
  "heartbeat_recover",
  "runbook_failed",
  "runbook_succeeded",
  "runbook_approval",
  "ssl_expiring",
  "patch_available",
  "reboot_required",
  "drift_detected",
  "access_expired",
  "access_revoke_failed",
  /** Maintenance window opened/closed (also drives the status-page banner). */
  "maintenance",
  /** One step of an escalation chain fired. */
  "escalation",
  "system",
  "test",
] as const;
export type AlertEventType = (typeof ALERT_EVENT_TYPES)[number];

export const ALERT_SEVERITIES = ["critical", "error", "warning", "info"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
