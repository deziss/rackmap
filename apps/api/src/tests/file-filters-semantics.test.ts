import { describe, expect, it } from "vitest";
import { compileFilter, parseFilterSpec, type CompiledFilter, type FilterSpec, type FilterSubject } from "../lib/file-filters.js";

/**
 * Engine VERDICTS, as opposed to `file-filters.test.ts`'s "what is accepted" and
 * `file-filters-rsync-parity.test.ts`'s "does the real rsync agree".
 *
 * Every table below was captured from the engine and then read against rsync's documented
 * semantics by hand, because this module's whole job is to be the answer three consumers agree
 * on (backup job, preview endpoint, command generators). `nowMs` is always supplied by the
 * caller: the engine has no clock, which is what makes these tables exact.
 */

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const D = 86_400_000;
const OLD = NOW - 10 * D;

const file = (path: string, over: Partial<FilterSubject> = {}): FilterSubject => ({
  path,
  type: "file",
  bytes: 10,
  mtimeMs: OLD,
  ctimeMs: OLD,
  atimeMs: OLD,
  ...over,
});
const dir = (path: string): FilterSubject => ({ path, type: "dir", bytes: 0, mtimeMs: OLD });

const compile = (raw: unknown, nowMs = NOW): CompiledFilter => compileFilter(parseFilterSpec(raw), { nowMs });

/** Compact verdict string: "keep a.log, drop a.txt" tables stay readable in the diff. */
const verdict = (raw: unknown, paths: string[]): string[] => {
  const f = compile(raw);
  return paths.filter((p) => f.test(file(p)));
};

const CORPUS = [
  "a.log",
  "keep.me",
  "d/a.log",
  "d/b.txt",
  "d/e/a.log",
  ".a.log",
  "d/.git/config",
  "node_modules/x.js",
  "vendor/x.log",
  "A.LOG",
  "a.gz",
];

describe("an empty spec copies everything, dotfiles included", () => {
  it("keeps every subject", () => {
    const f = compile({});
    for (const p of CORPUS) expect(f.test(file(p)), p).toBe(true);
    expect(f.test(dir("d"))).toBe(true);
    expect(f.selective).toBe(false);
    expect(f.testAll([file("a.log"), dir("d")])).toEqual([true, true]);
  });

  it("'no filtering' is not 'no dotfiles' — the distinction that would silently lose .env", () => {
    const noFilter = compile({});
    const excludingLogs = compile({ exclude: [{ includeGlobs: ["*.log"] }] });
    expect(noFilter.test(file(".a.log"))).toBe(true);
    expect(excludingLogs.test(file(".a.log"))).toBe(false); // dotfile default kicks in once you filter
  });
});

describe("extension selection (the common case: 'just the configs')", () => {
  const raw = { include: [{ ext: ["log"] }] };

  it("matches the extension at every depth and nothing else", () => {
    expect(verdict(raw, CORPUS)).toEqual(["a.log", "d/a.log", "d/e/a.log", "vendor/x.log", "A.LOG"]);
  });

  it("is case-insensitive on the extension (a.log and A.LOG are the same kind of file)", () => {
    const f = compile(raw);
    expect(f.test(file("A.LOG"))).toBe(true);
    expect(f.test(file("x.Log"))).toBe(true);
  });

  it("is case-SENSITIVE on the rest of the name only insofar as patterns are (ext has no case)", () => {
    expect(compile({ include: [{ ext: ["LOG"] }] }).test(file("a.log"))).toBe(true);
  });

  it("keeps the whole dotfile corpus out, including the log-shaped ones", () => {
    const f = compile(raw);
    expect(f.test(file(".a.log"))).toBe(false);
    expect(f.test(file("d/.env.log"))).toBe(false);
  });

  it("reports itself as selective, which is what makes the generators emit `- *`", () => {
    expect(compile(raw).selective).toBe(true);
    expect(compile({ exclude: [{ ext: ["log"] }] }).selective).toBe(false);
  });
});

