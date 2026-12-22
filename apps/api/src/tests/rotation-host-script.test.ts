import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * T1-2 host-side script builders.
 *
 * Everything here is pure, so the tests that matter most are the ones that RUN
 * the generated scripts under a real `/bin/sh` against a real temporary
 * authorized_keys file: a template string that looks right can still be broken
 * shell, and the guard arithmetic (`grep -c`, exit codes) is exactly the kind of
 * thing that fails quietly on a host and takes somebody's access with it.
 */

import {
  ROTATION_CONCURRENT_MODIFICATION_EXIT,
  ROTATION_KEY_COMMENT_PREFIX,
  ROTATION_ONLY_KEY_EXIT,
  authorizedKeysLine,
  buildChpasswdStep,
  buildRotationInstallScript,
  buildRotationPortScript,
  buildRotationProbeScript,
  buildRotationRemoveScript,
  generateRotationPassword,
  isChpasswdSuccess,
  isConcurrentModification,
  isOnlyKeyRefusal,
  isPortApplied,
  isRemovalSuccess,
  isShellSafeValue,
  isSupportedRotationKeyType,
  keygenArgsForPolicyKeyType,
  openSshAlgorithmForPolicyKeyType,
  parseFileSha,
  parseProbeOutput,
  passwordFingerprint,
  publicKeysMatch,
  resolveAuthorizedKeysPath,
  rotationKeyComment,
  shellSingleQuote,
  templateNeedsHome,
} from "../services/rotation-host-script.js";

// Real ssh-keygen output: the strict base64 check in authorizedKeysLine() rejects
// hand-typed placeholders, so the fixtures have to be genuine.
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIWE31KHuGdjBZDgEvRLNWGhqsYbTlQNWiTLy6Btk4B1 old-comment";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAwtNo5qyHJ/n/QtF8PU26YG+3BAyQRda7y+5pJinhrb other";
const FOREIGN = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDforeignmaterialforeignmaterialforeign thirdparty@laptop";
const HEX = "a".repeat(64);

// ── key types / line building ──────────────────────────────────────────────

describe("rotation key types", () => {
  it("maps every policy key type to ssh-keygen arguments and a wire algorithm", () => {
    expect(keygenArgsForPolicyKeyType("ssh-ed25519")).toEqual(["-t", "ed25519"]);
    expect(keygenArgsForPolicyKeyType("rsa_3072")).toEqual(["-t", "rsa", "-b", "3072"]);
    expect(keygenArgsForPolicyKeyType("rsa_4096")).toEqual(["-t", "rsa", "-b", "4096"]);
    expect(keygenArgsForPolicyKeyType("ecdsa_256")).toEqual(["-t", "ecdsa", "-b", "256"]);
    expect(openSshAlgorithmForPolicyKeyType("rsa_3072")).toBe("ssh-rsa");
    expect(openSshAlgorithmForPolicyKeyType("ecdsa_256")).toBe("ecdsa-sha2-nistp256");
  });

  it("refuses an unknown key type instead of defaulting to something weaker", () => {
    expect(() => keygenArgsForPolicyKeyType("rsa_1024")).toThrow(/Unsupported rotation key type/);
    expect(() => openSshAlgorithmForPolicyKeyType("ssh-dss")).toThrow(/Unsupported rotation key type/);
    expect(isSupportedRotationKeyType("ssh-ed25519")).toBe(true);
    expect(isSupportedRotationKeyType("ssh-dss")).toBe(false);
  });
});

describe("authorized_keys line building", () => {
  it("keeps algorithm + material and replaces the comment", () => {
    const line = authorizedKeysLine(KEY_A, "rackmap-rotation:p1.r1@web01");
    expect(line).toBe(
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIWE31KHuGdjBZDgEvRLNWGhqsYbTlQNWiTLy6Btk4B1 rackmap-rotation:p1.r1@web01",
    );
    expect(line).not.toContain("old-comment");
  });

  it("rejects a malformed key rather than writing it to a host", () => {
    expect(() => authorizedKeysLine("not-a-key", "c")).toThrow(/authorized_keys line/);
    expect(() => authorizedKeysLine("ssh-rsa not base64!!", "c")).toThrow(/base64/);
  });

  it("matches on key material, not on the comment", () => {
    expect(publicKeysMatch("ssh-ed25519 AAAAabc whoever-wrote-it", "ssh-ed25519 AAAAabc rackmap")).toBe(true);
    expect(publicKeysMatch("ssh-ed25519 AAAAabc", "ssh-ed25519 AAAAabd")).toBe(false);
    expect(publicKeysMatch("ssh-rsa AAAAabc", "ssh-ed25519 AAAAabc")).toBe(false);
  });

  it("builds a comment that identifies policy, revision and host, and sanitises the hostname", () => {
    const comment = rotationKeyComment({ policyId: 12, revision: 3, hostname: "web 01;rm -rf" });
    expect(comment.startsWith(`${ROTATION_KEY_COMMENT_PREFIX}:p12.r3@`)).toBe(true);
    expect(comment).toBe("rackmap-rotation:p12.r3@web_01_rm_-rf");
    expect(isShellSafeValue(comment)).toBe(true);
  });
});

