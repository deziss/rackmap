import { describe, expect, it } from "vitest";
import {
  AWS_PATTERN_CAVEATS,
  FILTER_PRESETS,
  FilterParseError,
  MAX_GLOB_CHARS,
  MAX_PATTERNS_PER_FIELD,
  MAX_REGEX_CHARS,
  MAX_RULES_PER_LIST,
  MAX_TOTAL_PATTERN_CHARS,
  PRESET_WARNINGS,
  RSYNC_TRAVERSAL_ALLOW_LINE,
  awsGlobWideningDenial,
  awsS3ArgsSupported,
  awsS3FilterArgvValues,
  compileFilter,
  currentShellQuote,
  filterToRsyncArgs,
  globToAwsPattern,
  globToAwsPatterns,
  globToRsyncPattern,
  hasSelectiveInclude,
  isEmptySpec,
  parseDurationMs,
  parseFilterSpec,
  parseSizeBytes,
  rcloneArgsSupported,
  rcloneFilterArgvValues,
  rcloneFilterRules,
  rcloneGlobalFlags,
  rclonePatterns,
  rcloneRegexDenial,
  regexDenialReason,
  rsyncFilterArgvValues,
  rsyncFilterFileContents,
  rsyncFilterTranslationSupported,
  rsyncTransportFilterLines,
  sortNulDelimitedPaths,
  specCopiesSymlinks,
  specExcludesHidden,
  specNeedsFileList,
  specToRsyncFilterLines,
  tarArgsSupported,
  tarFilterArgvValues,
  tarHasAnchoredPatterns,
  tarPattern,
  validateGlob,
  validateRegex,
  type FilterSpec,
} from "../lib/file-filters.js";

/**
 * The filter language's FRONT HALF: what is accepted, what is refused and why.
 *
 * The engine's VERDICTS live in `file-filters-semantics.test.ts` and its agreement with the
 * real `rsync` binary in `file-filters-rsync-parity.test.ts`. This file is about the contract
 * the API layer depends on: every bad input produces a `FilterParseError` with a `rulePath`
 * that points at the offending field, and every accepted spec produces deterministic pattern
 * text for four different tools.
 */

const spec = (raw: unknown): FilterSpec => parseFilterSpec(raw);
const bad = (raw: unknown): FilterParseError => {
  try {
    parseFilterSpec(raw);
  } catch (e) {
    expect(e).toBeInstanceOf(FilterParseError);
    return e as FilterParseError;
  }
  throw new Error("expected parseFilterSpec to throw");
};

describe("parseFilterSpec: shape", () => {
  it("treats missing/null spec as empty (no filtering is a valid answer)", () => {
    expect(spec(undefined)).toEqual({ include: [], exclude: [] });
    expect(spec(null)).toEqual({ include: [], exclude: [] });
    expect(isEmptySpec(spec({}))).toBe(true);
  });

  it("rejects a spec that is a scalar", () => {
    expect(bad("logs").rulePath).toBe("spec");
    expect(bad(42).message).toMatch(/must be an object/);
  });

  it("rejects non-array include/exclude", () => {
    expect(bad({ include: "x" }).rulePath).toBe("include");
    expect(bad({ exclude: {} }).rulePath).toBe("exclude");
  });

  it("rejects a rule that is not an object", () => {
    expect(bad({ include: ["ext:log"] }).rulePath).toBe("include[0]");
  });

  it("names every unknown field instead of silently ignoring it", () => {
    const e = bad({ include: [{ extensions: ["log"] }] });
    expect(e.rulePath).toBe("include[0]");
    expect(e.message).toContain('"extensions"');
    // The message must list the allowed fields: an operator has to be able to fix it from the
    // error alone, without reading the source.
    expect(e.message).toContain("includeGlobs");
    expect(e.message).toContain("olderThanMs");
  });

  it("refuses an empty rule, which would otherwise mean 'match everything' to a reader", () => {
    expect(bad({ include: [{}] }).message).toMatch(/matches nothing/);
  });

  it("keeps the two lists independent and preserves rule order (order IS semantics)", () => {
    const s = spec({ include: [{ names: ["b"] }, { names: ["a"] }], exclude: [{ names: ["c"] }] });
    expect(s.include.map((r) => r.names![0])).toEqual(["b", "a"]);
    expect(s.exclude).toHaveLength(1);
    expect(s).not.toBe(spec(s)); // normalised copy, never the caller's object
  });
});

describe("parseFilterSpec: ext", () => {
  it("normalises leading dots and case, because users type '.log' and 'LOG'", () => {
    const s = spec({ include: [{ ext: [".log", "LOG", "yml"] }] });
    // Dots dropped, case folded, duplicates collapsed: one extension is one test, not three.
    expect(s.include[0]!.ext).toEqual(["log", "yml"]);
  });

  it("refuses an empty ext list (it names nothing)", () => {
    expect(bad({ include: [{ ext: [] }] }).message).toMatch(/no fields|at least/);
  });

  it("refuses non-strings and things that are not extensions", () => {
    expect(bad({ include: [{ ext: [1] }] }).rulePath).toBe("include[0].ext[0]");
    expect(bad({ include: [{ ext: [""] }] }).rulePath).toBe("include[0].ext[0]");
    expect(bad({ include: [{ ext: ["a/b"] }] })).toBeDefined();
    expect(bad({ include: [{ ext: ["*.log"] }] })).toBeDefined();
  });
});

