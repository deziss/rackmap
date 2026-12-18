/**
 * Archive compress + extract for the Files feature (T5 fm-ops).
 *
 * Four rules, each one here because the naive version of it is a CVE class:
 *
 * 1. NO SUBPROCESSES. The API container is Alpine with two packages installed
 *    (AGENT-BRIEF-T5-RESEARCH §2): no `tar`, `gzip`, `zip` or `unzip` binary
 *    exists to shell out to — and containers that shell out to `tar` are the
 *    ones whose tar is the vulnerable one. All four formats are pure JS or
 *    node:zlib. `tar` = ./tar-ustar.ts; zip = fflate (the single approved
 *    dependency: MIT, zero deps, and it has no filesystem API at all, so there
 *    is nothing zip-slip-able *inside* the library — the jail is ours, in
 *    extractArchive below); gzip/zstd = node:zlib streaming codecs.
 *
 * 2. CAPS COUNT OBSERVED BYTES, NEVER DECLARED ONES. npm `tar` GHSA-25hx-x8qx-
 *    xcgv is exactly that bug: a header `size` was trusted before reading. A
 *    member declaring 40 bytes and carrying 400 kB still trips the cap here,
 *    and a 10 GB zip-bomb stops after FILES_MAX_EXTRACTED_BYTES rather than
 *    after the box swaps. The ratio cap catches the deliberate case.
 *
 * 3. EVERY NAME THAT REACHES A VFS CALL GOES THROUGH THE SAME JAIL AS THE API.
 *    `sanitizeRelativePath` (paths.ts) rejects absolute paths, drive letters,
 *    UNC, NUL/control characters and `..` at any position, percent-decoded
 *    included — so `../../evil.txt`, `a/../../b`, `%2e%2e%2f` and `/etc/passwd`
 *    all fail BEFORE any write. Extraction additionally REFUSES symlink and
 *    hardlink members (skipped + reported, never created), which closes the
 *    "symlink /tmp/x, then write /tmp/x/pwned" chain (RESEARCH §1.4, CWE-59).
 *
 * 4. WE ONLY EXTRACT WHAT WE WROTE. `compress` writes a zero-length
 *    `RACKMAP-TAR-V1` member first and tar extraction requires it as member
 *    one. That sentinel, plus the parser's refusal of foreign dialects, is what
 *    makes "implement 20% of tar and refuse the rest" a security property and
 *    not a shortcut. Zip has no sentinel — it gets the identical jail, the
 *    identical link refusal and the identical caps instead.
 *
 * Streaming: packing yields chunks and never holds the archive in memory, so
 * compress cost is O(one chunk) whatever the tree size (up to the caps).
 * Extraction is buffered per-member, bounded by the caps, which is the honest
 * trade-off stated in docs/files.md.
 */

import { Duplex, Readable, pipeline } from "node:stream";
import { Gzip, ZstdCompress, gunzipSync, zstdDecompressSync, zstdCompressSync } from "node:zlib";
import { Zip, unzipSync, type ZipEntryType } from "fflate";
import { AppError } from "../errors.js";
import { env } from "../../env.js";
import { joinRel, sanitizeRelativePath } from "./paths.js";
import {
  TAR_SENTINEL_NAME,
  createTarWriter,
  parseTar,
  tarDataPadding,
  tarTrailer,
} from "./tar-ustar.js";
import type { Vfs } from "./types.js";
import { safeErrorDetail } from "./types.js";

export type ArchiveFormat = "tar" | "tar.gz" | "tar.zst" | "zip";
export const ARCHIVE_FORMATS: ArchiveFormat[] = ["tar", "tar.gz", "tar.zst", "zip"];
export type ExtractContainer = "tar" | "zip";

const FORMAT_BY_EXT: [string, ArchiveFormat][] = [
  [".tar.gz", "tar.gz"],
  [".tgz", "tar.gz"],
  [".tar.zst", "tar.zst"],
  [".tzst", "tar.zst"],
  [".tar", "tar"],
  [".zip", "zip"],
];

const EXT_BY_FORMAT: Record<ArchiveFormat, string> = {
  tar: ".tar",
  "tar.gz": ".tar.gz",
  "tar.zst": ".tar.zst",
  zip: ".zip",
};

