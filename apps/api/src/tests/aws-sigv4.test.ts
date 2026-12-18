import { describe, it, expect } from "vitest";
import {
  EMPTY_PAYLOAD_SHA256,
  amzTimestamp,
  canonicalHeaders,
  canonicalQuery,
  canonicalRequest,
  canonicalUri,
  credentialScope,
  deriveSigningKey,
  sha256Hex,
  signRequest,
  signatureFor,
  stringToSign,
  uriEncode,
} from "../lib/aws-sigv4.js";

/**
 * SigV4 against AWS's own published material. Two independent sources:
 *
 * 1. THE AWS CREDENTIAL TEST SUITE (`aws-sig-v4-test-suite` — AWS-maintained,
 *    the vectors every SDK is checked against; transcribed verbatim from the
 *    faithful mirror github.com/rhymu8354/aws-sig-v4-test-suite on 2026-12-18).
 *    The suite publishes its key pair, so each case here asserts the ENTIRE
 *    chain: the `.creq` file bytes, the `.sts` file bytes, and the signature
 *    hex from the `.authz` file. Credentials are the suite's documented
 *    examples and are NOT secrets:
 *      access key    AKIDEXAMPLE
 *      secret key    wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY
 *      region/service us-east-1 / service  (scope `20150830/us-east-1/service/aws4_request`)
 *      date          20150830T123600Z
 *    The suite is generic SigV4, which does not sign `x-amz-content-sha256`
 *    (that header is S3-only), so these vectors run with
 *    `contentHashHeader: false`; production calls use the default true.
 *
 * 2. THE S3 API REFERENCE'S signing walkthroughs ("Example: GET Object",
 *    "Example: PUT Object", "Example: GET Bucket Lifecycle" of the header-based
 *    authentication page). Those run against the REAL S3 shape (service `s3`,
 *    signed `x-amz-content-sha256`, virtual-hosted bucket hosts, `$` in keys)
 *    but omit their secret key ("YourSecretAccessKey"), so the only honest
 *    assertions available are the SECRET-INDEPENDENT parts: the canonical
 *    request bytes and the StringToSign — whose fourth line is SHA-256 over
 *    AWS's own canonical request, so matching it proves our bytes equal theirs
 *    without knowing any key. Their signature hexes are NOT asserted anywhere:
 *    recomputing them would mean guessing the key, and a test that guessed the
 *    key and "matched" would be tautological. The signature-verifying fake S3
 *    server in `s3-object-store.test.ts` closes that loop end to end.
 *
 * Honest gaps, stated rather than papered over:
 *  - `get-header-value-multiline` and `put-binary-data` do NOT exist in the
 *    published suite (there is no multiline header vector — a known
 *    spec-vs-suite gap — and no `.creq`/`.authz` pair is published for binary
 *    PUTs). Trimming is covered by the real `get-header-value-trim` vector;
 *    whitespace FOLDING is asserted against the written spec and marked as
 *    such below; binary payload hashing is exercised end-to-end by the fake
 *    S3 server, which rejects any body that does not match its signed hash.
 *  - A standalone chain (`credentialScope` → `stringToSign` →
 *    `deriveSigningKey` → `signatureFor`) is asserted step by step so the
 *    maths has a verification path that does not go through `signRequest()`.
 */

const AK = "AKIDEXAMPLE";
const SK = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
const VECTOR_DATE = new Date("2015-08-30T12:36:00.000Z");

/** Sign in the generic suite's shape: host example.amazonaws.com, service `service`. */
function signSuite(
  method: string,
  path: string,
  headers: Record<string, string>,
  opts?: { query?: Record<string, string | null>; body?: string },
) {
  return signRequest({
    method,
    url: new URL(`https://example.amazonaws.com${path}`),
    headers,
    body: opts?.body ?? null,
    query: opts?.query,
    region: "us-east-1",
    service: "service",
    accessKeyId: AK,
    secretAccessKey: SK,
    now: VECTOR_DATE,
    contentHashHeader: false, // the generic vectors sign without x-amz-content-sha256
  });
}

