/**
 * The object-storage seam (T3-B).
 *
 * RackMap already writes three kinds of sensitive bytes to disk — nightly
 * `pg_dump` files, report artifacts, terminal recordings — and all of them are
 * only as safe as the volume they sit on. This seam is what lets a copy leave
 * that volume: `FsObjectStore` keeps today's local behaviour exactly,
 * `S3ObjectStore` (services/object-store/s3.ts) mirrors it to any
 * S3-compatible bucket, and neither one leaks S3 concepts into the callers.
 *
 * ── Two rules this file exists to enforce ───────────────────────────────────
 *
 *  1. **Keys are opaque, relative, and prefix-bound.** Callers pass `a/b.dump`,
 *     never a URL and never an absolute path. A store configured with the
 *     prefix `backups/prod` maps that to `backups/prod/a/b.dump` (S3) or
 *     `<dir>/backups/prod/a/b.dump` (disk), and `list()`/retention only ever see
 *     things under that prefix. `assertKeyInsidePrefix()` is the single place
 *     that decision lives, and the retention guard refuses a prefix that is
 *     empty, `/`, or a bare bucket — the mistake that deletes a whole bucket is
 *     the one mistake an object-store feature must not be able to make.
 *  2. **Failure kinds are values, not strings to grep.** `ObjectNotFoundError`
 *     vs `ObjectStoreDeniedError` vs `ObjectStoreUnavailableError` vs
 *     `ObjectStoreBlockedError` map 1:1 onto 404 / 403+bucket-policy / 5xx+wire
 *     / SSRF refusal, so a caller can say "the bucket policy rejected us" with-
 *     out parsing an XML error document, and a refusal is never silently
 *     swallowed as "object not there".
 */

/** Metadata for one stored object. Absent fields are unknown, not zero. */
export interface ObjectInfo {
  /** Prefix-relative key, exactly what `put()` was given. */
  key: string;
  bytes: number;
  /** Server-supplied entity tag. Opaque: never assumed to be a content MD5. */
  etag: string | null;
  /** ISO-8601 last-modified, when the backend reports one. */
  lastModified: string | null;
}

export interface PutOptions {
  /** Content type to record with the object. */
  contentType?: string;
  /** Per-object storage class override (e.g. "STANDARD_IA"). Passed through verbatim. */
  storageClass?: string | null;
}

export interface ListOptions {
  /** Only keys modified strictly before this instant. */
  olderThan?: Date;
  /** Backend page-size hint; implementations may return fewer. */
  limit?: number;
}

/**
 * The whole interface on purpose: five verbs, bytes in and bytes out. Anything
 * a real deployment needs next (multipart sizing, SSE headers, storage class)
 * is constructor configuration of the implementation, not a method — a caller
 * that has to know how a part upload works is a caller that cannot be tested
 * against the filesystem.
 */
export interface ObjectStore {
  /** "fs" | "s3"; for health output and audit rows only. */
  readonly kind: string;
  /** Human label for logs/audit; never contains credentials. */
  readonly label: string;
  /** The configured prefix, normalised without leading/trailing slash ("" = store root). */
  readonly prefix: string;
  put(key: string, data: Buffer, opts?: PutOptions): Promise<{ bytes: number; etag: string | null }>;
  get(key: string): Promise<Buffer>;
  /**
   * Optional byte-range read (`end` inclusive; null = to EOF). The Files VFS
   * uses it so a video Range request or a photo seek never buffers a whole
   * object. Implementations without it (the fs store streams from disk
   * instead) leave it undefined, and callers fall back to `get()`.
   */
  getRange?(key: string, start: number, end: number | null): Promise<Buffer>;
  /** null when the object does not exist; throws only for real failures. */
  head(key: string): Promise<ObjectInfo | null>;
  list(prefix?: string, opts?: ListOptions): Promise<ObjectInfo[]>;
  /**
   * One-level listing: objects directly under `prefix` plus the "directories"
   * (common prefixes) beneath it, with the backend's continuation token passed
   * through verbatim. S3 answers this natively (`delimiter=/`); stores without
   * it leave the method undefined and callers group a `list()` result locally.
   * Used by the Files VFS (S3 has no real directories).
   */
  listDelimited?(
    prefix: string,
    opts?: { limit?: number; token?: string | null },
  ): Promise<{ objects: ObjectInfo[]; commonPrefixes: string[]; nextToken: string | null }>;
  /** Missing object is NOT an error (idempotent delete). */
  remove(key: string): Promise<void>;
}

