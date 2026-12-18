/**
 * Hand-rolled POSIX.1-2001 (USTAR) writer + reader — the archive container
 * `POST /files/compress` produces and `/extract` consumes.
 *
 * Why by hand, when `tar` exists on npm? AGENT-BRIEF-T5-RESEARCH §5 compared
 * tar (65 kB, a history of GHSA symlink/extraction advisories — f5x3-32g6-xq36
 * is the famous directory-creation DoS), tar-stream, tar-fs and jszip (banned,
 * dual-licence GPL). None survived. What survived is the format itself: USTAR
 * is a 512-byte header of ASCII fields and a checksum, and implementing it is
 * ~250 lines we can *fully* verify. `node-tar`'s CVE history is mostly the
 * surface a big generic library exposes (sparse, base-256, absolute paths,
 * symlink modes, option interactions we would have to re-audit one by one). We
 * implement only what the product needs, and refuse everything else:
 *
 *   - names > 100 bytes → USTAR `prefix` split (no GNU `L`/pax ` Extended`
 *     headers on the write path, and the reader REFUSES foreign extended /
 *     sparse / base-256 headers as `UNSUPPORTED_ARCHIVE_FEATURE` — a reader
 *     that ignores a semantic header is a reader that gets bypassed;
 *   - sizes are octal fixed-width only: values ≥ 8 GiB cannot be expressed,
 *     so `addFile` rejects them instead of growing the header (which is the
 *     base-256 gate other libraries walk straight through);
 *   - symlink / hardlink / char / block / fifo members are writable for
 *     fidelity but the EXTRACT path refuses to recreate them (see archives.ts)
 *     and this reader never follows its own `linkname`.
 *
 * Self-made-archive discipline: `formatArchive` writes a zero-length header
 * member named `RACKMAP-TAR-V1` first; `parseTar` can require it as its first
 * member. That sentinel is why extract can safely skip the whole
 * "handle every weird thing the world's tar implementations invented" problem:
 * the archives we accept are the archives we wrote.
 *
 * Field layout (offsets, all ASCII, NUL-padded):
 *   0   name       100
 *   100 mode        8  (octal, NUL/space-terminated)
 *   108 uid         8
 *   116 gid         8
 *   124 size        12 → 8 GiB on this writer (see comment above)
 *   136 mtime      12
 *   148 chksum      8  (sum of the 512 bytes with chksum read as spaces)
 *   156 typeflag    1
 *   157 linkname  100
 *   257 magic       6  "ustar\0"
 *   263 version     2  "00"
 *   265 uname      32
 *   297 gname      32
 *   329 devmajor    8
 *   337 devminor    8
 *   345 prefix    155
 */

import { AppError } from "../errors.js";
import { joinRel } from "./paths.js";

export const TAR_BLOCK = 512;
/** First member of every archive this module builds. */
export const TAR_SENTINEL_NAME = "RACKMAP-TAR-V1";
/** USTAR limits we refuse to work around. */
const MAX_NAME = 99; // 100 including NUL
const MAX_PREFIX = 154; // 155 including NUL
const MAX_FIELD_OCTAL = 0o7777777; // 7 digits + terminator (mode/uid/gid)
const MAX_SIZE_OCTAL = 0o7_777_7_7_7_7_7n; // 11 digits → 8 GiB - 1
const MAX_MTIME = 0o77777777777; // 11 digits

export type TarEntryType = "file" | "dir" | "symlink" | "hardlink";

export interface TarHeaderFields {
  /** Repo-style forward-slash relative path; may not start with `./`. */
  name: string;
  type: TarEntryType;
  /** Uncompressed payload size; 0 for everything but `file`. */
  size: number;
  /** Whole seconds since epoch — sub-second mtimes are not in USTAR. */
  mtimeSec: number;
  /** Permission bits only (0o644, 0o755, ...). */
  mode: number;
  /** Symlink/hardlink target (rejected again at extract time). */
  linkName?: string;
}

const encoder = /* @__PURE__ */ new TextEncoder();

function octalField(value: number | bigint, width: number): string {
  if (typeof value === "number" ? !Number.isInteger(value) || value < 0 : value < 0n) {
    throw new AppError("VALIDATION_ERROR", `tar: negative or fractional numeric field`, 400);
  }
  const oct = value.toString(8);
  // The field ends at `width`; the last byte is the NUL/space terminator, so
  // the digits themselves get width-1 room.
  if (oct.length > width - 1) {
    throw new AppError(
      "VALIDATION_ERROR",
      `tar: numeric field does not fit ${width} octal digits`,
      400,
    );
  }
  return oct.padStart(width - 1, "0") + "\0";
}

