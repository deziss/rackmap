/**
 * Archive compress + extract for the Files feature (T5 fm-ops unit 2).
 *
 * Four rules, each present because the naive version of it is a CVE class:
 *
 * 1. NO SUBPROCESSES. The API container installs two packages
 *    (`apps/api/Dockerfile:56,61`): there is no `tar`, `gzip`, `zip`, `unzip` or
 *    `rsync` to shell out to, and shipping one would move our archive security
 *    onto a distro package we do not control. Everything here is pure JS:
 *    tar = ./tar-ustar.ts (hand-rolled), gzip/zstd = `node:zlib`, zip = fflate
 *    (the single added dependency: MIT, zero deps, ~12.7 kB gz, and no
 *    filesystem API at all, so there is no zip-slip *inside* the library — the
 *    jail is ours, below). `adm-zip` is banned (six live advisories, including
 *    a declared-size bomb-guard bypass and SUID preservation on extract) and
 *    `jszip` too (96 kB, `(MIT OR GPL-3.0)`); `tar-fs` would do its own writes
 *    and bypass the jail.
 *
 * 2. CAPS COUNT OBSERVED BYTES, NEVER DECLARED ONES. A `size` field is attacker
 *    input: npm `tar` GHSA-25hx-x8qx-xcgv and two of adm-zip's advisories were
 *    each "fixed" once and bypassed by trusting the declared length again. Here
 *    every counter accumulates bytes that actually arrived, so a member that
 *    declares 40 bytes and carries 400 kB still trips the cap, and a zip bomb
 *    stops at FILES_MAX_EXTRACTED_BYTES instead of at an OOM kill. The ratio
 *    cap (observed / compressed-so-far) catches the deliberate case early even
 *    when the total would have stayed under the limit.
 *
 * 3. EVERY MEMBER NAME RUNS THE SAME GAUNTLET AS AN API PARAMETER. Reject, do
 *    not strip: stripping `../` hides the attack and produces a plausible
 *    looking path nobody audited. `sanitizeRelativePath()` (fm-core paths.ts) is
 *    the reject-based sanitiser the browse plane uses, and it is applied to
 *    every member name — absolute paths, `C:\`, drive letters, UNC, NUL, control
 *    characters and `..` at any position, including percent-encoded
 *    (`%2e%2e%2f` is de-escaped first, so the decoded form is what gets judged;
 *    a literal `%` still survives because that is a legal filename byte).
 *    Symlink and hardlink members are then SKIPPED rather than recreated: a
 *    member `link -> ../../..` followed by `link/payload` escapes any jail whose
 *    only defence is name checking, because both names sanitise cleanly (CWE-59).
 *    Modes are never preserved — forced by member type — so a setuid member from
 *    a foreign archive cannot arrive as setuid.
 *
 * 4. WE EXTRACT WHAT RACKMAP WROTE. `compress` emits a zero-length
 *    `RACKMAP-TAR-V1` first member and tar extraction requires it. Combined with
 *    tar-ustar.ts's refusal to interpret foreign dialects, that is what makes
 *    "implement 20% of tar" safe instead of clever: 25 years of tar CVEs live in
 *    the parts we do not parse. Zip has no sentinel (its own format is closed
 *    enough), so it gets rules 2 and 3 with no exemptions.
 *
 * Caps that trip mid-write abort with 413 `ARCHIVE_LIMIT` naming the cap and
 * the running counts; a partial extract is reported as `partial: true` with the
 * list that did land, never as a success.
 */

import { Duplex, Readable, pipeline } from "node:stream";
import { Gzip, ZstdCompress, crc32, gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Unzip, UnzipInflate, Zip, ZipDeflate } from "fflate";
import { AppError } from "../errors.js";
import { env } from "../../env.js";
import { joinRel, sanitizeRelativePath } from "./paths.js";
import {
  TAR_SENTINEL_NAME,
  createTarWriter,
  parseTar,
  tarDataPadding,
  tarTrailer,
  type TarMember,
} from "./tar-ustar.js";
import type { Vfs } from "./types.js";
import { safeErrorDetail, VfsConflictError } from "./types.js";

export type ArchiveFormat = "tar" | "tar.gz" | "tar.zst" | "zip";
export const ARCHIVE_FORMATS: ArchiveFormat[] = ["tar", "tar.gz", "tar.zst", "zip"];
export type ExtractContainer = "tar" | "zip";

const EXT_BY_FORMAT: Record<ArchiveFormat, string> = {
  tar: ".tar",
  "tar.gz": ".tar.gz",
  "tar.zst": ".tar.zst",
  zip: ".zip",
};