describe("aws-sig-v4-test-suite published vectors — full chain", () => {
  it("get-vanilla: .creq, .sts and .authz byte-for-byte", () => {
    const signed = signSuite("GET", "/", {});
    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/",
        "",
        "host:example.amazonaws.com",
        "x-amz-date:20150830T123600Z",
        "",
        "host;x-amz-date",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      ].join("\n"),
    );
    expect(signed.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20150830T123600Z",
        "20150830/us-east-1/service/aws4_request",
        "bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
      ].join("\n"),
    );
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("get-header-key-duplicate: repeated headers canonicalise to one comma-joined line", () => {
    // The .req file carries three `My-Header1:` lines; a client hands a
    // repeated header to signing as a comma-joined value, which is what the
    // suite's .creq shows.
    const signed = signSuite("GET", "/", { "my-header1": "value2,value2,value1" });
    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/",
        "",
        "host:example.amazonaws.com",
        "my-header1:value2,value2,value1",
        "x-amz-date:20150830T123600Z",
        "",
        "host;my-header1;x-amz-date",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      ].join("\n"),
    );
    expect(signed.signature).toBe("c9d5ea9f3f72853aea855b47ea873832890dbdd183b4468f858259531a5138ea");
  });

  it("get-header-value-trim: outer whitespace dropped, inner runs collapsed", () => {
    const signed = signSuite("GET", "/", { "my-header1": " value1 ", "my-header2": '"a   b   c"' });
    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/",
        "",
        "host:example.amazonaws.com",
        "my-header1:value1",
        'my-header2:"a b c"',
        "x-amz-date:20150830T123600Z",
        "",
        "host;my-header1;my-header2;x-amz-date",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      ].join("\n"),
    );
    expect(signed.signature).toBe("acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736");
  });

  it("get-unreserved: every unreserved character passes through unencoded", () => {
    const p = "/-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const signed = signSuite("GET", p, {});
    expect(signed.canonicalRequest.split("\n")[1]).toBe(p);
    expect(signed.signature).toBe("07ef7494c76fa4850883e2b006601f940f8a34d404d0cfa977f52a65bbf5f24f");
  });

  it("get-vanilla-query-order-key-case: query sorts by encoded key (uppercase first)", () => {
    const signed = signSuite("GET", "/", {}, { query: { Param2: "value2", Param1: "value1" } });
    expect(signed.canonicalRequest.split("\n")[2]).toBe("Param1=value1&Param2=value2");
    expect(signed.stringToSign.split("\n")[3]).toBe("816cd5b414d056048ba4f7c5386d6e0533120fb1fcfa93762cf0fc39e2cf19e0");
    expect(signed.signature).toBe("b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
  });

  it("get-vanilla-empty-query-key: one parameter", () => {
    const signed = signSuite("GET", "/", {}, { query: { Param1: "value1" } });
    expect(signed.canonicalRequest.split("\n")[2]).toBe("Param1=value1");
    expect(signed.signature).toBe("a67d582fa61cc504c4bae71f336f98b97f1ea3c7a6bfe1b6e45aec72011b9aeb");
  });

  it("post-vanilla: signature", () => {
    expect(signSuite("POST", "/", {}).signature).toBe("5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b");
  });

  it("post-x-www-form-urlencoded-parameters: real payload hash chain", () => {
    const signed = signSuite(
      "POST",
      "/",
      { "content-type": "application/x-www-form-urlencoded; charset=utf8", "content-length": "13" },
      { body: "Param1=value1" },
    );
    expect(signed.canonicalRequest).toBe(
      [
        "POST",
        "/",
        "",
        "content-length:13",
        "content-type:application/x-www-form-urlencoded; charset=utf8",
        "host:example.amazonaws.com",
        "x-amz-date:20150830T123600Z",
        "",
        "content-length;content-type;host;x-amz-date",
        "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e",
      ].join("\n"),
    );
    expect(signed.signature).toBe("9482c53856ce11a1ade57c7c51a11ac7c98c8eff3fc8482c482de4beeaaa4e7d");
  });

  it("the chain step by step (independent path): scope → sts → key → signature", () => {
    const scope = credentialScope("20150830", "us-east-1", "service");
    expect(scope).toBe("20150830/us-east-1/service/aws4_request");
    const creq = signSuite("GET", "/", {}).canonicalRequest;
    const sts = stringToSign("20150830T123600Z", scope, creq);
    expect(sts.split("\n")[3]).toBe("bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63");
    const key = deriveSigningKey(SK, "20150830", "us-east-1", "service");
    expect(signatureFor(key, sts)).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });
});

