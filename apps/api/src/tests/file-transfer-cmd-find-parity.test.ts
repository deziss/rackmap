import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { compileFilter, parseFilterSpec, type FilterSpec } from "../lib/file-filters.js";
import { generateRsyncCommand, type GeneratedCommand, type TransferCommandInput } from "../lib/file-transfer-cmd.js";

/**
 * PARITY for the `find … | sort -z > LIST` + `rsync --files-from=LIST` mode (research addendum §7).
 *
 * This is the mode that carries everything rsync's own options cannot express — mtime age, size,
 * depth, regex-free age fields — so it is the one place where a WRONG generated command is
 * invisible: too broad and the operator ships files RackMap's preview said were excluded, too
 * narrow and the transfer is silently empty, which looks exactly like "your filter matched nothing".
 * A unit test cannot settle that, because the translator and the engine are two different
 * implementations of the same rules. So this file:
 *
 *   1. builds a REAL tree with real sizes and real mtimes,
 *   2. runs the GENERATED `sh -c` pipeline verbatim (only `${HOME}` and the root path are rewritten
 *      to the sandbox),
 *   3. asserts the NUL list find produced is EXACTLY the set `compileFilter()` keeps, and
 *   4. for one case, hands that list to real rsync and compares the transferred files.
 *
 * Every bug listed in the comments below was found this way, which is the argument for keeping the
 * harness even though it touches the filesystem. It lives under `node_modules/.cache`, next to the
 * other parity suite, so a crashed run leaves nothing tracked by git.
 */

const RSYNC = process.env.RSYNC_BIN ?? "rsync";
const FIND = process.env.FIND_BIN ?? "find";
const GNU_FIND = (() => {
  try {
    return execFileSync(FIND, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes("GNU");
  } catch {
    return false;
  }
})();
const haveRsync = (() => {
  try {
    execFileSync(RSYNC, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
})();

const DAY = 86_400_000;
/**
 * The clock the ENGINE is driven with and the reference point of every fixture mtime. Deliberately
 * the real wall clock rather than a frozen date: `find -mtime` can only ever compare against real
 * now, so a frozen reference would make the two sides disagree by the distance between the frozen
 * date and today. Fixture ages (1 and 10 days) and thresholds (3 days) stay FAR from a whole-day
 * boundary, which is the only place where find's truncation to days and the engine's exact-millisecond
 * comparison could split hairs.
 */
const NOW = Date.now();

/**
 * path -> [content length, age in days]. Every age sits FAR from the threshold of every spec below
 * (hours of margin), because a file exactly ON its bound is the one case where the two sides can
 * legitimately disagree: the engine's "now" is the millisecond this test runs at while find's "now"
 * is the whole second `date +%s` reports, and a boundary file separated by less than that drift can
 * land on either side. Nothing else can.
 */
const TREE: Record<string, [number, number]> = {
  "a.log": [10, 10],
  // Fractional ages: these two are what proves the age term is not rounded to whole days. With the
  // old `-mtime +1` form of a 36 h bound, old-40h.log was WRONGLY absent (40 h < 48 h); with the
  // old `-mtime -2` form of a 30 h bound, old-40h.log was WRONGLY present.
  "hourly/old-40h.log": [10, 40 / 24],
  "hourly/young-20h.log": [10, 20 / 24],
  "b.txt": [10, 10],
  "big.bin": [5000, 10],
  "small.bin": [10, 10],
  "zero.bin": [0, 10],
  "keep/c.log": [10, 1],
  "keep/d.txt": [10, 10],
  "keep/it's z.log": [10, 10],
  'keep/wéird "one".log': [10, 10],
  "tmp/e.log": [10, 10],
  "vendor/f.log": [10, 10],
  "run.log/inside.log": [1, 10],
  "node_modules/g.js": [10, 10],
  "deep/x/y/z.log": [10, 10],
  ".hidden/h.log": [10, 10],
};
const EMPTY_DIRS = ["empty-dir"];

const tmp = join(process.cwd(), "node_modules", ".cache", `rackmap-find-parity-${process.pid}`);
const root = join(tmp, "tree");
const home = join(tmp, "home");
const dest = join(tmp, "dst");

function buildTree(): string[] {
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(dest, { recursive: true });
  for (const [rel, [bytes, days]] of Object.entries(TREE)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "x".repeat(bytes));
    const t = (NOW - days * DAY) / 1000;
    execFileSync("touch", ["-d", `@${Math.round(t)}`, p]);
  }
  for (const d of EMPTY_DIRS) mkdirSync(join(root, d), { recursive: true });
  return walkFiles(root);
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      const rel = prefix === "" ? e : `${prefix}/${e}`;
      if (statSync(p).isDirectory()) walk(p, rel);
      else out.push(relative(root, p));
    }
  };
  walk(dir, "");
  return out.sort();
}

