import { env } from "../../env.js";
import {
  OutboundBlockedError,
  OutboundNetworkError,
  objectRequest,
  type OutboundMethod,
  type OutboundPolicy,
} from "../../lib/outbound-http.js";
import {
  ObjectNotFoundError,
  ObjectStoreBlockedError,
  ObjectStoreDeniedError,
  ObjectStoreUnavailableError,
  encodeQueryPairs,
  normalizePrefix,
  scopedKey,
  scopedListPrefix,
  unscopeKey,
  uriEncodeKeyPath,
  type ListOptions,
  type ObjectInfo,
  type ObjectStore,
  type PutOptions,
} from "../../lib/object-store.js";
import { signRequest } from "../../lib/aws-sigv4.js";

/**
 * `S3ObjectStore` — a S3-compatible client built from `node:crypto`, the
 * hand-rolled SigV4 signer and the SSRF guard. No AWS SDK (lib/aws-sigv4.ts
 * explains that choice).
 *
 * It targets MinIO, R2, Wasabi, Backblaze, Ceph RGW and AWS proper because the
 * endpoint, region, addressing style, storage class and SSE headers are all
 * configuration, never assumptions:
 *
 *  - **path style** (`endpoint/bucket/key` — what MinIO and Ceph speak by
 *    default) is the default; virtual-hosted (`bucket.endpoint/key`) is opt-in.
 *    The style that gets signed is the style that goes on the wire: the Host
 *    header the signer uses is the one Node will send, and the encoded path we
 *    sign is the one we request.
 *  - **ListObjectsV2** (`?list-type=2`) with continuation-token paging, capped
 *    at MAX_LIST_PAGES so a broken or hostile server cannot spin us.
 *  - **Multipart** above `multipartMinBytes`: create → upload 5 MB+ parts →
 *    complete, and a complete → `AbortMultipartUpload` on ANY failure, so an
 *    interrupted upload never looks like a stored object.
 *  - **Error kinds are translated, never swallowed**: 404 → `ObjectNotFound`,
 *    403/401 (wrong secret, unknown key id, signature mismatch, bucket policy,
 *    wrong region, redirect) → `ObjectStoreDenied`, 5xx / wire failure /
 *    unparseable listing → `ObjectStoreUnavailable`, and the SSRF guard's own
 *    refusal → `ObjectStoreBlocked` naming the env var that would allow it.
 *  - Query strings are assembled with the signer's STRICT encoder everywhere.
 *    A `URL` + `searchParams` round trip re-encodes `+` and `%` differently
 *    from SigV4, which is exactly the class of bug that produces an
 *    unfalsifiable "signature does not match" against MinIO; the canonical
 *    query signed and the raw query sent are therefore the same string, built
 *    once here.
 *
 * ── Honest limits (also in docs/CONFIGURATION.md) ──────────────────────────
 *  - Uploads and downloads are BUFFERED in memory (`OBJECTSTORE_MAX_DOWNLOAD_MB`
 *    bounds the damage). A dump bigger than RAM is not this feature's problem
 *    to solve; it is reported as a refusal, not truncated into a lie.
 *  - No client-side encryption. `serverSideEncryption` asks the SERVER to
 *    encrypt at rest; it is not a substitute for transport security and not
 *    encryption we hold the keys to.
 *  - `x-amz-content-sha256` carries the real payload hash on every request, so
 *    S3 itself verifies body integrity. `UNSIGNED-PAYLOAD` is deliberately not
 *    offered: it would trade a free integrity check for a streaming
 *    optimisation this feature does not need.
 */