describe("S3 API reference signing walkthroughs (service=s3, x-amz-content-sha256 signed)", () => {
  // "Example: GET Object", "Example: PUT Object" and "Example: GET Bucket
  // Lifecycle" from the S3 header-based-authentication reference. AWS omits
  // their secret key, so only the secret-independent published bytes are
  // asserted — see the file header for why that is the honest limit.
  const EMPTY = EMPTY_PAYLOAD_SHA256;
  const DOC_DATE = new Date("2013-05-24T00:00:00.000Z");
  const docBase = {
    region: "us-east-1",
    service: "s3",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: SK, // unused by the assertions below; see file header
    now: DOC_DATE,
  };

  it("GET Object example: canonical request and StringToSign match the published bytes", () => {
    const signed = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { range: "bytes=0-9" },
      ...docBase,
    });
    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/test.txt",
        "",
        "host:examplebucket.s3.amazonaws.com",
        "range:bytes=0-9",
        `x-amz-content-sha256:${EMPTY}`,
        "x-amz-date:20130524T000000Z",
        "",
        "host;range;x-amz-content-sha256;x-amz-date",
        EMPTY,
      ].join("\n"),
    );
    // Line 4 is SHA-256 over AWS's own canonical request; matching it proves
    // byte equality without a secret.
    expect(signed.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20130524T000000Z",
        "20130524/us-east-1/s3/aws4_request",
        "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972",
      ].join("\n"),
    );
  });

  it("PUT Object example: `$` encodes to %24; storage-class and date headers sign", () => {
    const bodyHash = sha256Hex("Welcome to Amazon S3.");
    expect(bodyHash).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const signed = signRequest({
      method: "PUT",
      url: new URL("https://examplebucket.s3.amazonaws.com/test$file.text"),
      headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      body: "Welcome to Amazon S3.",
      ...docBase,
    });
    expect(signed.canonicalRequest).toBe(
      [
        "PUT",
        "/test%24file.text",
        "",
        "date:Fri, 24 May 2013 00:00:00 GMT",
        "host:examplebucket.s3.amazonaws.com",
        `x-amz-content-sha256:${bodyHash}`,
        "x-amz-date:20130524T000000Z",
        "x-amz-storage-class:REDUCED_REDUNDANCY",
        "",
        "date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class",
        bodyHash,
      ].join("\n"),
    );
    expect(signed.stringToSign.split("\n")[3]).toBe("9e0e90d9c76de8fa5b200d8c849cd5b8dc7a3be3951ddb7f6a76b4158342019d");
  });

  it("GET Bucket Lifecycle example: valueless `?lifecycle` signs as `lifecycle=`", () => {
    // URLSearchParams drops the valueless key, so pass it explicitly — the
    // documented rule is `lifecycle=`.
    const signed = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/"),
      query: { lifecycle: "" },
      ...docBase,
    });
    expect(signed.canonicalRequest.split("\n")[2]).toBe("lifecycle=");
  });
});

