import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FsLocalVfs } from "../lib/files/local.js";
import { VfsDeniedError, VfsNotFoundError, VfsQuotaError } from "../lib/files/types.js";

/**
 * The `local` adapter against a REAL temporary tree. Everything the browse
 * routes promise (sort order, hidden default, symlink refusal, ranges, the
 * readBytes cap, streaming writes landing atomically) has to be true here, on
 * ext4/tmpfs, before it means anything over HTTP.
 */

let base: string;
let vfs: FsLocalVfs;

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "filesvfs-")));
  await fs.writeFile(path.join(base, "b.md"), "# b\n");
  await fs.writeFile(path.join(base, "a.md"), "hello a");
  await fs.writeFile(path.join(base, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fs.writeFile(path.join(base, ".hidden"), "secret");
  await fs.mkdir(path.join(base, "docs"));
  await fs.writeFile(path.join(base, "docs", "note.txt"), "note bytes");
  await fs.mkdir(path.join(base, "big"), { recursive: true });
  await fs.writeFile(path.join(base, "big", "5k.bin"), Buffer.alloc(5000, 0x41));
  await fs.symlink("/etc/passwd", path.join(base, "escape"), "file");
  await fs.symlink("/etc", path.join(base, "etcdir"), "dir");
  vfs = new FsLocalVfs({ basePath: base, maxReadBytes: 1024 });
});
afterAll(() => fs.rm(base, { recursive: true, force: true }));

describe("FsLocalVfs.list", () => {
  it("lists one level, dirs first then names ascending, hidden excluded by default", async () => {
    const page = await vfs.list("");
    expect(page.entries.map((e) => e.name)).toEqual(["big", "docs", "a.md", "b.md", "escape", "etcdir", "img.png"]);
    expect(page.entries.every((e) => e.type === "dir" || e.type === "file")).toBe(true);
    expect(page.entries.every((e) => !e.virtualDir)).toBe(true);
    expect(page.nextToken).toBeNull();
  });
  it("includeHidden adds dotfiles", async () => {
    const page = await vfs.list("", { includeHidden: true });
    expect(page.entries.map((e) => e.name)).toContain(".hidden");
  });
  it("root-relative paths and NFC keys", async () => {
    const page = await vfs.list("docs");
    const note = page.entries.find((e) => e.name === "note.txt")!;
    expect(note.path).toBe("docs/note.txt");
    expect(note.utf8Name).toBe("note.txt");
    expect(note.bytes).toBe(10);
    expect(note.type).toBe("file");
    expect(typeof note.mtime).toBe("string");
  });
  it("unicode names key NFC and I/O raw bytes", async () => {
    const raw = "r\u00e9sum\u00e9.pdf";
    await fs.writeFile(path.join(base, raw), "pdf-ish");
    const page = await vfs.list("");
    const e = page.entries.find((x) => x.name === "résumé.pdf")!;
    expect(e).toBeTruthy();
    expect(e.path).toBe("résumé.pdf");
    expect(e.mimeType).toBe("application/pdf");
  });
  it("missing directory is a not-found, not an empty list", async () => {
    await expect(vfs.list("ghost")).rejects.toThrow(VfsNotFoundError);
  });
});

describe("FsLocalVfs.stat / readBytes / open", () => {
  it("stat on file and dir", async () => {
    expect((await vfs.stat("a.md"))?.type).toBe("file");
    expect((await vfs.stat("docs"))?.type).toBe("dir");
    expect(await vfs.stat("missing.txt")).toBeNull();
  });
  it("symlinks are REPORTED, never followed, and never readable", async () => {
    const e = await vfs.stat("escape");
    expect(e?.symlink).toBe(true);
    expect(e?.symlinkTarget).toBe("/etc/passwd");
    await expect(vfs.readBytes("escape", 1024)).rejects.toThrow(VfsDeniedError);
    await expect(vfs.readBytes("etcdir/passwd", 1024)).rejects.toThrow(VfsDeniedError);
    await expect(vfs.open("escape")).rejects.toThrow(VfsDeniedError);
  });
  it("readBytes enforces max with 413 semantics, not truncation", async () => {
    await expect(vfs.readBytes("big/5k.bin", 1000)).rejects.toThrow(VfsQuotaError);
    const buf = await vfs.readBytes("big/5k.bin", 6000);
    expect(buf.length).toBe(5000);
  });
  it("read() caps at the adapter maxReadBytes", async () => {
    await expect(vfs.read("big/5k.bin")).rejects.toThrow(VfsQuotaError);
  });
  it("open with a range streams exactly the slice", async () => {
    const stream = await vfs.open("big/5k.bin", { range: { start: 10, end: 19 } });
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value!);
    }
    const all = Buffer.concat(chunks);
    expect(all.length).toBe(10);
    expect(all.every((b) => b === 0x41)).toBe(true);
  });
  it("an escape attempt through the adapter API rejects, not lists", async () => {
    await expect(vfs.readBytes("../escape", 10)).rejects.toThrow();
    await expect(vfs.stat("docs/../../etc/passwd")).rejects.toThrow();
  });
});

describe("FsLocalVfs write side (core needs it for wave 2; contracts now)", () => {
  it("writes atomically: content lands under the final name only", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Buffer.from("line1\n"));
        c.enqueue(Buffer.from("line2\n"));
        c.close();
      },
    });
    const entry = await vfs.write!("stream.txt", stream);
    expect(entry.name).toBe("stream.txt");
    const back = await vfs.readBytes("stream.txt", 100);
    expect(back.toString()).toBe("line1\nline2\n");
    // No temp litter left behind in the directory.
    const page = await vfs.list("", { includeHidden: true });
    expect(page.entries.some((e) => e.name.includes(".partial") || e.name.includes(".tmp"))).toBe(false);
  });
  it("refuses overwriting through a symlink", async () => {
    await expect(vfs.write!("escape", Buffer.from("nope"))).rejects.toThrow(VfsDeniedError);
  });
  it("mkdir + remove a directory round-trips", async () => {
    await vfs.mkdir!("made");
    expect((await vfs.stat("made"))?.type).toBe("dir");
    await vfs.remove!("made");
    expect(await vfs.stat("made")).toBeNull();
  });
});
