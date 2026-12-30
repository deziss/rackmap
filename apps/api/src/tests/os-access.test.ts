import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { loginAs } from "./helpers.js";
import { env } from "../env.js";
import {
  auditExclusions,
  buildAuditScript,
  parseAudit,
  parseGroups,
  parseLoginPolicy,
  parseShadowLine,
  touchesPrivilegedGroup,
} from "../services/os-access.service.js";

describe("parsers", () => {
  it("joins groups with primary members and sudoers", () => {
    const groups = parseGroups(
      ["G|root:x:0:", "G|sudo:x:27:alice,bob", "G|deploy:x:1001:bob", "G|alice:x:1000:", "U|alice:1000", "U|root:0", "S|deploy"].join("\n"),
    );
    expect(groups.map((g) => g.name)).toEqual(["alice", "deploy", "root", "sudo"]);
    expect(groups.find((g) => g.name === "deploy")).toMatchObject({ members: ["bob"], privileged: true, isSystemGroup: false });
    expect(groups.find((g) => g.name === "alice")).toMatchObject({ primaryMembers: ["alice"], privileged: false });
    expect(groups.find((g) => g.name === "sudo")!.privileged).toBe(true);
  });

  it("reads shadow fields without the hash", () => {
    expect(parseShadowLine("set:20000:0:90:7::20819\n", "a")).toEqual({
      username: "a", password: "set", lastChanged: "2024-10-04", mustChange: false, minDays: 0, maxDays: 90, warnDays: 7, inactiveDays: null, expiresOn: "2027-01-01",
    });
    expect(parseShadowLine("locked:0:::::", "a")).toMatchObject({ password: "locked", mustChange: true, lastChanged: null });
    expect(() => parseShadowLine("", "ghost")).toThrow(/ghost/);
  });

  it("keeps only known policy keys and joins repeated ones", () => {
    const p = parseLoginPolicy("L|UMASK\t\t022\nL|MAIL_DIR /var/mail\nS|allowusers alice\nS|allowusers bob\nS|port 22\n");
    expect(p).toEqual({ loginDefs: { UMASK: "022" }, sshd: { allowusers: "alice bob" } });
  });

  it("flags sensitive files that are too open or not owned by root", () => {
    const r = parseAudit("M|640|root|shadow|/etc/shadow\nM|666|root|root|/etc/passwd\nM|440|bob|root|/etc/sudoers\n", "/");
    expect(r.sensitive.map((s) => [s.path, s.ok])).toEqual([["/etc/shadow", true], ["/etc/passwd", false], ["/etc/sudoers", false]]);
  });

  it("recognises privileged groups case-insensitively", () => {
    expect(touchesPrivilegedGroup("Docker")).toBe(true);
    expect(touchesPrivilegedGroup("developers", undefined)).toBe(false);
  });
});