describe("validateGlob: the rsync grammar subset we accept", () => {
  it("accepts the documented forms", () => {
    for (const g of ["*.log", "**/node_modules/", "a/**/b", "upload***", "/etc/hosts", "d/", "a?b", "[ab].conf", "**/*.min.js", "*/vendor/**"]) {
      expect(() => validateGlob(g, "g")).not.toThrow();
      expect(g).toHaveLength(g.length);
    }
  });

  it("refuses empty segments — rsync reads '//' as a filter-rule split", () => {
    for (const g of ["a//b", "a//", "//a"]) {
      expect(() => validateGlob(g, "g")).toThrow(/empty (path )?segment/);
    }
  });

  it("refuses '.' and '..' segments: a filter must never be able to escape its root", () => {
    expect(() => validateGlob("./a", "g")).toThrow(/\./);
    expect(() => validateGlob("a/./b", "g")).toThrow(/\./);
    expect(() => validateGlob("a/../b", "g")).toThrow(/\.\./);
    expect(() => validateGlob("../etc/passwd", "g")).toThrow();
  });

  it("refuses a trailing empty segment given as '/' alone", () => {
    expect(() => validateGlob("/", "g")).toThrow();
  });

  it("enforces MAX_GLOB_CHARS", () => {
    expect(() => validateGlob("a".repeat(MAX_GLOB_CHARS), "g")).not.toThrow();
    expect(() => validateGlob("a".repeat(MAX_GLOB_CHARS + 1), "g")).toThrow(/256|characters/);
  });

  it("puts the field path in the error so a UI can highlight the input", () => {
    const e = bad({ exclude: [{ includeGlobs: ["a//b"] }] });
    expect(e.rulePath).toBe("exclude[0].includeGlobs[0]");
  });

  it("treats backslash as a literal character, not an escape (rsync rule)", () => {
    expect(() => validateGlob("a\\b", "g")).not.toThrow();
    const s = spec({ exclude: [{ includeGlobs: ["a\\b"] }] });
    expect(s.exclude[0]!.includeGlobs).toEqual(["a\\b"]);
  });
});

describe("parseFilterSpec: names and paths", () => {
  it("rejects a basename containing a slash and says which field to use", () => {
    const e = bad({ include: [{ names: ["a/b"] }] });
    expect(e.message).toMatch(/paths/);
  });

  it("rejects '.'/'..' as a basename", () => {
    expect(bad({ include: [{ names: ["."] }] })).toBeDefined();
    expect(bad({ include: [{ names: [".."] }] })).toBeDefined();
  });

  it("requires root-relative paths and strips a harmless './'", () => {
    expect(bad({ include: [{ paths: ["/etc/hosts"] }] }).message).toMatch(/root-relative/);
    expect(spec({ include: [{ paths: ["./a/b"] }] }).include[0]!.paths).toEqual(["a/b"]);
    expect(bad({ include: [{ paths: ["a/"] }] })).toBeDefined();
    expect(bad({ include: [{ paths: ["a//b"] }] })).toBeDefined();
  });
});