/** Split `name` into USTAR prefix+name halves, or refuse what cannot fit. */
function splitName(name: string): { prefix: string; base: string } {
  if (name.length <= MAX_NAME) return { prefix: "", base: name };
  // Split at a `/` boundary: prefix ≤ 154, base ≤ 99 — the classic USTAR rule.
  const limit = Math.min(name.length - 1, MAX_PREFIX + 1 + MAX_NAME);
  for (let i = limit; i > 0; i--) {
    if (name[i] !== "/") continue;
    const prefix = name.slice(0, i);
    const base = name.slice(i + 1);
    if (prefix.length <= MAX_PREFIX && base.length <= MAX_NAME) return { prefix, base };
  }
  throw new AppError(
    "ARCHIVE_UNSUPPORTED",
    `tar: entry name is longer than USTAR can express (${name.length} bytes; ${MAX_PREFIX}+${MAX_NAME} maximum): ${name}`,
    422,
  );
}

/** Build one 512-byte header block. */
export function encodeTarHeader(f: TarHeaderFields): Uint8Array {
  if (!f.name || f.name.startsWith("/") || f.name.startsWith("./") || f.name.includes("\0")) {
    throw new AppError("VALIDATION_ERROR", `tar: refusing to write header for path: ${f.name}`, 400);
  }
  if (f.size > MAX_SIZE_OCTAL) {
    throw new AppError("ARCHIVE_UNSUPPORTED", `tar: entry larger than 8 GiB: ${f.name}`, 422);
  }
  const mtimeSec = Math.floor(f.mtimeSec);
  if (!Number.isFinite(mtimeSec) || mtimeSec < 0 || mtimeSec > MAX_MTIME) {
    throw new AppError("VALIDATION_ERROR", `tar: mtime out of range for ${f.name}`, 400);
  }
  if ((f.mode & ~0o7777) !== 0) {
    throw new AppError("VALIDATION_ERROR", `tar: mode has non-permission bits: ${f.name}`, 400);
  }
  const { prefix, base } = splitName(f.name);
  const typeflag = { file: "0", dir: "5", symlink: "2", hardlink: "1" }[f.type];
  if (f.type !== "file" && f.size !== 0) {
    throw new AppError("VALIDATION_ERROR", `tar: non-file entry with size: ${f.name}`, 400);
  }
  if ((f.type === "symlink" || f.type === "hardlink") !== !!f.linkName) {
    throw new AppError("VALIDATION_ERROR", `tar: link entry needs exactly a linkName: ${f.name}`, 400);
  }

  const block = new Uint8Array(TAR_BLOCK).fill(0x20); // space-filled by default
  // String fields carry their own NUL terminator and the remainder of the
  // field stays spaces — GNU and BSD tar accept either fill.
  const field = (text: string, offset: number, room: number) => {
    const bytes = encoder.encode(text);
    if (bytes.length > room) {
      throw new AppError("ARCHIVE_UNSUPPORTED", `tar: field too long for ${f.name}`, 422);
    }
    block.set(bytes, offset);
    // The terminator lives INSIDE the field: writing one byte past the end
    // would eat the first byte of the next field (which caught us out once —
    // the typeflag quietly became NUL, i.e. "regular file", for every header).
    if (bytes.length < room) block[offset + bytes.length] = 0;
  };
  field(base, 0, 100);
  field(octalField(f.mode & 0o7777, 8), 100, 8);
  field(octalField(0, 8), 108, 8); // uid — we do not own the tree we archive
  field(octalField(0, 8), 116, 8); // gid
  field(octalField(BigInt(f.size), 12), 124, 12);
  field(octalField(mtimeSec, 12), 136, 12);
  field("        ", 148, 8); // checksum placeholder: eight spaces while summing
  field(typeflag, 156, 1);
  field(f.linkName ?? "", 157, 100);
  field("ustar\0", 257, 6);
  field("00", 263, 2);
  field("rackmap", 265, 32);
  field("rackmap", 297, 32);
  field(octalField(0, 8), 329, 8);
  field(octalField(0, 8), 337, 8);
  field(prefix, 345, 155);

  let sum = 0;
  for (const byte of block) sum += byte;
  const chksum = sum.toString(8).padStart(6, "0");
  block.set(encoder.encode(chksum), 148);
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

/** Zero padding that closes a member's data area (0 bytes when aligned). */
export function tarDataPadding(size: number): Uint8Array {
  const rem = size % TAR_BLOCK;
  return rem === 0 ? new Uint8Array(0) : new Uint8Array(TAR_BLOCK - rem);
}

/** Two 512-byte zero blocks — the end-of-archive marker. */
export function tarTrailer(): Uint8Array {
  return new Uint8Array(TAR_BLOCK * 2);
}

/** Convenience: header + payload + padding as one blob (tests, in-memory use). */
export function encodeTarMember(f: TarHeaderFields, data: Uint8Array): Uint8Array {
  const body = f.type === "file" ? data : new Uint8Array(0);
  if (body.length !== f.size) {
    throw new AppError("VALIDATION_ERROR", `tar: payload size mismatch for ${f.name}`, 400);
  }
  const header = encodeTarHeader(f);
  const pad = tarDataPadding(body.length);
  const out = new Uint8Array(header.length + body.length + pad.length);
  out.set(header, 0);
  out.set(body, header.length);
  out.set(pad, header.length + body.length);
  return out;
}

/* ------------------------------------------------------------------ reader */

export interface TarMember {
  name: string;
  type: TarEntryType;
  size: number;
  mtimeSec: number;
  mode: number;
  linkName: string;
  /** Payload, exactly `size` bytes (zero-length for non-files). */
  data: Uint8Array;
  /** Raw typeflag byte, kept so callers can see what we did not map. */
  typeflag: string;
}

/**
 * Text field: bytes up to the first NUL/space (the POSIX rule). A name field is
 * not allowed to contain a NUL anyway — the writer NUL-terminates it — so this
 * must NOT be a "trim both ends" helper.
 */
function readField(buf: Uint8Array, offset: number, len: number): string {
  const slice = buf.subarray(offset, offset + len);
  let end = slice.length;
  for (let i = 0; i < slice.length; i++) {
    if (slice[i] === 0 || slice[i] === 0x20) {
      end = i;
      break;
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(slice.subarray(0, end));
}

/** Zero-filled numeric fields lose their leading zeros if leading NULs are
 *  trimmed, which is a value change in octal — read the digits as they are. */
function readOctal(buf: Uint8Array, offset: number, len: number): number | null {
  const slice = buf.subarray(offset, offset + len);
  let raw = "";
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!;
    if (b === 0 || b === 0x20) break;
    if (b < 0x30 || b > 0x39) return null; // high-bit (base-256) or letters: refuse
    raw += String.fromCharCode(b);
  }
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) return null; // 8/9 digits are not octal
  const v = Number.parseInt(raw, 8);
  return Number.isSafeInteger(v) ? v : null;
}

/** Header-block shape + checksum validation, per the POSIX algorithm. */
export function verifyTarHeader(buf: Uint8Array): boolean {
  if (buf.length < TAR_BLOCK) return false;
  let unsigned = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    unsigned += i >= 148 && i < 156 ? 0x20 : buf[i]!;
  }
  const stored = buf.subarray(148, 154);
  const text = new TextDecoder().decode(stored).trim();
  if (!/^[0-7]{1,8}$/.test(text)) return false;
  return Number.parseInt(text, 8) === unsigned;
}