/** Longest extension first, or `.tar.gz` would read as plain `.gz`. */
const FORMAT_BY_EXT: [string, ArchiveFormat][] = [
  [".tar.gz", "tar.gz"],
  [".tgz", "tar.gz"],
  [".tar.zst", "tar.zst"],
  [".tzst", "tar.zst"],
  [".tar", "tar"],
  [".zip", "zip"],
];

/** Safe single component to name a download after a tree path. */
export function archiveBaseName(path: string): string {
  const leaf = path.split("/").filter(Boolean).pop() ?? "root";
  const cleaned = leaf
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 100);
  return cleaned.length > 0 ? cleaned : "root";
}

export function archiveFileName(path: string, format: ArchiveFormat): string {
  return archiveBaseName(path) + EXT_BY_FORMAT[format];
}

/** Format implied by a file name (the compress body's `format` default). */
export function formatFromName(name: string): ArchiveFormat | null {
  const lower = name.toLowerCase();
  for (const [ext, fmt] of FORMAT_BY_EXT) if (lower.endsWith(ext)) return fmt;
  return null;
}

/**
 * Container for an archive being extracted. The CONTAINER comes from the name
 * (a `.zip` must never reach the tar parser and vice versa); the COMPRESSION
 * comes from magic bytes, because that is a fact about the bytes while an
 * extension is a claim about them.
 */
export function extractContainerFromName(name: string): ExtractContainer | null {
  const fmt = formatFromName(name);
  if (fmt === null) return null;
  return fmt === "zip" ? "zip" : "tar";
}

type Compression = "gzip" | "zstd" | "none";

/** Magic bytes only — enough to choose a codec, never to choose a parser. */
export function detectCompression(bytes: Uint8Array): Compression {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd
  ) {
    return "zstd";
  }
  return "none";
}

/* -------------------------------------------------------------- cap machine */

export interface ArchiveCaps {
  maxArchiveBytes: number;
  maxExtractedBytes: number;
  maxEntryRatio: number;
  maxEntries: number;
  maxDirs: number;
  maxDepth: number;
  maxMemberNameBytes: number;
  deadlineSec: number;
}

/** Resolved once per operation — tests mutate `env` and then call in. */
export function archiveCaps(overrides: Partial<ArchiveCaps> = {}): ArchiveCaps {
  return {
    maxArchiveBytes: env.FILES_MAX_ARCHIVE_BYTES,
    maxExtractedBytes: env.FILES_MAX_EXTRACTED_BYTES,
    maxEntryRatio: env.FILES_MAX_ENTRY_RATIO,
    maxEntries: env.FILES_MAX_ENTRIES,
    maxDirs: env.FILES_MAX_DIRS,
    maxDepth: env.FILES_MAX_DEPTH,
    maxMemberNameBytes: env.FILES_MAX_MEMBER_NAME_BYTES,
    deadlineSec: env.FILES_EXTRACT_DEADLINE_SEC,
    ...overrides,
  };
}

export type CapName =
  | "archiveBytes"
  | "extractedBytes"
  | "entryRatio"
  | "entries"
  | "dirs"
  | "depth"
  | "memberNameBytes"
  | "deadline";

/** 413 + `{cap, counts}`: the message names the knob to raise (docs/api.md). */
function over(cap: CapName, detail: string, counts: Record<string, number> = {}): AppError {
  return new AppError("ARCHIVE_LIMIT", `archive limit exceeded (${cap}): ${detail}`, 413, {
    cap,
    ...counts,
  });
}

/**
 * Running tally for one archive operation. Nothing here reads a declared size;
 * every method takes bytes that crossed a boundary (rule 2).
 */
export class CapCounter {
  archiveBytes = 0;
  extractedBytes = 0;
  entries = 0;
  dirs = 0;
  private readonly startedAt = Date.now();

  constructor(readonly caps: ArchiveCaps) {}

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  /**
   * Wall-clock deadline (FILES_EXTRACT_DEADLINE_SEC). Called after every unit
   * of work including awaits, so a root on a slow SSH link stops instead of
   * holding a request open forever; aborting mid-extract is what `partial` is
   * for, not an error to hide.
   */
  time(): void {
    if (this.elapsedMs() > this.caps.deadlineSec * 1000) {
      throw over(
        "deadline",
        `${Math.round(this.elapsedMs() / 1000)}s > ${this.caps.deadlineSec}s`,
        this.counts(),
      );
    }
  }

