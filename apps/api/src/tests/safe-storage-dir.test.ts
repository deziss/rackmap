import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensurePrivateDir,
  isSameOrInside,
  privateWorkRoot,
  resetPrivateWorkRootCache,
  resolveSensitiveDir,
  resolveUnder,
  safeFileStem,
  withPrivateTempDir,
  createPrivateFile,
} from "../lib/safe-storage-dir.js";

/**
 * safe-storage-dir is the only thing standing between a CA private key / a
 * recorded terminal session and `git add -A`. These tests assert the two
 * documented invariants directly — mode bits and containment — because a silent
 * regression in either is a secret leak, not a bug.
 */

const created: string[] = [];
const tmp = async (prefix: string) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
};
const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);

afterEach(async () => {
  while (created.length) {
    await fsp.rm(created.pop()!, { recursive: true, force: true });
  }
  resetPrivateWorkRootCache();
});

describe("directory and file modes", () => {
  it("creates the sensitive directory 0700 even under a permissive umask", () => {
    // mkdir's mode argument is masked by the umask, so the explicit chmod in
    // ensurePrivateDir is the only reason this is 700 and not 777.
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ssdm-")), "nested", "ca");
    created.push(path.dirname(path.dirname(dir)));
    const oldUmask = process.umask(0o000);
    try {
      ensurePrivateDir(dir);
      expect(mode(dir)).toBe("700");
    } finally {
      process.umask(oldUmask);
    }
  });

  it("tightens an existing directory that was world-readable", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssdm-exist-"));
    created.push(dir);
    fs.chmodSync(dir, 0o755);
    expect(mode(dir)).toBe("755");
    ensurePrivateDir(dir);
    expect(mode(dir)).toBe("700");
  });

  it("creates private files 0600", async () => {
    const dir = await tmp("ssdm-file-");
    const file = path.join(dir, "ca_key");
    createPrivateFile(file, "PRIVATE\n");
    expect(mode(file)).toBe("600");
    expect(fs.readFileSync(file, "utf8")).toBe("PRIVATE\n");
  });

  it("refuses to overwrite an existing file (no symlink swap)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssdm-excl-"));
    created.push(dir);
    const target = path.join(dir, "victim");
    fs.writeFileSync(target, "mine");
    expect(() => createPrivateFile(target, "yours")).toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
  });

  it("does not follow a pre-planted symlink out of the directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssdm-sym-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ssdm-out-"));
    created.push(dir, outside);
    const secret = path.join(outside, "secret");
    fs.writeFileSync(secret, "do-not-overwrite");
    const link = path.join(dir, "ca_key");
    fs.symlinkSync(secret, link);
    expect(() => createPrivateFile(link, "pwned")).toThrow();
    expect(fs.readFileSync(secret, "utf8")).toBe("do-not-overwrite");
  });
});

describe("never inside the checkout", () => {
  it("identifies containment", () => {
    expect(isSameOrInside("/app", "/app/sub/file")).toBe(true);
    expect(isSameOrInside("/app", "/app")).toBe(true);
    expect(isSameOrInside("/app", "/apple")).toBe(false);
    expect(isSameOrInside("/app", "/etc/passwd")).toBe(false);
    expect(isSameOrInside("/app", "../outside")).toBe(false);
  });

  it("refuses a configured path inside the working directory and falls back to the OS temp dir", () => {
    const oldWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      const inside = path.join(process.cwd(), "scratch-ca");
      const name = `ssdm-fallback-${process.pid}`;
      created.push(path.join(os.tmpdir(), name));
      const resolved = resolveSensitiveDir(inside, name);
      expect(isSameOrInside(process.cwd(), resolved)).toBe(false);
      expect(resolved).toBe(path.join(os.tmpdir(), name));
      expect(warnings.join(" ")).toMatch(/refusing to place/);
    } finally {
      console.warn = oldWarn;
    }
  });

  it("accepts a configured path outside the checkout", async () => {
    const root = await tmp("ssdm-conf-");
    const resolved = resolveSensitiveDir(root, "keys");
    expect(resolved).toBe(path.join(root, "keys"));
    expect(mode(resolved)).toBe("700");
  });

  it("falls back to the OS temp directory when nothing is configured", () => {
    const name = `ssdm-default-${process.pid}`;
    created.push(path.join(os.tmpdir(), name));
    const resolved = resolveSensitiveDir(undefined, name);
    expect(resolved).toBe(path.join(os.tmpdir(), name));
    expect(isSameOrInside(process.cwd(), resolved)).toBe(false);
  });

  it("the CA work root is never inside the repository", () => {
    const root = privateWorkRoot();
    expect(isSameOrInside(process.cwd(), root)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });
});