describe("parseFilterSpec: numbers (sizes, ages, depths)", () => {
  it("parses byte suffixes as binary multiples", () => {
    expect(parseSizeBytes("0", "s")).toBe(0);
    expect(parseSizeBytes("1024", "s")).toBe(1024);
    expect(parseSizeBytes("1kB", "s")).toBe(1024);
    expect(parseSizeBytes("1KB", "s")).toBe(1024);
    expect(parseSizeBytes("2MB", "s")).toBe(2 * 1024 * 1024);
    expect(parseSizeBytes("1GB", "s")).toBe(1024 ** 3);
    expect(parseSizeBytes("1TB", "s")).toBe(1024 ** 4);
    expect(parseSizeBytes("1.5kB", "s")).toBe(1536);
  });

  it("parses duration suffixes and plain milliseconds", () => {
    expect(parseDurationMs("90", "d")).toBe(90);
    expect(parseDurationMs("500ms", "d")).toBe(500);
    expect(parseDurationMs("10s", "d")).toBe(10_000);
    expect(parseDurationMs("2m", "d")).toBe(120_000);
    expect(parseDurationMs("1h", "d")).toBe(3_600_000);
    expect(parseDurationMs("7d", "d")).toBe(604_800_000);
    expect(parseDurationMs("1w", "d")).toBe(604_800_000);
    expect(parseDurationMs("1.5d", "d")).toBe(129_600_000);
  });

  it("refuses nonsense sizes/ages with the field path", () => {
    expect(bad({ include: [{ minBytes: "abc" }] }).rulePath).toBe("include[0].minBytes");
    expect(bad({ include: [{ minBytes: -1 }] })).toBeDefined();
    expect(bad({ include: [{ olderThanMs: -5 }] }).rulePath).toBe("include[0].olderThanMs");
    expect(bad({ include: [{ maxBytes: null }] })).toBeDefined();
  });

  it("refuses an empty range (minBytes > maxBytes / minDepth > maxDepth)", () => {
    expect(bad({ include: [{ minBytes: 100, maxBytes: 10 }] }).message).toMatch(/greater than/);
    expect(bad({ include: [{ minDepth: 5, maxDepth: 2 }] }).message).toMatch(/greater than/);
  });

  it("accepts an age given as a human duration and defaults timeField to modified", () => {
    const s = spec({ include: [{ olderThanMs: "7d" }] });
    expect(s.include[0]!.olderThanMs).toBe(604_800_000);
    expect(s.include[0]!.timeField).toBe("modified");
  });

  it("validates timeField against exactly the three timestamps that exist", () => {
    expect(bad({ include: [{ olderThanMs: 1, timeField: "birthtime" }] }).message).toMatch(/modified, changed, accessed/);
    for (const tf of ["modified", "changed", "accessed"] as const) {
      expect(spec({ include: [{ olderThanMs: 1, timeField: tf }] }).include[0]!.timeField).toBe(tf);
    }
  });

  it("requires integer, non-negative depths", () => {
    expect(bad({ include: [{ maxDepth: -1 }] })).toBeDefined();
    expect(bad({ include: [{ maxDepth: 1.5 }] }).message).toMatch(/integer/);
    expect(spec({ include: [{ maxDepth: 0 }] }).include[0]!.maxDepth).toBe(0);
  });
});

describe("parseFilterSpec: type, hidden, presets", () => {
  it("accepts only file/dir/symlink", () => {
    expect(spec({ include: [{ type: ["file", "dir", "symlink"] }] }).include[0]!.type).toEqual(["file", "dir", "symlink"]);
    expect(bad({ include: [{ type: ["fifo"] }] }).message).toMatch(/file, dir, symlink/);
    expect(bad({ include: [{ type: "file" }] })).toBeDefined();
  });

  it("accepts only include/exclude for dotfiles", () => {
    expect(bad({ include: [{ hidden: "maybe" }] }).message).toMatch(/"include" or "exclude"/);
  });

  it("expands every named preset into ordinary rules (presets are sugar, not a second engine)", () => {
    expect(Object.keys(FILTER_PRESETS).sort()).toEqual(["certs", "code", "config", "logs", "media", "nothing-but-config"]);
    for (const name of Object.keys(FILTER_PRESETS) as Array<keyof typeof FILTER_PRESETS>) {
      const s = spec({ include: [{ preset: name }] });
      expect(s.include[0]!.preset).toBe(name);
      // Something concrete must have been injected, or the preset is a lie.
      expect(s.include.length + s.exclude.length).toBeGreaterThan(0);
      expect(PRESET_WARNINGS[name]).toMatch(/\S/);
    }
  });

  it("config preset keeps dotfiles, because .env and sshd_config ARE the configuration", () => {
    expect(FILTER_PRESETS.config.hidden).toBe("include");
    expect(FILTER_PRESETS.config.includeGlobs).toContain("**/.env");
  });

  it("logs preset excludes compressed rotations so gzip-on-the-wire is not wasted", () => {
    expect(FILTER_PRESETS.logs.excludeGlobs).toContain("**/*.gz");
  });

  it("refuses an unknown preset name", () => {
    expect(bad({ include: [{ preset: "everything" }] }).message).toMatch(/must be one of/);
  });
});

describe("limits (a filter list is user input reaching a preview endpoint)", () => {
  it("caps rules per list", () => {
    const ok = Array.from({ length: MAX_RULES_PER_LIST }, (_, i) => ({ names: [`f${i}`] }));
    expect(() => spec({ include: ok })).not.toThrow();
    const e = bad({ include: [...ok, { names: ["one"] }] });
    expect(e.rulePath).toBe("include");
    expect(e.message).toMatch(/limit is 50/);
  });

  it("caps patterns per field", () => {
    const many = Array.from({ length: MAX_PATTERNS_PER_FIELD }, (_, i) => `x${i}`);
    expect(() => spec({ exclude: [{ includeGlobs: many }] })).not.toThrow();
    expect(bad({ exclude: [{ includeGlobs: [...many, "y"] }] }).message).toMatch(/at most 20/);
  });

  it("caps regex length", () => {
    expect(() => spec({ include: [{ includeRegex: ["a".repeat(MAX_REGEX_CHARS)] }] })).not.toThrow();
    expect(bad({ include: [{ includeRegex: ["a".repeat(MAX_REGEX_CHARS + 1)] }] }).rulePath).toBe("include[0].includeRegex[0]");
  });

  it("caps the TOTAL pattern text across a spec, not just per field", () => {
    const big = Array.from({ length: MAX_RULES_PER_LIST }, () => ({
      includeGlobs: ["a".repeat(MAX_GLOB_CHARS)],
      excludeGlobs: ["b".repeat(MAX_GLOB_CHARS)],
    }));
    expect(bad({ include: big }).rulePath).toMatch(/spec|include/);
    // The per-spec budget is bigger than any single field's, and it is the one that matters.
    expect(MAX_TOTAL_PATTERN_CHARS).toBeGreaterThan(MAX_GLOB_CHARS * MAX_PATTERNS_PER_FIELD * 2);
  });
});

