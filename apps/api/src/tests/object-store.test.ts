import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { FsObjectStore } from "../services/object-store/fs-store.js";
import {
  ObjectNotFoundError,
  ObjectStorePrefixError,
  assertPrunablePrefix,
  assertValidKey,
  encodeQueryPairs,
  normalizePrefix,
  scopedKey,
  unscopeKey,
  uriEncodeKeyPath,
} from "../lib/object-store.js";

/**
 * The object-store SEAM, tested through the filesystem implementation.
 *
 * The point of this file is not "does writeFile work" — it is the three
 * invariants every caller (backup shipping, retention, restore) depends on and
 * which the S3 implementation promises to match:
 *
 *  1. **Parity with today's disk behaviour.** With an empty prefix over a
 *     directory, FsObjectStore must produce the same path, the same bytes and
 *     the same 0600 mode that backup.service.ts produces for a pg_dump today, so
 *     moving a bucket-less install onto the seam changes nothing. Those
 *     assertions go through raw node:fs, not through the store, so the store
 *     cannot grade its own homework.
 *  2. **Nothing escapes the prefix or the root.** Keys are validated, and the
 *     resolved path is re-checked AFTER joining — a `..` key is an error, not a
 *     normalisation, and a path resolving outside the root is refused.
 *  3. **Retention cannot wipe a bucket.** assertPrunablePrefix refuses an empty
 *     or placeholder prefix. That one guard is the difference between a
 *     misconfigured retention run deleting some old dumps and deleting a
 *     customer's entire bucket, so it gets more cases than anything else here.
 */

let root: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "rackmap-objectstore-"));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function freshStore(prefix?: string): Promise<FsObjectStore & { dir: string }> {
  const dir = await fs.mkdtemp(path.join(root, "dir-"));
  const store = new FsObjectStore({ dir, prefix });
  return Object.assign(store, { dir });
}

/* ---------------------------- key / prefix rules ---------------------------- */

describe("key and prefix validation", () => {
  it("normalises a prefix to a bare relative path, idempotently", () => {
    expect(normalizePrefix("/backups/prod/")).toBe("backups/prod");
    expect(normalizePrefix("backups//prod")).toBe("backups/prod");
    expect(normalizePrefix("backups/./prod")).toBe("backups/prod");
    expect(normalizePrefix("  ")).toBe("");
    expect(normalizePrefix(null)).toBe("");
    expect(normalizePrefix("backups/prod")).toBe("backups/prod");
  });

  it("accepts the keys real callers use", () => {
    expect(assertValidKey("rackmap-2026-12-18.dump")).toBe("rackmap-2026-12-18.dump");
    expect(assertValidKey("a/b/c.txt")).toBe("a/b/c.txt");
    expect(assertValidKey("report artifact v2.tar.gz")).toBe("report artifact v2.tar.gz");
    expect(assertValidKey("weird~name!-1.0")).toBe("weird~name!-1.0");
    expect(assertValidKey("sub/2026%12.dmp")).toBe("sub/2026%12.dmp");
  });

  it("rejects keys that could escape, rather than silently rewriting them", () => {
    const rejected = [
      "",
      "   ",
      "../etc/passwd",
      "a/../../etc/passwd",
      "/etc/passwd",
      "C:/windows/win.ini",
      "a//b",
      "a/./b/../c",
      "nul\0byte",
      "line\nbreak",
    ];
    for (const key of rejected) {
      expect(() => assertValidKey(key), JSON.stringify(key)).toThrow(ObjectStorePrefixError);
    }
  });

  it("scopes and unscopes symmetrically", () => {
    expect(scopedKey("backups/prod", "a.dump")).toBe("backups/prod/a.dump");
    expect(scopedKey("", "a.dump")).toBe("a.dump");
    expect(unscopeKey("backups/prod", "backups/prod/a.dump")).toBe("a.dump");
    expect(unscopeKey("backups/prod", "backups/other/a.dump")).toBeNull();
    expect(unscopeKey("backups/prod", "backups/prod")).toBeNull();
    expect(unscopeKey("", "a/b")).toBe("a/b");
    // A prefix must not match a merely-similar sibling segment.
    expect(unscopeKey("backup", "backups/a.dump")).toBeNull();
  });

  it("refuses to scope an unsafe key", () => {
    expect(() => scopedKey("backups", "../x")).toThrow(ObjectStorePrefixError);
  });

  it("percent-encodes a key path the way SigV4 requires, leaving separators alone", () => {
    expect(uriEncodeKeyPath("a/b.txt")).toBe("a/b.txt");
    expect(uriEncodeKeyPath("two words/dump file")).toBe("two%20words/dump%20file");
    expect(uriEncodeKeyPath("sub/20%$file")).toBe("sub/20%25%24file");
    expect(uriEncodeKeyPath("a+b/c=d")).toBe("a%2Bb/c%3Dd");
    expect(uriEncodeKeyPath("unicode-ok/ünïcode")).toBe("unicode-ok/%C3%BCn%C3%AFcode");
  });

  it("sorts and encodes query pairs, with k= for a valueless key", () => {
    expect(encodeQueryPairs([["uploads", null]])).toBe("uploads=");
    expect(encodeQueryPairs([["prefix", "a b"], ["list-type", "2"], ["max-keys", "1000"]])).toBe(
      "list-type=2&max-keys=1000&prefix=a%20b",
    );
    expect(encodeQueryPairs([["b", "2"], ["a", "1"]])).toBe("a=1&b=2");
    expect(encodeQueryPairs([["a", "2"], ["a", "1"]])).toBe("a=1&a=2");
    expect(encodeQueryPairs([])).toBe("");
  });
});

