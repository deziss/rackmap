import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../env.js";
import { versionStoreProblem } from "../env.js";
import {
  BlobIntegrityError,
  blobStream,
  clearVersionStoreForTests,
  deleteBlob,
  listBlobs,
  putBlob,
  readBlob,
  resetVersionStoreCache,
  setVersionStoreS3PolicyForTests,
  sha256Hex,
  statBlob,
  storeUsage,
  versionStoreKind,
} from "../lib/version-store.js";
import { startFakeS3, type FakeS3 } from "./fake-s3-server.js";
import type { OutboundPolicy } from "../lib/outbound-http.js";

/**
 * The version-store seam: the SAME content-addressed contract, two media.
 *
 * The s3 half runs against the repo's fake S3 server (real loopback HTTP, real
 * SigV4 verification, no network), so what is exercised is the real
 * `S3ObjectStore` behind the seam — including the SSRF guard, path-style URLs
 * and the ListObjectsV2 paginator — not a mock of them.
 *
 * The tests that matter here are the ones a naive adapter would pass:
 *  - `readBlob` re-hashes what the ENDPOINT handed back (the tampered-object
 *    test mutates the fake's stored bytes; a mock that returned whatever
 *    `get()` said would stay green while serving corrupted history),
 *  - "missing" answers identically on both media,
 *  - `listBlobs` walks continuation tokens and recognises our keys by their
 *    hash-shaped last segment under our prefix.
 */

const LOOPBACK: OutboundPolicy = { allowPrivate: true, allowHttp: true, allowlist: [] };

const realEnv = {
  FILES_VERSION_STORE: env.FILES_VERSION_STORE,
  FILES_VERSION_S3_ENDPOINT: env.FILES_VERSION_S3_ENDPOINT,
  FILES_VERSION_S3_BUCKET: env.FILES_VERSION_S3_BUCKET,
  FILES_VERSION_S3_REGION: env.FILES_VERSION_S3_REGION,
  FILES_VERSION_S3_ACCESS_KEY_ID: env.FILES_VERSION_S3_ACCESS_KEY_ID,
  FILES_VERSION_S3_SECRET_ACCESS_KEY: env.FILES_VERSION_S3_SECRET_ACCESS_KEY,
  FILES_VERSION_S3_FORCE_PATH_STYLE: env.FILES_VERSION_S3_FORCE_PATH_STYLE,
  FILES_VERSION_S3_PREFIX: env.FILES_VERSION_S3_PREFIX,
  FILES_PRIVATE_DIR: env.FILES_PRIVATE_DIR,
};

const mutableEnv = env as unknown as Record<string, unknown>;

let dir: string;
let fake: FakeS3;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fmstore-"));
  (env as { FILES_PRIVATE_DIR: string }).FILES_PRIVATE_DIR = path.join(dir, "private");
  fake = await startFakeS3({ bucket: "rackmap-versions", listPageSize: 2 });
});

afterAll(async () => {
  await fake.stop();
  await fs.rm(dir, { recursive: true, force: true });
});

async function useLocalStore() {
  mutableEnv.FILES_VERSION_STORE = "local";
  // A FRESH private dir per call: the local store resolves (and creates) its
  // root once per process, and afterEach hands FILES_PRIVATE_DIR back to the
  // real default, so a test that wants disk blobs asks for its own directory
  // instead of racing a previous test's tree in the OS temp dir.
  localSeq++;
  (env as { FILES_PRIVATE_DIR: string }).FILES_PRIVATE_DIR = path.join(dir, `private-${localSeq}`);
  resetVersionStoreCache();
  await clearVersionStoreForTests();
}

let localSeq = 0;

function useS3Store(overrides: Record<string, unknown> = {}) {
  mutableEnv.FILES_VERSION_STORE = "s3";
  mutableEnv.FILES_VERSION_S3_ENDPOINT = fake.endpoint;
  mutableEnv.FILES_VERSION_S3_BUCKET = fake.bucket;
  mutableEnv.FILES_VERSION_S3_REGION = fake.region;
  mutableEnv.FILES_VERSION_S3_ACCESS_KEY_ID = fake.accessKeyId;
  mutableEnv.FILES_VERSION_S3_SECRET_ACCESS_KEY = fake.secretAccessKey;
  mutableEnv.FILES_VERSION_S3_FORCE_PATH_STYLE = true;
  mutableEnv.FILES_VERSION_S3_PREFIX = "versions";
  for (const [k, v] of Object.entries(overrides)) mutableEnv[k] = v;
  setVersionStoreS3PolicyForTests(LOOPBACK);
  resetVersionStoreCache();
}