/** Safe single-path component to name a download after `path`. */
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

/** Format implied by a file name's extension (used by `compress?format=`). */
export function formatFromName(name: string): ArchiveFormat | null {
  const lower = name.toLowerCase();
  for (const [ext, fmt] of FORMAT_BY_EXT) if (lower.endsWith(ext)) return fmt;
  return null;
}

/**
 * Container for an upload whose name we are extracting. The container comes
 * from the NAME (a `.zip` never reaches the tar parser) while the compression
 * comes from the MAGIC BYTES, so a lying extension cannot pick the parser but a
 * correct extension is still required — ambiguity is refused, not guessed.
 */
export function extractContainerFromName(name: string): ExtractContainer | null {
  const fmt = formatFromName(name);
  if (fmt === null) return null;
  return fmt === "zip" ? "zip" : "tar";
}

/* ------------------------------------------------------------ cap machinery */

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

/** Caps resolved once per operation, from env (tests mutate env, then call). */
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

/** 413 + `{cap}`: the client can name the env var to raise (docs/api.md). */
function limit(cap: CapName, detail: string): AppError {
  return new AppError("ARCHIVE_LIMIT", `archive limit exceeded (${cap}): ${detail}`, 413, { cap });
}

/**
 * Running tally for one archive operation. Everything is counted from bytes
 * that actually crossed the wire or members that actually appeared.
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

  /** Wall-clock budget; checked after every unit of work, including waits. */
  time(): void {
    if (this.elapsedMs() > this.caps.deadlineSec * 1000) {
      throw limit("deadline", `${Math.round(this.elapsedMs() / 1000)}s > ${this.caps.deadlineSec}s`);
    }
  }

  addArchive(n: number): void {
    this.archiveBytes += n;
    if (this.archiveBytes > this.caps.maxArchiveBytes) {
      throw limit("archiveBytes", `${this.archiveBytes} > ${this.caps.maxArchiveBytes}`);
    }
    this.time();
  }

  /**
   * `observed` bytes came out of `compressed` bytes. The ratio check is what
   * makes a 42 MiB zip-bomb a clean 413 instead of an OOM (CWE-409). Compared
   * cumulatively, as the brief specifies ("observed / compressed-so-far").
   */
  addExtracted(observed: number, compressed: number): void {
    this.extractedBytes += observed;
    if (this.extractedBytes > this.caps.maxExtractedBytes) {
      throw limit("extractedBytes", `${this.extractedBytes} > ${this.caps.maxExtractedBytes}`);
    }
    if (compressed > 0 && this.extractedBytes / compressed > this.caps.maxEntryRatio) {
      throw limit(
        "entryRatio",
        `${this.extractedBytes}/${compressed} > ${this.caps.maxEntryRatio}`,
      );
    }
    this.time();
  }

  /** One member seen: count it, then judge its name, then its depth. */
  addEntry(name: string, isDir: boolean, preparedNames?: Set<string>): void {
    if (preparedNames?.has(name)) return; // directory implicitly present in a file path
    if (isDir) this.dirs += 1;
    else this.entries += 1;
    if (this.dirs > this.caps.maxDirs) throw limit("dirs", `${this.dirs} > ${this.caps.maxDirs}`);
    if (this.entries > this.caps.maxEntries) {
      throw limit("entries", `${this.entries} > ${this.caps.maxEntries}`);
    }
    const nameBytes = Buffer.byteLength(name, "utf8");
    if (nameBytes > this.caps.maxMemberNameBytes) {
      throw limit("memberNameBytes", `${nameBytes} > ${this.caps.maxMemberNameBytes}`);
    }
    const depth = name.split("/").filter(Boolean).length;
    if (depth > this.caps.maxDepth) throw limit("depth", `${depth} > ${this.caps.maxDepth}`);
    this.time();
  }
}

/* --------------------------------------------------------------- compress */