describe("regex screening (a preview endpoint must not be a CPU bomb)", () => {
  it("rejects an invalid expression with the engine's own reason", () => {
    const e = bad({ include: [{ includeRegex: ["("] }] });
    expect(e.rulePath).toBe("include[0].includeRegex[0]");
    expect(e.message).toMatch(/not a valid regular expression/);
  });

  it("rejects catastrophic nesting and unbounded repetition of a repeated group", () => {
    for (const src of ["(a+)+", "(a*)*", "((a|aa)+)+", "x(a+)+y", "(a|aa)+", "(foo|foobar)*", "(a|ab|abc){2,}", "(a|b|ab)*c"]) {
      expect(regexDenialReason(src, "r"), src).toMatch(/backtrack|catastrophic|nest/i);
    }
    // A repetition count is refused on its own, with its own reason.
    expect(regexDenialReason("a{5000}", "r")).toMatch(/repetition count/);
  });

  it("accepts the deterministic shapes real filters use (no false refusals)", () => {
    for (const src of ["^logs/.*\\.log$", "^(vendor|node_modules)/", "archive/20[0-9]{2}/", "(jpg|png|gif)+", "(\\d|\\w)+", "(https?)://", "(a|b)+c"]) {
      expect(regexDenialReason(src, "r"), src).toBeNull();
      expect(() => validateRegex(src, "r")).not.toThrow();
    }
  });

  it("validateRegex throws FilterParseError, so the route layer can map it to 400", () => {
    expect(() => validateRegex("(a+)+", "field")).toThrow(FilterParseError);
  });
});

describe("globToRsyncPattern: engine pattern -> rsync pattern", () => {
  it("leaves a slash-less pattern as a BASENAME pattern (root-anchoring it would break it)", () => {
    expect(globToRsyncPattern("*.log")).toBe("*.log");
    expect(globToRsyncPattern("keep.me")).toBe("keep.me");
  });

  it("leaves dir-globs and already-anchored patterns exactly as the user wrote them", () => {
    expect(globToRsyncPattern("**/*.log")).toBe("**/*.log");
    expect(globToRsyncPattern("/etc/hosts")).toBe("/etc/hosts");
    expect(globToRsyncPattern("node_modules/")).toBe("node_modules/");
    // A leading double-star segment already matches at the root in rsync, so no slash is added
    // (adding one would REQUIRE a directory and miss the root-level file).
    expect(globToRsyncPattern("**/x/y")).toBe("**/x/y");
  });

  it("adds rsync's root anchor where the engine pins the pattern to the root", () => {
    // Verified against rsync 3.5.2: a pattern containing a slash matches at ANY depth there,
    // while the engine matches it against the root-relative path. The anchor reconciles them.
    expect(globToRsyncPattern("a/**/b")).toBe("/a/**/b");
    expect(globToRsyncPattern("d/*.txt")).toBe("/d/*.txt");
    expect(globToRsyncPattern("etc/app/x.yml")).toBe("/etc/app/x.yml");
  });

  it("spells dir-and-contents as X*** and anchors it when it names a path", () => {
    expect(globToRsyncPattern("upload***")).toBe("upload***");
    expect(globToRsyncPattern("/etc/**")).toBe("/etc***");
    // Unanchored and anchored spellings must differ, or one of the two engines is wrong:
    // rsync's own dir-and-contents form has no leading slash here because the pattern is a
    // basename match.
    expect(globToRsyncPattern("a/**")).toBe("/a***");
  });
});

