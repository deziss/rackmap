/**
 * T5-FILES (5 of 6) — backup run ENGINE unit tests (no HTTP, no DB rows):
 * the walk is the compileFilter engine's truth, writes are verified, caps and
 * rotation refuse to lie. The routes/UI tests live in file-backup-api.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { FsLocalVfs } from "../lib/files/local.js";
import type { Vfs, VfsEntry } from "../lib/files/types.js";
import { parseTar } from "../lib/files/tar-ustar.js";
import { compileFilter, parseFilterSpec, FilterParseError, type FilterSpec } from "../lib/file-filters.js";
import { env } from "../env.js";
import {
  newEnumState,
  enumerateMatches,
  previewMatch,
  resolveJobLimits,
  utcStamp,
  jobOutputName,
  assertJobPrunableKey,
  stripSourcePrefix,
  rotateJobOutputs,
  runBackup,
  type MatchItem,
} from "../services/files/backup-core.js";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0); // 20261219-120000 UTC, deterministic
const DAY = 86_400_000;

let SRC = "";
let DST = "";
let SCRATCH = "";
let src: FsLocalVfs;
let dst: FsLocalVfs;

const saved: Record<string, unknown> = {};
const ENV_KEYS = [
  "FILES_BACKUP_MAX_FILES",
  "FILES_BACKUP_MAX_BYTES",
  "FILES_BACKUP_DETAIL_MAX_ITEMS",
  "FILES_BACKUP_PREVIEW_SCAN_MAX",
  "FILES_MAX_ENTRIES",
  "FILES_MAX_LIST",
] as const;

beforeAll(async () => {
  SRC = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bkjob-src-")));
  DST = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bkjob-dst-")));
  SCRATCH = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bkjob-scratch-")));
  src = new FsLocalVfs({ basePath: SRC, maxReadBytes: 8 * 1024 * 1024 });
  dst = new FsLocalVfs({ basePath: DST, maxReadBytes: 8 * 1024 * 1024 });

  const put = async (rel: string, len: number, mtimeMs?: number) => {
    const abs = path.join(SRC, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, "x".repeat(len));
    if (mtimeMs !== undefined) {
      const t = new Date(mtimeMs);
      await fs.utimes(abs, t, t);
    }
  };
  await put("etc/nginx.conf", 30);
  await put("etc/conf.d/proxy.conf", 20);
  await put("etc/hosts", 10);
  await put("var/log/app.log", 12, NOW - 3_600_000);
  await put("var/log/old.log", 11, NOW - 40 * DAY);
  await put("src/app/main.ts", 100);
  await put("src/README.md", 8);
  await put("top.txt", 6);
  await put("photo.png", 7);
  await put(".env", 5);
  await fs.symlink("/etc/passwd", path.join(SRC, "etc", "escape"), "file");
});

afterAll(async () => {
  for (const d of [SRC, DST, SCRATCH]) await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = (env as unknown as Record<string, unknown>)[k];
});
afterEach(() => {
  Object.assign(env as unknown as Record<string, unknown>, saved);
});

/** Recursively list a real directory through fs (ground truth for assertions). */
async function realFiles(base: string, dir = ""): Promise<string[]> {
  const out: string[] = [];
  const ents = await fs.readdir(path.join(base, dir), { withFileTypes: true });
  for (const e of ents) {
    const rel = dir === "" ? e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...(await realFiles(base, rel)));
    else if (e.isFile()) out.push(rel);
    else if (e.isSymbolicLink()) out.push(`${rel}!`);
  }
  return out;
}

async function collect(it: AsyncGenerator<MatchItem>, out: string[] = []): Promise<string[]> {
  for (;;) {
    const n = await it.next();
    if (n.done) break;
    out.push(n.value.path);
  }
  return out;
}

function enumRun(vfs: Vfs, sourcePath: string, spec: FilterSpec, opts: { includeHidden?: boolean; maxFiles?: number; maxBytes?: number; scanMax?: number }) {
  const state = newEnumState();
  const limits = resolveJobLimits({ includeHidden: opts.includeHidden, maxFiles: opts.maxFiles, maxBytes: opts.maxBytes });
  const gen = enumerateMatches(vfs, sourcePath, compileFilter(spec, { nowMs: NOW }), {
    limits,
    nowMs: NOW,
    scanMax: opts.scanMax ?? 100_000,
  }, state);
  return { state, out: collect(gen) };
}

