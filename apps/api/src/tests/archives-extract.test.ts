import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import {
  encodeTarHeader,
  encodeTarMember,
  tarTrailer,
  createTarWriter,
  TAR_SENTINEL_NAME,
} from "../lib/files/tar-ustar.js";
import {
  planExtract,
  writeExtraction,
  compressArchive,
  collectStream,
  jailMemberName,
  detectCompression,
  formatFromName,
  extractContainerFromName,
  archiveFileName,
  archiveBaseName,
  type ArchiveSource,
} from "../lib/files/archives.js";
import { FsLocalVfs } from "../lib/files/local.js";
import { AppError } from "../lib/errors.js";

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
const enc = (s: string) => new TextEncoder().encode(s);

function sent(): Uint8Array {
  return createTarWriter(1_700_000_000).sentinel();
}
function tf(name: string, data: string | Uint8Array, mode = 0o644): Uint8Array {
  const b = typeof data === "string" ? enc(data) : data;
  return encodeTarMember(
    { name, type: "file", size: b.length, mtimeSec: 1_700_000_000, mode },
    b,
  );
}
function td(name: string): Uint8Array {
  return encodeTarHeader({
    name,
    type: "dir",
    size: 0,
    mtimeSec: 1_700_000_000,
    mode: 0o755,
  });
}
function tlink(name: string, target: string, hard = false): Uint8Array {
  return encodeTarHeader({
    name,
    type: hard ? "hardlink" : "symlink",
    size: 0,
    mtimeSec: 1_700_000_000,
    mode: 0o777,
    linkName: target,
  });
}
/** A gzip-compressed tar. */
const gz = (tar: Uint8Array) => new Uint8Array(gzipSync(tar));
const zst = (tar: Uint8Array) => new Uint8Array(zstdCompressSync(tar));

describe("format/name helpers", () => {
  it("reads the container from the extension, never the bytes", () => {
    expect(formatFromName("a.TGZ")).toBe("tar.gz");
    expect(formatFromName("a.tar.zst")).toBe("tar.zst");
    expect(formatFromName("a.tar")).toBe("tar");
    expect(formatFromName("a.zip")).toBe("zip");
    expect(formatFromName("a.gz")).toBeNull(); // bare .gz is not a container
    expect(extractContainerFromName("pkg.tgz")).toBe("tar");
    expect(extractContainerFromName("pkg.zip")).toBe("zip");
    expect(extractContainerFromName("notes.txt")).toBeNull();
  });
  it("detects compression from magic bytes only", () => {
    expect(detectCompression(gz(sent()))).toBe("gzip");
    expect(detectCompression(zst(sent()))).toBe("zstd");
    expect(detectCompression(sent())).toBe("none");
  });
  it("builds a safe download name from a tree path", () => {
    expect(archiveBaseName("deep/nested/proj")).toBe("proj");
    expect(archiveBaseName("")).toBe("root");
    expect(archiveBaseName("../../etc")).toBe("etc");
    expect(archiveBaseName("...")).toBe("_");
    expect(archiveFileName("a/b", "tar.gz")).toBe("b.tar.gz");
  });
});

describe("jailMemberName — the member-name reject list", () => {
  const rejects = [
    "../evil",
    "/etc/passwd",
    "a/../../b",
    "C:\\evil",
    "dir/../../../tmp/x",
    "..\\evil2",
    "%2e%2e%2fzz", // percent-encoded ../
    "a/%2E%2E/b",
    "a/../b", // a "harmless" rewrite is still refused outright
    "./rel.txt", // leading . segment
  ];
  for (const name of rejects) {
    it(`refuses ${JSON.stringify(name)}`, () => {
      expect(() => jailMemberName(name)).toThrowError();
    });
  }
  it("accepts ordinary relative names and translates backslashes", () => {
    expect(jailMemberName("docs/readme.md")).toBe("docs/readme.md");
    expect(jailMemberName("a/b/c/")).toBe("a/b/c"); // trailing slash trimmed
    expect(jailMemberName("weird\\file.txt")).toBe("weird/file.txt");
  });
});