/** Raw (not trimmed) bytes of a header window, for signature comparisons. */
function rawBytes(buf: Uint8Array, offset: number, len: number): string {
  let out = "";
  for (const b of buf.subarray(offset, offset + len)) out += String.fromCharCode(b);
  return out;
}

export type TarMagic = "ustar00" | "ustar-old" | "none";

/**
 * Header signature check on RAW bytes. readField() trims spaces but keeps inner
 * NULs, so string-comparing a trimmed field against "ustar" silently fails
 * (it returns "ustar\0"); comparing the six bytes is the only honest check —
 * and it is what distinguishes POSIX ustar from old GNU "ustar ", which we do
 * not support and must refuse rather than half-parse.
 */
export function tarMagic(buf: Uint8Array): TarMagic {
  if (buf.length < TAR_BLOCK) return "none";
  const six = rawBytes(buf, 257, 6);
  if (six === "ustar\0" && rawBytes(buf, 263, 2) === "00") return "ustar00";
  if (six === "ustar ") return "ustar-old";
  return "none";
}

export function isTarHeaderBlock(buf: Uint8Array): boolean {
  return verifyTarHeader(buf) && tarMagic(buf) === "ustar00";
}

/**
 * Parse a complete tar buffer. Throws `AppError` on anything we deliberately
 * do not implement — that is the security boundary, so refusals are errors,
 * never silent skips.
 *
 * `requireSentinel` (default true) enforces the self-made-archive rule: the
 * first member must be the zero-length `RACKMAP-TAR-V1` file.
 */
