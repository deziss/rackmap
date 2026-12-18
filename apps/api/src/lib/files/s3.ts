import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  ObjectNotFoundError,
  ObjectStoreDeniedError,
  ObjectStoreUnavailableError,
  normalizePrefix,
  unscopeKey,
  type ObjectInfo,
  type ObjectStore,
} from "../object-store.js";
import { buildObjectStore, loadObjectStoreConfig } from "../../services/object-store/config.service.js";
import {
  VfsConflictError,
  VfsNotSupportedError,
  VfsNotFoundError,
  VfsQuotaError,
  VfsUnavailableError,
  safeErrorDetail,
  type Vfs,
  type VfsCapabilities,
  type VfsEntry,
  type VfsListOpts,
  type VfsListPage,
  type VfsOpenOpts,
  type VfsWriteOpts,
} from "./types.js";
import { entryFromCommonPrefix, entryFromFile, isHiddenName, sortEntries } from "./mappers.js";

/**
 * `S3Vfs` — an S3-compatible bucket (or a prefix pinned inside one) as a file root.
 *
 * It sits ON TOP of the T3-B object-store seam. Construction goes through
 * `buildObjectStore()` — the same function backup shipping uses, which seals the
 * access key out of the vault and lets `S3ObjectStore` apply the existing
 * `objectstore` outbound-HTTP rule — so Files adds no new fetch, no second SigV4
 * implementation, and no new SSRF allowlist: the policy that already governs
 * where RackMap's dumps go is exactly the policy Files browses within.
 *
 * ── What an object store cannot be (RESEARCH §9, encoded in `capabilities`) ──
 *  - **No directories.** A "dir" is a `CommonPrefixes` entry from a
 *    `delimiter=/` listing, reported as `VfsEntry.virtualDir = true` with
 *    `bytes: null` and `mtime: null` — never a fabricated "0 bytes, just now".
 *    A virtual dir cannot be renamed, emptied, deleted, or restored onto.
 *  - **No empty directories.** If nothing is stored under a prefix the prefix
 *    does not exist, so `mkdir` is a documented NO-OP SUCCESS (writing a 0-byte
 *    `dir/` marker object would confuse every other consumer of the bucket —
 *    lifecycle rules, `rclone`, the operator's own tooling).
 *  - **No atomic rename.** `rename` = copy + delete; `copy` is exposed separately
 *    so a caller that only needs another copy is never routed through the
 *    destructive path. A crash between the two leaves BOTH objects, which is
 *    recoverable; losing the copy is not.
 *  - **Copy is a GET + PUT through the seam** (v1). Server-side `CopyObject`
 *    would avoid the round-trip, but the seam buffers every GET by design, a
 *    second signing path is exactly what the seam exists to prevent, and
 *    `CopyObject` fails above 5 GB without multipart copy. Over-cap objects
 *    therefore throw rather than truncate. // NOTE(fm-ops): add a seam-level
 *    `copyViaServerSide()` if copy-heavy flows need it.
 *  - **ETag ≠ content MD5** for multipart uploads, so an ETag containing `-` is
 *    never compared against a local hash. `capabilities.cas = false` says it plainly:
 *    the version store must not treat an s3 ETag as a content hash.
 */

/** The subset of a `FileRoot` row this adapter needs (avoids a Prisma import here). */
export interface S3VfsRoot {
  s3ConfigId: number | null;
  s3Prefix: string | null;
}

export interface S3VfsOptions {
  root: S3VfsRoot;
  /** FILES_MAX_LIST — page size and hard cap for one listing call. */
  maxList: number;
  /** FILES_MAX_DOWNLOAD_MB in bytes; bounds every buffered read through this adapter. */
  maxReadBytes: number;
}

/** Names an object key cannot carry (NUL/C0/C1/DEL/bidi): not a jail decision, a key-format one. */
const FORBIDDEN_KEY_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/;

export class S3Vfs implements Vfs {
  readonly kind = "s3" as const;
  readonly capabilities: VfsCapabilities = {
    write: true,
    mkdir: true,
    rename: true,
    copy: true,
    delete: true,
    listRecursive: true,
    ranges: false,
    stat: true,
    virtualDirs: true,
    cas: false,
    // The seam speaks HTTPS itself: no local binary, and nothing on the far side
    // either (an S3 endpoint is an HTTP service, not a shell host). RESEARCH §1.
    external: [],
  };
  readonly store: ObjectStore;
  private readonly maxList: number;
  private readonly maxReadBytes: number;

