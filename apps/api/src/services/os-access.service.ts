/**
 * Account-side access control on a managed host: groups and their members,
 * password ageing, the login policy, and an audit of risky file permissions.
 * Accounts themselves live in os-user.service.ts, whose guards are reused here.
 */
import type {
  CreateOsGroupInput,
  LoginPolicy,
  OsGroupInfo,
  PasswordAging,
  PasswordAgingInput,
  PermissionAuditResult,
  PermissionFinding,
  PermissionFindingKind,
  SensitiveFileCheck,
  UpdateOsGroupInput,
} from "@inv/shared";
import { prisma } from "../db.js";
import { writeAudit, type AuditCtx } from "../lib/audit.js";
import {
  buildPrivilegedGroupsGuard,
  buildPrivilegedUserGuard,
  buildRootScript,
  PRIVILEGED_OS_GROUPS,
  runRootScript,
  safeNumericId,
  sanitizeUsername,
  validateGroupNames,
  type OsUserWriteOptions,
} from "./os-user.service.js";
import { escapeShellArg as q } from "./shell-escape.js";

const PRIVILEGED = new Set<string>(PRIVILEGED_OS_GROUPS);

/** True when a request touches a statically privileged group; checked before any SSH work. */
export function touchesPrivilegedGroup(...names: Array<string | undefined>): boolean {
  return names.some((n) => n !== undefined && PRIVILEGED.has(n.trim().toLowerCase()));
}

function groupName(raw: string): string {
  const [name] = validateGroupNames([raw]);
  if (!name) throw new Error("A group name is required");
  return name;
}

// ── Groups ─────────────────────────────────────────────────────────────────

const LIST_GROUPS_SCRIPT = buildRootScript([
  `(getent group 2>/dev/null || cat /etc/group) | sed 's/^/G|/'`,
  `(getent passwd 2>/dev/null || cat /etc/passwd) | awk -F: '{ print "U|" $1 ":" $4 }'`,
  // First field of each sudoers rule, for the %groups it names.
  `cat /etc/sudoers /etc/sudoers.d/* 2>/dev/null | awk '{ sub(/#.*/, ""); n = split($1, a, ","); for (i = 1; i <= n; i++) if (a[i] ~ /^%/) print "S|" substr(a[i], 2) }'`,
]);

export function parseGroups(stdout: string): OsGroupInfo[] {
  const sudoGroups = new Set<string>();
  const primary = new Map<number, string[]>();
  const rows: string[][] = [];
  for (const line of stdout.split("\n")) {
    const rest = line.slice(2);
    if (line.startsWith("G|")) rows.push(rest.split(":"));
    else if (line.startsWith("S|")) sudoGroups.add(rest);
    else if (line.startsWith("U|")) {
      const [user, gid] = rest.split(":");
      const list = primary.get(Number(gid)) ?? [];
      list.push(user!);
      primary.set(Number(gid), list);
    }
  }
  return rows
    .filter((r) => r.length >= 3 && /^\d+$/.test(r[2]!))
    .map((r) => {
      const gid = Number(r[2]);
      return {
        name: r[0]!,
        gid,
        members: (r[3] ?? "").split(",").map((m) => m.trim()).filter(Boolean),
        primaryMembers: primary.get(gid) ?? [],
        isSystemGroup: gid < 1000,
        privileged: gid === 0 || PRIVILEGED.has(r[0]!) || sudoGroups.has(r[0]!),
      };
    })
    .sort((a, b) => (a.isSystemGroup === b.isSystemGroup ? a.gid - b.gid : a.isSystemGroup ? 1 : -1));
}

export async function listOsGroups(serverId: number, overridePassword?: string): Promise<OsGroupInfo[]> {
  const result = await runRootScript(serverId, LIST_GROUPS_SCRIPT, overridePassword, "Failed to list groups");
  return parseGroups(result.stdout);
}

