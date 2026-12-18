import { createHash, createHmac } from "node:crypto";

/**
 * AWS Signature Version 4 — a dependency-free signer for S3-compatible object
 * storage (T3-B).
 *
 * Why this file exists instead of `@aws-sdk/client-s3`: the repo's standing
 * position is that small hand-rolled pieces with sharp tests beat a 40 MB
 * dependency tree (`p-limit` being the recent exception). SigV4 is a
 * well-specified HMAC chain — roughly this many lines — and it is testable to
 * the BYTE against AWS's own published credential test suite
 * (aws-sig-v4-test-suite, the `AKIDEXAMPLE` vectors used by every SDK in
 * existence). The assertions in `tests/aws-sigv4.test.ts` are the literal
 * `.creq` / `.sts` / `.authz` files from that suite, not values this code
 * produced for itself.
 *
 * Scope cut deliberately:
 *  - HEADER signing only. No presigned (query-string) URLs: nothing in RackMap
 *    needs to hand a browser a bearer URL, and a feature with no caller is a
 *    feature with no evidence it works.
 *  - `UNSIGNED-PAYLOAD` / chunked streaming are NOT implemented. Every request
 *    here carries a body small enough to hash up front (a pg_dump part read
 *    into memory, or one multipart part), so `x-amz-content-sha256` is always
 *    the real digest — which also means S3 itself verifies the body integrity,
 *    for free.
 *  - No anonymous (unsigned) mode and no S3 Express SessionAuth.
 */

export const SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";

/** SHA-256 of the empty string; what GET/HEAD/DELETE sign as their payload. */
export const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Headers that must never be signed: hop-by-hop framing, or material that is
 * not ours to re-sign (Authorization is the SIGNATURE OUTPUT). */
const NEVER_SIGNED = new Set([
  "authorization",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-connection",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "expect",
  "sec-websocket-key",
  "sec-websocket-version",
]);

/**
 * RFC 3986 strict percent-encoding. Unreserved is A-Za-z0-9-._~ — everything
 * else becomes %XX (uppercase hex), byte by byte in UTF-8. This is NOT
 * `encodeURIComponent`: that leaves `!'()*` raw, and S3 then signs something
 * other than what goes on the wire.
 */