describe("specToRsyncFilterLines: order is semantics", () => {
  const s = spec({
    include: [{ ext: ["log"], names: ["keep.me"], excludeGlobs: ["*.gz"] }],
    exclude: [{ includeGlobs: ["node_modules/", "**/.git/"] }],
  });
  const kinds = (f: FilterSpec) => specToRsyncFilterLines(f).map((l) => `${l.polarity[0]}${l.carveOut ? "^" : ""} ${l.pattern}`);

  it("emits excludes first, then a rule's carve-out before that rule's positives", () => {
    expect(kinds(s)).toEqual(["e **/.*", "e node_modules/", "e **/.git/", "e^ *.gz", "i **/*.log", "i **/keep.me"]);
  });

  it("tags each line with its origin so a UI can say 'this came from exclude[0]'", () => {
    const lines = specToRsyncFilterLines(s);
    expect(lines[1]).toMatchObject({ ruleIndex: 0, ruleList: "exclude" });
    expect(lines[3]).toMatchObject({ ruleList: "include", carveOut: true });
    expect(lines.every((l) => !l.viaRegex)).toBe(true);
  });

  it("adds the synthetic directory-traversal allow line only when it is needed", () => {
    const lines = rsyncTransportFilterLines(s, { recursive: true });
    expect(lines.filter((l) => l.traversal)).toEqual([RSYNC_TRAVERSAL_ALLOW_LINE]);
    // Order: after the negatives, before the positives — otherwise it re-opens pruned trees.
    const idx = lines.findIndex((l) => l.traversal);
    const firstPos = lines.findIndex((l) => l.ruleIndex >= 0 && l.polarity === "include" && !l.carveOut);
    expect(idx).toBeLessThan(firstPos);
    expect(idx).toBeGreaterThan(lines.findIndex((l) => l.pattern === "node_modules/"));
    // A non-selective spec has nothing to reach, so the line would only add noise.
    expect(rsyncTransportFilterLines(spec({ exclude: [{ names: ["x"] }] }), { recursive: true }).some((l) => l.traversal)).toBe(false);
  });

  it("omits the dotfile line when a rule asks for hidden files", () => {
    const withHidden = spec({ include: [{ ext: ["log"], hidden: "include" }] });
    expect(specToRsyncFilterLines(withHidden).some((l) => l.pattern === "**/.*")).toBe(false);
  });

  it("emits a regex rule as a regex line carrying the raw source", () => {
    const lines = specToRsyncFilterLines(spec({ exclude: [{ includeRegex: ["^tmp/"] }] }));
    expect(lines.map((l) => l.pattern)).toEqual(["**/.*", "^tmp/"]); // dotfile line first
    expect(lines[1]).toMatchObject({ viaRegex: true, polarity: "exclude", ruleIndex: 0 });
  });
});

describe("rsync argument + file emitters", () => {
  const s = spec({
    include: [{ ext: ["log"], names: ["keep.me"], excludeGlobs: ["*.gz"] }],
    exclude: [{ includeGlobs: ["node_modules/", "**/.git/"] }],
  });

  it("produces the documented golden argument vector", () => {
    expect(rsyncFilterArgvValues(s)).toEqual([
      "--exclude=**/.*",
      "--exclude=node_modules/",
      "--exclude=**/.git/",
      "--exclude=*.gz",
      "--include=*/",
      "--include=**/*.log",
      "--include=**/keep.me",
      "--exclude=*",
    ]);
  });

  it("closes a selective set with the `- *` sentinel in BOTH forms", () => {
    expect(rsyncFilterArgvValues(s).at(-1)).toBe("--exclude=*");
    expect(rsyncFilterFileContents(s).trimEnd().endsWith("- *")).toBe(true);
    // A non-selective set must NOT get one, or every file would be excluded.
    expect(rsyncFilterArgvValues(spec({ exclude: [{ names: ["x"] }] })).some((a) => a === "--exclude=*")).toBe(false);
  });

  it("quotes quoted arguments for the shell form and leaves the argv form raw", () => {
    const spaced = spec({ exclude: [{ includeGlobs: ["d dir/*.log"] }] });
    expect(filterToRsyncArgs(spaced)).toEqual(["'--exclude=**/.*'", "'--exclude=/d dir/*.log'"]);
    expect(rsyncFilterArgvValues(spaced)).toEqual(["--exclude=**/.*", "--exclude=/d dir/*.log"]);
  });

  it("writes a filter file with a header comment, spaced modifiers and a trailing newline", () => {
    const text = rsyncFilterFileContents(s);
    expect(text.startsWith("# RackMap generated filter rules")).toBe(true);
    expect(text).toContain("- node_modules/\n");
    expect(text).toContain("+ */\n");
    expect(text.endsWith("\n")).toBe(true);
    expect(rsyncFilterFileContents(spec({}))).toBe("");
  });

  it("uses the spaced modifier form in files, so a regex rule reads unambiguously", () => {
    const text = rsyncFilterFileContents(spec({ exclude: [{ includeRegex: ["^tmp/"] }] }));
    expect(text).toContain("- regex /^tmp\\//"); // rsync needs the inner slash escaped
  });

  it("drops the traversal line from files too when recursive is false", () => {
    expect(rsyncFilterFileContents(s, { recursive: false })).not.toContain("+ */");
  });
});