/* --------------------- the retention guard (the dangerous one) -------------------- */

describe("assertPrunablePrefix", () => {
  it("refuses an empty prefix — pruning the store root is a bucket wipe", () => {
    for (const bad of ["", "   ", "/", "///", "./"]) {
      expect(() => assertPrunablePrefix(bad), JSON.stringify(bad)).toThrow(ObjectStorePrefixError);
    }
    expect(() => assertPrunablePrefix(null)).toThrow(ObjectStorePrefixError);
    expect(() => assertPrunablePrefix(undefined)).toThrow(ObjectStorePrefixError);
  });

  it("refuses placeholders and anything that is not a simple path segment", () => {
    for (const bad of ["*", "backups/*", "a?b", "a b", "a:b", "backups/../..", "..", "a#b"]) {
      expect(() => assertPrunablePrefix(bad), bad).toThrow(ObjectStorePrefixError);
    }
  });

  it("refuses an absurdly long segment", () => {
    expect(() => assertPrunablePrefix(`backups/${"x".repeat(200)}`)).toThrow(ObjectStorePrefixError);
  });

  it("accepts the prefixes a real deployment would use, and returns them normalised", () => {
    expect(assertPrunablePrefix("backups")).toBe("backups");
    expect(assertPrunablePrefix("/backups/prod/")).toBe("backups/prod");
    expect(assertPrunablePrefix("rackmap/tier-3")).toBe("rackmap/tier-3");
    expect(assertPrunablePrefix("backup_2026.v1")).toBe("backup_2026.v1");
  });
});

/* ---------------------------- fs store: parity ----------------------------- */