describe("planExtract — tar container", () => {
  it("plans a clean tree: entries, implied dirs, sentinel removed, byte total", () => {
    const tar = concat(
      sent(),
      td("docs"),
      tf("docs/readme.md", "hello"),
      tf("top.txt", "hi"),
      tarTrailer(),
    );
    const { plan, bytesAt } = planExtract({ bytes: tar, filename: "x.tar" });
    expect(plan.entries.map((e) => e.name)).toEqual([
      "docs",
      "docs/readme.md",
      "top.txt",
    ]);
    expect(plan.container).toBe("tar");
    expect(plan.duplicates).toEqual([]);
    expect(plan.skipped).toEqual([]);
    expect(plan.totalBytes).toBe(7); // 5 + 2
    // implied dir list is present and shallowest-first
    expect(plan.dirs).toContain("docs");
    // bytesAt indexes by plan position
    const idx = plan.entries.findIndex((e) => e.name === "docs/readme.md");
    expect(new TextDecoder().decode(bytesAt(idx))).toBe("hello");
  });

  it("honours gzip and zstd containers transparently (magic, not extension)", () => {
    const tar = concat(sent(), tf("a.txt", "data"), tarTrailer());
    for (const [bytes, name] of [
      [gz(tar), "a.tar.gz"],
      [zst(tar), "a.tar.zst"],
    ] as [Uint8Array, string][]) {
      const { plan } = planExtract({ bytes, filename: name });
      expect(plan.entries.map((e) => e.name)).toEqual(["a.txt"]);
    }
  });

  it("requires the sentinel — refuses a foreign tar", () => {
    const foreign = concat(tf("made-by-tar.txt", "x"), tarTrailer());
    let err: unknown;
    try {
      planExtract({ bytes: foreign, filename: "x.tar" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("ARCHIVE_UNSUPPORTED");
    expect((err as AppError).message).toMatch(/first member must be the/);
  });

  it("refuses a zip wrapped in gzip (name/container must agree)", () => {
    const tar = concat(sent(), tf("a", "x"), tarTrailer());
    expect(() =>
      planExtract({ bytes: gz(tar), filename: "x.zip" }),
    ).toThrowError(/gzip or zstd/);
  });

  it("skips symlink/hardlink members by default and refuses them under refuseLinks", () => {
    const tar = concat(
      sent(),
      tlink("link", "/etc/passwd"),
      tf("real.txt", "ok"),
      tarTrailer(),
    );
    const { plan } = planExtract({ bytes: tar, filename: "x.tar" });
    expect(plan.skipped).toEqual([{ name: "link", reason: "symlink" }]);
    expect(plan.entries.map((e) => e.name)).toEqual(["real.txt"]);
    expect(() =>
      planExtract({ bytes: tar, filename: "x.tar", refuseLinks: true }),
    ).toThrowError(/symlink\/hardlink/);
  });

  it("collapses duplicate names last-wins and reports the collision", () => {
    const tar = concat(
      sent(),
      tf("dup.txt", "first"),
      tf("dup.txt", "second!!"),
      tarTrailer(),
    );
    const { plan, bytesAt } = planExtract({ bytes: tar, filename: "x.tar" });
    expect(plan.duplicates).toEqual(["dup.txt"]);
    expect(plan.entries).toHaveLength(1);
    expect(new TextDecoder().decode(bytesAt(0))).toBe("second!!");
  });

  it("refuses a name used as both a file and a directory", () => {
    const tar = concat(
      sent(),
      tf("conflict", "file bytes"),
      td("conflict"),
      tarTrailer(),
    );
    expect(() => planExtract({ bytes: tar, filename: "x.tar" })).toThrowError(
      /both a file and a directory/,
    );
  });

  it("stripComponents rewrites names for a project/… tarball", () => {
    const tar = concat(
      sent(),
      td("project"),
      tf("project/src/a.ts", "A"),
      tf("project/src/b.ts", "B"),
      tf("project/README", "R"),
      tarTrailer(),
    );
    const { plan } = planExtract({
      bytes: tar,
      filename: "x.tar",
      stripComponents: 1,
    });
    expect(plan.entries.map((e) => e.name).sort()).toEqual([
      "README",
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(plan.dirs).toContain("src");
  });
});

describe("planExtract — the cap machine", () => {
  it("fires the depth cap and names the knob", () => {
    const tar = concat(sent(), tf("a/b/c/d/deep.txt", "x"), tarTrailer());
    let err: AppError | undefined;
    try {
      planExtract({ bytes: tar, filename: "x.tar", caps: { maxDepth: 2 } });
    } catch (e) {
      err = e as AppError;
    }
    expect(err?.code).toBe("ARCHIVE_LIMIT");
    expect(err?.status).toBe(413);
    expect((err?.details as Record<string, unknown>)?.cap).toBe("depth");
    expect(err?.message).toMatch(/depth/);
  });

  it("fires the entries cap", () => {
    const tar = concat(
      sent(),
      tf("a", "1"),
      tf("b", "2"),
      tf("c", "3"),
      tarTrailer(),
    );
    expect(() =>
      planExtract({ bytes: tar, filename: "x.tar", caps: { maxEntries: 2 } }),
    ).toThrowError(/entries/);
  });

  it("fires the total-extracted-bytes cap on the summed member sizes", () => {
    const tar = concat(
      sent(),
      tf("a", "aaaaaaaaaa"),
      tf("b", "bbbbbbbbbb"),
      tarTrailer(),
    );
    expect(() =>
      planExtract({
        bytes: tar,
        filename: "x.tar",
        caps: { maxExtractedBytes: 15 },
      }),
    ).toThrowError(/extractedBytes/);
  });

  it("fires the member-name-length cap", () => {
    // 160 bytes: USTAR-expressible via the prefix/base split, but over a
    // 100-byte cap. (200+ bytes would fail the ENCODER before the cap ran.)
    const long = "p".repeat(60) + "/" + "d".repeat(99);
    const tar = concat(sent(), tf(long, "x"), tarTrailer());
    expect(() =>
      planExtract({
        bytes: tar,
        filename: "x.tar",
        caps: { maxMemberNameBytes: 100 },
      }),
    ).toThrowError(/memberNameBytes/);
  });
});

describe("compressArchive + writeExtraction round-trip on a real VFS", () => {
  let base: string;
  let vfs: FsLocalVfs;
  beforeAll(async () => {
    base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "archex-")),
    );
    vfs = new FsLocalVfs({ basePath: base, maxReadBytes: 1 << 20 });
  });
  afterAll(() => fs.rm(base, { recursive: true, force: true }));

  async function pack(
    sources: ArchiveSource[],
    format: "tar" | "tar.gz" | "tar.zst" | "zip",
  ): Promise<Uint8Array> {
    const gen = compressArchive(
      format,
      (async function* () {
        for (const s of sources) yield s;
      })(),
    );
    const bytes = await collectStream(gen.body);
    await gen.done;
    return bytes;
  }

  const tree: ArchiveSource[] = [
    { name: "docs", kind: "dir", size: 0, mtimeSec: 1, mode: 0o755 },
    {
      name: "docs/readme.md",
      kind: "file",
      size: 5,
      mtimeSec: 1,
      mode: 0o644,
      body: enc("hello"),
    },
    {
      name: "bin/run.sh",
      kind: "file",
      size: 10,
      mtimeSec: 1,
      mode: 0o755,
      body: enc("#!/bin/sh\n"),
    },
  ];

  for (const format of ["tar", "tar.gz", "tar.zst", "zip"] as const) {
    it(`round-trips ${format} back through planExtract and writes it`, async () => {
      const bytes = await pack(tree, format);
      const planned = planExtract({ bytes, filename: `out.${format}` });
      const files = planned.plan.entries
        .filter((e) => e.kind === "file")
        .map((e) => e.name);
      expect(files.sort()).toEqual(["bin/run.sh", "docs/readme.md"]);
      expect(planned.plan.format).toBe(format);
      const dest = `out-${format.replace(/\\./g, "_")}`;
      // writeExtraction creates dirs INSIDE dest; the destination itself must
      // already exist (the route 404s otherwise — same contract as mkdir).
      await vfs.mkdir!(dest);
      const res = await writeExtraction(vfs, dest, planned);
      expect(res.partial).toBe(false);
      expect(res.failed).toEqual([]);
      expect(res.files).toBe(2);
      expect(res.bytes).toBe(15);
      const readme = await vfs.readBytes(`${dest}/docs/readme.md`, 1024);
      expect(readme.toString()).toBe("hello");
      const run = await vfs.readBytes(`${dest}/bin/run.sh`, 1024);
      expect(run.toString()).toBe("#!/bin/sh\n");
    });
  }
});

describe("compressArchive drains the codec before ending", () => {
  const encBody = () =>
    (async function* () {
      yield enc("payload\n");
    })();

  /**
   * Regression: the pump used to end on Node's `pipeline` callback, which fires
   * when the codec's WRITABLE side finishes — a tocks after the final bytes were
   * flushed, and those bytes were still parked in the queue. Any source generator
   * that awaited twice after its last member (exactly what a backup does when one
   * selected path turns out to be missing: it stats, reports, then finishes) lost
   * the entire tail of the archive, and the size self-check in runCompressed
   * happily "verified" the 10-byte gzip header that was all that remained.
   */
  async function packWithTail(
    format: "tar" | "tar.gz" | "tar.zst" | "zip",
    tail: () => Promise<void>,
  ) {
    const gen = compressArchive(
      format,
      (async function* () {
        yield {
          name: "a.txt",
          kind: "file",
          size: 8,
          mtimeSec: 1,
          mode: 0o644,
          body: encBody(),
        } as ArchiveSource;
        yield {
          name: "b.txt",
          kind: "file",
          size: 8,
          mtimeSec: 1,
          mode: 0o644,
          body: encBody(),
        } as ArchiveSource;
        await tail();
      })(),
    );
    const bytes = await collectStream(gen.body);
    const stats = await gen.done;
    return { bytes, stats };
  }

  const twoMacrotasks = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  const twoMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  for (const [label, tail] of [
    ["no tail", async () => {}],
    ["two microtasks", twoMicrotasks],
    ["two macrotasks", twoMacrotasks],
  ] as const) {
    for (const format of ["tar", "tar.gz", "zip"] as const) {
      it(`keeps every member of a ${format} archive whose generator ran ${label}`, async () => {
        const { bytes, stats } = await packWithTail(format, tail);
        expect(stats.files).toBe(2);
        // the truncation symptom: nothing but the container's own header
        expect(bytes.length).toBeGreaterThan(64);
        expect(bytes.length).toBe(stats.bytes);
        const planned = planExtract({ bytes, filename: `out.${format}` });
        expect(
          planned.plan.entries
            .filter((e) => e.kind === "file")
            .map((e) => e.name)
            .sort(),
        ).toEqual(["a.txt", "b.txt"]);
      });
    }
  }
});
