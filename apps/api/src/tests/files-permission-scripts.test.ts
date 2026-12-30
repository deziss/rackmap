import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FilePermissionsUpdate, type FilePermissionsUpdateInput } from "@inv/shared";
import {
  buildAccessCheckScript,
  buildApplyScript,
  buildInspectScript,
  jailRefusal,
  parseAccessCheck,
  parseAclLine,
  parseApplyOutput,
  parseInspectOutput,
} from "../services/files/permission-scripts.js";
import { needsSudoPermission } from "../services/files/permissions.service.js";
import { namesFromLongname } from "../lib/files/mappers.js";

/**
 * The scripts are executed for real, by /bin/sh, on a throwaway tree: quoting
 * and jail bugs live in the shell, where a string comparison cannot see them.
 */

const has = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
const HAS_ACL = has("setfacl") && has("getfacl");
let base: string;
let outside: string;

const sh = (script: string) => spawnSync("/bin/sh", ["-s"], { input: script, encoding: "utf8" });
const mode = (rel: string) => (fs.statSync(path.join(base, rel)).mode & 0o7777).toString(8).padStart(4, "0");
const input = (v: Partial<FilePermissionsUpdateInput>) => FilePermissionsUpdate.parse({ paths: ["x"], ...v });
function apply(rels: string[], v: Partial<FilePermissionsUpdateInput>) {
  const r = sh(buildApplyScript(base, rels.map((p) => (p === "" ? [] : p.split("/"))), input({ paths: rels, ...v })));
  expect(r.status, r.stderr).toBe(0);
  return parseApplyOutput(r.stdout, rels);
}
function inspect(rel: string) {
  const r = sh(buildInspectScript(base, rel === "" ? [] : rel.split("/")));
  expect(r.status, r.stderr).toBe(0);
  return parseInspectOutput(r.stdout, rel);
}

beforeAll(() => {
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-perm-out-")));
});
beforeEach(() => {
  if (base) fs.rmSync(base, { recursive: true, force: true });
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-perm-")));
  fs.mkdirSync(path.join(base, "d/sub"), { recursive: true });
  for (const d of ["d", "d/sub"]) fs.chmodSync(path.join(base, d), 0o755); // independent of the umask
  for (const f of ["d/f.txt", "d/sub/g.txt", "it's $(touch pwned) `x`.txt"]) fs.writeFileSync(path.join(base, f), "x", { mode: 0o644 });
  fs.writeFileSync(path.join(outside, "secret"), "x");
  fs.chmodSync(path.join(outside, "secret"), 0o600);
  fs.symlinkSync(path.join(outside, "secret"), path.join(base, "d/link"));
  fs.symlinkSync(outside, path.join(base, "dirlink"));
});
afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("inspect", () => {
  it("reports mode, ids and the parent chain", () => {
    fs.chmodSync(path.join(base, "d"), 0o750);
    const p = inspect("d/f.txt");
    expect(p).toMatchObject({ kind: "file", mode: "0644", uid: process.getuid!(), gid: process.getgid!(), links: 1 });
    expect(p.chain.map((c) => [c.path, c.mode])).toEqual([["", "0700"], ["d", "0750"]]);
  });

  it("handles the root itself and hostile names", () => {
    expect(inspect("")).toMatchObject({ kind: "dir", mode: "0700", chain: [] });
    expect(inspect("it's $(touch pwned) `x`.txt").kind).toBe("file");
    expect(fs.existsSync(path.join(base, "pwned"))).toBe(false);
  });

  it("refuses symlinks at every position, and missing paths", () => {
    const refusal = (rel: string) => {
      const r = sh(buildInspectScript(base, rel.split("/")));
      expect(r.status).not.toBe(0);
      return jailRefusal(r.stderr);
    };
    expect(refusal("d/link")).toBe("symlink");
    expect(refusal("dirlink/secret")).toBe("symlink");
    expect(refusal("nope")).toBe("notfound");
    expect(refusal("nope/x")).toBe("notfound");
  });

  it("refuses a base that is itself a link", () => {
    expect(jailRefusal(sh(buildInspectScript(path.join(base, "dirlink"), ["secret"])).stderr)).toBe("base");
  });
});