describe("globs: the rsync grammar, anchored exactly where rsync anchors", () => {
  it("a slash-less glob is a basename match at any depth", () => {
    expect(verdict({ include: [{ includeGlobs: ["*.log"] }] }, CORPUS)).toEqual(["a.log", "d/a.log", "d/e/a.log", "vendor/x.log"]);
  });

  it("globs are CASE-SENSITIVE while extensions are not (rsync needs --ignore-case for the rest)", () => {
    const f = compile({ include: [{ includeGlobs: ["*.log"] }] });
    expect(f.test(file("a.log"))).toBe(true);
    expect(f.test(file("A.LOG"))).toBe(false); // `*.log` is a text pattern, matched exactly
    expect(compile({ include: [{ ext: ["log"] }] }).test(file("A.LOG"))).toBe(true); // ext is a semantic test
  });

  it("`**/x` matches at the root AND deeper", () => {
    const f = compile({ include: [{ includeGlobs: ["**/a.log"] }] });
    expect(f.test(file("a.log"))).toBe(true);
    expect(f.test(file("d/e/a.log"))).toBe(true);
  });

  it("`*` does not cross a slash", () => {
    const f = compile({ include: [{ includeGlobs: ["d/*.log"] }] });
    expect(f.test(file("d/a.log"))).toBe(true);
    expect(f.test(file("d/e/a.log"))).toBe(false);
  });

  it("a leading slash anchors to the transfer root", () => {
    const f = compile({ include: [{ includeGlobs: ["/a.log", "d/b.txt"] }] });
    expect(f.test(file("a.log"))).toBe(true);
    expect(f.test(file("d/a.log"))).toBe(false);
    expect(f.test(file("d/b.txt"))).toBe(true);
    expect(f.test(file("q/d/b.txt"))).toBe(false); // anchored, so NOT a basename match
  });

  it("`/a/**/b` covers a/b and a/x/b but not b at the root", () => {
    const f = compile({ include: [{ includeGlobs: ["/a/**/b"] }] });
    for (const p of ["a/b", "a/x/b", "a/x/y/b"]) expect(f.test(file(p)), p).toBe(true);
    for (const p of ["b", "x/a/b", "ab/b"]) expect(f.test(file(p)), p).toBe(false);
  });

  it("`X/**` matches the directory itself as well as its contents (the engine's convention)", () => {
    const f = compile({ exclude: [{ includeGlobs: ["/etc/**"] }] });
    expect(f.test(file("etc/hosts"))).toBe(false);
    expect(f.test(dir("etc"))).toBe(false);
    expect(f.test(file("backup/etc/x"))).toBe(true); // anchored: a deeper `etc` is untouched
  });

  it("a trailing slash means directories only", () => {
    const f = compile({ exclude: [{ includeGlobs: ["node_modules/"] }] });
    expect(f.test(dir("node_modules"))).toBe(false);
    expect(f.test(file("node_modules"))).toBe(true); // not a directory, so not matched
    expect(f.test(file("node_modules/x.js"))).toBe(false); // pruned: rsync never descends
    expect(f.test(file("d/node_modules/x.js"))).toBe(false); // basename match, any depth
  });

  it("'?' is one character but not a slash", () => {
    const f = compile({ include: [{ includeGlobs: ["a?b"] }] });
    expect(f.test(file("axb"))).toBe(true);
    expect(f.test(file("ab"))).toBe(false);
    expect(f.test(file("a/b"))).toBe(false);
  });

  it("dotfiles are hidden by the DOTFILE rule, not by glob semantics: '*' matches a leading dot", () => {
    const f = compile({ include: [{ includeGlobs: ["*"], hidden: "include" }] });
    expect(f.test(file(".a.log"))).toBe(true);
    expect(f.test(file("a.log"))).toBe(true);
  });
});

