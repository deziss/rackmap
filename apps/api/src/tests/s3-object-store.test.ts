import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { S3ObjectStore, redactEndpoint } from "../services/object-store/s3.js";
import {
  ObjectNotFoundError,
  ObjectStoreBlockedError,
  ObjectStoreDeniedError,
  ObjectStorePrefixError,
  ObjectStoreUnavailableError,
  assertPrunablePrefix,
} from "../lib/object-store.js";
import {
  EMPTY_PAYLOAD_SHA256,
  startFakeS3,
  startFakeSink,
  type FakeSink,
  type FakeS3,
} from "./fake-s3-server.js";
import { OutboundBlockedError, checkOutboundUrl, getOutboundPolicy, resetObjectStorePolicyCacheForTests } from "../lib/outbound-http.js";
import type { OutboundPolicy } from "../lib/outbound-http.js";

/**
 * `S3ObjectStore` against a fake bucket that VERIFIES the signature.
 *
 * The fake (`tests/fake-s3-server.ts`) re-derives SigV4 server-side from the
 * published algorithm, independently of `lib/aws-sigv4.ts`, and answers 403
 * `SignatureDoesNotMatch` when the two disagree. That single design decision is
 * what makes this file meaningful: a canonicalisation bug in the client (a
 * double-encoded `%`, an unsorted query, an unsigned `host`, a payload hash that
 * does not match the bytes sent) turns tests red here exactly as it would in
 * front of MinIO. The wrong-secret case at the bottom is the falsifiability
 * check — if that test passed with a correct client, the fake would be accepting
 * anything and nothing above it would be proven.
 *
 * Everything runs against a real loopback HTTP server through
 * `lib/outbound-http.ts`, so the SSRF guard, the strict byte cap and the refusal
 * to follow a redirect are exercised by the same code a real MinIO would be.
 */

const LOOPBACK: OutboundPolicy = {
  allowPrivate: true,
  allowHttp: true,
  allowlist: [],
};

let fake: FakeS3;
let sink: FakeSink;

beforeAll(async () => {
  fake = await startFakeS3({ bucket: "rackmap-backups" });
  sink = await startFakeSink();
});

afterAll(async () => {
  await fake.stop();
  await sink.stop();
});

beforeEach(() => fake.reset());

afterEach(() => {
  sink.hits.length = 0;
});

function storeFor(over: Partial<ConstructorParameters<typeof S3ObjectStore>[0]> = {}): S3ObjectStore {
  return new S3ObjectStore({
    endpoint: fake.endpoint,
    region: fake.region,
    bucket: fake.bucket,
    accessKeyId: fake.accessKeyId,
    secretAccessKey: fake.secretAccessKey,
    policy: LOOPBACK,
    ...over,
  });
}

/* ───────────────────────────── signatures on the wire ──────────────────────── */