describe("aws-sigv4 — canonicalisation rules", () => {
  it("uriEncode is RFC 3986 strict, not encodeURIComponent", () => {
    expect(uriEncode("a b:c/d?e#f&g=%+*'~")).toBe("a%20b%3Ac%2Fd%3Fe%23f%26g%3D%25%2B%2A%27~");
    expect(uriEncode("é")).toBe("%C3%A9"); // UTF-8, two bytes
    expect(uriEncode("-._~")).toBe("-._~");
  });

  it("canonicalUri encodes each segment and keeps slashes", () => {
    expect(canonicalUri("/backups/a b/100%.dump")).toBe("/backups/a%20b/100%25.dump");
    expect(canonicalUri("")).toBe("/");
    expect(canonicalUri("/a//b")).toBe("/a//b"); // NOT collapsed
  });

  it("canonicalUri removes dot segments (the suite's normalize-path rule)", () => {
    expect(canonicalUri("/a/./b/../c")).toBe("/a/c");
    // RFC 3986 §5.2.4's own example: only two ".."s pop, "/a" survives.
    expect(canonicalUri("/a/b/c/./../../g")).toBe("/a/g");
    expect(canonicalUri("/../x")).toBe("/x");
  });

  it("canonicalQuery sorts by encoded key then value", () => {
    expect(canonicalQuery({ b: "2", a: "3", A: "1" })).toBe("A=1&a=3&b=2");
    expect(canonicalQuery({ Params: null, "a b": "c d" })).toBe("Params=&a%20b=c%20d");
    expect(canonicalQuery(undefined)).toBe("");
  });

  it("canonicalHeaders: lowercase sorted names, trimmed values, framing headers never signed", () => {
    const { canonical, signed } = canonicalHeaders({
      "X-Amz-Date": "20150830T123600Z",
      Host: "e.com",
      "transfer-encoding": "chunked",
      authorization: "Bearer x",
    });
    expect(canonical).toBe("host:e.com\nx-amz-date:20150830T123600Z\n");
    expect(signed).toEqual(["host", "x-amz-date"]);
  });

  it("spec rule (the public suite has NO multiline vector): folded values collapse to one space", () => {
    const signed = signSuite("GET", "/", { "my-header1": "value1  value2\r\n   value3" });
    expect(signed.canonicalRequest).toContain("my-header1:value1 value2 value3");
  });

  it("empty body signs the published empty-payload constant", () => {
    expect(sha256Hex(Buffer.alloc(0))).toBe(EMPTY_PAYLOAD_SHA256);
    const signed = signRequest({ method: "GET", url: new URL("https://e.amazonaws.com/"), region: "r", accessKeyId: AK, secretAccessKey: SK, now: VECTOR_DATE });
    expect(signed.headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
  });

  it("x-amz-date is always the signer's own clock — a caller override cannot desync the signature", () => {
    const signed = signSuite("GET", "/", { "x-amz-date": "20100101T000000Z" });
    expect(signed.headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(signed.signature).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("session token is signed and sent", () => {
    const signed = signRequest({
      method: "GET",
      url: new URL("https://example.amazonaws.com/"),
      region: "us-east-1",
      service: "service",
      accessKeyId: AK,
      secretAccessKey: SK,
      sessionToken: "SESSION",
      now: VECTOR_DATE,
      contentHashHeader: false,
    });
    expect(signed.headers["x-amz-security-token"]).toBe("SESSION");
    expect(signed.authorization).toContain("SignedHeaders=host;x-amz-date;x-amz-security-token");
  });

  it("never signs hop-by-hop framing or its own Authorization output", () => {
    const signed = signRequest({
      method: "PUT",
      url: new URL("http://minio.lan:9000/bucket/key"),
      headers: { "transfer-encoding": "chunked", connection: "close" },
      body: "hello",
      region: "us-east-1",
      accessKeyId: AK,
      secretAccessKey: SK,
      now: VECTOR_DATE,
    });
    expect(signed.authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date");
    expect(signed.headers.authorization).not.toContain("wJalr");
  });

  it("non-default ports are part of the signed Host (MinIO on :9000)", () => {
    const signed = signRequest({
      method: "GET",
      url: new URL("http://minio.lan:9000/b/k"),
      region: "us-east-1",
      accessKeyId: AK,
      secretAccessKey: SK,
      now: VECTOR_DATE,
    });
    expect(signed.canonicalRequest).toContain("host:minio.lan:9000");
  });

  it("amzTimestamp matches the suite's shape", () => {
    expect(amzTimestamp(VECTOR_DATE)).toEqual({ amzDate: "20150830T123600Z", dateStamp: "20150830" });
  });

  it("canonicalRequest helper composes the six parts in spec order", () => {
    const creq = canonicalRequest({
      method: "get",
      path: "/x",
      query: { z: "1" },
      headers: { host: "e.com" },
      payloadHash: "abc",
    });
    expect(creq.split("\n").slice(0, 2)).toEqual(["GET", "/x"]);
    expect(creq.endsWith("\nabc")).toBe(true);
  });
});
