/**
 * fm-view — the inline-preview decision table (`decideInlineType`).
 *
 * This single function is the allowlist the security section of docs/files.md
 * describes. Each case below is a line of that section, tested as a unit
 * instead of argued about: the type announced comes from the BYTES; a hostile
 * FILE NAME can only ever make the answer more conservative, never less.
 */
import { describe, it, expect } from "vitest";
import { decideInlineType } from "../modules/files/preview.routes.js";
import type { VfsEntry } from "../lib/files/types.js";

const entry = (name: string, over: Partial<VfsEntry> = {}): VfsEntry => ({
  path: name,
  name,
  utf8Name: name,
  type: "file",
  virtualDir: false,
  bytes: 100,
  mtime: null,
  etag: null,
  symlink: false,
  symlinkTarget: null,
  mimeType: null,
  ...over,
});

const b = (...parts: Array<number[] | string>) => {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === "string") out.push(...[...p].map((c) => c.codePointAt(0)!));
    else out.push(...p);
  }
  return Uint8Array.from(out);
};
const pad = (head: Uint8Array, n: number) => {
  const out = new Uint8Array(n);
  out.set(head);
  return out;
};

const PNG = b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = b([0xff, 0xd8, 0xff, 0xe1]);
const PDF = b("%PDF-1.7\n%âãÏÓ\n1 0 obj\n");
const MP4 = (() => {
  const h = pad(b([0, 0, 0, 0x20], "ftyp", "isom", [0]), 32);
  return h;
})();
const WAV = pad(b("RIFF", [0, 0, 0, 0], "WAVE", "fmt "), 64);
const AVI = pad(b("RIFF", [0, 0, 0, 0], "AVI ", "LIST"), 64);
const ZIP = b("PK\x03\x04", [0x14, 0]);
const GIF = b("GIF89a", [0x01, 0x00, 0x00]);

describe("bytes win over the name", () => {
  it("a real PNG named .txt previews as image/png", () => {
    expect(decideInlineType(entry("notes.txt"), PNG).inlineType).toBe("image/png");
  });
  it("a real PNG named nothing-in particular previews as image/png", () => {
    expect(decideInlineType(entry("8f3a1c"), PNG).inlineType).toBe("image/png");
  });
  it("pdf, mp4 and wav announce their sniffed type", () => {
    expect(decideInlineType(entry("manual.pdf"), PDF).inlineType).toBe("application/pdf");
    expect(decideInlineType(entry("clip"), MP4).inlineType).toBe("video/mp4");
    expect(decideInlineType(entry("sound"), WAV).inlineType).toBe("audio/x-wav");
    expect(decideInlineType(entry("anim.gif"), GIF).inlineType).toBe("image/gif");
  });
  it("text bytes named .png do NOT preview as an image — they are text, or nothing", () => {
    const d = decideInlineType(entry("fake.png"), b("just a plain text file\n"));
    expect(d.inlineType).toBeNull(); // .png is not on the textual list: refusing is the honest answer
    expect(d.reason).toMatch(/unrecognised/);
  });
  it("a jpeg disguised as .html downloads instead of rendering", () => {
    const d = decideInlineType(entry("page.html"), JPEG);
    expect(d.inlineType).toBeNull();
    expect(d.reason).toMatch(/never rendered inline/);
  });
});

describe("never-inline families refuse whatever the bytes say", () => {
  it("html/xhtml refuse even with plain-text bytes and even with clean bytes", () => {
    for (const name of ["page.html", "PAGE.HTM", "doc.xhtml"]) {
      const d = decideInlineType(entry(name), b("<p>hello</p>\n"));
      expect(d.inlineType, name).toBeNull();
      expect(d.reason, name).toMatch(/markup|never/);
    }
  });
  it("xml refuses (XSLT/XXE class) even when it is just data", () => {
    const d = decideInlineType(entry("feed.xml"), b('<?xml version="1.0"?><a><b>1</b></a>'));
    expect(d.inlineType).toBeNull();
  });
  it("a pdf-magic file named .html still refuses — the name gate runs after a good sniff", () => {
    expect(decideInlineType(entry("invoice.html"), PDF).inlineType).toBeNull();
  });
});

describe("svg is refused unless it is verifiably a plain drawing", () => {
  const cleanSvg = b(
    '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>\n',
  );
  it("a complete, construct-free SVG passes with svgScanned", () => {
    const d = decideInlineType(entry("diagram.svg"), cleanSvg);
    expect(d.inlineType).toBe("image/svg+xml");
    expect(d.svgScanned).toBe(true);
  });
  it("a truncated SVG (no closing tag in the probe window) is refused, not trusted", () => {
    const d = decideInlineType(entry("big.svg", { bytes: 4_000_000 }), pad(cleanSvg.subarray(0, 120), 120));
    expect(d.inlineType).toBeNull();
    expect(d.reason).toMatch(/truncated|verified/);
  });
  it("a scripted SVG is refused with the reason named", () => {
    const d = decideInlineType(
      entry("logo.svg"),
      b('<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/x")</script></svg>'),
    );
    expect(d.inlineType).toBeNull();
    expect(d.reason).toMatch(/script element/);
  });
  it("a .svg that is not an SVG at all is refused", () => {
    expect(decideInlineType(entry("mislabeled.svg"), b("hello, not markup")).inlineType).toBeNull();
  });
});

describe("text family", () => {
  it("an extension on the textual list + clean utf-8 previews, announced as a SAFE text type", () => {
    expect(decideInlineType(entry("README.md"), b("# Title\nsome text\n")).inlineType).toBe("text/plain");
    expect(decideInlineType(entry("deploy.sh"), b("#!/bin/sh\necho hi\n")).inlineType).toBe("text/plain");
    expect(decideInlineType(entry("data.csv"), b("a,b\n1,2\n")).inlineType).toBe("text/csv");
    expect(decideInlineType(entry("cfg.json"), b('{"a":1}\n')).inlineType).toBe("application/json");
  });
  it("binary noise named .txt refuses (NUL bytes are not text)", () => {
    expect(decideInlineType(entry("core.txt"), b([0x7f, 0x45, 0x4c, 0x46, 0, 0])).inlineType).toBeNull();
  });
  it("an unknown extension with clean text bytes is NOT inlined — no promise about a dialect we do not know", () => {
    expect(decideInlineType(entry("weird.zzz"), b("clean but unknown extension text")).inlineType).toBeNull();
  });
});

describe("containers we will not name for the browser", () => {
  it("zip and AVI go to the download path (not on the inline allowlist)", () => {
    const z = decideInlineType(entry("bundle.zip"), ZIP);
    expect(z.inlineType).toBeNull();
    const a = decideInlineType(entry("movie.avi"), AVI);
    expect(a.inlineType).toBeNull();
    expect(a.reason).toMatch(/not previewable/);
  });
  it("an empty file previews as empty text only when its name promises text", () => {
    expect(decideInlineType(entry("empty.txt"), new Uint8Array(0)).inlineType).toBe("text/plain");
    expect(decideInlineType(entry("empty.bin"), new Uint8Array(0)).inlineType).toBeNull();
  });
});