export function parseTar(buf: Uint8Array, opts: { requireSentinel?: boolean } = {}): TarMember[] {
  const { requireSentinel } = opts;
  if (buf.length % TAR_BLOCK !== 0) {
    throw new AppError("ARCHIVE_FORMAT", "tar: length is not a multiple of 512 bytes", 422);
  }
  const members: TarMember[] = [];
  let pos = 0;
  let first = true;
  while (pos + TAR_BLOCK <= buf.length) {
    const header = buf.subarray(pos, pos + TAR_BLOCK);
    if (header.every((b) => b === 0)) break; // end-of-archive
    // Checksum first, magic second — combined they would send every old-GNU or
    // pax header down the generic "bad block" branch and skip the specific,
    // actionable refusals below (that was a real bug the tests caught).
    if (!verifyTarHeader(header)) {
      throw new AppError("ARCHIVE_FORMAT", "tar: bad header block (checksum)", 422);
    }
    const magic = tarMagic(header);
    if (magic !== "ustar00") {
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        magic === "ustar-old"
          ? "tar: old GNU (pre-POSIX) headers are not supported — re-create the archive with RackMap"
          : "tar: not a POSIX ustar archive — foreign tar dialects are not accepted",
        422,
      );
    }
    const size = readOctal(header, 124, 12);
    const mode = readOctal(header, 100, 8);
    const mtimeSec = readOctal(header, 136, 12);
    if (size === null || mode === null || mtimeSec === null) {
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        "tar: base-256 or malformed numeric header fields are not accepted",
        422,
      );
    }
    const typeflag = String.fromCharCode(header[156] ?? 0x30);
    const prefix = readField(header, 345, 155);
    const base = readField(header, 0, 100);
    const linkName = readField(header, 157, 100);
    const name = prefix === "" ? base : joinRel(prefix, base);

    const typeByName: Record<string, TarEntryType> = {
      "0": "file",
      "\0": "file",
      "5": "dir",
      "2": "symlink",
      "1": "hardlink",
    };
    const mapped = typeByName[typeflag];
    if (mapped === undefined) {
      const why: Record<string, string> = {
        "7": "contiguous file",
        D: "GNU dumpdir",
        K: "GNU long name",
        V: "GNU volume label",
        A: "Solaris extended",
      };
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        `tar: entry type '${typeflag}'${why[typeflag] ? ` (${why[typeflag]})` : ""} is not supported: ${name || "(unnamed)"}`,
        422,
      );
    }
    if (typeflag === "1") {
      // Hardlinks are refused at extract; keep parsing, but the payload rules
      // below still apply.
    }
    const dataStart = pos + TAR_BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      throw new AppError("ARCHIVE_FORMAT", `tar: member data runs past the end of the buffer: ${name}`, 422);
    }
    const data = buf.slice(dataStart, dataEnd);
    if (mapped !== "file" && size !== 0) {
      throw new AppError("ARCHIVE_FORMAT", `tar: non-file member declares ${size} bytes: ${name}`, 422);
    }
    if (first && requireSentinel !== false) {
      if (mapped !== "file" || name !== TAR_SENTINEL_NAME || size !== 0) {
        throw new AppError(
          "ARCHIVE_UNSUPPORTED",
          `tar: first member must be the ${TAR_SENTINEL_NAME} marker — archives created outside RackMap are not extracted`,
          422,
        );
      }
    }
    first = false;
    members.push({
      name,
      type: mapped,
      size,
      mtimeSec,
      mode: mode & 0o7777,
      linkName,
      data,
      typeflag,
    });
    pos = dataEnd + (size % TAR_BLOCK === 0 ? 0 : TAR_BLOCK - (size % TAR_BLOCK));
  }
  return members;
}

/** Minimal writer API used by the compress route (streaming, no buffering). */
export interface TarWritePlan {
  /** Header for the sentinel member (size 0 file). */
  sentinel(): Uint8Array;
  dir(name: string, mtimeSec: number, mode?: number): Uint8Array;
  file(name: string, size: number, mtimeSec: number, mode?: number): Uint8Array;
  /** USTAR cannot express this name unless split — caller may skip it. */
  nameFits(name: string): boolean;
}

export function createTarWriter(nowSec: number): TarWritePlan {
  return {
    sentinel: () =>
      encodeTarHeader({ name: TAR_SENTINEL_NAME, type: "file", size: 0, mtimeSec: nowSec, mode: 0o644 }),
    dir: (name, mtimeSec, mode = 0o755) =>
      encodeTarHeader({ name, type: "dir", size: 0, mtimeSec, mode }),
    file: (name, size, mtimeSec, mode = 0o644) =>
      encodeTarHeader({ name, type: "file", size, mtimeSec, mode }),
    nameFits: (name) => {
      try {
        splitName(name);
        return true;
      } catch {
        return false;
      }
    },
  };
}