export interface S3ObjectStoreOptions {
  /** e.g. https://s3.eu-central-1.amazonaws.com or http://minio.lan:9000 */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | null;
  /** Default true (path style); false = virtual-hosted (`bucket.endpoint/key`). */
  pathStyle?: boolean;
  prefix?: string;
  storageClass?: string | null;
  /** Value for `x-amz-server-side-encryption` on writes ("AES256" | "aws:kms"). */
  serverSideEncryption?: string | null;
  /** `x-amz-server-side-encryption-aws-kms-key-id`, when using aws:kms. */
  ssekmsKeyId?: string | null;
  multipartMinBytes?: number;
  partBytes?: number;
  timeoutMs?: number;
  maxDownloadBytes?: number;
  label?: string;
  /**
   * Test seam: replaces the outbound POLICY (DNS answers, private-range and
   * http opts, allowlist) so a spec can point at a loopback fake without any
   * network. It cannot weaken TLS: `requestChecked` hard-refuses
   * `tlsVerify === false` for every rule but `bmc`.
   */
  policy?: OutboundPolicy;
}

const MAX_LIST_PAGES = 200;
/** Error/ACK bodies are tiny; this only bounds a hostile or confused peer. */
const METADATA_MAX_RESPONSE_BYTES = 1024 * 1024;
/** A full 1000-key `ListObjectsV2` page is well under this. */
const LISTING_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

interface S3Response {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** Binary GET overflowed the configured cap (a refusal, not a truncation). */
  overflow?: boolean;
}

export class S3ObjectStore implements ObjectStore {
  readonly kind = "s3";
  readonly label: string;
  readonly prefix: string;
  private readonly o: S3ObjectStoreOptions;
  /** Base URL of the endpoint, validated at construction (fail fast, once). */
  private readonly base: URL;

  constructor(opts: S3ObjectStoreOptions) {
    this.o = opts;
    this.prefix = normalizePrefix(opts.prefix);
    this.base = parseEndpoint(opts.endpoint);
    assertValidBucketName(opts.bucket, opts.pathStyle === false);
    if (opts.pathStyle === false) {
      // `bucket.endpoint` must be a real hostname. `s3.example.com` with a bucket
      // of `rackmap` works; `127.0.0.1` with any bucket does not (`rackmap.127.0.0.1`
      // is not a hostname), and discovering that as an opaque `Invalid URL` from
      // deep inside a request would be a bad way to find out.
      try {
        this.target("__probe__", "");
      } catch {
        throw new ObjectStoreBlockedError(
          `Virtual-hosted addressing cannot form a valid hostname from bucket "${opts.bucket}" and endpoint ${redactEndpoint(opts.endpoint)}. Use path style for an IP-literal endpoint.`,
        );
      }
    }
    this.label = opts.label ?? `s3:${opts.bucket}@${redactEndpoint(opts.endpoint)}${this.prefix ? `/${this.prefix}` : ""}`;
  }

  /**
   * Build a request URL plus the RAW encoded query that must go on the wire.
   * `encodedQuery` must already be strictly encoded (it is used verbatim in the
   * canonical request, so nothing may re-encode it later).
   */
  private target(scopedKeyValue: string, encodedQuery = ""): { url: URL; canonicalPath: string; canonicalQuery: string } {
    const virtual = this.o.pathStyle === false;
    const hostPart = virtual ? `${this.o.bucket}.${this.base.hostname}` : this.base.hostname;
    const authority = `${hostPart}${this.base.port ? `:${this.base.port}` : ""}`;
    const pathPart = virtual ? "" : `/${this.o.bucket}`;
    // The canonical path must be the byte-exact encoded path on the wire. The
    // href is therefore assembled literally from strictly-encoded components and
    // only then parsed: assigning an already-encoded string to `url.pathname`
    // lets WHATWG re-encode its `%` into `%25`, and canonicalising the pathname
    // again would do the same — either way we would sign `%2520` where the wire
    // says `%20`, i.e. a signature mismatch and nothing else.
    const canonicalPath = `${pathPart}/${uriEncodeKeyPath(scopedKeyValue)}`;
    const href = `${this.base.protocol}//${authority}${canonicalPath}${encodedQuery ? `?${encodedQuery}` : ""}`;
    return { url: new URL(href), canonicalPath, canonicalQuery: encodedQuery };
  }