  private constructor(store: ObjectStore, opts: S3VfsOptions) {
    this.store = store;
    this.maxList = opts.maxList;
    this.maxReadBytes = opts.maxReadBytes;
    // `getRange` exists on the real S3 client; the fs-backed test double streams
    // from disk instead, so partial reads are honestly reported as unavailable.
    this.capabilities.ranges = typeof store.getRange === "function";
  }

  /**
   * Resolve the configured destination and pin it to this root's prefix. The
   * global row stays the single source of endpoint/keys — a FileRoot never stores
   * a credential, and `s3Prefix` only narrows the scope it may show.
   */
  static async create(opts: S3VfsOptions): Promise<S3Vfs> {
    if (opts.root.s3ConfigId === null || opts.root.s3ConfigId === undefined) {
      throw new VfsUnavailableError("This file root has no object-storage configuration attached");
    }
    const row = await loadObjectStoreConfig();
    if (!row || row.id !== opts.root.s3ConfigId) {
      throw new VfsUnavailableError("The object-storage configuration this root points at no longer exists");
    }
    if (!row.enabled) {
      throw new VfsUnavailableError("Object storage is disabled, so this file root cannot be browsed");
    }
    const store = await buildObjectStore(row);
    // Scope: the store's own configured prefix stays owned by the seam; the root
    // pins a prefix INSIDE it. `inner` is what the wrapper passes to the delegate
    // (the delegate adds the config prefix itself), `scopedPrefix` is what the
    // wrapper reports as its own scope and what callers see in keys.
    const inner = normalizePrefix(opts.root.s3Prefix ?? "");
    const scopedPrefix = normalizePrefix(inner ? `${store.prefix}/${inner}` : store.prefix);
    const narrowed = cloneStoreWithPrefix(store, inner, scopedPrefix);
    return new S3Vfs(narrowed, opts);
  }

  /** Validated path key → object key (both are relative, slash-separated; "" = root). */
  private toKey(path: string): string {
    const p = normalizePrefix(path);
    if (p === "") return "";
    if (FORBIDDEN_KEY_CHARS.test(p)) {
      throw new VfsConflictError("Names with control characters are not representable as object keys on this backend");
    }
    return p;
  }

  private rootEntry(): VfsEntry {
    return {
      path: "",
      utf8Name: "/",
      name: "/",
      type: "dir",
      virtualDir: false,
      bytes: null,
      mtime: null,
      etag: null,
      symlink: false,
      symlinkTarget: null,
      mimeType: null,
    };
  }