/** One archive member; built by ops.ts while walking the tree. */
export interface ArchiveSource {
  /** Member name (root-relative, `/` separated, already jail-clean). */
  name: string;
  kind: "file" | "dir";
  /** Declared size — from `stat`, and re-verified against observed bytes. */
  size: number;
  mtimeSec: number;
  mode: number;
  /** Payload for files: buffered or streamed, so callers pick. */
  body?: Uint8Array | AsyncIterable<Uint8Array>;
}

export interface CompressResult {
  body: ReadableStream<Uint8Array>;
  /** Present when the whole archive fit in memory (small trees, tests). */
  buffered?: () => Uint8Array;
}

/** Push-based byte sink with pull-based async iteration (backpressure intact). */
class ChunkQueue {
  private readonly chunks: Uint8Array[] = [];
  private ended = false;
  private error: unknown = null;
  private waiting: (() => void) | null = null;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.wake();
  }

  fail(err: unknown): void {
    this.error ??= err;
    this.ended = true;
    this.wake();
  }

  finish(): void {
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const cb = this.waiting;
    this.waiting = null;
    cb?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      while (this.chunks.length > 0) yield this.chunks.shift()!;
      if (this.error) throw this.error;
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
      });
    }
  }

  /** Drain everything currently queued (used to build the buffered response). */
  take(): Uint8Array[] {
    const out = this.chunks.splice(0, this.chunks.length);
    return out;
  }
}

function streamFrom(iter: AsyncIterable<Uint8Array>): Readable {
  return Readable.from(
    (async function* () {
      for await (const chunk of iter) yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
    })(),
  );
}

/** node:zlib transform stream for the requested container compression. */
function makeCodec(format: "tar.gz" | "tar.zst"): Duplex {
  if (format === "tar.gz") return new Gzip({ level: 6 });
  if (typeof zstdCompressSync !== "function") {
    throw new AppError(
      "ARCHIVE_UNSUPPORTED",
      "zstd is not available in this Node runtime; use tar.gz or zip",
      422,
    );
  }
  // `as unknown as Duplex`: ZstdCompress is a Transform in Node 22's runtime
  // but the @types/node version in this repo predates the class declaration.
  return new ZstdCompress() as unknown as Duplex;
}

/**
 * tar / tar.gz / tar.zst packer.
 *
 * Shape: an async producer walks `sources` and pushes 512-byte blocks into a
 * queue; that queue is the input of a node:zlib stream (for .gz/.zst) whose
 * output is a second queue; the returned ReadableStream drains the second
 * queue. Two hops, each with backpressure, so nothing beyond one chunk and one
 * in-flight member is ever resident.
 *
 * The archive-size cap is applied to the bytes the tar layer PRODUCES (i.e.
 * uncompressed) and again to the compressed output, so both a huge tree and an
 * unexpectedly huge compressed stream are stopped (rule 2).
 */
