import type { AclEntry, FilePermissions, FilePermissionsUpdateInput } from "@inv/shared";

/**
 * Decisions behind the permissions dialog, kept pure so they are tested without
 * a DOM: octal/bit conversion, and turning an edited form into the smallest
 * request that expresses what the operator changed.
 */

export const PERM_BITS = [
  { who: "owner", bits: [0o400, 0o200, 0o100] },
  { who: "group", bits: [0o040, 0o020, 0o010] },
  { who: "other", bits: [0o004, 0o002, 0o001] },
] as const;
export const SPECIAL_BITS = [
  { key: "setuid", bit: 0o4000 },
  { key: "setgid", bit: 0o2000 },
  { key: "sticky", bit: 0o1000 },
] as const;

export const isOctal = (s: string): boolean => /^[0-7]{3,4}$/.test(s);
export const toOctal = (n: number): string => n.toString(8).padStart(4, "0");
export const toggleBit = (mode: string, bit: number): string => toOctal((isOctal(mode) ? parseInt(mode, 8) : 0) ^ bit);
export const hasBit = (mode: string, bit: number): boolean => isOctal(mode) && (parseInt(mode, 8) & bit) !== 0;

/** "0755" → "rwxr-xr-x", with s/t in the execute slots like ls. */
export function symbolicMode(mode: string): string {
  if (!isOctal(mode)) return "";
  const n = parseInt(mode, 8);
  const slot = (x: number, special: number, ch: string) =>
    n & special ? (n & x ? ch : ch.toUpperCase()) : n & x ? "x" : "-";
  const rw = (r: number, w: number) => (n & r ? "r" : "-") + (n & w ? "w" : "-");
  return (
    rw(0o400, 0o200) + slot(0o100, 0o4000, "s") +
    rw(0o040, 0o020) + slot(0o010, 0o2000, "s") +
    rw(0o004, 0o002) + slot(0o001, 0o1000, "t")
  );
}

export const aclKey = (e: Pick<AclEntry, "scope" | "tag" | "qualifier">): string => `${e.scope}:${e.tag}:${e.qualifier ?? ""}`;

/** The owner/group/other access entries repeat the mode, which has its own editor. */
export const isModeEntry = (e: AclEntry): boolean => e.scope === "access" && e.qualifier === null && e.tag !== "mask";
export const editableAcl = (entries: readonly AclEntry[]): AclEntry[] => entries.filter((e) => !isModeEntry(e));

export function toggleAclPerm(perms: string, index: 0 | 1 | 2): string {
  const chars = [...perms];
  chars[index] = chars[index] === "-" ? "rwx"[index]! : "-";
  return chars.join("");
}

/** Entries capped by the mask: every named one and the owning group. */
const isMasked = (e: AclEntry): boolean => e.tag === "group" || (e.tag === "user" && e.qualifier !== null);

/**
 * What the entry will really grant once applied. The mask caps named entries and
 * the owning group, but setfacl recalculates it as their union whenever another
 * entry of the same scope changes and the mask itself was not edited.
 * `newMode` is the mode sent along, if any: its group digit becomes the mask, or
 * the owning group's rights when the ACL changes too.
 */
export function effectivePerms(e: AclEntry, draft: readonly AclEntry[], before: readonly AclEntry[], newMode?: string): string {
  if (e.tag !== "mask" && !isMasked(e)) return e.perms;
  const inScope = (list: readonly AclEntry[]) => list.filter((x) => x.scope === e.scope);
  const was = new Map(inScope(before).map((x) => [aclKey(x), x.perms]));
  // The access group:: entry is not in the draft; it still counts towards the union.
  const group = e.scope === "access" && newMode && isOctal(newMode) ? symbolicMode(newMode.slice(-3)).slice(3, 6) : null;
  const now = [...inScope(draft), ...inScope(before).filter(isModeEntry).map((x) => (group && x.tag === "group" ? { ...x, perms: group } : x))];
  const mask = now.find((x) => x.tag === "mask");
  if (!mask) return e.perms;
  const others = inScope(draft).filter((x) => x.tag !== "mask");
  const changed = others.some((x) => was.get(aclKey(x)) !== x.perms) || others.length !== inScope(before).filter((x) => x.tag !== "mask" && !isModeEntry(x)).length;
  const maskEdited = was.get(aclKey(mask)) !== mask.perms;
  const cap =
    changed && !maskEdited
      ? [0, 1, 2].map((i) => (now.some((x) => isMasked(x) && x.perms[i] !== "-") ? "rwx"[i]! : "-"))
      : [...(maskEdited ? mask.perms : (group ?? mask.perms))];
  return e.tag === "mask" ? cap.join("") : [...e.perms].map((ch, i) => (cap[i] === "-" ? "-" : ch)).join("");
}

export interface PermissionsDraft {
  asRoot: boolean;
  recursive: boolean;
  fileMode: string;
  dirMode: string;
  owner: string;
  group: string;
  acl: AclEntry[];
  /** Drop every existing entry first; `acl` then holds only what is added back. */
  aclCleared: boolean;
  attributes: string[];
  selinuxRestore: boolean;
  selinuxType: string;
  capabilities: string;
  /**
   * Send these sections even where they equal the item's current values. Only
   * offered when a change reaches more than the inspected item, whose current
   * values say nothing about the others.
   */
  applyAll: { mode: boolean; owner: boolean; acl: boolean };
}