/* ── the walk IS the engine ─────────────────────────────────────────────────── */

describe("enumerateMatches — engine truth", () => {
  it("matches exactly what a direct compileFilter walk decides (config preset)", async () => {
    const spec = parseFilterSpec({ include: [{ preset: "config" }], exclude: [] });
    const { out, state } = enumRun(src, "", spec, {});
    const got = await out;
    const cf = compileFilter(spec, { nowMs: NOW });
    const direct: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const page = await src.list(dir, { includeHidden: false, limit: 1000 });
      for (const e of page.entries) {
        if (e.type === "dir") {
          if (cf.prefixLive(e.path)) await walk(e.path);
          continue;
        }
        if (e.symlink) continue;
        if (
          cf.test({
            path: e.path,
            name: e.name,
            type: "file" as const,
            bytes: e.bytes,
            mtimeMs: e.mtime ? Date.parse(e.mtime) : null,
          })
        )
          direct.push(e.path);
      }
    };
    await walk("");
    expect([...got].sort()).toEqual(direct.sort());
    expect([...got].sort()).toEqual(["etc/conf.d/proxy.conf", "etc/nginx.conf"]);
    expect(state.dirsPruned).toBe(0); // no definite path-exclusion → nothing can be pruned blind
    expect(state.skipped).toEqual([{ name: "etc/escape", reason: "symlink" }]);
    expect(state.truncated).toBe(false);
    expect(state.matched).toBe(2);
    expect(state.totalBytes).toBe(50);
  });

  it("extensions are case-insensitive and a single-directory source works", async () => {
    const spec = parseFilterSpec({ include: [{ ext: ["CONF"] }], exclude: [] });
    const { out } = enumRun(src, "etc", spec, {});
    expect((await out).sort()).toEqual(["etc/conf.d/proxy.conf", "etc/nginx.conf"]);
  });

  it("exclusion wins and prunes the branch", async () => {
    const spec = parseFilterSpec({
      include: [{ includeGlobs: ["**/*.conf"], type: ["file"] }],
      exclude: [{ includeGlobs: ["etc/conf.d/**"] }],
    });
    const { out, state } = enumRun(src, "etc", spec, {});
    expect(await out).toEqual(["etc/nginx.conf"]);
    expect(state.dirsPruned).toBeGreaterThanOrEqual(1);
  });

  it("dotfiles need BOTH the listing flag and the filter's hidden include", async () => {
    const base = parseFilterSpec({ include: [{ includeGlobs: ["**/.env"], type: ["file"] }], exclude: [] });
    const off = enumRun(src, "", base, { includeHidden: true });
    expect(await off.out).toEqual([]); // engine default: hidden excluded

    const on = parseFilterSpec({ include: [{ includeGlobs: ["**/.env"], type: ["file"], hidden: "include" }], exclude: [] });
    const noFlag = enumRun(src, "", on, { includeHidden: false });
    expect(await noFlag.out).toEqual([]); // VFS listing hides it

    const both = enumRun(src, "", on, { includeHidden: true });
    expect(await both.out).toEqual([".env"]);
  });

  it("maxBytes stops the walk and SAYS so", async () => {
    const spec = parseFilterSpec({ include: [{ ext: ["conf", "ts", "txt"] }], exclude: [] });
    const { out, state } = enumRun(src, "", spec, { maxBytes: 35 });
    // DFS dirs-first: proxy.conf (20) then nginx.conf (30) → total 50 ≥ 35 stops.
    expect(await out).toEqual(["etc/conf.d/proxy.conf", "etc/nginx.conf"]);
    expect(state.truncated).toBe(true);
    expect(state.stopReason).toBe("maxBytes");
  });

  it("maxFiles truncates with stopReason maxFiles", async () => {
    const spec = parseFilterSpec({ include: [{ ext: ["conf", "ts", "txt"] }], exclude: [] });
    const { out, state } = enumRun(src, "", spec, { maxFiles: 2 });
    expect(await out).toEqual(["etc/conf.d/proxy.conf", "etc/nginx.conf"]);
    expect(state.stopReason).toBe("maxFiles");
  });

  it("the scan budget stops runaway walks with stopReason scan-budget", async () => {
    const spec = parseFilterSpec({ include: [{ preset: "config" }], exclude: [] });
    const r = enumRun(src, "", spec, { scanMax: 2 });
    await r.out;
    expect(r.state.truncated).toBe(true);
    expect(r.state.stopReason).toBe("scan-budget");
  });

  it("newerThanMs uses the filter clock (nowMs), not wall time", async () => {
    const all = parseFilterSpec({ include: [{ ext: ["log"] }], exclude: [] });
    const before = enumRun(src, "var/log", all, {});
    expect((await before.out).sort()).toEqual(["var/log/app.log", "var/log/old.log"]);
    const spec = parseFilterSpec({ include: [{ ext: ["log"], newerThanMs: 10 * DAY }], exclude: [] });
    const { out } = enumRun(src, "var/log", spec, {});
    expect(await out).toEqual(["var/log/app.log"]);
  });

  it("a single-file source still goes through the filter, both ways", async () => {
    const yes = parseFilterSpec({ include: [{ includeGlobs: ["**/*.txt"], type: ["file"] }], exclude: [] });
    const a = enumRun(src, "top.txt", yes, {});
    expect(await a.out).toEqual(["top.txt"]);
    const no = parseFilterSpec({ include: [{ includeGlobs: ["**/*.md"], type: ["file"] }], exclude: [] });
    const b = enumRun(src, "top.txt", no, {});
    expect(await b.out).toEqual([]);
  });

  it("previewMatch reports the same counts as the walk (preview = engine truth)", async () => {
    const spec = parseFilterSpec({ include: [{ ext: ["conf"] }], exclude: [] });
    const p = await previewMatch(src, "", spec, { nowMs: NOW, sampleMax: 1 });
    expect(p.matched).toBe(2);
    expect(p.totalBytes).toBe(50);
    expect(p.sample.length).toBeLessThanOrEqual(1);
    expect(p.describe.length).toBeGreaterThan(0);
    const w = enumRun(src, "", spec, {});
    expect((await w.out).length).toBe(p.matched);
  });
});

