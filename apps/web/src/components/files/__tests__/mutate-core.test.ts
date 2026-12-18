import { describe, it, expect } from "vitest";
import {
  summarizeSelection,
  deleteNeedsRecursive,
  joinPath,
  pasteDestinations,
  clipboardUsable,
  summarizeResults,
  typedConfirmOk,
  planUpload,
  guessArchiveFormat,
  defaultArchiveName,
  defaultExtractDir,
} from "../mutate-core";
import type { VfsEntry } from "@/lib/files-api";

/**
 * fm-ops web logic (node-env by design — see vitest.config.ts and
 * files-view.test.ts): the dialogs are markup; every decision they render
 * lives in mutate-core and is pinned here.
 */

const entry = (over: Partial<VfsEntry> = {}): VfsEntry => ({
  path: "a.txt",
  name: "a.txt",
  utf8Name: "a.txt",
  type: "file",
  virtualDir: false,
  bytes: 10,
  mtime: null,
  etag: null,
  symlink: false,
  symlinkTarget: null,
  mimeType: null,
  ...over,
});
const byId = (list: VfsEntry[]) => new Map(list.map((e) => [e.path, e]));

describe("summarizeSelection", () => {
  it("sums known sizes for files only", () => {
    const rows = [entry({ path: "x", bytes: 100 }), entry({ path: "y", bytes: 220 })];
    const s = summarizeSelection(["x", "y"], byId(rows));
    expect(s).toMatchObject({ count: 2, files: 2, dirs: 0, bytes: 320, unknownSize: false });
  });
  it("a directory in scope blanks the byte total instead of lying", () => {
    const rows = [entry({ path: "x", bytes: 100 }), entry({ path: "big", type: "dir", bytes: null })];
    const s = summarizeSelection(["x", "big"], byId(rows));
    expect(s.bytes).toBeNull();
    expect(s.dirs).toBe(1);
    expect(deleteNeedsRecursive(["x", "big"], byId(rows))).toBe(true);
    expect(deleteNeedsRecursive(["x"], byId(rows))).toBe(false);
  });
  it("links count but never price themselves; stale paths still count", () => {
    const rows = [entry({ path: "l", symlink: true })];
    const s = summarizeSelection(["l", "gone"], byId(rows));
    expect(s.count).toBe(2);
    expect(s.links).toBe(1);
    // 'gone' contributes no file/dir/byte — count is paths.length by contract.
    expect(s.files).toBe(1);
  });
});

describe("paste destinations", () => {
  it("joins names onto the target dir and marks collisions", () => {
    const ex = new Set(["docs/readme.md"]);
    const t = pasteDestinations({ paths: ["deep/nested/readme.md", "a.txt"] }, "docs", ex);
    expect(t).toEqual([
      { from: "deep/nested/readme.md", to: "docs/readme.md", clash: true },
      { from: "a.txt", to: "docs/a.txt", clash: false },
    ]);
  });
  it("root dir joins bare; a trailing slash in the target is the same folder", () => {
    expect(pasteDestinations({ paths: ["x.txt"] }, "", new Set())[0]!.to).toBe("x.txt");
    expect(pasteDestinations({ paths: ["x.txt"] }, "docs/", new Set())[0]!.to).toBe("docs/x.txt");
  });
  it("joinPath keeps the root clean", () => {
    expect(joinPath("", "a")).toBe("a");
    expect(joinPath("d/e", "a")).toBe("d/e/a");
  });
});

describe("clipboard rules", () => {
  it("usable only for the same non-empty root", () => {
    const cb = { mode: "cut" as const, rootSlug: "r1", paths: ["a"] };
    expect(clipboardUsable(cb, "r1")).toBe(true);
    expect(clipboardUsable(cb, "r2")).toBe(false);
    expect(clipboardUsable({ ...cb, paths: [] }, "r1")).toBe(false);
    expect(clipboardUsable(null, "r1")).toBe(false);
  });
});

