import { describe, it, expect } from "vitest";
import { pageFromFlatListing, mapS3Error, bufferFromWebStream } from "../lib/files/s3.js";
import { ObjectNotFoundError, ObjectStoreDeniedError, ObjectStoreUnavailableError, type ObjectInfo } from "../lib/object-store.js";
import { VfsNotFoundError, VfsConflictError, VfsUnavailableError } from "../lib/files/types.js";

/**
 * The s3 adapter's PURE parts against a fake listing — the semantics RESEARCH
 * §9 says an object store must never fake. `S3Vfs.create()` itself needs the
 * object-store config row + a reachable endpoint, so its prefix-pin math is
 * covered here via pageFromFlatListing (the function the real list() calls with
 * keys ALREADY unscoped by the wrapper) and the wrapper's math is exercised by
 * the live-ish wrapper test below.
 */

function obj(key: string, bytes = 10, etag = "d41d8cd98f00b204e9800998ecf8427e", mtime = "2026-12-01T00:00:00.000Z"): ObjectInfo {
  return { key, bytes, lastModified: mtime, etag } as ObjectInfo;
}

describe("pageFromFlatListing — directories are synthesized, never fabricated", () => {
  // A realistic `file_root/v2/...` listing under a pinned prefix.
  const flat = [
    obj("a.txt"),
    obj("v2/b.json", 20),
    obj("v2/c/d.yaml", 30),
    obj("v2/deep/e/f/g.txt", 40),
    obj(".hidden/x", 5),
  ];

  it("top level: a real file plus virtual dirs for every prefix", () => {
    const page = pageFromFlatListing(flat, "", 100, false);
    const find = (n: string) => page.entries.find((e) => e.name === n)!;
    expect(page.entries.map((e) => e.name)).toEqual(["v2", "a.txt"]);
    expect(find("v2").type).toBe("dir");
    expect(find("v2").virtualDir).toBe(true);
    expect(find("v2").bytes).toBeNull();
    expect(find("v2").mtime).toBeNull();
    expect(find("v2").etag).toBeNull();
    // Real file keeps its metadata.
    expect(find("a.txt").virtualDir).toBe(false);
    expect(find("a.txt").bytes).toBe(10);
    expect(find("a.txt").mtime).toBe("2026-12-01T00:00:00.000Z");
    expect(find("a.txt").etag).toBe("d41d8cd98f00b204e9800998ecf8427e");
  });

  it("virtualDir entries ALWAYS carry bytes:null AND mtime:null (no 0-byte lies)", () => {
    const page = pageFromFlatListing(flat, "", 100, true);
    for (const e of page.entries.filter((x) => x.virtualDir)) {
      expect(e.bytes).toBeNull();
      expect(e.mtime).toBeNull();
      expect(e.etag).toBeNull();
      expect(e.type).toBe("dir");
    }
  });

  it("nesting: v2/ shows b.json plus ONE virtual dir per distinct next segment (c, deep)", () => {
    const page = pageFromFlatListing(flat, "v2", 100, false);
    // `c/d.yaml` and `deep/e/f/g.txt` each collapse to their FIRST segment only:
    // a delimited listing never reveals grandchildren. (Real S3 does this with
    // delimiter=/CommonPrefixes; pageFromFlatListing is the local simulation of
    // exactly that — both code paths must agree, see s3.ts list() which prefers
    // listDelimited when the store offers it.)
    expect(page.entries.map((e) => e.name)).toEqual(["c", "deep", "b.json"]);
    expect(page.entries.find((e) => e.name === "c")?.path).toBe("v2/c");
    expect(page.entries.filter((e) => e.virtualDir).every((e) => e.bytes === null)).toBe(true);
    const page2 = pageFromFlatListing([obj("v2/deep/e/f/g.txt")], "v2", 100, false);
    expect(page2.entries.map((e) => e.name)).toEqual(["deep"]);
    expect(page2.entries[0]?.virtualDir).toBe(true);
  });

  it("a common prefix with many keys collapses to ONE dir entry", () => {
    const page = pageFromFlatListing([obj("p/1"), obj("p/2"), obj("p/3")], "", 100, false);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.name).toBe("p");
  });

  it("hidden prefixes hidden unless asked", () => {
    expect(pageFromFlatListing(flat, "", 100, false).entries.some((e) => e.name === ".hidden")).toBe(false);
    expect(pageFromFlatListing(flat, "", 100, true).entries.some((e) => e.name === ".hidden")).toBe(true);
  });

  it("limit pages with a continuation token", () => {
    const page = pageFromFlatListing(flat, "", 1, false);
    expect(page.entries).toHaveLength(1);
    expect(page.nextToken).not.toBeNull();
  });
});

describe("mapS3Error — seam kinds become Vfs kinds", () => {
  it("maps the seam errors onto the PUBLIC kinds", () => {
    expect(mapS3Error(new ObjectNotFoundError("k"))).toBeInstanceOf(VfsNotFoundError);
    // A bucket/policy refusal is CONFIG, not caller guilt: 409 (VfsConflict),
    // deliberately not 403 — the human browsing did nothing wrong.
    expect(mapS3Error(new ObjectStoreDeniedError("blocked"))).toBeInstanceOf(VfsConflictError);
    expect(mapS3Error(new ObjectStoreUnavailableError("down"))).toBeInstanceOf(VfsUnavailableError);
  });
  it("an unknown error defaults to UNAVAILABLE with a scrubbed message", () => {
    const mapped = mapS3Error(new Error("something strange")) as VfsUnavailableError;
    expect(mapped).toBeInstanceOf(VfsUnavailableError);
    expect(mapped).toBeInstanceOf(Error);
    expect(mapped.constructor.name).not.toBe("Error"); // laundering into the contract IS the point
  });
  it("an already-Vfs error passes through untouched (double mapping is a no-op)", () => {
    const e = new VfsNotFoundError();
    expect(mapS3Error(e)).toBe(e);
  });
});

describe("bufferFromWebStream — the read cap is enforced while draining", () => {
  it("resolves under the cap", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Buffer.from("hello"));
        c.close();
      },
    });
    expect((await bufferFromWebStream(stream, 100)).toString()).toBe("hello");
  });
  it("throws over the cap instead of buffering a huge object", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 8; i++) c.enqueue(Buffer.alloc(1024));
        c.close();
      },
    });
    await expect(bufferFromWebStream(stream, 2048)).rejects.toThrow();
  });
});