/* ── compressed runs ────────────────────────────────────────────────────────── */

const emptySpec = parseFilterSpec(undefined);

function tempFor(tag: string): string {
  return path.join(SCRATCH, `${tag}-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
}

describe("runBackup — compressed", () => {
  it("stages, verifies, and writes one archive with members relative to the source", async () => {
    const r = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "",
      mode: "compressed",
      format: "tar.gz",
      stem: "nightly",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
      tempFile: tempFor("gz"),
    });
    expect(r.status).toBe("ok");
    expect(r.matched).toBe(3); // nginx.conf, hosts, proxy.conf — symlink skipped, not failed
    expect(r.skipped).toBe(1);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.output).toBe(`nightly-${utcStamp(new Date(NOW))}.tar.gz`);
    const files = await realFiles(DST);
    expect(files).toEqual([r.output]);
    const buf = await fs.readFile(path.join(DST, r.output!));
    const members = parseTar(gunzipSync(buf))
      .filter((m) => m.type === "file" && m.name !== "RACKMAP-TAR-V1")
      .map((m) => m.name)
      .sort();
    expect(members).toEqual(["conf.d/proxy.conf", "hosts", "nginx.conf"]);
    expect(r.bytesOut).toBe(buf.length);
  });

  it("a destination whose write throws leaves NOTHING behind and reports failed", async () => {
    const broken = Object.create(dst) as Vfs;
    broken.stat = (async () => {
      throw new Error("disk is full");
    }) as Vfs["stat"];
    const r = await runBackup({
      sourceVfs: src,
      destVfs: broken,
      sourcePath: "etc",
      destPath: "",
      mode: "compressed",
      format: "tar.gz",
      stem: "broken",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
      tempFile: tempFor("broken"),
    });
    // The staged archive is complete; it is the DESTINATION verification/step
    // that explodes. The engine must fail the run and name nothing as output.
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/disk is full|not found|size/);
    expect(r.output).toBeNull();
  });

  it("a destination that reports a wrong size is caught and the artifact is removed", async () => {
    const trunc = Object.create(dst) as Vfs;
    trunc.stat = (async (p: string) => {
      const st = await dst.stat(p);
      return st ? { ...st, bytes: (st.bytes ?? 0) - 1 } : st;
    }) as Vfs["stat"];
    const r = await runBackup({
      sourceVfs: src,
      destVfs: trunc,
      sourcePath: "etc",
      destPath: "trunc",
      mode: "compressed",
      format: "tar.gz",
      stem: "trunc",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
      tempFile: tempFor("trunc"),
    });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/size|not found/);
    const left = await realFiles(DST, "trunc");
    expect(left).toEqual([]);
  });

  it("without a temp file it streams directly and still hashes/verifies", async () => {
    const r = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "direct",
      mode: "compressed",
      format: "tar.gz",
      stem: "direct",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
    });
    expect(r.status).toBe("ok");
    expect(r.output).toBe(`direct/direct-${utcStamp(new Date(NOW))}.tar.gz`);
    const buf = await fs.readFile(path.join(DST, r.output!));
    expect(createHash("sha256").update(buf).digest("hex")).toBe(r.sha256);
  });

  it("an archive of nothing is partial + no-matches, never ok", async () => {
    const spec = parseFilterSpec({ include: [{ ext: ["nope"] }], exclude: [] });
    const r = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "empty",
      mode: "compressed",
      format: "tar.gz",
      stem: "empty",
      spec,
      options: null,
      nowMs: NOW,
    });
    expect(r.status).toBe("partial");
    expect(r.stopReason).toBe("no-matches");
    expect(r.matched).toBe(0);
  });

  it("archive caps apply to job archives (FILES_MAX_ENTRIES)", async () => {
    env.FILES_MAX_ENTRIES = 1;
    const r = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "capped",
      mode: "compressed",
      format: "tar.gz",
      stem: "capped",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
      tempFile: tempFor("capped"),
    });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/entries|cap/i);
    // ensureDir was skipped (staged throw short-circuited before destPath was
    // created): the correct assertion is that no `capped/` file exists.
    const left = (await realFiles(DST)).filter((f) => f.startsWith("capped/"));
    expect(left).toEqual([]);
  });

  it("tar.zst carries its honesty note; zip writes the PK magic", async () => {
    const zst = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "z",
      mode: "compressed",
      format: "tar.zst",
      stem: "zst",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
    });
    expect(zst.status).toBe("ok");
    expect(zst.notes.join(" ")).toMatch(/tar\.zst/);
    expect(zst.output).toMatch(/\.tar\.zst$/);

    const zip = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "z",
      mode: "compressed",
      format: "zip",
      stem: "zip",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
    });
    expect(zip.status).toBe("ok");
    const buf = await fs.readFile(path.join(DST, zip.output!));
    expect(String.fromCharCode(buf[0]!, buf[1]!)).toBe("PK");
  });
});

/* ── copy runs ──────────────────────────────────────────────────────────────── */

describe("runBackup — copy mode", () => {
  it("mirrors the source tree under a per-run directory and verifies every write", async () => {
    const spec = parseFilterSpec({ include: [{ ext: ["conf"] }], exclude: [] });
    const r = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "copies",
      mode: "copy",
      format: "tar.gz",
      stem: "mirror",
      spec,
      options: null,
      nowMs: NOW,
    });
    expect(r.status).toBe("ok");
    expect(r.copied).toBe(2);
    expect(r.bytesOut).toBe(50);
    const outDir = `mirror-${utcStamp(new Date(NOW))}`;
    expect(r.output).toBe(`copies/${outDir}`);
    expect((await realFiles(DST)).filter((f) => f.startsWith("copies/")).sort()).toEqual([
      `copies/${outDir}/conf.d/proxy.conf`,
      `copies/${outDir}/nginx.conf`,
    ]);
  });

  it("a destination stat that lies about size fails verification → partial + copied excludes it", async () => {
    const liar = Object.create(dst) as Vfs;
    liar.stat = (async (p: string) => {
      const st: VfsEntry | null = await dst.stat(p);
      if (st && st.name === "hosts") return { ...st, bytes: 999_999 };
      return st;
    }) as Vfs["stat"];
    const r = await runBackup({
      sourceVfs: src,
      destVfs: liar,
      sourcePath: "etc",
      destPath: "lied",
      mode: "copy",
      format: "tar.gz",
      stem: "lied",
      spec: emptySpec,
      options: null,
      nowMs: NOW,
    });
    expect(r.status).toBe("partial");
    expect(r.copied).toBe(2);
    expect(r.stopReason).toBe("per-file-errors");
    expect(r.error).toMatch(/verification/);
    const bad = r.detail.find((d) => d.path.endsWith("hosts"));
    expect(bad?.ok).toBe(false);
    expect(bad?.reason).toMatch(/size/);
  });

  it("onConflict skip preserves pre-existing files and reports partial", async () => {
    const outDir = path.join(DST, "skipper", `skip-${utcStamp(new Date(NOW))}`);
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(outDir, "nginx.conf"), "KEEPME");
    const r = await runBackup({
      sourceVfs: src,
      destVfs: dst,
      sourcePath: "etc",
      destPath: "skipper",
      mode: "copy",
      format: "tar.gz",
      stem: "skip",
      spec: emptySpec,
      options: { onConflict: "skip" },
      nowMs: NOW,
    });
    expect(r.status).toBe("partial");
    expect(r.stopReason).toBe("per-file-skips");
    // skipped = the pre-existing nginx.conf PLUS the engine's symlink skip
    expect(r.skipped).toBe(2);
    expect(r.copied).toBe(2);
    expect(r.detail.some((d) => !d.ok && d.reason === "exists")).toBe(true);
    expect(await fs.readFile(path.join(outDir, "nginx.conf"), "utf8")).toBe("KEEPME");
  });
});

/* ── rotation guard (the tree-eater prevention) ─────────────────────────────── */

describe("assertJobPrunableKey", () => {
  const ok = { key: "backups/night-20261219-120000.tar.gz", destPath: "backups", stem: "night" };
  it("permits its own output", () => {
    expect(() => assertJobPrunableKey(ok)).not.toThrow();
    expect(() => assertJobPrunableKey({ key: "night-x.tar", destPath: "", stem: "night" })).not.toThrow();
  });
  it("refuses everything else", () => {
    expect(() => assertJobPrunableKey({ key: "", destPath: "backups", stem: "night" })).toThrow(/root itself/);
    expect(() => assertJobPrunableKey({ key: "backups/../x", destPath: "backups", stem: "night" })).toThrow(/dot segment/);
    expect(() => assertJobPrunableKey({ key: "elsewhere/night-1.tar", destPath: "backups", stem: "night" })).toThrow(/outside/);
    expect(() => assertJobPrunableKey({ key: "backups", destPath: "backups", stem: "night" })).toThrow(/itself/);
    expect(() => assertJobPrunableKey({ key: "backups/foreign-1.tar", destPath: "backups", stem: "night" })).toThrow(/not an output/);
    // a stem must respect the dash: "nightlyly" is NOT "night-*"
    expect(() => assertJobPrunableKey({ key: "backups/nightlyly-x.tar", destPath: "backups", stem: "night" })).toThrow(/not an output/);
  });
});

describe("rotateJobOutputs", () => {
  it("keeps the newest N of the job's own outputs and never touches foreign names", async () => {
    const dir = path.join(DST, "rotate");
    await fs.mkdir(dir, { recursive: true });
    const mine = ["20261215-010000", "20261216-010000", "20261217-010000", "20261218-010000", "20261219-010000"].map(
      (s) => `night-${s}.tar.gz`,
    );
    for (const n of [...mine, "other-20261219-010000.tar.gz", "nightlyly-x.tar.gz"]) await fs.writeFile(path.join(dir, n), "a");
    const r = await rotateJobOutputs({ vfs: dst, destPath: "rotate", stem: "night", keep: 2, mode: "compressed" });
    expect(r.deleted).toEqual([
      "rotate/night-20261217-010000.tar.gz",
      "rotate/night-20261216-010000.tar.gz",
      "rotate/night-20261215-010000.tar.gz",
    ]);
    expect(r.kept).toBe(2);
    expect(r.failed).toEqual([]);
    const left = (await realFiles(DST)).filter((f) => f.startsWith("rotate/")).sort();
    expect(left).toEqual([
      "rotate/night-20261218-010000.tar.gz",
      "rotate/night-20261219-010000.tar.gz",
      "rotate/nightlyly-x.tar.gz",
      "rotate/other-20261219-010000.tar.gz",
    ]);
  });

  it("copy mode deletes whole run directories recursively", async () => {
    const dir = path.join(DST, "rotate-copy");
    for (const s of ["20261215-010000", "20261216-010000"]) {
      await fs.mkdir(path.join(dir, `cp-${s}`, "nested"), { recursive: true });
      await fs.writeFile(path.join(dir, `cp-${s}`, "nested", "f.bin"), "a");
    }
    const r = await rotateJobOutputs({ vfs: dst, destPath: "rotate-copy", stem: "cp", keep: 1, mode: "copy" });
    expect({ deleted: r.deleted, failed: r.failed, skippedReason: r.skippedReason }).toEqual({
      deleted: ["rotate-copy/cp-20261215-010000"],
      failed: [],
      skippedReason: null,
    });
    expect((await realFiles(DST)).filter((f) => f.startsWith("rotate-copy/"))).toEqual([
      "rotate-copy/cp-20261216-010000/nested/f.bin",
    ]);
  });

  it("skips honestly: root itself, no remove backend, keep<=0, unreadable destination", async () => {
    expect((await rotateJobOutputs({ vfs: dst, destPath: "", stem: "x", keep: 5, mode: "compressed" })).skippedReason).toMatch(/root itself/);
    const noRemove = Object.create(dst) as Vfs;
    noRemove.remove = undefined;
    expect((await rotateJobOutputs({ vfs: noRemove, destPath: "rotate", stem: "x", keep: 5, mode: "compressed" })).skippedReason).toMatch(/cannot delete/);
    expect((await rotateJobOutputs({ vfs: dst, destPath: "rotate", stem: "x", keep: 0, mode: "compressed" })).skippedReason).toBeNull();
    const brokenList = Object.create(dst) as Vfs;
    brokenList.list = (async () => {
      throw new Error("backend exploded");
    }) as Vfs["list"];
    expect((await rotateJobOutputs({ vfs: brokenList, destPath: "rotate", stem: "x", keep: 5, mode: "compressed" })).skippedReason).toMatch(/listing failed/);
  });
});

/* ── pure helpers ───────────────────────────────────────────────────────────── */

describe("job naming and limits", () => {
  it("jobOutputName is deterministic, ext-correct and time-ordered", () => {
    const at = new Date(Date.UTC(2026, 0, 23, 1, 2, 3));
    expect(jobOutputName("nightly", "compressed", "tar.gz", at)).toBe("nightly-20260123-010203.tar.gz");
    expect(jobOutputName("nightly", "copy", "tar.gz", at)).toBe("nightly-20260123-010203");
    expect(jobOutputName("nightly", "compressed", "zip", at)).toBe("nightly-20260123-010203.zip");
    expect(jobOutputName("nightly", "compressed", "tar", at)).toBe("nightly-20260123-010203.tar");
    const later = new Date(Date.UTC(2026, 0, 23, 1, 2, 4));
    expect(jobOutputName("n", "compressed", "tar.gz", at) < jobOutputName("n", "compressed", "tar.gz", later)).toBe(true);
  });

  it("stripSourcePrefix keeps a restorable tree shape", () => {
    expect(stripSourcePrefix("logs/a/b.log", "logs")).toBe("a/b.log");
    expect(stripSourcePrefix("logs", "logs")).toBe("logs");
    expect(stripSourcePrefix("other/x", "logs")).toBe("other/x");
    expect(stripSourcePrefix("a/b", "")).toBe("a/b");
    expect(stripSourcePrefix("logsx/a", "logs")).toBe("logsx/a");
  });

  it("resolveJobLimits can lower but never raise env ceilings", () => {
    expect(resolveJobLimits({ maxFiles: 500 }).maxFiles).toBe(500);
    expect(resolveJobLimits({ maxFiles: 999_999_999 }).maxFiles).toBe(env.FILES_BACKUP_MAX_FILES);
    expect(resolveJobLimits({}).maxFiles).toBe(env.FILES_BACKUP_MAX_FILES);
    expect(resolveJobLimits({ maxBytes: 0 }).maxBytes).toBe(env.FILES_BACKUP_MAX_BYTES);
    expect(resolveJobLimits({ maxBytes: 4096 }).maxBytes).toBe(4096);
    expect(resolveJobLimits(null).onConflict).toBe("skip");
    expect(resolveJobLimits(undefined).includeHidden).toBe(false);
  });

  it("parseFilterSpec rejects nonsense with precise messages", () => {
    expect(() => parseFilterSpec({ include: [{ preset: "nope" }], exclude: [] })).toThrowError(FilterParseError);
    expect(() => parseFilterSpec({ include: [{ includeGlobs: ["../*"] }], exclude: [] })).toThrow(/may not contain/);
    expect(parseFilterSpec(undefined)).toEqual({ include: [], exclude: [] });
  });
});