// ── path resolution ────────────────────────────────────────────────────────

describe("resolveAuthorizedKeysPath", () => {
  it("expands %h, %u, %f and ~ the way sshd means them", () => {
    const ctx = { user: "deploy", home: "/home/deploy" };
    expect(resolveAuthorizedKeysPath("%h/.ssh/authorized_keys", ctx)).toBe("/home/deploy/.ssh/authorized_keys");
    expect(resolveAuthorizedKeysPath("~/.ssh/keys/authorized_keys", ctx)).toBe("/home/deploy/.ssh/keys/authorized_keys");
    expect(resolveAuthorizedKeysPath("~", ctx)).toBe("/home/deploy");
    expect(resolveAuthorizedKeysPath("/etc/rackmap/%u", ctx)).toBe("/etc/rackmap/deploy");
    expect(resolveAuthorizedKeysPath("%h/.ssh/%f", ctx)).toBe("/home/deploy/.ssh/authorized_keys");
    expect(resolveAuthorizedKeysPath("/home//deploy/./.ssh/authorized_keys", ctx)).toBe(
      "/home/deploy/.ssh/authorized_keys",
    );
    // ".." is refused, never normalised away.
    expect(() => resolveAuthorizedKeysPath("/srv//home/../home/deploy/.ssh/authorized_keys", ctx)).toThrow(/\.\./);
  });

  it("requires the home directory before expanding ~ or %h", () => {
    expect(() => resolveAuthorizedKeysPath("~/.ssh/authorized_keys", { user: "deploy" })).toThrow(/home director/);
    expect(() => resolveAuthorizedKeysPath("%h/.ssh/authorized_keys", { user: "deploy", home: null })).toThrow(
      /home director/,
    );
  });

  it("refuses relative paths, traversal, shell metacharacters and unknown escapes", () => {
    const ctx = { user: "deploy", home: "/home/deploy" };
    const rejected = [
      ".ssh/authorized_keys",
      "../authorized_keys",
      "/home/deploy/../../etc/authorized_keys",
      "/home/$(id)/keys",
      "/home/`id`/keys",
      "/home/deploy'/keys",
      '/home/deploy"x',
      "/home/deploy/*",
      "/home/deploy\\x",
      "%d/.ssh/authorized_keys",
      "%h/.ssh/authorized_keys%",
      "",
      "   ",
    ];
    for (const raw of rejected) expect(() => resolveAuthorizedKeysPath(raw, ctx), raw).toThrow();
  });

  it("refuses a target that is not a per-user file", () => {
    // Writing /authorized_keys or /etc/authorized_keys is how one rotation ends up
    // granting access to every account on the box.
    const ctx = { user: "deploy", home: "/" };
    expect(() => resolveAuthorizedKeysPath("/authorized_keys", ctx)).toThrow(/per-user/);
    expect(() => resolveAuthorizedKeysPath("/.ssh", ctx)).toThrow(/per-user/);
  });

  it("needs a home lookup only for ~ and %h templates", () => {
    expect(templateNeedsHome("%h/.ssh/authorized_keys")).toBe(true);
    expect(templateNeedsHome("~/.ssh/authorized_keys")).toBe(true);
    expect(templateNeedsHome("/home/deploy/.ssh/authorized_keys")).toBe(false);
    expect(templateNeedsHome("/etc/rackmap/%u")).toBe(false);
  });
});

// ── quoting ────────────────────────────────────────────────────────────────