  private async request(
    method: OutboundMethod,
    scopedKeyValue: string,
    encodedQuery: string,
    body: Buffer | null,
    extraHeaders: Record<string, string>,
    maxResponseBytes: number,
    keyForErrors: string,
  ): Promise<S3Response> {
    const { url, canonicalPath, canonicalQuery } = this.target(scopedKeyValue, encodedQuery);
    let signed;
    try {
      signed = signRequest({
        method,
        url,
        headers: extraHeaders,
        body,
        region: this.o.region,
        service: "s3",
        accessKeyId: this.o.accessKeyId,
        secretAccessKey: this.o.secretAccessKey,
        sessionToken: this.o.sessionToken ?? null,
        canonicalPath,
        canonicalQuery,
      });
    } catch (err) {
      throw new ObjectStoreUnavailableError(err instanceof Error ? "Could not sign the object storage request" : "Could not sign the object storage request");
    }
    const timeoutMs = this.o.timeoutMs ?? env.OBJECTSTORE_TIMEOUT_MS;
    try {
      const res = await objectRequest(url.href, method, body, {
        headers: signed.headers,
        timeoutMs,
        // Every response — an object body as much as a bucket listing — is read
        // into a STRICT buffer: exceeding the cap is reported as an overflow and
        // never handed back as a short body. A silently truncated
        // `ListObjectsV2` page would make a retention run believe objects were
        // already gone, which is worse than failing.
        binary: true,
        maxResponseBytes,
        ...(this.o.policy ? { policy: this.o.policy } : {}),
      });
      return {
        status: res.status,
        headers: res.headers,
        body: res.bodyBuffer ?? Buffer.alloc(0),
        ...(res.maxBytesExceeded ? { overflow: true } : {}),
      };
    } catch (err) {
      if (err instanceof OutboundBlockedError) throw new ObjectStoreBlockedError(err.message);
      if (err instanceof OutboundNetworkError) {
        throw new ObjectStoreUnavailableError(
          err.timedOut ? `Object storage did not answer within ${timeoutMs}ms` : "Object storage endpoint could not be reached",
        );
      }
      throw new ObjectStoreUnavailableError("Object storage request failed");
    }
  }

  /** Translate a failed S3 response into an honest error class. Body is never echoed. */
  private fail(keyForErrors: string, res: S3Response): never {
    const code = extractXmlTag(res.body.toString("utf8"), "Code");
    const s = res.status;
    if (s === 404) {
      if (code === "NoSuchBucket") throw new ObjectStoreDeniedError(`The bucket "${this.o.bucket}" does not exist on this endpoint`);
      throw new ObjectNotFoundError(keyForErrors);
    }
    if (s === 301 || s === 400 || s === 403 || s === 401) {
      const hint =
        code === "SignatureDoesNotMatch"
          ? "the signature did not verify (wrong secret key, or clock drift beyond 15 minutes)"
          : code === "InvalidAccessKeyId"
            ? "the access key id is unknown to this endpoint"
            : code === "AccessDenied"
              ? "the bucket policy or IAM denies this operation"
              : code === "AuthorizationHeaderMalformed" || code === "PermanentRedirect"
                ? "wrong region for this bucket (set OBJECTSTORE region / endpoint)"
                : code === "NoSuchBucket"
                  ? `the bucket "${this.o.bucket}" does not exist`
                  : (code ?? "access denied");
      throw new ObjectStoreDeniedError(`Object storage refused the request (HTTP ${s}: ${hint}). RackMap never follows a redirect, so a 3xx here is a configuration problem.`);
    }
    if (s >= 300 && s < 400) {
      throw new ObjectStoreDeniedError(`Object storage answered a redirect (HTTP ${s}), which RackMap never follows`);
    }
    if (s === 501 || (s === 400 && code === "NotImplemented")) {
      throw new ObjectStoreUnavailableError(`This endpoint does not implement the required S3 operation (HTTP ${s}${code ? `: ${code}` : ""})`);
    }
    throw new ObjectStoreUnavailableError(`Object storage error (HTTP ${s}${code ? `: ${code}` : ""})`);
  }

