import { z } from "zod";

/**
 * Linux access control: file modes, ownership, POSIX ACLs, file attributes,
 * SELinux labels, file capabilities, groups and password ageing.
 *
 * Every string here ends up in a shell script on a managed host, frequently as
 * root, so each one is pinned to a conservative format. The script builders in
 * apps/api re-check the same patterns at the point of interpolation.
 */

/** A user or group: a local name, a numeric id, or a directory name such as alice@corp. */
export const POSIX_PRINCIPAL_PATTERN = /^[A-Za-z0-9_.][A-Za-z0-9_.@+-]*\$?$/;
/**
 * The qualifier of an ACL entry. Same as a principal, plus the `\040`-style
 * octal escapes getfacl prints (and setfacl reads back) for spaces and backslashes.
 */
export const ACL_QUALIFIER_PATTERN = /^(?:[A-Za-z0-9_.]|\\[0-7]{3})(?:[A-Za-z0-9_.@+-]|\\[0-7]{3})*\$?$/;
/** Three or four octal digits; the optional first digit is setuid/setgid/sticky. */
export const OCTAL_MODE_PATTERN = /^[0-7]{3,4}$/;
export const ACL_PERMS_PATTERN = /^[r-][w-][xX-]$/;
export const SELINUX_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
/** e.g. `cap_net_bind_service=+ep` or `cap_net_raw,cap_net_admin=eip`. */
export const FILE_CAPABILITIES_PATTERN = /^cap_[a-z_]+(?:,cap_[a-z_]+)*(?:=|\+|=\+)[eip]{1,3}$/;

const Principal = z.string().trim().min(1).max(64).regex(POSIX_PRINCIPAL_PATTERN, "Invalid user or group name");
const Mode = z.string().regex(OCTAL_MODE_PATTERN, "Mode must be 3 or 4 octal digits, e.g. 0750");

export const AclEntry = z.object({
  /** `default` entries exist only on directories and are inherited by new children. */
  scope: z.enum(["access", "default"]),
  tag: z.enum(["user", "group", "mask", "other"]),
  /** null = the owning user / owning group / mask / other. */
  qualifier: z.string().max(128).regex(ACL_QUALIFIER_PATTERN, "Invalid ACL user or group").nullable(),
  /** `rwx` with dashes; a capital X means "execute only on directories and already-executable files". */
  perms: z.string().regex(ACL_PERMS_PATTERN, "ACL permissions look like rwx, r-x or rwX"),
});
export type AclEntry = z.infer<typeof AclEntry>;

const aclTagShape = (e: { tag: string; qualifier: string | null }) =>
  e.qualifier === null || e.tag === "user" || e.tag === "group";

export const AclModifyEntry = AclEntry.refine(aclTagShape, "mask and other entries take no name").refine(
  (e) => e.scope === "default" || e.qualifier !== null || e.tag === "mask",
  "The owner, group and other access entries are the file mode; change the mode instead",
);

export const AclRemoveEntry = z.object({
  scope: z.enum(["access", "default"]),
  tag: z.enum(["user", "group"]),
  qualifier: z.string().max(128).regex(ACL_QUALIFIER_PATTERN, "Invalid ACL user or group"),
});
export type AclRemoveEntry = z.infer<typeof AclRemoveEntry>;

export const FILE_ATTRIBUTE_FLAGS = ["i", "a", "d", "A"] as const;
const AttributeFlag = z.enum(FILE_ATTRIBUTE_FLAGS);

export const FilePermissionsUpdate = z
  .object({
    paths: z.array(z.string().max(4096)).min(1).max(50),
    recursive: z.boolean().default(false),
    /** Run through sudo instead of as the server's SSH user. Needs server:sudo. */
    asRoot: z.boolean().default(false),
    owner: Principal.optional(),
    group: Principal.optional(),
    /** Files and directories get separate modes so a recursive change never makes data files executable. */
    fileMode: Mode.optional(),
    dirMode: Mode.optional(),
    acl: z
      .object({
        /** `all` removes every extended entry; `default` removes only the inherited defaults. */
        clear: z.enum(["all", "default"]).optional(),
        modify: z.array(AclModifyEntry).max(64).default([]),
        remove: z.array(AclRemoveEntry).max(64).default([]),
      })
      .optional(),
    attributes: z
      .object({ add: z.array(AttributeFlag).max(4).default([]), remove: z.array(AttributeFlag).max(4).default([]) })
      .refine((a) => !a.add.some((f) => a.remove.includes(f)), "An attribute cannot be both added and removed")
      .optional(),
    selinux: z
      .object({
        /** Reset to the policy's default label (restorecon). */
        restore: z.boolean().default(false),
        /** Set the type part of the label (chcon -t). */
        type: z.string().regex(SELINUX_TYPE_PATTERN, "Invalid SELinux type").optional(),
      })
      .refine((s) => !(s.restore && s.type), "Choose either restore or a type")
      .optional(),
    /** File capabilities; "" removes them. Regular files only, never recursive. */
    capabilities: z.string().max(256).regex(new RegExp(`^$|${FILE_CAPABILITIES_PATTERN.source}`), "Invalid capabilities").optional(),
  })
  .refine(
    (v) =>
      v.owner !== undefined ||
      v.group !== undefined ||
      v.fileMode !== undefined ||
      v.dirMode !== undefined ||
      (v.acl !== undefined && (v.acl.clear !== undefined || v.acl.modify.length + v.acl.remove.length > 0)) ||
      (v.attributes !== undefined && v.attributes.add.length + v.attributes.remove.length > 0) ||
      (v.selinux !== undefined && (v.selinux.restore || v.selinux.type !== undefined)) ||
      v.capabilities !== undefined,
    "No permission change requested",
  )
  .refine((v) => !(v.recursive && v.capabilities !== undefined), "Capabilities cannot be set recursively");