  counts(): Record<string, number> {
    return {
      archiveBytes: this.archiveBytes,
      extractedBytes: this.extractedBytes,
      entries: this.entries,
      dirs: this.dirs,
    };
  }

  addArchive(n: number): void {
    this.archiveBytes += n;
    if (this.archiveBytes > this.caps.maxArchiveBytes) {
      throw over("archiveBytes", `${this.archiveBytes} > ${this.caps.maxArchiveBytes}`, this.counts());
    }
    this.time();
  }

  /**
   * `observed` bytes came out of `compressed` bytes of input. Ratio is judged
   * cumulatively (observed-so-far / compressed-so-far), the brief's rule, so a
   * bomb cannot hide behind one honest member.
   */
  addExtracted(observed: number, compressed: number): void {
    this.extractedBytes += observed;
    if (this.extractedBytes > this.caps.maxExtractedBytes) {
      throw over(
        "extractedBytes",
        `${this.extractedBytes} > ${this.caps.maxExtractedBytes}`,
        this.counts(),
      );
    }
    const denom = Math.max(1, compressed);
    if (this.extractedBytes / denom > this.caps.maxEntryRatio) {
      throw over(
        "entryRatio",
        `${this.extractedBytes}/${compressed} > ${this.caps.maxEntryRatio}`,
        this.counts(),
      );
    }
    this.time();
  }

  /** One member appeared: count it, then judge its name and its depth. */
  addMember(name: string, isDir: boolean): void {
    if (isDir) this.dirs += 1;
    else this.entries += 1;
    const counts = this.counts();
    if (this.dirs > this.caps.maxDirs) throw over("dirs", `${this.dirs} > ${this.caps.maxDirs}`, counts);
    if (this.entries > this.caps.maxEntries) {
      throw over("entries", `${this.entries} > ${this.caps.maxEntries}`, counts);
    }
    const nameBytes = Buffer.byteLength(name, "utf8");
    if (nameBytes > this.caps.maxMemberNameBytes) {
      throw over("memberNameBytes", `${nameBytes} > ${this.caps.maxMemberNameBytes}`, counts);
    }
    const depth = name.split("/").filter(Boolean).length;
    if (depth > this.caps.maxDepth) throw over("depth", `${depth} > ${this.caps.maxDepth}`, counts);
    this.time();
  }
}

/* ----------------------------------------------------------- member jail */

export interface SkippedMember {
  name: string;
  reason: "symlink" | "hardlink" | "unsupported-entry-type" | "name-too-long-for-ustar";
}

/**
 * Turn one archive member name into a root-relative key, or refuse it.
 *
 * Backslashes are translated to `/` FIRST — that is how zip writes Windows paths
 * and how `C:\evil` and `..\evil` arrive — because a backslash is a legal POSIX
 * filename byte, so leaving it in place would turn an escape attempt into an
 * odd-but-harmless single file name. After translation, `..\evil` reads as the
 * `..` it is and the sanitiser kills it. Then percent-decode before judging, so
 * `%2e%2e/x` is judged as `../x` and not as a filename containing a percent.
 * Both orders matter; both are asserted in archives-extract.test.ts.
 */
export function jailMemberName(raw: string): string {
  const slashed = raw.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (slashed === "" || slashed === "." || slashed === "./") {
    throw new VfsConflictError("archive contains a member named '.' or an empty name");
  }
  let candidate = slashed;
  if (/%[0-9a-fA-F]{2}/.test(candidate)) {
    for (let round = 0; round < 2 && /%[0-9a-fA-F]{2}/.test(candidate); round++) {
      try {
        candidate = decodeURIComponent(candidate);
      } catch {
        break; // malformed escape: judge the original bytes instead
      }
    }
  }
  return sanitizeRelativePath(candidate).key;
}

/* --------------------------------------------------------------- compress */

/** One member to pack, produced by the ops-layer tree walk. */
export interface ArchiveSource {
  /** Member name inside the archive (root-relative, `/` separated). */
  name: string;
  kind: "file" | "dir";
  /** Size from `stat`; re-verified against the bytes actually written. */
  size: number;
  mtimeSec: number;
  /** Mode is advisory: the writer normalises to 0644/0755 for the formats
   *  where a mode means anything, and never records setuid/setgid/sticky. */
  mode: number;
  /** Payload for files. A stream keeps a large tree out of RAM. */
  body?: Uint8Array | AsyncIterable<Uint8Array>;
}