describe("apply", () => {
  it("sets file and directory modes separately", () => {
    expect(apply(["d", "d/f.txt"], { fileMode: "640", dirMode: "0750" }).every((r) => r.ok)).toBe(true);
    expect([mode("d"), mode("d/f.txt"), mode("d/sub")]).toEqual(["0750", "0640", "0755"]);
  });

  it("clears setgid on a directory when the mode says so", () => {
    apply(["d"], { dirMode: "2775" });
    expect(mode("d")).toBe("2775");
    apply(["d"], { dirMode: "0755" });
    expect(mode("d")).toBe("0755");
  });

  it("recurses without following links out of the root", () => {
    const [r] = apply(["d"], { recursive: true, fileMode: "0600", dirMode: "0700" });
    expect(r).toEqual({ path: "d", ok: true, applied: ["mode"] });
    expect([mode("d"), mode("d/sub"), mode("d/sub/g.txt")]).toEqual(["0700", "0700", "0600"]);
    fs.chmodSync(path.join(outside, "secret"), 0o644);
    apply([""], { recursive: true, fileMode: "0600" });
    expect((fs.statSync(path.join(outside, "secret")).mode & 0o777).toString(8)).toBe("644");
  });

  it("can open up a locked subtree and lock it again", () => {
    apply(["d"], { recursive: true, dirMode: "0000" });
    expect(apply(["d"], { recursive: true, dirMode: "0755" })[0]!.ok).toBe(true);
    expect(mode("d/sub")).toBe("0755");
  });

  it("reports each path on its own and names completed steps", () => {
    const results = apply(["d/link", "d/f.txt", "missing"], { fileMode: "0600" });
    expect(results.map((r) => r.ok)).toEqual([false, true, false]);
    expect(results[0]!.error).toMatch(/symbolic links/i);
    expect(results[1]!.applied).toEqual(["mode"]);
    expect(mode("d/f.txt")).toBe("0600");
  });

  it.runIf(process.getuid!() !== 0)("surfaces the host's own error", () => {
    const [r] = apply(["d/f.txt"], { owner: "root" });
    expect(r).toMatchObject({ ok: false, applied: [] });
    expect(r!.error).toMatch(/not permitted/i);
  });

  it.runIf(HAS_ACL)("adds, changes, inherits and removes ACL entries", () => {
    const u = (scope: "access" | "default", perms: string) => ({ scope, tag: "user" as const, qualifier: "daemon", perms });
    const [r] = apply(["d"], { recursive: true, acl: { modify: [u("access", "rwX"), u("default", "r-x")] } });
    expect(r, r!.error).toMatchObject({ ok: true, applied: ["acl"] });
    expect(inspect("d").acl.entries).toEqual(expect.arrayContaining([u("access", "rwx"), u("default", "r-x")]));
    expect(inspect("d/sub/g.txt").acl.entries).toContainEqual(u("access", "rw-"));

    apply(["d"], { recursive: true, acl: { clear: "default" } });
    expect(inspect("d/sub").acl.entries.some((e) => e.scope === "default")).toBe(false);
    apply(["d/f.txt"], { acl: { remove: [{ scope: "access", tag: "user", qualifier: "daemon" }] } });
    expect(inspect("d/f.txt").acl.entries.some((e) => e.qualifier === "daemon")).toBe(false);
    apply(["d"], { acl: { clear: "all" } });
    expect(inspect("d").acl.entries).toHaveLength(3);
  });

  it.runIf(HAS_ACL)("keeps the requested group rights when mode and ACL change together", () => {
    const u = (perms: string, scope: "access" | "default" = "access") => ({ scope, tag: "user" as const, qualifier: "daemon", perms });
    const perms = (rel: string) => Object.fromEntries(inspect(rel).acl.entries.filter((e) => e.scope === "access").map((e) => [`${e.tag}:${e.qualifier ?? ""}`, e.perms]));
    apply(["d/f.txt"], { fileMode: "0640", acl: { modify: [u("r-x")] } });
    expect(perms("d/f.txt")).toMatchObject({ "group:": "r--", "user:daemon": "r-x", "mask:": "r-x" });
    apply(["d/f.txt"], { fileMode: "0600", acl: { modify: [u("rwx")] } });
    expect(perms("d/f.txt")).toMatchObject({ "group:": "---", "user:daemon": "rwx", "mask:": "rwx" });
    apply(["d/f.txt"], { fileMode: "0660", acl: { clear: "all" } });
    expect(mode("d/f.txt")).toBe("0660");
    // The mode alone, or with default entries only, still closes the mask.
    apply(["d"], { acl: { modify: [u("rwx")] } });
    apply(["d"], { dirMode: "0700", acl: { modify: [u("rwx", "default")] } });
    expect(perms("d")).toMatchObject({ "mask:": "---", "user:daemon": "rwx" });
    // Recursive: files and folders each follow their own mode.
    apply(["d"], { recursive: true, dirMode: "0750", fileMode: "0600", acl: { modify: [u("r-X")] } });
    expect([perms("d/sub")["group:"], perms("d/sub/g.txt")["group:"]]).toEqual(["r-x", "---"]);
  });

  it.runIf(HAS_ACL)("explains a default ACL on a file", () => {
    const [r] = apply(["d/f.txt"], { acl: { modify: [{ scope: "default", tag: "user", qualifier: "daemon", perms: "r--" }] } });
    expect(r!.error).toMatch(/only directories/i);
  });
});