beforeEach(() => {
  fake.reset();
  setVersionStoreS3PolicyForTests(LOOPBACK);
});

afterEach(() => {
  for (const [k, v] of Object.entries(realEnv)) mutableEnv[k] = v;
  setVersionStoreS3PolicyForTests(null);
  resetVersionStoreCache();
});

describe("dispatch", () => {
  it("defaults to local, and only FILES_VERSION_STORE=s3 selects s3", () => {
    mutableEnv.FILES_VERSION_STORE = "local";
    expect(versionStoreKind()).toBe("local");
    mutableEnv.FILES_VERSION_STORE = "s3";
    expect(versionStoreKind()).toBe("s3");
  });

  it("the local path still writes real disk blobs (file-blobs untouched)", async () => {
    await useLocalStore();
    const buf = Buffer.from("local keeps winning by default");
    const r = await putBlob(buf);
    expect(r).toEqual({ hash: sha256Hex(buf), bytes: buf.length, deduped: false });
    const onDisk = path.join(
      String(env.FILES_PRIVATE_DIR),
      "rackmap-files-versions",
      "blobs",
      r.hash.slice(0, 2),
      r.hash.slice(2, 4),
      r.hash,
    );
    expect((await fs.readFile(onDisk)).equals(buf)).toBe(true);
    expect(await readBlob(r.hash)).toEqual(buf);
    // Nothing left the process: the fake saw no requests.
    expect(fake.log.length).toBe(0);
  });

  it("s3 path never touches the blob directory on disk", async () => {
    await useLocalStore();
    useS3Store();
    const buf = Buffer.from("over there, not on this disk");
    const r = await putBlob(buf);
    expect(fake.objects.get(`versions/${r.hash.slice(0, 2)}/${r.hash}`)?.body).toEqual(buf);
    const localRoot = path.join(String(env.FILES_PRIVATE_DIR), "rackmap-files-versions", "blobs");
    const exists = await fs
      .readdir(localRoot)
      .then((l) => l.length > 0, () => false);
    expect(exists).toBe(false);
  });
});

describe("s3 put → stat → read", () => {
  beforeEach(() => useS3Store());

  it("stores raw bytes at versions/<aa>/<hash> and verifies sha256 on read", async () => {
    const buf = Buffer.from("the same sha256 story, different medium");
    const put = await putBlob(buf);
    expect(put).toEqual({ hash: sha256Hex(buf), bytes: buf.length, deduped: false });
    const key = `versions/${put.hash.slice(0, 2)}/${put.hash}`;
    const stored = fake.objects.get(key);
    expect(stored).toBeDefined();
    expect(stored!.body.equals(buf)).toBe(true); // raw bytes, no encoding

    const st = await statBlob(put.hash);
    expect(st.present).toBe(true);
    expect(st.bytes).toBe(buf.length);
    expect(typeof st.mtimeMs).toBe("number");

    // A genuine round trip: readBlob fetched the object and re-hashed it.
    expect(await readBlob(put.hash)).toEqual(buf);
  });

  it("same bytes twice is a dedup hit and rewrites nothing", async () => {
    const buf = Buffer.from("dedup over the wire");
    const first = await putBlob(buf);
    fake.log.length = 0;
    const second = await putBlob(buf);
    expect(second).toEqual({ ...first, deduped: true });
    expect(fake.log.filter((r) => r.method === "PUT").length).toBe(0);
  });

  it("readBlob raises BlobIntegrityError when the endpoint returns tampered bytes", async () => {
    const buf = Buffer.from("one flipped byte is corruption, not a version");
    const { hash } = await putBlob(buf);
    const key = `versions/${hash.slice(0, 2)}/${hash}`;
    const stored = fake.objects.get(key)!;
    stored.body = Buffer.from("one flipped byte is corruption, not a VERSION");
    fake.objects.set(key, { ...stored });

    await expect(readBlob(hash)).rejects.toBeInstanceOf(BlobIntegrityError);
    await expect(readBlob(hash)).rejects.toThrow(/failed sha256 verification/);
    // size still matches, so only the hash can catch it (the point of the check)
    expect((await statBlob(hash)).bytes).toBe(buf.length);
  });

  it("a PUT that leaves no object behind FAILS instead of claiming a new blob", async () => {
    // The version service commits its rows BEFORE the blob, so a `deduped:
    // false` answer that the endpoint cannot honour leaves a row pointing at
    // bytes nobody can fetch. The seam must refuse the write instead.
    fake.missingOnHead(true);
    const err = (await putBlob(Buffer.from("phantom write")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(BlobIntegrityError);
    expect(err.message).toMatch(/was written but is not readable back/);
  });

  it("blobStream hands out verified bytes over the buffered object", async () => {
    const buf = Buffer.from("a readable over the verified buffer");
    const { hash } = await putBlob(buf);
    const { stream, verified } = await blobStream(hash);
    await expect(verified).resolves.toBeUndefined();
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).equals(buf)).toBe(true);
  });

  it("blobStream rejects with BlobIntegrityError on tampered bytes and yields nothing", async () => {
    const buf = Buffer.from("no unverified byte is ever exposed");
    const { hash } = await putBlob(buf);
    const key = `versions/${hash.slice(0, 2)}/${hash}`;
    fake.objects.set(key, { ...fake.objects.get(key)!, body: Buffer.from("no unverified byte is ever exposedX") });
    const { stream, verified } = await blobStream(hash);
    await expect(verified).rejects.toBeInstanceOf(BlobIntegrityError);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    expect(chunks.length).toBe(0);
  });
});