/** Nothing stored under that key. */
export class ObjectNotFoundError extends Error {
  readonly code = "OBJECT_NOT_FOUND";
  constructor(key: string) {
    super(`No object stored at "${key}"`);
    this.name = "ObjectNotFoundError";
  }
}

/** The destination refused us: bad/expired keys, wrong region, bucket policy, not our bucket. */
export class ObjectStoreDeniedError extends Error {
  readonly code = "OBJECT_STORE_DENIED";
  constructor(message: string) {
    super(message);
    this.name = "ObjectStoreDeniedError";
  }
}

/** The destination is unreachable or misbehaving (DNS, refused, TLS, 5xx, bad XML). Retryable in spirit. */
export class ObjectStoreUnavailableError extends Error {
  readonly code = "OBJECT_STORE_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "ObjectStoreUnavailableError";
  }
}

/** RackMap's own outbound policy refused the endpoint (SSRF guard). Not retryable; message names the env var. */
export class ObjectStoreBlockedError extends Error {
  readonly code = "OBJECTSTORE_BLOCKED";
  constructor(message: string) {
    super(message);
    this.name = "ObjectStoreBlockedError";
  }
}

/** The configured prefix (or the derived one) is unsafe to prune. Never retryable. */
export class ObjectStorePrefixError extends Error {
  readonly code = "OBJECTSTORE_PREFIX_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "ObjectStorePrefixError";
  }
}

import { uriEncode } from "./aws-sigv4.js";

/**
 * Strictly encode an object key for the URL PATH (`a/b c.txt` → `a/b%20c.txt`).
 * Shared by the S3 client's wire URL and its canonical request so the two can
 * never disagree — a signed path that differs by one byte from the requested
 * path is a signature mismatch, and this is the one encoding both sides use.
 *
 * The caller guarantees a key that already passed `assertValidKey`, so `/` is
 * the only separator and there are no dot segments to normalise.
 */
export function uriEncodeKeyPath(key: string): string {
  return key.split("/").map(uriEncode).join("/");
}

/**
 * Sort and strictly encode query pairs for the canonical query string AND the
 * wire (the same string in both places, by construction). Sorted by encoded
 * name, then encoded value. `null` value = a valueless key, encoded as `k=`.
 */
