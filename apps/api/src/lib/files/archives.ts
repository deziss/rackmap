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
import {
  Gzip,
  ZstdCompress,
  crc32,
  gunzipSync,
  inflateRawSync,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";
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
  | "rawBytes"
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
  /** Bytes this operation emitted downstream (the size of the archive). */
  archiveBytes = 0;
  /** Uncompressed bytes that passed through the packer (tar blocks, zip
   *  payloads). Counted against the same ceiling: an archive that would only
   *  fit because it compresses 20:1 still costs the same TIME, and the same
   *  disk when someone unpacks it, so FILES_MAX_ARCHIVE_BYTES bounds both. */
  rawBytes = 0;
  extractedBytes = 0;
  /** Compressed bytes consumed so far — the ratio cap's denominator. */
  compressedIn = 0;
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
      rawBytes: this.rawBytes,
      compressedBytes: this.compressedIn,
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

  addRaw(n: number): void {
    this.rawBytes += n;
    if (this.rawBytes > this.caps.maxArchiveBytes) {
      throw over(
        "rawBytes",
        `unpacked stream ${this.rawBytes} > FILES_MAX_ARCHIVE_BYTES ${this.caps.maxArchiveBytes}`,
        this.counts(),
      );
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
    this.compressedIn += compressed;
    // Cumulative over cumulative (the brief's "observed / compressed-so-far"):
    // a single member cannot dodge the ratio by sitting next to honest ones,
    // and honest members cannot be condemned by one small denominator.
    const denom = Math.max(1, this.compressedIn);
    if (this.extractedBytes / denom > this.caps.maxEntryRatio) {
      throw over(
        "entryRatio",
        `${this.extractedBytes}/${this.compressedIn} > ${this.caps.maxEntryRatio}`,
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
  // Stricter than the request plane on purpose, for two archive-specific
  // reasons: (a) a `..` SEGMENT is a rewrite, even a "harmless" one like
  // `a/../b`, and an extraction tool that quietly changes the name a archive
  // stated is where differential bugs live — refuse it and let the user fix the
  // archive; (b) if percent-decoding changes the name, the two forms disagree,
  // and there is no way to know which one the writer meant.
  if (slashed.split("/").includes("..") || slashed.split("/").includes(".")) {
    throw new VfsConflictError(
      `archive member name contains a '.' or '..' segment and is refused outright: ${raw}`,
    );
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
    if (candidate !== slashed) {
      throw new VfsConflictError(
        `archive member name is percent-encoded and is refused rather than guessed: ${raw}`,
      );
    }
  }
  // The core jail still decides: absolute paths, drives, UNC, control bytes and
  // anything else it rejects stay rejected here exactly as in browse/download.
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
  /** true when nothing further compresses these bytes (format === "tar"), so
   *  this generator is the one that must count the archive size. */
  finalStage: boolean,
): AsyncGenerator<Uint8Array> {
  const count = (n: number) => {
    counter.addRaw(n);
    if (finalStage) counter.addArchive(n);
  };
  const writer = createTarWriter(Math.floor(Date.now() / 1000));
  const sentinel = writer.sentinel();
  count(sentinel.length);
  yield sentinel;
  for await (const src of sources) {
    counter.time();
    const name = src.name === "" ? "" : sanitizeMemberNameForWrite(src.name);
    if (name === "") continue; // never archive the root itself
    if (src.kind === "dir") {
      const header = writer.dir(name, Math.floor(src.mtimeSec), normalizeMode(src.mode, "dir"));
      count(header.length);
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
    count(header.length);
    counter.addMember(name, false);
    stats.files += 1;
    yield header;
    let observed = 0;
    if (src.body instanceof Uint8Array) {
      if (src.body.length > src.size) {
        throw new AppError(
          "ARCHIVE_FORMAT",
          `${name} changed size while packing (declared ${src.size}, observed ${src.body.length})`,
          422,
        );
      }
      observed = src.body.length;
      count(observed);
      yield src.body;
    } else if (src.body) {
      for await (const chunk of src.body) {
        if (observed + chunk.length > src.size) {
          throw new AppError(
            "ARCHIVE_FORMAT",
            `${name} changed size while packing (declared ${src.size}, observed ${observed + chunk.length})`,
            422,
          );
        }
        observed += chunk.length;
        count(chunk.length);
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
      count(pad.length); // same stage rule as every other tar byte (see `count`)
      yield pad;
    }
  }
  const trailer = tarTrailer();
  count(trailer.length);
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
  // `pipelineDone` is Node's own "the writable side took everything" signal, and
  // `codecDrained` is the codec's "the readable side delivered everything". They
  // are NOT the same event: the pipeline callback can fire a tick or two before the
  // last flushed bytes arrive, and ending the pump on that alone loses the tail of
  // the archive — observed as a tar.gz containing nothing but its 10-byte gzip
  // header whenever a member source awaited after its final yield (a slow final
  // stat, or a selected path turning out to be missing). `end` means every pushed
  // chunk was delivered; `close` is honoured too because a stream that errors or is
  // destroyed emits it without `end`.
  let pipelineDone = false;
  let codecDrained = false;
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
    codecDrained = true;
    notify();
  });
  codec.on("close", () => {
    codecDrained = true;
    notify();
  });
  codec.on("error", (err: unknown) => {
    failure ??= err;
    codecDrained = true;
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
    pipelineDone = true;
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
      if (pipelineDone && codecDrained) return;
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
      const entry = new ZipDeflate(name + "/", { level: 6 });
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
        throw new AppError(
          "ARCHIVE_FORMAT",
          `${name} changed size while packing (declared ${src.size}, observed ${src.body.length})`,
          422,
        );
      }
      counter.addRaw(src.body.length);
      entry.push(src.body, true);
    } else if (src.body) {
      let observed = 0;
      for await (const chunk of src.body) {
        if (observed + chunk.length > src.size) {
          throw new AppError(
            "ARCHIVE_FORMAT",
            `${name} changed size while packing (declared ${src.size}, observed ${observed + chunk.length})`,
            422,
          );
        }
        observed += chunk.length;
        counter.addRaw(chunk.length);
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

/* --------------------------------------------------------------- extract */

export interface ExtractPlanEntry {
  /** Jail-clean, root-relative member name (relative to the extract dir). */
  name: string;
  kind: "file" | "dir";
  /** Observed payload bytes for files (never a declared figure). */
  size: number;
  /** Permissions the ARCHIVE claimed — display only; nothing restores them. */
  archiveMode: number | null;
  mtime: string | null;
}

export interface ExtractPlan {
  entries: ExtractPlanEntry[];
  /** plan.entries[i] came from member number memberIndexes[i] of the archive. */
  memberIndexes: number[];
  /** Directory keys to create, shallowest first, including implicit parents. */
  dirs: string[];
  skipped: SkippedMember[];
  totalBytes: number;
  /** Names present twice in the archive (last member wins; both are counted). */
  duplicates: string[];
  format: ArchiveFormat | null;
  container: ExtractContainer;
}

interface RawPlanItem {
  entry?: ExtractPlanEntry;
  skip?: SkippedMember;
  /** Index of the member this came from, so the write path can find the bytes
   *  again without re-matching names (duplicate/strip changes positions). */
  src: number;
  /** True for our own sentinel marker: seen, not extracted, not reported as a
   *  refusal (it would be noise on every single extract). */
  marker?: boolean;
}

/**
 * Name dedup + dir/file conflict detection + cap accounting, shared by both
 * containers so the two cannot drift apart.
 */
function buildPlan(items: RawPlanItem[], counter: CapCounter): ExtractPlan {
  const entries: ExtractPlanEntry[] = [];
  const memberIndexes: number[] = [];
  const skipped: SkippedMember[] = [];
  const duplicates: string[] = [];
  const byName = new Map<string, number>();
  const files = new Set<string>();
  const dirs = new Set<string>();
  let totalBytes = 0;
  for (const item of items) {
    counter.time();
    if (item.marker) continue;
    if (item.skip) {
      skipped.push(item.skip);
      continue;
    }
    const entry = item.entry!;
    const prior = byName.get(entry.name);
    if (prior !== undefined && entries[prior]!.kind !== entry.kind) {
      // Whichever order the writes happened in would decide the outcome, which
      // makes the archive's meaning ambiguous. Refuse; do not pick a winner.
      // (Checked BEFORE the dedupe branch below: dedupe deletes the earlier
      // kind from `files`/`dirs`, which would hide this conflict.)
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        `archive uses '${entry.name}' as both a file and a directory`,
        422,
      );
    }
    if (prior !== undefined) {
      // Same name twice: last one wins — but say so, because "why did my file
      // change" is otherwise unsolvable from the response alone.
      duplicates.push(entry.name);
      const old = entries[prior];
      entries.splice(prior, 1);
      memberIndexes.splice(prior, 1);
      if (old) {
        byName.delete(old.name);
        files.delete(old.name);
        dirs.delete(old.name);
        if (old.kind === "file") totalBytes -= old.size;
      }
    }
    // (Cross-kind conflict already refused above, before dedupe removed the
    //  earlier entry from files/dirs; implicit-parent collisions are the only
    //  remaining shape here: "a/b" as a file AND "a/b/c" as a file.)
    if ((entry.kind === "file" && dirs.has(entry.name)) || (entry.kind === "dir" && files.has(entry.name))) {
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        `archive uses '${entry.name}' as both a file and a directory`,
        422,
      );
    }
    counter.addMember(entry.name, entry.kind === "dir");
    if (entry.kind === "file") {
      // Declared sizes are NEVER summed as truth: buildPlan budgets the plan's
      // total so a listing (dry-run) can price the extract, and the write path
      // re-counts what it actually reads (addExtracted in readZipMember).
      totalBytes += entry.size;
      if (totalBytes > counter.caps.maxExtractedBytes) {
        throw over(
          "extractedBytes",
          `${totalBytes} > ${counter.caps.maxExtractedBytes} (sum of member sizes)`,
          counter.counts(),
        );
      }
      files.add(entry.name);
    } else {
      dirs.add(entry.name);
    }
    byName.set(entry.name, entries.length);
    entries.push(entry);
    memberIndexes.push(item.src);
  }
  // Parents implied by file paths must exist even when the archive never
  // mentioned them (s3 objects have no directory members at all).
  const allDirs = new Set(dirs);
  for (const f of files) {
    for (let idx = f.lastIndexOf("/"); idx > 0; idx = f.lastIndexOf("/", idx - 1)) {
      allDirs.add(f.slice(0, idx));
    }
  }
  return {
    entries,
    memberIndexes,
    dirs: [...allDirs].sort(
      (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b),
    ),
    skipped,
    totalBytes,
    duplicates: [...new Set(duplicates)],
    format: null,
    container: "tar",
  };
}

function planFromTarMembers(members: TarMember[], counter: CapCounter): ExtractPlan {
  const items: RawPlanItem[] = members.map((m, i) => {
    const name = jailMemberName(m.name);
    if (i === 0 && m.name === TAR_SENTINEL_NAME) {
      // The marker proved the archive is ours. Restoring it as a file would
      // litter every extraction with a stray zero-length RACKMAP-TAR-V1.
      return { marker: true, src: -1 };
    }
    if (m.type === "symlink") return { skip: { name, reason: "symlink" as const }, src: i };
    if (m.type === "hardlink") return { skip: { name, reason: "hardlink" as const }, src: i };
    return { src: i,
      entry: {
        name,
        kind: m.type === "dir" ? ("dir" as const) : ("file" as const),
        size: m.size,
        archiveMode: m.mode,
        mtime: m.mtimeSec > 0 ? new Date(m.mtimeSec * 1000).toISOString() : null,
      },
    };
  });
  return buildPlan(items, counter);
}

/** Decompress + parse a tar archive (tar, tar.gz, tar.zst). */
function planTar(bytes: Uint8Array, counter: CapCounter, format: ArchiveFormat): { plan: ExtractPlan; members: TarMember[] } {
  const compression = detectCompression(bytes);
  let tarBytes = bytes;
  if (compression !== "none") {
    const maxOut = counter.caps.maxExtractedBytes;
    try {
      // maxOutputLength is the hard, pre-allocation bound: an allocator that
      // grows on demand would already have OOMed by the time we counted.
      tarBytes =
        compression === "gzip"
          ? toBytes(gunzipSync(bytes, { maxOutputLength: maxOut }))
          : toBytes(zstdDecompressSync(bytes, { maxOutputLength: maxOut } as never));
    } catch (err) {
      if (err instanceof AppError) throw err;
      // zlib's own pre-allocation cap fired: that IS the extractedBytes limit
      // speaking, not corruption. Saying 422 here would send the operator to
      // the wrong fix (re-creating the archive instead of raising the cap).
      if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
        throw over(
          "extractedBytes",
          `decompressed stream would exceed FILES_MAX_EXTRACTED_BYTES ${maxOut}`,
          counter.counts(),
        );
      }
      throw new AppError(
        "ARCHIVE_FORMAT",
        `${compression} stream is unreadable (truncated or corrupt): ${safeErrorDetail(err)}`,
        422,
      );
    }
    counter.addExtracted(tarBytes.length, bytes.length);
  }
  const members = parseTar(tarBytes, { requireSentinel: true });
  const plan = planFromTarMembers(members, counter);
  plan.format = format;
  plan.container = "tar";
  // No second accounting pass for the payload: a tar's member bytes ARE part of
  // tarBytes.length above, so counting them again would halve the effective
  // FILES_MAX_EXTRACTED_BYTES for tar while leaving zip at face value. The zip
  // path has to budget up front precisely because it inflates at write time.
  return { plan, members };
}

/* -------------------------------------------- zip: reader we can put caps in */

interface ZipMember {
  name: string;
  /** Offset of the member payload (after the local header's name+extra). */
  dataStart: number;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
  /** Central-directory CRC-32; verified against the bytes we actually read. */
  crc: number;
  /** Unix mode from the external attributes (0 when a tool wrote none). */
  mode: number;
  isDir: boolean;
}

/**
 * Read a zip's CENTRAL DIRECTORY only — no payload is inflated, so `?dryRun`
 * costs one pass over the end of the file.
 *
 * This is hand-rolled rather than `unzipSync` for three reasons that are all
 * about caps: fflate's reader inflates everything before you see it (so a bomb
 * would already be unpacked), it does not verify the CRC it writes (a corrupted
 * member would silently extract as corrupted content, which we refuse to do),
 * and it gives no per-member hook to apply observed-byte or deadline limits. The
 * central directory is a fixed table of little-endian fields; PKZIP's APPNOTE
 * §4.3.16 is short enough to implement exactly, and refusing the parts we do not
 * implement (zip64, encryption, foreign methods) is the same policy the tar
 * parser runs.
 */
export function readZipCentralDirectory(bytes: Uint8Array): ZipMember[] {
  if (bytes.length < 22) throw new AppError("ARCHIVE_FORMAT", "zip is shorter than an end-of-central-directory record", 422);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 65_557); // 22 + the 65 535-byte comment maximum
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (view.getUint32(i, true) === 0x0605_4b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new AppError("ARCHIVE_FORMAT", "no end-of-central-directory record — truncated or not a zip", 422);
  }
  const disk = view.getUint16(eocd + 4, true);
  const count = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new AppError(
      "ARCHIVE_UNSUPPORTED",
      "zip64 and multi-disk archives are not supported; re-create with RackMap or split the archive",
      422,
    );
  }
  if (cdOffset + cdSize > bytes.length) {
    throw new AppError("ARCHIVE_FORMAT", "central directory extends past the end of the file", 422);
  }
  const members: ZipMember[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x0201_4b50) {
      throw new AppError("ARCHIVE_FORMAT", `bad central-directory entry at offset ${p}`, 422);
    }
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true) >>> 0;
    const compressedSize = view.getUint32(p + 20, true);
    const uncompressedSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const externalAttrs = view.getUint32(p + 38, true) >>> 0;
    const localOffset = view.getUint32(p + 42, true) >>> 0;
    const rawName = new TextDecoder("utf-8", { fatal: false }).decode(
      bytes.subarray(p + 46, p + 46 + nameLen),
    );
    if (flags & 0x1) {
      throw new AppError("ARCHIVE_UNSUPPORTED", `encrypted zip member is not supported: ${rawName}`, 422);
    }
    if (method !== 0 && method !== 8) {
      // 1-6, 9, 12, 14, 93, 98…: every other method in existence. A zip member
      // we cannot inflate is a partially-extracted tree, so refuse the archive.
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        `zip compression method ${method} is not supported (only stored and deflate): ${rawName}`,
        422,
      );
    }
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x0403_4b50) {
      throw new AppError("ARCHIVE_FORMAT", `zip member '${rawName}' points outside the file`, 422);
    }
    // The local header's own name/extra lengths decide where the payload
    // starts, and they may legally differ from the central directory's.
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > bytes.length) {
      throw new AppError("ARCHIVE_FORMAT", `zip member '${rawName}' is truncated`, 422);
    }
    const mode = (externalAttrs >>> 16) & 0xffff;
    members.push({
      name: rawName,
      dataStart,
      compressedSize,
      uncompressedSize,
      method,
      crc,
      mode,
      isDir: rawName.endsWith("/") || (mode & 0xf000) === 0x4000,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return members;
}

const S_IFMT = 0xf000;

function planZipFrom(members: ZipMember[], _bytes: Uint8Array, counter: CapCounter, format: ArchiveFormat): ExtractPlan {
  const items: RawPlanItem[] = members.map((m, i) => {
    const name = jailMemberName(m.name);
    const kind = m.mode & S_IFMT;
    if (kind === 0xa000) return { skip: { name, reason: "symlink" as const }, src: i };
    if (kind === 0x2000 || kind === 0x6000 || kind === 0x1000) {
      // device / block device / fifo — no such thing belongs in a file root.
      return { skip: { name, reason: "unsupported-entry-type" as const }, src: i };
    }
    return { src: i,
      entry: {
        name,
        kind: m.isDir ? ("dir" as const) : ("file" as const),
        // For a listing this is the tool's declared size, which we treat as a
        // BUDGET only; the write path verifies the observed length instead.
        size: m.isDir ? 0 : m.uncompressedSize,
        archiveMode: m.mode ? m.mode & 0o7777 : null,
        mtime: null,
      },
    };
  });
  const plan = buildPlan(items, counter);
  plan.format = format;
  plan.container = "zip";
  return plan;
}

/** Inflate/copy one zip member, verifying CRC and counting OBSERVED bytes. */
function readZipMember(bytes: Uint8Array, m: ZipMember, counter: CapCounter): Uint8Array {
  const raw = bytes.subarray(m.dataStart, m.dataStart + m.compressedSize);
  let out: Uint8Array;
  if (m.method === 0) {
    // Stored: the payload IS the content, and `compressedSize` bytes of a file
    // we already hold are observed by construction.
    out = new Uint8Array(raw);
  } else {
    const budget = counter.caps.maxExtractedBytes - counter.extractedBytes;
    if (budget <= 0) {
      throw over("extractedBytes", `no budget left for ${m.name}`, counter.counts());
    }
    try {
      out = inflateRawBounded(raw, budget);
    } catch (err) {
      if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
        throw over("extractedBytes", `member '${m.name}' inflates past the ${budget}-byte budget`, counter.counts());
      }
      throw new AppError(
        "ARCHIVE_FORMAT",
        `zip member '${m.name}' does not inflate: ${safeErrorDetail(err)}`,
        422,
      );
    }
  }
  counter.addExtracted(out.length, m.compressedSize);
  if (m.uncompressedSize !== out.length) {
    throw new AppError(
      "ARCHIVE_FORMAT",
      `zip member '${m.name}' claims ${m.uncompressedSize} bytes and holds ${out.length}`,
      422,
    );
  }
  const got = crc32(Buffer.from(out.buffer, out.byteOffset, out.length), 0) >>> 0;
  if (got !== m.crc) {
    // fflate would have handed back corrupted bytes happily; we do not extract
    // content we cannot prove arrived intact.
    throw new AppError(
      "ARCHIVE_FORMAT",
      `zip member '${m.name}' fails its CRC-32 check (${got.toString(16)} != ${m.crc.toString(16)})`,
      422,
    );
  }
  return out;
}