export type FilePermissionsUpdate = z.infer<typeof FilePermissionsUpdate>;
export type FilePermissionsUpdateInput = z.input<typeof FilePermissionsUpdate>;

/** One directory on the way to a target: a missing `x` here blocks access whatever the target allows. */
export interface PermissionChainLink {
  /** Root-relative; "" is the file root itself. */
  path: string;
  mode: string;
  owner: string | null;
  group: string | null;
}

export interface FilePermissions {
  path: string;
  kind: "file" | "dir";
  backend: "ssh" | "local";
  /** Four octal digits. */
  mode: string;
  uid: number;
  gid: number;
  owner: string | null;
  group: string | null;
  links: number;
  chain: PermissionChainLink[];
  acl: { supported: boolean; entries: AclEntry[] };
  /** lsattr flags; null when the filesystem or host cannot report them. */
  attributes: string[] | null;
  selinux: { enforcing: string; context: string } | null;
  capabilities: string | null;
  /** The account the host commands ran as. */
  ranAs: string | null;
}

export interface FilePermissionsResult {
  path: string;
  ok: boolean;
  /** Steps that completed, in order. Steps before a failure are NOT rolled back. */
  applied: string[];
  error?: string;
}

export const AccessCheckInput = z.object({
  username: Principal,
  path: z.string().max(4096),
});
export type AccessCheckInput = z.infer<typeof AccessCheckInput>;

export interface AccessCheckResult {
  username: string;
  path: string;
  exists: boolean;
  read: boolean;
  write: boolean;
  execute: boolean;
  /** First parent directory the user cannot traverse, if any. */
  blockedAt: string | null;
}

/** Absolute host path: no control characters, no `.`/`..` segments, no doubled slashes. */
export const HostPath = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^\/[^\u0000-\u001f\u007f]*$/, "An absolute path is required")
  .refine((p) => p === "/" || p.slice(1).split("/").every((s) => s !== "" && s !== "." && s !== ".."), "Path must not contain //, . or .. segments");

export const HostAccessCheckInput = z.object({ username: Principal, path: HostPath });
export const PermissionAuditInput = z.object({ path: HostPath.default("/") });

export type PermissionFindingKind = "setuid" | "setgid" | "world_writable_file" | "world_writable_dir" | "unowned" | "capability";
export interface PermissionFinding {
  kind: PermissionFindingKind;
  path: string;
  mode: string | null;
  owner: string | null;
  group: string | null;
  detail: string | null;
}
export interface SensitiveFileCheck {
  path: string;
  mode: string;
  owner: string;
  group: string;
  ok: boolean;
  expected: string;
}
export interface PermissionAuditResult {
  path: string;
  findings: PermissionFinding[];
  /** Totals per kind; larger than the listed findings when the list was capped. */
  counts: Record<PermissionFindingKind, number>;
  sensitive: SensitiveFileCheck[];
  excluded: string[];
}

// ── Groups, password ageing, login policy ──────────────────────────────────

const GroupName = z.string().trim().min(1).max(32).regex(/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/, "Invalid Linux group name");
const MemberName = z.string().trim().min(1).max(32).regex(/^[a-zA-Z0-9_.][a-zA-Z0-9_.-]*[$]?$/, "Invalid Linux username format");

export interface OsGroupInfo {
  name: string;
  gid: number;
  /** Supplementary members (/etc/group). */
  members: string[];
  /** Accounts whose primary group this is; they cannot be removed from it here. */
  primaryMembers: string[];
  isSystemGroup: boolean;
  /** Members are root-equivalent on this host. */
  privileged: boolean;
}

export const CreateOsGroupInput = z.object({
  name: GroupName,
  gid: z.number().int().positive().max(4_294_967_294).optional(),
  isSystemGroup: z.boolean().default(false),
});
export type CreateOsGroupInput = z.infer<typeof CreateOsGroupInput>;

export const UpdateOsGroupInput = z
  .object({
    addMembers: z.array(MemberName).max(100).default([]),
    removeMembers: z.array(MemberName).max(100).default([]),
    newName: GroupName.optional(),
  })
  .refine((v) => v.addMembers.length + v.removeMembers.length > 0 || v.newName !== undefined, "No change requested");
export type UpdateOsGroupInput = z.infer<typeof UpdateOsGroupInput>;

export interface PasswordAging {
  username: string;
  password: "set" | "locked" | "none";
  /** YYYY-MM-DD; null = never / not recorded. */
  lastChanged: string | null;
  mustChange: boolean;
  minDays: number | null;
  maxDays: number | null;
  warnDays: number | null;
  inactiveDays: number | null;
  expiresOn: string | null;
}

/** Day counts follow chage: -1 switches the limit off. */
const AgingDays = z.number().int().min(-1).max(99_999);
export const PasswordAgingInput = z
  .object({
    minDays: AgingDays.optional(),
    maxDays: AgingDays.optional(),
    warnDays: AgingDays.optional(),
    inactiveDays: AgingDays.optional(),
    /** YYYY-MM-DD, or "" for no expiry. */
    expiresOn: z.string().regex(/^$|^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/, "Use YYYY-MM-DD").optional(),
    forceChange: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined && x !== false), "No change requested");
export type PasswordAgingInput = z.infer<typeof PasswordAgingInput>;

export interface LoginPolicy {
  /** Selected /etc/login.defs values. */
  loginDefs: Record<string, string>;
  /** Selected effective sshd settings (sshd -T); empty when they could not be read. */
  sshd: Record<string, string>;
}