describe("names, paths and the OR/AND structure of a rule", () => {
  it("names: matches the basename at any depth, case-sensitively", () => {
    const f = compile({ include: [{ names: ["keep.me"] }] });
    expect(f.test(file("keep.me"))).toBe(true);
    expect(f.test(file("d/keep.me"))).toBe(true);
    expect(f.test(file("Keep.me"))).toBe(false);
    expect(f.test(file("keep.me.bak"))).toBe(false);
  });

  it("paths: exact root-relative match, nothing else", () => {
    const f = compile({ include: [{ paths: ["d/b.txt"] }] });
    expect(f.test(file("d/b.txt"))).toBe(true);
    expect(f.test(file("b.txt"))).toBe(false);
    expect(f.test(file("d/e/b.txt"))).toBe(false);
    expect(f.test(file("x/d/b.txt"))).toBe(false);
  });

  it("ext/names/paths are ONE OR-ed name group", () => {
    const f = compile({ include: [{ ext: ["log"], names: ["keep.me"] }] });
    expect(f.test(file("a.log"))).toBe(true); // either is enough
    expect(f.test(file("keep.me"))).toBe(true);
    expect(f.test(file("a.txt"))).toBe(false);
  });

  it("includeGlobs ANDs with the name group (that is why the rsync translation refuses it)", () => {
    const f = compile({ include: [{ ext: ["log"], includeGlobs: ["vendor/*"] }] });
    expect(f.test(file("vendor/x.log"))).toBe(true);
    expect(f.test(file("vendor/x.txt"))).toBe(false); // glob matched, extension did not
    expect(f.test(file("a.log"))).toBe(false); // extension matched, glob did not
  });

  it("several include rules are OR-ed", () => {
    const f = compile({ include: [{ ext: ["conf"] }, { names: ["Makefile"] }] });
    expect(f.test(file("a.conf"))).toBe(true);
    expect(f.test(file("sub/Makefile"))).toBe(true);
    expect(f.test(file("a.log"))).toBe(false);
  });

  it("exclude rules always win over include rules", () => {
    const f = compile({ include: [{ includeGlobs: ["**/*"] }], exclude: [{ includeGlobs: ["vendor/"] }] });
    expect(f.test(file("a.log"))).toBe(true);
    expect(f.test(file("vendor/x.log"))).toBe(false);
  });
});

describe("per-rule carve-outs (the 'everything except' shape)", () => {
  it("excludeGlobs on an include rule removes exactly those files", () => {
    const f = compile({ include: [{ ext: ["log"], excludeGlobs: ["keep.log"] }] });
    expect(f.test(file("a.log"))).toBe(true);
    expect(f.test(file("keep.log"))).toBe(false);
    expect(f.test(file("logs/keep.log"))).toBe(false); // basename carve-out, any depth
  });

  it("a carve-out rescues a file only when no ANCESTOR DIRECTORY is itself excluded", () => {
    // This is the rsync rule, not a quirk: rsync never opens a directory its list rejects, so a
    // `+ vendor/keep.txt` line can never be reached under `- vendor/`. Verified against rsync
    // 3.5.2 — engine and tool give the same answer, which is the point of one filter truth.
    const pruned = compile({ exclude: [{ includeGlobs: ["vendor/"], excludeGlobs: ["vendor/keep.txt"] }] });
    expect(pruned.test(file("vendor/x.log"))).toBe(false);
    expect(pruned.test(file("vendor/keep.txt"))).toBe(false); // re-include cannot beat the pruned parent
    // The same carve-out on a rule that does not exclude a directory works as you would hope.
    const rescued = compile({ exclude: [{ includeGlobs: ["*.tmp"], excludeGlobs: ["keep.tmp"] }] });
    expect(rescued.test(file("a.tmp"))).toBe(false);
    expect(rescued.test(file("keep.tmp"))).toBe(true);
    expect(rescued.test(file("d/keep.tmp"))).toBe(true);
  });
});