describe("effective access script", () => {
  // runuser needs root, so a stand-in runs the probe as the current user.
  const run = (abs: string) => {
    const script = buildAccessCheckScript(os.userInfo().username, abs)
      .replace("command -v runuser >/dev/null 2>&1", "true")
      .replace(/runuser -u '[^']+' -- /, "");
    return parseAccessCheck(sh(script).stdout, "me", abs);
  };
  it("reports what the user can do", () => {
    fs.chmodSync(path.join(base, "d/f.txt"), 0o400);
    expect(run(path.join(base, "d/f.txt"))).toMatchObject({ exists: true, read: true, blockedAt: null, execute: false });
    expect(run(path.join(base, "it's $(touch pwned) `x`.txt"))).toMatchObject({ read: true, write: true });
  });
  it.runIf(process.getuid!() !== 0)("names the first directory that blocks the way", () => {
    fs.chmodSync(path.join(base, "d"), 0o600);
    const r = run(path.join(base, "d/sub/g.txt"));
    fs.chmodSync(path.join(base, "d"), 0o755);
    expect(r).toMatchObject({ read: false, blockedAt: path.join(base, "d") });
  });
});

describe("validation and privilege", () => {
  const bad: Array<Partial<FilePermissionsUpdateInput>> = [
    {},
    { owner: "-R" },
    { owner: "root;id" },
    { group: "a b" },
    { fileMode: "888" },
    { fileMode: "u+s" },
    { acl: { modify: [{ scope: "access", tag: "user", qualifier: "a,u:b", perms: "rwx" }] } },
    { acl: { modify: [{ scope: "access", tag: "other", qualifier: null, perms: "rwx" }] } },
    { acl: { modify: [{ scope: "access", tag: "mask", qualifier: "x", perms: "rwx" }] } },
    { attributes: { add: ["i"], remove: ["i"] } },
    { selinux: { type: "a:b" } },
    { capabilities: "cap_sys_admin=ep; id" },
    { capabilities: "cap_net_raw=ep", recursive: true },
  ];
  it.each(bad.map((b) => [JSON.stringify(b), b] as const))("rejects %s", (_n, b) => {
    expect(FilePermissionsUpdate.safeParse({ paths: ["x"], ...b }).success).toBe(false);
  });

  it("asks for server:sudo exactly when a change can escalate", () => {
    expect(needsSudoPermission(input({ fileMode: "0755", dirMode: "2775" }))).toBe(false);
    expect(needsSudoPermission(input({ acl: { clear: "all" } }))).toBe(false);
    for (const v of [
      { fileMode: "4755" },
      { fileMode: "0644", asRoot: true },
      { owner: "root" },
      { group: "adm" },
      { attributes: { add: ["i" as const] } },
      { selinux: { restore: true } },
      { capabilities: "" },
    ]) expect(needsSudoPermission(input(v)), JSON.stringify(v)).toBe(true);
  });
});

describe("parsers", () => {
  it("reads getfacl lines", () => {
    expect(parseAclLine("user::rw-")).toEqual({ scope: "access", tag: "user", qualifier: null, perms: "rw-" });
    expect(parseAclLine("default:group:domain\\040users:r-x\t#effective:r--")).toEqual({
      scope: "default", tag: "group", qualifier: "domain\\040users", perms: "r-x",
    });
    expect(parseAclLine("# file: x")).toBeNull();
  });
  it("reads names from an sftp longname, and nothing it is unsure of", () => {
    expect(namesFromLongname("-rw-r--r--    1 root     adm          12 Dec 30 10:00 syslog")).toEqual({ owner: "root", group: "adm" });
    expect(namesFromLongname("drwxr-xr-x    ? 1001     1001       4096 Dec 30 10:00 x")).toBeNull();
    expect(namesFromLongname("whatever")).toBeNull();
    expect(namesFromLongname(undefined)).toBeNull();
  });
});
