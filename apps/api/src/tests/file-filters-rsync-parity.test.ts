import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFilterSpec, rsyncFilterArgvValues, rsyncFilterFileContents, rsyncFilterTranslationSupported, compileFilter, type FilterSpec } from "../lib/file-filters.js";

/**
 * PARITY against the real `rsync` binary.
 *
 * `file-filters.ts` claims to implement rsync's documented pattern grammar, and three consumers
 * (backup jobs, the preview endpoint, the command generators) rely on that claim. A unit test can
 * only prove the engine agrees with itself; this file builds a real tree, runs real rsync in dry
 * run against it, and asserts the engine's file verdicts are EXACTLY the set rsync lists — for
 * both transport forms (argument vector and `--exclude-from` file), because those are separate
 * code paths that could drift.
 *
 * Every case here started as an observed difference. The anchoring ones especially: rsync matches
 * a pattern containing a slash at ANY depth, while the engine (correctly, for a path-based API)
 * matches it against the root-relative path, and only `globToRsyncPattern()`'s anchor reconciles
 * them.
 */

const RSYNC = process.env.RSYNC_BIN ?? "rsync";
const haveRsync = (() => {
  try {
    execFileSync(RSYNC, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
})();

const TREE = [
  "etc/nginx/nginx.conf",
  "etc/nginx/nginx.conf.bak",
  "etc/nginx/x.yml",
  "etc/ssl/private/key.pem",
  "etc/app.yml",
  "etc/.hidden.conf",
  "backup/etc/app/y.yml",
  "var/log/a.log",
  "var/log/b.log.gz",
  "home/deploy/.env",
  "node_modules/pkg/index.conf",
  "src/site/a.conf",
  "src/site/deep/b.conf",
  "src/.ssl/c.conf",
  "top.conf",
  "other.txt",
  "data.bin",
  "d/note.txt",
  "d/z.md",
  "deep/d/note.txt",
  "logs/a.conf",
  "q/logs/b.conf",
];

const SPECS: Record<string, FilterSpec> = {
  "simple-ext": { include: [{ ext: ["conf"] }], exclude: [] },
  "glob-only": { include: [{ includeGlobs: ["**/*.log"] }], exclude: [] },
  "basename-glob": { include: [{ includeGlobs: ["*.log"] }], exclude: [] },
  "exclude-only": { include: [], exclude: [{ includeGlobs: ["*.gz", "node_modules/"] }] },
  "anchor-etc": { include: [{ includeGlobs: ["/etc/**"] }], exclude: [] },
  "dir-excl": { include: [], exclude: [{ includeGlobs: ["node_modules/"] }] },
  "nested-dir-excl": { include: [], exclude: [{ includeGlobs: ["logs/"] }] },
  "preset-logs": { include: [{ preset: "logs" }], exclude: [] },
  "preset-code": { include: [{ preset: "code" }], exclude: [] },
  "preset-config": { include: [{ preset: "config" }], exclude: [] },
  "names+paths": { include: [{ names: ["top.conf"] }, { paths: ["etc/app.yml"] }], exclude: [] },
  "carve-in-include": { include: [{ includeGlobs: ["/etc/**"], excludeGlobs: ["/etc/ssl/**"] }], exclude: [] },
  "dotfiles-wanted": { include: [{ ext: ["conf"], hidden: "include" }], exclude: [] },
  "multi-or": { include: [{ includeGlobs: ["/etc/**"] }, { names: ["top.conf"] }], exclude: [] },
  "anchor-exclude-subtree": { include: [], exclude: [{ includeGlobs: ["/src/site/**"] }] },
  "media-preset": { include: [{ preset: "media" }], exclude: [] },
  // --- anchoring: a pattern with a slash but no leading dir-glob is ROOT-PINNED by the engine ---
  "anchored-inpath-include": { include: [{ includeGlobs: ["etc/app/*.yml"] }], exclude: [] },
  "anchored-inpath-exclude": { include: [], exclude: [{ includeGlobs: ["d/*.txt"] }] },
  "anchored-name-include": { include: [{ paths: ["d/note.txt"] }], exclude: [] },
  "anchored-mid-glob": { include: [{ includeGlobs: ["/etc/**/x.yml"] }], exclude: [] },
};

/**
 * `-rlpt -m -n --out-format=%n` is the closest thing rsync has to a preview: it prints the names
 * it would transfer, creates nothing, and `-m` keeps a selective include set from listing the
 * empty parent directories it creates along the way (directory verdicts are traversal advice in
 * the engine too, so only FILE verdicts may be compared).
 */
function rsyncArgs(root: string, dest: string, argv: string[]): string[] {
  const out = execFileSync(RSYNC, ["-rlpt", "-m", "-n", "--out-format=%n", ...argv, `${root}/`, `${dest}/`], { encoding: "utf8" });
  return out.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.endsWith("/")).sort();
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(root, p));
    }
  };
  walk(root);
  return out.sort();
}