describe("FsObjectStore keeps today's local behaviour", () => {
  let dir: string;
  let store: FsObjectStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(root, "parity-"));
    store = new FsObjectStore({ dir });
  });

  it("writes the dump exactly where and how backup.service.ts writes it today", async () => {
    const name = "rackmap-2026-12-18T02-00-00Z.dump";
    const bytes = Buffer.from("-- PostgreSQL dump\n", "utf8");
    const res = await store.put(name, bytes);

    // Raw fs, not the store: the file must be at the plain join of dir + key…
    const stat = await fs.stat(path.join(dir, name));
    expect(stat.isFile()).toBe(true);
    // …with the same 0600 the service chmods a dump to today…
    expect(stat.mode & 0o777).toBe(0o600);
    // …byte-identical, with no partial file left behind.
    expect(await fs.readFile(path.join(dir, name))).toEqual(bytes);
    expect((await fs.readdir(dir)).filter((f) => f.includes(".partial"))).toEqual([]);
    expect(res.bytes).toBe(bytes.length);
    expect(res.etag).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
  });

  it("creates missing intermediate directories, and files in them are still 0600", async () => {
    await store.put("reports/2026/q4.tar.gz", Buffer.from("x"));
    const stat = await fs.stat(path.join(dir, "reports/2026/q4.tar.gz"));
    expect(stat.mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(dir, "reports/2026"))).isDirectory()).toBe(true);
  });

  it("a failed write never leaves a file that looks stored", async () => {
    // Force the rename to fail by putting a DIRECTORY where the target file goes.
    const name = "blocked.dump";
    await fs.mkdir(path.join(dir, name), { mode: 0o700 });
    await expect(store.put(name, Buffer.from("data"))).rejects.toThrow();
    const entries = await fs.readdir(dir);
    expect(entries.filter((f) => f.endsWith(".partial"))).toEqual([]);
    expect((await fs.stat(path.join(dir, name))).isDirectory()).toBe(true);
  });

  it("round-trips bytes verbatim, including binary that is not valid UTF-8", async () => {
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a, 0x0d]);
    await store.put("bin/blob", bytes);
    expect(await store.get("bin/blob")).toEqual(bytes);
  });

  it("head() reports size and mtime, and returns null for a missing key", async () => {
    await store.put("a.dump", Buffer.alloc(1234, 7));
    const info = await store.head("a.dump");
    expect(info).not.toBeNull();
    expect(info!.key).toBe("a.dump");
    expect(info!.bytes).toBe(1234);
    expect(info!.etag).toBeNull(); // no cheap content hash on disk: unknown, not zero
    expect(info!.lastModified).not.toBeNull();
    expect(await store.head("nope.dump")).toBeNull();
  });

  it("get() on a missing key throws ObjectNotFoundError, not ENOENT", async () => {
    await expect(store.get("absent")).rejects.toThrow(ObjectNotFoundError);
  });

  it("remove() is idempotent", async () => {
    await store.put("a.dump", Buffer.from("1"));
    await store.remove("a.dump");
    expect(await store.head("a.dump")).toBeNull();
    await expect(store.remove("a.dump")).resolves.toBeUndefined();
    expect(await fs.stat(path.join(dir, "a.dump")).catch(() => null)).toBeNull();
  });
});

/* -------------------------- fs store: prefix scoping ------------------------ */