describe("result summaries", () => {
  it("counts ok/failed/atomic-false/partial independently", () => {
    const s = summarizeResults([
      { op: "move", ok: true, path: "a" },
      { op: "move", ok: true, path: "b", atomic: false },
      { op: "move", ok: true, path: "c", partial: true },
      { op: "move", ok: false, path: "d", error: { code: "X", message: "m" } },
    ]);
    expect(s).toEqual({ ok: 3, failed: 1, nonAtomic: 1, partial: 1, total: 4 });
  });
});

describe("typed confirm", () => {
  it("matches exactly, ignoring surrounding whitespace only", () => {
    expect(typedConfirmOk("delete", "delete")).toBe(true);
    expect(typedConfirmOk("  delete  ", "delete")).toBe(true);
    expect(typedConfirmOk("Delete", "delete")).toBe(false);
    expect(typedConfirmOk("del", "delete")).toBe(false);
    expect(typedConfirmOk("", "delete")).toBe(false);
    expect(typedConfirmOk(" ", "delete")).toBe(false);
  });
});

describe("planUpload mirrors the server rules", () => {
  const MB = 1024 * 1024;
  it("refuses empty names and percent escapes — two hex digits, like the server", () => {
    const p = planUpload(
      [{ name: "", size: 1 }, { name: "evil%2fname", size: 1 }, { name: "ok .txt", size: 1 }],
      10 * MB,
    );
    expect(p[0]).toMatchObject({ accept: false, reason: "empty_name" });
    expect(p[1]).toMatchObject({ accept: false, reason: "empty_name" });
    expect(p[2]!.accept).toBe(true); // spaces are legal; the server agrees
  });
  it("a lone percent sign is not an escape, so it uploads", () => {
    // KEEP-IN-STEP: safeUploadName only refuses %xx, so "100%.bin" is legal.
    expect(planUpload([{ name: "100%.bin", size: 1 }], 10 * MB)[0]!.accept).toBe(true);
    expect(planUpload([{ name: "100%41.bin", size: 1 }], 10 * MB)[0]!.accept).toBe(false);
  });
  it("fake browser paths accept by their leaf", () => {
    expect(planUpload([{ name: "C:\\fakepath\\photo.jpg", size: 5 }], 10 * MB)[0]!.accept).toBe(true);
  });
  it("splits per-file vs running-total refusals", () => {
    const files = [{ name: "a", size: 6 * MB }, { name: "b", size: 6 * MB }, { name: "c", size: 20 * MB }];
    const p = planUpload(files, 10 * MB);
    expect(p[0]!.accept).toBe(true);
    expect(p[1]!.reason).toBe("total_exceeded");
    expect(p[2]!.reason).toBe("too_large");
  });
});

describe("archive defaults follow the server's naming rules", () => {
  it("format guess matches formatFromName(dest) ?? tar.gz", () => {
    expect(guessArchiveFormat("x.TGZ")).toBe("tar.gz");
    expect(guessArchiveFormat("x.tar.zst")).toBe("tar.zst");
    expect(guessArchiveFormat("x.zip")).toBe("zip");
    expect(guessArchiveFormat("x.TAR")).toBe("tar");
    expect(guessArchiveFormat("no-extension")).toBe("tar.gz");
  });
  it("single selection names the archive after the entry, else after the cwd", () => {
    expect(defaultArchiveName(["logs/app.log"], "")).toBe("app.log.tar.gz");
    expect(defaultArchiveName(["a", "b"], "backups")).toBe("backups.tar.gz");
    expect(defaultArchiveName(["a", "b"], "")).toBe("archive.tar.gz");
  });
  it("extract dir strips the compound suffix once, beside the archive", () => {
    expect(defaultExtractDir("dump.tar.gz")).toBe("dump.tar");
    expect(defaultExtractDir("dump.tgz")).toBe("dump");
    expect(defaultExtractDir("pkg.zip")).toBe("pkg");
    expect(defaultExtractDir("a/b/thing.tar.zst")).toBe("thing.tar");
  });
});