export async function createOsGroup(
  serverId: number,
  input: CreateOsGroupInput,
  ctx: AuditCtx = {},
  overridePassword?: string,
  opts: OsUserWriteOptions = {},
): Promise<{ ok: boolean; message: string }> {
  const name = groupName(input.name);
  const flags = [input.isSystemGroup ? "-r" : "", input.gid ? `-g ${safeNumericId(input.gid, "gid")}` : ""].filter(Boolean);
  const guards = opts.allowPrivileged ? [] : [buildPrivilegedGroupsGuard([name])];
  await runRootScript(
    serverId,
    buildRootScript([`groupadd ${[...flags, q(name)].join(" ")}`], guards),
    overridePassword,
    `Failed to create group ${name}`,
  );
  await writeAudit({
    ctx, category: "security", action: "server.os_group_create", entity: "server", entityId: String(serverId),
    after: { name, gid: input.gid ?? null, isSystemGroup: input.isSystemGroup },
  });
  return { ok: true, message: `Created group ${name}` };
}

/** Exit 1 unless the caller may touch system groups; gid < 1000 belongs to the distribution. */
function systemGroupGuard(name: string): string {
  return [
    `gid=$(getent group ${q(name)} | cut -d: -f3)`,
    `[ -n "$gid" ] || { echo "No such group on this host" >&2; exit 1; }`,
    `[ "$gid" -ge 1000 ] || { echo "System groups (gid below 1000) can only be renamed or deleted with the server:sudo permission" >&2; exit 1; }`,
  ].join("\n");
}

export async function updateOsGroup(
  serverId: number,
  rawName: string,
  input: UpdateOsGroupInput,
  ctx: AuditCtx = {},
  overridePassword?: string,
  opts: OsUserWriteOptions = {},
): Promise<{ ok: boolean; message: string }> {
  const name = groupName(rawName);
  const newName = input.newName === undefined ? undefined : groupName(input.newName);
  const add = input.addMembers.map(sanitizeUsername);
  const remove = input.removeMembers.map(sanitizeUsername);

  if (newName !== undefined && touchesPrivilegedGroup(name)) throw new Error(`The group ${name} is built in and cannot be renamed`);
  if (remove.length > 0) {
    // sudo rights usually come from group membership; removing RackMap's own
    // account from the group would lock RackMap out of every root action.
    const server = await prisma.server.findUnique({ where: { id: serverId }, select: { username: true } });
    if (server && remove.includes(server.username)) {
      throw new Error("Cannot remove the active SSH administration account for this server from a group");
    }
  }

  const guards = opts.allowPrivileged
    ? []
    : [
        buildPrivilegedGroupsGuard(newName === undefined ? [name] : [name, newName]),
        ...[...add, ...remove].map(buildPrivilegedUserGuard),
        ...(newName === undefined ? [] : [systemGroupGuard(name)]),
      ];
  const steps = [
    ...add.map((u) => `usermod -aG ${q(name)} ${q(u)}`),
    ...remove.map((u) => `gpasswd -d ${q(u)} ${q(name)}`),
    ...(newName === undefined ? [] : [`groupmod -n ${q(newName)} ${q(name)}`]),
  ];
  await runRootScript(serverId, buildRootScript(steps, guards), overridePassword, `Failed to update group ${name}`);
  await writeAudit({
    ctx, category: "security", action: "server.os_group_update", entity: "server", entityId: String(serverId),
    after: { name, addMembers: add, removeMembers: remove, newName },
  });
  return { ok: true, message: `Updated group ${newName ?? name}` };
}