describe("FsObjectStore prefix scoping", () => {
  it("confirms put/get live under the prefix on disk", async () => {
    const store = await freshStore("backups/prod");
    await store.put("a.dump", Buffer.from("hi"));
    expect(await fs.readFile(path.join(store.dir, "backups/prod/a.dump"), "utf8")).toBe("hi");
    expect(store.prefix).toBe("backups/prod");
    expect(store.label).toContain("backups/prod");
  });

  it("lists prefix-relative keys, recursively, sorted oldest-first", async () => {
    const store = await freshStore("backups");
    await store.put("old.dump", Buffer.from("1"));
    await new Promise((r) => setTimeout(r, 15));
    await store.put("new.dump", Buffer.from("22"));
    await new Promise((r) => setTimeout(r, 15));
    await store.put("nested/deeper.dump", Buffer.from("333"));

    const listed = await store.list();
    expect(listed.map((o) => o.key).sort()).toEqual(["nested/deeper.dump", "new.dump", "old.dump"]);
    const stamps = listed.map((o) => Date.parse(o.lastModified!));
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    expect(listed.find((o) => o.key === "nested/deeper.dump")!.bytes).toBe(3);
  });

  it("lists an empty or not-yet-created scope as empty, not as an error", async () => {
    const store = await freshStore("never/created");
    expect(await store.list()).toEqual([]);
    expect(await store.list("also-missing")).toEqual([]);
  });

  it("narrows a listing by the call's own prefix, still relative to the store prefix", async () => {
    const store = await freshStore("backups");
    await store.put("prod/a.dump", Buffer.from("1"));
    await store.put("staging/b.dump", Buffer.from("2"));
    expect((await store.list("prod")).map((o) => o.key)).toEqual(["prod/a.dump"]);
    expect(await store.list("nothing/here")).toEqual([]);
    // The call prefix is a key, so the same validation rules apply to it.
    await expect(store.list("../etc")).rejects.toThrow(ObjectStorePrefixError);
  });

  it("treats a trailing slash on a list prefix as a boundary, not a wildcard", async () => {
    // list("prod/") must mean "under prod/", not "anything starting with prod" —
    // otherwise `prod-2026/old.dump` would be listed (and, under retention,
    // deleted) by a run scoped to `prod`.
    const store = await freshStore("backups");
    await store.put("prod/a.dump", Buffer.from("1"));
    await store.put("prod-2026/b.dump", Buffer.from("2"));
    expect((await store.list("prod/")).map((o) => o.key)).toEqual(["prod/a.dump"]);
    // On disk a prefix IS a directory, so "prod" and "prod/" are the same scope
    // and the sibling `prod-2026/` can never be swept in. (S3 key-prefix
    // semantics are looser without the slash, which is why the S3 store's own
    // test asserts the trailing-slash form; the seam is stricter on disk, never
    // wider.)
    expect((await store.list("prod")).map((o) => o.key)).toEqual(["prod/a.dump"]);
    await expect(store.list("prod//")).rejects.toThrow(ObjectStorePrefixError);
    await expect(store.list("prod/..")).rejects.toThrow(ObjectStorePrefixError);
  });

  it("filters by olderThan strictly, and caps at limit", async () => {
    const store = await freshStore();
    await store.put("old.dump", Buffer.from("1"));
    // The cutoff sits between the two writes: `old.dump` predates it, the files
    // written after it must not be reported as old. The pauses keep the mtimes
    // distinct on filesystems whose mtime granularity is a millisecond.
    await new Promise((r) => setTimeout(r, 25));
    const cutoff = new Date();
    await new Promise((r) => setTimeout(r, 25));
    await store.put("fresh.dump", Buffer.from("2"));
    const old = await store.list(undefined, { olderThan: cutoff });
    expect(old.map((o) => o.key)).toEqual(["old.dump"]);

    await store.put("third.dump", Buffer.from("3"));
    expect((await store.list(undefined, { limit: 2 })).length).toBe(2);
  });

  it("never lists or follows a symlink out of the root", async () => {
    const store = await freshStore();
    await store.put("real.dump", Buffer.from("secret"));
    const outside = await fs.mkdtemp(path.join(root, "outside-"));
    await fs.writeFile(path.join(outside, "leak.txt"), "not mine");
    await fs.symlink(path.join(outside, "leak.txt"), path.join(store.dir, "link.txt"));

    expect((await store.list()).map((o) => o.key)).toEqual(["real.dump"]);
    expect(await fs.readFile(path.join(outside, "leak.txt"), "utf8")).toBe("not mine");
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("refuses a key that resolves outside the root", async () => {
    const store = await freshStore();
    await expect(store.get("../escape")).rejects.toThrow(ObjectStorePrefixError);
    await expect(store.put("a/../../escape", Buffer.from("x"))).rejects.toThrow(ObjectStorePrefixError);
    await expect(store.remove("..")).rejects.toThrow(ObjectStorePrefixError);
  });

  it("kind and label are safe to log", async () => {
    const store = await freshStore("backups");
    expect(store.kind).toBe("fs");
    expect(store.label.startsWith("fs:")).toBe(true);
  });
});