export function draftFrom(p: FilePermissions | null, asRoot: boolean): PermissionsDraft {
  return {
    asRoot,
    recursive: false,
    fileMode: p?.kind === "file" ? p.mode : "",
    dirMode: p?.kind === "dir" ? p.mode : "",
    owner: p?.owner ?? (p ? String(p.uid) : ""),
    group: p?.group ?? (p ? String(p.gid) : ""),
    acl: p ? editableAcl(p.acl.entries) : [],
    aclCleared: false,
    attributes: (p?.attributes ?? []).filter((f) => f === "i" || f === "a"),
    selinuxRestore: false,
    selinuxType: "",
    capabilities: p?.capabilities ?? "",
    applyAll: { mode: false, owner: false, acl: false },
  };
}

/**
 * Carry unsaved edits over to a fresh inspection of the same item (after turning
 * root on, or after a partly failed save): what was edited stays, the rest
 * follows the new values.
 */
export function rebaseDraft(d: PermissionsDraft, from: FilePermissions | null, to: FilePermissions, asRoot: boolean): PermissionsDraft {
  const before = draftFrom(from, asRoot);
  const next = draftFrom(to, asRoot);
  const pick = <K extends "fileMode" | "dirMode" | "owner" | "group" | "capabilities">(k: K) => (d[k] === before[k] ? next[k] : d[k]);
  const had = new Map(before.acl.map((e) => [aclKey(e), e.perms]));
  const edited = d.acl.filter((e) => had.get(aclKey(e)) !== e.perms);
  const editedKeys = new Set(edited.map(aclKey));
  const kept = new Set(d.acl.map(aclKey));
  const removed = new Set([...had.keys()].filter((k) => !kept.has(k)));
  const nextKeys = new Set(next.acl.map(aclKey));
  const byKey = new Map(edited.map((e) => [aclKey(e), e]));
  return {
    ...d,
    asRoot,
    fileMode: pick("fileMode"),
    dirMode: pick("dirMode"),
    owner: pick("owner"),
    group: pick("group"),
    capabilities: pick("capabilities"),
    acl: d.aclCleared
      ? d.acl
      : [
          ...next.acl.filter((e) => !removed.has(aclKey(e))).map((e) => (editedKeys.has(aclKey(e)) ? byKey.get(aclKey(e))! : e)),
          ...edited.filter((e) => !nextKeys.has(aclKey(e))),
        ],
    attributes: [
      ...next.attributes.filter((f) => d.attributes.includes(f) || !before.attributes.includes(f)),
      ...d.attributes.filter((f) => !before.attributes.includes(f) && !next.attributes.includes(f)),
    ],
  };
}

const same4 = (a: string, b: string) => a.padStart(4, "0") === b.padStart(4, "0");

/** The request for what changed, or null when nothing did. `original` is null for a multi-selection. */
export function buildUpdate(paths: string[], original: FilePermissions | null, d: PermissionsDraft): FilePermissionsUpdateInput | null {
  const before = draftFrom(original, d.asRoot);
  const wide = d.recursive || original === null;
  const all = { mode: wide && d.applyAll.mode, owner: wide && d.applyAll.owner, acl: wide && d.applyAll.acl };
  const out: FilePermissionsUpdateInput = { paths, recursive: d.recursive, asRoot: d.asRoot };

  if (isOctal(d.fileMode) && (all.mode || !same4(d.fileMode, before.fileMode))) out.fileMode = d.fileMode;
  if (isOctal(d.dirMode) && (all.mode || !same4(d.dirMode, before.dirMode))) out.dirMode = d.dirMode;
  if (d.owner.trim() && (all.owner || d.owner.trim() !== before.owner)) out.owner = d.owner.trim();
  if (d.group.trim() && (all.owner || d.group.trim() !== before.group)) out.group = d.group.trim();

  const had = new Map(d.aclCleared ? [] : before.acl.map((e) => [aclKey(e), e.perms]));
  const kept = new Set(d.acl.map(aclKey));
  // An untouched mask stays out of the request so setfacl recalculates it.
  const modify = d.acl.filter((e) => (all.acl && e.tag !== "mask") || had.get(aclKey(e)) !== e.perms);
  const remove = d.aclCleared
    ? []
    : before.acl.flatMap((e) =>
        e.qualifier !== null && (e.tag === "user" || e.tag === "group") && !kept.has(aclKey(e))
          ? [{ scope: e.scope, tag: e.tag, qualifier: e.qualifier }]
          : [],
      );
  if (d.aclCleared || modify.length || remove.length) out.acl = { ...(d.aclCleared ? { clear: "all" as const } : {}), modify, remove };

  const add = d.attributes.filter((f) => !before.attributes.includes(f)) as Array<"i" | "a">;
  const drop = before.attributes.filter((f) => !d.attributes.includes(f)) as Array<"i" | "a">;
  if (add.length || drop.length) out.attributes = { add, remove: drop };

  if (d.selinuxRestore) out.selinux = { restore: true };
  else if (d.selinuxType.trim()) out.selinux = { type: d.selinuxType.trim() };
  if (!d.recursive && d.capabilities.trim() !== before.capabilities) out.capabilities = d.capabilities.trim();

  return Object.keys(out).length > 3 ? out : null;
}

/** Changes that only root can usually make on the host. */
export function needsRoot(u: FilePermissionsUpdateInput): boolean {
  return u.owner !== undefined || u.group !== undefined || !!u.attributes || !!u.selinux || u.capabilities !== undefined;
}

/** Setuid, setgid or sticky on files is reserved for administrators; on folders it is not. */
export const setsSpecialFileBits = (u: FilePermissionsUpdateInput): boolean => /^[1-7][0-7]{3}$/.test(u.fileMode ?? "");