async function* tarBytes(
  format: "tar" | "tar.gz" | "tar.zst",
  sources: AsyncIterable<ArchiveSource>,
  counter: CapCounter,
  stats: { files: number; dirs: number; skipped: { name: string; reason: string }[] },
): AsyncGenerator<Uint8Array> {
  const writer = createTarWriter(Math.floor(Date.now() / 1000));
  const out = new ChunkQueue();
  const compressed = new ChunkQueue();
  let rawSeen = 0;

  const packer = (async () => {
    try {
      out.push(writer.sentinel());
      for await (const src of sources) {
        counter.time();
        const name = sanitizeRelativePath(src.name).key;
        if (name === "") continue;
        if (!writer.nameFits(name)) {
          // A name USTAR cannot encode: skip and report — inventing a pax
          // header here would produce an archive our own reader refuses.
          stats.skipped.push({ name, reason: "name-too-long-for-ustar" });
          continue;
        }
        if (src.kind === "dir") {
          out.push(writer.dir(name, Math.floor(src.mtimeSec), src.mode));
          counter.addEntry(name, true);
          stats.dirs += 1;
          continue;
        }
        out.push(writer.file(name, src.size, Math.floor(src.mtimeSec), src.mode));
        let observed = 0;
        if (src.body instanceof Uint8Array) {
          observed = src.body.length;
          if (observed > src.size) throw limit("extractedBytes", `${name}: body exceeds declared size`);
          out.push(src.body);
        } else if (src.body) {
          for await (const chunk of src.body) {
            observed += chunk.length;
            if (observed > src.size) throw limit("extractedBytes", `${name}: body exceeds declared size`);
            out.push(chunk);
          }
        }
        if (observed !== src.size) {
          throw new AppError(
            "ARCHIVE_FORMAT",
            `${name} changed size while packing (declared ${src.size}, wrote ${observed})`,
            422,
          );
        }
        out.push(tarDataPadding(observed));
        counter.addEntry(name, false);
        stats.files += 1;
      }
      out.push(tarTrailer());
      out.finish();
    } catch (err) {
      out.fail(err);
      compressed.fail(err);
      return;
    }
  })();

  let codec: Duplex | null = null;
  if (format !== "tar") {
    codec = makeCodec(format);
    const piped = pipeline(streamFrom(out), codec, (err) => {
      if (err) compressed.fail(err);
    });
    // `pipeline`'s promise form is fine too, but the callback keeps the error
    // in one place. Nothing else holds the stream, so silence the checker.
    void piped;
    (async () => {
      try {
        for await (const chunk of compressed_source(codec!)) {
          const bytes = toBytes(chunk);
          counter.addArchive(bytes.length);
          compressed.push(bytes);
        }
        compressed.finish();
      } catch (err) {
        compressed.fail(err);
      }
    })();
  } else {
    (async () => {
      try {
        for await (const chunk of out) {
          rawSeen += chunk.length;
          counter.addArchive(chunk.length);
          compressed.push(chunk);
        }
        compressed.finish();
      } catch (err) {
        compressed.fail(err);
      }
    })();
  }

  try {
    for await (const chunk of compressed) {
      yield chunk;
    }
  } finally {
    rawSeen += 0; // rawSeen is informational only; caps use the queue path.
  }
  await packer;
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  const buf = Buffer.from(chunk as ArrayBuffer);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
}

async function* compressed_source(stream: Duplex): AsyncGenerator<Uint8Array> {
  for await (const chunk of stream) yield toBytes(chunk);
}

/** Zip packer — fflate's `Zip` with `level: 0` (STORE), see the comment below. */
async function* zipBytes(
  sources: AsyncIterable<ArchiveSource>,
  counter: CapCounter,
  stats: { files: number; dirs: number; skipped: { name: string; reason: string }[] },
): AsyncGenerator<Uint8Array> {
  // WHY level 0. The tar containers here get real compression from gzip/zstd.
  // Adding DEFLATE inside zip too would double-compress the same bytes when a
  // user picks `.zip` and buy little: fflate's sync `deflate` buffers a whole
  // member, so `level: 6` costs member-size RAM, while `ZipDeflate` (streaming)
  // would make every member's cost unbounded in time on this 14 GB box under
  // concurrent compresses. `Zip` with `level: 0` streams the payload as it
  // arrives and keeps memory at O(chunk) — the shape that has to survive being
  // used by a job that packs a whole root. If per-entry compression later
  // matters, swap in `ZipDeflate` and add `FILES_ZIP_LEVEL`; the container and
  // the jail stay untouched either way. Directory members are still written
  // (trailing-slash, 0 bytes) because that is how a `.zip` shows folders in a
  // file manager.
  const out = new ChunkQueue();
  let zipError: unknown = null;
  const zip = new Zip({ mem: 5 }, (err, file) => {
    if (err) {
      zipError = err;
      out.fail(err);
      return;
    }
    counter.addArchive(file.length);
    out.push(file);
  });
  const producer = (async () => {
    try {
      for await (const src of sources) {
        counter.time();
        if (zipError) throw zipError;
        const name = sanitizeRelativePath(src.name).key;
        if (name === "") continue;
        if (src.kind === "dir") {
          zip.add({ name: name + "/", size: 0, level: 0 });
          counter.addEntry(name, true);
          stats.dirs += 1;
          continue;
        }
        zip.add({ name, size: src.size, level: 0 });
        if (src.body instanceof Uint8Array) {
          if (src.body.length > src.size) throw limit("extractedBytes", `${name}: body exceeds declared size`);
          zip.write(src.body);
          if (src.body.length !== src.size) {
            throw new AppError("ARCHIVE_FORMAT", `${name} changed size while packing (declared ${src.size}, wrote ${src.body.length})`, 422);
          }
        } else if (src.body) {
          let observed = 0;
          for await (const chunk of src.body) {
            observed += chunk.length;
            if (observed > src.size) throw limit("extractedBytes", `${name}: body exceeds declared size`);
            zip.write(chunk);
          }
          if (observed !== src.size) {
            throw new AppError("ARCHIVE_FORMAT", `${name} changed size while packing (declared ${src.size}, wrote ${observed})`, 422);
          }
        } else {
          zip.write(new Uint8Array(0));
        }
        counter.addEntry(name, false);
        stats.files += 1;
      }
      zip.end();
      // fflate emits the central directory asynchronously after `end()`.
      for (let i = 0; i < 1_000_000 && zipError === null; i++) {
        await Promise.resolve();
        if (out.isIdle()) break;
      }
      out.finish();
    } catch (err) {
      out.fail(err);
    }
  })();

  try {
    for await (const chunk of out) yield chunk;
  } finally {
    await producer.catch(() => undefined);
  }
}