export interface CompressStats {
  files: number;
  dirs: number;
  /** Members left out on purpose, with the reason (name-too-long-for-ustar). */
  skipped: SkippedMember[];
  /** False when the format could not be produced atomically (never true today;
   *  the field exists so fm-jobs can show the truth for s3 multipart later). */
  atomic: boolean;
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  const b = Buffer.from(chunk as ArrayBuffer);
  return new Uint8Array(b.buffer, b.byteOffset, b.length);
}

/** Raw USTAR byte stream, sentinel first, two zero blocks last. */
async function* tarBlocks(
  sources: AsyncIterable<ArchiveSource>,
  counter: CapCounter,
  stats: CompressStats,
): AsyncGenerator<Uint8Array> {
  const writer = createTarWriter(Math.floor(Date.now() / 1000));
  const sentinel = writer.sentinel();
  counter.addArchive(sentinel.length);
  yield sentinel;
  for await (const src of sources) {
    counter.time();
    const name = src.name === "" ? "" : sanitizeMemberNameForWrite(src.name);
    if (name === "") continue; // never archive the root itself
    if (src.kind === "dir") {
      const header = writer.dir(name, Math.floor(src.mtimeSec), normalizeMode(src.mode, "dir"));
      counter.addArchive(header.length);
      counter.addMember(name, true);
      stats.dirs += 1;
      yield header;
      continue;
    }
    if (!writer.nameFits(name)) {
      // USTAR cannot encode it. Skipping beats inventing a pax header that our
      // own reader has been told to refuse — and it is reported, not hidden.
      stats.skipped.push({ name, reason: "name-too-long-for-ustar" });
      continue;
    }
    const header = writer.file(name, src.size, Math.floor(src.mtimeSec), normalizeMode(src.mode, "file"));
    counter.addArchive(header.length);
    counter.addMember(name, false);
    stats.files += 1;
    yield header;
    let observed = 0;
    if (src.body instanceof Uint8Array) {
      if (src.body.length > src.size) throw over("extractedBytes", `${name}: body exceeds its declared size`, counter.counts());
      observed = src.body.length;
      counter.addArchive(observed);
      yield src.body;
    } else if (src.body) {
      for await (const chunk of src.body) {
        if (observed + chunk.length > src.size) {
          throw over("extractedBytes", `${name}: body exceeds its declared size`, counter.counts());
        }
        observed += chunk.length;
        counter.addArchive(chunk.length);
        yield chunk;
      }
    }
    if (observed !== src.size) {
      throw new AppError(
        "ARCHIVE_FORMAT",
        `${name} changed size while packing (declared ${src.size}, packed ${observed})`,
        422,
      );
    }
    const pad = tarDataPadding(observed);
    if (pad.length > 0) {
      counter.addArchive(pad.length);
      yield pad;
    }
  }
  const trailer = tarTrailer();
  counter.addArchive(trailer.length);
  yield trailer;
}

/** Permission bits only, forced by type — setuid never survives a round trip. */
function normalizeMode(mode: number, kind: "file" | "dir"): number {
  const bits = (Number.isInteger(mode) ? mode : 0) & 0o7777;
  if (kind === "dir") return 0o755;
  // Keep the executable bit, drop everything else: a packed script should still
  // run, a packed setuid binary must not arrive setuid.
  return (bits & 0o111) === 0 ? 0o644 : 0o755;
}

/** Names on the WRITE side must already be jail-clean; this makes that explicit. */
function sanitizeMemberNameForWrite(name: string): string {
  return sanitizeRelativePath(name).key;
}

/**
 * Feed a raw tar generator through a node:zlib codec and yield the compressed
 * bytes, with backpressure.
 *
 * The queue between the codec and the consumer has a high-water mark: past it
 * the codec is paused, so the tar producer stalls on its own awaits and memory
 * stays O(HWM) whatever the tree size. `stream.pipeline` propagates errors from
 * either end into the same slot so a broken pipe cannot leave this hanging.
 */