export function encodeQueryPairs(pairs: Array<[string, string | null]>): string {
  return pairs
    .map(([k, v]) => [uriEncode(k), v === null ? "" : uriEncode(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

/**
 * Normalise a prefix to `a/b` (no leading or trailing slash, dot segments
 * removed, empty stays empty). Idempotent.
 */
export function normalizePrefix(prefix: string | null | undefined): string {
  const cleaned = (prefix ?? "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .join("/");
  return cleaned;
}

/**
 * Validate and normalise a caller-supplied object key.
 *
 * Rejects absolute paths, drive letters, `..` in any segment, control
 * characters and empty keys. `..` is rejected rather than normalised away: a
 * caller that produces one has a bug, and silently rewriting it to something
 * inside the prefix would hide it (and on disk it would be an escape attempt).
 */
export function assertValidKey(key: string): string {
  if (typeof key !== "string" || key.trim() === "") {
    throw new ObjectStorePrefixError("Object key must be a non-empty relative path");
  }
  if (key.includes("\0") || /[\x00-\x1f\x7f]/.test(key)) {
    throw new ObjectStorePrefixError("Object key contains control characters");
  }
  const norm = key.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) {
    throw new ObjectStorePrefixError("Object key must be relative, not absolute");
  }
  if (norm.split("/").some((s) => s === "..")) {
    throw new ObjectStorePrefixError("Object key must not contain \"..\"");
  }
  if (norm.split("/").some((s) => s === "")) {
    throw new ObjectStorePrefixError("Object key must not contain empty segments");
  }
  return norm;
}

/**
 * Validate the argument of `list()`, which is a key PREFIX rather than a key.
 *
 * The one difference from `assertValidKey` is a trailing slash, which is
 * idiomatic in S3 (`list("backups/")` means "under backups/", not "the object
 * literally named backups") and which therefore MUST be preserved: stripping it
 * would widen the listing to `backups-2026/…` too. Everything escape-shaped is
 * still refused, and an empty prefix means "the store's own scope".
 */
export function assertValidListPrefix(prefix: string | null | undefined): string {
  const raw = (prefix ?? "").trim();
  if (raw === "" || raw === ".") return "";
  const norm = raw.replace(/\\/g, "/");
  if (norm.includes("\0") || /[\x00-\x1f\x7f]/.test(norm)) {
    throw new ObjectStorePrefixError("Listing prefix contains control characters");
  }
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) {
    throw new ObjectStorePrefixError("Listing prefix must be relative, not absolute");
  }
  const trailing = norm.endsWith("/");
  const segments = (trailing ? norm.slice(0, -1) : norm).split("/");
  if (segments.some((s) => s === ".." || s === "." || s === "")) {
    throw new ObjectStorePrefixError("Listing prefix must be a clean relative path without dot or empty segments");
  }
  return trailing ? `${segments.join("/")}/` : segments.join("/");
}

/**
 * Full storage key for a caller key, under the store's prefix. This is the
 * guard list/retention/delete all rely on: any key that cannot be produced
 * from this function cannot be addressed by the store either.
 */
export function scopedKey(prefix: string, key: string): string {
  const k = assertValidKey(key);
  const p = normalizePrefix(prefix);
  return p ? `${p}/${k}` : k;
}

/**
 * Full listing prefix under a store prefix, preserving a trailing slash (see
 * `assertValidListPrefix`)."" means "the whole store scope".
 */
export function scopedListPrefix(storePrefix: string, callerPrefix: string | null | undefined): string {
  const rel = assertValidListPrefix(callerPrefix);
  const p = normalizePrefix(storePrefix);
  if (rel === "") return p;
  return p ? `${p}/${rel}` : rel;
}

/** Strip the prefix from a storage key; null when the key is outside the prefix. */
export function unscopeKey(prefix: string, scopedKeyValue: string): string | null {
  const p = normalizePrefix(prefix);
  const k = scopedKeyValue.replace(/^\/+/, "");
  if (!p) return k || null;
  return k === p || k.startsWith(`${p}/`) ? k.slice(p.length + 1) || null : null;
}

/**
 * The retention guard. Deleting remote objects is the one operation in this
 * feature that can cause unrecoverable data loss, so the checks run on the
 * CONFIGURED prefix, not on the caller's arguments, and they are strict:
 *
 *  - an empty prefix (the store root) is refused, because "prune everything
 *    older than N days" on a shared bucket is a bucket wipe;
 *  - a prefix that looks like a placeholder or a filesystem root is refused;
 *  - it must be at least one segment of reasonable length and characters.
 *
 * Callers get `ObjectStorePrefixError`, which the route turns into a 400 and
 * the scheduler turns into an audit row — never into a partial delete.
 */
export function assertPrunablePrefix(prefix: string | null | undefined): string {
  const p = normalizePrefix(prefix);
  if (!p) {
    throw new ObjectStorePrefixError(
      "Remote retention needs a dedicated prefix (e.g. \"backups\"). Refusing to prune a bucket root — a wrong prefix must not be able to delete a bucket.",
    );
  }
  const segments = p.split("/");
  if (segments.length < 1 || segments.some((s) => !/^[A-Za-z0-9!._~-]{1,128}$/.test(s))) {
    throw new ObjectStorePrefixError(
      `Remote retention prefix "${p}" is not a simple alphanumeric path segment, so it is refused.`,
    );
  }
  if (segments.some((s) => s === ".." || s === ".")) {
    throw new ObjectStorePrefixError("Remote retention prefix must not contain dot segments.");
  }
  return p;
}