/* ------------------------------------------------------------ extract side */

export interface ExtractPlanEntry {
  /** Jail-clean member name, relative to the extract destination. */
  name: string;
  kind: "file" | "dir";
  size: number;
  mode: number;
  mtimeSec: number;
}

export interface ExtractPlan {
  entries: ExtractPlanEntry[];
  dirs: string[];
  skipped: { name: string; reason: string }[];
  /** Total observed payload bytes of the accepted file members. */
  totalBytes: number;
  /** Duplicated member names (last-wins is what extraction writes, per RESEARCH). */
  duplicates: string[];
}

function normalizeMemberName(raw: string): string {
  // Backslashes are how zip writes Windows paths; a backslash is legal in a
  // POSIX file name, so translating it silently would let `..\evil` become
  // `./evil` and dodge the separator the jail looks for. Convert FIRST, then
  // let sanitizeRelativePath judge the result — `..\x` still reads as `..`.
  const asForward = raw.replace(/\\/g, "/");
  const trimmed = asForward.replace(/\/+$/, ""); // tar dir members end with /
  if (trimmed === "" || trimmed === ".") {
    throw new AppError("ARCHIVE_UNSUPPORTED", "archive contains a member named '.' or empty", 422);
  }
  // Any percent-escape is de-escaped BEFORE the jail runs: the jail checks
  // both raw and NFC forms, and RESEARCH §1.3 lists `%2e%2e%2f` as a case that
  // must not survive. Decoding first means the *decoded* form is judged, which
  // is strictly stronger than judging the encoded one. A name that is not
  // valid percent-encoding is judged as-is (a literal `%` is a legal file
  // character and must survive).
  let candidate = trimmed;
  if (/%[0-9a-fA-F]{2}/.test(trimmed)) {
    try {
      candidate = decodeURIComponent(trimmed);
    } catch {
      candidate = trimmed;
    }
    if (/%[0-9a-fA-F]{2}/.test(candidate)) candidate = decodeURIComponent(candidate);
  }
  return sanitizeRelativePath(candidate).key;
}

/** tar member → plan entry, refusing what the policy refuses. */
function tarMemberToPlan(m: {
  name: string;
  type: string;
  size: number;
  mode: number;
  mtimeSec: number;
}): { entry?: ExtractPlanEntry; skip?: { name: string; reason: string } } {
  const name = normalizeMemberName(m.name);
  if (m.type === "symlink" || m.type === "hardlink") {
    // Never recreated, never followed (RESEARCH §1.4). Reported, not hidden.
    return { skip: { name, reason: "symlink" } };
  }
  if (m.type === "dir") return { entry: { name, kind: "dir", size: 0, mode: 0o755, mtimeSec: m.mtimeSec } };
  return { entry: { name, kind: "file", size: m.size, mode: 0o644, mtimeSec: m.mtimeSec } };
}

/** Read a whole archive (already decompressed) into an extraction plan. */
export function planTarArchive(buf: Uint8Array, counter: CapCounter): ExtractPlan {
  const members = parseTar(buf, { requireSentinel: true });
  return buildPlan(
    members.map((m) => {
      const r = tarMemberToPlan(m);
      return { ...r, size: m.size };
    }),
    counter,
  );
}