describe("s3 missing / absent behaviour matches local", () => {
  const absent = sha256Hex(Buffer.from("never stored"));

  it("statBlob answers the same shape local gives for a missing blob", async () => {
    useS3Store();
    const s3 = await statBlob(absent);
    await useLocalStore();
    const local = await statBlob(absent);
    expect(s3).toEqual(local);
    expect(s3).toEqual({ present: false, bytes: null, mtimeMs: null });
  });

  it("readBlob throws the same BlobIntegrityError wording local uses", async () => {
    useS3Store();
    const s3Err = await readBlob(absent).catch((e: unknown) => e);
    await useLocalStore();
    const localErr = await readBlob(absent).catch((e: unknown) => e);
    expect(s3Err).toBeInstanceOf(BlobIntegrityError);
    expect(localErr).toBeInstanceOf(BlobIntegrityError);
    expect((s3Err as Error).message).toBe((localErr as Error).message);
  });

  it("deleteBlob answers false when there is nothing to delete", async () => {
    useS3Store();
    expect(await deleteBlob(absent)).toBe(false);
    await useLocalStore();
    expect(await deleteBlob(absent)).toBe(false);
  });

  it("deleteBlob removes the object, and the second call reports false", async () => {
    useS3Store();
    const buf = Buffer.from("collect me");
    const { hash } = await putBlob(buf);
    expect(await deleteBlob(hash)).toBe(true);
    expect(fake.objects.has(`versions/${hash.slice(0, 2)}/${hash}`)).toBe(false);
    expect(await deleteBlob(hash)).toBe(false);
    expect((await statBlob(hash)).present).toBe(false);
  });

  it("a malformed hash is refused without touching the network (like local)", async () => {
    useS3Store();
    await expect(putBlob(Buffer.from("x"), "not-a-hash")).rejects.toBeInstanceOf(BlobIntegrityError);
    expect(await statBlob("../../etc/passwd")).toEqual({ present: false, bytes: null, mtimeMs: null });
    expect(await deleteBlob("nope")).toBe(false);
    await expect(readBlob("nope")).rejects.toBeInstanceOf(BlobIntegrityError);
    expect(fake.log.length).toBe(0);
  });
});