/** inflateRaw with a hard output bound (zlib's own pre-allocation cap). */
function inflateRawBounded(raw: Uint8Array, maxOutput: number): Uint8Array {
  return toBytes(inflateRawSync(raw, { maxOutputLength: maxOutput }));
}

/* ------------------------------------------------------------ public face */

export interface ExtractInput {
  /** Whole archive as uploaded/read (compressed). Bounded upstream by the cap. */
  bytes: Uint8Array;
  /** Name decides the container; magic decides the codec. */
  filename: string;
  caps?: Partial<ArchiveCaps>;
  /** Drop N leading path components from every member (a `project/…` tarball). */
  stripComponents?: number;
  /** Refuse instead of skipping symlink/hardlink members (fm-jobs hardening). */
  refuseLinks?: boolean;
}

export interface PlannedExtract {
  plan: ExtractPlan;
  counter: CapCounter;
  /** Payload of plan.entries[i]; only valid for kind === "file". */
  bytesAt(index: number): Uint8Array;
}

/**
 * Parse an archive into an extraction plan WITHOUT writing a byte anywhere.
 * `POST /extract?dryRun=true` answers with exactly this object, so the preview
 * an operator approved and the write that follows are the same computation.
 */
export function planExtract(input: ExtractInput): PlannedExtract {
  const caps = archiveCaps(input.caps ?? {});
  const counter = new CapCounter(caps);
  counter.addArchive(input.bytes.length);
  const container = extractContainerFromName(input.filename);
  if (container === null) {
    throw new AppError(
      "ARCHIVE_UNSUPPORTED",
      `cannot tell the archive format from '${input.filename}' — name it .tar, .tar.gz, .tgz, .tar.zst, .tzst or .zip`,
      422,
    );
  }
  const format = formatFromName(input.filename)!;
  let plan: ExtractPlan;
  let bytesAt: (i: number) => Uint8Array;
  if (container === "zip") {
    if (detectCompression(input.bytes) !== "none") {
      // gzip-of-a-zip is a real thing people make; accepting it would mean the
      // name-driven container rule has an exception, and exceptions rot.
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        "a zip wrapped in gzip or zstd is not accepted — decompress it first",
        422,
      );
    }
    const members = readZipCentralDirectory(input.bytes);
    plan = planZipFrom(members, input.bytes, counter, format);
    bytesAt = (i) => readZipMember(input.bytes, members[plan.memberIndexes[i]!]!, counter);
  } else {
    const { plan: tarPlan, members } = planTar(input.bytes, counter, format);
    plan = tarPlan;
    bytesAt = (i) => members[plan.memberIndexes[i]!]!.data;
  }
  if ((input.stripComponents ?? 0) > 0) applyStrip(plan, input.stripComponents!);
  if (input.refuseLinks && plan.skipped.length > 0) {
    throw new AppError(
      "ARCHIVE_UNSUPPORTED",
      `archive contains ${plan.skipped.length} symlink/hardlink member(s); refusing (--refuse)`,
      422,
    );
  }
  return { plan, counter, bytesAt };
}