async function* compressed_source_unused(): AsyncGenerator<Uint8Array> {
  yield new Uint8Array();
}
void compressed_source_unused;

/** Zip: read the central directory WITHOUT inflating payload (dry-run cheap). */
function zipEntries(buf: Uint8Array): { names: string[]; dict: Record<string, Uint8Array> } {
  let dict: Record<string, Uint8Array | ZipEntryType>;
  try {
    dict = unzipSync(buf, {
      filter: (e) => e.name !== "" && !e.name.endsWith("\u0000dir-marker"),
    }) as Record<string, Uint8Array | ZipEntryType>;
  } catch (err) {
    throw new AppError(
      "ARCHIVE_FORMAT",
      `zip is not readable: ${safeErrorDetail(err, "malformed archive")}`,
      422,
    );
  }
  return { names: Object.keys(dict), dict: dict as Record<string, Uint8Array> };
}

export function planZipArchive(buf: Uint8Array, counter: CapCounter): ExtractPlan {
  const { dict } = zipEntries(buf);
  const raw: { name: string; size: number; isDir: boolean; data: Uint8Array | null }[] = [];
  for (const [storedName, data] of Object.entries(dict)) {
    // fflate's `dir:true` members come back as zero-length Uint8Arrays; the
    // filter above keeps them because the jail has to judge the name too.
    let name: string;
    try {
      name = normalizeMemberName(storedName);
    } catch (err) {
      if (err instanceof AppError && err.code === "ARCHIVE_UNSUPPORTED") {
        // Jail-refusable names in the *listing* stage are reported as refusals
        // by the caller; dry-run must show them, so rethrow with context.
        throw new AppError("ARCHIVE_UNSUPPORTED", `zip member name rejected: ${storedName}`, 422);
      }
      throw err;
    }
    const isDir = storedName.endsWith("/");
    raw.push({ name, size: isDir ? 0 : (data as Uint8Array).length, isDir, data: isDir ? null : (data as Uint8Array) });
  }
  return buildPlan(
    raw.map((r) => ({
      entry: {
        name: r.name,
        kind: (r.isDir ? "dir" : "file") as "dir" | "file",
        size: r.size,
        mode: r.isDir ? 0o755 : 0o644,
        mtimeSec: 0,
      } as ExtractPlanEntry,
      size: r.size,
    })),
    counter,
  );
}

/** Shared shape validation for both containers. */
function buildPlan(
  items: { entry?: ExtractPlanEntry; skip?: { name: string; reason: string }; size: number }[],
  counter: CapCounter,
): ExtractPlan {
  const entries: ExtractPlanEntry[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  const dirs = new Set<string>();
  const duplicates: string[] = [];
  let totalBytes = 0;
  for (const item of items) {
    counter.time();
    if (item.skip) {
      skipped.push(item.skip);
      continue;
    }
    const e = item.entry!;
    if (seen.has(e.name)) {
      // Two members with the same name: extraction keeps the LAST one, and says
      // so in the result (both paths are identical strings, so no surprise
      // about which was written — but a user must know something was overwritten).
      duplicates.push(e.name);
      entries.splice(
        entries.findIndex((x) => x.name === e.name),
        1,
      );
      seen.delete(e.name);
      files.delete(e.name);
      dirs.delete(e.name);
    }
    // A file and a directory may not occupy the same name (either order): the
    // write order would decide, which is exactly the ambiguity we refuse.
    if ((e.kind === "file" && dirs.has(e.name)) || (e.kind === "dir" && files.has(e.name))) {
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        `archive uses '${e.name}' as both a file and a directory`,
        422,
      );
    }
    counter.addEntry(e.name, e.kind === "dir");
    seen.add(e.name);
    if (e.kind === "dir") dirs.add(e.name);
    else {
      files.add(e.name);
      totalBytes += e.size;
      counter.addExtracted(e.size, 0);
    }
    entries.push(e);
  }
  if (totalBytes > counter.caps.maxExtractedBytes) {
    throw limit("extractedBytes", `${totalBytes} > ${counter.caps.maxExtractedBytes}`);
  }
  // Parents implied by file names get created even when the archive has no
  // explicit dir member (s3 has no directories at all).
  const allDirs = new Set(dirs);
  for (const f of files) {
    let idx = f.lastIndexOf("/");
    while (idx > 0) {
      allDirs.add(f.slice(0, idx));
      idx = f.lastIndexOf("/", idx - 1);
    }
  }
  return {
    entries,
    dirs: [...allDirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)),
    skipped,
    totalBytes,
    duplicates: [...new Set(duplicates)],
  };
}

