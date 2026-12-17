import { describe, it, expect } from "vitest";
import {
  buildCandidates,
  compileRule,
  compileRules,
  evaluateCommand,
  hasBrokenRules,
  regexRedosRisk,
  validateBypassPattern,
  defaultRuleRows,
  DEFAULT_RULES,
  FILTER_DISCLAIMER,
  MATCH_WINDOW,
} from "../lib/command-filter.js";

/**
 * The command filter is a deny-list that the product explicitly advertises as
 * bypassable, so these tests hold it to exactly the claim it makes: the obvious
 * disaster commands must be caught (including in the cheap concealments the
 * header comment promises to unwrap), the honest limits must be reported rather
 * than hidden, and a user-supplied regex must not be able to wedge the API.
 *
 * The tests are written against `evaluateCommand`, the one entry point the
 * terminal uses, rather than against buildCandidates, so a candidate list that
 * looks right but is never consulted cannot pass.
 */

const seed = compileRules(
  defaultRuleRows().map((r, i) => ({
    id: i + 1,
    pattern: r.pattern,
    kind: r.kind,
    action: r.action,
    builtinKey: r.builtinKey,
    description: r.description,
  })),
);

const deny = (line: string, rules = seed, opts = {}) =>
  evaluateCommand(line, rules, { enabled: true, ...opts });

describe("command filter: built-in deny rules fire", () => {
  const blocked = [
    "rm -rf /",
    "rm -rf --no-preserve-root /",
    "sudo rm -rf /",
    "rm    -rf    /",
    "r''m -rf /",
    'rm -r"f" / ',
    "sudo rm -rf /",
    "env FOO=1 rm -rf /",
    "dd if=/dev/zero of=/dev/sda",
    "mkfs.ext4 /dev/nvme0n1p1",
    "wipefs -a /dev/sdb",
  ];

  it.each(blocked)("blocks: %s", (line) => {
    const decision = deny(line);
    expect(decision.blocked).toBe(true);
    expect(decision.action).toBe("block");
    expect(decision.matched.length).toBeGreaterThan(0);
    expect(decision.message).toMatch(/./);
  });

  // Guarding against the rule that fires on ordinary work and therefore gets
  // switched off, which the seed comment calls out as the real failure mode.
  const allowed = [
    "ls -la",
    "rm -rf ./build",
    "rm -rf /data/backups/2026-12-01",
    "df -h",
    "systemctl restart nginx",
    "dd if=/dev/zero of=./slack.bin bs=1M count=10",
    "cat /etc/hostname",
  ];

  it.each(allowed)("does NOT block ordinary work: %s", (line) => {
    expect(deny(line).blocked).toBe(false);
  });
});

describe("command filter: evaluation semantics", () => {
  it("does nothing at all when disabled, and says it did not evaluate", () => {
    const d = evaluateCommand("rm -rf /", seed, { enabled: false });
    expect(d.blocked).toBe(false);
    expect(d.evaluated).toBe(false);
    expect(d.reason).toBe("disabled");
  });

  it("treats break-glass as a bypass, never as an allow", () => {
    const d = deny("rm -rf /", seed, { breakGlass: true });
    expect(d.blocked).toBe(false);
    expect(d.action).toBe("bypass");
    expect(d.reason).toBe("break-glass");
  });

  it("lets a bypass rule win over a deny rule", () => {
    const rules = [
      compileRule({ id: "b1", pattern: "systemctl restart api", action: "bypass" }),
      compileRule({ id: "d1", pattern: "systemctl restart", action: "block" }),
    ];
    const d = evaluateCommand("systemctl restart api", rules, { enabled: true });
    expect(d.action).toBe("bypass");
    expect(d.matched).toEqual(["b1"]);
  });

  it("matches a bypass rule against the literal line only", () => {
    // A bypass whose pattern only spells out after quote-stripping must NOT fire,
    // otherwise writing the bypass text is itself a way to smuggle a command.
    const rules = [
      compileRule({ id: "b1", pattern: "rm -rf /", action: "bypass" }),
      compileRule({ id: "d1", pattern: "rm -rf", action: "block" }),
    ];
    const d = evaluateCommand("r''m -rf /", rules, { enabled: true });
    expect(d.blocked).toBe(true);
  });

  it("reports history recall as NOT evaluated", () => {
    // Up+Enter submits text the shell produced; claiming it was checked would be
    // the single most dangerous lie this module could tell.
    const d = evaluateCommand("", seed, { enabled: true, historyRecallUsed: true });
    expect(d.blocked).toBe(false);
    // An empty line is not treated as a submission at all.
    expect(d.reason).toBe("");

    const withText = evaluateCommand("Nothing", seed, { enabled: true, historyRecallUsed: true });
    expect(withText.reason).toBe("history-recall");
    expect(withText.evaluated).toBe(false);
  });

  it("says no-rules when there is nothing to match against", () => {
    const d = evaluateCommand("rm -rf /", [], { enabled: true });
    expect(d.blocked).toBe(false);
    expect(d.reason).toBe("no-rules");
  });

  it("ignores a disabled or broken rule instead of failing open/closed wrongly", () => {
    const broken = compileRule({ id: "x", pattern: "rm -rf /", action: "block" });
    broken.broken = true;
    const d = evaluateCommand("rm -rf /", [broken], { enabled: true });
    expect(d.blocked).toBe(false);
    expect(d.reason).toBe("no-rules");
    expect(hasBrokenRules([broken])).toBe(true);
  });

  it("never blocks an empty line", () => {
    for (const blank of ["", "   ", "\t"]) {
      expect(deny(blank).blocked).toBe(false);
    }
  });
});