describe("side conditions: size, age, depth, type, hidden", () => {
  it("size bounds apply to files and are inclusive", () => {
    const f = compile({ exclude: [{ maxBytes: 100 }] });
    expect(f.test(file("small", { bytes: 100 }))).toBe(false);
    expect(f.test(file("big", { bytes: 101 }))).toBe(true);
    const minOnly = compile({ include: [{ minBytes: 10, ext: ["log"] }] });
    expect(minOnly.test(file("a.log", { bytes: 10 }))).toBe(true);
    expect(minOnly.test(file("a.log", { bytes: 9 }))).toBe(false);
  });

  it("missing size evidence fails closed for files, never prunes a directory", () => {
    const f = compile({ include: [{ minBytes: 5 }] });
    expect(f.test({ path: "a.log", type: "file", bytes: null, mtimeMs: null })).toBe(false);
    expect(f.test({ path: "d", type: "dir", bytes: 0, mtimeMs: OLD })).toBe(true); // traversal advice
  });

  it("olderThanMs uses mtime by default and honours timeField", () => {
    const byMtime = compile({ include: [{ olderThanMs: 5 * D }] }, NOW);
    expect(byMtime.test(file("old", { mtimeMs: NOW - 10 * D }))).toBe(true);
    expect(byMtime.test(file("new", { mtimeMs: NOW - 1 * D }))).toBe(false);
    const byCtime = compile({ include: [{ olderThanMs: 5 * D, timeField: "changed" }] }, NOW);
    expect(byCtime.test(file("x", { mtimeMs: NOW, ctimeMs: NOW - 10 * D }))).toBe(true);
    expect(byCtime.test(file("y", { mtimeMs: NOW - 10 * D, ctimeMs: NOW }))).toBe(false);
    const byAtime = compile({ include: [{ olderThanMs: 5 * D, timeField: "accessed" }] }, NOW);
    expect(byAtime.test(file("z", { mtimeMs: NOW, ctimeMs: NOW, atimeMs: NOW - 10 * D }))).toBe(true);
  });

  it("newerThanMs is the mirror image", () => {
    const f = compile({ include: [{ newerThanMs: 5 * D }] }, NOW);
    expect(f.test(file("new", { mtimeMs: NOW - 1 * D }))).toBe(true);
    expect(f.test(file("old", { mtimeMs: NOW - 10 * D }))).toBe(false);
  });

  it("a missing mtime fails closed for files", () => {
    const f = compile({ include: [{ ext: ["log"], olderThanMs: 1 }] }, NOW);
    expect(f.test({ path: "a.log", type: "file", bytes: 1, mtimeMs: null })).toBe(false);
  });

  it("depth counts path segments (a/b.txt is depth 2)", () => {
    const max2 = compile({ include: [{ ext: ["log"], maxDepth: 2 }] });
    expect(max2.test(file("a.log"))).toBe(true); // depth 1
    expect(max2.test(file("d/a.log"))).toBe(true); // depth 2
    expect(max2.test(file("d/e/a.log"))).toBe(false); // depth 3
    const min2 = compile({ include: [{ ext: ["log"], minDepth: 2 }] });
    expect(min2.test(file("a.log"))).toBe(false);
    expect(min2.test(file("d/a.log"))).toBe(true);
  });

  it("type gates on the kind for FILES, while directories stay traversable either way", () => {
    const filesOnly = compile({ include: [{ type: ["file"] }] });
    expect(filesOnly.test(file("a.log"))).toBe(true);
    // A directory is never "the copy set" — keeping it is traversal advice, so a files-only rule
    // still keeps the tree above those files. This is also why the rsync bridge maps a type gate
    // onto `-l`/`--no-limbs` rather than onto a filter pattern.
    expect(filesOnly.test(dir("d"))).toBe(true);
    const withDirs = compile({ include: [{ type: ["file", "dir"] }] });
    expect(withDirs.test(dir("d"))).toBe(true);
    const links = compile({ include: [{ type: ["symlink"] }] });
    expect(links.test({ path: "l", type: "symlink", bytes: 0, mtimeMs: OLD })).toBe(true);
    expect(links.test(file("a.log"))).toBe(false);
  });

  it('hidden: "include" is spec-wide, which is why the rsync bridge refuses mixed policies', () => {
    const f = compile({ include: [{ ext: ["log"], hidden: "include" }] });
    expect(f.test(file(".a.log"))).toBe(true);
    const g = compile({ include: [{ ext: ["log"] }, { ext: ["env"], hidden: "include" }] });
    expect(g.test(file(".a.log"))).toBe(true); // ANY rule asking for dotfiles admits them everywhere
  });

  it("regex is a partial, case-insensitive match on the whole relative path", () => {
    const f = compile({ include: [{ includeRegex: ["^vendor/"] }] });
    expect(f.test(file("vendor/x.log"))).toBe(true);
    expect(f.test(file("VENDOR/x.log"))).toBe(true); // case-insensitive by contract
    expect(f.test(file("x/vendor/y.log"))).toBe(false); // anchored by the caller's ^
    const partial = compile({ include: [{ includeRegex: ["vendor"] }] });
    expect(partial.test(file("third_party/vendor/y.log"))).toBe(true);
  });

  it("excludeRegex removes, and combining both selector kinds ANDs within the rule", () => {
    const f = compile({ exclude: [{ includeGlobs: ["**/*.log"], excludeRegex: ["keep"] }] });
    expect(f.test(file("a.log"))).toBe(false);
    expect(f.test(file("keep.log"))).toBe(true);
    expect(f.test(file("a.txt"))).toBe(true);
  });
});