export function uriEncode(component: string): string {
  let out = "";
  for (const ch of component) {
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else for (const byte of Buffer.from(ch, "utf8")) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/**
 * Canonical URI: every path SEGMENT strictly encoded, `/` preserved, empty
 * path means "/". Dot segments (`.` / `..`) are removed first, as the suite's
 * normalize-path vector requires; consecutive slashes are NOT collapsed.
 */
export function canonicalUri(path: string): string {
  let p = path || "/";
  if (/(^|\/)\.{1,2}$/.test(p) || p.includes("./") || p.includes("../")) {
    const absolute = p.startsWith("/");
    const trailingSlash = p.endsWith("/") && p !== "/";
    const out: string[] = [];
    for (const seg of p.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    p = (absolute ? "/" : "") + out.join("/") + (trailingSlash && !p.endsWith("/") ? "/" : "");
    if (p === "") p = absolute ? "/" : "";
  }
  return p.split("/").map(uriEncode).join("/");
}

/**
 * Canonical query string: parameters sorted by encoded name, then by value for
 * a repeated name, `key=value` (empty value for a valueless key), joined by
 * `&`. Sorting compares the encoded strings byte-wise.
 */
export function canonicalQuery(params: Record<string, string | null | undefined> | undefined): string {
  if (!params) return "";
  const pairs: Array<[string, string]> = [];
  for (const [rawKey, rawValue] of Object.entries(params)) {
    if (rawValue === undefined) continue;
    pairs.push([uriEncode(rawKey), rawValue === null ? "" : uriEncode(rawValue)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * One header value, exactly as the spec requires: leading/trailing whitespace
 * trimmed and every run of internal whitespace — including line folds, since
 * a folded header arrives with CRLF+SP inside the value — replaced by a
 * single space.
 *
 * The published suite ships no multiline vector (there is a known gap between
 * the spec and the suite here), so the fold half of this rule is asserted
 * against the written spec, not a fixed AWS string. `aws-sigv4.test.ts` says
 * so out loud instead of pretending the vector exists.
 */
export function canonicalHeaderValue(value: string): string {
  return value.trim().replace(/[\t\r\n ]+/g, " ");
}

/** Sorted `a;b;c` list plus the canonical-headers block. Duplicate names are
 * combined into one comma-separated value (suite: get-header-key-duplicate). */
export function canonicalHeaders(headers: Record<string, string>): { canonical: string; signed: string[] } {
  const merged = new Map<string, string[]>();
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (NEVER_SIGNED.has(key)) continue;
    const list = merged.get(key) ?? [];
    list.push(canonicalHeaderValue(value));
    merged.set(key, list);
  }
  const signed = [...merged.keys()].sort();
  const canonical = signed.map((k) => `${k}:${merged.get(k)!.join(",")}\n`).join("");
  return { canonical, signed };
}

export interface CanonicalRequestArgs {
  method: string;
  /** Raw (un-encoded) path; canonicalised here — unless canonicalPath is given. */
  path: string;
  query?: Record<string, string | null | undefined>;
  /** Headers to sign, including host and x-amz-date. */
  headers: Record<string, string>;
  /** Hex SHA-256 of the exact body bytes on the wire (EMPTY_PAYLOAD_SHA256 for none). */
  payloadHash: string;
  /**
   * Pre-encoded canonical path/query, used VERBATIM. For clients that build the
   * wire URL themselves with the strict encoder: re-encoding an already-encoded
   * path would sign `%2520` where the wire says `%20` — a signature mismatch
   * and nothing else. When set, `path`/`query` are ignored.
   */
  canonicalPath?: string;
  canonicalQuery?: string;
}

/** The exact six-part canonical request string. */
export function canonicalRequest(args: CanonicalRequestArgs): string {
  const { canonical, signed } = canonicalHeaders(args.headers);
  return [
    args.method.toUpperCase(),
    args.canonicalPath ?? canonicalUri(args.path),
    args.canonicalQuery ?? canonicalQuery(args.query),
    canonical,
    signed.join(";"),
    args.payloadHash,
  ].join("\n");
}

export function credentialScope(dateStamp: string, region: string, service: string): string {
  return `${dateStamp}/${region}/${service}/aws4_request`;
}

export function stringToSign(timestamp: string, scope: string, canonical: string): string {
  return [SIGV4_ALGORITHM, timestamp, scope, sha256Hex(canonical)].join("\n");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** The four-step key derivation: kDate → kRegion → kService → kSigning. */
export function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

export function signatureFor(signingKey: Buffer, sts: string): string {
  return createHmac("sha256", signingKey).update(sts, "utf8").digest("hex");
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** `20150830T123600Z` + `20150830` — the two timestamp shapes SigV4 uses, from one Date. */
export function amzTimestamp(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * Derive the signing Host header from a URL the same way Node's http client
 * will send it (default port omitted), so the signature cannot disagree with
 * the wire. An IPv6 host is bracketed.
 */
export function hostFromUrl(url: URL): { hostname: string; host: string; port: number; tls: boolean } {
  const tls = url.protocol === "https:";
  const port = Number(url.port) || (tls ? 443 : 80);
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  const bracketed = bare.includes(":") ? `[${bare}]` : bare;
  return { hostname: bare, host: port === (tls ? 443 : 80) ? bracketed : `${bracketed}:${port}`, port, tls };
}

export interface SignRequestInput {
  method: string;
  url: URL;
  /** Headers to sign (content-length, content-type, x-amz-*). `host` and `x-amz-date` are managed here; a caller-provided x-amz-date is overridden. */
  headers?: Record<string, string>;
  /** Body bytes; null/undefined means an empty body (signs EMPTY_PAYLOAD_SHA256). */
  body?: Buffer | string | null;
  /** Extra raw query params to sign (the URL's own search params are folded in too). */
  query?: Record<string, string | null>;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | null;
  /** Injectable clock; tests pass a fixed Date so the published vectors are deterministic. */
  now?: Date;
  /**
   * Sign and emit `x-amz-content-sha256` (default true). It is REQUIRED by S3
   * and every S3-compatible server, so the default is on; it is NOT part of
   * generic SigV4, and the generic test-suite vectors sign without it —
   * `aws-sigv4.test.ts` turns it off to reproduce those byte-for-byte.
   */
  contentHashHeader?: boolean;
  /**
   * Pre-encoded canonical path + raw query to sign VERBATIM (see
   * `CanonicalRequestArgs`). The S3 client uses these because it builds the
   * wire URL with strict encoding itself and needs the canonical request to be
   * the same bytes; deriving them from `url` would double-encode `%`. Set
   * `canonicalQuery` to the same string you put after `?` on the wire.
   */
  canonicalPath?: string;
  canonicalQuery?: string;
}

export interface SignedRequest {
  /** Headers to send: the caller's headers plus x-amz-date, x-amz-content-sha256, (x-amz-security-token) and authorization. */
  headers: Record<string, string>;
  /** Diagnostics/testing surface — never contains the secret. */
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  authorization: string;
}

/**
 * Sign one request. Returns the headers for the wire plus the intermediate
 * values, so a failure can be diagnosed and so tests can assert the whole
 * `.creq` → `.sts` → `.authz` chain rather than just the end.
 *
 * The payload hash is computed here from the exact bytes passed in — the
 * caller MUST send that same Buffer. That is the property a streaming/chunked
 * signature would break, which is why streaming is not supported.
 */
export function signRequest(input: SignRequestInput): SignedRequest {
  const now = input.now ?? new Date();
  const { amzDate, dateStamp } = amzTimestamp(now);
  const service = input.service ?? "s3";

  const query: Record<string, string | null> = {};
  for (const [k, v] of input.url.searchParams.entries()) query[k] = v;
  if (input.query) Object.assign(query, input.query);

  const payloadHash = input.body == null ? EMPTY_PAYLOAD_SHA256 : sha256Hex(input.body);
  const host = hostFromUrl(input.url);

  const toSign: Record<string, string> = { host: host.host, ...lowerKeys(input.headers) };
  toSign["x-amz-date"] = amzDate;
  const includeContentHash = input.contentHashHeader !== false;
  if (includeContentHash) toSign["x-amz-content-sha256"] = payloadHash;
  if (input.sessionToken) toSign["x-amz-security-token"] = input.sessionToken;

  const canonical = canonicalRequest({
    method: input.method,
    path: input.url.pathname,
    ...(input.canonicalPath !== undefined
      ? { canonicalPath: input.canonicalPath, canonicalQuery: input.canonicalQuery ?? "" }
      : { query }),
    headers: toSign,
    payloadHash,
  });
  const scope = credentialScope(dateStamp, input.region, service);
  const sts = stringToSign(amzDate, scope, canonical);
  const key = deriveSigningKey(input.secretAccessKey, dateStamp, input.region, service);
  const signature = signatureFor(key, sts);
  const signedHeaderList = canonicalHeaders(toSign).signed.join(";");
  const authorization =
    `${SIGV4_ALGORITHM} Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaderList}, Signature=${signature}`;

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(toSign)) {
    if (k === "host") continue; // the http client sends Host itself; signing it is enough
    headers[k] = v;
  }
  headers.authorization = authorization;
  return { headers, canonicalRequest: canonical, stringToSign: sts, signature, authorization };
}

function lowerKeys(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}
