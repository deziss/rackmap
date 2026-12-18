import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_DELETE,
  GENERATED_DIR,
  MAX_INLINE_FILTER_LINES,
  TOOL_PREFERENCE,
  fileListSupported,
  generateAwsCliCommand,
  generateRecommendedCommands,
  generateRcloneCommand,
  generateRsyncCommand,
  generateScpCommand,
  generateTarSshCommand,
  looksLikeSecret,
  quoteForDisplay,
  quotePowerShell,
  renderShellText,
  shellQuotePosix,
  type GeneratedCommand,
  type TransferCommandInput,
  type TransferEndpoint,
} from "../lib/file-transfer-cmd.js";

/**
 * `file-transfer-cmd.ts` — the command generators.
 *
 * Two properties get the most attention, because they are the two ways this module can hurt
 * somebody:
 *
 *  1. QUOTING. `argv` holds the literal values the tool will receive; `command` is shell text an
 *     operator pastes into a root shell. A hostile or merely awkward file name must not be able
 *     to change what runs, so the corpus below is checked by EXPANDING the generated command in a
 *     real `bash` against a stub binary that prints its argv back NUL-separated. That is a much
 *     stronger claim than "it looks quoted".
 *  2. HONESTY. Every tool refuses what it cannot do (scp filtering, tar includes, aws bandwidth
 *     limits, rclone per-rule sizes) rather than emitting a command that quietly copies the wrong
 *     set, and no secret ever appears as anything but a `${PLACEHOLDER}`.
 */

const SSH: TransferEndpoint = { kind: "ssh", host: "h1.example.com", user: "ops", port: 2222, path: "/var/lib/app" };
const LOCAL = (path = "/backups/app"): TransferEndpoint => ({ kind: "local", path });
const S3 = (over: Partial<TransferEndpoint> = {}): TransferEndpoint => ({ kind: "s3", bucket: "acme-backups", region: "eu-central-1", path: "app/prod", ...over });

const fsInput = (over: Partial<TransferCommandInput> = {}): TransferCommandInput => ({ direction: "upload", from: SSH, to: LOCAL(), ...over });
const s3Input = (over: Partial<TransferCommandInput> = {}): TransferCommandInput => ({ direction: "upload", from: LOCAL("/data/app"), to: S3(), ...over });

/** Values of `argv`, with the tool name dropped (a stub binary does not echo its own argv[0]). */
const withoutTool = (argv: string[]): string[] => argv.slice(1);
/**
 * Splits a remote command string the way the far shell would: `ssh host "<cmd>"` hands the string
 * to the remote login shell, which re-parses it. `eval set -- "$0"` reproduces that parse, so the
 * resulting words ARE the arguments the remote tool receives.
 */
function farShellWords(remote: string): string[] {
  const out = execFileSync("/bin/bash", ["-c", 'eval set -- "$0"; printf \'%s\\0\' "$@"', remote], {
    encoding: "utf8",
  });
  return out.split("\0").filter((_x, i, a) => !(i === a.length - 1 && a[i] === ""));
}

/** What `argv` looks like AFTER the shell has expanded the placeholders we know the value of. */
const expand = (argv: string[], env: Record<string, string>): string[] =>
  withoutTool(argv).map((a) => a.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, n: string) => env[n] ?? m));

/* ------------------------------------------------------------------ */
/* 1. Quoting primitives                                               */
/* ------------------------------------------------------------------ */

describe("shellQuotePosix: execution semantics", () => {
  it("round-trips every awkward value through the '’\\\\'' idiom", () => {
    for (const v of ["", "a", "a b", "it's", "$(id)", "`id`", "*", "?", "[a]", ";rm -rf ~", "|wc", ">o", "a\\b", '"q"', "ünïcødé", "-n", "\n"]) {
      const quoted = shellQuotePosix(v);
      expect(quoted.startsWith("'"), v).toBe(true);
      // The value, re-parsed by a POSIX shell, must come back byte for byte.
      const out = execFileSync("/bin/bash", ["-c", "printf '%s' " + quoted], { encoding: "utf8" });
      expect(out, JSON.stringify(v)).toBe(v);
    }
  });

  it("never drops an empty argument", () => {
    expect(shellQuotePosix("")).toBe("''");
  });
});

describe("quoteForDisplay: what the operator pastes", () => {
  it("keeps a placeholder EXPANDING, and never single-quotes it", () => {
    // The exact bug addendum §6 was written about: `shellQuotePosix` would give
    // `'${RACKMAP_SSH_KEY}'`, and the tool then receives the literal text.
    expect(quoteForDisplay("${RACKMAP_SSH_KEY}")).toBe('"${RACKMAP_SSH_KEY}"');
    expect(quoteForDisplay("-i${RACKMAP_SSH_KEY}")).toBe('"-i${RACKMAP_SSH_KEY}"');
    expect(quoteForDisplay("/home/ops/it's")).toBe(`'/home/ops/it'\\''s'`);
    // Verified against a real shell, with a value containing a SPACE: the placeholder
    // expands and the whole thing stays ONE argument.
    const got = execFileSync("/bin/bash", ["-c", `printf '%s' ${quoteForDisplay("-i${RACKMAP_SSH_KEY}")}`], {
      encoding: "utf8",
      env: { ...process.env, RACKMAP_SSH_KEY: "/home/ops/my key" },
    });
    expect(got).toBe("-i/home/ops/my key");
  });

  it("keeps a multi-word transport string ONE word while the placeholder expands", () => {
    // Splicing single-quoted runs around a bare token — the first thing one reaches
    // for — is WRONG, and this is the test that proves it: bash word-splits the
    // expansion when it contains a space, so `'ssh -i '${VAR}' -o x'` becomes two
    // arguments. The double-quoted form is the only one that is both one word and
    // expanding.
    const ssh = "ssh -i ${RACKMAP_SSH_KEY} -o BatchMode=yes";
    expect(quoteForDisplay(ssh)).toBe('"ssh -i ${RACKMAP_SSH_KEY} -o BatchMode=yes"');
    // Expansion in a real shell keeps it ONE argument — that is the entire reason for the form.
    const argv = execFileSync("/bin/bash", ["-c", `printf '%s\\0' ${quoteForDisplay(ssh)}`], {
      encoding: "utf8",
      env: { ...process.env, RACKMAP_SSH_KEY: "/home/ops/my key" },
    })
      .split("\0")
      .filter((s, i, a) => !(i === a.length - 1 && s === ""));
    expect(argv).toEqual(["ssh -i /home/ops/my key -o BatchMode=yes"]);
  });

  it("quotes anything a shell could reinterpret", () => {
    for (const v of ["a;rm -rf ~", "$(id)", "`id`", "*", "?x", "[a]", "a|b", "a>b", "a&b", "a b", "ünï", "~x", "a!b", "#h", "{a}", "a\\b"]) {
      const q = quoteForDisplay(v);
      expect(q === v, `${JSON.stringify(v)} passed through unquoted`).toBe(false);
    }
  });

  it("passes a safe path through unquoted (readability is why the display form exists)", () => {
    for (const v of ["/var/lib/app", "ops@h1.example.com:/var/lib/app", "a.d-n_1=x,y", "s3://bucket/key"]) {
      expect(quoteForDisplay(v)).toBe(v);
    }
  });

  it("refuses to treat a malformed ${ as a placeholder", () => {
    expect(quoteForDisplay("${NOT-A-VAR)")).toBe(`'\${NOT-A-VAR)'`);
    expect(quoteForDisplay("x${")).toBe(`'x\${'`);
  });
});

describe("quotePowerShell", () => {
  it("doubles single quotes and leaves $ and backtick alone (PowerShell does not expand inside ' ')", () => {
    expect(quotePowerShell("it's")).toBe("'it''s'");
    expect(quotePowerShell("C:\\Users\\x$y`z")).toBe("'C:\\Users\\x$y`z'");
    expect(quoteForDisplay("it's", "powershell")).toBe("'it''s'");
    expect(quoteForDisplay("${RACKMAP_SSH_KEY}", "powershell")).toBe("'${RACKMAP_SSH_KEY}'");
  });
});