  private writeHeaders(opts?: PutOptions): Record<string, string> {
    const h: Record<string, string> = {};
    const storage = opts?.storageClass || this.o.storageClass;
    if (storage) h["x-amz-storage-class"] = storage;
    if (this.o.serverSideEncryption) h["x-amz-server-side-encryption"] = this.o.serverSideEncryption;
    if (this.o.ssekmsKeyId) h["x-amz-server-side-encryption-aws-kms-key-id"] = this.o.ssekmsKeyId;
    if (opts?.contentType) h["content-type"] = opts.contentType;
    return h;
  }

  async put(key: string, data: Buffer, opts?: PutOptions): Promise<{ bytes: number; etag: string | null }> {
    const scoped = scopedKey(this.prefix, key);
    const min = this.o.multipartMinBytes ?? env.OBJECTSTORE_MULTIPART_MIN_MB * 1024 * 1024;
    // The switch threshold is the operator's setting, NOT floored at 5 MB: S3's
    // 5 MB minimum applies to every part except the last, so an object slightly
    // over the threshold becomes one part, which is legal. Flooring here would
    // silently ignore OBJECTSTORE_MULTIPART_MIN_MB below 5 MB…
    if (data.length > min) return this.putMultipart(scoped, key, data, opts);
    return this.putSingle(scoped, key, data, opts);
  }

  private async putSingle(scoped: string, key: string, data: Buffer, opts?: PutOptions) {
    const res = await this.request("PUT", scoped, "", data, this.writeHeaders(opts), METADATA_MAX_RESPONSE_BYTES, key);
    if (res.overflow) this.fail(key, res);
    if (res.status !== 200) this.fail(key, res);
    return { bytes: data.length, etag: normaliseEtag(res.headers["etag"]) };
  }

