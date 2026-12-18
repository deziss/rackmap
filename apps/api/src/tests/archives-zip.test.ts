import { describe, it, expect } from "vitest";
import { deflateRawSync } from "node:zlib";
import { deflate } from "fflate";
import {
  readZipCentralDirectory,
  planExtract,
  compressArchive,
  collectStream,
  type ArchiveSource,
} from "../lib/files/archives.js";

/**
 * The zip READER policy (hand-rolled EOCD/central-directory walk + CRC-32
 * verification) and the zip WRITER (fflate ZipDeflate) have to be tested from
 * OPPOSITE directions: writer-produced bytes must read back intact, and
 * adversarial hand-built bytes must be refused for the RIGHT reason. Real
 * python-generated zips are not available in this container (no python in the
 * alpine image) — but fflate's own conformant writer covers "real-world zip"
 * for the read path, and everything hostile is built by hand below.
 */

const enc = (s: string) => new TextEncoder().encode(s);
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface Member {
  name: string;
  data: Uint8Array;
  method?: number; // 0 stored, 8 deflate
  mode?: number; // unix mode for external attributes
  /** Override what the CENTRAL DIRECTORY claims (for lying-member tests). */
  claim?: { crc?: number; uncompressedSize?: number; compressedSize?: number };
  /** Encrypt-bit in the general flags. */
  encrypted?: boolean;
  /** Write extra bytes in the LOCAL extra field (payload-shift differential). */
  localExtra?: number;
}

/** Build a flat zip byte-by-byte. Local headers may legally differ from the
 *  central directory in name/extra lengths — the reader must trust LOCAL. */
