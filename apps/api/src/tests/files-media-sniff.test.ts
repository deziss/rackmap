/**
 * fm-view — magic-byte sniffing tests (`lib/files/sniff.ts`).
 *
 * These are the tests the security argument rests on: the announced
 * `Content-Type` comes from the BYTES, and only from types we name.
 * Every case below is a claim the route makes to a browser.
 */
import { describe, it, expect } from "vitest";
import {
  sniffMediaType,
  sniffLooksTextual,
  scanSvgDocument,
  isSvgMime,
  MEDIA_SNIFF_PROBE_BYTES,
} from "../lib/files/sniff.js";

const bytes = (...parts: Array<number[] | string>) => {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === "string") out.push(...[...p].map((c) => c.codePointAt(0)!));
    else out.push(...p);
  }
  return Uint8Array.from(out);
};
const pad = (b: Uint8Array, n: number) => {
  const out = new Uint8Array(n);
  out.set(b);
  return out;
};

describe("sniffMediaType — signatures win over everything", () => {
  it("images", () => {
    expect(sniffMediaType(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffMediaType(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMediaType(pad(bytes("GIF89a", [1, 2, 3]), 16))).toBe("image/gif");
    expect(sniffMediaType(pad(bytes("GIF87a", [1, 2, 3]), 16))).toBe("image/gif");
    expect(sniffMediaType(bytes("BM", [0, 0]))).toBe("image/bmp");
    expect(sniffMediaType(bytes([0x49, 0x49, 0x2a, 0x00, 8]))).toBe("image/tiff");
    expect(sniffMediaType(bytes([0x4d, 0x4d, 0x00, 0x2a, 8]))).toBe("image/tiff");
    expect(sniffMediaType(bytes([0, 0, 1, 0, 1]))).toBe("image/x-icon");
  });

  it("a GIF header cut short is not a GIF", () => {
    // 87a/89a both carry '8' then '7'/'9' then 'a': a truncated probe must not
    // guess, or a random file would be announced as a gif.
    expect(sniffMediaType(bytes("GIF89a"))).toBe("image/gif");
    expect(sniffMediaType(bytes("GIF8"))).toBeNull();
    expect(sniffMediaType(bytes("GIFx9a"))).toBeNull();
  });

  it("audio family", () => {
    expect(sniffMediaType(bytes("ID3\x04", [0, 0]))).toBe("audio/mpeg");
    expect(sniffMediaType(bytes("ID3\xff", [0, 0]))).toBeNull(); // malformed ID3 version byte
    expect(sniffMediaType(bytes([0xff, 0xfb, 0x10, 0x00]))).toBe("audio/mpeg"); // frame sync
    expect(sniffMediaType(bytes([0xff, 0xe0, 0x00, 0x00]))).toBeNull(); // sync but layer/version = 0
    expect(sniffMediaType(bytes("OggS", [0, 0]))).toBe("audio/ogg");
    expect(sniffMediaType(bytes("fLaC", [0, 0]))).toBe("audio/flac");
    expect(sniffMediaType(bytes([0xff, 0xf1, 0x00]))).toBe("audio/aac");
    expect(sniffMediaType(pad(bytes("RIFF", [0, 0, 0, 0], "WAVE", [0]), 32))).toBe("audio/x-wav");
    expect(sniffMediaType(pad(bytes("FORM", [0, 0, 0, 0], "AIFF", [0]), 32))).toBe("audio/x-aiff");
    expect(sniffMediaType(pad(bytes("FORM", [0, 0, 0, 0], "AIFC", [0]), 32))).toBe("audio/x-aiff");
  });

  it("RIFF that is AVI refuses to be named rather than guessing a stream type", () => {
    expect(sniffMediaType(pad(bytes("RIFF", [0, 0, 0, 0], "AVI ", [0]), 32))).toBe("application/octet-stream");
  });

  it("ISO BMFF brands go to their own type, never to a neighbouring one", () => {
    const ftyp = (brand: string) => pad(bytes([0, 0, 0, 0x20], "ftyp", brand, [0, 0]), 32);
    expect(sniffMediaType(ftyp("isom"))).toBe("video/mp4");
    expect(sniffMediaType(ftyp("mp42"))).toBe("video/mp4");
    expect(sniffMediaType(ftyp("M4V "))).toBe("video/mp4");
    expect(sniffMediaType(ftyp("qt  "))).toBe("video/quicktime");
    expect(sniffMediaType(ftyp("M4A "))).toBe("audio/mp4");
    expect(sniffMediaType(ftyp("avif"))).toBe("image/avif");
    expect(sniffMediaType(ftyp("heic"))).toBe("image/heif");
    // an unknown brand is not claimed at all — no announced type
    expect(sniffMediaType(ftyp("bogus1"))).toBeNull();
  });

  it("PDF header is allowed within the first 1024 bytes (RFC 8118) but not beyond", () => {
    expect(sniffMediaType(bytes("%PDF-1.7\n", "%âãÏÓ\n", "1 0 obj"))).toBe("application/pdf");
    const withJunk = pad(bytes("%PDF-1.4"), 900);
    expect(sniffMediaType(withJunk)).toBe("application/pdf"); // header at 0, rest padded with 0x00
    expect(sniffMediaType(bytes([0x00, 0x00], "%PDF-1.4"))).toBeNull(); // binary junk before it
    const far = new Uint8Array(2000);
    far.set(bytes("%PDF-"), 1500);
    expect(sniffMediaType(far)).toBeNull(); // outside the 1024-byte window
  });

  it("archives and containers are named but are not previewable types", () => {
    expect(sniffMediaType(bytes("PK\x03\x04", [0]))).toBe("application/zip");
    expect(sniffMediaType(bytes([0x1f, 0x8b, 8]))).toBe("application/gzip");
    const tar = pad(bytes([0]), 300);
    tar.set(bytes("ustar"), 257);
    expect(sniffMediaType(tar)).toBe("application/x-tar");
    expect(sniffMediaType(bytes([0x28, 0xb5, 0x2f, 0xfd]))).toBe("application/x-zstd");
  });

  it("empty and unrecognised input name nothing", () => {
    expect(sniffMediaType(new Uint8Array(0))).toBeNull();
    expect(sniffMediaType(bytes("hello world, just text"))).toBeNull();
    expect(MEDIA_SNIFF_PROBE_BYTES).toBe(8192);
  });

  it("an announced type is never html or svg — the bytes cannot produce one here", () => {
    // The route's allowlist is the second gate; this is the first: sniffing
    // must not be able to emit a scripting type in the first place.
    const samples = [
      bytes("<script>alert(1)</script>"),
      bytes("<svg xmlns=\"http://www.w3.org/2000/svg\"><script/></svg>"),
      bytes("<!DOCTYPE html><html><body>hi"),
      bytes([0x3c, 0x3f, 0x78, 0x6d, 0x6c, 0x20]),
    ];
    for (const s of samples) {
      const m = sniffMediaType(s);
      expect(m === null || (!m.includes("html") && m !== "image/svg+xml" && !m.includes("xml"))).toBe(true);
    }
  });
});

describe("sniffLooksTextual", () => {
  it("accepts utf-8 text, including accented and CJK content", () => {
    expect(sniffLooksTextual(Uint8Array.from(Buffer.from("héllo — 世界\n\tline\r\n", "utf8")))).toBe(true);
    expect(sniffLooksTextual(new Uint8Array(0))).toBe(true); // empty previews as empty text
  });
  it("refuses NUL, escape and control noise", () => {
    expect(sniffLooksTextual(Uint8Array.from(Buffer.from("ok\u0000hidden", "utf8")))).toBe(false);
    expect(sniffLooksTextual(Uint8Array.from(Buffer.from("term\u001b[31mred", "utf8")))).toBe(false);
    expect(sniffLooksTextual(Uint8Array.from(Buffer.from("bell\u0007", "utf8")))).toBe(false);
  });
  it("refuses bytes that are not valid UTF-8 (no mojibake in a <pre>)", () => {
    expect(sniffLooksTextual(Uint8Array.from([0x74, 0x65, 0x78, 0x74, 0xff, 0xfe]))).toBe(false);
  });
  it("decides from the first 512 bytes only", () => {
    const head = new Uint8Array(600).fill(0x20); // spaces: legitimately textual
    head.set(Buffer.from("text", "utf8"));
    head[550] = 0; // NUL beyond the control-window does not matter
    expect(sniffLooksTextual(head)).toBe(true);
    head[10] = 0;
    expect(sniffLooksTextual(head)).toBe(false);
  });
});

describe("scanSvgDocument", () => {
  it("passes a plain drawing", () => {
    const doc =
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="0" y="0" width="10" height="10" fill="#abc000"/></svg>';
    expect(scanSvgDocument(doc)).toEqual({ clean: true, reasons: [] });
  });
  it("refuses every scripting or fetching construct, with a reason each", () => {
    const cases: Array<[string, string]> = [
      ['<svg><script>fetch("/api")</script></svg>', "script element"],
      ['<svg><rect onload="evil()"/></svg>', "inline event handler"],
      ['<svg><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>', "foreignObject"],
      ['<svg><iframe src="https://evil"/></svg>', "nested browsing context"],
      ['<!DOCTYPE svg [<!ENTITY x "y">]><svg/>', "DTD (entity risk)"],
      ['<svg><a href="javascript:evil()"><text>x</text></a></svg>', "javascript: url"],
      ['<svg><image xlink:href="https://evil/x.png"/></svg>', "remote reference"],
      ['<svg><style>rect{fill:url(http://evil/x.svg#a)}</style></svg>', "remote resource"],
    ];
    for (const [doc, reason] of cases) {
      const scan = scanSvgDocument(doc);
      expect(scan.clean, doc).toBe(false);
      expect(scan.reasons, doc).toContain(reason);
    }
  });
  it("collects multiple reasons instead of stopping at the first", () => {
    const scan = scanSvgDocument('<svg><script>x</script><foreignObject/><rect onload="e()"/></svg>');
    expect(scan.reasons.length).toBeGreaterThanOrEqual(3);
  });
  it("isSvgMime tolerates parameters", () => {
    expect(isSvgMime("image/svg+xml")).toBe(true);
    expect(isSvgMime("image/svg+xml; charset=utf-8")).toBe(true);
    expect(isSvgMime("image/png")).toBe(false);
    expect(isSvgMime(null)).toBe(false);
  });
});
