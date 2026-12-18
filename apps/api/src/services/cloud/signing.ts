/**
 * Request signing for cloud provider APIs, hand-rolled and deliberately narrow.
 *
 * Why not a dependency: the obvious move is to install five provider SDKs. That
 * would add tens of megabytes and five transitive trees to a self-hosted tool
 * whose entire cloud feature is "GET a list of instances once a while". It would
 * also route those requests through HTTP clients this codebase does not control,
 * bypassing `lib/outbound-http.ts` — the module that pins DNS, refuses metadata
 * addresses, caps the body and decides what may be reached at all. Keeping the
 * signing local and the transport shared is the point, not an oversight.
 *
 * Each helper below is the minimum that satisfies one documented algorithm, with
 * the official test vector attached in the spec file:
 *
 *   - AWS Signature v4 (only what EC2 `DescribeInstances` needs)
 *   - OVH `$1$` SHA1 signature
 *   - GCP service-account JWT bearer (RS256) for an OAuth2 access token
 *   - plain bearer tokens for Hetzner and DigitalOcean (nothing to sign)
 */
import crypto from "node:crypto";

// ── AWS Signature Version 4 ──────────────────────────────────────────────────

export interface SigV4Input {
  method: "GET" | "POST";
  /** e.g. "ec2.eu-central-1.amazonaws.com" */
  host: string;
  /** Path only, "/" for a query-style EC2 call. */
  path: string;
  /** Already-encoded query string, without "?". "" when there is none. */
  query: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Session token for temporary credentials (assume-role / instance profile). */
  sessionToken?: string;
  /** Injectable for the test vectors; production uses the real clock. */
  amzDate?: string;
}

const EMPTY_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function hmac(key: crypto.BinaryLike | crypto.KeyObject, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

const sha256hex = (data: string) => crypto.createHash("sha256").update(data, "utf8").digest("hex");

/**
 * RFC 3986 encoding as AWS requires it (space -> %20, not +).
 *
 * `encodeSlash` matters and is not decoration: AWS defines the CANONICAL URI as
 * each path SEGMENT encoded and rejoined with `/` (so `/` survives there), while
 * canonical QUERY values encode `/` as `%2F`. Default true = the query-value
 * rule; the path in `signSigV4` encodes segment by segment instead.
 */
export function uriEncode(value: string, encodeSlash = true): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return encodeSlash ? encoded : encoded.replace(/%2F/g, "/");
}

/** The canonical URI: each path segment encoded, rejoined with unencoded `/`. */
export function canonicalUri(path: string): string {
  const path2 = path === "" ? "/" : path;
  return path2.split("/").map((seg) => uriEncode(seg)).join("/");
}

/**
 * Query-string sort as the canonical request demands it: sort by encoded key,
 * then by encoded value, both already URI-encoded. Sorting the decoded pairs and
 * encoding afterwards is a different order and produces an unmatchable signature.
 */
export function canonicalQuery(query: string): string {
  if (!query) return "";
  const pairs = query
    .split("&")
    .filter(Boolean)
    .map((kv) => {
      const eq = kv.indexOf("=");
      const rawKey = eq < 0 ? kv : kv.slice(0, eq);
      const rawValue = eq < 0 ? "" : kv.slice(eq + 1);
      // Re-encode from DECODED input: callers may pass either form, and the
      // canonical form is defined over decoded values.
      const k = uriEncode(decodeURIComponent(rawKey));
      const v = uriEncode(decodeURIComponent(rawValue));
      return [k, v] as const;
    });
  // Byte order, not locale order: AWS compares the encoded bytes, and
  // localeCompare can order e.g. "Z" before "a".
  const bytesThen = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  pairs.sort((a, b) => (a[0] === b[0] ? bytesThen(a[1], b[1]) : bytesThen(a[0], b[0])));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

export interface SignedRequest {
  headers: Record<string, string>;
  /** The canonical request, returned so a test can assert against the vector. */
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
}

/**
 * Sign one request. Returns the headers to send, including Authorization.
 *
 * Only `host`, `x-amz-date` (and `x-amz-security-token` when present) plus the
 * caller's own headers are signed; that is a valid subset as long as every
 * header passed in here is sent unchanged. `x-amz-content-sha256` is required for
 * S3 but not for the EC2 query API, which is the only thing RackMap calls.
 */
export function signSigV4(input: SigV4Input): SignedRequest {
  const amzDate = input.amzDate ?? new Date().toISOString().replace(/[:-]|\.\d{3}/g, ""); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = input.body ? sha256hex(input.body) : EMPTY_BODY_SHA256;

  const headers: Record<string, string> = {
    ...input.headers,
    host: input.host,
    "x-amz-date": amzDate,
    // Signed, not merely attached: an unsigned payload-hash header is one an
    // on-path attacker could change, and S3 requires it in SignedHeaders.
    "x-amz-content-sha256": payloadHash,
    ...(input.sessionToken ? { "x-amz-security-token": input.sessionToken } : {}),
  };

  const lowered = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    lowered.set(k.toLowerCase(), v.trim().replace(/\s+/g, " "));
  }
  const names = [...lowered.keys()].sort();
  const canonicalHeaders = `${names.map((n) => `${n}:${lowered.get(n)}`).join("\n")}\n`;
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    input.method,
    canonicalUri(input.path || "/"),
    canonicalQuery(input.query),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256hex(canonicalRequest)].join("\n");

  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  return {
    headers: {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    canonicalRequest,
    stringToSign,
    signature,
  };
}