  async list(dirPath: string, opts?: VfsListOpts): Promise<VfsListPage> {
    const dir = normalizePrefix(dirPath);
    const limit = Math.max(1, Math.min(opts?.limit ?? this.maxList, this.maxList));
    const includeHidden = opts?.includeHidden ?? false;
    const listingPrefix = dir === "" ? "" : `${dir}/`;
    try {
      if (this.store.listDelimited) {
        const page = await this.store.listDelimited(listingPrefix, { limit, token: opts?.token ?? null });
        const entries: VfsEntry[] = [];
        // `listDelimited` answered ONE level under `listingPrefix` and keys come
        // back relative to THIS scope, so the remainder after the listing prefix
        // is the entry name and its path is `dir` + that remainder (§9: a prefix
        // is a synthesized directory, nothing more).
        const strip = (k: string): string | null => {
          const rest = dir === "" ? k : k.startsWith(`${dir}/`) ? k.slice(dir.length + 1) : null;
          return rest && !rest.includes("/") ? rest : null;
        };
        for (const cp of page.commonPrefixes) {
          const name = strip(cp.replace(/\/$/, ""));
          if (name === null) continue;
          if (!includeHidden && isHiddenName(name)) continue;
          entries.push(entryFromCommonPrefix(dir, name));
        }
        for (const obj of page.objects) {
          const rest = strip(obj.key);
          if (rest === null) continue;
          if (!includeHidden && isHiddenName(rest)) continue;
          entries.push(entryFromFile(dir, rest, obj.bytes, obj.lastModified ? Date.parse(obj.lastModified) : null, { etag: obj.etag }));
        }
        return { entries: sortEntries(entries), nextToken: page.nextToken };
      }
      // A store without native delimited listing (the fs-backed double): recursive
      // list, group one level down. Small prefixes only — which is all the double
      // is ever pointed at.
      const flat = await this.store.list(listingPrefix, { limit: Math.min(limit * 10, 5000) });
      return pageFromFlatListing(flat, dir, limit, includeHidden);
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  async stat(path: string): Promise<VfsEntry | null> {
    const key = this.toKey(path);
    if (key === "") {
      try {
        await this.store.list("", { limit: 1 }); // "does the scope answer at all"
      } catch (err) {
        throw mapS3Error(err);
      }
      return this.rootEntry();
    }
    const dir = key.slice(0, key.lastIndexOf("/") + 1).replace(/\/$/, "");
    const name = key.slice(key.lastIndexOf("/") + 1);
    try {
      const head = await this.store.head(key);
      if (head) {
        return entryFromFile(dir, name, head.bytes, head.lastModified ? Date.parse(head.lastModified) : null, {
          etag: head.etag,
        });
      }
      // Not an object. A "directory" here means: something exists under `key/`.
      const under = await this.store.list(`${key}/`, { limit: 1 });
      return under.length > 0 ? entryFromCommonPrefix(dir, name) : null;
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  async readBytes(path: string, max: number): Promise<Buffer> {
    const key = this.toKey(path);
    if (key === "") throw new VfsConflictError("Cannot read a directory");
    const cap = Math.min(max, this.maxReadBytes);
    try {
      const head = await this.store.head(key);
      if (!head) throw new VfsNotFoundError();
      if (head.bytes > cap) {
        throw new VfsQuotaError(
          `Object is ${head.bytes} bytes, above the ${cap}-byte limit for this kind of read — download it instead`,
        );
      }
      return await this.store.get(key);
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  async read(path: string): Promise<Buffer> {
    return this.readBytes(path, this.maxReadBytes);
  }

  async open(path: string, opts?: VfsOpenOpts): Promise<ReadableStream<Uint8Array>> {
    const key = this.toKey(path);
    if (key === "") throw new VfsConflictError("Cannot read a directory");
    try {
      const range = opts?.range;
      let buf: Buffer;
      if (range && (range.start > 0 || range.end !== null && range.end !== undefined)) {
        if (!this.store.getRange) {
          throw new VfsNotSupportedError("This object store cannot answer partial reads");
        }
        buf = await this.store.getRange(key, range.start, range.end ?? null);
      } else {
        buf = await this.store.get(key);
      }
      // Buffer → stream: the seam buffers object GETs by design (honest limitation
      // it shares with backup shipping), bounded by the ceilings checked here.
      return Readable.toWeb(Readable.from(buf)) as unknown as WebReadableStream<Uint8Array> as ReadableStream<Uint8Array>;
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  async write(path: string, data: Buffer | ReadableStream<Uint8Array>, opts?: VfsWriteOpts): Promise<VfsEntry> {
    const key = this.toKey(path);
    if (key === "") throw new VfsConflictError("Cannot overwrite the root itself");
    if (opts?.expectedHash) {
      throw new VfsNotSupportedError(
        "Object storage cannot verify the previous content before writing (no cheap ETag), so compare-and-set is refused rather than ignored",
      );
    }
    const name = key.slice(key.lastIndexOf("/") + 1);
    const buf = Buffer.isBuffer(data) ? data : await bufferFromWebStream(data, this.maxReadBytes);
    try {
      const res = await this.store.put(key, buf, { contentType: contentTypeForUpload(name) });
      return entryFromFile(key.slice(0, key.lastIndexOf("/")), name, res.bytes, Date.now(), {
        etag: res.etag,
        sniff: true,
      });
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  /**
   * NO-OP SUCCESS by design (RESEARCH §9): S3 has no directory objects, so a
   * prefix exists the moment something is written under it. Returning the
   * synthesized entry lets the UI behave identically across backends while the
   * bucket stays free of 0-byte markers other tools would have to special-case.
   */
  async mkdir(path: string): Promise<VfsEntry> {
    const key = this.toKey(path);
    if (key === "") throw new VfsConflictError("The root always exists");
    const dir = key.slice(0, key.lastIndexOf("/") + 1).replace(/\/$/, "");
    return entryFromCommonPrefix(dir, key.slice(key.lastIndexOf("/") + 1));
  }

  async copy(from: string, to: string): Promise<void> {
    const a = this.toKey(from);
    const b = this.toKey(to);
    if (a === "" || b === "") throw new VfsConflictError("The root itself cannot be copied");
    if (await this.prefixExists(b)) {
      throw new VfsConflictError("A file or directory with that name already exists");
    }
    try {
      const head = await this.store.head(a);
      if (!head) throw new VfsNotFoundError();
      if (head.bytes > this.maxReadBytes) {
        throw new VfsQuotaError(
          `Object is ${head.bytes} bytes, above the ${this.maxReadBytes}-byte copy ceiling — copy it with an S3 client or rclone`,
        );
      }
      const data = await this.store.get(a);
      await this.store.put(b, data);
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  /** Copy + delete. NOT atomic (§9); a crash leaves both keys, which is recoverable. */
  async rename(from: string, to: string): Promise<void> {
    const a = this.toKey(from);
    const b = this.toKey(to);
    if (a === "" || b === "") throw new VfsConflictError("The root itself cannot be renamed");
    if (await this.prefixExists(a)) {
      throw new VfsConflictError(
        "A directory (a shared prefix) cannot be renamed on object storage — rename the files inside it instead",
      );
    }
    try {
      await this.copy(from, to);
      await this.store.remove(a);
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    const key = this.toKey(path);
    if (key === "") throw new VfsConflictError("The root itself cannot be deleted");
    try {
      const head = await this.store.head(key);
      if (head) {
        await this.store.remove(key);
        return;
      }
      const kids = await this.store.list(`${key}/`, { limit: 2 });
      if (kids.length === 0) return; // empty prefix: nothing to do, not an error
      if (!opts?.recursive) throw new VfsConflictError("Directory is not empty");
      let token: string | null = null;
      const doomed: string[] = [];
      do {
        if (this.store.listDelimited) {
          const page = await this.store.listDelimited(`${key}/`, { limit: 1000, token });
          for (const o of page.objects) doomed.push(o.key);
          token = page.nextToken;
        } else {
          const all = await this.store.list(`${key}/`, { limit: 1000 });
          for (const o of all) doomed.push(o.key);
          token = null;
        }
      } while (token && doomed.length < 100_000);
      for (const k of doomed) await this.store.remove(k);
    } catch (err) {
      throw mapS3Error(err);
    }
  }

  /** True when a whole tree lives under `key/` — i.e. the caller named a "directory". */
  private async prefixExists(key: string): Promise<boolean> {
    try {
      const kids = await this.store.list(`${key}/`, { limit: 1 });
      return kids.length > 0;
    } catch (err) {
      throw mapS3Error(err);
    }
  }
}

/**
 * The seam builds ONE store per `ObjectStoreConfig` row and owns the credentials,
 * so "narrow the scope" is expressed by wrapping rather than by re-signing:
 * every call is delegated with this wrapper's prefix applied on top. That keeps
 * the root's prefix pinned at the type level — a caller cannot reach a key
 * outside it, exactly the discipline `scopedKey()` enforces inside the seam.
 */
function cloneStoreWithPrefix(store: ObjectStore, inner: string, scopedPrefix: string): ObjectStore {
  if (inner === "") return store;
  return {
    kind: store.kind,
    label: `${store.label}:${scopedPrefix || "/"}`,
    prefix: scopedPrefix,
    put: (key, data, opts) => store.put(joinStoreKey(inner, key), data, opts),
    get: (key) => store.get(joinStoreKey(inner, key)),
    getRange: store.getRange
      ? (key, start, end) => store.getRange!(joinStoreKey(inner, key), start, end)
      : undefined,
    head: (key) => store.head(joinStoreKey(inner, key)),
    list: (prefix, opts) => stripScoped(store, inner, store.list(composeListPrefix(inner, prefix), opts)),
    listDelimited: store.listDelimited
      ? (prefix, opts) => stripScopedDelimited(store, inner, store.listDelimited!(composeListPrefix(inner, prefix), opts))
      : undefined,
    remove: (key) => store.remove(joinStoreKey(inner, key)),
  };
}

function joinStoreKey(prefix: string, key: string): string {
  return prefix === "" ? key : `${prefix}/${key}`;
}

/**
 * The underlying store returns keys relative to ITS prefix, which is the
 * underlying config's prefix (not ours) — so re-base them to our prefix here.
 * `unscopeKey` against the store's own prefix then `unscopeKey` semantics give
 * keys relative to ours; anything outside our scope is dropped, which is what
 * makes a lying endpoint unable to widen what the caller can see or delete.
 */
/**
 * The delegate returns keys relative to ITS OWN prefix (the seam's convention),
 * which still carry `inner`. Re-base them to this wrapper's scope and drop
 * anything outside it — which is also what makes a lying endpoint unable to
 * widen what a caller can see or delete.
 */
async function stripScoped(_store: ObjectStore, inner: string, p: Promise<ObjectInfo[]>): Promise<ObjectInfo[]> {
  const all = await p;
  return all.flatMap((info) => {
    const rel = inner === "" ? info.key : unscopeKey(inner, info.key);
    if (rel === null || rel === "") return [];
    return [{ ...info, key: rel }];
  });
}

async function stripScopedDelimited(
  store: ObjectStore,
  ourPrefix: string,
  p: Promise<{ objects: ObjectInfo[]; commonPrefixes: string[]; nextToken: string | null }>,
): Promise<{ objects: ObjectInfo[]; commonPrefixes: string[]; nextToken: string | null }> {
  const page = await p;
  const objects = await stripScoped(store, ourPrefix, Promise.resolve(page.objects));
  const commonPrefixes = page.commonPrefixes.flatMap((cp) => {
    const bare = cp.replace(/\/$/, "");
    const rel = ourPrefix === "" ? bare : unscopeKey(ourPrefix, bare);
    return rel === null || rel === "" ? [] : [`${rel}/`];
  });
  return { objects, commonPrefixes, nextToken: page.nextToken };
}

/** `list()` takes a prefix (trailing slash meaningful) — compose, don't assert-key. */
function composeListPrefix(prefix: string, callerPrefix: string | null | undefined): string {
  const rel = (callerPrefix ?? "").trim();
  if (prefix === "") return rel;
  if (rel === "") return prefix.endsWith("/") ? prefix : `${prefix}/`;
  return `${prefix}/${rel}`;
}

function contentTypeForUpload(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".gz")) return "application/gzip";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".tar")) return "application/x-tar";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

export async function bufferFromWebStream(stream: ReadableStream<Uint8Array>, max: number): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new VfsQuotaError(`Payload is above the ${max}-byte limit for this backend`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/** Grouped one-level listing for stores without native `delimiter` support. */
export function pageFromFlatListing(
  flat: ObjectInfo[],
  dir: string,
  limit: number,
  includeHidden: boolean,
): VfsListPage {
  const prefix = dir === "" ? "" : `${dir}/`;
  const entries: VfsEntry[] = [];
  const seenDirs = new Set<string>();
  let overflow = false;
  for (const obj of flat) {
    if (prefix && !obj.key.startsWith(prefix)) continue;
    const rest = prefix ? obj.key.slice(prefix.length) : obj.key;
    if (rest === "") continue;
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      const name = rest.slice(0, slash);
      if (!includeHidden && isHiddenName(name)) continue;
      if (seenDirs.has(name)) continue;
      seenDirs.add(name);
      entries.push(entryFromCommonPrefix(dir, name));
      continue;
    }
    if (!includeHidden && isHiddenName(rest)) continue;
    entries.push(entryFromFile(dir, rest, obj.bytes, obj.lastModified ? Date.parse(obj.lastModified) : null, { etag: obj.etag }));
  }
  const sorted = sortEntries(entries);
  if (sorted.length > limit) overflow = true;
  return { entries: sorted.slice(0, limit), nextToken: overflow ? "t:1" : null };
}

/** Seam error kinds → VFS kinds, in one place (the route maps VFS kinds → HTTP). */
export function mapS3Error(err: unknown): Error {
  if (err instanceof Error && String((err as unknown as { code?: unknown }).code ?? "").startsWith("VFS_")) {
    return err;
  }
  if (err instanceof ObjectNotFoundError) return new VfsNotFoundError();
  if (err instanceof ObjectStoreDeniedError) {
    return new VfsConflictError("The bucket or its policy refused the operation — check the keys and the bucket policy");
  }
  if (err instanceof ObjectStoreUnavailableError) {
    return new VfsUnavailableError(safeErrorDetail(err, "Object storage is unreachable"));
  }
  const code = (err as { code?: string } | null)?.code;
  if (code === "OBJECTSTORE_BLOCKED") {
    return new VfsConflictError("The object-storage endpoint is outside RackMap's outbound allowlist (OBJECTSTORE_ALLOW_CIDRS)");
  }
  if (code === "OBJECTSTORE_PREFIX_INVALID") {
    return new VfsConflictError(safeErrorDetail(err, "The storage prefix for this root is invalid"));
  }
  if (code === "NOT_CONFIGURED" || code === "VAULT_LOCKED" || code === "CREDENTIAL_UNDECRYPTABLE") {
    return new VfsUnavailableError(safeErrorDetail(err, "Object storage is not usable right now"));
  }
  if (err instanceof Error && err.name === "AbortError") return err;
  return new VfsUnavailableError(safeErrorDetail(err, "Object storage request failed"));
}