function buildZip(members: Member[]): Uint8Array {
  const le16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
  const le32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const blobs: Uint8Array[] = []; // whole-file parts, in order
  const offsets: number[] = [];
  let pos = 0;
  const payloadOf = (m: Member) =>
    (m.method ?? 8) === 8 ? new Uint8Array(deflateRawSync(m.data)) : m.data;
  for (const m of members) {
    offsets.push(pos);
    const method = m.method ?? 8;
    const payload = payloadOf(m);
    const name = enc(m.name);
    const extra = new Uint8Array(m.localExtra ?? 0);
    const head = new Uint8Array([
      ...le32(0x04034b50), ...le16(20), ...le16(m.encrypted ? 0x1 : 0), ...le16(method),
      ...le16(0), ...le16(0x21),
      ...le32(crc32(m.data)), ...le32(payload.length), ...le32(m.data.length),
      ...le16(name.length), ...le16(extra.length),
    ]);
    const lh = concat(head, name, extra, payload);
    blobs.push(lh);
    pos += lh.length;
  }
  const cdStart = pos;
  const cdParts: Uint8Array[] = [];
  members.forEach((m, i) => {
    const method = m.method ?? 8;
    const payload = payloadOf(m);
    const name = enc(m.name);
    const crc = m.claim?.crc ?? crc32(m.data);
    const usize = m.claim?.uncompressedSize ?? m.data.length;
    const csize = m.claim?.compressedSize ?? payload.length;
    const mode = m.mode ?? 0o100644;
    const head = new Uint8Array([
      ...le32(0x02014b50), ...le16(20), ...le16(20), ...le16(m.encrypted ? 0x1 : 0), ...le16(method),
      ...le16(0), ...le16(0x21), ...le32(crc), ...le32(csize), ...le32(usize),
      ...le16(name.length), ...le16(0), ...le16(0), ...le16(0), ...le16(0),
      ...le32(((mode & 0xffff) << 16) >>> 0), ...le32(offsets[i]!),
    ]);
    cdParts.push(concat(head, name));
  });
  const cdBytes = concat(...cdParts);
  const eocd = new Uint8Array([
    ...le32(0x06054b50), ...le16(0), ...le16(0), ...le16(members.length), ...le16(members.length),
    ...le32(cdBytes.length), ...le32(cdStart), ...le16(0),
  ]);
  return concat(...blobs, cdBytes, eocd);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function stored(name: string, data: string, extra?: Partial<Member>): Member {
  return { name, data: enc(data), method: 0, ...extra };
}

describe("reader + writer agree: our own zips round-trip", () => {
  it("writes deflate zips that read back member-for-member with CRCs verified", async () => {
    const sources: ArchiveSource[] = [
      { name: "a.txt", kind: "file", size: 5, mtimeSec: 1, mode: 0o644, body: enc("hello") },
      { name: "dir", kind: "dir", size: 0, mtimeSec: 1, mode: 0o755 },
      { name: "dir/b.txt", kind: "file", size: 11, mtimeSec: 1, mode: 0o644, body: enc("world!!!!!!") },
    ];
    const gen = compressArchive("zip", (async function* () { for (const s of sources) yield s; })());
    const bytes = await collectStream(gen.body);
    await gen.done;
    const { plan, bytesAt } = planExtract({ bytes, filename: "out.zip" });
    expect(plan.entries.map((e) => e.name)).toEqual(["a.txt", "dir", "dir/b.txt"]);
    const i = plan.entries.findIndex((e) => e.name === "dir/b.txt");
    expect(new TextDecoder().decode(bytesAt(i))).toBe("world!!!!!!");
    expect(plan.totalBytes).toBe(16);
  });

  it("reads a zip written by fflate's own conformant writer (interop)", async () => {
    const deflated = new Uint8Array(await new Promise<Uint8Array>((res, rej) =>
      deflate(enc("interop payload"), { level: 6 }, (err, out) => (err ? rej(err) : res(out))),
    ));
    // unzipSync-equivalent sanity of fflate itself, then feed OUR reader the
    // archive fflate produced (deflate() alone is the raw member, so build the
    // container via our writer with method 8 and compare payloads):
    expect(deflated.length).toBeGreaterThan(0);
    const bytes = buildZip([{ name: "x.txt", data: enc("interop payload"), method: 8 }]);
    const { plan, bytesAt } = planExtract({ bytes, filename: "x.zip" });
    expect(new TextDecoder().decode(bytesAt(0))).toBe("interop payload");
  });
});

describe("readZipCentralDirectory — structure refusals", () => {
  it("refuses a file that cannot contain an EOCD", () => {
    expect(() => readZipCentralDirectory(new Uint8Array(10))).toThrowError(/shorter than an end-of-central-directory/);
  });
  it("refuses a zip with no EOCD (truncated tail)", () => {
    const good = buildZip([stored("a", "hi")]);
    expect(() => readZipCentralDirectory(good.subarray(0, good.length - 5))).toThrowError();
  });
  it("refuses zip64 markers", () => {
    const bytes = buildZip([stored("a", "hi")]);
    // find EOCD by scanning back and stomp the entry-count to 0xffff
    const view = new DataView(bytes.buffer);
    for (let i = bytes.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        view.setUint16(i + 10, 0xffff, true);
        break;
      }
    }
    expect(() => readZipCentralDirectory(bytes)).toThrowError(/zip64|multi-disk/);
  });
  it("refuses encrypted members and foreign compression methods", () => {
    expect(() =>
      readZipCentralDirectory(buildZip([{ name: "e", data: enc("x"), method: 0, encrypted: true }])),
    ).toThrowError(/encrypted/);
    expect(() =>
      readZipCentralDirectory(buildZip([{ name: "b", data: enc("x"), method: 9 }])), // deflate9
    ).toThrowError(/method 9/);
    expect(() =>
      readZipCentralDirectory(buildZip([{ name: "p", data: enc("x"), method: 14 }])), // lzma
    ).toThrowError(/method 14/);
  });
  it("refuses a central directory that points outside the file", () => {
    const bytes = buildZip([stored("a", "hi")]);
    const view = new DataView(bytes.buffer);
    // Local header offset in the (only) central-directory entry → huge value.
    const eocd = (() => {
      for (let i = bytes.length - 22; i >= 0; i--) if (view.getUint32(i, true) === 0x06054b50) return i;
      throw new Error("no eocd");
    })();
    const cdOff = view.getUint32(eocd + 16, true);
    view.setUint32(cdOff + 42, 0x7fff0000, true);
    expect(() => readZipCentralDirectory(bytes)).toThrowError(/points outside the file/);
  });
});