describe("shell quoting", () => {
  it("quotes values so they survive as single literals", () => {
    expect(shellSingleQuote("abc")).toBe("'abc'");
    expect(shellSingleQuote("a b;c|d$e`f")).toBe("'a b;c|d$e`f'");
  });

  it("refuses values that could break out of a literal", () => {
    expect(isShellSafeValue("ok-value")).toBe(true);
    expect(isShellSafeValue("it's")).toBe(false);
    expect(isShellSafeValue("line1\nline2")).toBe(false);
    expect(isShellSafeValue("line1\rline2")).toBe(false);
    expect(isShellSafeValue("nul\u0000here")).toBe(false);
  });

  it("rejects a key line or path carrying a quote instead of escaping it into the script", () => {
    expect(() => buildRotationInstallScript({ user: "bob", path: "/home/bob/.ssh/keys", line: "ssh-rsa AAAA it's-mine" })).toThrow();
    expect(() => buildRotationInstallScript({ user: "bob", path: "/home/bob/.ssh/keys", line: KEY_A })).not.toThrow();
    expect(() => buildRotationProbeScript({ user: "bo'b", path: "/home/bob/.ssh/keys" })).toThrow();
  });

  it("keeps untrusted values inside literals only", () => {
    const script = buildRotationInstallScript({
      user: "deploy",
      path: "/home/deploy/.ssh/authorized_keys",
      line: KEY_A,
    });
    // The public key and the path appear ONLY inside single quotes.
    const bare = script.replace(/'(?:[^']|'\\'')*'/g, "''");
    expect(bare).not.toContain("WE31KHuGdjBZDg");
    expect(bare).not.toContain("/home/deploy");
  });
});

// ── passwords + fingerprints ───────────────────────────────────────────────