// ── OVH ──────────────────────────────────────────────────────────────────────

/**
 * OVH's `$1$` signature: SHA1 hex over
 * `applicationSecret$consumerKey$METHOD$url$body$timestamp`.
 *
 * The `$` characters in the joined string are literal separators, and the
 * literal `$1$` prefix mimics an MD5-crypt banner — it is decoration, not a hash
 * identifier. Timestamp is SECONDS and must match the X-Ovh-Timestamp header the
 * request carries, or OVH replies 403 with a message about the delta.
 */
export interface OvhSignatureInput {
  applicationSecret: string;
  consumerKey: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Full URL as sent, including scheme and query — the URL is part of the hash. */
  url: string;
  body: string;
  timeSeconds: number;
}

export function ovhSignature(input: OvhSignatureInput): string {
  const joined = [
    input.applicationSecret,
    input.consumerKey,
    input.method.toUpperCase(),
    input.url,
    input.body,
    String(input.timeSeconds),
  ].join("$");
  return `$1$${crypto.createHash("sha1").update(joined, "utf8").digest("hex")}`;
}

export interface OvhRequestInput extends OvhSignatureInput {
  /** The application KEY (public half). Only the SECRET is hashed. */
  applicationKey: string;
}

/** The four headers an OVH call must carry. The application key travels in a
 * header; only the secret participates in the signature. */
export function ovhHeaders(input: OvhRequestInput): Record<string, string> {
  return {
    "X-Ovh-Application": input.applicationKey,
    "X-Ovh-Consumer": input.consumerKey,
    "X-Ovh-Timestamp": String(input.timeSeconds),
    "X-Ovh-Signature": ovhSignature(input),
  };
}

// ── Google Cloud ─────────────────────────────────────────────────────────────

export interface GcpJwtInput {
  clientEmail: string;
  /** PEM private key from the service-account JSON. */
  privateKeyPem: string;
  scopes: string[];
  tokenUri?: string;
  nowSeconds?: number;
  lifetimeSeconds?: number;
}

/**
 * RS256 assertion for the OAuth2 JWT-bearer grant (urn:ietf:params:oauth:grant-type:jwt-bearer).
 *
 * 15 minutes is the maximum Google accepts, and the shortest practical validity
 * limits the damage of a leaked assertion — so it is the default, not an option.
 */
export function gcpJwt(input: GcpJwtInput): string {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = now + (input.lifetimeSeconds ?? 900);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: input.clientEmail,
    scope: input.scopes.join(" "),
    aud: input.tokenUri ?? "https://oauth2.googleapis.com/token",
    iat: now,
    exp,
  };
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  const signingInput = `${b64(header)}.${b64(claims)}`;
  const signature = crypto.sign("rsa-sha256", Buffer.from(signingInput, "utf8"), {
    // A service-account JSON carries the PEM with LITERAL \n sequences; both that
    // form and a real multi-line PEM must work.
    key: input.privateKeyPem.replace(/\\n/g, "\n"),
    // PKCS#8 "PRIVATE KEY" PEMs from Google start with -----BEGIN PRIVATE KEY-----;
    // crypto.sign handles both that and PKCS#1.
    format: "pem",
  }).toString("base64url");
  return `${signingInput}.${signature}`;
}

/** Body for the token exchange. urlencoded, no client id/secret — this grant is
 * assertion-only. */
export const gcpTokenBody = (assertion: string) =>
  `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(assertion)}`;

export const gcpFormHeaders = { "content-type": "application/x-www-form-urlencoded" };

/** AWS/EC2 query bodies are form-encoded too. */
export const formHeaders = { "content-type": "application/x-www-form-urlencoded" };

/** Generate an RSA key pair, used by the tests to stand in for a service account. */
export function generateRsaKeyPairPem(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey, privateKey };
}

/**
 * Verify an RS256 JWT against a public key. Test helper only — RackMap mints
 * GCP assertions and never accepts one, so there is no production path where a
 * locally verified JWT would mean anything.
 */
export function verifyRs256(jwt: string, publicKeyPem: string): { header: Record<string, unknown>; payload: Record<string, unknown> } | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  const ok = crypto.verify(
    "rsa-sha256",
    Buffer.from(`${h}.${p}`, "utf8"),
    { key: publicKeyPem, format: "pem" },
    Buffer.from(sig, "base64url"),
  );
  if (!ok) return null;
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>,
  };
}
