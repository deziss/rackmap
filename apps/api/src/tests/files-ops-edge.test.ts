// T5 fm-ops §4 leftovers: the pins the format-focused suites could not host —
// mode clamping through the COMPRESS path (setuid must die at pack time, not
// just at extract), the dirs cap, the wall-clock deadline, zip duplicate
// members, and content determinism of the packer (two compressions of one
// tree must extract to identical members — what makes cache hashes and
// "download?as" vs "compress" comparable even though gzip headers and the
// sentinel timestamp are not byte-stable).
import { describe, it, expect, afterEach, vi } from "vitest";
import { gunzipSync } from "node:zlib";
import {
  planExtract,
  compressArchive,
  collectStream,
  archiveCaps,
  type ArchiveSource,
} from "../lib/files/archives.js";
import { parseTar, TAR_SENTINEL_NAME } from "../lib/files/tar-ustar.js";
import { AppError } from "../lib/errors.js";

const enc = (s: string) => new TextEncoder().encode(s);

/** planExtract is synchronous: capture its throw for assertions. */
function capture(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

async function pack(sources: ArchiveSource[], format: "tar" | "tar.gz" | "zip"): Promise<Uint8Array> {
  const gen = compressArchive(format, (async function* () {
    for (const s of sources) yield s;
  })());
  const bytes = await collectStream(gen.body);
  await gen.done;
  return bytes;
}

describe("modes through the packer", () => {
  it("setuid/setgid/sticky die at COMPRESS time; exec bit survives", async () => {
    const bytes = await pack(
      [
        { name: "su", kind: "file", size: 1, mtimeSec: 1, mode: 0o4755, body: enc("x") },
        { name: "sg", kind: "file", size: 1, mtimeSec: 1, mode: 0o2755, body: enc("x") },
        { name: "sticky", kind: "file", size: 1, mtimeSec: 1, mode: 0o1644, body: enc("x") },
        { name: "ro", kind: "file", size: 1, mtimeSec: 1, mode: 0o600, body: enc("x") },
        { name: "d", kind: "dir", size: 0, mtimeSec: 1, mode: 0o2775 },
      ],
      "tar",
    );
    // Raw bytes carry no high bits at all — a hostile reader inherits nothing.
    for (const m of parseTar(bytes)) {
      if (m.name === TAR_SENTINEL_NAME) continue;
      expect(m.mode & 0o7000, m.name).toBe(0);
    }
    const { plan } = planExtract({ bytes, filename: "a.tar" });
    const modes = Object.fromEntries(plan.entries.map((e) => [e.name, e.archiveMode]));
    expect(modes).toMatchObject({ su: 0o755, sg: 0o755, sticky: 0o644, ro: 0o644, d: 0o755 });
  });
});

describe("caps the other suites skipped", () => {
  it("maxDirs refuses a directory-rich archive by cap name", async () => {
    const sources: ArchiveSource[] = [];
    for (let i = 0; i < 8; i++) {
      sources.push({ name: `d${i}`, kind: "dir", size: 0, mtimeSec: 1, mode: 0o755 });
      sources.push({ name: `d${i}/f`, kind: "file", size: 1, mtimeSec: 1, mode: 0o644, body: enc("x") });
    }
    const bytes = await pack(sources, "tar");
    const err = capture(() => planExtract({ bytes, filename: "a.tar", caps: { maxDirs: 5 } }));
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(413);
    expect((err as AppError).message).toMatch(/\(dirs\)/);
    expect((err as AppError).details).toMatchObject({ cap: "dirs" });
  });

  it("the deadline trips on wall clock, naming the deadline cap (injected clock)", async () => {
    const bytes = await pack(
      [{ name: "f", kind: "file", size: 1, mtimeSec: 1, mode: 0o644, body: enc("x") }],
      "tar",
    );
    // The counter reads Date.now() after every unit of work; march it 30s per
    // tick so the very first check trips a 5s deadline deterministically.
    let t = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => (t += 30_000));
    try {
      const err = capture(() => planExtract({ bytes, filename: "a.tar", caps: { deadlineSec: 5 } }));
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(413);
      expect((err as AppError).message).toMatch(/\(deadline\)/);
    } finally {
      spy.mockRestore();
    }
  });

  it("caps resolve from env and per-call overrides win", () => {
    expect(archiveCaps({ maxDirs: 3 }).maxDirs).toBe(3);
    expect(archiveCaps().maxDirs).toBeGreaterThan(3);
  });
});

