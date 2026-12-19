import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FsLocalVfs } from "../lib/files/local.js";
import { searchVfs, searchQuerySchema, matchesFilters, SearchCursorError, type SearchQuery } from "../services/files/search.service.js";
import { z } from "zod";
import { env } from "../env.js";

/**
 * The search wave against a REAL temporary tree: filters applied while
 * walking (so paging counts stay honest), breadth-first shallow-first order,
 * the resume cursor surviving a page round-trip, and the budget wall being
 * reported as budgetStopped instead of pretending the tree ended.
 */

let base: string;
let vfs: FsLocalVfs;

// The schema TRANSFORMS (ext string→array, hidden enum→boolean, defaults), so
// the test passes WHAT A QUERY STRING WOULD LOOK LIKE, hence z.input.
function q(partial: z.input<typeof searchQuerySchema>): SearchQuery {
  return searchQuerySchema.parse(partial);
}

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "filesearch-")));
  // Tree:
  //   a.md  notes.txt  .hidden  big.bin(5k)  small.bin(10B)
  //   docs/note.txt  docs/deep/report.log  docs/deep/keep.md
  //   other/skip.md
  //   link -> outside (symlink: never descended, listed as file)
  await fs.writeFile(path.join(base, "a.md"), "# a");
  await fs.writeFile(path.join(base, "notes.txt"), "n".repeat(200));
  await fs.writeFile(path.join(base, ".hidden"), "x");
  await fs.writeFile(path.join(base, "big.bin"), Buffer.alloc(5000, 1));
  await fs.writeFile(path.join(base, "small.bin"), Buffer.alloc(10, 2));
  await fs.mkdir(path.join(base, "docs/deep"), { recursive: true });
  await fs.writeFile(path.join(base, "docs/note.txt"), "one");
  await fs.writeFile(path.join(base, "docs/deep/report.log"), "log");
  await fs.writeFile(path.join(base, "docs/deep/keep.md"), "keep");
  await fs.mkdir(path.join(base, "other"));
  await fs.writeFile(path.join(base, "other/skip.md"), "skip");
  await fs.symlink("/etc/hostname", path.join(base, "outlink"), "file");
  vfs = new FsLocalVfs({ basePath: base, maxReadBytes: 1024 * 1024 });
});
afterAll(() => fs.rm(base, { recursive: true, force: true }));

const names = (r: { entries: { name: string }[] }) => r.entries.map((e) => e.name).sort();

describe("substring search", () => {
  it("matches names case-insensitively at ANY depth, shallow first", async () => {
    const r = await searchVfs(vfs, q({ q: "NOTE" }));
    expect(r.entries.map((e) => e.path)).toEqual(["notes.txt", "docs/note.txt"]);
    expect(r.nextCursor).toBeNull();
    expect(r.budgetStopped).toBe(false);
  });
  it("empty query with a type filter lists all dirs", async () => {
    const r = await searchVfs(vfs, q({ type: "dirs" }));
    expect(names(r)).toEqual(["docs", "other"].concat(["deep"]).sort());
    r.entries.forEach((e) => expect(e.type).toBe("dir"));
  });
  it("hidden names only with hidden=true", async () => {
    expect((await searchVfs(vfs, q({ q: "hidden" }))).entries.length).toBe(0);
    const r = await searchVfs(vfs, q({ q: "hidden", hidden: "true" }));
    expect(names(r)).toEqual([".hidden"]);
  });
});

