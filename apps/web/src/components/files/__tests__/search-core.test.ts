import { describe, it, expect } from "vitest";
import {
  EMPTY_DRAFT,
  draftFromParams,
  paramsFromDraft,
  isSearchActive,
  filterCount,
  buildServerQuery,
  toVfsEntry,
  parentOf,
  searchQueryKey,
} from "../search-core";
import type { SearchDraft } from "../search-core";
import type { SearchResultEntry } from "@/lib/files-api";

/**
 * fm-search URL ⇄ draft codec unit tests (pure module level — no DOM and no
 * router here by design: search-core.ts holds EVERY url/filter decision the
 * browser pane makes, so that is what gets tested; browser.tsx only wires it).
 *
 * The load-bearing contract is "defaults are never encoded": the codec emits
 * explicit undefined so TanStack Router drops the key and clearing a filter
 * really shrinks the URL.
 */

const draft = (over: Partial<SearchDraft> = {}): SearchDraft => ({ ...EMPTY_DRAFT, ...over });

const searchResult = (over: Partial<SearchResultEntry> = {}): SearchResultEntry => ({
  path: "docs/a.md",
  name: "a.md",
  type: "file",
  bytes: 42,
  mtime: "2026-01-15T12:00:00.000Z",
  symlink: false,
  virtualDir: false,
  mimeType: "text/markdown",
  ...over,
});

/** Fixed epoch for the relative-mtime mapping — never Date.now() in assertions. */
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

describe("draftFromParams ⇄ paramsFromDraft", () => {
  it("fills every default from an empty URL", () => {
    expect(draftFromParams({})).toEqual(EMPTY_DRAFT);
    expect(draftFromParams({ root: "r1", dir: "a/b" })).toEqual(EMPTY_DRAFT);
  });
  it("round-trips: params → draft → params reproduces the meaningful subset", () => {
    const params = {
      root: "r1",
      dir: "docs",
      q: "invoice",
      type: "dirs" as const,
      ext: "pdf",
      mod: "7d" as const,
      size: "gt100mb" as const,
      sort: "mtime" as const,
      scope: "sub" as const,
    };
    expect(paramsFromDraft(draftFromParams(params))).toEqual({
      q: "invoice",
      type: "dirs",
      ext: "pdf",
      mod: "7d",
      size: "gt100mb",
      sort: "mtime",
      scope: "sub",
    });
  });
  it("a defaults-only URL round-trips to an all-undefined patch (no leak)", () => {
    expect(paramsFromDraft(draftFromParams({ root: "r1", dir: "a", type: "any", sort: "path" }))).toEqual({
      q: undefined,
      type: undefined,
      ext: undefined,
      mod: undefined,
      size: undefined,
      sort: undefined,
      scope: undefined,
    });
  });
});

describe("paramsFromDraft never encodes a default", () => {
  it("emits undefined for every defaulted field, so clear navigation shrinks the URL", () => {
    const patch = paramsFromDraft(EMPTY_DRAFT);
    expect(patch).toEqual({
      q: undefined,
      type: undefined,
      ext: undefined,
      mod: undefined,
      size: undefined,
      sort: undefined,
      scope: undefined,
    });
    // Key present with value undefined = router REMOVES it. No "?type=any&sort=path" litter.
    expect(Object.keys(patch).sort()).toEqual(["ext", "mod", "q", "scope", "size", "sort", "type"]);
    expect(patch).not.toHaveProperty("type", "any");
  });
  it("trims q and ext; whitespace-only counts as empty", () => {
    expect(paramsFromDraft(draft({ q: "  cat  ", ext: " .md " })).q).toBe("cat");
    expect(paramsFromDraft(draft({ q: "   ", ext: "\t" })).q).toBeUndefined();
    expect(paramsFromDraft(draft({ q: "   ", ext: "\t" })).ext).toBeUndefined();
  });
  it("encodes non-defaults verbatim", () => {
    const patch = paramsFromDraft(draft({ q: "a b", type: "files", mod: "30d", size: "lt1mb", sort: "size" }));
    expect(patch).toMatchObject({ q: "a b", type: "files", mod: "30d", size: "lt1mb", sort: "size" });
  });
});