describe("directories are traversal advice, not copy candidates", () => {
  it("a directory verdict is an OVER-approximation from the patterns, never a directory listing", () => {
    const f = compile({ include: [{ ext: ["log"] }] });
    // `emptydir` may well contain `x.log` — the filter sees paths and stats, not listings, so it
    // keeps the branch rather than pruning files that would have matched. Preview counts can
    // therefore be a superset at directory level; file verdicts are the exact copy set.
    expect(f.test(dir("d"))).toBe(true);
    expect(f.test(dir("emptydir"))).toBe(true);
    expect(f.test(dir("node_modules"))).toBe(true);
  });

  it("a directory that DEFINITELY matches an exclude rule is pruned, and so is everything below", () => {
    const f = compile({ exclude: [{ includeGlobs: ["node_modules/"] }] });
    expect(f.test(dir("node_modules"))).toBe(false);
    expect(f.test(dir("a/node_modules"))).toBe(false);
    expect(f.test(file("a/node_modules/b.log"))).toBe(false);
    expect(f.test(dir("a"))).toBe(true); // the PARENT is still fine — only the matched branch is cut
  });

  it("prefixLive prunes whole branches with no clock and no stats", () => {
    const f = compile({ include: [{ includeGlobs: ["src/**"] }] });
    expect(f.prefixLive("src")).toBe(true);
    expect(f.prefixLive("src/a/b")).toBe(true);
    expect(f.prefixLive("vendor")).toBe(false);
    expect(compile({}).prefixLive("anything")).toBe(true);
  });

  it("prefixLive cannot prune on an unknown stat (a branch is never closed on missing data)", () => {
    const f = compile({ include: [{ ext: ["log"], minBytes: 10 }] });
    expect(f.prefixLive("src")).toBe(true);
  });
});

describe("presets behave like the rules they expand to", () => {
  it("config keeps dotfiles, drops build trees", () => {
    const f = compile({ include: [{ preset: "config" }] });
    for (const p of ["etc/nginx.conf", "app/.env", "sshd_config", "etc/nginx/nginx.conf"]) expect(f.test(file(p)), p).toBe(true);
    for (const p of ["a.txt", "dist/app.conf", "node_modules/pkg/a.conf"]) expect(f.test(file(p)), p).toBe(false);
  });

  it("logs drops compressed rotations", () => {
    const f = compile({ include: [{ preset: "logs" }] });
    expect(f.test(file("var/log/a.log"))).toBe(true);
    expect(f.test(file("var/log/a.log.gz"))).toBe(false);
  });

  it("code excludes the build/dependency directories", () => {
    const f = compile({ include: [{ preset: "code" }] });
    expect(f.test(file("src/a.ts"))).toBe(true);
    for (const p of ["node_modules/x/index.js", "vendor/v/a.go", "dist/bundle.js", "target/c/a.class", "pkg/__pycache__/a.pyc"]) {
      expect(f.test(file(p)), p).toBe(false);
    }
  });

  it("nothing-but-config is exclusive rather than merely descriptive", () => {
    const f = compile({ include: [{ preset: "nothing-but-config" }] });
    expect(f.test(file("etc/app.conf"))).toBe(true);
    expect(f.test(file("var/log/a.log"))).toBe(false);
  });
});