describe("s3 listing and usage", () => {
  beforeEach(() => useS3Store());

  it("listBlobs assembles keys across pages and strips our prefix", async () => {
    // The fake serves 2 keys per page (listPageSize), so 5 blobs force paging.
    const wrote: Array<{ hash: string; bytes: number }> = [];
    for (let i = 0; i < 5; i++) {
      const b = Buffer.from(`paged blob ${i} padded ${"x".repeat(i)}`);
      const { hash } = await putBlob(b);
      wrote.push({ hash, bytes: b.byteLength });
    }
    const listed = await listBlobs();
    expect(listed.map((l) => l.hash).sort()).toEqual(wrote.map((w) => w.hash).sort());
    for (const { hash, bytes } of wrote) {
      const row = listed.find((l) => l.hash === hash)!;
      expect(row.bytes).toBe(bytes); // the size comes from the listing, not a read
      expect(row.mtimeMs).toBeGreaterThan(0);
    }
    const pages = fake.log.filter((r) => r.method === "GET" && r.url.includes("list-type=2")).length;
    expect(pages).toBeGreaterThan(1);
  });

  it("ignores keys that are not ours (foreign objects in a shared bucket)", async () => {
    const { hash } = await putBlob(Buffer.from("ours"));
    // Same endpoint, our prefix, but not our layout / not a blob hash.
    fake.objects.set("versions/notes.txt", {
      body: Buffer.from("someone else's"),
      etag: "x",
      lastModified: new Date(),
      headers: {},
    });
    fake.objects.set("versions/deadbeef/deadbeef", {
      body: Buffer.from("not 64 hex"),
      etag: "y",
      lastModified: new Date(),
      headers: {},
    });
    const listed = await listBlobs();
    expect(listed.map((l) => l.hash)).toEqual([hash]);
  });

  it("storeUsage sums the bytes and caches like the local walk does", async () => {
    const a = Buffer.from("aaaa");
    const b = Buffer.from("bb");
    await putBlob(a);
    await putBlob(b);
    const u1 = await storeUsage({ nowMs: 1_000 });
    expect(u1.bytes).toBe(a.length + b.length);
    expect(u1.blobs).toBe(2);
    expect(u1.measuredAt).toBe(1_000);
    // cached: no new listing, and the same instant proves it
    const u2 = await storeUsage({ nowMs: 1_500 });
    expect(u2.measuredAt).toBe(1_000);
    const before = fake.log.length;
    expect((await storeUsage({ force: true, nowMs: 2_000 })).measuredAt).toBe(2_000);
    expect(fake.log.length).toBeGreaterThan(before);
  });
});

describe("s3 outbound policy", () => {
  it("a plain-http private endpoint is refused by the objectstore rule, not silently allowed", async () => {
    useS3Store();
    setVersionStoreS3PolicyForTests({ allowPrivate: false, allowHttp: false, allowlist: [] });
    resetVersionStoreCache();
    // The refusal surfaces as a blob failure (never as "the blob is missing"),
    // so a GC sweep can't read an SSRF refusal as an absent blob.
    const err = (await putBlob(Buffer.from("nope")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(BlobIntegrityError);
    expect(err.message).toMatch(/outbound policy|could not be read/);
  });
});

describe("FILES_VERSION_STORE=s3 config completeness", () => {
  const full = {
    FILES_VERSION_STORE: "s3" as const,
    FILES_VERSION_S3_ENDPOINT: "http://rustfs:9000",
    FILES_VERSION_S3_BUCKET: "rackmap-versions",
    FILES_VERSION_S3_REGION: "us-east-1",
    FILES_VERSION_S3_ACCESS_KEY_ID: "ak",
    FILES_VERSION_S3_SECRET_ACCESS_KEY: "sk",
  };

  it("accepts a complete s3 config", () => {
    expect(versionStoreProblem(full)).toBeNull();
  });

  it("names every missing variable at once", () => {
    const problem = versionStoreProblem({ ...full, FILES_VERSION_S3_BUCKET: "", FILES_VERSION_S3_REGION: "  " });
    expect(problem).toContain("FILES_VERSION_S3_BUCKET");
    expect(problem).toContain("FILES_VERSION_S3_REGION");
    expect(problem).not.toContain("FILES_VERSION_S3_ENDPOINT");
    expect(problem).toContain("FILES_VERSION_STORE=local");
  });

  it("says nothing about an s3 config that is not selected", () => {
    expect(versionStoreProblem({ ...full, FILES_VERSION_STORE: "local", FILES_VERSION_S3_BUCKET: "" })).toBeNull();
  });
});