describe("zip duplicate members", () => {
  it("names present twice are reported once and the last one wins", async () => {
    // The packer happily emits the collision (walkToSources never duplicates,
    // a hand-made archive can) so the reader's rule gets pinned at the reader:
    // one entry, last payload, name surfaced in plan.duplicates.
    const bytes = await pack(
      [
        { name: "dup.txt", kind: "file", size: 6, mtimeSec: 1, mode: 0o644, body: enc("first!") },
        { name: "dup.txt", kind: "file", size: 6, mtimeSec: 1, mode: 0o644, body: enc("second") },
      ],
      "zip",
    );
    const planned = planExtract({ bytes, filename: "x.zip" });
    expect(planned.plan.duplicates).toEqual(["dup.txt"]);
    expect(planned.plan.entries.filter((e) => e.kind === "file").map((e) => e.name)).toEqual(["dup.txt"]);
    const idx = planned.plan.entries.findIndex((e) => e.name === "dup.txt");
    expect(Buffer.from(planned.bytesAt(idx)).toString()).toBe("second");
  });
});

describe("packer content determinism", () => {
  const tree: ArchiveSource[] = [
    { name: "docs", kind: "dir", size: 0, mtimeSec: 1700000000, mode: 0o755 },
    { name: "docs/readme.md", kind: "file", size: 5, mtimeSec: 1700000000, mode: 0o644, body: enc("hello") },
    { name: "bin", kind: "dir", size: 0, mtimeSec: 1700000000, mode: 0o755 },
    { name: "bin/run.sh", kind: "file", size: 10, mtimeSec: 1700000001, mode: 0o755, body: enc("#!/bin/sh\n") },
  ];
  const fingerprint = async (bytes: Uint8Array, filename: string) => {
    const { plan, bytesAt } = planExtract({ bytes, filename });
    const files = plan.entries
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.kind === "file")
      .map(({ e, i }) => `${e.name}:${e.size}:${Buffer.from(bytesAt(i)).toString("hex")}`)
      .sort();
    return { names: plan.entries.map((e) => e.name).sort(), files, total: plan.totalBytes };
  };
  for (const format of ["tar", "tar.gz", "zip"] as const) {
    it(`${format}: two packings of one tree extract identically`, async () => {
      const a = await fingerprint(await pack(tree, format), `t.${format === "tar.gz" ? "tar.gz" : format}`);
      const b = await fingerprint(await pack(tree, format), `t.${format === "tar.gz" ? "tar.gz" : format}`);
      expect(a).toEqual(b);
      expect(a.files.map((f) => f.split(":")[0])).toEqual(["bin/run.sh", "docs/readme.md"]);
    });
  }
  it("a gzip envelope does not change what unpacks (tgz === tar members)", async () => {
    const plain = await pack(tree, "tar");
    const zipped = await pack(tree, "tar.gz");
    // gunzip of the packer's tgz is not byte-identical to plain tar ONLY via
    // the sentinel mtime; strip it and the member streams must match.
    const strip = (b: Uint8Array) =>
      parseTar(b)
        .filter((m) => m.name !== TAR_SENTINEL_NAME)
        .map((m) => `${m.name}:${m.size}:${Buffer.from(m.data).toString("hex")}`);
    expect(strip(gunzipSync(zipped))).toEqual(strip(plain));
  });
});
