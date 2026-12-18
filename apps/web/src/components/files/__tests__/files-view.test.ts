import { describe, it, expect } from "vitest";
import {
  lightboxKindOf,
  entryKind,
  isDirectSrcMime,
  isTextMime,
  CATEGORY_LABEL_KEY,
} from "../media-kinds";
import { wantsThumbnail, budgetTry, budgetRelease, budgetReset, GALLERY_MAX_INFLIGHT } from "../gallery-core";
import { emptySelection, selectionOf, toggleInSelection, rangeInSelection, selectAllIn } from "../selection";
import { resources } from "../../../i18n/registry";
import type { VfsEntry } from "@/lib/files-api";

/**
 * fm-view web unit tests (gallery/lightbox/util level — no DOM here by design,
 * see vitest.config.ts: the components keep ALL decisions in these pure
 * functions/objects; the JSX is markup only).
 */

const entry = (over: Partial<VfsEntry> = {}): VfsEntry => ({
  path: "photo.png",
  name: "photo.png",
  utf8Name: "photo.png",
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

describe("media classification is built on kinds.ts, never against it", () => {
  it("png with no live mime is an image; svg is NEVER an inline image for the client", () => {
    expect(entryKind("a.png", null)).toBe("image");
    // kinds.ts marks svg previewable:false; lightboxKindOf only returns "svg"
    // for OUR OWN scanned response (mime passed explicitly), never from name.
    expect(entryKind("diagram.svg", null)).toBe("binary");
    expect(lightboxKindOf(null, "diagram.svg")).not.toBe("svg");
    expect(lightboxKindOf("image/svg+xml", "diagram.svg")).toBe("svg");
  });
  it("html is never a previewable kind whatever the mime says", () => {
    expect(lightboxKindOf("text/html", "page.html")).toBe("fallback");
    expect(lightboxKindOf("text/html", "page")).toBe("fallback");
  });
  it("pdf with a response mime renders pdf; without one it falls back by name", () => {
    expect(lightboxKindOf("application/pdf", "manual.pdf")).toBe("pdf");
    expect(lightboxKindOf(null, "manual.pdf")).toBe("pdf");
  });
  it("an unrenderable type gets the fallback card kind", () => {
    expect(lightboxKindOf(null, "backup.tar.gz")).toBe("fallback");
    expect(lightboxKindOf("application/octet-stream", "mystery.bin")).toBe("fallback");
  });
  it("every badge key the UI can print exists in all four locales", () => {
    for (const key of Object.values(CATEGORY_LABEL_KEY)) {
      for (const loc of ["en", "fr", "de", "hi"] as const) {
        expect(resources[loc], `${loc}:${key}`).toHaveProperty(key);
      }
    }
  });
});

describe("client-side blob allowlist mirrors the server", () => {
  it("accepts exactly the inline family", () => {
    expect(isDirectSrcMime("image/png")).toBe(true);
    expect(isDirectSrcMime("image/svg+xml")).toBe(true);
    expect(isDirectSrcMime("video/webm")).toBe(true);
    expect(isDirectSrcMime("application/pdf")).toBe(true);
  });
  it("refuses everything that can script or sniff", () => {
    expect(isDirectSrcMime("text/html")).toBe(false);
    expect(isDirectSrcMime("application/xhtml+xml")).toBe(false);
    expect(isDirectSrcMime("image/png;base64,PHNjcmlwdD4=")).toBe(true); // parameters allowed, type is checked pre-';'
    expect(isDirectSrcMime("application/octet-stream")).toBe(false);
    expect(isDirectSrcMime("text/plain")).toBe(false); // text goes through fetchPreviewText, not a media element
  });
  it("isTextMime matches the server's text family", () => {
    expect(isTextMime("text/plain")).toBe(true);
    expect(isTextMime("text/csv; charset=utf-8")).toBe(true);
    expect(isTextMime("application/json")).toBe(true);
    expect(isTextMime("text/html")).toBe(true); // kinds.ts + server both refuse html inline long before this gate
    expect(isTextMime("application/pdf")).toBe(false);
  });
});

describe("gallery card rules", () => {
  it("only plain image files get a preview fetch — prefixes, links, media never", () => {
    expect(wantsThumbnail(entry(), "image")).toBe(true);
    expect(wantsThumbnail(entry(), "video")).toBe(false);
    expect(wantsThumbnail(entry({ virtualDir: true, type: "dir", name: "p/", path: "p/" }), "dir")).toBe(false);
    expect(wantsThumbnail(entry({ symlink: true, symlinkTarget: "/etc/passwd" }), "image")).toBe(false);
  });
  it("the in-flight budget admits at most GALLERY_MAX_INFLIGHT previews", () => {
    budgetReset();
    let ok = 0;
    while (budgetTry()) ok++;
    expect(ok).toBe(GALLERY_MAX_INFLIGHT);
    budgetRelease();
    expect(budgetTry()).toBe(true);
    budgetRelease();
    budgetReset();
  });
});

describe("selection model (fm-ops consumes exactly this)", () => {
  const entries = ["a", "b", "c", "d"].map((p) => entry({ path: p, name: p, utf8Name: p }));
  it("emptySelection starts at zero", () => {
    expect(emptySelection().count).toBe(0);
  });
  it("toggle adds and removes; selectionOf dedupes", () => {
    let s = emptySelection();
    s = toggleInSelection(s, "a");
    s = toggleInSelection(s, "b");
    expect(s.count).toBe(2);
    expect(s.has("a")).toBe(true);
    s = toggleInSelection(s, "a");
    expect(s.has("a")).toBe(false);
    expect(selectionOf(["x", "x", "y"]).count).toBe(2);
  });
  it("shift-range selects a contiguous slice of the visible list, either direction", () => {
    const sel = rangeInSelection(emptySelection(), entries, "a", "c");
    expect(sel.paths.sort()).toEqual(["a", "b", "c"]);
    const back = rangeInSelection(emptySelection(), entries, "d", "b");
    expect(back.paths.sort()).toEqual(["b", "c", "d"]);
    // unknown anchor degrades to plain toggle, never to "select everything"
    const weird = rangeInSelection(emptySelection(), entries, "zzz", "a");
    expect(weird.paths).toEqual(["a"]);
  });
  it("select-all is exactly the visible page", () => {
    expect(selectAllIn(entries).count).toBe(4);
  });
});

describe("fm-view i18n contract", () => {
  it("every literal t(\"…\") used by the view components exists in en/de/fr/hi", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const dir = path.resolve(__dirname, "..");
    const files = ["gallery.tsx", "lightbox.tsx", "mounts-view.tsx"];
    const used = new Set<string>();
    for (const f of files) {
      const code = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of code.matchAll(/\bt\(\s*"([a-z0-9_.]+)"/g)) used.add(m[1]);
      for (const m of code.matchAll(/LABEL_KEY\[.*?\]\s*\?\?\s*"([a-z0-9_.]+)"/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(20);
    for (const k of used) {
      for (const loc of ["en", "fr", "de", "hi"] as const) {
        expect(resources[loc], `${loc}:${k}`).toHaveProperty(k);
      }
    }
  });
});