export async function deleteOsGroup(
  serverId: number,
  rawName: string,
  ctx: AuditCtx = {},
  overridePassword?: string,
  opts: OsUserWriteOptions = {},
): Promise<{ ok: boolean; message: string }> {
  const name = groupName(rawName);
  if (touchesPrivilegedGroup(name)) throw new Error(`The group ${name} is built in and cannot be deleted`);
  const guards = opts.allowPrivileged ? [] : [buildPrivilegedGroupsGuard([name]), systemGroupGuard(name)];
  await runRootScript(serverId, buildRootScript([`groupdel ${q(name)}`], guards), overridePassword, `Failed to delete group ${name}`);
  await writeAudit({
    ctx, category: "security", action: "server.os_group_delete", entity: "server", entityId: String(serverId),
    after: { name },
  });
  return { ok: true, message: `Deleted group ${name}` };
}

// ── Password ageing ────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const dayToDate = (v: string | undefined): string | null =>
  v && /^\d+$/.test(v) ? new Date(Number(v) * DAY_MS).toISOString().slice(0, 10) : null;
const days = (v: string | undefined): number | null => (v && /^\d+$/.test(v) ? Number(v) : null);

/** Reads `<status>:<lastchg>:<min>:<max>:<warn>:<inactive>:<expire>`; the hash itself never leaves the host. */
export function parseShadowLine(line: string, username: string): PasswordAging {
  const [status, last, min, max, warn, inactive, expire] = line.trim().split(":");
  if (status !== "set" && status !== "locked" && status !== "none") throw new Error(`No password record for ${username} on this host`);
  return {
    username,
    password: status,
    lastChanged: last === "0" ? null : dayToDate(last),
    mustChange: last === "0",
    minDays: days(min),
    maxDays: days(max),
    warnDays: days(warn),
    inactiveDays: days(inactive),
    expiresOn: dayToDate(expire),
  };
}

export async function getPasswordAging(serverId: number, rawUsername: string, overridePassword?: string): Promise<PasswordAging> {
  const username = sanitizeUsername(rawUsername);
  const script = buildRootScript([
    `getent shadow ${q(username)} | awk -F: '{ s = "set"; if ($2 == "") s = "none"; else if ($2 ~ /^[!*]/) s = "locked"; print s ":" $3 ":" $4 ":" $5 ":" $6 ":" $7 ":" $8 }'`,
  ]);
  const result = await runRootScript(serverId, script, overridePassword, `Failed to read password ageing for ${username}`);
  return parseShadowLine(result.stdout, username);
}

export async function updatePasswordAging(
  serverId: number,
  rawUsername: string,
  input: PasswordAgingInput,
  ctx: AuditCtx = {},
  overridePassword?: string,
  opts: OsUserWriteOptions = {},
): Promise<{ ok: boolean; message: string }> {
  const username = sanitizeUsername(rawUsername);
  if (input.expiresOn || input.forceChange) {
    // PAM applies both to key logins too, so this would cut RackMap off.
    const server = await prisma.server.findUnique({ where: { id: serverId }, select: { username: true } });
    if (server?.username === username) {
      throw new Error("Cannot expire the active SSH administration account for this server or force its password change");
    }
  }
  const flags: string[] = [];
  const num = (flag: string, v: number | undefined) => {
    if (v === undefined) return;
    if (!Number.isInteger(v) || v < -1 || v > 99_999) throw new Error(`Invalid day count "${v}"`);
    flags.push(`${flag} ${v}`);
  };
  num("-m", input.minDays);
  num("-M", input.maxDays);
  num("-W", input.warnDays);
  num("-I", input.inactiveDays);
  if (input.expiresOn !== undefined) {
    if (!/^$|^\d{4}-\d{2}-\d{2}$/.test(input.expiresOn)) throw new Error("Invalid expiry date");
    flags.push(`-E ${input.expiresOn || "-1"}`);
  }
  if (input.forceChange) flags.push("-d 0");
  const guards = opts.allowPrivileged ? [] : [buildPrivilegedUserGuard(username)];
  await runRootScript(
    serverId,
    buildRootScript([`chage ${flags.join(" ")} ${q(username)}`], guards),
    overridePassword,
    `Failed to update password ageing for ${username}`,
  );
  await writeAudit({
    ctx, category: "security", action: "server.password_aging", entity: "server", entityId: String(serverId),
    after: { username, ...input },
  });
  return { ok: true, message: `Updated password ageing for ${username}` };
}