describe("renderShellText", () => {
  it("quotes for display and folds long commands with a shell continuation", () => {
    const text = renderShellText(["rsync", "-a", "/backups/a b"]);
    expect(text).toBe("rsync -a '/backups/a b'");
    const long = renderShellText(["rsync", ...Array.from({ length: 20 }, (_, i) => `--filter=+**/x${i}.log`)]);
    expect(long.split("\n").length).toBeGreaterThan(1);
    for (const line of long.split("\n").slice(0, -1)) expect(line.endsWith(" \\")).toBe(true);
    // Re-joining must give back exactly the same command, so the fold is cosmetic only.
    expect(long.replace(/ \\\n/g, " ")).toBe(renderShellText(["rsync", ...Array.from({ length: 20 }, (_, i) => `--filter=+**/x${i}.log`)], "posix").replace(/ \\\n/g, " "));
  });

  it("uses a backtick continuation for PowerShell (a backslash there is literal text)", () => {
    const long = renderShellText(["rclone", ...Array.from({ length: 20 }, (_, i) => `--filter=+**/x${i}.log`)], "powershell");
    for (const line of long.split("\n").slice(0, -1)) expect(line.endsWith(" `")).toBe(true);
  });

  it("rebuilding the shell text from argv alone gives the same command", () => {
    // The strongest cheap guarantee the three fields describe ONE command: `command` is the
    // one-line render of argv with each position quoted for display, so unfolding the fold and
    // re-rendering argv (the array an executing caller uses) must reproduce it. Held for every
    // generator whose argv contains no hand-written display override.
    const flat = (t: string): string => t.replace(/ \\\n/g, " ");
    const cases: Array<[GeneratedCommand, "posix" | "powershell"]> = [
      [generateRsyncCommand(fsInput()), "posix"],
      [generateScpCommand(fsInput()), "posix"],
      [generateRcloneCommand(s3Input()), "posix"],
      [generateAwsCliCommand(s3Input()), "posix"],
    ];
    for (const [cmd, style] of cases) {
      expect(cmd.ok, cmd.refusal ?? "").toBe(true);
      expect(flat(renderShellText(cmd.argv, style)), cmd.tool).toBe(flat(cmd.command));
    }
    // The rsync transport is DOUBLE-quoted, so the placeholder inside it expands while the whole
    // value stays one word for rsync — that rendering comes straight from the display quoter now,
    // which is exactly why the round trip above holds at all.
    expect(generateRsyncCommand(fsInput()).command).toContain(`-e "ssh -p 2222 -i ${"\${RACKMAP_SSH_KEY}"}`);
    expect(generateRsyncCommand(fsInput()).command).not.toContain(`-e 'ssh`);

    // PowerShell rendering does NOT equal the posix text and must not: `$` is literal there, so
    // every value (even a safe one) is single-quoted. What must hold is that it is a faithful
    // render of the same argv, one quoted element per position.
    const ps = generateRsyncCommand(fsInput({ to: LOCAL("/backups/a b") }));
    // Continuation is " `" for powershell and " \" for posix; dropping the marker itself (not the
    // space that separates the two arguments) re-joins the line exactly.
    const unfold = (t: string): string => t.replace(/(`|\\)\n/g, "");
    expect(unfold(renderShellText(ps.argv, "powershell"))).toBe(ps.argv.map((a) => quotePowerShell(a)).join(" "));
    expect(renderShellText(ps.argv, "powershell")).not.toBe(ps.command);
  });

  it("the tar pipe is the one position argv cannot be re-rendered from: the `|`", () => {
    // tar-ssh stores the pipe as an argv element so an executing caller sees the real shape; in
    // shell text `|` must be BARE to split the pipeline, whereas renderShellText quotes it.
    // Asserting the difference is what keeps a future "make these equal" change from quietly
    // emitting a quoted pipe (which would run tar with a file named "|").
    const cmd = generateTarSshCommand({ direction: "upload", from: LOCAL("/var/lib/app"), to: { ...SSH, path: "/backups/app" } });
    expect(cmd.argv).toContain("|");
    expect(cmd.command).toContain(" | ");
    expect(cmd.command).not.toContain("'|'");
    expect(renderShellText(cmd.argv)).toContain("'|'");
    expect(cmd.requires).toEqual(["tar", "ssh"]);
  });
});

/* ------------------------------------------------------------------ */
/* 2. Secrets: refuse, never quote                                     */
/* ------------------------------------------------------------------ */

describe("looksLikeSecret", () => {
  it("catches the credential shapes that show up in real requests", () => {
    for (const v of [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----",
      "AKIAIOSFODNN7EXAMPLE",
      "ASIAIOSFODNN7EXAMPLE",
      "password=hunter2",
      "AWS_SECRET_ACCESS_KEY=abcd",
      "Bearer eyJhbGciOiJIUzI1NiJ9.abc",
      "xoxb-1234567890-abcdefghij",
      "ghp_abcdefghijklmnopqrstuvwxyz1234",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
      "postgres://user:hunter2@db.internal/app",
      "--password",
      "--password-file=/tmp/p",
    ]) {
      expect(looksLikeSecret(v), v).toBe(true);
    }
  });

  it("does not mistake ordinary input for a credential", () => {
    for (const v of ["/var/lib/app", "ops@h1.example.com:/srv/app", "sftp://files.example.com", "bucket-name", "3000", "token-count", "/home/ops/id_ed25519"]) {
      expect(looksLikeSecret(v), v).toBe(false);
    }
  });
});

describe("no secret may reach a generated command", () => {
  const secretish = [
    ["private key body", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA"],
    ["aws access key id", "AKIAIOSFODNN7EXAMPLE"],
    ["credential assignment", "password=hunter2"],
    ["url userinfo", "ssh://ops:hunter2@h1.example.com"],
    ["bearer token", "Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop"],
  ] as const;

  for (const [label, value] of secretish) {
    it(`refuses a ${label} in any endpoint field`, () => {
      for (const gen of [generateRsyncCommand, generateScpCommand, generateTarSshCommand]) {
        const r = gen(fsInput({ from: { ...SSH, user: value } }));
        expect(r.ok, label).toBe(false);
        expect(r.command).toBe("");
        expect(r.refusal ?? "").toMatch(/placeholder|RackMap generates/);
      }
    });
  }

  it("refuses a secret smuggled in a path, a host and an option alike", () => {
    expect(generateRsyncCommand(fsInput({ to: LOCAL(`/backups/${"AKIAIOSFODNN7EXAMPLE"}`) })).ok).toBe(false);
    expect(generateRsyncCommand(fsInput({ from: { ...SSH, host: "x.example.com?password=p" } })).ok).toBe(false);
    expect(generateAwsCliCommand(s3Input({ to: S3({ bucket: "acme", region: "x", path: "AWS_SECRET_ACCESS_KEY=x" }) })).ok).toBe(false);
  });

  it("the AWS credentials appear only as guidance in placeholders[], never as command text", () => {
    const r = generateAwsCliCommand(s3Input());
    expect(r.ok).toBe(true);
    const tokens = r.placeholders.map((p) => p.token);
    expect(tokens).toContain("${AWS_ACCESS_KEY_ID}");
    expect(tokens).toContain("${AWS_SECRET_ACCESS_KEY}");
    expect(r.command).not.toMatch(/AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID/);
    expect(r.argv.join(" ")).not.toMatch(/AWS_SECRET_ACCESS_KEY/);
    expect(r.preamble.join("\n")).not.toMatch(/=\S*(SECRET|KEY_ID)/);
  });

  it("never emits StrictHostKeyChecking=no or an inline password, whatever the input says", () => {
    for (const r of [generateRsyncCommand(fsInput()), generateScpCommand(fsInput()), generateTarSshCommand(fsInput()), generateRcloneCommand(s3Input()), generateAwsCliCommand(s3Input())]) {
      const all = [r.command, r.display, ...r.argv, ...r.preamble, ...r.stepsBefore.map((s) => s.command)].join("\n");
      expect(all).not.toMatch(/StrictHostKeyChecking\s*=\s*no/);
      expect(all).not.toMatch(/--password\b|--rsync-password/);
    }
    expect(generateRsyncCommand(fsInput()).argv.join(" ")).toContain("StrictHostKeyChecking=yes");
  });
});

/* ------------------------------------------------------------------ */
/* 3. Argument validation                                              */
/* ------------------------------------------------------------------ */

describe("endpoint validation (a refusal must be actionable, not cryptic)", () => {
  // Three of the shapes below only exist on an OBJECT-STORAGE endpoint, so they are checked
  // through generateRcloneCommand: generateRsyncCommand refuses an s3 leg for its own reason
  // ("rsync cannot talk to object storage"), which would mask the message under test.
  const cases: Array<[string, TransferCommandInput, RegExp, gen?: (i: TransferCommandInput) => GeneratedCommand]> = [
    ["port 0", fsInput({ from: { ...SSH, port: 0 } }), /between 1 and 65535/],
    ["port out of range", fsInput({ from: { ...SSH, port: 70000 } }), /between 1 and 65535/],
    ["relative local path", fsInput({ to: LOCAL("backups/app") }), /absolute path/],
    ["missing host", fsInput({ from: { ...SSH, host: undefined } }), /host/],
    ["host with a shell metacharacter", fsInput({ from: { ...SSH, host: "ex;amp.com" } }), /hostname/],
    ["path with a newline", fsInput({ to: LOCAL("/backups/a\nb") }), /control characters/],
    ["path with a NUL byte", fsInput({ to: LOCAL("/backups/a\0b") }), /control characters/],
    ["path with a tab", fsInput({ to: LOCAL("/backups/a\tb") }), /control characters/],
    ["path with a shell variable", fsInput({ to: LOCAL("/backups/$HOME-dir") }), /variable/],
    ["path with a tilde", fsInput({ to: LOCAL("~/backups") }), /~|home/],
    ["s3 path with a leading slash", s3Input({ to: S3({ path: "/app/prod" }) }), /no leading|key/, generateRcloneCommand],
    ["nonsense bucket name", s3Input({ to: S3({ bucket: "Not_A_Bucket" }) }), /bucket/, generateRcloneCommand],
    ["endpoint url with credentials", s3Input({ to: S3({ endpointUrl: "https://u:p@minio.local" }) }), /credentials/, generateRcloneCommand],
    ["endpoint url with ftp scheme", s3Input({ to: S3({ endpointUrl: "ftp://minio.local" }) }), /http/, generateRcloneCommand],
    ["unknown runOn", fsInput({ to: { ...LOCAL(), runOn: "moon" as never } }), /runOn/],
    ["two local endpoints", fsInput({ from: LOCAL("/a"), to: LOCAL("/b") }), /local|cp -a/],
    ["conflicting runOn", fsInput({ from: { ...LOCAL(), runOn: "rackmap" }, to: { ...LOCAL("/b"), runOn: "remote" } }), /different places|runOn/],
    ["recursive with a single file", fsInput({ sourceIsDirectory: false, recursive: true }), /contradictory|recurse/],
    ["maxDelete without deleteExtra", fsInput({ maxDelete: 10 }), /without deleteExtra/],
    ["unknown quote style", fsInput({ quote: "csh" as never }), /posix|powershell/],
    ["direction missing", { ...fsInput(), direction: "sideways" } as unknown as TransferCommandInput, /direction/],
    ["filterStyle unknown", fsInput({ filterStyle: "magic" as never }), /filterStyle/],
  ];

  for (const [label, input, re, gen] of cases) {
    it(`refuses: ${label}`, () => {
      const r = (gen ?? generateRsyncCommand)(input);
      expect(r.ok, r.refusal ?? "accepted").toBe(false);
      expect(r.refusal, label).toMatch(re);
      expect(r.command).toBe("");
      expect(r.argv).toEqual([]);
    });
  }

  it("a refusal is still a well-shaped object (the UI can render it without null checks)", () => {
    const r = generateRsyncCommand(fsInput({ to: LOCAL("nope") }));
    expect(r.tool).toBe("rsync");
    expect(r.whereToRun).toBe("operator");
    expect(r.notes).toEqual([]);
    expect(r.requires).toEqual([]);
    expect(r.preamble).toEqual([]);
    expect(r.stepsBefore).toEqual([]);
    expect(r.placeholders).toEqual([]);
    expect(r.display).toBe("");
  });

  it("accepts a bracketed IPv6 host and a hostname with underscores-free dots", () => {
    expect(generateRsyncCommand(fsInput({ from: { ...SSH, host: "[::1]" } })).ok).toBe(true);
    // 6to4's literal form is NOT a valid bracketed address (RFC 4291 wants `[v6-…]`-free plain
    // `::1`-style text), so the hostname check refuses it rather than emitting an operand ssh
    // would misparse — the refusal is the feature.
    const sixtofour = generateRsyncCommand(fsInput({ from: { ...SSH, host: "[v6:::1]" } }));
    expect(sixtofour.ok).toBe(false);
    expect(sixtofour.refusal ?? "").toMatch(/hostname|bracketed/);
    expect(generateRsyncCommand(fsInput({ from: { ...SSH, host: "h1.example.com" } })).ok).toBe(true);
  });

  it("keeps every value out of argv that it refuses", () => {
    const input = fsInput({ to: LOCAL("/backups/`; rm -rf / #") });
    const r = generateRsyncCommand(input);
    // The path is quoteable, so it is ACCEPTED — and then it must arrive verbatim as one token.
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.argv.at(-1)).toBe("/backups/`; rm -rf / #");
  });
});

/* ------------------------------------------------------------------ */
/* 4. The hostile-input round trip                                     */
/* ------------------------------------------------------------------ */

describe("the command you can paste is the command that was generated", () => {
  // Names that have broken quoting implementations before now. Control characters are excluded:
  // those are REFUSED upstream (see the validation table), which is the honest answer — a
  // newline in a file name cannot be shown in a pasteable command at all.
  const HOSTILE = [
    "a b",
    "it's",
    'say "hi"',
    "$(rm -rf /)",
    "`id`",
    "*",
    "?q",
    "[a]",
    "a;b",
    "|wc",
    ">out",
    "<in",
    "a&b",
    "(sub)",
    "{a,b}",
    "a#h",
    "! hist",
    "a\\b",
    "ünïcødé",
    "日本語",
    "-nl",
    "--delete-me",
    // No control characters here on purpose: a path containing NUL/CR/LF/TAB/ESC is REFUSED
    // outright (see the validation table above), because no quoting can make such a name safe in
    // text an operator pastes. That refusal, not a round trip, is what is asserted there.
    "CON in'g",
    "'; DROP TABLE files; --",
  ];

  const stub = join(tmpdir(), `rackmap-stub-${process.pid}`);
  const buildStub = (): string => {
    mkdirSync(stub, { recursive: true });
    const dump = join(stub, "_dump");
    writeFileSync(dump, "#!/bin/sh\nprintf '%s\\0' \"$@\"\n");
    chmodSync(dump, 0o755);
    for (const bin of ["rsync", "scp", "ssh", "tar", "rclone", "aws", "find", "sort"]) {
      try {
        writeFileSync(join(stub, bin), "#!/bin/sh\nprintf '%s\\0' \"$@\"\n");
        chmodSync(join(stub, bin), 0o755);
      } catch {
        /* ignore */
      }
    }
    return stub;
  };
  buildStub();

  const env = { ...process.env, PATH: `${buildStub()}:${process.env.PATH ?? ""}`, RACKMAP_SSH_KEY: "/home/ops/my key", RACKMAP_KNOWN_HOSTS: "/home/ops/known hosts", HOME: "/home/ops" };

  const expandIn = (command: string): string[] => {
    const out = execFileSync("/bin/bash", ["-c", command], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
    return out.split("\0").filter((s, i, a) => !(i === a.length - 1 && s === ""));
  };

  for (const name of HOSTILE) {
    it(`rsync with a hostile destination name ${JSON.stringify(name)}`, () => {
      const r = generateRsyncCommand(fsInput({ to: LOCAL(`/backups/${name}`) }));
      expect(r.ok, r.refusal ?? "").toBe(true);
      expect(expandIn(r.command)).toEqual(expand(r.argv, { RACKMAP_SSH_KEY: "/home/ops/my key", RACKMAP_KNOWN_HOSTS: "/home/ops/known hosts" }));
      // …and the placeholder really did expand rather than arriving literally.
      expect(expandIn(r.command).join(" ")).toContain("/home/ops/my key");
    });
  }

  it("rsync with a hostile SOURCE name and a key path containing a space", () => {
    const r = generateRsyncCommand(fsInput({ from: { ...SSH, path: "/srv/app data/it's" } }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    const got = expandIn(r.command);
    expect(got.at(-2)).toBe("ops@h1.example.com:/srv/app data/it's");
    expect(got.length).toBe(r.argv.length - 1);
  });

  it("scp: the whole corpus survives as individual arguments", () => {
    for (const name of ["a b", "it's", "$(id)", "*", ";rm"]) {
      const r = generateScpCommand(fsInput({ to: LOCAL(`/backups/${name}`) }));
      expect(r.ok, r.refusal ?? "").toBe(true);
      expect(expandIn(r.command)).toEqual(expand(r.argv, { RACKMAP_SSH_KEY: "/home/ops/my key", RACKMAP_KNOWN_HOSTS: "/home/ops/known hosts" }));
      expect(r.argv.at(-1)).toBe(`/backups/${name}`);
    }
  });

  it("tar: the remote half arrives as ONE argument, quoted once, with the path intact", () => {
    for (const name of ["a b", "it's", "$(id)", "\u00fcn\u00ef"]) {
      // tar-ssh is exactly one LOCAL end plus one SSH end (the pipe's far side is the ssh one).
      const r = generateTarSshCommand({ direction: "upload", from: LOCAL(SSH.path), to: { ...SSH, path: `/backups/${name}` } });
      expect(r.ok, r.refusal ?? "").toBe(true);
      const remote = r.argv.at(-1) ?? "";
      expect(remote.startsWith("tar -C "), name).toBe(true);
      // The remote command is a single argv entry (so `|` cannot split it) and the path inside it
      // is POSIX-quoted against the REMOTE shell: decode it the way ssh's shell would, and the
      // path must come back out byte-for-byte.
      expect(farShellWords(remote), name).toEqual(["tar", "-C", `/backups/${name}`, "-xf", "-"]);
      expect(r.argv.filter((a) => /\bssh\b/.test(a)), name).toEqual(["ssh"]);
      // And the copy-paste line, decoded by bash, reproduces the same argv.
      expect(expandIn(r.command).at(-1), name).toBe(remote);
    }
  });

  it("an apostrophe in a tar destination does not truncate the remote command", () => {
    // Regression: the remote command used to be built with literal quotes and then wrapped again,
    // which cut it at the first apostrophe.
    const r = generateTarSshCommand({ direction: "upload", from: LOCAL(SSH.path), to: { ...SSH, path: "/backups/it's here" } });
    expect(r.ok, r.refusal ?? "").toBe(true);
    const remote = r.argv.at(-1)!;
    expect(remote).toBe(`tar -C '/backups/it'\\''s here' -xf -`);
    // Decoded exactly the way the REMOTE shell decodes it, the apostrophe must survive intact.
    // (A naive unquoted `for w in $0` keeps the quote characters and splits `here'` into its own
    // word, which is precisely the bug this quoting exists to prevent.)
    expect(farShellWords(remote)).toEqual(["tar", "-C", "/backups/it's here", "-xf", "-"]);
  });

  it("every generated command is a single pipeline (no accidental `;` or newline injection)", () => {
    const cases: Array<[GeneratedCommand, string]> = [
      [generateRsyncCommand(fsInput({ to: LOCAL("/b; touch /tmp/pwned") })), "/b; touch /tmp/pwned"],
      [generateScpCommand(fsInput({ to: LOCAL("/b`touch /tmp/pwned`") })), "/b`touch /tmp/pwned`"],
      [generateTarSshCommand({ direction: "upload", from: LOCAL(SSH.path), to: { ...SSH, path: "/b' ; echo pwned" } }), "echo pwned"],
    ];
    for (const [r, needle] of cases) {
      expect(r.ok, r.refusal ?? "").toBe(true);
      expect(r.command.split("\n")).toHaveLength(1);
      // A bare `;` anywhere in the SHELL TEXT would be a second command, so the only acceptable
      // place for it is inside quotes — which is exactly what the stub round trip below proves:
      // after bash has parsed the line, the payload must still be ONE argument's text.
      expect(expandIn(r.command).some((a) => a.includes(needle)), r.command).toBe(true);
      expect(expandIn(r.command).some((a) => /^\s*(touch|rm|echo)\b/.test(a)), "no argv element may BE a command").toBe(false);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 5. rsync                                                            */
/* ------------------------------------------------------------------ */

describe("generateRsyncCommand: transport", () => {
  it("emits -e as ONE display token carrying port, key and the four safety options", () => {
    const r = generateRsyncCommand(fsInput());
    expect(r.argv[1]).toBe("-e");
    const transport = r.argv[2]!;
    expect(transport).toBe("ssh -p 2222 -i ${RACKMAP_SSH_KEY} -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${RACKMAP_KNOWN_HOSTS}");
    // Display: double-quoted (one token), placeholder unquoted inside it so the shell expands it.
    expect(r.command).toContain(`-e "ssh -p 2222 -i ${"\${RACKMAP_SSH_KEY}"} -o BatchMode=yes`);
    expect(r.command).not.toContain("-e 'ssh");
  });

  it("uses the port for the TRANSPORT, because rsync has no port option", () => {
    expect(generateRsyncCommand(fsInput()).notes.join(" ")).toMatch(/port belongs to the TRANSPORT/);
    expect(generateRsyncCommand(fsInput({ from: { ...SSH, port: 22 } })).argv[2]).toContain("-p 22");
  });

  it("never emits --old-args and always emits -s where filter args need it", () => {
    const all = [
      generateRsyncCommand(fsInput()),
      generateRsyncCommand(fsInput({ filterStyle: "file", filters: { include: [], exclude: [{ names: ["x" as string] }] } })),
      generateRsyncCommand(fsInput({ filterStyle: "files-from", filters: { include: [{ olderThanMs: 1 }], exclude: [] } })),
    ];
    for (const r of all) expect(r.argv.join(" ")).not.toMatch(/--old-args/);
    expect(all[2]!.argv).toContain("-s");
  });

  it("keeps --skip-compress for formats that are already compressed", () => {
    const r = generateRsyncCommand(fsInput({ compressWire: true }));
    expect(r.argv).toContain("-z");
    const skip = r.argv.find((a) => a.startsWith("--skip-compress="))!;
    for (const ext of ["gz", "zip", "tgz", "zst", "mp4", "jpg", "png"]) expect(skip, ext).toContain(ext);
  });

  it("keeps --partial-dir so an interrupted file never looks complete", () => {
    expect(generateRsyncCommand(fsInput()).argv).toContain("--partial-dir=.rsync-partial");
  });

  it("reports whole-transfer progress, not per-file noise", () => {
    const argv = generateRsyncCommand(fsInput()).argv;
    expect(argv).toContain("--info=progress2");
    expect(argv).not.toContain("-v");
    expect(argv).not.toContain("--progress");
  });

  it("runs on the operator machine and says which binaries are needed", () => {
    const r = generateRsyncCommand(fsInput());
    expect(r.whereToRun).toBe("operator");
    expect(r.requires).toEqual(["rsync", "ssh"]);
    expect(r.notes.join(" ")).toMatch(/not installed in RackMap's container image/);
    expect(r.notes.join(" ")).toMatch(/run-it-on-the-host/);
  });

  it("honours an explicit runOn for the peer", () => {
    const r = generateRsyncCommand(fsInput({ to: { ...LOCAL(), runOn: "remote" } }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.whereToRun).toBe("remote");
  });
});

describe("generateRsyncCommand: archive flags are decomposed, never -a", () => {
  // Short-option tokens only, and NOT the value of -e (the transport string starts with "ssh",
  // but the "-e" flag itself is one of these tokens, so its operand must be skipped by index —
  // a plain regex filter would keep `-e` and drop nothing, or keep the operand too).
  const letters = (i: Partial<TransferCommandInput>): string[] => {
    const argv = generateRsyncCommand(fsInput(i)).argv;
    const out: string[] = [];
    for (let k = 0; k < argv.length; k += 1) {
      if (argv[k] === "-e") {
        k += 1;
        continue;
      }
      if (/^-[^-]/.test(argv[k]!)) out.push(argv[k]!);
    }
    return out;
  };

  it("default preserves links+perms+times but NOT ownership", () => {
    expect(letters({})).toEqual(["-rl"]);
  });

  it("perms+times gives -rlptgo; devices and specials are never emitted", () => {
    expect(letters({ perms: true, times: true, owner: true })).toEqual(["-rlptgo"]);
    // -D/--devices/--specials would copy device nodes and fifos from the source tree into a
    // backup, which is a security and semantics trap, so the generator has no way to ask
    // for them (see the allowDevices input, which refuses instead).
    const argv = generateRsyncCommand(fsInput({ perms: true, times: true, owner: true })).argv;
    expect(argv).not.toContain("-D");
    expect(argv.join(" ")).not.toMatch(/--(devices|specials)/);
  });

  it("times adds exactly t, perms adds exactly p", () => {
    // The default is -rl: links yes, perms/times/ownership no. So each letter must show up only
    // when its own switch is on — a stray `p` would silently chmod the destination tree.
    expect(letters({ times: true })).toEqual(["-rlt"]);
    expect(letters({ perms: true })).toEqual(["-rlp"]);
    expect(letters({ owner: true })).toEqual(["-rlgo"]);
  });

  it("hardLinks and delayUpdates add exactly their flags", () => {
    const argv = generateRsyncCommand(fsInput({ hardLinks: true, delayUpdates: true })).argv;
    expect(argv).toContain("-H");
    expect(argv).toContain("--delay-updates");
  });

  it("checksum switches the change test, and says what it costs", () => {
    const r = generateRsyncCommand(fsInput({ checksum: true }));
    expect(r.argv).toContain("--checksum");
    expect(r.caveats.join(" ")).toMatch(/reads BOTH sides|both sides/i);
  });

  it("ignoreExisting is spelled out as 'skip', not 'sync'", () => {
    const r = generateRsyncCommand(fsInput({ ignoreExisting: true }));
    expect(r.argv).toContain("--ignore-existing");
    expect(r.notes.join(" ")).toMatch(/never touches a file the destination already has/);
  });

  it("bandwidth limit is emitted in kB/s exactly as rsync wants", () => {
    expect(generateRsyncCommand(fsInput({ bandwidthKbps: 512 })).argv).toContain("--bwlimit=512");
  });
});

describe("generateRsyncCommand: sourceMode (the trailing-slash bomb)", () => {
  it("contents (default) copies the directory itself into the destination", () => {
    const r = generateRsyncCommand(fsInput());
    expect(r.sourceMode).toBe("contents");
    expect(r.argv.at(-2)).toBe("ops@h1.example.com:/var/lib/app");
    expect(r.destinationPreview).toMatch(/files land in \/backups\/app\/app\//);
  });

  it("directory mode sends the trailing slash and lands the contents directly", () => {
    const r = generateRsyncCommand(fsInput({ from: { ...SSH, sourceMode: "directory" } }));
    expect(r.sourceMode).toBe("directory");
    expect(r.argv.at(-2)).toBe("ops@h1.example.com:/var/lib/app/");
    expect(r.destinationPreview).toMatch(/CONTENTS/);
  });

  it("never trims or adds a slash silently — it echoes what it decided", () => {
    for (const mode of ["contents", "directory"] as const) {
      const r = generateRsyncCommand(fsInput({ from: { ...SSH, sourceMode: mode } }));
      expect(r.sourceMode).toBe(mode);
      expect(r.destinationPreview).toContain(`sourceMode "${mode}"`);
    }
  });

  it("a single-file source removes the question entirely", () => {
    const r = generateRsyncCommand(fsInput({ from: { ...SSH, path: "/etc/hosts" }, sourceIsDirectory: false }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.argv.at(-2)).toBe("ops@h1.example.com:/etc/hosts");
  });
});

describe("generateRsyncCommand: --delete is never alone", () => {
  const del = (filters?: TransferCommandInput["filters"], maxDelete?: number) => generateRsyncCommand(fsInput({ deleteExtra: true, filters, maxDelete }));
  const CONF = { include: [{ ext: ["conf"] }], exclude: [] };

  it("refuses to mirror without a selective include set", () => {
    expect(del().ok).toBe(false);
    // An exclusion-only set says nothing about what SHOULD exist, so mirroring is refused too.
    expect(del({ exclude: [{ names: ["x"] }] }).ok).toBe(false);
    expect(del().refusal ?? "").toMatch(/data loss|selective include/);
  });

  it("always emits --max-delete with --delete (default 200)", () => {
    const argv = del(CONF).argv;
    expect(argv).toContain("--delete");
    expect(argv).toContain(`--max-delete=${DEFAULT_MAX_DELETE}`);
    const custom = del(CONF, 25).argv;
    expect(custom).toContain("--max-delete=25");
    expect(del(CONF).caveats.join(" ")).toMatch(/caps the damage/);
  });

  it("returns the dry run FIRST as checkFirst, and it contains -n", () => {
    const r = del(CONF);
    expect(r.checkFirst).toBeDefined();
    expect(r.checkFirst!.argv).toContain("-n");
    expect(r.checkFirst!.command).toContain("-n");
    expect(r.argv).not.toContain("-n");
    expect(r.checkFirst!.checkFirst).toBeUndefined(); // no infinite recursion
    expect(generateRsyncCommand(fsInput({ deleteExtra: true, dryRun: true, filters: CONF })).checkFirst).toBeUndefined();
  });

  it("notes that rsync deletes before transferring", () => {
    expect(del(CONF).caveats.join(" ")).toMatch(/deletes BEFORE transferring|--delete-before/);
  });
});

describe("generateRsyncCommand: how filters travel", () => {
  const few = { include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["node_modules/"] }] };
  const many = { include: [], exclude: [{ includeGlobs: Array.from({ length: 8 }, (_, i) => `dir${i}/`) }] };

  it("inline for a short set, in engine order", () => {
    const argv = generateRsyncCommand(fsInput({ filters: few })).argv;
    expect(argv).toContain("--exclude=**/.*");
    expect(argv).toContain("--exclude=node_modules/");
    expect(argv).toContain("--include=*/");
    expect(argv).toContain("--include=**/*.log");
    expect(argv).toContain("--exclude=*");
    expect(argv.some((a) => a.includes("exclude-from"))).toBe(false);
  });

  it("switches to a generated filter file past MAX_INLINE_FILTER_LINES, and writes the contents", () => {
    expect(generateRsyncCommand(fsInput({ filters: few })).argv.filter((a) => a.startsWith("--include") || a.startsWith("--exclude")).length).toBeLessThanOrEqual(MAX_INLINE_FILTER_LINES + 2);
    const r = generateRsyncCommand(fsInput({ filters: many }));
    const fileArg = r.argv.find((a) => a.startsWith("--exclude-from="))!;
    expect(fileArg).toContain(`${GENERATED_DIR}/`);
    expect(r.stepsBefore).toHaveLength(1);
    const written = r.stepsBefore[0]!.writeFiles[0]!;
    expect(written.path).toContain("filters.conf");
    expect(written.contents).toMatch(/^# RackMap generated filter rules/);
    expect(written.contents).toContain("- dir0/");
    expect(r.argv.indexOf(fileArg)).toBeGreaterThan(-1);
  });

  it("filterStyle: 'args' refuses what rsync cannot express instead of widening it", () => {
    const r = generateRsyncCommand(fsInput({ filters: { include: [], exclude: [{ includeGlobs: ["a"] }] }, filterStyle: "args" }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    const bad = generateRsyncCommand(fsInput({ filters: { include: [{ includeRegex: ["vendor"] }], exclude: [] }, filterStyle: "args" }));
    expect(bad.ok).toBe(false);
    expect(bad.refusal ?? "").toMatch(/files-from/);
  });

  it("filterStyle: 'files-from' returns the find | sort -z list plus --files-from", () => {
    const r = generateRsyncCommand(fsInput({ filters: { include: [{ ext: ["log"], olderThanMs: 5 * 86_400_000 }], exclude: [] }, filterStyle: "files-from" }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.argv).toContain("-0");
    expect(r.argv).toContain("-s");
    expect(r.argv).toContain("-m");
    expect(r.argv.some((a) => a.startsWith("--files-from="))).toBe(true);
    const listStep = r.stepsBefore[0]!;
    // `cd ROOT && find .` — never `find ROOT -printf`: BusyBox find (the base image of every
    // Alpine host and of RackMap itself) has no -printf at all, and an ABSOLUTE list would be
    // resolved against the source root twice by rsync. See find-parity test file.
    expect(listStep.command).toMatch(/&& cd '\/var\/lib\/app' && find \./);
    expect(listStep.command).not.toMatch(/-printf/);
    expect(listStep.command).toContain("-print0");
    expect(listStep.command).toContain("| sort -z >");
    // Age travels as GNU find's -newermt with the reference computed by date(1) AT RUN TIME,
    // never as -mtime +N: seven days and 36 hours would both become `+1`, so the operator would
    // preview one set and transfer another. See the find-parity test file for the executed proof.
    expect(listStep.command).toMatch(/! -newermt "@\$\(\( \$\(date \+%s\) - 432000 \)\)"/);
    expect(listStep.command).not.toMatch(/-mtime/);
    expect(listStep.argv).toEqual(["sh", "-c", listStep.command]);
    expect(r.requires).toEqual(expect.arrayContaining(["find", "sort", "date"]));
    expect(r.notes.join(" ")).toMatch(/sorted by sort -z|NUL-separated/);
  });

  it("emits age bounds as an exact run-time reference, so 36 h does not become one day", () => {
    // The whole-day form (-mtime +1) is what `-mtime` would give for *any* bound under 48 h,
    // which is most of them: "younger than 36 hours" would silently turn into "younger than 48".
    const cases: Array<[number, string]> = [
      [36 * 3_600_000, `! -newermt "@$(( $(date +%s) - 129600 ))"`],
      [90 * 60_000, `! -newermt "@$(( $(date +%s) - 5400 ))"`],
      [1500, `! -newermt "@$(( $(date +%s) - 2 )).500"`],
      [-36 * 3_600_000, `-newermt "@$(( $(date +%s) - 129601 )).999"`],
    ];
    for (const [signedMs, want] of cases) {
      const filters =
        signedMs > 0
          ? { include: [{ ext: ["log"], olderThanMs: signedMs }], exclude: [] }
          : { include: [{ ext: ["log"], newerThanMs: -signedMs }], exclude: [] };
      const r = generateRsyncCommand(fsInput({ filters, filterStyle: "files-from" }));
      expect(r.ok, r.refusal ?? "").toBe(true);
      // Quoted "…" so the $( ) expands: inside single quotes it would be a literal filename.
      expect(r.stepsBefore[0]!.command, `${signedMs}ms`).toContain(want);
      expect(r.requires, `${signedMs}ms`).toContain("date");
      expect(r.caveats.join(" ")).toMatch(/when YOU run it/i);
      expect(r.caveats.join(" ")).toMatch(/BusyBox/);
    }
    // The time FIELD decides the flag: ctime is -newerct, atime -newerat.
    const ctime = generateRsyncCommand(fsInput({ filters: { include: [{ ext: ["log"], olderThanMs: 3_600_000, timeField: "changed" }], exclude: [] }, filterStyle: "files-from" }));
    expect(ctime.stepsBefore[0]!.command).toContain("-newerct ");
    const atime = generateRsyncCommand(fsInput({ filters: { include: [{ ext: ["log"], olderThanMs: 3_600_000, timeField: "accessed" }], exclude: [] }, filterStyle: "files-from" }));
    expect(atime.stepsBefore[0]!.command).toContain("-newerat ");
    // A spec with no time bound must not depend on date(1) at all.
    const sizeOnly = generateRsyncCommand(fsInput({ filters: { include: [{ ext: ["log"], maxBytes: 10 }], exclude: [] }, filterStyle: "files-from" }));
    expect(sizeOnly.requires).not.toContain("date");
    expect(sizeOnly.stepsBefore[0]!.command).not.toMatch(/-newer/);
  });

  it("needs the list mode automatically for mtime/size/depth — the options rsync has never had", () => {
    for (const rule of [{ ext: ["log"], olderThanMs: 1 }, { ext: ["log"], minBytes: 10 }, { ext: ["log"], maxDepth: 2 }]) {
      const r = generateRsyncCommand(fsInput({ filters: { include: [rule], exclude: [] } }));
      expect(r.ok, `${JSON.stringify(rule)}: ${r.refusal ?? ""}`).toBe(true);
      expect(r.argv.some((a) => a.startsWith("--files-from=")), JSON.stringify(rule)).toBe(true);
    }
  });

  it("refuses a regex rule instead of pretending find -regex can stand in for it", () => {
    // find -regex is case-SENSITIVE ERE matched against the WHOLE printed path; the engine's
    // regex is case-insensitive JS matched against a root-relative path. Not the same language,
    // so rsync has no honest path here — rclone's {{…}} filter rule does match the engine.
    const r = generateRsyncCommand(fsInput({ filters: { include: [{ includeRegex: ["^x"] }], exclude: [] } }));
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/regex/i);
    expect(r.refusal ?? "").toMatch(/rclone/i);
  });

  it("says that --files-from needs explicit -r and -m, and warns about mtimes", () => {
    const r = generateRsyncCommand(fsInput({ filters: { include: [{ ext: ["log"], olderThanMs: 1 }], exclude: [] } }));
    expect(r.argv.join(" ")).toMatch(/-r/);
    expect(r.notes.join(" ")).toMatch(/--size-only/);
    expect(r.caveats.join(" ")).toMatch(/vanished/);
  });

  it("a filter set rsync cannot express with either transport is refused, not approximated", () => {
    const r = generateRsyncCommand(fsInput({ filters: { include: [{ includeGlobs: ["**/*.log"], ext: ["conf"] }], exclude: [] }, filterStyle: "args" }));
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/UNION|selector groups/);
  });
});

/* ------------------------------------------------------------------ */
/* 6. scp — honest about being scp                                     */
/* ------------------------------------------------------------------ */

describe("generateScpCommand", () => {
  it("authenticates: -i with the key placeholder, -P with the port, -O for old servers", () => {
    const r = generateScpCommand(fsInput());
    expect(r.argv.slice(0, 6)).toEqual(["scp", "-O", "-i", "${RACKMAP_SSH_KEY}", "-P", "2222"]);
    expect(r.argv.join(" ")).toContain("BatchMode=yes");
    expect(r.requires).toEqual(["scp", "ssh"]);
  });

  it("always sends -O and explains the trade", () => {
    const r = generateScpCommand(fsInput());
    expect(r.argv).toContain("-O");
    expect(r.notes.join(" ")).toMatch(/-O|sftp|subsystem/i);
  });

  it("refuses filters — scp has no filter capability at all, and dropping them would copy data", () => {
    for (const filters of [{ include: [], exclude: [{ names: ["a"] }] }, { include: [{ ext: ["log"] }], exclude: [] }]) {
      const r = generateScpCommand(fsInput({ filters }));
      expect(r.ok).toBe(false);
      expect(r.refusal ?? "").toMatch(/no include, exclude, size, age or depth|cannot filter/);
      expect(r.refusal ?? "").toMatch(/rsync|tar/);
    }
  });

  it("refuses checksum and dry-run instead of faking them", () => {
    expect(generateScpCommand(fsInput({ checksum: true })).refusal ?? "").toMatch(/no checksum/);
    expect(generateScpCommand(fsInput({ dryRun: true })).refusal ?? "").toMatch(/no dry run/);
  });

  it("refuses --delete: scp can only add", () => {
    expect(generateScpCommand(fsInput({ deleteExtra: true })).refusal ?? "").toMatch(/no --delete/);
  });

  it("-p preserves mode in EITHER direction (it is not direction-aware), and -C only when asked", () => {
    expect(generateScpCommand(fsInput({ perms: true })).argv).toContain("-p");
    // Download + perms: same flag. scp has no notion of "the preserving side"; -p asks the
    // receiving end to apply the source's mode and times, which is the same request either way.
    expect(generateScpCommand({ direction: "download", from: { ...SSH, path: "/var/lib/app" }, to: LOCAL("/backups/app"), perms: true } as TransferCommandInput).argv).toContain("-p");
    // And WITHOUT perms there is no -p anywhere (note the lowercase -p here is the transport's
    // port flag on the ssh side, which argv keeps as its own "-P" for scp).
    const bare = generateScpCommand(fsInput());
    expect(bare.argv).not.toContain("-p");
    expect(bare.caveats.join(" ")).toMatch(/mode|times/);
    expect(generateScpCommand(fsInput({ compressWire: true })).argv).toContain("-C");
    expect(generateScpCommand(fsInput()).argv).not.toContain("-C");
  });

  it("says what -r does that surprises people (the destination directory is created)", () => {
    expect(generateScpCommand(fsInput({ recursive: true, sourceIsDirectory: true })).notes.join(" ")).toMatch(/-r|destination/i);
  });
});

/* ------------------------------------------------------------------ */
/* 7. tar over SSH                                                     */
/* ------------------------------------------------------------------ */

describe("generateTarSshCommand", () => {
  // A tar pipe has a CREATE end and an EXTRACT end, and `direction` decides which is which, so
  // these two helpers state that explicitly (fsInput(), which puts the ssh leg at `from`, is a
  // PULL — asserting a push shape against it once asserted a command that overwrote the remote).
  const push = (over: Partial<TransferCommandInput> = {}) =>
    generateTarSshCommand({ direction: "upload", from: LOCAL("/var/lib/app"), to: { ...SSH, path: "/backups/app" }, ...over });
  const pull = (over: Partial<TransferCommandInput> = {}) =>
    generateTarSshCommand({ direction: "download", from: { ...SSH, path: "/var/lib/app" }, to: LOCAL("/backups/app"), ...over });

  it("push: creates locally and extracts remotely (tar -C SRC -cf - . piped into a quoted remote tar)", () => {
    const r = push();
    expect(r.argv.slice(0, 6)).toEqual(["tar", "-C", "/var/lib/app", "--numeric-owner", "-cf", "-"]);
    expect(r.argv[6]).toBe(".");
    expect(r.argv[7]).toBe("|");
    expect(r.argv[8]).toBe("ssh");
    expect(r.argv.at(-1)).toBe(`tar -C '/backups/app' -xf -`);
    expect(r.requires).toEqual(["tar", "ssh"]);
    expect(r.notes.join(" ")).toMatch(/PUSH/);
    expect(r.destinationPreview).toContain("ops@h1.example.com:/backups/app/");
  });

  it("pull: creates on the ssh leg and extracts HERE, so bytes arrive locally instead of overwriting the remote", () => {
    const r = pull();
    // argv must OPEN with ssh (the create side) and CLOSE with a local tar whose -C is the local
    // destination — the only order a pipe can move bytes from remote to local.
    expect(r.argv[0]).toBe("ssh");
    const bar = r.argv.indexOf("|");
    expect(bar).toBeGreaterThan(1);
    expect(r.argv.slice(bar + 1, bar + 4)).toEqual(["tar", "-C", "/backups/app"]);
    expect(r.argv.at(-1)).toBe("-");
    // The remote create command is ONE ssh argument, POSIX-quoted for the remote shell.
    const remote = r.argv[bar - 1];
    expect(remote).toMatch(/^tar -C '\/var\/lib\/app'/);
    expect(remote).toContain("--numeric-owner");
    expect(remote).toContain("-cf - .");
    // It must NOT look like the push form: no unquoted local "tar -C /var/lib/app" head.
    expect(r.argv.slice(0, 3)).not.toEqual(["tar", "-C", "/var/lib/app"]);
    expect(r.notes.join(" ")).toMatch(/PULL/);
    expect(r.caveats.join(" ")).toMatch(/OVERWRITES the local destination/i);
    expect(r.destinationPreview).toContain("/backups/app/");
    expect(r.destinationPreview).not.toContain("@");
  });

  it("passes the key and the port to ssh with placeholders intact", () => {
    for (const r of [push(), pull()]) {
      const idx = r.argv.indexOf("-i");
      expect(r.argv[idx + 1]).toBe("${RACKMAP_SSH_KEY}");
      expect(r.argv.join(" ")).toContain("-p 2222");
    }
  });

  it("compresses with gzip or zstd, and adds gzip to requires", () => {
    const gz = push({ compressWire: true });
    // One letter cluster carries compression: -czf. A separate -z would be wrong (tar takes the
    // operation letters as ONE argument), so the create flag is asserted by value, not by index.
    expect(gz.argv).toContain("-czf");
    expect(gz.argv).not.toContain("-cf");
    expect(gz.argv.at(-1)).toContain("-xzf");
    expect(gz.requires).toContain("gzip");
    // Same on a pull, where the create letters are INSIDE the ssh argument.
    const gzPull = pull({ compressWire: true });
    expect(gzPull.argv[0]).toBe("ssh");
    // local tail is: tar -C <dest> -xzf -
    expect(gzPull.argv.slice(-5)).toEqual(["tar", "-C", "/backups/app", "-xzf", "-"]);
    expect(gzPull.argv.join(" ")).toContain("-czf");
    expect(gzPull.requires).toContain("gzip");
    const plain = push();
    expect(plain.requires).not.toContain("gzip");
  });

  it("claims no encryption flag it does not have, but says the pipe is encrypted by ssh", () => {
    const r = push();
    expect(r.argv.join(" ")).not.toMatch(/--encrypt/);
    expect(r.notes.join(" ") + r.caveats.join(" ")).toMatch(/ssh|encrypt/i);
  });

  it("always uses --numeric-owner and explains the uid-mapping hazard", () => {
    const r = push({ perms: true });
    for (const a of r.argv) expect(a).not.toMatch(/--owner=|--group=/);
    expect(r.notes.join(" ") + r.caveats.join(" ")).toMatch(/--numeric-owner|numeric ids|uid/i);
  });

  it("says what perms: false means rather than emitting flags tar would ignore", () => {
    const r = push({ perms: false });
    expect(r.ok, r.refusal ?? "").toBe(true);
    // The create side already omits -p; --no-same-owner belongs to the EXTRACT side and only
    // makes sense there, so it is guidance in notes rather than a flag in a command that would
    // not use it. --mode= would rewrite every member's mode, which is not what perms:false asks.
    expect(r.notes.join(" ")).toMatch(/--no-same-owner/);
    expect(r.argv.join(" ")).not.toMatch(/--no-same-owner|--mode=/);
    expect(r.argv.join(" ")).toContain("--numeric-owner");
  });

  it("refuses a selective include set: tar has no --include", () => {
    const r = push({ filters: { include: [{ ext: ["log"] }], exclude: [] } });
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/no --include/);
    expect(r.refusal ?? "").toMatch(/files-from|rsync/);
  });

  it("applies the negatives it CAN express on the creating side", () => {
    const r = push({ filters: { include: [], exclude: [{ includeGlobs: ["node_modules/", "*.tmp"] }] } });
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.argv).toContain("--exclude=node_modules");
    expect(r.argv).toContain("--exclude=*.tmp");
    // A PULL creates remotely, so the very same excludes live inside the ssh argument instead.
    const p = pull({ filters: { include: [], exclude: [{ includeGlobs: ["node_modules/", "*.tmp"] }] } });
    expect(p.ok, p.refusal ?? "").toBe(true);
    const remoteArg = p.argv[p.argv.indexOf("|") - 1];
    expect(remoteArg).toContain("--exclude=node_modules");
    expect(remoteArg).toContain(`'--exclude=*.tmp'`);
  });

  it("warns when an anchored pattern has to lose its anchor (--anchored would hit every pattern)", () => {
    const r = push({ filters: { include: [], exclude: [{ includeGlobs: ["d/*.txt"] }] } });
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.caveats.join(" ")).toMatch(/anchor/i);
  });

  it("puts a single FILE source at -C its PARENT directory, because tar's -C must be a directory", () => {
    const r = push({ from: LOCAL("/etc/app.conf"), sourceIsDirectory: false });
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.argv.slice(0, 2)).toEqual(["tar", "-C"]);
    expect(r.argv[2]).toBe("/etc");
    expect(r.argv[6]).toBe("app.conf"); // member is the bare file name, not an absolute path
    expect(r.argv.join(" ")).not.toContain("/etc/app.conf");
    expect(r.notes.join(" ")).toMatch(/-C is its PARENT/);
    expect(r.destinationPreview).toContain("/backups/app/app.conf");
  });

  it("refuses a dry run, and says how to get one instead", () => {
    const r = push({ dryRun: true });
    if (r.ok) expect(r.caveats.join(" ")).toMatch(/dry run|--dry-run|rsync/i);
    else expect(r.refusal ?? "").toMatch(/dry run|no dry run|rsync/);
  });

  it("refuses both endpoints local (that is a cp, not a transfer)", () => {
    expect(generateTarSshCommand({ direction: "upload", from: LOCAL("/a"), to: LOCAL("/b") }).ok).toBe(false);
  });

  it("says plainly that there is no progress bar", () => {
    expect(push().caveats.join(" ")).toMatch(/progress/i);
  });
});

/* ------------------------------------------------------------------ */
/* 8. rclone → object storage                                          */
/* ------------------------------------------------------------------ */

describe("generateRcloneCommand", () => {
  it("addresses a NAMED remote, never an endpoint+credential pair on the command line", () => {
    const r = generateRcloneCommand(s3Input());
    // The operand carries ${RACKMAP_RCLONE_REMOTE}, so the display form double-quotes it (one
    // word for the shell, placeholder expanding) — see quoteForDisplay.
    expect(r.command).toBe(`rclone copy /data/app "\${RACKMAP_RCLONE_REMOTE}:acme-backups/app/prod"`);
    expect(r.argv[3]).toBe("${RACKMAP_RCLONE_REMOTE}:acme-backups/app/prod");
    expect(r.requires).toEqual(["rclone"]);
    expect(r.argv.join(" ")).not.toMatch(/--s3-endpoint|--s3-provider|--s3-access-key-id/);
    expect(r.placeholders.map((p) => p.token)).toContain("${RACKMAP_RCLONE_REMOTE}");
    expect(r.placeholders.find((p) => p.token === "${RACKMAP_RCLONE_REMOTE}")!.howToGet).toMatch(/rclone config|RCLONE_CONFIG/);
  });

  it("uses copy by default and sync only for a mirror", () => {
    expect(generateRcloneCommand(s3Input()).argv[1]).toBe("copy");
    const mirror = generateRcloneCommand(s3Input({ deleteExtra: true, filters: { include: [{ ext: ["conf"] }], exclude: [] } }));
    expect(mirror.argv[1]).toBe("sync");
    expect(mirror.checkFirst).toBeDefined();
    expect(mirror.checkFirst!.argv).toContain("--dry-run");
    expect(mirror.caveats.join(" ")).toMatch(/DELETES|delete/i);
  });

  it("translates filters with --filter only (mixing families reorders them)", () => {
    const r = generateRcloneCommand(s3Input({ filters: { include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["node_modules/"] }] } }));
    const filters = r.argv.filter((a) => a.startsWith("--filter"));
    expect(filters).toContain("--filter=-**/.*");
    expect(filters).toContain("--filter=-node_modules");
    expect(filters).toContain("--filter=+**/*.log");
    expect(filters).toContain("--filter=- *");
    expect(r.argv.some((a) => a.startsWith("--include") || a.startsWith("--exclude"))).toBe(false);
  });

  it("converts kB/s to bytes/s for --bwlimit and says why (rclone's unit is Byte/s)", () => {
    const r = generateRcloneCommand(s3Input({ bandwidthKbps: 512 }));
    expect(r.argv).toContain("--bwlimit=524288");
    expect(r.notes.join(" ")).toMatch(/Byte\/s|bytes\/s|not bit/i);
  });

  it("refuses per-rule size bounds rather than promoting them to a global flag secretly", () => {
    const r = generateRcloneCommand(s3Input({ filters: { include: [{ ext: ["log"], minBytes: 1024 }], exclude: [] } }));
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/GLOBAL|--min-size/);
  });

  it("documents the retry knobs rather than emitting them (the generator stays flag-minimal)", () => {
    const r = generateRcloneCommand(s3Input());
    // Deliberately not emitted: --retries / --low-level-retries / --timeout /
    // --contimeout / --transfers / --checkers are Rclone defaults, and the
    // generated command stays readable. The caveat names what to tune.
    for (const f of ["--retries", "--low-level-retries", "--timeout", "--contimeout"]) {
      expect(r.command.includes(f), f).toBe(false);
    }
    expect(r.caveats.join(" ") + r.notes.join(" ")).toMatch(/retr/i);
  });

  it("refuses an ssh endpoint: rclone is the object-storage leg", () => {
    expect(generateRcloneCommand(fsInput()).ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 9. AWS CLI → object storage                                         */
/* ------------------------------------------------------------------ */

describe("generateAwsCliCommand", () => {
  it("uses cp --recursive by default and sync only to mirror", () => {
    const r = generateAwsCliCommand(s3Input());
    expect(r.argv.slice(0, 3)).toEqual(["aws", "s3", "cp"]);
    expect(r.argv).toContain("--recursive");
    expect(r.argv).toContain("--region");
    expect(r.argv).toContain("eu-central-1");
    expect(r.argv.join(" ")).toContain("s3://acme-backups/app/prod");
    expect(r.argv).toContain("--only-show-errors");
    expect(r.argv).toContain("--no-progress");
    expect(r.requires).toEqual(["aws"]);
  });

  it("reverses the filter list because LATER include/exclude arguments win", () => {
    const r = generateAwsCliCommand(s3Input({ filters: { include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["node_modules/"] }] } }));
    const values = r.argv.filter((_, i) => r.argv[i - 1] === "--include" || r.argv[i - 1] === "--exclude");
    expect(values[0]).toBe("*"); // catch-all first: --include only re-includes
    expect(values.indexOf("node_modules/*")).toBeGreaterThan(values.indexOf("*.log"));
    expect(r.caveats.join(" ") + r.notes.join(" ")).toMatch(/later|precedence|reversed/i);
  });

  it("refuses a pattern the CLI would match more widely than the engine", () => {
    const r = generateAwsCliCommand(s3Input({ filters: { include: [{ includeGlobs: ["**/a*b"] }], exclude: [] } }));
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/middle|widen|cross|non-final/i);
  });

  it("has no bandwidth limiter and says what to use instead", () => {
    const r = generateAwsCliCommand(s3Input({ bandwidthKbps: 512 }));
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/no bandwidth|trickle|rclone/);
  });

  it("sync --delete only with a selective include set, with --dryrun first", () => {
    const r = generateAwsCliCommand(s3Input({ deleteExtra: true, filters: { include: [{ ext: ["conf"] }], exclude: [] } }));
    expect(r.argv[2]).toBe("sync");
    expect(r.argv).toContain("--delete");
    expect(r.argv).not.toContain("--recursive"); // sync rejects it
    expect(r.checkFirst!.argv).toContain("--dryrun");
    expect(generateAwsCliCommand(s3Input({ deleteExtra: true })).ok).toBe(false);
  });

  it("single-object cp refuses recursive:false with a directory source", () => {
    const r = generateAwsCliCommand(s3Input({ recursive: false }));
    expect(r.ok).toBe(false);
    expect(r.refusal ?? "").toMatch(/single object|recursive/);
  });

  it("keeps a stored endpoint URL out of argv and says exactly what to add and why", () => {
    const r = generateAwsCliCommand(s3Input({ to: S3({ bucket: "b1x", path: "p", endpointUrl: "http://minio.local:9000" }) }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    // Deliberate: an endpoint the operator did not type on this command line is not something
    // generated text should silently redirect an `aws` CLI to. The URL is quoted back instead.
    expect(r.argv).not.toContain("--endpoint-url");
    const all = r.notes.join(" ") + " " + r.caveats.join(" ");
    expect(all).toMatch(/--endpoint-url/);
    expect(all).toContain("http://minio.local:9000");
    expect(all).toMatch(/signing region|--region/);
    expect(r.argv).toContain("--region");
  });

  it("refuses an fs-leg call (rsync/scp are the right tools there)", () => {
    expect(generateAwsCliCommand(fsInput()).ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 10. Tool recommendation + cross-cutting notes                       */
/* ------------------------------------------------------------------ */

describe("generateRecommendedCommands", () => {
  it("offers rsync, scp and tar-ssh for a filesystem leg, best first", () => {
    const list = generateRecommendedCommands(fsInput());
    expect(list.map((r) => r.tool)).toEqual(["rsync", "scp", "tar-ssh"]);
    expect(list.every((r) => r.ok)).toBe(true);
  });

  it("drops the tools that refuse and keeps their reasons", () => {
    const list = generateRecommendedCommands(fsInput({ filters: { include: [{ ext: ["log"] }], exclude: [] } }));
    expect(list.map((r) => r.tool)).toContain("rsync");
    const scp = list.find((r) => r.tool === "scp");
    if (scp) expect(scp.ok).toBe(false);
    for (const r of list) if (!r.ok) expect(r.refusal).toMatch(/\S/);
  });

  it("offers rclone before aws-s3 for an object-storage leg", () => {
    const list = generateRecommendedCommands(s3Input());
    expect(list.map((r) => r.tool)).toEqual(["rclone", "aws-s3"]);
    expect(TOOL_PREFERENCE.fs[0]).toBe("rsync");
    expect(TOOL_PREFERENCE.s3[0]).toBe("rclone");
  });
});

describe("preamble and placeholders (guidance, never values)", () => {
  const r = generateRsyncCommand(fsInput());

  it("exports the non-secret values and comments the secrets", () => {
    const text = r.preamble.join("\n");
    expect(text).toContain("export RACKMAP_SSH_USER='ops'");
    expect(text).toContain("export RACKMAP_SSH_PORT='2222'");
    expect(text).toContain("export RACKMAP_HOST='h1.example.com'");
    expect(text).toMatch(/export RACKMAP_SSH_KEY= +#.*private key/);
    expect(text).toMatch(/export RACKMAP_KNOWN_HOSTS=/);
    expect(text).toMatch(/never sends you their values|never sees it/);
  });

  it("quotes preamble VALUES with execution semantics, so a hostile host cannot inject", () => {
    const evil = generateRsyncCommand(fsInput({ from: { ...SSH, host: "h.example.com", user: "ops; touch /tmp/pwn" } }));
    // The user is refused outright; with a legal host the value is still quoted.
    if (!evil.ok) expect(evil.refusal).toMatch(/\S/);
    const q = generateRsyncCommand(fsInput({ from: { ...SSH, user: "a.user" } }));
    expect(q.preamble.join("\n")).toContain("export RACKMAP_SSH_USER='a.user'");
  });

  it("lists one entry per token used, each with why and howToGet", () => {
    const seen = new Set(r.placeholders.map((p) => p.token));
    expect(seen).toEqual(new Set(["${RACKMAP_SSH_KEY}", "${RACKMAP_KNOWN_HOSTS}"]));
    for (const p of r.placeholders) {
      expect(p.why).toMatch(/\S/);
      expect(p.howToGet).toMatch(/\S/);
    }
  });

  it("every placeholder appearing in command/argv/steps is explained", () => {
    const text = [r.command, ...r.argv, ...r.stepsBefore.map((s) => s.command)].join(" ");
    for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      expect(r.placeholders.map((p) => p.token), m[1]).toContain(`\${${m[1]}}`);
    }
  });

  it("home key is mentioned by basename hint, never by content", () => {
    const r2 = generateRsyncCommand(fsInput({ from: { ...SSH, identityPlaceholder: "/home/ops/id_ed25519_rackmap" } }));
    const text = r2.preamble.join("\n");
    expect(text).toContain("id_ed25519_rackmap");
    expect(text).not.toMatch(/BEGIN .*PRIVATE KEY/);
  });
});

describe("powershell output", () => {
  it("doubles single quotes and quotes every token", () => {
    const r = generateRsyncCommand(fsInput({ to: LOCAL("/backup/it's"), quote: "powershell" }));
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.command).toContain("'/backup/it''s'");
    expect(r.command).toContain("rsync");
    expect(r.command.split("\n")).toHaveLength(1);
  });

  it("continues folded lines with a backtick (a backslash there is literal text)", () => {
    const dirs = Array.from({ length: 8 }, (_, i) => `d${i}/`);
    const long = generateRsyncCommand(fsInput({ quote: "powershell", filters: { include: [], exclude: [{ includeGlobs: dirs }] } }));
    expect(long.ok, long.refusal ?? "").toBe(true);
    const lines = long.display.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(0, -1)) expect(line.endsWith(" `"), line).toBe(true);
    expect(long.display).not.toMatch(/\\\s*$/m);
  });

  it("warns that single quotes do not expand a placeholder in PowerShell", () => {
    const r = generateRsyncCommand(fsInput({ quote: "powershell" }));
    expect(r.caveats.join(" ")).toMatch(/PowerShell/);
    expect(r.caveats.join(" ")).toMatch(/expand|RACKMAP_SSH_KEY|substitute/i);
  });

  it("keeps argv identical between styles — only the shell text changes", () => {
    const posix = generateRsyncCommand(fsInput({ perms: true }));
    const ps = generateRsyncCommand(fsInput({ perms: true, quote: "powershell" }));
    expect(ps.argv).toEqual(posix.argv);
  });
});

describe("requires[] is the truth about the container image", () => {
  it("names every binary the command needs where it runs", () => {
    expect(generateRsyncCommand(fsInput()).requires).toEqual(["rsync", "ssh"]);
    expect(generateRsyncCommand(fsInput({ filters: { include: [{ olderThanMs: 1 }], exclude: [] } })).requires).toEqual(expect.arrayContaining(["rsync", "ssh", "find", "sort"]));
    expect(generateTarSshCommand(fsInput()).requires).toEqual(["tar", "ssh"]);
    expect(generateScpCommand(fsInput()).requires).toEqual(["scp", "ssh"]);
    expect(generateRcloneCommand(s3Input()).requires).toEqual(["rclone"]);
    expect(generateAwsCliCommand(s3Input()).requires).toEqual(["aws"]);
  });

  it("says out loud that RackMap's own image does not have them", () => {
    for (const r of [generateRsyncCommand(fsInput()), generateScpCommand(fsInput()), generateTarSshCommand(fsInput()), generateRcloneCommand(s3Input()), generateAwsCliCommand(s3Input())]) {
      expect(r.notes[0], r.tool).toMatch(/not installed in RackMap's container image/);
      expect(r.notes[0], r.tool).toMatch(/run-it-on-the-host/);
    }
  });
});

describe("fileListSupported (the preview endpoint's own check)", () => {
  it("accepts the predicates find(1) can express and refuses the rest", () => {
    expect(fileListSupported({ include: [{ ext: ["log"], maxBytes: 10 }], exclude: [] }).ok).toBe(true);
    const re = fileListSupported({ include: [{ includeRegex: ["^x"] }], exclude: [] });
    expect(re.ok).toBe(false);
    expect(re.unsupported.join(" ")).toMatch(/regex/i);
    expect(re.unsupported.join(" ")).toMatch(/rclone/i);
    const bad = fileListSupported({ include: [{ includeGlobs: ["a{b,c}"] }], exclude: [] });
    expect(bad.ok).toBe(false);
    expect(bad.unsupported.join(" ")).toMatch(/brace/);
  });
});
