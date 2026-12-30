/**
 * Shell scripts behind the permissions dialog, and the parsers for their output.
 * Pure: no connection, no database, so the scripts are tested by running them.
 *
 * ── The jail, in shell ───────────────────────────────────────────────────
 * These scripts may run as root inside a tree an unprivileged local user can
 * write to, so a path is never handed to chmod/chown/setfacl as one string. The
 * script enters the base with `cd -P`, then each parent one component at a time,
 * refusing symlinks and checking after every step that `pwd -P` is exactly the
 * expected path: a component swapped for a link between the check and the `cd`
 * lands somewhere else and is refused. As root a directory target is entered
 * too, and addressed as `.`.
 *
 * Residual risk, the same class docs/files.md states for sftp: the final
 * component of a FILE target can still be swapped between the check and the
 * command, because no portable chmod takes a no-follow flag.
 *
 * Recursive changes use `find -xdev -execdir`, which stays on one filesystem,
 * never descends through a symlink, and runs each command from the entry's own
 * directory.
 */
import {
  ACL_PERMS_PATTERN,
  ACL_QUALIFIER_PATTERN,
  FILE_ATTRIBUTE_FLAGS,
  FILE_CAPABILITIES_PATTERN,
  OCTAL_MODE_PATTERN,
  POSIX_PRINCIPAL_PATTERN,
  SELINUX_TYPE_PATTERN,
  type AccessCheckResult,
  type AclEntry,
  type AclRemoveEntry,
  type FilePermissions,
  type FilePermissionsResult,
  type FilePermissionsUpdate,
  type PermissionChainLink,
} from "@inv/shared";
import { escapeShellArg as q } from "../shell-escape.js";

const PRELUDE = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH; LC_ALL=C; export LC_ALL";

/** Exit status of a refusal made by these scripts (78 = EX_CONFIG), with a reason on stderr. */
export const JAIL_EXIT = 78;
const JAIL_MARKER = "RACKMAP_PERM:";
export type JailReason = "base" | "symlink" | "notfound" | "denied" | "special";