describe("generateRotationPassword", () => {
  it("meets the requested length and character classes", () => {
    for (const length of [12, 24, 64]) {
      const pw = generateRotationPassword({ length });
      expect(pw).toHaveLength(length);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[^A-Za-z0-9]/);
    }
  });

  it("excludes the glyphs that get misread over the phone", () => {
    for (let i = 0; i < 200; i++) {
      expect(generateRotationPassword({ length: 12 })).not.toMatch(/[lIO01]/);
    }
  });

  it("guarantees every class in every position, not just at the start", () => {
    // 40 ten-thousand-sample sweep is cheap and would catch a missing shuffle.
    let sawSymbolOutsideFirstFour = 0;
    for (let i = 0; i < 4000; i++) {
      const pw = generateRotationPassword({ length: 12 });
      expect(pw).toMatch(/[!@#$%^&*\-_=+?]/);
      if (/[!@#$%^&*\-_=+?]/.test(pw.slice(4))) sawSymbolOutsideFirstFour++;
    }
    expect(sawSymbolOutsideFirstFour).toBeGreaterThan(3000);
  });

  it("honours requireSymbols=false and validates the length", () => {
    expect(generateRotationPassword({ length: 16, requireSymbols: false })).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(() => generateRotationPassword({ length: 4 })).toThrow(/between 12 and 128/);
    expect(() => generateRotationPassword({ length: 200 })).toThrow(/between 12 and 128/);
  });
});

describe("passwordFingerprint", () => {
  const key = Buffer.alloc(32, 3);
  it("is deterministic, so equality can be tested without decrypting", () => {
    expect(passwordFingerprint("hunter2", key)).toBe(passwordFingerprint("hunter2", key));
    expect(passwordFingerprint("hunter2", key)).not.toBe(passwordFingerprint("hunter3", key));
  });

  it("is keyed, so a database dump cannot be dictionary-attacked", () => {
    const fp = passwordFingerprint("guessable", key);
    expect(fp.startsWith("sha256:")).toBe(true);
    // A bare SHA-256 of a short password would be recognisable instantly.
    expect(fp).not.toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(passwordFingerprint("guessable", Buffer.alloc(32, 4))).not.toBe(fp);
  });
});

// ── parsers ────────────────────────────────────────────────────────────────

describe("probe parsing", () => {
  it("reads a home, hash and line count", () => {
    const parsed = parseProbeOutput(`HOME /home/deploy\nSHA ${HEX}\nLINES 3\n`);
    expect(parsed).toEqual({ home: "/home/deploy", fileSha256: HEX, lineCount: 3 });
  });

  it("treats a missing file as an absent hash, not an error", () => {
    expect(parseProbeOutput("HOME /home/deploy\nSHA ABSENT\n")).toEqual({
      home: "/home/deploy",
      fileSha256: null,
      lineCount: 0,
    });
  });

  it("reports no user when the home directory is empty", () => {
    expect(parseProbeOutput("HOME\nSHA ABSENT\n")?.home).toBeNull();
  });

  it("refuses to guess when the report is truncated or hash-less", () => {
    expect(parseProbeOutput("")).toBeNull();
    expect(parseProbeOutput("SHA " + HEX)).toBeNull();
    // No sha256sum and no shasum: rotation cannot be guarded, so it must not run.
    expect(parseProbeOutput("HOME /home/deploy\nSHA UNSUPPORTED\nLINES 1")).toBeNull();
    expect(parseProbeOutput("HOME /home/deploy\nSHA notahex\n")).toBeNull();
  });

  it("picks the hash out of a script's own output", () => {
    expect(parseFileSha(`INSTALLED\nSHA ${HEX}\n`)).toBe(HEX);
    expect(parseFileSha("INSTALLED\nSHA ABSENT\n")).toBeNull();
    expect(parseFileSha("")).toBeNull();
  });

  it("recognises the success sentinels", () => {
    expect(isRemovalSuccess(`REMOVED\nSHA ${HEX}\n`)).toBe(true);
    expect(isRemovalSuccess("ABSENT\n")).toBe(true);
    expect(isRemovalSuccess("CONCURRENT\n")).toBe(false);
    expect(isChpasswdSuccess("CHPASSWD_OK\n")).toBe(true);
    expect(isChpasswdSuccess("chpasswd: bad password\n")).toBe(false);
    expect(isPortApplied("PORT_APPLIED 2222\n")).toBe(true);
    expect(isPortApplied("PORT_APPLIED\n")).toBe(false);
  });

  it("maps the guard exit codes", () => {
    expect(isConcurrentModification(ROTATION_CONCURRENT_MODIFICATION_EXIT)).toBe(true);
    expect(isConcurrentModification(0)).toBe(false);
    expect(isConcurrentModification(null)).toBe(false);
    expect(isOnlyKeyRefusal(ROTATION_ONLY_KEY_EXIT)).toBe(true);
    expect(isOnlyKeyRefusal(null)).toBe(false);
  });
});

// ── the scripts, executed ──────────────────────────────────────────────────

/**
 * A host simulator: run the generated script with the real /bin/sh and assert on
 * what happened to the real file. `asRoot: false` is the realistic case for most
 * RackMap installs, where the inventory user administers its own account.
 */
function withHost(run: (host: { dir: string; file: string; run: (s: string) => HostResult }) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "rackmap-rot-test-"));
  try {
    const scriptPath = path.join(dir, "s.sh");
    const runScript = (script: string): HostResult => {
      writeFileSync(scriptPath, script, { mode: 0o700 });
      try {
        const stdout = execFileSync("/bin/sh", [scriptPath], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 20_000,
        });
        return { exitCode: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: typeof e.status === "number" ? e.status : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };
    run({ dir, file: path.join(dir, ".ssh", "authorized_keys"), run: runScript });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface HostResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

describe("generated scripts parse under sh", () => {
  it("every script is syntactically valid shell", () => {
    const scripts = [
      buildRotationProbeScript({ user: "deploy", path: "/home/deploy/.ssh/authorized_keys" }),
      buildRotationInstallScript({ user: "deploy", path: "/home/deploy/.ssh/authorized_keys", line: KEY_A }),
      buildRotationRemoveScript({ user: "deploy", path: "/home/deploy/.ssh/authorized_keys", publicKey: KEY_A, expectedSha256: HEX }),
      buildRotationRemoveScript({ user: "deploy", path: "/home/deploy/.ssh/authorized_keys", publicKey: KEY_A }),
      buildChpasswdStep("deploy", "Sup3r-Secret!xyz"),
      buildRotationPortScript(2222),
    ];
    for (const script of scripts) {
      expect(() => execFileSync("/bin/sh", ["-n"], { input: script }), script.slice(0, 60)).not.toThrow();
    }
  });

  it("does not depend on bash-only syntax", () => {
    const script = buildRotationRemoveScript({ user: "deploy", path: "/home/deploy/.ssh/authorized_keys", publicKey: KEY_A });
    // A `[[`, `function ` keyword or array would parse under bash and fail on a
    // host whose /bin/sh is dash.
    expect(script).not.toMatch(/\[\[/);
    expect(script).not.toMatch(/^\s*function /m);
  });
});

describe("probe script on a real shell", () => {
  it("reports an absent file and the caller's home", () =>
    withHost(({ file, run }) => {
      const res = run(buildRotationProbeScript({ user: process.env["USER"] ?? "nobody", path: file }));
      expect(res.exitCode).toBe(0);
      const parsed = parseProbeOutput(res.stdout);
      expect(parsed).not.toBeNull();
      expect(parsed!.fileSha256).toBeNull();
    }));

  it("hashes an existing file, and the hash matches sha256sum for real", () =>
    withHost(({ file, run }) => {
      run(buildRotationInstallScript({ user: process.env["USER"] ?? "nobody", path: file, line: KEY_A }));
      const res = run(buildRotationProbeScript({ user: process.env["USER"] ?? "nobody", path: file }));
      const parsed = parseProbeOutput(res.stdout);
      expect(parsed!.fileSha256).toMatch(/^[0-9a-f]{64}$/);
      const expected = execFileSync("sha256sum", [file], { encoding: "utf8" }).split(/\s+/)[0];
      expect(parsed!.fileSha256).toBe(expected);
      expect(parsed!.lineCount).toBe(1);
    }));

  it("reports no home for a user that does not exist", () =>
    withHost(({ file, run }) => {
      const res = run(buildRotationProbeScript({ user: "no-such-user-zzz", path: file }));
      expect(res.exitCode).toBe(0);
      expect(parseProbeOutput(res.stdout)!.home).toBeNull();
    }));
});

describe("install script on a real shell", () => {
  it("creates .ssh and the file with sshd-required modes", () =>
    withHost(({ dir, file, run }) => {
      const res = run(buildRotationInstallScript({ user: process.env["USER"] ?? "nobody", path: file, line: KEY_A }));
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("INSTALLED");
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(`${KEY_A}\n`);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(dir).toBeTruthy();
    }));

  it("is idempotent: the same material with a different comment is not duplicated", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      const again = run(
        buildRotationInstallScript({
          user,
          path: file,
          line: authorizedKeysLine(KEY_A, "rackmap-rotation:p1.r2@host"),
        }),
      );
      expect(again.stdout).toContain("ALREADY_PRESENT");
      expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
    }));

  it("appends without disturbing foreign keys", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      writeFileSync(file, readFileSync(file, "utf8") + FOREIGN + "\n");
      run(buildRotationInstallScript({ user, path: file, line: KEY_B }));
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[1]).toBe(FOREIGN);
    }));

  it("reports the resulting file hash", () =>
    withHost(({ file, run }) => {
      const res = run(
        buildRotationInstallScript({ user: process.env["USER"] ?? "nobody", path: file, line: KEY_A }),
      );
      expect(parseFileSha(res.stdout)).toMatch(/^[0-9a-f]{64}$/);
    }));

  it("fails loudly when the directory cannot be created", () =>
    withHost(({ dir, run }) => {
      // A path under a file, not a directory: mkdir must fail and say so.
      const blocker = path.join(dir, "blocker");
      writeFileSync(blocker, "x");
      const res = run(
        buildRotationInstallScript({
          user: process.env["USER"] ?? "nobody",
          path: path.join(blocker, ".ssh", "authorized_keys"),
          line: KEY_A,
        }),
      );
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain("Cannot create");
    }));
});

describe("remove script on a real shell", () => {
  it("removes exactly its own line and preserves everything else", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      writeFileSync(file, `# a comment sshd tolerates\n` + readFileSync(file, "utf8") + FOREIGN + "\n\n");
      const sha = parseProbeOutput(run(buildRotationProbeScript({ user, path: file })).stdout)!.fileSha256;
      const res = run(buildRotationRemoveScript({ user, path: file, publicKey: KEY_A, expectedSha256: sha }));
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("REMOVED");
      const left = readFileSync(file, "utf8");
      expect(left).not.toContain("WE31KHuGdjBZDg");
      expect(left).toContain("a comment sshd tolerates");
      expect(left).toContain("thirdparty@laptop");
      expect(parseFileSha(res.stdout)).toMatch(/^[0-9a-f]{64}$/);
    }));

  it("refuses to act when the file changed after the guard hash was taken", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      const sha = parseProbeOutput(run(buildRotationProbeScript({ user, path: file })).stdout)!.fileSha256;
      writeFileSync(file, readFileSync(file, "utf8") + FOREIGN + "\n");
      const before = readFileSync(file, "utf8");
      const res = run(buildRotationRemoveScript({ user, path: file, publicKey: KEY_A, expectedSha256: sha }));
      expect(res.exitCode).toBe(ROTATION_CONCURRENT_MODIFICATION_EXIT);
      expect(res.stderr).toContain("changed during the run");
      expect(readFileSync(file, "utf8")).toBe(before);
    }));

  it("refuses to leave the file with no usable key", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      const sha = parseProbeOutput(run(buildRotationProbeScript({ user, path: file })).stdout)!.fileSha256;
      const res = run(buildRotationRemoveScript({ user, path: file, publicKey: KEY_A, expectedSha256: sha }));
      expect(res.exitCode).toBe(ROTATION_ONLY_KEY_EXIT);
      expect(res.stderr).toContain("no usable key");
      expect(readFileSync(file, "utf8")).toContain("WE31KHuGdjBZDg");
    }));

  it("treats an already-absent key as success", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      const sha = parseProbeOutput(run(buildRotationProbeScript({ user, path: file })).stdout)!.fileSha256;
      const res = run(buildRotationRemoveScript({ user, path: file, publicKey: KEY_B, expectedSha256: sha }));
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("ABSENT");
      expect(readFileSync(file, "utf8")).toContain("WE31KHuGdjBZDg");
    }));

  it("treats a deleted file as absent rather than an error", () =>
    withHost(({ file, run }) => {
      const res = run(buildRotationRemoveScript({ user: process.env["USER"] ?? "nobody", path: file, publicKey: KEY_A }));
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("ABSENT");
    }));

  it("matches on key material even when the comment on the host differs", () =>
    withHost(({ file, run }) => {
      const user = process.env["USER"] ?? "nobody";
      run(buildRotationInstallScript({ user, path: file, line: KEY_A }));
      run(buildRotationInstallScript({ user, path: file, line: KEY_B }));
      // Somebody rewrote the comments in the meantime: matching must not depend on them.
      const material = KEY_A.split(/\s+/).slice(0, 2).join(" ");
      const materialB = KEY_B.split(/\s+/).slice(0, 2).join(" ");
      const rewritten = `${material} someone-elses-comment\n${materialB} another comment\n`;
      writeFileSync(file, rewritten, { mode: 0o600 });
      const sha = parseProbeOutput(run(buildRotationProbeScript({ user, path: file })).stdout)!.fileSha256;
      const res = run(buildRotationRemoveScript({ user, path: file, publicKey: KEY_A, expectedSha256: sha }));
      expect(res.stdout).toContain("REMOVED");
      const after = readFileSync(file, "utf8");
      expect(after).not.toContain("WE31KHuGdjBZDg");
      expect(after).toContain("AwtNo5qyHJ");
    }));

  it("requires a wellformed guard hash", () => {
    expect(() =>
      buildRotationRemoveScript({ user: "bob", path: "/home/bob/.ssh/keys", publicKey: KEY_A, expectedSha256: "nothex" }),
    ).toThrow(/lowercase hex/);
    expect(() =>
      buildRotationRemoveScript({ user: "bob", path: "/home/bob/.ssh/keys", publicKey: "garbage" }),
    ).toThrow(/authorized_keys line/);
  });
});