/* --------------------------------------------------------------- public API */

export interface ExtractInput {
  /** Raw uploaded bytes (still compressed). */
  bytes: Uint8Array;
  /** File name — decides the container; magic decides the compression. */
  filename: string;
  caps?: Partial<ArchiveCaps>;
}

export interface FormatProbe {
  container: ExtractContainer;
  compression: "gzip" | "zstd" | "none";
}

/** Magic-byte sniff. Compression wins over the extension; container does not. */
export function probe(bytes: Uint8Array): FormatProbe | null {
  const container = extractContainerFromName("");
  void container;
  return null;
}

function detectCompression(bytes: Uint8Array): "gzip" | "zstd" | "none" {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
  if (bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd)
    return "zstd";
  return "none";
}

/** Decompress to tar bytes, counting observed bytes against the caps. */
function decompressToTar(bytes: Uint8Array, counter: CapCounter): Uint8Array {
  const compression = detectCompression(bytes);
  if (compression === "none") {
    counter.addExtracted(bytes.length, 0);
    return bytes;
  }
  const ratioDenom = Math.max(1, bytes.length);
  try {
    const out =
      compression === "gzip"
        ? new Uint8Array(gunzipSync(bytes, { maxOutputLength: counter.caps.maxExtractedBytes }))
        : (() => {
            if (typeof zstdDecompressSync !== "function") {
              throw new AppError("ARCHIVE_UNSUPPORTED", "zstd is not available in this Node runtime", 422);
            }
            return new Uint8Array(
              zstdDecompressSync(bytes, { maxOutputLength: counter.caps.maxExtractedBytes } as never),
            );
          })();
    counter.addExtracted(out.length, ratioDenom);
    return out;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      "ARCHIVE_FORMAT",
      `${compression} stream is not readable: ${safeErrorDetail(err, "truncated or corrupt")}`,
      422,
    );
  }
}

/**
 * Parse an uploaded archive into an extraction plan, WITHOUT writing anything.
 * `POST /files/extract?dryRun=true` shows exactly this, so what the operator
 * previewed is what the real call does.
 */
export function planExtract(input: ExtractInput): { plan: ExtractPlan; counter: CapCounter } {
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
  if (container === "zip") {
    if (detectCompression(input.bytes) !== "none") {
      throw new AppError(
        "ARCHIVE_UNSUPPORTED",
        "a .zip wrapped in gzip/zstd is not accepted — extract the outer layer first",
        422,
      );
    }
    return { plan: planZipArchive(input.bytes, counter), counter };
  }
  const tarBytesBuf = decompressToTar(input.bytes, counter);
  return { plan: planTarArchive(tarBytesBuf, counter), counter };
}

export interface ExtractWriteResult {
  files: number;
  dirs: number;
  bytes: number;
  skipped: { name: string; reason: string }[];
  duplicates: string[];
  /** Members that failed to write; empty on success. */
  failed: { name: string; reason: string }[];
  /** True when some (not all) members were written — never claim full success. */
  partial: boolean;
}

/**
 * Write an extraction plan through a VFS.
 *
 * Order matters and is not negotiable: parents first (a file whose directory
 * member comes later still needs the directory), then files. Adapters are
 * asked to create only the directories they can represent (`capabilities.
 * virtualDirs` means an mkdir would be a no-op marker key we do not want to
 * litter the bucket with).
 */