function must(value: string, pattern: RegExp, label: string): string {
  if (!pattern.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

/** Defines fail/enter/locate. `locate` leaves the target in $t and its kind in $k. */
const JAIL_FUNCTIONS = `
fail() { echo "${JAIL_MARKER}$1" >&2; exit ${JAIL_EXIT}; }
info() { stat -c "$1|%a|%u|%g|%U|%G|%h" -- "$2"; }
base() {
  cd -P -- "$1" 2>/dev/null || fail base
  [ "$(pwd -P)" = "$1" ] || fail base
}
enter() {
  [ -L "./$1" ] && fail symlink
  [ -e "./$1" ] || fail notfound
  [ -d "./$1" ] || fail notfound
  here=$(pwd -P)
  cd -P -- "./$1" 2>/dev/null || fail denied
  [ "$(pwd -P)" = "\${here%/}/$1" ] || fail symlink
}
locate() {
  [ -L "./$1" ] && fail symlink
  [ -e "./$1" ] || fail notfound
  if [ -d "./$1" ]; then
    k=dir
    if [ "$(id -u)" = 0 ]; then enter "$1"; t=.; else t="./$1"; fi
  elif [ -f "./$1" ]; then k=file; t="./$1"
  else fail special; fi
}`;

/** Shell lines that move to the target. With `trace`, prints one stat line per directory passed. */
function walkLines(base: string, segments: readonly string[], trace: boolean): string[] {
  const lines = [`base ${q(base)}`];
  if (trace) lines.push("info C0 . || fail denied");
  segments.slice(0, -1).forEach((s, i) => {
    lines.push(`enter ${q(s)}`);
    if (trace) lines.push(`info C${i + 1} . || fail denied`);
  });
  lines.push(segments.length === 0 ? "k=dir; t=." : `locate ${q(segments[segments.length - 1]!)}`);
  return lines;
}

/** The refusal a script reported, if its failure was one. */
export function jailRefusal(stderr: string): JailReason | null {
  const m = new RegExp(`${JAIL_MARKER}(base|symlink|notfound|denied|special)`).exec(stderr);
  return m ? (m[1] as JailReason) : null;
}

export const JAIL_MESSAGES: Record<JailReason, string> = {
  base: "The file root's base path does not exist, resolves to a different directory than registered, or cannot be entered by this account (try as root)",
  symlink: "Symbolic links are never followed in a file root",
  notfound: "Path not found (or the account used cannot see it)",
  denied: "The account used is not allowed to enter this directory. Try again as root",
  special: "Only regular files and directories are supported (not devices, sockets or FIFOs)",
};

// ── Inspect ────────────────────────────────────────────────────────────────

export function buildInspectScript(base: string, segments: readonly string[]): string {
  return [
    PRELUDE,
    JAIL_FUNCTIONS,
    ...walkLines(base, segments, true),
    'info "T:$k" "$t" || fail denied',
    'echo "RAN|$(id -un 2>/dev/null || id -u)"',
    "has() { command -v \"$1\" >/dev/null 2>&1; }",
    'if has getfacl && has setfacl; then a=$(getfacl -cE -- "$t" 2>/dev/null) && { echo "ACLOK|"; printf "%s\\n" "$a" | sed -n "s/^[a-z]/ACL|&/p"; }; fi',
    'if has lsattr; then a=$(lsattr -d "$t" 2>/dev/null) && echo "ATTR|${a%% *}"; fi',
    'if has getenforce; then e=$(getenforce 2>/dev/null); case "$e" in Enforcing|Permissive) echo "SEL|$e|$(stat -c %C -- "$t" 2>/dev/null)";; esac; fi',
    'if [ "$k" = file ] && has getcap; then a=$(getcap "$t" 2>/dev/null); [ -n "$a" ] && echo "CAP|${a#"$t"}"; fi',
    "exit 0",
    "",
  ].join("\n");
}

const ACL_LINE = /^(default:)?(user|group|mask|other):([^:]*):([r-][w-][x-])/;

export function parseAclLine(line: string): AclEntry | null {
  const m = ACL_LINE.exec(line);
  if (!m) return null;
  return {
    scope: m[1] ? "default" : "access",
    tag: m[2] as AclEntry["tag"],
    qualifier: m[3] === "" ? null : m[3]!,
    perms: m[4]!,
  };
}

/** `UNKNOWN` is what stat prints for an id with no account; report it as such. */
const named = (v: string | undefined): string | null => (!v || v === "UNKNOWN" ? null : v);

export function parseInspectOutput(stdout: string, relPath: string): FilePermissions {
  const segments = relPath === "" ? [] : relPath.split("/");
  const chain: PermissionChainLink[] = [];
  let target: Pick<FilePermissions, "kind" | "mode" | "uid" | "gid" | "owner" | "group" | "links"> | null = null;
  const out: Omit<FilePermissions, "kind" | "mode" | "uid" | "gid" | "owner" | "group" | "links"> = {
    path: relPath,
    backend: "ssh",
    chain,
    acl: { supported: false, entries: [] },
    attributes: null,
    selinux: null,
    capabilities: null,
    ranAs: null,
  };
  for (const line of stdout.split("\n")) {
    const cut = line.indexOf("|");
    if (cut < 0) continue;
    const key = line.slice(0, cut);
    const rest = line.slice(cut + 1);
    const f = rest.split("|");
    if (/^C\d+$/.test(key)) {
      const depth = Number(key.slice(1));
      // The root itself is the target, not its own parent.
      if (segments.length > 0) {
        chain.push({ path: segments.slice(0, depth).join("/"), mode: f[0]!.padStart(4, "0"), owner: named(f[3]), group: named(f[4]) });
      }
    } else if (key === "T:dir" || key === "T:file") {
      target = {
        kind: key === "T:dir" ? "dir" : "file",
        mode: f[0]!.padStart(4, "0"),
        uid: Number(f[1]),
        gid: Number(f[2]),
        owner: named(f[3]),
        group: named(f[4]),
        links: Number(f[5]),
      };
    } else if (key === "RAN") out.ranAs = rest;
    else if (key === "ACLOK") out.acl.supported = true;
    else if (key === "ACL") {
      const e = parseAclLine(rest);
      if (e) out.acl.entries.push(e);
    } else if (key === "ATTR") out.attributes = [...rest].filter((ch) => /[A-Za-z]/.test(ch));
    else if (key === "SEL") out.selinux = { enforcing: f[0]!, context: f.slice(1).join("|") };
    else if (key === "CAP") out.capabilities = rest.replace(/^[\s=]+/, "") || null;
  }
  if (!target) throw new Error("The host returned no permission data");
  return { ...out, ...target };
}

// ── Apply ──────────────────────────────────────────────────────────────────

const LETTER = { user: "u", group: "g", mask: "m", other: "o" } as const;

function aclSpec(e: AclEntry): string {
  const name = e.qualifier === null ? "" : must(e.qualifier, ACL_QUALIFIER_PATTERN, "ACL name");
  return `${e.scope === "default" ? "d:" : ""}${LETTER[e.tag]}:${name}:${must(e.perms, ACL_PERMS_PATTERN, "ACL permissions")}`;
}
function aclRemoveSpec(e: AclRemoveEntry): string {
  return `${e.scope === "default" ? "d:" : ""}${LETTER[e.tag]}:${must(e.qualifier, ACL_QUALIFIER_PATTERN, "ACL name")}`;
}

/**
 * setfacl options for one kind of target, or null when nothing applies to it.
 *
 * `mode` is the mode set in the same request. On an entry that has an ACL chmod
 * writes the group digit to the mask only, and setfacl then recalculates that
 * mask, so 0600 would hand the owning group its old rights back. Writing the
 * digit to group:: as well makes the requested mode hold.
 */
function aclArgs(acl: NonNullable<FilePermissionsUpdate["acl"]>, kind: "file" | "dir", mode?: string): string | null {
  const applies = (e: { scope: string }) => kind === "dir" || e.scope === "access";
  const remove = acl.remove.filter(applies).map(aclRemoveSpec);
  const modify = acl.modify.filter(applies).map(aclSpec);
  const accessChanges = acl.clear === "all" || [...acl.remove, ...acl.modify].some((e) => e.scope === "access");
  const setsGroup = acl.modify.some((e) => e.scope === "access" && e.tag === "group" && e.qualifier === null);
  if (mode !== undefined && accessChanges && !setsGroup) {
    const g = Number(must(mode, OCTAL_MODE_PATTERN, "mode").at(-2));
    modify.push(`g::${g & 4 ? "r" : "-"}${g & 2 ? "w" : "-"}${g & 1 ? "x" : "-"}`);
  }
  const args: string[] = [];
  if (acl.clear === "all") args.push("-b");
  if (acl.clear === "default" && kind === "dir") args.push("-k");
  if (remove.length) args.push(`-x ${q(remove.join(","))}`);
  if (modify.length) args.push(`-m ${q(modify.join(","))}`);
  return args.length ? args.join(" ") : null;
}

/** `chmod 0755` keeps a directory's setuid/setgid bits; only a five-digit mode clears them. */
const chmodArg = (mode: string, kind: "file" | "dir") => {
  const four = must(mode, OCTAL_MODE_PATTERN, "mode").padStart(4, "0");
  return kind === "dir" ? `0${four}` : four;
};

/**
 * The change as [step name, shell command] pairs, run in order. `$t`/`$k` are the target.
 * Order matters: an immutable flag blocks everything else, so flags are cleared
 * first and set last; chown clears setuid, so it precedes chmod; chmod rewrites
 * the ACL mask, so it precedes setfacl (see aclArgs for the group digit).
 */
function buildSteps(input: FilePermissionsUpdate): Array<[string, string]> {
  const steps: Array<[string, string]> = [];
  const rec = input.recursive;
  /** Run `cmd` (which receives the entry last) on every entry of a type, or on the target alone. */
  const each = (type: "f" | "d", cmd: string, end = "+") => `find "$t" -xdev -type ${type} -execdir ${cmd} {} ${end === "+" ? "+" : "\\;"}`;
  const perKind = (file: string | null, dir: string | null, otherwise: string) =>
    `if [ "$k" = dir ]; then ${dir ?? otherwise}; else ${file ?? otherwise}; fi`;

  const flags = (list: readonly string[]) => list.map((f) => must(f, new RegExp(`^[${FILE_ATTRIBUTE_FLAGS.join("")}]$`), "attribute")).join("");
  const chattr = (spec: string) => (rec ? `${each("d", `chattr ${spec}`)} && ${each("f", `chattr ${spec}`)}` : `chattr ${spec} "$t"`);
  if (input.attributes?.remove.length) steps.push(["attributes", chattr(`-${flags(input.attributes.remove)}`)]);

  if (input.owner !== undefined || input.group !== undefined) {
    const owner = input.owner === undefined ? "" : must(input.owner, POSIX_PRINCIPAL_PATTERN, "owner");
    const group = input.group === undefined ? "" : `:${must(input.group, POSIX_PRINCIPAL_PATTERN, "group")}`;
    const spec = q(`${owner}${group}`);
    steps.push(["owner", rec ? `find "$t" -xdev -execdir chown -h -- ${spec} {} +` : `chown -h -- ${spec} "$t"`]);
  }

  if (input.fileMode !== undefined || input.dirMode !== undefined) {
    const f = input.fileMode === undefined ? null : chmodArg(input.fileMode, "file");
    const d = input.dirMode === undefined ? null : chmodArg(input.dirMode, "dir");
    if (rec) {
      // A mode that lets the owner in is applied on the way down (it may be what
      // makes the subtree reachable); one that locks the owner out, on the way up.
      const opens = d !== null && (Number(d[2]) & 5) === 5;
      const files = f && each("f", `chmod -- ${f}`);
      const dirs = d && (opens ? each("d", `chmod -- ${d}`, ";") : `find "$t" -xdev -depth -type d -execdir chmod -- ${d} {} \\;`);
      steps.push(["mode", (opens ? [dirs, files] : [files, dirs]).filter(Boolean).join(" && ")]);
    } else {
      steps.push(["mode", perKind(f && `chmod -- ${f} "$t"`, d && `chmod -- ${d} "$t"`, ":")]);
    }
  }

  if (input.acl) {
    const f = aclArgs(input.acl, "file", input.fileMode);
    const d = aclArgs(input.acl, "dir", input.dirMode);
    if (f || d) {
      const need = "{ command -v setfacl >/dev/null 2>&1 || { echo 'setfacl is not installed on this host (package: acl)' >&2; false; }; }";
      const run = rec
        ? [d && each("d", `setfacl -P ${d} --`), f && each("f", `setfacl -P ${f} --`)].filter(Boolean).join(" && ")
        : perKind(f && `setfacl -P ${f} -- "$t"`, d && `setfacl -P ${d} -- "$t"`, "{ echo 'Only directories can have default ACL entries' >&2; false; }");
      steps.push(["acl", `${need} && { ${run}; }`]);
    }
  }

  if (input.selinux?.restore) steps.push(["selinux", `restorecon ${rec ? "-R " : ""}-- "$t"`]);
  else if (input.selinux?.type) {
    steps.push(["selinux", `chcon -h ${rec ? "-R -P " : ""}-t ${q(must(input.selinux.type, SELINUX_TYPE_PATTERN, "SELinux type"))} -- "$t"`]);
  }

  if (input.capabilities !== undefined) {
    const cmd = input.capabilities === "" ? 'setcap -r "$t"' : `setcap ${q(must(input.capabilities, FILE_CAPABILITIES_PATTERN, "capabilities"))} "$t"`;
    steps.push(["capabilities", `if [ "$k" = file ]; then ${cmd}; else echo 'Capabilities apply to regular files only' >&2; false; fi`]);
  }

  if (input.attributes?.add.length) steps.push(["attributes", chattr(`+${flags(input.attributes.add)}`)]);
  return steps;
}

/**
 * One script for all paths. Each path runs in its own subshell, so a failure or
 * a changed directory never leaks into the next, and reports one line:
 * `R|<index>|<exit>|<base64 of its output>`.
 */
export function buildApplyScript(base: string, targets: ReadonlyArray<readonly string[]>, input: FilePermissionsUpdate): string {
  const steps = buildSteps(input);
  const body = steps.map(([name, cmd]) => `{ ${cmd}; } || exit 1\necho "@done:${name}"`).join("\n");
  const blocks = targets.map((segments, i) =>
    [
      "out=$( {",
      ...walkLines(base, segments, false),
      "change",
      "} 2>&1 )",
      `rc=$?; printf 'R|${i}|%s|%s\\n' "$rc" "$(printf '%s' "$out" | tail -c 2000 | base64 | tr -d '\\n')"`,
    ].join("\n"),
  );
  return [PRELUDE, JAIL_FUNCTIONS, `change() {\n${body}\n}`, ...blocks, "exit 0", ""].join("\n");
}

export function parseApplyOutput(stdout: string, paths: readonly string[]): FilePermissionsResult[] {
  const seen = new Map<number, { rc: number; out: string }>();
  for (const line of stdout.split("\n")) {
    const m = /^R\|(\d+)\|(\d+)\|([A-Za-z0-9+/=]*)$/.exec(line);
    if (m) seen.set(Number(m[1]), { rc: Number(m[2]), out: Buffer.from(m[3]!, "base64").toString("utf8") });
  }
  return paths.map((path, i) => {
    const r = seen.get(i);
    if (!r) return { path, ok: false, applied: [], error: "The host reported no result for this path" };
    const lines = r.out.split("\n");
    const applied = lines.filter((l) => l.startsWith("@done:")).map((l) => l.slice(6));
    if (r.rc === 0) return { path, ok: true, applied };
    const reason = jailRefusal(r.out);
    const detail = lines.filter((l) => l && !l.startsWith("@done:")).slice(-3).join("; ");
    return { path, ok: false, applied, error: reason ? JAIL_MESSAGES[reason] : detail.slice(0, 500) || `exit code ${r.rc}` };
  });
}

// ── Effective access ───────────────────────────────────────────────────────

/**
 * Ask the kernel, as that user, instead of re-implementing its rules: modes,
 * ACLs, supplementary groups and read-only mounts all count. Runs as root.
 */
export function buildAccessCheckScript(username: string, absPath: string): string {
  const user = q(must(username, POSIX_PRINCIPAL_PATTERN, "username"));
  const parents: string[] = ["/"];
  const parts = absPath.split("/").filter(Boolean);
  for (let i = 1; i < parts.length; i++) parents.push(`/${parts.slice(0, i).join("/")}`);
  const probe = [
    "cd /",
    ...parents.map((p, i) => `[ -x ${q(p)} ] || { echo "B|${i}"; exit 0; }`),
    `p=${q(absPath)}`,
    '[ -r "$p" ] && echo "P|r"; [ -w "$p" ] && echo "P|w"; [ -x "$p" ] && echo "P|x"; exit 0',
  ].join("\n");
  return [
    PRELUDE,
    `id ${user} >/dev/null 2>&1 || { echo "No such user on this host" >&2; exit 1; }`,
    `[ -e ${q(absPath)} ] && echo "E|1"`,
    `if command -v runuser >/dev/null 2>&1; then runuser -u ${user} -- /bin/sh -c ${q(probe)}`,
    `else su -s /bin/sh -c ${q(probe)} ${user}; fi`,
    "",
  ].join("\n");
}

export function parseAccessCheck(stdout: string, username: string, absPath: string): AccessCheckResult {
  const lines = new Set(stdout.split("\n"));
  const blocked = /^B\|(\d+)$/m.exec(stdout);
  const parts = absPath.split("/").filter(Boolean);
  return {
    username,
    path: absPath,
    exists: lines.has("E|1"),
    read: lines.has("P|r"),
    write: lines.has("P|w"),
    execute: lines.has("P|x"),
    blockedAt: blocked ? `/${parts.slice(0, Number(blocked[1])).join("/")}` : null,
  };
}
