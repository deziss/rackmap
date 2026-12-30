import { describe, expect, it } from "vitest";
import { FilePermissionsUpdate, type AclEntry, type FilePermissions } from "@inv/shared";
import { buildUpdate, draftFrom, effectivePerms, rebaseDraft, setsSpecialFileBits, symbolicMode, toggleAclPerm, toggleBit } from "../permissions-core";

const acl = (tag: AclEntry["tag"], qualifier: string | null, perms: string, scope: AclEntry["scope"] = "access"): AclEntry => ({ scope, tag, qualifier, perms });
const dir: FilePermissions = {
  path: "app", kind: "dir", backend: "ssh", mode: "0750", uid: 0, gid: 33, owner: "root", group: "www-data", links: 2, chain: [],
  acl: { supported: true, entries: [acl("user", null, "rwx"), acl("user", "alice", "rwx"), acl("group", null, "r-x"), acl("mask", null, "r-x"), acl("other", null, "---")] },
  attributes: ["e", "i"], selinux: null, capabilities: null, ranAs: "root",
};
const build = (change: Partial<ReturnType<typeof draftFrom>>, original: FilePermissions | null = dir) =>
  buildUpdate(["app"], original, { ...draftFrom(original, false), ...change });

describe("modes", () => {
  it("renders like ls", () => {
    expect(symbolicMode("0755")).toBe("rwxr-xr-x");
    expect(symbolicMode("4755")).toBe("rwsr-xr-x");
    expect(symbolicMode("2640")).toBe("rw-r-S---");
    expect(symbolicMode("1777")).toBe("rwxrwxrwt");
    expect(symbolicMode("9")).toBe("");
  });
  it("toggles single bits", () => {
    expect(toggleBit("0640", 0o004)).toBe("0644");
    expect(toggleBit("0644", 0o004)).toBe("0640");
    expect(toggleBit("", 0o400)).toBe("0400");
  });
});

describe("ACL", () => {
  it("toggles and caps by the mask", () => {
    expect(toggleAclPerm("r-x", 1)).toBe("rwx");
    expect(toggleAclPerm("rwx", 0)).toBe("-wx");
    const before = dir.acl.entries;
    const draft = draftFrom(dir, false).acl;
    expect(effectivePerms(draft[0]!, draft, before)).toBe("r-x");
    expect(effectivePerms(before[0]!, draft, before)).toBe("rwx");
  });
  it("previews a mode sent along: the mask alone, or the group's rights when the ACL changes too", () => {
    const before = dir.acl.entries;
    const same = draftFrom(dir, false).acl;
    expect(same.map((e) => effectivePerms(e, same, before, "0700"))).toEqual(["---", "---"]);
    const only = [acl("mask", null, "r-x"), acl("user", "bob", "r--")];
    expect(only.map((e) => effectivePerms(e, only, before, "2700"))).toEqual(["r--", "r--"]);
    expect(only.map((e) => effectivePerms(e, only, before, "0730"))).toEqual(["rwx", "r--"]);
  });
  it("previews the mask setfacl recalculates, unless the mask itself was edited", () => {
    const before = dir.acl.entries;
    const bob = acl("user", "bob", "-w-");
    const added = [...draftFrom(dir, false).acl, bob];
    expect(effectivePerms(bob, added, before)).toBe("-w-");
    expect(effectivePerms(added[0]!, added, before)).toBe("rwx");
    expect(effectivePerms(added.find((e) => e.tag === "mask")!, added, before)).toBe("rwx");
    const capped = [acl("user", "alice", "rwx"), acl("mask", null, "r--"), bob];
    expect(effectivePerms(bob, capped, before)).toBe("---");
    // Removing alice leaves only the owning group (r-x) under the mask.
    const removed = [acl("mask", null, "r-x")];
    expect(effectivePerms(removed[0]!, removed, before)).toBe("r-x");
    // A change to the default ACL does not touch the access mask.
    const other = [...draftFrom(dir, false).acl, acl("user", "bob", "rwx", "default")];
    expect(effectivePerms(other[0]!, other, before)).toBe("r-x");
  });
});