  private async putMultipart(scoped: string, key: string, data: Buffer, opts?: PutOptions) {
    // …while the PART size is floored at 5 MB, because S3 rejects a non-final
    // part below it with `EntityTooSmall`.
    const partSize = Math.max(5 * 1024 * 1024, this.o.partBytes ?? env.OBJECTSTORE_PART_MB * 1024 * 1024);
    const created = await this.request(
      "POST",
      scoped,
      encodeQueryPairs([["uploads", null]]),
      null,
      this.writeHeaders(opts),
      METADATA_MAX_RESPONSE_BYTES,
      key,
    );
    if (created.status !== 200) this.fail(key, created);
    const uploadId = extractXmlTag(created.body.toString("utf8"), "UploadId");
    if (!uploadId) this.fail(key, created);

    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      for (let offset = 0, partNumber = 1; offset < data.length; partNumber++) {
        const chunk = data.subarray(offset, offset + partSize);
        const query = encodeQueryPairs([["partNumber", String(partNumber)], ["uploadId", uploadId!]]);
        const res = await this.request("PUT", scoped, query, chunk, this.writeHeaders(opts), METADATA_MAX_RESPONSE_BYTES, key);
        if (res.status !== 200) this.fail(key, res);
        const etag = normaliseEtag(res.headers["etag"]);
        if (!etag) throw new ObjectStoreUnavailableError("A multipart part upload returned no ETag");
        parts.push({ partNumber, etag });
        offset += chunk.length;
      }
      const xml =
        '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>' +
        parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("") +
        "</CompleteMultipartUpload>";
      const done = await this.request(
        "POST",
        scoped,
        encodeQueryPairs([["uploadId", uploadId!]]),
        Buffer.from(xml, "utf8"),
        { ...this.writeHeaders(opts), "content-type": "application/xml" },
        METADATA_MAX_RESPONSE_BYTES,
        key,
      );
      if (done.status !== 200) this.fail(key, done);
      const etag = normaliseEtag(extractXmlTag(done.body.toString("utf8"), "ETag") ?? done.headers["etag"]);
      return { bytes: data.length, etag };
    } catch (err) {
      // Abort so the bucket does not accumulate invisible parts. Its own
      // failure must not mask the error that caused it.
      await this
        .request("DELETE", scoped, encodeQueryPairs([["uploadId", uploadId!]]), null, {}, METADATA_MAX_RESPONSE_BYTES, key)
        .catch(() => {});
      throw err;
    }
  }

  async get(key: string): Promise<Buffer> {
    const scoped = scopedKey(this.prefix, key);
    const maxBytes = this.o.maxDownloadBytes ?? env.OBJECTSTORE_MAX_DOWNLOAD_MB * 1024 * 1024;
    const res = await this.request("GET", scoped, "", null, {}, maxBytes, key);
    if (res.overflow) {
      throw new ObjectStoreUnavailableError(
        `"${key}" is larger than the OBJECTSTORE_MAX_DOWNLOAD_MB ceiling, so RackMap refused to buffer it in memory. Download it with an S3 client instead — the restore recipe in docs/deployment.md shows how.`,
      );
    }
    if (res.status !== 200) this.fail(key, res);
    return res.body;
  }

  /**
   * Byte-range read (`end` inclusive; null = to EOF). Signs the `range` header
   * like every other header (the signer includes all of them), so a proxied
   * Range request from the Files VFS cannot be re-written on the wire. 416 is
   * translated to `ObjectNotFoundError` — the VFS layer has already done the
   * authoritative size check; a window past EOF means the object shrank under
   * us, which is the "gone" answer the caller needs.
   */
  async getRange(key: string, start: number, end: number | null): Promise<Buffer> {
    const scoped = scopedKey(this.prefix, key);
    const maxBytes = this.o.maxDownloadBytes ?? env.OBJECTSTORE_MAX_DOWNLOAD_MB * 1024 * 1024;
    const last = end === null || end === undefined ? "" : String(Math.max(start, end));
    const res = await this.request("GET", scoped, "", null, { range: `bytes=${start}-${last}` }, maxBytes, key);
    if (res.overflow) {
      throw new ObjectStoreUnavailableError(
        `"${key}" is larger than the OBJECTSTORE_MAX_DOWNLOAD_MB ceiling, so RackMap refused to buffer it in memory.`,
      );
    }
    if (res.status === 404 || res.status === 416) throw new ObjectNotFoundError(key);
    if (res.status !== 200 && res.status !== 206) this.fail(key, res);
    return res.body;
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const scoped = scopedKey(this.prefix, key);
    // HEAD returns no body; the cap only bounds a misbehaving peer that sends one.
    const res = await this.request("HEAD", scoped, "", null, {}, METADATA_MAX_RESPONSE_BYTES, key);
    if (res.status === 404) return null;
    if (res.status !== 200) this.fail(key, res);
    const len = Number(res.headers["content-length"] ?? "");
    const lm = res.headers["last-modified"];
    const parsed = lm ? Date.parse(lm) : NaN;
    return {
      key,
      bytes: Number.isFinite(len) && len >= 0 ? len : 0,
      etag: normaliseEtag(res.headers["etag"]),
      lastModified: Number.isNaN(parsed) ? null : new Date(parsed).toISOString(),
    };
  }

  async list(prefix?: string, opts?: ListOptions): Promise<ObjectInfo[]> {
    // `list()` takes a PREFIX, which may end in "/"; scopedKey would reject that.
    const listPrefix = scopedListPrefix(this.prefix, prefix);
    const out: ObjectInfo[] = [];
    let token: string | null = null;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const pairs: Array<[string, string | null]> = [["list-type", "2"], ["prefix", listPrefix]];
      if (opts?.limit) pairs.push(["max-keys", String(Math.min(opts.limit, 1000))]);
      if (token) pairs.push(["continuation-token", token]);
      const query = encodeQueryPairs(pairs);
      const res = await this.request("GET", "", query, null, {}, LISTING_MAX_RESPONSE_BYTES, prefix ?? "");
      if (res.overflow) {
        throw new ObjectStoreUnavailableError(
          "A single bucket-listing page came back larger than RackMap can safely parse. Lower the page size or use a dedicated prefix.",
        );
      }
      if (res.status !== 200) this.fail(prefix ?? "", res);
      const xml = res.body.toString("utf8");
      if (!xml.includes("<ListBucketResult")) {
        throw new ObjectStoreUnavailableError("Object storage answered a bucket listing in a format RackMap could not parse");
      }
      for (const contents of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const block = contents[1]!;
        const rawKey = decodeXml(extractXmlTag(block, "Key") ?? "");
        // Server-side prefix filtering is ADVISORY. Re-check it here — both the
        // store prefix and the call's own prefix — because a retention run acts
        // on this list by DELETING what is in it, and a server that answers with
        // more than was asked for (real ones do, under unusual configurations)
        // must not be able to widen what gets deleted.
        if (listPrefix !== "" && !rawKey.startsWith(listPrefix)) continue;
        const key = unscopeKey(this.prefix, rawKey);
        if (key === null) continue;
        const size = Number(extractXmlTag(block, "Size") ?? "0");
        const lmRaw = extractXmlTag(block, "LastModified");
        const lmMs = lmRaw ? Date.parse(lmRaw) : NaN;
        const info: ObjectInfo = {
          key,
          bytes: Number.isFinite(size) ? size : 0,
          etag: normaliseEtag(extractXmlTag(block, "ETag")),
          lastModified: Number.isNaN(lmMs) ? null : new Date(lmMs).toISOString(),
        };
        // Age filtering happens per PAGE, not after unpaginating, so a large
        // bucket costs one page of memory rather than its whole inventory.
        if (opts?.olderThan) {
          if (!info.lastModified) continue; // no timestamp = no age claim = never delete
          if (Date.parse(info.lastModified) >= opts.olderThan.getTime()) continue;
        }
        out.push(info);
        if (opts?.limit && out.length >= opts.limit) return out;
      }
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
      token = truncated ? extractXmlTag(xml, "NextContinuationToken") : null;
      if (!truncated || !token) break;
    }
    return out;
  }

  /**
   * One-level listing (`delimiter=/`): objects directly under `prefix` plus the
   * common prefixes beneath it. `list()` cannot express this — a recursive
   * listing of a bucket with 40k objects under `logs/` answers 40k rows to a
   * caller that wanted to see one "folder" — so Files browses through here.
   * Keys and prefixes come back PREFIX-RELATIVE (via `unscopeKey`), and the
   * continuation token is the backend's own, passed through verbatim.
   */
  async listDelimited(
    prefix: string,
    opts?: { limit?: number; token?: string | null },
  ): Promise<{ objects: ObjectInfo[]; commonPrefixes: string[]; nextToken: string | null }> {
    const listPrefix = scopedListPrefix(this.prefix, prefix);
    const pairs: Array<[string, string | null]> = [["list-type", "2"], ["prefix", listPrefix], ["delimiter", "/"]];
    if (opts?.limit) pairs.push(["max-keys", String(Math.min(Math.max(opts.limit, 1), 1000))]);
    if (opts?.token) pairs.push(["continuation-token", opts.token]);
    const res = await this.request("GET", "", encodeQueryPairs(pairs), null, {}, LISTING_MAX_RESPONSE_BYTES, prefix ?? "");
    if (res.overflow) {
      throw new ObjectStoreUnavailableError(
        "A single bucket-listing page came back larger than RackMap can safely parse. Lower the page size or use a dedicated prefix.",
      );
    }
    if (res.status !== 200) this.fail(prefix ?? "", res);
    const xml = res.body.toString("utf8");
    if (!xml.includes("<ListBucketResult")) {
      throw new ObjectStoreUnavailableError("Object storage answered a bucket listing in a format RackMap could not parse");
    }
    const objects: ObjectInfo[] = [];
    for (const contents of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block = contents[1]!;
      const rawKey = decodeXml(extractXmlTag(block, "Key") ?? "");
      // Server-side prefix filtering is ADVISORY (see list()): re-check scope so
      // a peer that answers with more than was asked for cannot widen a delete.
      if (listPrefix !== "" && !rawKey.startsWith(listPrefix)) continue;
      const key = unscopeKey(this.prefix, rawKey);
      if (key === null || key === "") continue;
      const size = Number(extractXmlTag(block, "Size") ?? "0");
      const lmRaw = extractXmlTag(block, "LastModified");
      const lmMs = lmRaw ? Date.parse(lmRaw) : NaN;
      objects.push({ key, bytes: Number.isFinite(size) ? size : 0, etag: normaliseEtag(extractXmlTag(block, "ETag")), lastModified: Number.isNaN(lmMs) ? null : new Date(lmMs).toISOString() });
    }
    const commonPrefixes: string[] = [];
    for (const cp of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
      const rawPrefix = decodeXml(extractXmlTag(cp[1]!, "Prefix") ?? "");
      if (!rawPrefix.endsWith("/")) continue;
      if (listPrefix !== "" && !rawPrefix.startsWith(listPrefix)) continue;
      const rel = unscopeKey(this.prefix, rawPrefix.slice(0, -1));
      if (rel === null || rel === "") continue;
      commonPrefixes.push(`${rel}/`);
    }
    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
    const nextToken = truncated ? extractXmlTag(xml, "NextContinuationToken") : null;
    return { objects, commonPrefixes, nextToken: nextToken ?? null };
  }

  async remove(key: string): Promise<void> {
    const scoped = scopedKey(this.prefix, key);
    const res = await this.request("DELETE", scoped, "", null, {}, METADATA_MAX_RESPONSE_BYTES, key);
    // S3 answers 204 whether or not the key existed. Treating 404 as success
    // too keeps delete idempotent without pretending a 403 was a delete.
    if (res.status === 204 || res.status === 200 || res.status === 404) return;
    this.fail(key, res);
  }
}