describe("isSearchActive", () => {
  it("false for the empty draft and for whitespace-only q", () => {
    expect(isSearchActive(EMPTY_DRAFT)).toBe(false);
    expect(isSearchActive(draft({ q: "   " }))).toBe(false);
    expect(isSearchActive(draft({ ext: "  " }))).toBe(false);
  });
  it("true when any single field departs from the default", () => {
    expect(isSearchActive(draft({ q: "a" }))).toBe(true);
    expect(isSearchActive(draft({ type: "files" }))).toBe(true);
    expect(isSearchActive(draft({ type: "dirs" }))).toBe(true);
    expect(isSearchActive(draft({ ext: "ts" }))).toBe(true);
    expect(isSearchActive(draft({ mod: "24h" }))).toBe(true);
    expect(isSearchActive(draft({ size: "lt1mb" }))).toBe(true);
    expect(isSearchActive(draft({ sort: "name" }))).toBe(true);
    expect(isSearchActive(draft({ scopeSub: true }))).toBe(true);
  });
});

describe("filterCount counts filter controls only", () => {
  it("ignores the text query, including a non-blank or whitespace-only q", () => {
    expect(filterCount(EMPTY_DRAFT)).toBe(0);
    expect(filterCount(draft({ q: "hello there" }))).toBe(0);
    expect(filterCount(draft({ q: "    " }))).toBe(0);
    expect(filterCount(draft({ scopeSub: true }))).toBe(0);
  });
  it("counts each of type/ext/mod/size/sort once", () => {
    expect(filterCount(draft({ type: "dirs" }))).toBe(1);
    expect(filterCount(draft({ ext: "pdf" }))).toBe(1);
    expect(filterCount(draft({ mod: "7d" }))).toBe(1);
    expect(filterCount(draft({ size: "gt100mb" }))).toBe(1);
    expect(filterCount(draft({ sort: "mtime" }))).toBe(1);
    expect(filterCount(draft({ type: "files", ext: "csv", mod: "30d", size: "lt1mb", sort: "size" }))).toBe(5);
  });
});

describe("buildServerQuery", () => {
  it("trims q and omits it when blank", () => {
    const q = buildServerQuery(draft({ q: "  readme  " }), "docs", false, NOW);
    expect(q.q).toBe("readme");
    expect(buildServerQuery(draft({ q: "   " }), "", false, NOW)).not.toHaveProperty("q");
    expect(buildServerQuery(EMPTY_DRAFT, "", false, NOW)).not.toHaveProperty("q");
  });
  it("passes type and ext through (ext trimmed), and omits type=any", () => {
    expect(buildServerQuery(draft({ type: "files", ext: " .log " }), "", false, NOW)).toMatchObject({
      type: "files",
      ext: ".log",
    });
    expect(buildServerQuery(EMPTY_DRAFT, "", false, NOW)).not.toHaveProperty("type");
  });
  it("maps mod to an ISO mtimeAfter relative to the injected now", () => {
    expect(buildServerQuery(draft({ mod: "24h" }), "", false, NOW).mtimeAfter).toBe(
      new Date(NOW - 24 * 3_600_000).toISOString(),
    );
    expect(buildServerQuery(draft({ mod: "7d" }), "", false, NOW).mtimeAfter).toBe(
      new Date(NOW - 7 * 24 * 3_600_000).toISOString(),
    );
    expect(buildServerQuery(draft({ mod: "30d" }), "", false, NOW).mtimeAfter).toBe(
      new Date(NOW - 30 * 24 * 3_600_000).toISOString(),
    );
    expect(buildServerQuery(EMPTY_DRAFT, "", false, NOW)).not.toHaveProperty("mtimeAfter");
  });
  it("maps size to maxBytes / minBytes thresholds", () => {
    expect(buildServerQuery(draft({ size: "lt1mb" }), "", false, NOW).maxBytes).toBe(1_048_576);
    expect(buildServerQuery(draft({ size: "lt1mb" }), "", false, NOW)).not.toHaveProperty("minBytes");
    expect(buildServerQuery(draft({ size: "gt100mb" }), "", false, NOW).minBytes).toBe(100 * 1_048_576);
    expect(buildServerQuery(draft({ size: "gt100mb" }), "", false, NOW)).not.toHaveProperty("maxBytes");
    expect(buildServerQuery(EMPTY_DRAFT, "", false, NOW)).not.toHaveProperty("maxBytes");
  });
  it("sets hidden only when true, and always carries dir + sort", () => {
    expect(buildServerQuery(EMPTY_DRAFT, "a/b", false, NOW)).toEqual({ dir: "a/b", sort: "path" });
    expect(buildServerQuery(EMPTY_DRAFT, "a/b", false, NOW)).not.toHaveProperty("hidden");
    expect(buildServerQuery(EMPTY_DRAFT, "a/b", true, NOW).hidden).toBe(true);
    expect(buildServerQuery(draft({ sort: "size" }), "", false, NOW).sort).toBe("size");
    expect(buildServerQuery(EMPTY_DRAFT, "", false, NOW).dir).toBe("");
  });
});