// ── Login policy (read-only) ───────────────────────────────────────────────

const LOGIN_DEFS_KEYS = ["UMASK", "HOME_MODE", "PASS_MAX_DAYS", "PASS_MIN_DAYS", "PASS_WARN_AGE", "ENCRYPT_METHOD", "UID_MIN", "GID_MIN"];
const SSHD_KEYS = [
  "permitrootlogin", "passwordauthentication", "pubkeyauthentication", "kbdinteractiveauthentication", "permitemptypasswords",
  "maxauthtries", "allowusers", "allowgroups", "denyusers", "denygroups", "strictmodes",
];

export function parseLoginPolicy(stdout: string): LoginPolicy {
  const out: LoginPolicy = { loginDefs: {}, sshd: {} };
  for (const line of stdout.split("\n")) {
    const m = /^([LS])\|(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const [, kind, key, value] = m as unknown as [string, string, string, string];
    if (kind === "L" && LOGIN_DEFS_KEYS.includes(key)) out.loginDefs[key] = value;
    // allowusers and friends repeat, one name per line.
    if (kind === "S" && SSHD_KEYS.includes(key)) out.sshd[key] = out.sshd[key] ? `${out.sshd[key]} ${value}` : value;
  }
  return out;
}

export async function getLoginPolicy(serverId: number, overridePassword?: string): Promise<LoginPolicy> {
  const script = buildRootScript([
    `{ grep -E '^[[:space:]]*[A-Z_]+[[:space:]]' /etc/login.defs 2>/dev/null | sed 's/^[[:space:]]*/L|/'; :; }`,
    `{ sshd -T 2>/dev/null | sed 's/^/S|/'; :; }`,
  ]);
  const result = await runRootScript(serverId, script, overridePassword, "Failed to read the login policy");
  return parseLoginPolicy(result.stdout);
}

// ── Permission audit ───────────────────────────────────────────────────────

const AUDIT_LIMIT = 200;
/** Container layers and snaps repeat every distribution's setuid binaries. */
const AUDIT_EXCLUDED = ["/proc", "/sys", "/dev", "/run", "/snap", "/var/lib/docker", "/var/lib/containerd", "/var/lib/containers", "/var/lib/snapd"];

/** Most permissive mode each file may have. */
const SENSITIVE: Array<{ path: string; max: number }> = [
  { path: "/etc/passwd", max: 0o644 },
  { path: "/etc/group", max: 0o644 },
  { path: "/etc/shadow", max: 0o640 },
  { path: "/etc/gshadow", max: 0o640 },
  { path: "/etc/sudoers", max: 0o440 },
  { path: "/etc/sudoers.d", max: 0o755 },
  { path: "/etc/ssh/sshd_config", max: 0o644 },
  { path: "/etc/crontab", max: 0o644 },
  { path: "/root", max: 0o750 },
  { path: "/root/.ssh", max: 0o700 },
  { path: "/root/.ssh/authorized_keys", max: 0o644 },
];

export function auditExclusions(path: string): string[] {
  // Scanning inside an excluded tree on purpose must still scan it.
  return AUDIT_EXCLUDED.filter((e) => path !== e && !path.startsWith(`${e}/`) && (path === "/" || e.startsWith(`${path}/`)));
}

/**
 * File names are untrusted (any local user can create one with a newline in
 * it), so records are NUL-terminated and newlines inside a name become "?"
 * before the output is split into lines.
 */
export function buildAuditScript(path: string): string {
  const prune = auditExclusions(path).map((e) => `-path ${q(e)}`).join(" -o ");
  const pruneExpr = prune ? `\\( ${prune} \\) -prune -o ` : "";
  const rec = (kind: string) => `-printf '${kind}|%m|%u|%g|%p\\0'`;
  const find =
    `find ${q(path)} -xdev ${pruneExpr}\\( ` +
    [
      `\\( -type f -perm -4000 ${rec("setuid")} \\)`,
      `\\( -type f -perm -2000 ${rec("setgid")} \\)`,
      `\\( -type f -perm -0002 ${rec("world_writable_file")} \\)`,
      `\\( -type d -perm -0002 ! -perm -1000 ${rec("world_writable_dir")} \\)`,
      `\\( \\( -nouser -o -nogroup \\) ${rec("unowned")} \\)`,
    ].join(" , ") +
    ` \\) 2>/dev/null`;
  const cap = `awk -F'|' -v max=${AUDIT_LIMIT} '{ n[$1]++; if (n[$1] <= max) print "F|" $0 } END { for (k in n) print "N|" k "|" n[k] }'`;
  return buildRootScript([
    `[ -d ${q(path)} ] || { echo "Not a directory on this host" >&2; false; }`,
    `{ find / -maxdepth 0 -printf '' 2>/dev/null || { echo "The audit needs GNU find on the host" >&2; false; }; }`,
    `{ ${find} | tr '\\n\\000' '?\\n' | ${cap}; }`,
    `if command -v getcap >/dev/null 2>&1; then find ${q(path)} -xdev ${pruneExpr}-type f -perm /0111 -exec getcap {} + 2>/dev/null | sed 's/^/capability|/' | ${cap}; fi`,
    `{ stat -c 'M|%a|%U|%G|%n' ${SENSITIVE.map((s) => q(s.path)).join(" ")} 2>/dev/null; :; }`,
  ]);
}

const KINDS: PermissionFindingKind[] = ["setuid", "setgid", "world_writable_file", "world_writable_dir", "unowned", "capability"];

export function parseAudit(stdout: string, path: string): PermissionAuditResult {
  const counts = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<PermissionFindingKind, number>;
  const findings: PermissionFinding[] = [];
  const sensitive: SensitiveFileCheck[] = [];
  for (const line of stdout.split("\n")) {
    const f = line.split("|");
    const kind = f[1] as PermissionFindingKind;
    if (f[0] === "N" && KINDS.includes(kind)) counts[kind] = Number(f[2]) || 0;
    else if (f[0] === "F" && kind === "capability") {
      const m = /^(.*?)\s+(?:=\s*)?(cap_\S.*)$/.exec(f.slice(2).join("|"));
      if (m) findings.push({ kind, path: m[1]!, mode: null, owner: null, group: null, detail: m[2]! });
    } else if (f[0] === "F" && KINDS.includes(kind)) {
      findings.push({ kind, mode: f[2]!.padStart(4, "0"), owner: f[3]!, group: f[4]!, path: f.slice(5).join("|"), detail: null });
    } else if (f[0] === "M") {
      const rule = SENSITIVE.find((s) => s.path === f[4]);
      if (!rule) continue;
      const mode = parseInt(f[1]!, 8);
      sensitive.push({
        path: rule.path,
        mode: f[1]!.padStart(4, "0"),
        owner: f[2]!,
        group: f[3]!,
        ok: (mode & ~rule.max) === 0 && f[2] === "root",
        expected: `root, ${rule.max.toString(8).padStart(4, "0")} or stricter`,
      });
    }
  }
  return { path, findings, counts, sensitive, excluded: auditExclusions(path) };
}

export async function auditPermissions(serverId: number, path: string, ctx: AuditCtx = {}, overridePassword?: string): Promise<PermissionAuditResult> {
  const result = await runRootScript(serverId, buildAuditScript(path), overridePassword, "Permission audit failed");
  const parsed = parseAudit(result.stdout, path);
  await writeAudit({
    ctx, category: "security", action: "server.permission_audit", entity: "server", entityId: String(serverId),
    after: { path, counts: parsed.counts },
  });
  return parsed;
}