async function* compressBlocks(
  format: "tar.gz" | "tar.zst",
  raw: AsyncGenerator<Uint8Array>,
  counter: CapCounter,
): AsyncGenerator<Uint8Array> {
  if (format === "tar.zst" && typeof zstdCompressSync !== "function") {
    throw new AppError(
      "ARCHIVE_UNSUPPORTED",
      "zstd is not available in this Node runtime (needs Node 22.15+); use tar.gz or zip",
      422,
    );
  }
  const codec: Duplex = format === "tar.gz" ? new Gzip({ level: 6 }) : (new ZstdCompress() as unknown as Duplex);
  const HWM = 4 * 1024 * 1024;
  const queue: Uint8Array[] = [];
  let queued = 0;
  let ended = false;
  let failure: unknown = null;
  let wake: (() => void) | null = null;
  const notify = () => {
    const cb = wake;
    wake = null;
    cb?.();
  };
  codec.on("data", (chunk: Buffer) => {
    const bytes = toBytes(chunk);
    queue.push(bytes);
    queued += bytes.length;
    if (queued > HWM) codec.pause(); // stops the tar producer through backpressure
    notify();
  });
  codec.on("end", () => {
    ended = true;
    notify();
  });
  codec.on("close", () => {
    ended = true;
    notify();
  });
  codec.on("error", (err: unknown) => {
    failure ??= err;
    ended = true;
    notify();
  });
  const source = Readable.from(
    (async function* () {
      for await (const chunk of raw) yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
    })(),
  );
  source.on("error", (err: unknown) => {
    failure ??= err;
  });
  pipeline(source, codec, (err: Error | null) => {
    if (err) failure ??= err;
    ended = true;
    notify();
  });

  try {
    for (;;) {
      while (queue.length > 0) {
        const chunk = queue.shift()!;
        queued -= chunk.length;
        counter.addArchive(chunk.length);
        if (queued < HWM / 2) codec.resume();
        if (chunk.length > 0) yield chunk;
      }
      if (failure) throw failure;
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    // A cancelled response must not leave a gzip stream and a tree walk running.
    codec.destroy();
    source.destroy();
    await raw.return(undefined).catch(() => undefined);
  }
}

/**
 * Zip writer on fflate's streaming `Zip`, one member at a time.
 *
 * `ZipDeflate` (not the synchronous `zipSync`) so a member is deflated as its
 * bytes arrive instead of being buffered whole — on this box, with other agents
 * running, member-sized buffers for a 4 GB tree is not an option. The CRC the
 * format promises is computed by fflate and verified on OUR read path
 * (extractTar/extractZip below), because fflate does not verify it: a
 * corrupt-by-one-byte member must be a refusal, not silently wrong content.
 * Directory members are written with zero length and a trailing slash, which is
 * how file managers show folders. Level 6 matches the gzip choice for tar.gz.
 */
async function* zipBlocks(
  sources: AsyncIterable<ArchiveSource>,
  counter: CapCounter,
  stats: CompressStats,
): AsyncGenerator<Uint8Array> {
  // The generator IS the pump: fflate's Zip emits output synchronously from
  // push(), so draining after every pushed chunk keeps memory at O(chunk) and
  // gives the HTTP response a byte for every byte the tree walk produced.
  const queue: Uint8Array[] = [];
  let failure: unknown = null;
  const zip = new Zip((err, chunk) => {
    if (err) {
      failure ??= err;
      return;
    }
    queue.push(toBytes(chunk));
  });
  function* emit(): Generator<Uint8Array> {
    while (queue.length > 0) {
      const chunk = queue.shift()!;
      counter.addArchive(chunk.length);
      yield chunk;
    }
  }
  for await (const src of sources) {
    if (failure) throw failure;
    counter.time();
    const name = src.name === "" ? "" : sanitizeMemberNameForWrite(src.name);
    if (name === "") continue;
    if (src.kind === "dir") {
      counter.addMember(name, true);
      stats.dirs += 1;
      const entry = new ZipDeflate(name + "/", { size: 0, level: 6 });
      zip.add(entry);
      entry.push(new Uint8Array(0), true);
      yield* emit();
      continue;
    }
    counter.addMember(name, false);
    stats.files += 1;
    const entry = new ZipDeflate(name, { level: 6 });
    zip.add(entry);
    if (src.body instanceof Uint8Array) {
      if (src.body.length > src.size) {
        throw over("extractedBytes", `${name}: body exceeds its declared size`, counter.counts());
      }
      entry.push(src.body, true);
    } else if (src.body) {
      let observed = 0;
      for await (const chunk of src.body) {
        if (observed + chunk.length > src.size) {
          throw over("extractedBytes", `${name}: body exceeds its declared size`, counter.counts());
        }
        observed += chunk.length;
        entry.push(toBytes(chunk), false);
        yield* emit();
      }
      if (observed !== src.size) {
        throw new AppError(
          "ARCHIVE_FORMAT",
          `${name} changed size while packing (declared ${src.size}, packed ${observed})`,
          422,
        );
      }
      entry.push(new Uint8Array(0), true);
    } else {
      entry.push(new Uint8Array(0), true);
    }
    yield* emit();
  }
  zip.end();
  yield* emit();
  if (failure) throw failure;
}