describe("path containment", () => {
  it("joins inside the base", () => {
    expect(resolveUnder("/recordings", "s1-0.cast")).toBe(path.resolve("/recordings/s1-0.cast"));
  });

  it("throws on traversal instead of resolving outside", () => {
    expect(() => resolveUnder("/recordings", "../../etc/passwd")).toThrow(/escapes/);
    expect(() => resolveUnder("/recordings", "..", ".ssh", "id_rsa")).toThrow(/escapes/);
    // An absolute segment would leave the base entirely.
    expect(() => resolveUnder("/recordings", "/etc/shadow")).toThrow(/escapes/);
  });

  it("rejects a traversal attempt that arrived already sanitised into a stem", () => {
    // safeFileStem neutralises the separators; the result stays inside even if a
    // caller forgets that resolveUnder is also guarding.
    const stem = safeFileStem("../../etc/passwd");
    expect(stem).not.toContain("/");
    expect(() => resolveUnder("/recordings", stem)).not.toThrow();
    expect(resolveUnder("/recordings", stem).startsWith(path.resolve("/recordings"))).toBe(true);
  });
});

describe("safeFileStem", () => {
  it("drops the dangerous forms", () => {
    expect(safeFileStem("..")).toBe("unnamed");
    expect(safeFileStem("...")).toBe("unnamed");
    expect(safeFileStem("")).toBe("unnamed");
    expect(safeFileStem("   ")).toMatch(/^_+$/);
  });

  it("replaces anything outside [A-Za-z0-9._-]", () => {
    expect(safeFileStem("s1-2.cast")).toBe("s1-2.cast");
    expect(safeFileStem("s1; rm -rf /")).toBe("s1__rm_-rf__");
    expect(safeFileStem("a\nb")).toBe("a_b");
    expect(safeFileStem("áppë")).toBe("_pp_");
  });

  it("bounds the length", () => {
    expect(safeFileStem("a".repeat(500), 100).length).toBe(100);
  });
});

describe("withPrivateTempDir", () => {
  it("creates a 0700 directory and removes it afterwards", async () => {
    let seen: string | null = null;
    const result = await withPrivateTempDir("t-test-", async (dir) => {
      seen = dir;
      expect(mode(dir)).toBe("700");
      fs.writeFileSync(path.join(dir, "key"), "x", { mode: 0o600 });
      return "ok";
    });
    expect(result).toBe("ok");
    expect(seen).toBeTruthy();
    expect(fs.existsSync(seen!)).toBe(false);
  });

  it("removes the directory even when the work throws, so a failed signing leaves no key behind", async () => {
    let seen = "";
    await expect(
      withPrivateTempDir("t-fail-", async (dir) => {
        seen = dir;
        fs.writeFileSync(path.join(dir, "ca_private"), "SECRET KEY MATERIAL");
        throw new Error("ssh-keygen failed");
      }),
    ).rejects.toThrow("ssh-keygen failed");
    expect(fs.existsSync(seen)).toBe(false);
  });

  it("gives concurrent callers distinct directories", async () => {
    const dirs = await Promise.all(
      Array.from({ length: 4 }, () => withPrivateTempDir("t-race-", async (d) => d)),
    );
    // mkdtemp returned already-removed paths, but they must have been unique.
    expect(new Set(dirs).size).toBe(4);
  });
});