describe("chpasswd step", () => {
  it("pipes user:password and never puts the secret in argv", () => {
    const script = buildChpasswdStep("deploy", "Sup3r-Secret!xyz");
    expect(script).toContain("chpasswd");
    expect(script).toContain("Sup3r-Secret!xyz");
    expect(script).not.toMatch(/chpasswd\s+\S*Sup3r/);
    // /usr/sbin is where chpasswd actually lives and it is often off PATH.
    expect(script).toContain("/usr/sbin");
  });

  it("refuses a secret containing a line break, which would set another account", () => {
    expect(() => buildChpasswdStep("deploy", "line1\nroot:evil")).toThrow(/remote shell command/);
    expect(() => buildChpasswdStep("de\nploy", "secret")).toThrow();
  });
});

describe("sshd port script", () => {
  it("writes a single Port line backed up and validated before reload", () => {
    const script = buildRotationPortScript(2222);
    expect(script).toContain("Port ");
    expect(script).toContain("2222");
    expect(script).toContain(".rackmap-bak");
    expect(script).toContain("-t"); // sshd -t validation
    expect(script).toContain("reload");
    // One outage class this defends against: a stale second listener.
    expect(script).toMatch(/if \(\$1 == "Port"\)/);
  });

  it("validates the port and the service name", () => {
    expect(() => buildRotationPortScript(0)).toThrow(/between 1 and 65535/);
    expect(() => buildRotationPortScript(70000)).toThrow(/between 1 and 65535/);
    expect(() => buildRotationPortScript(22, "sshd; rm -rf /")).toThrow(/service name/);
  });
});
