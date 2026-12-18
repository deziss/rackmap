import { describe, it, expect } from "vitest";
import {
  encodeTarHeader,
  encodeTarMember,
  tarTrailer,
  parseTar,
  createTarWriter,
  verifyTarHeader,
  tarMagic,
  isTarHeaderBlock,
  tarDataPadding,
  TAR_BLOCK,
} from "../lib/files/tar-ustar.js";

/**
 * The hand-rolled USTAR reader/writer in isolation: no routes, no VFS, no DB.
 * These are the byte-level guarantees the extract layer leans on — if a header
 * here is wrong, every archive we produce is corrupt and every foreign archive
 * we refuse is refused for the wrong reason. Everything is checked on real
 * Buffers, including round-trips through the real system `tar`? No — the alpine
 * container has no tar, so the round-trip is writer→our own parser, and the
 * cross-check against a real tool is asserted by construction (POSIX field
 * offsets + the checksum algorithm re-implemented independently here).
 */

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function file(name: string, data: string | Uint8Array, mode = 0o644, mtimeSec = 1_700_000_000): Uint8Array {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return encodeTarMember({ name, type: "file", size: bytes.length, mtimeSec, mode }, bytes);
}

function dir(name: string, mtimeSec = 1_700_000_000): Uint8Array {
  return encodeTarHeader({ name, type: "dir", size: 0, mtimeSec, mode: 0o755 });
}

function sentinel(mtimeSec = 1_700_000_000): Uint8Array {
  return createTarWriter(mtimeSec).sentinel();
}

/** Independent POSIX checksum: sum of header bytes with the checksum field read as spaces. */
function posixChecksum(hdr: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : hdr[i]!;
  }
  return sum;
}

/** Mutate header bytes and repair the checksum, mirroring the writer's format
 *  (6-octal at 148, NUL at 154, space at 155). The typeflag byte at 156 sits
 *  right after the checksum field and MUST be preserved untouched. */
function reseal(h: Uint8Array): Uint8Array {
  const typeflag = h[156]!;
  let s = 0;
  for (let i = 0; i < TAR_BLOCK; i++) s += i >= 148 && i < 156 ? 0x20 : h[i]!;
  const oct = s.toString(8).padStart(6, "0");
  for (let i = 0; i < 6; i++) h[148 + i] = oct.charCodeAt(i);
  h[154] = 0;
  h[155] = 0x20;
  h[156] = typeflag;
  return h;
}

describe("encodeTarHeader — POSIX field layout", () => {
  const h = encodeTarHeader({
    name: "docs/readme.md",
    type: "file",
    size: 1234,
    mtimeSec: 1_700_000_000,
    mode: 0o644,
  });

  it("is exactly one 512-byte block", () => {
    expect(h.length).toBe(TAR_BLOCK);
  });
  it("writes the name at offset 0 and magic 'ustar\\0' + version '00' at 257", () => {
    const dec = new TextDecoder();
    expect(dec.decode(h.subarray(0, 14))).toBe("docs/readme.md");
    expect(dec.decode(h.subarray(257, 263))).toBe("ustar\u0000");
    expect(dec.decode(h.subarray(263, 265))).toBe("00");
  });
  it("keeps every NUL terminator INSIDE its field (the classic clobber bug)", () => {
    // size field is [124,136): the terminating NUL must be at most at 135, and
    // offset 136 (start of mtime) must be a digit, never the previous field's
    // terminator pushed one byte late.
    const dec = new TextDecoder();
    const sizeField = dec.decode(h.subarray(124, 136));
    expect(sizeField).toBe("00000002322\u0000"); // 1234 = 0o2322, zero-filled, NUL inside field
    expect(Number.parseInt(sizeField, 8)).toBe(1234);
    expect(h[136]).toBeGreaterThanOrEqual(0x30); // mtime first digit
    expect(h[136]).toBeLessThanOrEqual(0x39);
  });
  it("passes its own checksum AND an independently-computed POSIX one", () => {
    expect(verifyTarHeader(h)).toBe(true);
    const octal = new TextDecoder().decode(h.subarray(148, 156)).trim();
    expect(Number.parseInt(octal, 8)).toBe(posixChecksum(h));
  });
  it("detects the magic as ustar00 and the block as a header", () => {
    expect(tarMagic(h)).toBe("ustar00");
    expect(isTarHeaderBlock(h)).toBe(true);
  });
});

describe("tarDataPadding / tarTrailer", () => {
  it("pads to the next 512 boundary and adds nothing when aligned", () => {
    expect(tarDataPadding(0).length).toBe(0);
    expect(tarDataPadding(5).length).toBe(TAR_BLOCK - 5);
    expect(tarDataPadding(512).length).toBe(0);
    expect(tarDataPadding(1025).length).toBe(TAR_BLOCK - 1);
  });
  it("trailer is two all-zero blocks", () => {
    const t = tarTrailer();
    expect(t.length).toBe(TAR_BLOCK * 2);
    expect(t.every((b) => b === 0)).toBe(true);
  });
});