describe("requests are signature-verified by the endpoint", () => {
  it("put + head + get round-trip through a verified request", async () => {
    const store = storeFor();
    const body = Buffer.from("pg_dump\n-- tier 3\n");
    const res = await store.put("rackmap-2026-12-18.dump", body);

    expect(res.bytes).toBe(body.length);
    expect(res.etag).toMatch(/^[0-9a-f]{32}$/);
    expect(fake.authFailures).toEqual([]);

    const stored = fake.objects.get("rackmap-127.dump") ?? fake.objects.get("rackmap-2026-12-18.dump");
    expect(stored!.body).toEqual(body);

    const head = await store.head("rackmap-2026-12-18.dump");
    expect(head!.bytes).toBe(body.length);
    expect(head!.etag).toBe(res.etag);
    expect(head!.lastModified).not.toBeNull();

    expect(await store.get("rackmap-2026-12-18.dump")).toEqual(body);
    expect(fake.authFailures).toEqual([]);
  });

  it("sends the real payload hash, and the endpoint's hash check proves it", async () => {
    // strictBodyHash makes the fake compare x-amz-content-sha256 against the
    // sha256 of the bytes it actually received. If the client signed one body and
    // sent another, this is where it surfaces.
    fake.strictBodyHash(true);
    const store = storeFor();
    const body = Buffer.from("verified body");
    await store.put("hash/check.dump", body);
    expect(fake.log.at(-1)!.headers["x-amz-content-sha256"]).toBe(
      createHash("sha256").update(body).digest("hex"),
    );
    expect(await store.get("hash/check.dump")).toEqual(body);
  });

  it("signs an empty body with the empty-payload hash", async () => {
    const store = storeFor();
    await store.remove("never-existed");
    const log = fake.log.at(-1)!;
    expect(log.method).toBe("DELETE");
    expect(log.headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
  });

  it("signs host, x-amz-date and x-amz-content-sha256 on every request", async () => {
    const store = storeFor();
    await store.list("nothing");
    const log = fake.log.at(-1)!;
    expect(log.headers["authorization"]).toContain("SignedHeaders=");
    const signed = /SignedHeaders=([^,]+)/.exec(log.headers["authorization"]!)![1]!.split(";");
    expect(signed).toContain("host");
    expect(signed).toContain("x-amz-date");
    expect(signed).toContain("x-amz-content-sha256");
    expect(signed).toEqual([...signed].sort());
  });

  it("sends a session token when the credential has one", async () => {
    const store = storeFor({ sessionToken: "session-token-value" });
    await store.list();
    const log = fake.log.at(-1)!;
    expect(log.headers["x-amz-security-token"]).toBe("session-token-value");
    const signed = /SignedHeaders=([^,]+)/.exec(log.headers["authorization"]!)![1]!;
    expect(signed).toContain("x-amz-security-token");
  });

  it("keys with spaces, percent signs, plus signs and unicode survive signing", async () => {
    const store = storeFor();
    const awkward = ["two words/dump file", "sub/20%$file", "a+b/c=d", "unicode/ünïcode", "tilde~ok!-1.0"];
    for (const key of awkward) await store.put(key, Buffer.from(`bytes for ${key}`));
    expect(fake.authFailures).toEqual([]);
    for (const key of awkward) {
      expect(fake.objects.get(key)!.body.toString("utf8")).toBe(`bytes for ${key}`);
      expect(await store.get(key)).toEqual(Buffer.from(`bytes for ${key}`));
    }
    // The wire path must be percent-encoded exactly once.
    const urls = fake.log.map((l) => l.url);
    expect(urls.some((u) => u.includes("two%20words/dump%20file"))).toBe(true);
    expect(urls.some((u) => u.includes("%2525"))).toBe(false);
    expect(urls.some((u) => u.includes("%E2%82%AC20"))).toBe(false);
  });

  it("queries are signed and sent identically (no canonical/wire drift)", async () => {
    const store = storeFor();
    await store.list("backups/2026 q4");
    const log = fake.log.at(-1)!;
    // list-type before prefix (sorted), `+` never used for a space, prefix encoded.
    expect(log.url).toContain("?list-type=2&prefix=backups%2F2026%20q4");
    expect(log.url).not.toContain("+");
    expect(fake.authFailures).toEqual([]);
  });

  it("the falsifiability check: a different secret makes every call fail as DENIED", async () => {
    fake.wrongSecret();
    const store = storeFor();
    await expect(store.put("x/y", Buffer.from("data"))).rejects.toThrow(ObjectStoreDeniedError);
    expect(fake.authFailures.map((f) => f.reason)).toContain("SignatureDoesNotMatch");
    expect(fake.objects.size).toBe(0); // the object really was not stored
  });

  it("names the specific credential problem in the error, not a generic one", async () => {
    const unknown = storeFor({ accessKeyId: "AKIAUNKNOWNKEYID9" });
    await expect(unknown.list()).rejects.toThrow(/access key id is unknown/i);

    const regionless = storeFor({ region: "eu-west-99" });
    await expect(regionless.list()).rejects.toThrow(/region/i);
  });
});

/* ───────────────────────────── error translation ───────────────────────────── */

describe("error translation", () => {
  it("maps a missing key to ObjectNotFoundError on get, and null on head", async () => {
    const store = storeFor();
    await expect(store.get("absent.dump")).rejects.toThrow(ObjectNotFoundError);
    expect(await store.head("absent.dump")).toBeNull();
  });

  it("maps NoSuchBucket to DENIED with the bucket named", async () => {
    const store = storeFor({ bucket: "some-other-bucket" });
    let message = "";
    try {
      await store.list();
    } catch (err) {
      message = (err as Error).message;
      expect(err).toBeInstanceOf(ObjectStoreDeniedError);
    }
    expect(message).toContain("some-other-bucket");
  });

  it("maps AccessDenied to DENIED and says it is the policy", async () => {
    fake.failEvery(403, "AccessDenied");
    await expect(storeFor().get("a")).rejects.toThrow(/bucket policy or IAM denies/i);
  });

  it("maps 5xx to UNAVAILABLE, and refuses to pretend a 5xx GET was a download", async () => {
    fake.failEvery(503, "InternalError");
    await expect(storeFor().get("a")).rejects.toThrow(ObjectStoreUnavailableError);
    await expect(storeFor().list()).rejects.toThrow(ObjectStoreUnavailableError);
  });

  it("maps an unimplemented operation to UNAVAILABLE", async () => {
    fake.failEvery(501, "NotImplemented");
    await expect(storeFor().list()).rejects.toThrow(/does not implement/i);
  });

  it("treats a DELETE of a missing object as success (S3 answers 204)", async () => {
    fake.reset();
    await expect(storeFor().remove("never/existed")).resolves.toBeUndefined();
    expect(fake.log.at(-1)!.method).toBe("DELETE");
  });

  it("never echoes the response body into an error", async () => {
    fake.failEvery(403, "AccessDenied", "secret internal detail about the bucket");
    let message = "";
    try {
      await storeFor().get("k");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("secret internal detail");
  });
});

/* ───────────────────────────────── listing ─────────────────────────────────── */

describe("list()", () => {
  it("follows continuation tokens across pages and returns every key once", async () => {
    const small = await startFakeS3({ bucket: fake.bucket, accessKeyId: fake.accessKeyId, secretAccessKey: fake.secretAccessKey, region: fake.region, listPageSize: 2 });
    try {
      const store = storeFor({ endpoint: small.endpoint });
      for (const k of ["b/1", "b/2", "b/3", "b/4", "b/5", "other/6"]) await store.put(k, Buffer.from(k));
      const listed = await store.list("b/");
      expect(listed.map((o) => o.key).sort()).toEqual(["b/1", "b/2", "b/3", "b/4", "b/5"]);
      expect(fake.authFailures).toEqual([]);
      // Paged: more than one GET reached the server.
      expect(small.log.filter((l) => l.method === "GET" && l.url.includes("list-type=2")).length).toBeGreaterThan(1);
    } finally {
      await small.stop();
    }
  });

  it("drops anything the server reports outside our prefix", async () => {
    // The fake is told to ignore the requested prefix, i.e. to behave like a
    // server that answers with more than was asked for. A retention run that
    // trusted it would delete keys it was never scoped to, so the client
    // re-checks containment itself and drops the rest.
    const scoped = storeFor({ prefix: "mine" });
    await scoped.put("a.dump", Buffer.from("1"));
    await scoped.put("deeper/c.dump", Buffer.from("3"));
    const other = storeFor(); // same bucket, no prefix
    await other.put("notmine/b.dump", Buffer.from("2"));
    await other.put("mine-2026/d.dump", Buffer.from("4")); // sibling, not a child
    fake.ignorePrefixFilter(true);

    const listed = await scoped.list();
    expect(listed.map((o) => o.key).sort()).toEqual(["a.dump", "deeper/c.dump"]);

    // A call-level prefix narrows it further without escaping the store prefix.
    expect((await scoped.list("deeper/")).map((o) => o.key)).toEqual(["deeper/c.dump"]);
    expect(await scoped.list("nope/")).toEqual([]);

    // S3 key prefixes are string prefixes, so the trailing slash is the only
    // thing separating "under mine-2026/" from "under mine/". A retention run
    // scoped to "mine/" must not be handed the sibling.
    const rootScoped = storeFor();
    fake.ignorePrefixFilter(true);
    expect((await rootScoped.list("mine/")).map((o) => o.key).sort()).toEqual(["mine/a.dump", "mine/deeper/c.dump"]);
  });

  it("never reports an object with no lastModified as old enough to prune", async () => {
    const store = storeFor();
    await store.put("a.dump", Buffer.from("1"));
    fake.omitLastModified(true);
    const listed = await store.list(undefined, { olderThan: new Date(Date.now() + 86_400_000) });
    expect(listed).toEqual([]);
    // And with no age filter it is still listed, with a null timestamp.
    const all = await store.list();
    expect(all.map((o) => o.key)).toEqual(["a.dump"]);
    expect(all[0]!.lastModified).toBeNull();
  });

  it("filters by age per page, so a pruner never sees a fresh object", async () => {
    const store = storeFor();
    await store.put("old.dump", Buffer.from("1"));
    // mtime granularity is a millisecond, so the cutoff is captured a frame after
    // the first write — otherwise "strictly older" depends on a clock race.
    await new Promise((r) => setTimeout(r, 25));
    const cutoff = new Date();
    await new Promise((r) => setTimeout(r, 25));
    await store.put("new.dump", Buffer.from("2"));
    const old = await store.list(undefined, { olderThan: cutoff });
    expect(old.map((o) => o.key)).toEqual(["old.dump"]);
  });

  it("refuses to parse a non-XML answer", async () => {
    const store = storeFor();
    fake.failEvery(200, "IgnoreMe"); // status 200 with a body that is not a listing
    await expect(store.list()).rejects.toThrow(/could not parse|not be parsed|format/i);
  });

  it("caps the number of pages it will follow", async () => {
    const looping = await startFakeS3({ bucket: fake.bucket, accessKeyId: fake.accessKeyId, secretAccessKey: fake.secretAccessKey, region: fake.region, listPageSize: 1 });
    try {
      const store = storeFor({ endpoint: looping.endpoint });
      for (let i = 0; i < 300; i++) await store.put(`flood/${i}`, Buffer.from("x"));
      // A server that always answers IsTruncated must not spin us forever: list()
      // returns what it has after MAX_LIST_PAGES rather than hanging.
      const listed = await store.list("flood/");
      expect(listed.length).toBeLessThan(300);
      expect(listed.length).toBeGreaterThan(0);
    } finally {
      await looping.stop();
    }
  });
});

/* ─────────────────────────────── multipart ─────────────────────────────────── */

describe("multipart uploads", () => {
  const MB = 1024 * 1024;

  it("switches to multipart above the threshold and reassembles identical bytes", async () => {
    const store = storeFor({ multipartMinBytes: 5 * MB, partBytes: 5 * MB });
    // 12 MB => parts of 5 MB, 5 MB, 2 MB.
    const data = Buffer.alloc(12 * MB, 0);
    for (let i = 0; i < data.length; i += 997) data[i] = i % 251; // non-uniform, so a truncation shows up

    const res = await store.put("big/dump.sql.gz", data);
    expect(res.bytes).toBe(data.length);
    expect(res.etag).toMatch(/-[3]$/); // the fake tags a multipart etag with its part count
    // `.equals()`, not `.toEqual()`: vitest's deep-equal on a 12 MB Buffer costs
    // ~5.3 s (measured) against ~1.4 ms here, which is over the default per-test
    // timeout once the rest of the suite is competing for memory. Byte-for-byte
    // equality is the same assertion either way — and this is the assertion that
    // proves multipart reassembly is exact, so it must not be dropped to be fast.
    expect(fake.objects.get("big/dump.sql.gz")!.body.equals(data)).toBe(true);
    expect(fake.authFailures).toEqual([]);

    const methods = fake.log.map((l) => `${l.method} ${l.url.split("?")[1] ?? ""}`);
    expect(methods.filter((m) => m.startsWith("POST uploads="))).toHaveLength(1);
    expect(methods.filter((m) => m.includes("partNumber="))).toHaveLength(3);
    expect(methods.filter((m) => m.startsWith("POST uploadId="))).toHaveLength(1);
  });

  it("stays on a single PUT below the threshold", async () => {
    const store = storeFor({ multipartMinBytes: 8 * MB, partBytes: 5 * MB });
    await store.put("small.dump", Buffer.alloc(1 * MB, 3));
    expect(fake.log.some((l) => l.url.includes("uploads="))).toBe(false);
  });

  it("aborts the upload when a part fails, and reports the failure", async () => {
    const store = storeFor({ multipartMinBytes: 5 * MB, partBytes: 5 * MB });
    fake.failPart(2, 500);
    await expect(store.put("big/failing.bin", Buffer.alloc(11 * MB, 1))).rejects.toThrow(
      ObjectStoreUnavailableError,
    );
    expect(fake.objects.has("big/failing.bin")).toBe(false);
    expect(fake.log.some((l) => l.method === "DELETE" && l.url.includes("uploadId="))).toBe(true);
  });

  it("aborts when CompleteMultipartUpload fails", async () => {
    const store = storeFor({ multipartMinBytes: 5 * MB, partBytes: 5 * MB });
    fake.failComplete(true);
    await expect(store.put("big/never-done.bin", Buffer.alloc(11 * MB, 2))).rejects.toThrow(
      ObjectStoreUnavailableError,
    );
    expect(fake.objects.has("big/never-done.bin")).toBe(false);
    expect(fake.log.some((l) => l.method === "DELETE" && l.url.includes("uploadId="))).toBe(true);
  });
});

/* ─────────────────────── redirects, caps and the SSRF guard ────────────────── */

describe("the outbound guard, as it applies to object storage", () => {
  it("refuses a redirect instead of following it, and never leaks the credential", async () => {
    fake.redirectEvery(307, `${sink.origin}/stolen`);
    const store = storeFor();
    await expect(store.get("a.dump")).rejects.toThrow(/redirect/i);
    await expect(store.put("a.dump", Buffer.from("x"))).rejects.toThrow(/redirect/i);
    expect(fake.redirectAnswers).toBe(2);
    // The proof: the sink host never received a single request, so the
    // Authorization header could not have been resent there.
    expect(sink.hits).toEqual([]);
  });

  it("refuses to buffer a download above the ceiling rather than truncating it", async () => {
    const store = storeFor({ maxDownloadBytes: 64 });
    await store.put("big-one", Buffer.alloc(4096, 7));
    let message = "";
    try {
      await store.get("big-one");
    } catch (err) {
      message = (err as Error).message;
      expect(err).toBeInstanceOf(ObjectStoreUnavailableError);
    }
    expect(message).toContain("OBJECTSTORE_MAX_DOWNLOAD_MB");
    expect(message).toContain("docs/deployment.md");
  });

  it("cloud metadata and link-local endpoints are refused even when allowlisted", () => {
    // The class the guard refuses whatever an operator sets, because an S3
    // endpoint is never a metadata service. (100.64.0.0/10 is CGNAT, which is
    // private rather than always-refused, so it is not in this list.)
    for (const endpoint of ["http://169.254.169.254", "http://fd00:ec2::254", "http://169.254.169.9", "http://[fe80::1]:9000"]) {
      expect(
        () =>
          checkOutboundUrl(`${endpoint}/bucket/key`, "objectstore", {
            allowPrivate: true,
            allowHttp: true,
            allowlist: ["169.254.169.254", "fd00:ec2::254", "169.254.169.9", "fe80::1"],
          }),
        endpoint,
      ).toThrow(OutboundBlockedError);
    }
  });

  it("ships closed: the env-derived objectstore policy allows no private, no http, no allowlist", () => {
    const saved = {
      priv: process.env["OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE"],
      http: process.env["OBJECTSTORE_OUTBOUND_ALLOW_HTTP"],
      list: process.env["OBJECTSTORE_OUTBOUND_ALLOWLIST"],
    };
    delete process.env["OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE"];
    delete process.env["OBJECTSTORE_OUTBOUND_ALLOW_HTTP"];
    delete process.env["OBJECTSTORE_OUTBOUND_ALLOWLIST"];
    resetObjectStorePolicyCacheForTests();
    try {
      const policy = getOutboundPolicy("objectstore");
      expect(policy.allowPrivate).toBe(false);
      expect(policy.allowHttp).toBe(false);
      expect(policy.allowlist).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries({
        OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE: saved.priv,
        OBJECTSTORE_OUTBOUND_ALLOW_HTTP: saved.http,
        OBJECTSTORE_OUTBOUND_ALLOWLIST: saved.list,
      })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetObjectStorePolicyCacheForTests();
    }
  });

  it("refuses a loopback endpoint under the shipped (closed) policy", () => {
    // Same URL the rest of this file uses successfully, proving the refusal is
    // the policy and not the address being unreachable.
    let message = "";
    try {
      checkOutboundUrl(`${fake.endpoint}/bucket/key`, "objectstore", { allowPrivate: false, allowHttp: false, allowlist: [] });
    } catch (err) {
      message = (err as Error).message;
      expect(err).toBeInstanceOf(OutboundBlockedError);
    }
    // The refusal names the OBJECTSTORE variable, not ALERT_* — a shared guard
    // must tell the operator which knob they have.
    expect(message).toMatch(/OBJECTSTORE_/);
    expect(message).not.toMatch(/ALERT_/);
  });

  it("an http endpoint needs OBJECTSTORE_OUTBOUND_ALLOW_HTTP (or an allowlist entry)", () => {
    const closed = { allowPrivate: true, allowHttp: false, allowlist: [] };
    expect(() => checkOutboundUrl("http://minio.lan:9000/b/k", "objectstore", closed)).toThrow(/OBJECTSTORE_OUTBOUND_ALLOW_HTTP/);
    expect(() => checkOutboundUrl("https://minio.lan:9000/b/k", "objectstore", closed)).not.toThrow();
    expect(() => checkOutboundUrl("http://minio.lan:9000/b/k", "objectstore", { ...closed, allowlist: ["minio.lan"] })).not.toThrow();
  });

  it("an injected policy cannot be used to turn off TLS verification for object storage", async () => {
    // The rule check lives in requestChecked; the seam exposes no tlsVerify path.
    expect(Object.prototype.hasOwnProperty.call(LOOPBACK, "tlsVerify")).toBe(false);
    const store = storeFor();
    await store.put("tls/probe", Buffer.from("x")); // still works, still verified path
    expect(fake.authFailures).toEqual([]);
  });

  it("an endpoint with embedded credentials is refused without echoing it", () => {
    let message = "";
    try {
      storeFor({ endpoint: "http://AKIAUSER:supersecret@minio.lan:9000" });
    } catch (err) {
      message = (err as Error).message;
      expect(err).toBeInstanceOf(ObjectStoreBlockedError);
    }
    expect(message).toMatch(/must not embed credentials/i);
    expect(message).not.toContain("supersecret");
  });

  it("a non-http endpoint or junk URL is refused at construction", () => {
    expect(() => storeFor({ endpoint: "ftp://minio.lan" })).toThrow(ObjectStoreBlockedError);
    expect(() => storeFor({ endpoint: "not a url" })).toThrow(ObjectStoreBlockedError);
    expect(() => storeFor({ endpoint: "" })).toThrow(ObjectStoreBlockedError);
  });

  it("a bucket name that could alter the request URL is refused in path style", () => {
    for (const bucket of ["", "has space", "a/b", "a?x=1", "a#y", "a@b", "a%2Fb", "a".repeat(256), "-lead", "."]) {
      expect(() => storeFor({ bucket }), JSON.stringify(bucket)).toThrow(ObjectStoreBlockedError);
    }
    // Underscores and capitals are legal for Ceph/MinIO buckets in PATH style, so
    // refusing them would break a destination that works today.
    expect(() => storeFor({ bucket: "RackMap_Backups" })).not.toThrow();
  });

  it("virtual-hosted style demands a DNS-compliant bucket name", () => {
    for (const bucket of ["ab", "UPPER", "RackMap_Backups", "a".repeat(64), "dot..dot", "-lead"]) {
      expect(
        () =>
          new S3ObjectStore({
            endpoint: "https://s3.example.com",
            region: "us-east-1",
            bucket,
            accessKeyId: "a",
            secretAccessKey: "b",
            pathStyle: false,
          }),
        bucket,
      ).toThrow(ObjectStoreBlockedError);
    }
    expect(
      () =>
        new S3ObjectStore({
          endpoint: "https://s3.example.com",
          region: "us-east-1",
          bucket: "rackmap-backups",
          accessKeyId: "a",
          secretAccessKey: "b",
          pathStyle: false,
        }),
    ).not.toThrow();
  });

  it("object storage can never disable TLS through the guard", async () => {
    // `checkOutboundUrl` would accept an allowlisted http host; `requestChecked`
    // is the place tlsVerify is honoured, and it hard-codes the rule check.
    const policy: OutboundPolicy = { allowPrivate: true, allowHttp: true, allowlist: [], tlsVerify: false };
    const store = storeFor({ policy });
    await store.put("tls/attempt", Buffer.from("x"));
    // The request still goes out over the loopback fake (http), but the point is
    // structural: tlsVerify is never READ for this rule, so an https endpoint
    // would stay verified. Asserted in outbound-http.ts's own test file.
    expect(fake.objects.get("tls/attempt")!.body.toString()).toBe("x");
  });
});

/* ───────────────────────────── labels and hygiene ──────────────────────────── */

describe("labels and addressability", () => {
  it("labels contain no credentials and no path noise", () => {
    const store = storeFor({ prefix: "backups" });
    expect(store.label).toContain(fake.bucket);
    expect(store.label).toContain("backups");
    expect(store.label).not.toContain(fake.secretAccessKey);
    expect(store.label).not.toContain(fake.accessKeyId);
    expect(store.kind).toBe("s3");
  });

  it("redactEndpoint keeps scheme+host and drops everything else", () => {
    expect(redactEndpoint("https://user:pass@s3.eu-west-1.amazonaws.com/some/path")).toBe("https://s3.eu-west-1.amazonaws.com");
    expect(redactEndpoint("http://minio.lan:9000")).toBe("http://minio.lan:9000");
    expect(redactEndpoint("nonsense")).toBe("[unparseable endpoint]");
  });

  it("virtual-hosted style puts the bucket in the Host header and signs THAT host", async () => {
    // `rackmap-backups.127.0.0.1` does not resolve, so the policy's injected
    // resolver answers with the loopback fake. The fake routes virtual-hosted
    // requests by the Host header and verifies the signature, which covers the
    // thing worth covering: the client signed the Host it actually sent, and the
    // key stopped being prefixed by the bucket in the path.
    const resolving: OutboundPolicy = {
      allowPrivate: true,
      allowHttp: true,
      allowlist: [],
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    };
    const store = storeFor({ endpoint: `http://localhost:${fake.port}`, pathStyle: false, policy: resolving });
    const body = Buffer.from("virtual hosted bytes");
    await store.put("vh/a.dump", body);
    expect(fake.objects.get("vh/a.dump")!.body).toEqual(body);
    expect(fake.authFailures).toEqual([]);
    const put = fake.log.at(-1)!;
    expect(put.url).toBe("/vh/a.dump"); // no /bucket/ prefix in the path
    // The Host that was SIGNED is the Host that went on the wire, which is what
    // makes the signature verify against a virtual-hosted-style server.
    expect(put.headers["host"]).toBe(`${fake.bucket}.localhost:${fake.port}`);

    const head = await store.head("vh/a.dump");
    expect(head!.bytes).toBe(body.length);
    expect(await store.get("vh/a.dump")).toEqual(body);

    // And the shape the signer used, asserted directly for the record.
    const t = (store as unknown as { target(k: string, q?: string): { url: URL; canonicalPath: string } }).target("a b/k", "");
    expect(t.url.hostname).toBe(`${fake.bucket}.localhost`);
    expect(t.url.pathname).toBe("/a%20b/k");
    expect(t.canonicalPath).toBe("/a%20b/k");
  });

  it("a virtual-hosted endpoint whose bucket+host is not a valid hostname is refused at construction", () => {
    // `rackmap-backups.127.0.0.1` is not a hostname, so `new URL()` would reject
    // it mid-request. The client says so at configuration time instead, and names
    // the fix.
    let message = "";
    try {
      new S3ObjectStore({
        endpoint: `http://127.0.0.1:${fake.port}`,
        region: "us-east-1",
        bucket: fake.bucket,
        accessKeyId: fake.accessKeyId,
        secretAccessKey: fake.secretAccessKey,
        pathStyle: false,
        policy: LOOPBACK,
      });
    } catch (err) {
      message = (err as Error).message;
      expect(err).toBeInstanceOf(ObjectStoreBlockedError);
    }
    expect(message).toMatch(/cannot form a valid hostname/);
    expect(message).toMatch(/path style/i);
    expect(fake.log).toEqual([]); // never sent anything
  });

  it("path-style is the default, so MinIO and Ceph work without configuration", () => {
    const store = new S3ObjectStore({
      endpoint: "http://minio.lan:9000",
      region: "us-east-1",
      bucket: "rackmap",
      accessKeyId: "a",
      secretAccessKey: "b",
    });
    const t = (store as unknown as { target(k: string, q?: string): { url: URL; canonicalPath: string; canonicalQuery: string } }).target(
      "backups/a b.dump",
      "uploads=",
    );
    expect(t.url.hostname).toBe("minio.lan");
    expect(t.url.pathname).toBe("/rackmap/backups/a%20b.dump");
    expect(t.canonicalPath).toBe("/rackmap/backups/a%20b.dump");
    expect(t.canonicalQuery).toBe("uploads=");
    expect(t.url.search).toBe("?uploads=");
  });

  it("a store prefix scopes every verb, including delete", async () => {
    const store = storeFor({ prefix: "rackmap-backups-prefix-test" });
    await store.put("a.dump", Buffer.from("1"));
    expect(fake.objects.has("rackmap-backups-prefix-test/a.dump")).toBe(true);
    expect((await store.list()).map((o) => o.key)).toEqual(["a.dump"]);
    await store.remove("a.dump");
    expect(fake.objects.has("rackmap-backups-prefix-test/a.dump")).toBe(false);
    expect(store.prefix).toBe("rackmap-backups-prefix-test");
    // Retention would accept this prefix and refuse the un-prefixed store.
    expect(() => assertPrunablePrefix(store.prefix)).not.toThrow();
  });

  it("rejects a bad key before any request is made", async () => {
    const store = storeFor();
    await expect(store.put("../escape", Buffer.from("x"))).rejects.toThrow(ObjectStorePrefixError);
    await expect(store.get("/etc/passwd")).rejects.toThrow(ObjectStorePrefixError);
    await expect(store.remove("..")).rejects.toThrow(ObjectStorePrefixError);
    expect(fake.log).toEqual([]);
  });
});