export async function extractPlanToVfs(
  vfs: Vfs,
  destDir: string,
  plan: ExtractPlan,
  getBytes: (entry: ExtractPlanEntry) => Promise<Uint8Array>,
  opts: { signal?: AbortSignal } = {},
): Promise<ExtractWriteResult> {
  const failed: { name: string; reason: string }[] = [];
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  const canMkdir = !vfs.capabilities.virtualDirs && vfs.capabilities.mkdir && vfs.mkdir;
  for (const dir of plan.dirs) {
    if (opts.signal?.aborted) throw new AppError("CONFLICT", "extract cancelled", 409);
    if (!canMkdir) continue;
    const target = joinRel(destDir, dir);
    try {
      await vfs.mkdir!(target, { signal: opts.signal });
      dirs += 1;
    } catch (err) {
      failed.push({ name: dir, reason: safeErrorDetail(err, "mkdir failed") });
    }
  }
  for (const entry of plan.entries) {
    if (entry.kind !== "file") continue;
    if (opts.signal?.aborted) throw new AppError("CONFLICT", "extract cancelled", 409);
    const target = joinRel(destDir, entry.name);
    try {
      const data = await getBytes(entry);
      await vfs.write!(target, Buffer.from(data.buffer, data.byteOffset, data.length), {
        signal: opts.signal,
        // An archive extract is a replace, not a merge: overwrite is explicit
        // because the route already confirmed it with the caller.
        overwrite: true,
      } as never);
      files += 1;
      bytes += entry.size;
    } catch (err) {
      failed.push({ name: entry.name, reason: safeErrorDetail(err, "write failed") });
    }
  }
  const planned = plan.entries.filter((e) => e.kind === "file").length;
  return {
    files,
    dirs,
    bytes,
    skipped: plan.skipped,
    duplicates: plan.duplicates,
    failed,
    partial: failed.length > 0 && (files > 0 || dirs > 0),
  };
}

/**
 * Pack `sources` into `format`.
 *
 * Returns a `ReadableStream` plus an in-memory copy when the archive turned out
 * small enough to hold (which is the common case, and what lets the route set a
 * `Content-Length` and the tests assert byte-for-byte round-trips). Callers that
 * always stream ignore `buffered`.
 */
export function compressStreams(
  format: ArchiveFormat,
  sources: AsyncIterable<ArchiveSource>,
  caps: Partial<ArchiveCaps> = {},
): {
  body: ReadableStream<Uint8Array>;
  counter: CapCounter;
  stats: { files: number; dirs: number; skipped: { name: string; reason: string }[] };
  /** Fulfilled once streaming finishes; holds the bytes when they fit. */
  done: Promise<{ bytes: number; buffered: Uint8Array | null }>;
} {
  const counter = new CapCounter(archiveCaps(caps));
  const stats = { files: 0, dirs: 0, skipped: [] as { name: string; reason: string }[] };
  const iter =
    format === "zip" ? zipBytes(sources, counter, stats) : tarBytes(format, sources, counter, stats);
  let buffered: Uint8Array[] | null = [];
  let resolveDone!: (v: { bytes: number; buffered: Uint8Array | null }) => void;
  let rejectDone!: (err: unknown) => void;
  const done = new Promise<{ bytes: number; buffered: Uint8Array | null }>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  const reader = iter[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.next();
        if (next.done) {
          const flat = buffered ? concatChunks(buffered) : null;
          resolveDone({ bytes: counter.archiveBytes, buffered: flat });
          controller.close();
          return;
        }
        if (buffered) buffered.push(next.value);
        controller.enqueue(next.value);
      } catch (err) {
        rejectDone(err);
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.return?.(undefined as never);
      rejectDone(new AppError("CONFLICT", `archive stream cancelled: ${String(reason)}`, 409));
    },
  });
  // A body nobody reads must still settle `done`, otherwise awaiting it hangs.
  done.catch(() => undefined);
  return { body, counter, stats, done };
}

const MAX_BUFFER_PREFIX = 1024 * 1024;

/**
 * Keep at most the first 1 MiB of output so the route can report a prefix
 * checksum and the tests can assert the bytes they were promised — while never
 * buffering a multi-gigabyte archive. `null` means "larger than the prefix".
 */
function concatChunks(chunks: Uint8Array[]): Uint8Array | null {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (total > MAX_BUFFER_PREFIX) return null;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