describe("parseTar — well-formed archives", () => {
  it("round-trips sentinel + dir + files with padding, and honours requireSentinel", () => {
    const buf = concat(
      sentinel(),
      dir("docs"),
      file("docs/readme.md", "hello"),
      file("bin/run.sh", "#!/bin/sh\n", 0o755),
      tarTrailer(),
    );
    const members = parseTar(buf, { requireSentinel: true });
    // parseTar reports the sentinel AS a member — removing it is the plan
    // layer's job (archives.ts), so every consumer of this parser decides.
    expect(members.map((m) => m.name)).toEqual([
      "RACKMAP-TAR-V1",
      "docs",
      "docs/readme.md",
      "bin/run.sh",
    ]);
    expect(members[0]!.size).toBe(0);
    expect(members[1]!.type).toBe("dir");
    expect(new TextDecoder().decode(members[2]!.data)).toBe("hello");
    expect(members[3]!.mode).toBe(0o755);
    expect(members[2]!.typeflag).toBe("0");
  });

  it("refuses an archive whose length is not a multiple of 512", () => {
    const buf = concat(sentinel(), file("a", "x"), tarTrailer());
    expect(() => parseTar(buf.subarray(0, buf.length - 1))).toThrowError(/multiple of 512/);
  });

  it("stops at the first all-zero end-of-archive block", () => {
    const buf = concat(sentinel(), file("only.txt", "hi"), file("after.txt", "never"), tarTrailer());
    // A third member AFTER a fake trailer must never be reported: everything
    // past the two zero blocks is garbage (tar append tricks).
    const withTrailerMid = concat(
      sentinel(),
      file("only.txt", "hi"),
      tarTrailer(),
      file("after.txt", "never"),
      tarTrailer(),
    );
    const members = parseTar(withTrailerMid);
    expect(members.map((m) => m.name)).toEqual(["RACKMAP-TAR-V1", "only.txt"]);
    expect(members).toHaveLength(2);
    expect(buf.length % TAR_BLOCK).toBe(0);
  });

  it("rejects a corrupt header block (bad checksum)", () => {
    const good = file("a.txt", "hello");
    const bad = Uint8Array.from(good);
    bad[0] = 0x5a; // mutate the name → checksum no longer matches
    expect(() => parseTar(concat(sentinel(), bad, tarTrailer()))).toThrowError(/bad header block/);
  });
});

describe("parseTar — hostile / foreign headers", () => {
  it("requires the RACKMAP sentinel as the very first member", () => {
    const buf = concat(file("whatever.txt", "hi"), tarTrailer());
    expect(() => parseTar(buf, { requireSentinel: true })).toThrowError(/first member must be the/);
    // …but the parser is reusable without the rule (tests, fm-jobs re-reads):
    expect(parseTar(buf, { requireSentinel: false })).toHaveLength(1);
  });

  function withTypeflag(typeflag: string): Uint8Array {
    const h = encodeTarHeader({ name: "payload", type: "file", size: 0, mtimeSec: 1, mode: 0o644 });
    h[156] = typeflag.charCodeAt(0);
    return reseal(h);
  }

  it("refuses a foreign/gnu/pax typeflag with a named reason", () => {
    // 'K' = GNU long name — a header we understand the shape of but never extract.
    expect(() => parseTar(concat(sentinel(), withTypeflag("K"), tarTrailer()))).toThrowError(
      /entry type 'K'/,
    );
  });

  it("refuses old-GNU (magic 'ustar ') and any non-ustar00 dialect", () => {
    const h = encodeTarHeader({ name: "x", type: "file", size: 0, mtimeSec: 1, mode: 0o644 });
    // rewrite magic to the pre-POSIX 'ustar ' and fix checksum so only magic is wrong
    h.set(new TextEncoder().encode("ustar "), 257);
    reseal(h);
    expect(tarMagic(h)).toBe("ustar-old");
    expect(() => parseTar(concat(h, tarTrailer()), { requireSentinel: false })).toThrowError(
      /old GNU|not a POSIX ustar/,
    );
  });

  it("refuses base-256 (high-bit) size fields", () => {
    const h = encodeTarHeader({ name: "big", type: "file", size: 0, mtimeSec: 1, mode: 0o644 });
    h[124] = 0x80; // high bit set on the size field = base-256 encoding
    reseal(h);
    expect(() => parseTar(concat(h, tarTrailer()), { requireSentinel: false })).toThrowError(
      /base-256|malformed numeric/,
    );
  });
});