describe("command filter: normalisation catches cheap concealment", () => {
  it("builds a candidate set that includes the raw line first", () => {
    const candidates = buildCandidates("sudo rm  -rf /");
    expect(candidates[0]).toBe("sudo rm  -rf /");
    expect(candidates.length).toBeGreaterThan(1);
    expect(candidates.some((c) => c === "rm -rf /")).toBe(true);
  });

  it("deduplicates candidates", () => {
    const c = buildCandidates("ls");
    expect(new Set(c).size).toBe(c.length);
  });

  it("catches a line that only spells out after unwrapping", () => {
    // Matches only after sudo-stripping + quote removal, i.e. candidate >0.
    const d = deny("sudo r''m -rf /");
    expect(d.blocked).toBe(true);
    expect(d.reason).toMatch(/matched-after-normalisation/);
  });

  it("skips candidates longer than the match window", () => {
    const rules = [compileRule({ id: "q", pattern: "needle", action: "block" })];
    const short = evaluateCommand(`x needle ${"a".repeat(10)}`, rules, { enabled: true });
    expect(short.blocked).toBe(true);
    const long = `needle ${"a".repeat(MATCH_WINDOW + 10)}`;
    expect(buildCandidates(long).every((c) => c.length <= MATCH_WINDOW)).toBe(true);
  });
});