/**
 * Validate a bucket name.
 *
 * Two behaviours, because the two addressing styles put the bucket in different
 * places: virtual-hosted style puts it in the HOST header, where anything
 * outside the DNS-compliant rules AWS documents (`aws-sdk` S3 `isDnsCompliant`)
 * would produce a host the request could not be signed for or sent to, so the
 * strict DNS rules apply. Path style puts it in the PATH, where only URL safety
 * matters — so a Ceph/MinIO bucket that uses underscores (legal there, illegal
 * in AWS) still works rather than being rejected for a rule that does not apply.
 * A name containing a path separator, query marker or credentials is refused in
 * both styles: that is a URL injection attempt, not a bucket name.
 */
export function assertValidBucketName(bucket: string, virtualHosted = false): string {
  if (virtualHosted) {
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes("..")) {
      throw new ObjectStoreBlockedError(
        "A virtual-hosted bucket name must be DNS-compliant (lowercase letters, digits, dots and hyphens, 3-63 chars). Use path style for this bucket.",
      );
    }
    return bucket;
  }
  if (bucket.length < 1 || bucket.length > 255) {
    throw new ObjectStoreBlockedError("Object storage bucket name must be 1-255 characters");
  }
  if (/[/\\?#\s@%]/.test(bucket) || bucket.startsWith(".") || bucket.startsWith("-")) {
    throw new ObjectStoreBlockedError(
      "Object storage bucket name contains characters that could change the request URL (separator, query, credentials or whitespace), so it is refused",
    );
  }
  return bucket;
}

/** Validate an endpoint once, at construction. Never echoes credentials. */
function parseEndpoint(endpoint: string): URL {
  let u: URL;
  try {
    u = new URL(endpoint.trim());
  } catch {
    throw new ObjectStoreBlockedError("Object storage endpoint is not a valid URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new ObjectStoreBlockedError("Object storage endpoint must be an http(s) URL");
  }
  if (u.username || u.password) {
    // A key in the URL is a real mistake people make; say so WITHOUT repeating it.
    throw new ObjectStoreBlockedError("Object storage endpoint must not embed credentials; put the access key in the credential fields");
  }
  if (!u.hostname) throw new ObjectStoreBlockedError("Object storage endpoint has no hostname");
  return u;
}

/** Keep endpoint oddities (credentials, paths) out of labels, logs and audit rows. */
export function redactEndpoint(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "[unparseable endpoint]";
  }
}

function extractXmlTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXml(m[1]!) : null;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function normaliseEtag(etag: string | null | undefined): string | null {
  if (!etag) return null;
  const t = etag.trim().replace(/^"|"$/g, "");
  return t === "" ? null : t;
}