describe("rsync translation limits (refuse instead of quietly copying the wrong set)", () => {
  it("refuses regex: rsync's regex rule is a case-sensitive whole-path ERE", () => {
    const r = rsyncFilterTranslationSupported(spec({ exclude: [{ includeRegex: ["vendor"] }] }));
    expect(r.ok).toBe(false);
    expect(r.unsupported[0]).toMatch(/files-from|rclone/);
  });

  it("refuses size, age and depth bounds — those have no rsync filter rule at all", () => {
    for (const raw of [{ ext: ["log"], minBytes: 10 }, { ext: ["log"], olderThanMs: 1000 }, { ext: ["log"], newerThanMs: 5 }, { ext: ["log"], maxDepth: 2 }, { ext: ["log"], minDepth: 1 }]) {
      const r = rsyncFilterTranslationSupported({ include: [raw], exclude: [] });
      expect(r.ok, JSON.stringify(raw)).toBe(false);
      expect(r.unsupported.join(" "), JSON.stringify(raw)).toMatch(/files-from/);
    }
    // The generator's "auto" path avoids the refusal by switching modes; this check is what the
    // forced `filterStyle: "args"` / `--delete` paths use to refuse instead of lying.
    expect(specNeedsFileList(spec({ include: [{ ext: ["log"], minBytes: 10 }], exclude: [] }))).toBe(true);
  });

  it("refuses a file-KIND gate that changes which bytes move (rsync decides kinds outside the filter list)", () => {
    // type: ["file"] is exactly rsync's default once -l is dropped, so it transports fine.
    expect(rsyncFilterTranslationSupported(spec({ include: [{ type: ["file"] }] })).ok).toBe(true);
    // dirs-only or symlink-inclusive cannot be spelled as filter rules.
    expect(rsyncFilterTranslationSupported(spec({ include: [{ ext: ["log"], type: ["dir"] }] })).ok).toBe(false);
    expect(rsyncFilterTranslationSupported(spec({ include: [{ ext: ["log"], type: ["file", "symlink"] }] })).ok).toBe(false);
  });

  it("refuses a rule that ANDs two selector groups (rsync's list is a UNION)", () => {
    const r = rsyncFilterTranslationSupported(spec({ include: [{ includeGlobs: ["**/*.log"], ext: ["conf"] }], exclude: [] }));
    expect(r.ok).toBe(false);
    expect(r.unsupported[0]).toMatch(/selector groups|UNION/);
  });

  it("refuses mixed per-rule dotfile policy — one ordered list cannot express it", () => {
    const r = rsyncFilterTranslationSupported(spec({ include: [{ ext: ["log"], hidden: "include" }, { ext: ["env"], hidden: "exclude" }] }));
    expect(r.ok).toBe(false);
    expect(r.unsupported[0]).toMatch(/mixed hidden/);
  });

  it("refuses a carve-out on an exclude rule when includes are selective", () => {
    const r = rsyncFilterTranslationSupported(spec({ include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["vendor/"], excludeGlobs: ["vendor/keep.txt"] }] }));
    expect(r.ok).toBe(false);
    expect(r.unsupported[0]).toMatch(/carve-out/);
  });

  it("accepts the ordinary case", () => {
    expect(rsyncFilterTranslationSupported(spec({ include: [{ ext: ["conf"] }], exclude: [{ includeGlobs: ["node_modules/"] }] }))).toEqual({ ok: true, unsupported: [] });
  });
});

describe("spec predicates the generators branch on", () => {
  it("specExcludesHidden: dotfiles are dropped by a real spec, never by 'no filtering'", () => {
    expect(specExcludesHidden(spec({}))).toBe(false);
    expect(specExcludesHidden(spec({ exclude: [{ names: ["x"] }] }))).toBe(true);
    expect(specExcludesHidden(spec({ include: [{ ext: ["env"], hidden: "include" }] }))).toBe(false);
  });

  it("specNeedsFileList: exactly the predicates rsync cannot express", () => {
    expect(specNeedsFileList(spec({ include: [{ ext: ["log"] }], exclude: [] }))).toBe(false);
    expect(specNeedsFileList(spec({ exclude: [{ olderThanMs: 1 }] }))).toBe(true);
    expect(specNeedsFileList(spec({ exclude: [{ maxBytes: 1 }] }))).toBe(true);
    expect(specNeedsFileList(spec({ exclude: [{ maxDepth: 3 }] }))).toBe(true);
    expect(specNeedsFileList(spec({ exclude: [{ includeRegex: ["x"] }] }))).toBe(true);
    expect(specNeedsFileList(spec({ exclude: [{ names: ["x"] }] }))).toBe(false);
  });

  it("specCopiesSymlinks is the conservative reading of a type gate", () => {
    expect(specCopiesSymlinks(spec({}))).toBe(true);
    expect(specCopiesSymlinks(spec({ include: [{ type: ["file"] }] }))).toBe(false);
    expect(specCopiesSymlinks(spec({ include: [{ type: ["file", "symlink"] }] }))).toBe(true);
  });

  it("hasSelectiveInclude is true only when an include rule names files", () => {
    expect(hasSelectiveInclude(spec({}))).toBe(false);
    expect(hasSelectiveInclude(spec({ exclude: [{ names: ["x"] }] }))).toBe(false);
    expect(hasSelectiveInclude(spec({ include: [{ ext: ["log"] }] }))).toBe(true);
  });
});

