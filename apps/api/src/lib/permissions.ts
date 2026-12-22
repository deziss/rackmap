/**
 * Local, synchronous permission check against the roles defined in @inv/shared.
 * Avoids async HTTP calls inside per-request middleware.
 */
import { roles } from "@inv/shared";

type RoleName = keyof typeof roles;

/** Returns true if the role has the given permission. */
export function can(
  role: string,
  resource: string,
  action: string,
): boolean {
  const roleObj = roles[role as RoleName];
  if (!roleObj) return false;
  const perms = roleObj.statements[resource as keyof typeof roleObj.statements] as readonly string[] | undefined;
  return perms?.includes(action) ?? false;
}

/** Build a flat permission map for the /me endpoint. */
export function buildPermissionMap(role: string): Record<string, boolean> {
  const checks: [string, string, string][] = [
    ["server.create", "server", "create"],
    ["server.update", "server", "update"],
    ["server.delete", "server", "delete"],
    ["server.restore", "server", "restore"],
    ["server.revealPassword", "server", "revealPassword"],
    ["server.import", "server", "import"],
    ["server.metrics", "server", "metrics"],
    ["server.ssh", "server", "ssh"],
    ["server.osUsers", "server", "osUsers"],
    ["server.sudo", "server", "sudo"],
    ["server.cron", "server", "cron"],
    ["rack.read", "rack", "read"],
    ["rack.create", "rack", "create"],
    ["rack.update", "rack", "update"],
    ["rack.delete", "rack", "delete"],
    ["alertChannel.read", "alertChannel", "read"],
    ["alertChannel.manage", "alertChannel", "manage"],
    ["heartbeat.read", "heartbeat", "read"],
    ["heartbeat.create", "heartbeat", "create"],
    ["heartbeat.update", "heartbeat", "update"],
    ["heartbeat.delete", "heartbeat", "delete"],
    ["runbook.read", "runbook", "read"],
    ["runbook.create", "runbook", "create"],
    ["runbook.update", "runbook", "update"],
    ["runbook.delete", "runbook", "delete"],
    ["runbook.execute", "runbook", "execute"],
    ["runbook.approve", "runbook", "approve"],
    ["maintenance.manage", "maintenance", "manage"],
    ["maintenanceWindow.read", "maintenanceWindow", "read"],
    ["maintenanceWindow.create", "maintenanceWindow", "create"],
    ["maintenanceWindow.update", "maintenanceWindow", "update"],
    ["maintenanceWindow.delete", "maintenanceWindow", "delete"],
    ["maintenanceWindow.acknowledge", "maintenanceWindow", "acknowledge"],
    ["escalationPolicy.read", "escalationPolicy", "read"],
    ["escalationPolicy.create", "escalationPolicy", "create"],
    ["escalationPolicy.update", "escalationPolicy", "update"],
    ["escalationPolicy.delete", "escalationPolicy", "delete"],
    ["statusPage.read", "statusPage", "read"],
    ["statusPage.create", "statusPage", "create"],
    ["statusPage.update", "statusPage", "update"],
    ["statusPage.delete", "statusPage", "delete"],
    ["webhook.read", "webhook", "read"],
    ["webhook.manage", "webhook", "manage"],
    ["webhook.delete", "webhook", "delete"],
    ["webhook.rotateToken", "webhook", "rotateToken"],
    ["server.systemd", "server", "systemd"],
    ["server.patch", "server", "patch"],
    ["drift.read", "drift", "read"],
    ["drift.acknowledge", "drift", "acknowledge"],
    ["compliance.read", "compliance", "read"],
    ["compliance.manage", "compliance", "manage"],
    ["compliance.delete", "compliance", "delete"],
    ["compliance.scan", "compliance", "scan"],
    ["accessGrant.read", "accessGrant", "read"],
    ["accessGrant.create", "accessGrant", "create"],
    ["accessGrant.revoke", "accessGrant", "revoke"],
    // T1-2 credential rotation. `rotate` is deliberately separate from `manage`:
    // running a rotation is an ops action, deciding WHAT rotates and how often is
    // an admin action (weakening a schedule is how rotation gets disabled).
    ["rotation.read", "rotation", "read"],
    ["rotation.rotate", "rotation", "rotate"],
    ["rotation.manage", "rotation", "manage"],
    ["lookup.create", "lookup", "create"],
    ["lookup.update", "lookup", "update"],
    ["lookup.delete", "lookup", "delete"],
    ["tag.create", "tag", "create"],
    ["tag.delete", "tag", "delete"],
    ["gpu.read", "gpu", "read"],
    ["gpu.manage", "gpu", "manage"],
    ["gpu.delete", "gpu", "delete"],
    ["container.read", "container", "read"],
    ["container.manage", "container", "manage"],
    ["forecast.read", "forecast", "read"],
    ["forecast.manage", "forecast", "manage"],
    ["audit.read", "audit", "read"],
    ["user.create", "user", "create"],
    ["user.set-role", "user", "set-role"],
    ["user.ban", "user", "ban"],
    ["user.delete", "user", "delete"],
    ["sshCa.read", "sshCa", "read"],
    ["sshCa.manage", "sshCa", "manage"],
    ["sshCa.sign", "sshCa", "sign"],
    ["sshCredential.manage", "sshCredential", "manage"],
    ["sshSession.read", "sshSession", "read"],
    ["sshSession.search", "sshSession", "search"],
    ["sshSession.download", "sshSession", "download"],
    ["sshSession.manage", "sshSession", "manage"],
    ["sshSession.purge", "sshSession", "purge"],
    ["commandFilter.read", "commandFilter", "read"],
    ["commandFilter.manage", "commandFilter", "manage"],
    ["commandFilter.bypass", "commandFilter", "bypass"],
    ["report.read", "report", "read"],
    ["report.create", "report", "create"],
    ["report.update", "report", "update"],
    ["report.delete", "report", "delete"],
    ["report.run", "report", "run"],
    ["bmc.read", "bmc", "read"],
    ["bmc.control", "bmc", "control"],
    ["bmc.manage", "bmc", "manage"],
    ["objectStore.read", "objectStore", "read"],
    ["objectStore.test", "objectStore", "test"],
    ["objectStore.manage", "objectStore", "manage"],
    ["objectStore.prune", "objectStore", "prune"],
  // T5 files (mirrors the `file` statement block in @inv/shared).
  ["file.read", "file", "read"],
  ["file.download", "file", "download"],
  ["file.write", "file", "write"],
  ["file.manage", "file", "manage"],
  ["file.backup", "file", "backup"],
  ["file.command", "file", "command"],

    ["discovery.read", "discovery", "read"],
    ["discovery.scan", "discovery", "scan"],
    ["discovery.promote", "discovery", "promote"],
    ["discovery.ignore", "discovery", "ignore"],
    ["cloudSync.read", "cloudSync", "read"],
    ["cloudSync.manage", "cloudSync", "manage"],
    ["cloudSync.run", "cloudSync", "run"],
    ["mcp.read", "mcp", "read"],
    ["mcp.manage", "mcp", "manage"],

    ["iaac.read", "iaac", "read"],
    ["iaac.plan", "iaac", "plan"],
    ["iaac.apply", "iaac", "apply"],

    ["authConfig.read", "authConfig", "read"],
    ["authConfig.manage", "authConfig", "manage"],
  ];
  return Object.fromEntries(checks.map(([key, r, a]) => [key, can(role, r, a)]));
}
