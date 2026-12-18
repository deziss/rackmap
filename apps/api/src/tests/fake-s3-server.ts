import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

/**
 * A stand-in S3-compatible server for the T3-B object-store tests.
 *
 * ── Why it VERIFIES the signature instead of ignoring it ────────────────────
 * A fake object store that accepts any `Authorization` header tests the shape of
 * our HTTP calls and nothing else: it would stay green while MinIO answered every
 * request with `SignatureDoesNotMatch`, which is the single most likely way this
 * feature fails in the field (one byte of canonicalisation drift — a `%2520`, a
 * `+` where a space belongs, an unsorted query — and nothing works).
 *
 * So this file re-implements SigV4 SERVER-SIDE, from the published algorithm, and
 * independently of `lib/aws-sigv4.ts`:
 *
 *   - canonical URI = the raw, already-percent-encoded path exactly as it arrived
 *     on the wire (`req.url`), because the S3 flavour signs the path without
 *     re-normalising it;
 *   - canonical query string = the raw query split on `&`, EACH name and value
 *     URL-DECODED and then re-encoded with the strict rules (`%20` for a space,
 *     unreserved `[A-Za-z0-9-_.~]` untouched), sorted by encoded name then value,
 *     joined as `k=v` with `k=` for a valueless key;
 *   - canonical headers = only the headers named in `SignedHeaders`, in order,
 *     values trimmed and internally collapsed;
 *   - payload hash = `x-amz-content-sha256`, separately compared against the real
 *     sha256 of the body it received.
 *
 * Because the fake derives the canonical query by *decoding then re-encoding the
 * wire query*, and our client signs the string it puts on the wire, a mismatch in
 * either direction surfaces as a 403 and fails the test. That is what makes the
 * suite falsifiable rather than tautological: `wrongSecret()` below proves a
 * signature disagreement really does turn every test red.
 *
 * The error bodies are the XML documents real S3 sends, because the client under
 * test parses `Code` out of them to decide between "wrong secret", "wrong region"
 * and "no such key".
 */

export interface StoredObject {
  body: Buffer;
  etag: string;
  lastModified: Date;
  headers: Record<string, string>;
}

export interface FakeRequestLog {
  method: string;
  /** Raw request target, e.g. `/bucket/a%20b.txt?uploads=`. */
  url: string;
  headers: Record<string, string>;
  bodyBytes: number;
}

export interface FakeS3Options {
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
  /** Objects per list page when the client does not ask for a `max-keys`. */
  listPageSize?: number;
}

export interface FakeS3 {
  readonly port: number;
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  /** Authoritative object table, so a test can assert what actually got stored. */
  readonly objects: Map<string, StoredObject>;
  readonly log: FakeRequestLog[];
  readonly authFailures: Array<{ url: string; reason: string }>;
  /** Requests the fake ANSWERED with a redirect (proves where the client stopped). */
  readonly redirectAnswers: number;
  stop(): Promise<void>;
  /** Answer every subsequent request with this status + Location. */
  redirectEvery(status: number, location: string): void;
  /** Answer every subsequent request with a canned status/code, e.g. 403 AccessDenied. */
  failEvery(status: number, code: string, message?: string): void;
  /** Verify against a DIFFERENT secret, so a correct client is rejected. */
  wrongSecret(): void;
  /** Reply `XAmzContentSHA256Mismatch` to a body whose hash header disagrees. */
  strictBodyHash(on: boolean): void;
  /** Reply 404 `NoSuchBucket` regardless of bucket. */
  unknownBucket(on: boolean): void;
  /** Fail the Nth part upload (1-based, across all multipart uploads). */
  failPart(n: number, status?: number): void;
  /** Fail `CompleteMultipartUpload`, which must make the client abort. */
  failComplete(on: boolean): void;
  /** Answer listings with EVERY object, ignoring the requested prefix (tests the client's own containment re-check). */
  ignorePrefixFilter(on: boolean): void;
  /** Omit `<LastModified>` from listings (an object with no age must never be pruned). */
  omitLastModified(on: boolean): void;
  /** Store the body but answer HEAD with 404: the PUT "succeeded", the object is not there. */
  missingOnHead(on: boolean): void;
  /** Answer HEAD with a DIFFERENT content-length than what was stored (silent truncation). */
  headReportsBytes(bytes: number | null): void;
  /** Accept listings and reads, refuse every write: the shape of a read-only key. */
  denyWrites(on: boolean): void;
  reset(): void;
}

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