describe("tar bridge (tar can only exclude, and its defaults are not rsync's)", () => {
  it("refuses a selective include set instead of shipping the whole tree", () => {
    const r = tarArgsSupported(spec({ include: [{ ext: ["log"] }], exclude: [] }));
    expect(r.ok).toBe(false);
    expect(r.unsupported[0]).toMatch(/no --include/);
  });

  it("translates an exclusion set into tar's bare patterns", () => {
    // Order is transport order (dotfiles, then rule order), deduplicated.
    expect(tarFilterArgvValues(spec({ exclude: [{ includeGlobs: ["**/.git/", "node_modules/", "*.tmp"] }] }))).toEqual([".*", ".git", "node_modules", "*.tmp"]);
    // An include rule that only names files cannot be expressed; the negatives in it can.
    expect(tarFilterArgvValues(spec({ include: [{ excludeGlobs: ["*.tmp"] }], exclude: [] }))).toEqual([".*", "*.tmp"]);
  });

  it("tarPattern drops the redundant ** and the root anchor, because tar is --no-anchored by default", () => {
    expect(tarPattern("**/.git/")).toBe(".git");
    expect(tarPattern("/etc/hosts")).toBe("etc/hosts");
    expect(tarPattern("*.tmp")).toBe("*.tmp");
    expect(tarPattern("a/**/b")).toBe("a/*/b"); // tar has no **: its * already stops at /
  });

  it("flags root-anchored rules, because tar's --anchored is GLOBAL and cannot apply to one rule", () => {
    // "Anchored" is the engine's meaning, not the spelling: any pattern with a slash that the
    // engine pins to the root counts, including an exact path and `d/*.txt`.
    expect(tarHasAnchoredPatterns(spec({ exclude: [{ paths: ["a/b"] }] }))).toBe(true);
    expect(tarHasAnchoredPatterns(spec({ exclude: [{ includeGlobs: ["/y"] }] }))).toBe(true);
    expect(tarHasAnchoredPatterns(spec({ exclude: [{ includeGlobs: ["d/*.txt"] }] }))).toBe(true);
    // Basename patterns and directory patterns already match at any depth in both worlds.
    expect(tarHasAnchoredPatterns(spec({ exclude: [{ includeGlobs: ["y", "*.tmp"] }] }))).toBe(false);
    expect(tarHasAnchoredPatterns(spec({ exclude: [{ includeGlobs: ["node_modules/", "**/x/y"] }] }))).toBe(false);
  });
});

describe("rclone bridge (the only tool whose grammar matches the engine one-for-one)", () => {
  const s = spec({
    include: [{ ext: ["log"], names: ["keep.me"], excludeGlobs: ["*.gz"] }],
    exclude: [{ includeGlobs: ["node_modules/", "**/.git/"] }],
  });

  it("expands a subtree pattern into 'dir' + 'dir/**' so contents go too", () => {
    expect(rclonePatterns("node_modules/")).toEqual(["node_modules", "node_modules/**"]);
    expect(rclonePatterns("cache/**")).toEqual(["cache", "cache/**"]);
    expect(rclonePatterns("**/*.log")).toEqual(["**/*.log"]);
  });

  it("emits the golden --filter vector, including the explicit `- *` catch-all", () => {
    expect(rcloneFilterArgvValues(s)).toEqual([
      "--filter=-**/.*",
      "--filter=-node_modules",
      "--filter=-node_modules/**",
      "--filter=-**/.git",
      "--filter=-**/.git/**",
      "--filter=-*.gz",
      "--filter=+**/*.log",
      "--filter=+**/keep.me",
      "--filter=- *",
    ]);
  });

  it("keeps the machine-readable rule list consistent with the argv form", () => {
    const rules = rcloneFilterRules(s);
    expect(rules.map((r) => r.mod).join("")).toBe("------++");
    expect(rules.map((r) => `--filter=${r.mod}${r.pattern}`)).toEqual(rcloneFilterArgvValues(s).slice(0, -1));
    expect(rules.every((r) => !r.viaRegex)).toBe(true);
  });

  it("uses --filter only: mixing --include/--exclude/--filter reorders them", () => {
    expect(rcloneFilterArgvValues(s).every((a) => a.startsWith("--filter="))).toBe(true);
  });

  it("refuses per-rule size bounds: rclone's are global", () => {
    expect(rcloneArgsSupported(spec({ include: [{ minBytes: 5 }], exclude: [] })).unsupported[0]).toMatch(/GLOBAL/);
    expect(rcloneArgsSupported(spec({ exclude: [{ olderThanMs: 5 }] })).unsupported[0]).toMatch(/global/);
  });

  it("flags the constructs Go's RE2 cannot run (rclone is not a JS engine)", () => {
    expect(rcloneRegexDenial("^logs/.*\\.log$")).toBeNull();
    expect(rcloneRegexDenial("(?=x)")).toMatch(/lookaround/);
    expect(rcloneRegexDenial("(?<=x)")).toMatch(/lookaround/);
    expect(rcloneRegexDenial("(a)\\1")).toMatch(/backreference/);
  });

  it("global flags: bwlimit converts kB/s to bytes/s (rclone's unit is bytes, NOT bits)", () => {
    const g = rcloneGlobalFlags({ bandwidthKbps: 512, concurrency: 4, checksum: true, dryRun: true, ignoreExisting: true, compressWire: true, hardLinks: true });
    expect(g.flags).toContain("--bwlimit=524288");
    expect(g.flags).toContain("--transfers=4");
    expect(g.flags).toContain("--checksum");
    expect(g.flags).toContain("--dry-run");
    expect(g.flags).toContain("-vv");
    expect(g.flags).toContain("--ignore-existing");
    expect(g.flags).toContain("--link");
    expect(g.notes.join(" ")).toMatch(/no wire-compression/i);
    // Guard against the 8x incident: the value is BYTES/s, so no bit/byte conversion appears.
    expect(g.notes.join(" ")).toMatch(/Byte\/s, not bit\/s/);
    expect(g.flags.join(" ")).not.toMatch(/\* ?8\b/);
  });

  it("emits nothing for options that were not asked for (a tool flag RackMap invents is a bug)", () => {
    expect(rcloneGlobalFlags({})).toEqual({ flags: [], notes: [] });
  });
});