/** What the engine says: every FILE verdict true. Directory verdicts never enter a file list. */
/**
 * Engine verdicts for FILES only — a directory verdict is traversal advice, never a list entry.
 *
 * The subjects carry the REAL stat of each file (size, mtime, ctime, atime), read from disk after
 * the tree was built. Feeding the fixture's nominal age instead would be cheating in a specific and
 * dangerous direction: `touch` sets ctime to "just now", so a spec on `timeField: "changed"` would
 * be judged against a ctime the filesystem does not have, and the two halves of this file would
 * disagree for the wrong reason.
 */
function engineFiles(spec: FilterSpec): string[] {
  const compiled = compileFilter(spec, { nowMs: Date.now() });
  return Object.keys(TREE)
    .filter((rel) => {
      const st = statSync(join(root, rel));
      return compiled.test({ path: rel, type: "file", bytes: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, atimeMs: st.atimeMs });
    })
    .sort();
}

function commandFor(filters: FilterSpec, filterStyle?: TransferCommandInput["filterStyle"]): GeneratedCommand {
  return generateRsyncCommand({
    direction: "download",
    ...(filterStyle === undefined ? {} : { filterStyle }),
    from: { kind: "ssh", host: "h1.example.com", user: "ops", path: "/srv/app", sourceMode: "directory" },
    to: { kind: "local", path: "/srv/backup/app" },
    filters,
  });
}

/** Rewrites the sandbox-only tokens (`${HOME}`, the source root) out of a generated argv string. */
function localise(v: string): string {
  return v.replace(/\$\{HOME\}/g, home).replace("/srv/app", root);
}