/** Extract a shared leading component from every member (tarball ergonomics). */
function applyStrip(plan: ExtractPlan, n: number): void {
  const strip = (name: string): string | null => {
    const parts = name.split("/");
    if (parts.length <= n) return null; // member would be stripped away entirely
    return parts.slice(n).join("/");
  };
  const keptEntries: ExtractPlanEntry[] = [];
  const keptIndexes: number[] = [];
  const seen = new Set<string>();
  plan.entries.forEach((e, i) => {
    const stripped = strip(e.name);
    if (stripped === null || stripped === "") {
      plan.skipped.push({ name: e.name, reason: "unsupported-entry-type" });
      return;
    }
    if (seen.has(stripped)) {
      plan.duplicates.push(stripped);
      return; // stripping collided two members; first wins, loudly
    }
    seen.add(stripped);
    keptEntries.push({ ...e, name: stripped });
    keptIndexes.push(plan.memberIndexes[i]!);
  });
  plan.entries = keptEntries;
  plan.memberIndexes = keptIndexes;
  plan.duplicates = [...new Set(plan.duplicates)];
  plan.dirs = [...new Set(plan.dirs.map((d) => strip(d) ?? "").filter(Boolean))].sort(
    (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b),
  );
}

export interface ExtractWriteResult {
  files: number;
  dirs: number;
  bytes: number;
  skipped: SkippedMember[];
  duplicates: string[];
  /** Members that could not be written (parent refused, disk full, …). */
  failed: { name: string; reason: string }[];
  /** Some members wrote and some failed. Never presented as success. */
  partial: boolean;
}