describe("explainability (the preview endpoint and 'why was this copied?')", () => {
  it("describe() states the mode, each rule, and the dotfile decision", () => {
    const lines = compile({ include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["vendor/"] }] }).describe();
    expect(lines[0]).toMatch(/Selective include set/);
    expect(lines).toContain("include[0] ext: .log");
    expect(lines).toContain("exclude[0] globs: vendor/");
    expect(lines.some((l) => /Dotfiles are excluded/.test(l))).toBe(true);
    expect(lines.some((l) => /AND with it/.test(l))).toBe(true);
    expect(lines.some((l) => /Missing size\/mtime evidence fails closed/.test(l))).toBe(true);
  });

  it("patternSources() lists what was evaluated, in order, with its origin", () => {
    expect(compile({ include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["node_modules/", "**/.git/"] }] }).patternSources()).toEqual(["ext:log", "node_modules/", "**/.git/"]);
    expect(compile({ include: [{ includeRegex: ["^vendor/"] }] }).patternSources()).toEqual(["re:^vendor/"]);
    expect(compile({}).patternSources()).toEqual([]);
  });

  it("the compiled spec is the normalised one, never the caller's object", () => {
    const raw = { include: [{ ext: [".LOG"] }], exclude: [] };
    const f = compile(raw);
    expect(f.spec.include[0]!.ext).toEqual(["log"]);
    expect(f.spec).not.toBe(raw);
  });

  it("testAll matches test() element for element (the streaming path cannot drift)", () => {
    const f = compile({ include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["vendor/"] }] });
    const subjects = CORPUS.map((p) => file(p));
    expect(f.testAll(subjects)).toEqual(subjects.map((s) => f.test(s)));
  });
});

describe("the engine has no clock and no state", () => {
  it("two compiles at different nowMs give different verdicts for the same subject", () => {
    const subject = file("a.log", { mtimeMs: Date.UTC(2026, 0, 10) });
    const raw = { include: [{ ext: ["log"], olderThanMs: 5 * D }] };
    // Two days old vs a five-day bound: not old enough.
    expect(compile(raw, Date.UTC(2026, 0, 12)).test(subject)).toBe(false);
    // Ten days later it is, with the same compiled rule set.
    expect(compile(raw, Date.UTC(2026, 0, 22)).test(subject)).toBe(true);
  });

  it("a compiled filter is reusable across subjects and across repeat calls", () => {
    const f = compile({ include: [{ ext: ["log"] }] });
    const first = f.test(file("a.log"));
    expect(f.test(file("a.txt"))).toBe(false);
    expect(f.test(file("a.log"))).toBe(first);
    expect(f.testAll([file("a.log"), file("a.log")])).toEqual([first, first]);
  });

  it("a subject with a trailing slash is a directory even if the caller forgot to say so", () => {
    const f = compile({ include: [{ type: ["dir"] }] });
    expect(f.test({ path: "d/", type: "file", bytes: 0, mtimeMs: OLD })).toBe(true);
  });

  it("a leading ./ is tolerated on the subject side (walkers differ in style)", () => {
    const f = compile({ include: [{ ext: ["log"] }] });
    expect(f.test(file("./a.log"))).toBe(true);
  });
});

describe("exclusion-only specs mirror what an operator means by 'everything except'", () => {
  it("keeps everything unnamed and drops the named set at any depth", () => {
    const f = compile({ exclude: [{ includeGlobs: ["node_modules/", "**/.git/"] }] });
    expect(f.test(file("src/a.ts"))).toBe(true);
    expect(f.test(file("node_modules/x.js"))).toBe(false);
    expect(f.test(file("a/b/.git/config"))).toBe(false);
    expect(f.test(file("d/.git/config"))).toBe(false); // .git is a hidden path too, so it never appears
  });

  it("a selective include plus a broad re-exclude yields exactly the intersection", () => {
    const spec: FilterSpec = {
      include: [{ includeGlobs: ["/etc/**"] }],
      exclude: [{ includeGlobs: ["**/private/"] }],
    };
    const f = compile(spec);
    expect(f.test(file("etc/app.yml"))).toBe(true);
    expect(f.test(file("etc/ssl/private/key.pem"))).toBe(false);
    expect(f.test(file("backup/etc/app.yml"))).toBe(false);
  });
});