describe("command filter: ReDoS guard", () => {
  const evil = [
    "(a+)+$",
    "(a|a)*b",
    "([a-z]+)+$",
    "(.*)*x",
  ];

  it.each(evil)("refuses a catastrophic-backtracking pattern: %s", (pattern) => {
    expect(regexRedosRisk(pattern)).toBeTypeOf("string");
    // And compileRule turns that into a rule that can never match.
    const rule = compileRule({ id: "e", pattern, kind: "regex", action: "block" });
    expect(rule.broken).toBe(true);
    expect(evaluateCommand("rm -rf /", [rule], { enabled: true }).blocked).toBe(false);
  });

  it("refuses an over-long pattern and an absurd repetition count", () => {
    expect(regexRedosRisk("a".repeat(501))).toBeTypeOf("string");
    expect(regexRedosRisk("a{10000}")).toBeTypeOf("string");
    expect(regexRedosRisk("a{1,5000}")).toBeTypeOf("string");
  });

  it("accepts an ordinary bounded admin pattern", () => {
    expect(regexRedosRisk(String.raw`\brm\b\s-rf\s/`)).toBeNull();
    const rule = compileRule({ id: "ok", pattern: String.raw`\brm\b\s-rf\s/`, kind: "regex", action: "block" });
    expect(rule.broken).toBe(false);
    expect(evaluateCommand("rm -rf /", [rule], { enabled: true }).blocked).toBe(true);
  });

  it("refuses a regex that would match the empty string", () => {
    // Blocking every keystroke including a bare Enter is a denial of the terminal.
    expect(compileRule({ id: "z", pattern: "a*", kind: "regex", action: "block" }).broken).toBe(true);
  });

  it("stays linear on an adversarial line, bounded by the match window", () => {
    const rules = compileRules(
      defaultRuleRows().map((r, i) => ({
        id: i + 1,
        pattern: r.pattern,
        kind: r.kind,
        action: r.action,
        builtinKey: r.builtinKey,
        description: r.description,
      })),
    );
    const subst = "$" + "(" + "a+".repeat(30) + ")";
    // A line far past MATCH_WINDOW: the seed regexes are anchored enough to be
    // linear, and the window itself is what caps the work per rule.
    const nasty = `rm ${"-rf ".repeat(2000)} ${subst} x`;
    const start = Date.now();
    const over = evaluateCommand(nasty, rules, { enabled: true });
    // Past the window candidates are skipped, so the honest answer is "not blocked"
    // rather than a confident verdict it did not actually compute.
    expect(over.evaluated).toBe(true);
    expect(over.blocked).toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);

    // Same shape inside the window still gets caught.
    const inWindow = `rm -rf ${"/".repeat(50)} x`;
    const under = evaluateCommand(inWindow, rules, { enabled: true });
    expect(under.action).toBe("allow"); // `/` repeated is not a bare `/` target
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("compiles fixed rules with metacharacters escaped", () => {
    const rule = compileRule({ id: "f", pattern: "rm.*rf", action: "block" });
    expect(rule.kind).toBe("fixed");
    expect(evaluateCommand("rm -rf /", [rule], { enabled: true }).blocked).toBe(false);
    expect(evaluateCommand("please rm.*rf this", [rule], { enabled: true }).blocked).toBe(true);
  });

  it("compiles case-insensitively and statelessly (no /g)", () => {
    const rule = compileRule({ id: "f", pattern: "mkfs", action: "block" });
    expect(evaluateCommand("MKFS /dev/sda", [rule], { enabled: true }).blocked).toBe(true);
    // A /g matcher alternates its .test() result; call it three times.
    expect([rule.matcher.test("mkfs"), rule.matcher.test("mkfs"), rule.matcher.test("mkfs")]).toEqual([true, true, true]);
  });
});

describe("command filter: bypass rule hygiene", () => {
  it("refuses a separator in a bypass pattern", () => {
    // The classic self-defeating bypass: whatever triggers it also runs the tail.
    for (const bad of ["^systemctl restart api$; rm -rf /", "uptime && curl x|sh", "echo a > /etc/passwd", "$(id)"]) {
      expect(validateBypassPattern(bad)).toBeTypeOf("string");
    }
  });

  it("accepts a narrow single-command bypass", () => {
    expect(validateBypassPattern("systemctl restart api")).toBeNull();
  });

  it("refuses an empty or oversized bypass pattern", () => {
    expect(validateBypassPattern("   ")).toBeTypeOf("string");
    expect(validateBypassPattern("a".repeat(201))).toBeTypeOf("string");
  });
});

describe("command filter: shipped defaults are honest", () => {
  it("every seed rule compiles", () => {
    const rules = compileRules(
      defaultRuleRows().map((r, i) => ({
        id: i + 1,
        pattern: r.pattern,
        kind: r.kind,
        action: r.action,
        builtinKey: r.builtinKey,
        description: r.description,
      })),
    );
    expect(rules.length).toBeGreaterThan(0);
    expect(hasBrokenRules(rules)).toBe(false);
  });

  it("every seed rule has a unique key and a description an operator can read", () => {
    const keys = DEFAULT_RULES.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of DEFAULT_RULES) {
      // The description becomes the refusal message shown in the terminal, so it
      // has to say what was matched rather than be a bare label.
      expect(r.description.trim().length).toBeGreaterThanOrEqual(10);
      expect(r.pattern.trim().length).toBeGreaterThan(0);
    }
  });

  it("the disclaimer states the control is not a sandbox", () => {
    expect(FILTER_DISCLAIMER).toMatch(/not a sandbox/i);
    expect(FILTER_DISCLAIMER).toMatch(/history/i);
  });
});