/**
 * Write a plan through a VFS. fm-core's adapters own the `.part`-then-rename
 * convention (local), the prefix truth (s3) and the sftp jail (ssh); this
 * function adds nothing but ordering: shallowest directories first (a file's
 * parent must exist), duplicates already collapsed last-wins, symlink members
 * already skipped. `partial` is reported honestly when member N fails after
 * member N-1 succeeded — an extract that half-happened must never read as a
 * success in the audit log.
 */
export async function writeExtraction(
  vfs: Vfs,
  destDir: string,
  planned: PlannedExtract,
  opts: { signal?: AbortSignal } = {},
): Promise<ExtractWriteResult> {
  const { plan, counter, bytesAt } = planned;
  const failed: { name: string; reason: string }[] = [];
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  // s3 has no directories to create — mkdir there is a marker object we do NOT
  // want littering the bucket (fm-core documents this). local/ssh get real dirs.
  const wantMkdir = vfs.capabilities.mkdir && !vfs.capabilities.virtualDirs && !!vfs.mkdir;
  for (const dir of plan.dirs) {
    counter.time();
    if (opts.signal?.aborted) throw new AppError("CONFLICT", "extract cancelled", 409);
    if (!wantMkdir) continue;
    try {
      if ((await vfs.stat!(joinRel(destDir, dir))) === null) {
        await vfs.mkdir!(joinRel(destDir, dir), { signal: opts.signal });
      }
      dirs += 1;
    } catch (err) {
      if (!opts.signal?.aborted) failed.push({ name: dir, reason: safeErrorDetail(err, "mkdir failed") });
    }
  }
  for (let i = 0; i < plan.entries.length; i++) {
    const entry = plan.entries[i]!;
    if (entry.kind !== "file") continue;
    counter.time();
    if (opts.signal?.aborted) throw new AppError("CONFLICT", "extract cancelled", 409);
    try {
      const data = bytesAt(i);
      await vfs.write!(joinRel(destDir, entry.name), Buffer.from(data.buffer, data.byteOffset, data.length), {
        signal: opts.signal,
      });
      files += 1;
      bytes += data.length;
    } catch (err) {
      if (err instanceof AppError && err.code === "ARCHIVE_LIMIT") throw err;
      failed.push({ name: entry.name, reason: safeErrorDetail(err, "write failed") });
    }
  }
  return {
    files,
    dirs,
    bytes,
    skipped: plan.skipped,
    duplicates: plan.duplicates,
    failed,
    partial: failed.length > 0 && files + dirs > 0,
  };
}