describe("rebaseDraft", () => {
  const asUser: FilePermissions = { ...dir, attributes: null, ranAs: "ops" };
  it("fills an untouched form", () => expect(rebaseDraft(draftFrom(null, false), null, dir, false)).toEqual(draftFrom(dir, false)));
  it("keeps edits and follows new values elsewhere", () => {
    const d = { ...draftFrom(asUser, false), dirMode: "2700", owner: "ops", recursive: true, attributes: ["a"], acl: [acl("mask", null, "r-x"), acl("user", "bob", "r--")] };
    const next = { ...dir, group: "devs", acl: { supported: true, entries: [...dir.acl.entries, acl("group", "qa", "r--")] } };
    const r = rebaseDraft(d, asUser, next, true);
    expect(r).toMatchObject({ asRoot: true, dirMode: "2700", owner: "ops", group: "devs", recursive: true, attributes: ["i", "a"] });
    expect(r.acl).toEqual([acl("mask", null, "r-x"), acl("group", "qa", "r--"), acl("user", "bob", "r--")]);
  });
  it("keeps a removed attribute removed", () => {
    expect(rebaseDraft({ ...draftFrom(dir, true), attributes: [] }, dir, { ...dir }, true).attributes).toEqual([]);
  });
  it("leaves nothing to send once the edits were applied", () => {
    const applied = { ...dir, mode: "0700" };
    expect(buildUpdate(["app"], applied, rebaseDraft({ ...draftFrom(dir, false), dirMode: "0700" }, dir, applied, false))).toBeNull();
  });
});

it("flags special bits on files only", () => {
  expect(setsSpecialFileBits({ paths: ["a"], fileMode: "4750" })).toBe(true);
  expect(setsSpecialFileBits({ paths: ["a"], fileMode: "0750" })).toBe(false);
  expect(setsSpecialFileBits({ paths: ["a"], dirMode: "2750" })).toBe(false);
});

describe("buildUpdate", () => {
  it("sends nothing for an untouched form", () => expect(build({})).toBeNull());
  it("does not spread current values just because recursion is on", () => expect(build({ recursive: true })).toBeNull());
  it("spreads them when asked to", () => {
    expect(build({ recursive: true, applyAll: { mode: true, owner: true, acl: true } })).toMatchObject({
      recursive: true, dirMode: "0750", owner: "root", group: "www-data", acl: { modify: [acl("user", "alice", "rwx")], remove: [] },
    });
  });
  it("sends only the field that changed", () => {
    expect(build({ group: "devs" })).toEqual({ paths: ["app"], recursive: false, asRoot: false, group: "devs" });
  });
  it("splits ACL edits into modify and remove, leaving the mask alone", () => {
    expect(build({ acl: [acl("mask", null, "r-x"), acl("group", "devs", "rwx", "default")] })!.acl).toEqual({
      modify: [acl("group", "devs", "rwx", "default")],
      remove: [{ scope: "access", tag: "user", qualifier: "alice" }],
    });
  });
  it("clears first when everything was removed", () => {
    expect(build({ aclCleared: true, acl: [acl("user", "alice", "rwx")] })!.acl).toEqual({ clear: "all", modify: [acl("user", "alice", "rwx")], remove: [] });
  });
  it("diffs attributes and ignores the filesystem's own flags", () => {
    expect(build({ attributes: ["a"] })!.attributes).toEqual({ add: ["a"], remove: ["i"] });
  });
  it("only produces requests the API schema accepts", () => {
    for (const u of [build({ dirMode: "755" }), build({ aclCleared: true, acl: [] }), build({ fileMode: "0644", dirMode: "0755" }, null), build({ selinuxRestore: true })]) {
      expect(FilePermissionsUpdate.safeParse(u).success, JSON.stringify(u)).toBe(true);
    }
  });
});