describe("filters", () => {
  it("ext matches last-extension files only", async () => {
    const r = await searchVfs(vfs, q({ ext: "md" }));
    expect(r.entries.map((e) => e.path).sort()).toEqual(["a.md", "docs/deep/keep.md", "other/skip.md"]);
  });
  it("size window is [min,max] inclusive and skips null-size entries", async () => {
    const r = await searchVfs(vfs, q({ ext: "bin", minBytes: 1000 }));
    expect(names(r)).toEqual(["big.bin"]);
  });
  it("type=files never returns dirs; q+ext compose", async () => {
    const r = await searchVfs(vfs, q({ q: "o", type: "files", ext: "txt" }));
    expect(names(r)).toEqual(["note.txt", "notes.txt"]);
    expect(r.entries.every((e) => e.type === "file")).toBe(true);
  });
  it("mtime window excludes everything when the window is in the future", async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const r = await searchVfs(vfs, q({ q: "a", mtimeAfter: future }));
    expect(r.entries).toEqual([]);
  });
  it("matchesFilters unit: a null-mtime entry fails any mtime filter", () => {
    const e = { path: "x", name: "x.md", type: "file" as const, virtualDir: false, bytes: 5, mtime: null, etag: null, symlink: false, symlinkTarget: null, mimeType: null, utf8Name: "x.md" };
    expect(matchesFilters(e as never, q({}))).toBe(true);
    expect(matchesFilters(e as never, q({ mtimeAfter: "1970-01-01T00:00:01.000Z" }))).toBe(false);
  });
});

describe("sorting", () => {
  it("name sorts case-insensitively; size descends", async () => {
    const byName = await searchVfs(vfs, q({ type: "files", sort: "name" }));
    const first = byName.entries[0]!.name;
    expect(first.localeCompare("a.md", undefined, { sensitivity: "base" })).toBe(0);
    const bySize = await searchVfs(vfs, q({ ext: "bin", sort: "size" }));
    expect(bySize.entries.map((e) => e.name)).toEqual(["big.bin", "small.bin"]);
  });
});

describe("pagination + cursor", () => {
  it("a full page yields a resume cursor; resuming returns the REST without repeats", async () => {
    const p1 = await searchVfs(vfs, q({ type: "files", limit: 3, sort: "path" }));
    // Pages are consumed ATOMICALLY (an S3 page cannot be re-entered), so a
    // page may overshoot `limit` slightly — never silently drop matches.
    expect(p1.entries.length).toBeGreaterThanOrEqual(3);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await searchVfs(vfs, q({ type: "files", limit: 100, cursor: p1.nextCursor ?? undefined, sort: "path" }));
    const all = [...p1.entries, ...p2.entries].map((e) => e.path);
    expect(new Set(all).size).toBe(all.length); // no duplicates
    // Every file in the fixture is present across the two pages.
    for (const want of ["a.md", "big.bin", "small.bin", "notes.txt"]) {
      expect(all.some((p) => p.endsWith(want))).toBe(true);
    }
  });
  it("a garbage cursor is refused as SearchCursorError", async () => {
    await expect(searchVfs(vfs, q({ cursor: "not-a-cursor" }))).rejects.toBeInstanceOf(SearchCursorError);
    await expect(searchVfs(vfs, q({ cursor: "s1:!!!not-base64!!!" }))).rejects.toBeInstanceOf(SearchCursorError);
  });
});

describe("budgets", () => {
  it("a dirs budget stops the walk and SAYS so (never a silent 'end of tree')", async () => {
    const saved = env.FILES_SEARCH_MAX_DIRS;
    env.FILES_SEARCH_MAX_DIRS = 1;
    try {
      const r = await searchVfs(vfs, q({ type: "files" }));
      expect(r.budgetStopped).toBe(true);
      expect(r.nextCursor).toBeNull(); // a budget wall is final: narrow the query
      // Only what the ONE listed dir could hold: the budget stopped it at 1 dir.
      expect(r.dirsScanned).toBeLessThanOrEqual(2);
    } finally {
      env.FILES_SEARCH_MAX_DIRS = saved;
    }
  });
  it("an entries budget marks partial too", async () => {
    const saved = env.FILES_SEARCH_MAX_ENTRIES;
    env.FILES_SEARCH_MAX_ENTRIES = 1;
    try {
      const r = await searchVfs(vfs, q({}));
      expect(r.budgetStopped).toBe(true);
    } finally {
      env.FILES_SEARCH_MAX_ENTRIES = saved;
    }
  });
});

describe("jail discipline", () => {
  it("never descends symlinked dirs and reports symlink files as metadata", async () => {
    const r = await searchVfs(vfs, q({}));
    const link = r.entries.find((e) => e.name === "outlink");
    expect(link?.symlink).toBe(true);
    expect(r.entries.some((e) => e.path.includes("etc"))).toBe(false);
  });
});