const NOW = Date.UTC(2026, 0, 15);
const tmp = join(process.cwd(), "node_modules", ".cache", `rackmap-parity-${process.pid}`);
const root = join(tmp, "src");
const dest = join(tmp, "dst");

/** One fixture tree per file: the specs never mutate it, so building it once is enough. */
function buildTree(): string[] {
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const f of TREE) {
    const p = join(root, f);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "x".repeat(10));
  }
  mkdirSync(join(root, "empty-dir"), { recursive: true });
  return walkFiles(root);
}

describe.skipIf(!haveRsync)(`rsync parity (${RSYNC})`, () => {
  const subjects = buildTree();

  it("the fixture tree is complete", () => {
    expect(subjects).toEqual(walkFiles(root));
    expect(subjects.length).toBe(TREE.length);
  });

  for (const [name, raw] of Object.entries(SPECS)) {
    it(`engine verdicts == rsync's file list: ${name}`, () => {
      const spec = parseFilterSpec(raw);
      const support = rsyncFilterTranslationSupported(spec);
      const compiled = compileFilter(spec, { nowMs: NOW });
      const engine = subjects
        .filter((p) => compiled.test({ path: p, type: "file", bytes: 10, mtimeMs: NOW - 86_400_000, ctimeMs: NOW, atimeMs: NOW }))
        .sort();

      if (!support.ok) {
        // An unsupported spec is a REFUSAL in the generators, so its rsync output is not a
        // promise. What must hold instead: the check fires, and the reason is actionable.
        expect(support.unsupported.join(" "), name).toMatch(/files-from|carve-out|UNION|dotfile/);
        return;
      }

      expect(rsyncArgs(root, dest, rsyncFilterArgvValues(spec, { recursive: true })), `${name}: argument form`).toEqual(engine);

      const ruleFile = join(tmp, "rules.conf");
      const contents = rsyncFilterFileContents(spec, { recursive: true });
      if (contents === "") {
        // No rules at all means there is no file to write; the argument form proved parity above.
        expect(rsyncFilterArgvValues(spec).length, name).toBe(0);
        return;
      }
      writeFileSync(ruleFile, contents);
      expect(rsyncArgs(root, dest, [`--exclude-from=${ruleFile}`]), `${name}: --exclude-from file`).toEqual(engine);
    });
  }

  it("an empty spec transfers the whole tree (rsync has no dotfile default)", () => {
    const spec = parseFilterSpec({});
    expect(rsyncArgs(root, dest, rsyncFilterArgvValues(spec, { recursive: true }))).toEqual(subjects);
  });

  it("the generated rule file is valid rsync filter syntax (comments and all)", () => {
    const spec = parseFilterSpec({ include: [{ ext: ["conf"], excludeGlobs: ["top.conf"] }], exclude: [{ includeGlobs: ["node_modules/"] }] });
    const ruleFile = join(tmp, "hash.conf");
    writeFileSync(ruleFile, rsyncFilterFileContents(spec));
    const text = JSON.parse(JSON.stringify(readFileSync(ruleFile, "utf8"))) as string;
    expect(text.split("\n").filter((l) => l.startsWith("#"))).toHaveLength(2);
    expect(() => rsyncArgs(root, dest, [`--exclude-from=${ruleFile}`])).not.toThrow();
  });
});