export interface CompressArchive {
  body: ReadableStream<Uint8Array>;
  counter: CapCounter;
  stats: CompressStats;
  /** Resolves with final byte counts; the ONLY honest place for totals. */
  done: Promise<{ bytes: number; files: number; dirs: number }>;
}

/**
 * Pack a tree. `sources` is consumed lazily; nothing buffers the archive.
 * The route streams `body` straight to the response (download-as-archive) or
 * into `vfs.write` (compress-to-root); the caller decides which.
 */
export function compressArchive(
  format: ArchiveFormat,
  sources: AsyncIterable<ArchiveSource>,
  caps: Partial<ArchiveCaps> = {},
): CompressArchive {
  const counter = new CapCounter(archiveCaps(caps));
  const stats: CompressStats = { files: 0, dirs: 0, skipped: [], atomic: true };
  const raw =
    format === "zip" ? zipBlocks(sources, counter, stats) : tarBlocks(sources, counter, stats, format === "tar");
  const iter: AsyncGenerator<Uint8Array> =
    format === "tar.gz" || format === "tar.zst" ? compressBlocks(format, raw, counter) : raw;
  let settle!: (v: { bytes: number; files: number; dirs: number }) => void;
  let fail!: (err: unknown) => void;
  const done = new Promise<{ bytes: number; files: number; dirs: number }>((res, rej) => {
    settle = res;
    fail = rej;
  });
  done.catch(() => undefined); // a body nobody reads must not become an unhandled rejection
  const reader = iter[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.next();
        if (next.done) {
          settle({ bytes: counter.archiveBytes, files: stats.files, dirs: stats.dirs });
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (err) {
        fail(err);
        controller.error(err);
      }
    },
    cancel(reason) {
      void reader.return?.(undefined as never);
      fail(new AppError("CONFLICT", `archive stream cancelled: ${String(reason)}`, 409));
    },
  });
  return { body, counter, stats, done };
}

/** Buffer an entire generated archive (small trees, tests, jobs writing blobs). */
export async function collectStream(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