describe("AWS CLI bridge (its precedence is rsync's, backwards)", () => {
  it("emits the list in REVERSE order because later --include/--exclude win", () => {
    const s = spec({ include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["node_modules/"] }] });
    const v = awsS3FilterArgvValues(s);
    expect(v.slice(0, 2)).toEqual(["--exclude", "*"]); // catch-all first so includes only re-include
    const idxNode = v.indexOf("node_modules/*");
    const idxLog = v.indexOf("*.log");
    expect(idxNode).toBeGreaterThan(-1);
    expect(idxLog).toBeGreaterThan(-1);
    expect(idxNode).toBeGreaterThan(idxLog); // node_modules is decided AFTER *.log, i.e. wins
  });

  it("pairs every pattern with a flag and never emits an odd-length vector", () => {
    const v = awsS3FilterArgvValues(spec({ include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["**/.git/"] }] }));
    expect(v.length % 2).toBe(0);
    expect(v.filter((x, i) => i % 2 === 0).every((x) => x === "--include" || x === "--exclude")).toBe(true);
  });

  it("globToAwsPatterns prefixes the source-relative forms the CLI actually matches", () => {
    expect(globToAwsPatterns("**/*.log")).toEqual(["*.log"]);
    expect(globToAwsPatterns("**/tmp")).toEqual(["tmp", "*/tmp"]);
    expect(globToAwsPatterns("/logs/**")).toEqual(["logs/*", "logs"]);
    expect(globToAwsPatterns("cache/")).toEqual(["cache/*", "*/cache/*", "cache", "*/cache"]);
    expect(globToAwsPatterns("a/**/b")).toEqual(["a/*/b", "*/a/*/b", "a/b", "*/a/b"]);
    expect(globToAwsPatterns("**/.*")).toEqual([".*", "*/.*"]);
    expect(globToAwsPattern("**/*.log")).toBe("*.log");
  });

  it("refuses any pattern AWS would match more widely than the engine", () => {
    // aws `*` crosses `/`; a mid-element star or a non-final wildcard cannot be expressed safely.
    expect(awsGlobWideningDenial("**/a*b")).toMatch(/middle/);
    expect(awsGlobWideningDenial("**/logs*.log")).toMatch(/middle/);
    expect(awsGlobWideningDenial("a/*/b")).toMatch(/non-final/);
    expect(awsGlobWideningDenial("**/*-draft")).toBeNull();
    expect(awsGlobWideningDenial("*.log")).toBeNull();
  });

  it("refuses predicates the CLI has no flag for", () => {
    expect(awsS3ArgsSupported(spec({ exclude: [{ olderThanMs: 5 }] })).unsupported[0]).toMatch(/no time filter/);
    expect(awsS3ArgsSupported(spec({ exclude: [{ includeRegex: ["x"] }] })).ok).toBe(false);
    expect(awsS3ArgsSupported(spec({ include: [{ ext: ["log"] }], exclude: [] }))).toEqual({ ok: true, unsupported: [] });
  });

  it("carries the two caveats an operator will otherwise be bitten by", () => {
    const text = AWS_PATTERN_CAVEATS.join(" ");
    expect(text).toMatch(/later|precedence/i);
    expect(text).toMatch(/\*|slash|cross/i);
  });
});

describe("misc helpers", () => {
  it("sortNulDelimitedPaths gives a deterministic, `sort -z`-compatible order", () => {
    expect(sortNulDelimitedPaths(["b", "a", "c/x", "a/b", "A"])).toEqual(["A", "a", "a/b", "b", "c/x"]);
    expect(sortNulDelimitedPaths([])).toEqual([]);
  });

  it("bindShellQuote/currentShellQuote keep one quoting convention across both modules", () => {
    const original = currentShellQuote();
    expect(original("it's")).toBe(`'it'\\''s'`);
    expect(typeof original).toBe("function");
  });
});