describe("audit script, executed", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rackmap-audit-")));
    const put = (name: string, mode: number) => {
      fs.writeFileSync(path.join(dir, name), "x");
      fs.chmodSync(path.join(dir, name), mode);
    };
    put("suid", 0o4755);
    put("open|pipe", 0o666);
    put("forged\nF|setuid|4755|root|root|", 0o666);
    put("fine", 0o644);
    for (const [name, mode] of [["drop", 0o777], ["tmp", 0o1777]] as const) {
      fs.mkdirSync(path.join(dir, name));
      fs.chmodSync(path.join(dir, name), mode);
    }
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("finds each kind once and cannot be fooled by a newline in a name", () => {
    const r = spawnSync("/bin/sh", ["-s"], { input: buildAuditScript(dir), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const audit = parseAudit(r.stdout, dir);
    expect(audit.counts).toMatchObject({ setuid: 1, world_writable_file: 2, world_writable_dir: 1, unowned: 0 });
    expect(audit.findings.filter((f) => f.kind === "setuid").map((f) => f.path)).toEqual([path.join(dir, "suid")]);
    expect(audit.findings.map((f) => f.path)).toContain(path.join(dir, "open|pipe"));
    expect(audit.findings.find((f) => f.kind === "world_writable_dir")!.path).toBe(path.join(dir, "drop"));
  });

  it("excludes pseudo filesystems unless asked for directly", () => {
    expect(auditExclusions("/")).toContain("/proc");
    expect(auditExclusions("/var")).toEqual(["/var/lib/docker", "/var/lib/containerd", "/var/lib/containers", "/var/lib/snapd"]);
    expect(auditExclusions("/var/lib/docker/volumes")).toEqual([]);
  });
});

/** Authorisation is decided on the request, before any host is contacted: these ids do not exist. */
describe("route guards", async () => {
  const app = await createApp();
  const cookies: Record<string, string> = {};
  let filesEnabled: boolean;
  beforeAll(async () => {
    filesEnabled = env.FILES_ENABLED;
    Object.assign(env, { FILES_ENABLED: true });
    for (const role of ["viewer", "editor", "admin"] as const) cookies[role] = await loginAs(app, role);
  });
  afterAll(() => void Object.assign(env, { FILES_ENABLED: filesEnabled }));

  const S = "/api/v1/servers/999999";
  const F = "/api/v1/files/r/no-such-root/permissions";
  const send = async (role: string | null, method: string, url: string, body?: unknown) =>
    app.request(url, {
      method,
      headers: { "Content-Type": "application/json", ...(role ? { Cookie: cookies[role]! } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const call = async (...args: Parameters<typeof send>) => (await send(...args)).status;

  const all: Array<[string, string, unknown?]> = [
    ["GET", `${S}/os-groups`],
    ["POST", `${S}/os-groups`, { name: "devs" }],
    ["PATCH", `${S}/os-groups/devs`, { addMembers: ["alice"] }],
    ["DELETE", `${S}/os-groups/devs`],
    ["GET", `${S}/os-users/alice/aging`],
    ["PATCH", `${S}/os-users/alice/aging`, { maxDays: 90 }],
    ["GET", `${S}/access/policy`],
    ["POST", `${S}/access/check`, { username: "alice", path: "/etc" }],
    ["POST", `${S}/access/audit`, { path: "/etc" }],
    ["POST", F, { paths: ["a"], fileMode: "0644" }],
    ["POST", `${F}/check`, { username: "alice", path: "a" }],
  ];
  it.each(all)("%s %s: anonymous 401, viewer 403", async (method, url, body) => {
    expect(await call(null, method, url, body)).toBe(401);
    expect(await call("viewer", method, url, body)).toBe(403);
  });

  const adminOnly: Array<[string, string, unknown?]> = [
    ["POST", `${S}/access/check`, { username: "alice", path: "/etc" }],
    ["POST", `${S}/access/audit`, { path: "/etc" }],
    ["POST", `${S}/os-groups`, { name: "docker" }],
    ["PATCH", `${S}/os-groups/sudo`, { addMembers: ["alice"] }],
    ["PATCH", `${S}/os-groups/devs`, { newName: "wheel" }],
    ["DELETE", `${S}/os-groups/sudo`],
    ["GET", `${F}?asRoot=true`],
    ["POST", F, { paths: ["a"], fileMode: "4755" }],
    ["POST", F, { paths: ["a"], fileMode: "0644", asRoot: true }],
    ["POST", F, { paths: ["a"], owner: "root" }],
    ["POST", `${F}/check`, { username: "alice", path: "a" }],
  ];
  it.each(adminOnly)("%s %s needs server:sudo", async (method, url, body) => {
    expect(await call("editor", method, url, body)).toBe(403);
    // An unlicensed instance answers an admin's write with its own 403, so compare the reason.
    expect(await (await send("admin", method, url, body)).text()).not.toMatch(/server:sudo|Insufficient permissions/);
  });

  it("an editor may change plain modes and ACLs (unknown root → 404, not 403)", async () => {
    expect(await call("editor", "POST", F, { paths: ["a"], fileMode: "0644" })).toBe(404);
    expect(await call("viewer", "GET", F)).toBe(404);
  });

  it("rejects hostile host paths before connecting", async () => {
    for (const p of ["etc", "/a/../b", "/a\nb", "//a"]) {
      expect(await call("admin", "POST", `${S}/access/audit`, { path: p }), p).toBe(400);
    }
  });
});