/** Runs the list-building step verbatim and returns the NUL list it wrote, root-relative. */
function runListStep(cmd: GeneratedCommand): string[] {
  const step = cmd.stepsBefore.find((s) => s.command.includes(`${FIND} `) || s.command.includes("find "));
  if (!step) throw new Error(`no find step in: ${JSON.stringify(cmd.stepsBefore.map((s) => s.label))}`);
  const argv = step.argv.map(localise);
  const listArg = cmd.argv.find((a) => a.startsWith("--files-from=")) ?? "";
  expect(listArg, "the rsync command must reference the list").not.toBe("");
  const listFile = localise(listArg.slice("--files-from=".length));
  // The redirect target is SHELL TEXT: `${HOME}/…` is double-quoted by the display quoter so the
  // placeholder still expands, hence the quote-stripping here.
  const written = ((/>\s*(\S+)$/.exec(argv[2] ?? "") ?? [])[1] ?? "").replace(/^["']|["']$/g, "");
  expect(listFile, "the step writes the file rsync reads").toBe(written);
  execFileSync(argv[0] ?? "sh", argv.slice(1), { env: { ...process.env, HOME: home, LC_ALL: "C" } });
  // utf8: the tree's names are UTF-8 and find echoes those bytes; decoding them as latin1 would
  // turn "é" into two characters and make every comparison below lie.
  return readFileSync(listFile, "utf8")
    .split("\0")
    .filter((s) => s !== "")
    .map((s) => s.replace(/^\.\//, ""))
    .sort();
}

/** Specs that force the list mode (size / age / depth) or force it directly. */
const SPECS: Record<string, { filters: FilterSpec; style?: TransferCommandInput["filterStyle"]; note?: string }> = {
  "ext + age": { filters: { include: [{ ext: ["log"], olderThanMs: 3 * DAY }], exclude: [] } },
  "ext + size": { filters: { include: [{ ext: ["bin"], minBytes: 1000 }], exclude: [] } },
  "size upper bound": { filters: { include: [{ ext: ["bin"], maxBytes: 10 }], exclude: [] }, note: "the naive -0k form of this matched NOTHING" },
  "exact size window": { filters: { include: [{ ext: ["bin"], minBytes: 10, maxBytes: 10 }], exclude: [] } },
  "newer than": { filters: { include: [{ ext: ["log"], newerThanMs: 3 * DAY }], exclude: [] } },
  // `touch` rewrites ctime to build time, so the engine (ctime ≈ now) keeps nothing and find must
  // keep nothing too. If the translator wrongly emitted -mtime here, find would answer with the six
  // 10-day-old logs while the engine answers with none — that is what this case pins down.
  "ctime field": { filters: { include: [{ ext: ["log"], olderThanMs: 3 * DAY, timeField: "changed" }], exclude: [] } },
  // Both of these FAIL against a day-rounded -mtime translation, in opposite directions, which is
  // exactly why the age term is emitted as an exact `-newermt "@(now - bound)"` reference instead.
  "sub-day age bound (36 h older)": { filters: { include: [{ ext: ["log"], olderThanMs: 36 * 3_600_000 }], exclude: [] } },
  "sub-day age bound (30 h newer)": { filters: { include: [{ ext: ["log"], newerThanMs: 30 * 3_600_000 }], exclude: [] } },
  "max depth": { filters: { include: [{ ext: ["log"], maxDepth: 2 }], exclude: [] } },
  "min depth": { filters: { include: [{ ext: ["log"], minDepth: 2 }], exclude: [] } },
  "prune dir": { filters: { include: [], exclude: [{ includeGlobs: ["vendor/"] }] }, style: "files-from" },
  "prune nested dir": { filters: { include: [], exclude: [{ includeGlobs: ["deep/x"] }] }, style: "files-from" },
  "prune file": { filters: { include: [], exclude: [{ includeGlobs: ["tmp/e.log"] }] }, style: "files-from" },
  "prune basename glob": { filters: { include: [], exclude: [{ includeGlobs: ["*.gz"] }] }, style: "files-from" },
  "prune by ext": { filters: { include: [], exclude: [{ ext: ["log"], maxBytes: 100000 }] }, style: "files-from" },
  "dir-name carries ext": { filters: { include: [], exclude: [{ includeGlobs: ["run.log/"] }] }, style: "files-from" },
  "exclude type file prunes nothing": { filters: { include: [], exclude: [{ includeGlobs: ["tmp"], type: ["file"] }] }, style: "files-from" },
  "exclude type dir prunes": { filters: { include: [], exclude: [{ includeGlobs: ["tmp"], type: ["dir"] }] }, style: "files-from" },
  "paths selector": { filters: { include: [{ paths: ["keep/d.txt", "a.log"], olderThanMs: 3 * DAY }], exclude: [] } },
  "names selector": { filters: { include: [{ names: ["c.log", "z.log", "small.bin"], minBytes: 100 }], exclude: [] } },
  "type file only": { filters: { include: [{ ext: ["log"], type: ["file"], maxDepth: 3 }], exclude: [] } },
  "carve-out in include": { filters: { include: [{ includeGlobs: ["*.log"], excludeGlobs: ["tmp"] }], exclude: [] }, style: "files-from" },
  "dotfiles kept": { filters: { include: [{ ext: ["log"], hidden: "include" }], exclude: [] }, style: "files-from" },
  "two include rules mixed": { filters: { include: [{ ext: ["log"], maxDepth: 1 }, { names: ["small.bin"], olderThanMs: 3 * DAY }], exclude: [{ includeGlobs: ["node_modules/"] }] } },
  "empty spec": { filters: { include: [], exclude: [] }, style: "files-from" },
};

describe.skipIf(!GNU_FIND)("find + --files-from parity with compileFilter()", () => {
  const files = buildTree();

  it("the fixture tree is complete", () => {
    expect(files).toEqual(Object.keys(TREE).sort());
  });

  for (const [name, { filters, style }] of Object.entries(SPECS)) {
    it(`the generated list is exactly the engine's file set: ${name}`, () => {
      const spec = parseFilterSpec(filters);
      const cmd = commandFor(filters, style);
      expect(cmd.ok, cmd.refusal ?? "").toBe(true);
      expect(cmd.argv.some((a) => a.startsWith("--files-from=")), "list mode").toBe(true);
      expect(runListStep(cmd), `engine == find for ${name}`).toEqual(engineFiles(spec));
    });
  }

  it("the list is NUL-separated, sorted, root-relative and holds no directories", () => {
    const cmd = commandFor({ include: [{ ext: ["log"], maxDepth: 3 }], exclude: [{ includeGlobs: ["vendor/"] }] });
    expect(cmd.ok, cmd.refusal ?? "").toBe(true);
    const argv = cmd.stepsBefore[0]!.argv.map(localise);
    const listFile = ((/>\s*(\S+)$/.exec(argv[2] ?? "") ?? [])[1] ?? "").replace(/^["']|["']$/g, "");
    execFileSync(argv[0] ?? "sh", argv.slice(1), { env: { ...process.env, HOME: home, LC_ALL: "C" } });
    const raw = readFileSync(listFile, "utf8");
    expect(raw.endsWith("\0"), "terminated by NUL, which is what rsync -0 wants").toBe(true);
    expect(raw.includes("\n"), "no newline-delimited records").toBe(false);
    const names = raw.split("\0").filter(Boolean);
    expect(names).toEqual([...names].sort());
    for (const n of names) {
      expect(n.startsWith("./"), `relative to the root, printed by find . : ${n}`).toBe(true);
      expect(n.startsWith("./.")).toBe(false);
      expect(statSync(join(root, n)).isFile(), `only files: ${n}`).toBe(true);
    }
  });

  it("carries a name with a quote, a space and a non-ASCII letter through find and into the list", () => {
    // The odd name is part of the fixture tree, so every case above already exercises it; this
    // asserts the specific worry: shell quoting of `"` and space in the -path/-name operands.
    const cmd = commandFor({ include: [{ ext: ["log"], olderThanMs: 3 * DAY }], exclude: [] });
    expect(cmd.ok, cmd.refusal ?? "").toBe(true);
    const list = runListStep(cmd);
    expect(list).toContain('keep/wéird "one".log');
    expect(list).toContain("keep/it's z.log");
    expect(list).toEqual(engineFiles(parseFilterSpec({ include: [{ ext: ["log"], olderThanMs: 3 * DAY }], exclude: [] })));
  });

  it("emits no -printf: BusyBox find (RackMap's own base image) has no such primary", () => {
    // Verified against busybox 1.37 here: `find -printf` is "unrecognized", so a GNU-only
    // translation would fail on the Alpine host the operator actually runs this on.
    const cmd = commandFor({ include: [{ ext: ["log"], olderThanMs: 3 * DAY }], exclude: [] });
    const step = cmd.stepsBefore[0]!;
    expect(step.command).not.toMatch(/-printf|-fprint0?|-fls/);
    expect(step.command.startsWith(`mkdir -p "${"$"}{HOME}`), step.command).toBe(true);
    expect(step.command).toContain("&& cd ");
    expect(step.argv).toEqual(["sh", "-c", step.command]);
    expect(cmd.requires).toEqual(expect.arrayContaining(["find", "sort"]));
  });

  it("the pipeline is re-runnable from any cwd and writes only inside the generated dir", () => {
    const cmd = commandFor({ include: [{ ext: ["log"], maxBytes: 100 }], exclude: [] });
    const argv = cmd.stepsBefore[0]!.argv.map(localise);
    const before = readdirSync(process.cwd());
    execFileSync(argv[0] ?? "sh", argv.slice(1), { cwd: "/", env: { ...process.env, HOME: home } });
    expect(readdirSync(process.cwd())).toEqual(before);
    expect(readdirSync(join(home, ".config", "rackmap", "transfer")).length).toBeGreaterThan(0);
  });
});

describe.skipIf(!GNU_FIND || !haveRsync)("real rsync consumes the generated list", () => {
  it("transfers exactly the engine's set (rsync ${RSYNC})", () => {
    const filters: FilterSpec = { include: [{ ext: ["log"], maxDepth: 3 }], exclude: [{ includeGlobs: ["vendor/"] }] };
    const spec = parseFilterSpec(filters);
    const cmd = generateRsyncCommand({
      direction: "download",
      // Both paths are real paths in this sandbox so rsync can actually run. .runOn differs only to
      // say "these are two machines" — the generator refuses a plain local→local copy on purpose
      // (that is `cp -a`), and the argv it produces is what the check is about.
      from: { kind: "local", path: root, sourceMode: "directory", runOn: "rackmap" },
      to: { kind: "local", path: dest, runOn: "operator" },
      filters,
    });
    expect(cmd.ok, cmd.refusal ?? "").toBe(true);
    expect(cmd.argv.some((a) => a.startsWith("--files-from=")), "list mode chosen").toBe(true);

    // The list step FIRST: rsync reads a file the generator only promises is there because the
    // step before it wrote it. Skipping this would make rsync consume whatever an earlier test left
    // at that path, which is exactly how a fixed side-file name can bite an operator running two
    // transfers in parallel — see the note in docs/file-transfer-commands.md.
    for (const step of cmd.stepsBefore) {
      const sa = step.argv.map((a) => a.replace(/\$\{HOME\}/g, home));
      execFileSync(sa[0] ?? "sh", sa.slice(1), { env: { ...process.env, HOME: home, LC_ALL: "C" } });
    }
    const argv = cmd.argv.map((a) => a.replace(/\$\{HOME\}/g, home));
    // Both endpoints are local paths here, so the generated argv needs no other rewrite: the
    // `-e ssh…` transport only appears for an ssh leg.
    expect(argv[1]).not.toBe("-e");
    execFileSync(argv[0] ?? "rsync", argv.slice(1), {
      env: { ...process.env, HOME: home, LC_ALL: "C" },
      maxBuffer: 1 << 24,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const got: string[] = [];
    const walk = (d: string, prefix: string): void => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        const rel = prefix === "" ? e : `${prefix}/${e}`;
        if (statSync(p).isDirectory()) walk(p, rel);
        else got.push(rel);
      }
    };
    walk(dest, "");
    expect(got.sort()).toEqual(engineFiles(spec));
    expect(got).toContain("keep/it's z.log");
  });
});