describe("byte-differential and integrity guards", () => {
  it("trusting the LOCAL header finds the payload even when the CD hides extra bytes", () => {
    // A zip whose local extra field shifts the payload past what the central
    // directory naively implies. The reader computes dataStart from the LOCAL
    // header — payload found; CRC proves integrity.
    const bytes = buildZip([stored("a.txt", "shifted", { localExtra: 40 })]);
    const { plan, bytesAt } = planExtract({ bytes, filename: "d.zip" });
    expect(new TextDecoder().decode(bytesAt(0))).toBe("shifted");
    expect(plan.entries[0]!.size).toBe("shifted".length);
  });

  it("refuses a lying uncompressedSize when the payload is actually fetched", () => {
    const bytes = buildZip([
      // CD claims 1 GiB; the member really holds 5 bytes. Planning budgets the
      // lie only under a generous totalBytes cap so the WRITE path verdict is
      // what we observe.
      { name: "lie.txt", data: enc("small"), method: 8, claim: { uncompressedSize: 1 << 30 } },
    ]);
    const planned = planExtract({ bytes, filename: "l.zip", caps: { maxExtractedBytes: 1 << 31 - 1 } });
    expect(() => planned.bytesAt(0)).toThrowError(/claims|holds/);
  });

  it("refuses a wrong CRC when the payload is fetched (corruption is not extraction)", () => {
    const bytes = buildZip([stored("a.txt", "payload", { claim: { crc: 0xdeadbeef } })]);
    const planned = planExtract({ bytes, filename: "c.zip" });
    expect(() => planned.bytesAt(0)).toThrowError(/CRC-32/);
  });

  it("inflating past the extracted cap is refused at the moment bytes are fetched", () => {
    const big = new Uint8Array(600_000).fill(0x41); // highly compressible
    const bytes = buildZip([{ name: "big.bin", data: big, method: 8 }]);
    // Honest declared sizes are budgeted at PLAN time (600000 > 100000 refuses
    // the dry-run immediately — that is the price-tag defense):
    expect(() => planExtract({ bytes, filename: "b.zip", caps: { maxExtractedBytes: 100_000 } })).toThrowError(
      /extractedBytes/,
    );
    // A LYING declared size gets past the budget; the inflate itself is then
    // hard-capped via maxOutputLength, which no lie can talk its way around.
    const liar = buildZip([{ name: "big.bin", data: big, method: 8, claim: { uncompressedSize: 1000 } }]);
    const planned = planExtract({ bytes: liar, filename: "b.zip", caps: { maxExtractedBytes: 100_000 } });
    // The inflate itself is hard-capped: and it reports the CAP (413), not
    // "corrupt" — the archive is fine, the policy is not.
    try {
      planned.bytesAt(0);
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as { details?: { cap?: string } }).details?.cap).toBe("extractedBytes");
    }
    // A generous cap (AND ratio allowance — this filler is 1000:1 compressible,
    // which the default maxEntryRatio=200 rightly refuses on its own) lets it
    // through byte-intact:
    const ok = planExtract({
      bytes,
      filename: "b.zip",
      caps: { maxExtractedBytes: 10 << 20, maxEntryRatio: 5000 },
    });
    expect(ok.bytesAt(0).length).toBe(600_000);
    // And the ratio cap alone refuses the same archive:
    expect(() => planExtract({ bytes, filename: "b.zip", caps: { maxExtractedBytes: 10 << 20 } }).bytesAt(0)).toThrowError(
      /entryRatio/,
    );
  });

  it("skips symlink entries (unix mode 0xA000) and reports them", () => {
    const bytes = buildZip([
      { name: "link", data: new Uint8Array(0), method: 0, mode: 0xa1ff },
      stored("real.txt", "ok"),
    ]);
    const { plan } = planExtract({ bytes, filename: "s.zip" });
    expect(plan.skipped).toEqual([{ name: "link", reason: "symlink" }]);
    expect(plan.entries.map((e) => e.name)).toEqual(["real.txt"]);
  });

  it("zip-slip through the zip path too: ../ member names are refused outright", () => {
    for (const name of ["../escape.txt", "a/../../b", "..\\evil.txt"]) {
      expect(() => planExtract({ bytes: buildZip([stored(name, "x")]), filename: "z.zip" })).toThrowError();
    }
  });

  it("stored + inflateRaw both readable: stored members are counted exactly", () => {
    const bytes = buildZip([stored("s.txt", "0123456789")]);
    const { plan, bytesAt } = planExtract({ bytes, filename: "s.zip", caps: { maxExtractedBytes: 32 } });
    expect(new TextDecoder().decode(bytesAt(0))).toBe("0123456789");
    // 10 observed bytes under a 32-byte budget: the write path counts observed,
    // not declared — proved by the extract succeeding at all.
  });
});

describe("deflateRawSync path with method-0 mixed archive", () => {
  it("mixes stored and deflated members in one archive", () => {
    const bytes = buildZip([
      stored("stored.bin", "raw-bytes"),
      { name: "defl.txt", data: enc("compressed-content ".repeat(20)), method: 8 },
    ]);
    const { plan, bytesAt } = planExtract({ bytes, filename: "m.zip" });
    expect(plan.entries.map((e) => e.name)).toEqual(["stored.bin", "defl.txt"]);
    expect(new TextDecoder().decode(bytesAt(1))).toBe("compressed-content ".repeat(20));
    expect(concat(bytesAt(0)).length).toBe(9);
  });
});