describe("toVfsEntry", () => {
  it("maps the DTO fields and fills the missing ones with honest nulls", () => {
    const r = searchResult({ symlink: true });
    expect(toVfsEntry(r)).toEqual({
      path: "docs/a.md",
      utf8Name: "a.md",
      name: "a.md",
      type: "file",
      virtualDir: false,
      bytes: 42,
      mtime: "2026-01-15T12:00:00.000Z",
      etag: null,
      symlink: true,
      symlinkTarget: null,
      mimeType: "text/markdown",
    });
  });
  it("never invents an etag or a symlink target for a dir / null-metadata hit", () => {
    const v = toVfsEntry(searchResult({ type: "dir", bytes: null, mtime: null, mimeType: null, virtualDir: true }));
    expect(v.etag).toBeNull();
    expect(v.symlinkTarget).toBeNull();
    expect(v.type).toBe("dir");
    expect(v.virtualDir).toBe(true);
    expect([v.bytes, v.mtime, v.mimeType]).toEqual([null, null, null]);
  });
});

describe("parentOf", () => {
  it('returns the parent dir, and "" for a root-level name', () => {
    expect(parentOf("a/b/c")).toBe("a/b");
    expect(parentOf("a")).toBe("");
    expect(parentOf("")).toBe("");
    expect(parentOf("a/b/c/d.txt")).toBe("a/b/c");
  });
  it("trailing slash yields the path without it (last segment is the empty name)", () => {
    expect(parentOf("a/b/")).toBe("a/b");
  });
});

describe("searchQueryKey", () => {
  it("is equal for identical inputs, incl. undefined ⇄ null ⇄ default normalisation", () => {
    const a = searchQueryKey("srv1", buildServerQuery(draft({ q: "x" }), "d", false, NOW));
    const b = searchQueryKey("srv1", buildServerQuery(draft({ q: "x" }), "d", false, NOW));
    expect(a).toEqual(b);
    expect(a).toEqual(searchQueryKey("srv1", { dir: "d", q: "x", sort: "path", hidden: false }));
  });
  it("differs when dir, q, sort, hidden or a byte threshold changes", () => {
    const base = searchQueryKey("srv1", buildServerQuery(draft({ q: "x", size: "lt1mb" }), "d", false, NOW));
    expect(searchQueryKey("srv1", buildServerQuery(draft({ q: "x", size: "lt1mb" }), "d/e", false, NOW))).not.toEqual(base);
    expect(searchQueryKey("srv1", buildServerQuery(draft({ q: "y", size: "lt1mb" }), "d", false, NOW))).not.toEqual(base);
    expect(searchQueryKey("srv2", buildServerQuery(draft({ q: "x", size: "lt1mb" }), "d", false, NOW))).not.toEqual(base);
    expect(searchQueryKey("srv1", buildServerQuery(draft({ q: "x", size: "lt1mb", sort: "name" }), "d", false, NOW))).not.toEqual(base);
    expect(searchQueryKey("srv1", buildServerQuery(draft({ q: "x", size: "lt1mb" }), "d", true, NOW))).not.toEqual(base);
    const withMin = searchQueryKey("srv1", { dir: "d", minBytes: 100 * 1_048_576 });
    const withMax = searchQueryKey("srv1", { dir: "d", maxBytes: 1_048_576 });
    expect(withMin).not.toEqual(withMax);
    expect(withMin).not.toEqual(searchQueryKey("srv1", { dir: "d", minBytes: 99 }));
  });
});

describe("scope encoding", () => {
  it("scopeSub=true sets scope=sub; false emits undefined (whole-root search)", () => {
    expect(paramsFromDraft(draft({ scopeSub: true })).scope).toBe("sub");
    expect(paramsFromDraft(draft({ scopeSub: false })).scope).toBeUndefined();
    expect(draftFromParams({ scope: "sub" }).scopeSub).toBe(true);
    expect(draftFromParams({}).scopeSub).toBe(false);
  });
});