class Mismatch extends Error {}

export async function startFakeS3(opts: FakeS3Options = {}): Promise<FakeS3> {
  const bucket = opts.bucket ?? "rackmap-backups";
  const accessKeyId = opts.accessKeyId ?? "AKIAIOSFODNN7EXAMPLE";
  const secretAccessKey = opts.secretAccessKey ?? "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  const region = opts.region ?? "us-east-1";
  const defaultPageSize = opts.listPageSize ?? 1000;

  const objects = new Map<string, StoredObject>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer>; nextId: number }>();
  const log: FakeRequestLog[] = [];
  const authFailures: Array<{ url: string; reason: string }> = [];
  let redirect: { status: number; location: string } | null = null;
  let canned: { status: number; code: string; message: string } | null = null;
  let verifySecret = secretAccessKey;
  let strictBodyHash = false;
  let unknownBucket = false;
  let failPartN = 0;
  let failPartStatus = 500;
  let partCounter = 0;
  let failComplete = false;
  let ignorePrefixFilter = false;
  let omitLastModified = false;
  let missingOnHead = false;
  let headBytes: number | null = null;
  let denyWrites = false;
  let redirectAnswers = 0;

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err) => {
      // Never let a throw become an unhandled rejection that hangs a test.
      res.writeHead(500, { "content-type": "application/xml" });
      res.end(xmlError("InternalError", err instanceof Error ? err.message : "fake failure"));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    objects,
    log,
    authFailures,
    get redirectAnswers() {
      return redirectAnswers;
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    redirectEvery(status, location) {
      redirect = { status, location };
      canned = null;
    },
    failEvery(status, code, message) {
      canned = { status, code, message: message ?? code };
      redirect = null;
    },
    wrongSecret() {
      verifySecret = "different-secret-key-for-negative-tests";
    },
    strictBodyHash(on) {
      strictBodyHash = on;
    },
    unknownBucket(on) {
      unknownBucket = on;
    },
    failPart(n, status = 500) {
      failPartN = n;
      failPartStatus = status;
      partCounter = 0;
    },
    failComplete(on) {
      failComplete = on;
    },
    ignorePrefixFilter(on) {
      ignorePrefixFilter = on;
    },
    omitLastModified(on) {
      omitLastModified = on;
    },
    missingOnHead(on) {
      missingOnHead = on;
    },
    headReportsBytes(bytes) {
      headBytes = bytes;
    },
    denyWrites(on) {
      denyWrites = on;
    },
    reset() {
      objects.clear();
      uploads.clear();
      log.length = 0;
      authFailures.length = 0;
      redirect = null;
      canned = null;
      verifySecret = secretAccessKey;
      strictBodyHash = false;
      unknownBucket = false;
      failPartN = 0;
      partCounter = 0;
      failComplete = false;
      ignorePrefixFilter = false;
      omitLastModified = false;
      missingOnHead = false;
      headBytes = null;
      denyWrites = false;
      redirectAnswers = 0;
    },
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const body = await readBody(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
    }
    log.push({ method: req.method ?? "GET", url: rawUrl, headers, bodyBytes: body.length });

    if (redirect) {
      redirectAnswers++;
      res.writeHead(redirect.status, { location: redirect.location });
      res.end();
      return;
    }
    if (canned) {
      // A canned answer, BEFORE signature verification: it stands in for a server
      // that fails you regardless of how correctly you signed (bucket policy,
      // throttling, or a200 whose body is not the document you asked for).
      res.writeHead(canned.status, { "content-type": "application/xml" });
      res.end(canned.status === 200 ? "<html>not an S3 document</html>" : xmlError(canned.code, canned.message));
      return;
    }

    let auth: AuthHeader;
    try {
      auth = parseAuth(headers.authorization ?? "");
    } catch (err) {
      authFailures.push({ url: rawUrl, reason: "unparseable" });
      return deny(res, 400, "AuthorizationHeaderMalformed", err instanceof Error ? err.message : "bad header");
    }
    if (auth.accessKeyId !== accessKeyId) {
      authFailures.push({ url: rawUrl, reason: "InvalidAccessKeyId" });
      return deny(res, 403, "InvalidAccessKeyId", "The access key ID you provided does not exist in our records.");
    }
    if (auth.service !== "s3") {
      authFailures.push({ url: rawUrl, reason: "service" });
      return deny(res, 403, "AccessDenied", "Expected the s3 service in the credential scope.");
    }
    if (auth.region !== region) {
      authFailures.push({ url: rawUrl, reason: "region" });
      return deny(res, 403, "AuthorizationHeaderMalformed", `The authorization header is malformed; the region '${auth.region}' is wrong; expecting '${region}'`);
    }
    const skewMinutes = Math.abs(Date.now() - Date.parse(amzDateToIso(headers["x-amz-date"] ?? auth.dateStamp))) / 60_000;
    if (skewMinutes > 15) {
      authFailures.push({ url: rawUrl, reason: "RequestTimeTooSkewed" });
      return deny(res, 403, "RequestTimeTooSkewed", "The difference between the request time and the current time is too large.");
    }

    const [rawPath, rawQuery = ""] = splitOnce(rawUrl, "?");
    // Path style asks for `/bucket/key`; virtual-hosted style puts the bucket in
    // the Host header and the whole path is the key. Both are supported so the
    // same fake can prove the client signs the style it says it uses.
    const virtualHosted = (headers["host"] ?? "").startsWith(`${bucket}.`);
    const bucketSegment = virtualHosted ? bucket : rawPath.replace(/^\//, "").split("/")[0];
    const rawKey = virtualHosted ? rawPath.replace(/^\//, "") : rawPath.replace(/^\//, "").split("/").slice(1).join("/");

    if (bucketSegment !== bucket || unknownBucket) {
      return deny(res, 404, "NoSuchBucket", "The specified bucket does not exist.");
    }

    const payloadHash = headers["x-amz-content-sha256"] ?? "";
    try {
      verifySignature({
        method: req.method ?? "GET",
        rawPath,
        rawQuery,
        headers,
        auth,
        payloadHash,
        secretAccessKey: verifySecret,
        region,
      });
    } catch (err) {
      authFailures.push({ url: rawUrl, reason: "SignatureDoesNotMatch" });
      return deny(
        res,
        403,
        "SignatureDoesNotMatch",
        `The request signature we calculated does not match the signature you provided. Check your key and signing method. (${err instanceof Error ? err.message : ""})`,
      );
    }
    if (strictBodyHash && payloadHash !== crypto.createHash("sha256").update(body).digest("hex")) {
      return deny(res, 403, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
    }

    const query = parseRawQuery(rawQuery);
    const key = decodeKey(rawKey);

    // ── multipart ───────────────────────────────────────────────────────────
    if (req.method === "POST" && query.has("uploads")) {
      const id = `upload-${uploads.size + 1}-${crypto.randomBytes(4).toString("hex")}`;
      uploads.set(id, { key, parts: new Map(), nextId: 1 });
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }
    if (denyWrites && (req.method === "PUT" || req.method === "POST" || req.method === "DELETE")) {
      return deny(res, 403, "AccessDenied", "The access key id is read-only (injected).");
    }
    const uploadId = query.get("uploadId");
    if (uploadId !== undefined) {
      const up = uploads.get(uploadId);
      if (!up) return deny(res, 404, "NoSuchUpload", "The specified multipart upload does not exist.");
      if (req.method === "POST") {
        if (failComplete) return deny(res, 500, "InternalError", "CompleteMultipartUpload failed (injected).");
        const wanted = parseCompleteBody(body);
        const parts: Buffer[] = [];
        for (const p of wanted) {
          const chunk = up.parts.get(p.partNumber);
          if (!chunk) return deny(res, 400, "InvalidPart", `Part ${p.partNumber} was never uploaded.`);
          const etag = crypto.createHash("md5").update(chunk).digest("hex");
          if (etag !== p.etag) return deny(res, 400, "InvalidPart", `ETag mismatch for part ${p.partNumber}.`);
          parts.push(chunk);
        }
        const full = Buffer.concat(parts);
        objects.set(up.key, {
          body: full,
          etag: `${crypto.createHash("md5").update(full).digest("hex")}-${parts.length}`,
          lastModified: new Date(),
          headers: {},
        });
        uploads.delete(uploadId);
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Location>http://127.0.0.1:${port}/${bucket}/${rawKey}</Location><Bucket>${bucket}</Bucket><Key>${xmlEscape(up.key)}</Key><ETag>&quot;${objects.get(up.key)!.etag}&quot;</ETag></CompleteMultipartUploadResult>`);
        return;
      }
      if (req.method === "DELETE") {
        uploads.delete(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }
    }
    if (req.method === "PUT" && query.has("partNumber") && uploadId !== undefined) {
      const up = uploads.get(uploadId);
      if (!up) return deny(res, 404, "NoSuchUpload", "The specified multipart upload does not exist.");
      partCounter++;
      if (failPartN > 0 && partCounter === failPartN) return deny(res, failPartStatus, "InternalError", "Part upload failed (injected).");
      const n = Number(query.get("partNumber"));
      if (!Number.isInteger(n) || n < 1 || n > 10_000) return deny(res, 400, "InvalidArgument", "partNumber must be 1..10000.");
      up.parts.set(n, body);
      res.writeHead(200, { etag: `"${crypto.createHash("md5").update(body).digest("hex")}"` });
      res.end();
      return;
    }

    // ── listings ────────────────────────────────────────────────────────────
    if (req.method === "GET" && rawKey === "" && query.get("list-type") === "2") {
      respondListing(res, query);
      return;
    }

    // ── single objects ──────────────────────────────────────────────────────
    if (req.method === "PUT") {
      objects.set(key, {
        body,
        etag: crypto.createHash("md5").update(body).digest("hex"),
        lastModified: new Date(),
        headers: { ...headers },
      });
      res.writeHead(200, { etag: `"${objects.get(key)!.etag}"` });
      res.end();
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const o = objects.get(key);
      if (!o) return deny(res, 404, "NoSuchKey", "The specified key does not exist.");
      if (req.method === "HEAD" && missingOnHead) {
        return deny(res, 404, "NoSuchKey", "The specified key does not exist. (injected: HEAD disagrees with PUT)");
      }
      const announcedHeadBytes = req.method === "HEAD" && headBytes !== null ? headBytes : o.body.length;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(announcedHeadBytes),
        etag: `"${o.etag}"`,
        "last-modified": o.lastModified.toUTCString(),
      });
      res.end(req.method === "HEAD" ? undefined : o.body);
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key); // S3 answers 204 even for a key that was not there.
      res.writeHead(204);
      res.end();
      return;
    }
    return deny(res, 501, "NotImplemented", `The fake does not implement ${req.method}.`);
  }

  function respondListing(res: http.ServerResponse, query: Map<string, string>): void {
    const prefix = query.get("prefix") ?? "";
    const maxKeys = Math.max(0, Number(query.get("max-keys") ?? String(defaultPageSize)) || defaultPageSize);
    const token = query.get("continuation-token") ?? "";
    const start = token === "" ? 0 : Number(Buffer.from(token, "base64").toString("utf8"));
    if (!Number.isInteger(start) || start < 0) {
      return deny(res, 400, "InvalidArgument", "continuation-token is not valid.");
    }
    const all = [...objects.entries()]
      .filter(([k]) => ignorePrefixFilter || k.startsWith(prefix))
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const page = all.slice(start, start + maxKeys);
    const truncated = start + maxKeys < all.length;
    const contents = page
      .map(
        ([k, o]) =>
          `<Contents><Key>${xmlEscape(k)}</Key>${omitLastModified ? "" : `<LastModified>${o.lastModified.toISOString()}</LastModified>`}<ETag>&quot;${o.etag}&quot;</ETag><Size>${o.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
      )
      .join("");
    res.writeHead(200, { "content-type": "application/xml" });
    res.end(
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${contents}${truncated ? `<NextContinuationToken>${Buffer.from(String(start + maxKeys), "utf8").toString("base64")}</NextContinuationToken>` : ""}</ListBucketResult>`,
    );
  }
}

/* ───────────────────────── SigV4 VERIFICATION (server side) ─────────────────── */

interface AuthHeader {
  accessKeyId: string;
  dateStamp: string;
  region: string;
  service: string;
  signedHeaders: string[];
  signature: string;
}

function parseAuth(header: string): AuthHeader {
  const m = /^AWS4-HMAC-SHA256\s+(.*)$/.exec(header.trim());
  if (!m) throw new Error("missing AWS4-HMAC-SHA256 prefix");
  const parts: Record<string, string> = {};
  for (const piece of splitAuthz(m[1]!)) {
    const eq = piece.indexOf("=");
    if (eq < 0) throw new Error("malformed element");
    parts[piece.slice(0, eq).trim()] = piece.slice(eq + 1).trim();
  }
  const cred = parts["Credential"];
  const signed = parts["SignedHeaders"];
  const signature = parts["Signature"];
  if (!cred || !signed || !signature) throw new Error("missing Credential/SignedHeaders/Signature");
  const c = cred.split("/");
  if (c.length !== 5) throw new Error("credential scope must have 5 elements");
  return {
    accessKeyId: c[0]!,
    dateStamp: c[1]!,
    region: c[2]!,
    service: c[3]!,
    signedHeaders: signed.split(";").map((s) => s.trim().toLowerCase()),
    signature,
  };
}

/** `Credential=a/b/c/d/e, SignedHeaders=h1;h2, Signature=hex` — commas are not quoted. */
function splitAuthz(s: string): string[] {
  return s.split(",").map((p) => p.trim()).filter(Boolean);
}

/** `20150830T123600Z` -> `2015-08-30T12:36:00Z`. */
function amzDateToIso(amzDate: string): string {
  if (!/^\d{8}T\d{6}Z$/.test(amzDate)) return amzDate;
  return `${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`;
}

function verifySignature(args: {
  method: string;
  rawPath: string;
  rawQuery: string;
  headers: Record<string, string>;
  auth: AuthHeader;
  payloadHash: string;
  secretAccessKey: string;
  region: string;
}): void {
  const amzDate = args.headers["x-amz-date"];
  if (!amzDate) throw new Mismatch("x-amz-date missing");
  const dateStamp = args.auth.dateStamp;
  if (!amzDate.startsWith(dateStamp)) throw new Mismatch("date stamp disagrees with x-amz-date");
  if (!args.payloadHash) throw new Mismatch("x-amz-content-sha256 missing");
  if (!args.auth.signedHeaders.includes("host")) throw new Mismatch("host must be signed for S3");
  if (!args.auth.signedHeaders.includes("x-amz-content-sha256")) throw new Mismatch("x-amz-content-sha256 must be signed");

  // S3 signs the path exactly as requested: it is already percent-encoded, and
  // re-encoding it would produce %25… where the wire has %…
  const canonicalUri = args.rawPath === "" ? "/" : args.rawPath;
  const canonicalQuery = canonicalQueryString(args.rawQuery);

  const canonicalHeaders = args.auth.signedHeaders
    .map((name) => {
      const value = args.headers[name];
      if (value === undefined) throw new Mismatch(`signed header ${name} absent from the request`);
      return `${name}:${collapse(value)}\n`;
    })
    .join("");

  const canonical = [
    args.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    args.auth.signedHeaders.join(";"),
    args.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${args.region}/${args.auth.service}/aws4_request`;
  const sts = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    crypto.createHash("sha256").update(canonical, "utf8").digest("hex"),
  ].join("\n");

  const hmac = (key: crypto.BinaryLike, data: string) => crypto.createHmac("sha256", key).update(data, "utf8").digest();
  const signing = hmac(
    hmac(hmac(hmac(`AWS4${args.secretAccessKey}`, dateStamp), args.region), args.auth.service),
    "aws4_request",
  );
  const expected = crypto.createHmac("sha256", signing).update(sts, "utf8").digest("hex");
  const got = Buffer.from(args.auth.signature, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    throw new Mismatch(`canonical request was\n${canonical}`);
  }
}

/** Decode, strictly re-encode, sort. The empty value keeps its `=`. */
function canonicalQueryString(rawQuery: string): string {
  if (rawQuery === "") return "";
  return rawQuery
    .split("&")
    .filter((p) => p !== "")
    .map((pair) => {
      const idx = pair.indexOf("=");
      const rawName = idx < 0 ? pair : pair.slice(0, idx);
      const rawValue = idx < 0 ? "" : pair.slice(idx + 1);
      return [uriEncode(sigV4Decode(rawName)), uriEncode(sigV4Decode(rawValue))] as const;
    })
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function sigV4Decode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    throw new Mismatch(`query component "${s}" is not valid percent-encoding`);
  }
}

/** RFC 3986 with only unreserved left literal — the same rules SigV4 mandates. */
function uriEncode(component: string): string {
  let out = "";
  for (const byte of Buffer.from(component, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function collapse(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/* ───────────────────────────────── plumbing ─────────────────────────────────── */

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function splitOnce(s: string, sep: string): [string, string] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)];
}

/**
 * Raw query → map, values DECODED for ROUTING only (canonicalisation is a
 * separate code path and never looks at this). A valueless key maps to "" and is
 * detected with `has()`.
 */
function parseRawQuery(rawQuery: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of rawQuery.split("&")) {
    if (pair === "") continue;
    const idx = pair.indexOf("=");
    const name = sigV4Decode(idx < 0 ? pair : pair.slice(0, idx));
    out.set(name, idx < 0 ? "" : sigV4Decode(pair.slice(idx + 1)));
  }
  return out;
}

/** The object key as the client meant it: the raw path segment, percent-decoded once. */
function decodeKey(rawKey: string): string {
  return sigV4Decode(rawKey);
}

function parseCompleteBody(body: Buffer): Array<{ partNumber: number; etag: string }> {
  const xml = body.toString("utf8");
  const out: Array<{ partNumber: number; etag: string }> = [];
  for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const n = /<PartNumber>(\d+)<\/PartNumber>/.exec(m[1]!)?.[1];
    const tag = /<ETag>&quot;([^&]+)&quot;<\/ETag>|<ETag>"?([^"<]+)"?<\/ETag>/.exec(m[1]!);
    if (!n || !tag) throw new Mismatch("CompleteMultipartUpload body is malformed");
    out.push({ partNumber: Number(n), etag: (tag[1] ?? tag[2] ?? "").trim() });
  }
  return out;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function xmlError(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message><RequestId>fake</RequestId></Error>`;
}

function deny(res: http.ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { "content-type": "application/xml" });
  res.end(xmlError(code, message));
}

export const EMPTY_PAYLOAD_SHA256 = EMPTY_SHA256;

/**
 * A second, dumb listener used to prove a redirect is never followed: it records
 * every request it receives (including whether `authorization` arrived) and
 * answers 200. If RackMap ever followed a 3xx, the credential would land here.
 */
export interface FakeSink {
  readonly port: number;
  readonly origin: string;
  readonly hits: Array<{ method: string; url: string; authorization: string | null }>;
  stop(): Promise<void>;
}

export async function startFakeSink(): Promise<FakeSink> {
  const hits: Array<{ method: string; url: string; authorization: string | null }> = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method ?? "GET", url: req.url ?? "", authorization: (req.headers.authorization as string | undefined) ?? null });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("sink");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    hits,
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
