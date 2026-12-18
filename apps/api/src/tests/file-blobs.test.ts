import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../env.js";
import {
  blobStream,
  clearVersionsRootForTests,
  deleteBlob,
  pathKey,
  putBlob,
  readBlob,
  resetFileBlobsCache,
  sha256Hex,
  statBlob,
  storeUsage,
  isBlobHash,
  BlobIntegrityError,
} from "../lib/file-blobs.js";

/**
 * The local content-addressed blob store (RESEARCH §3): O_EXCL creation, 0400
 * mode, dedup, and read-time sha256 verification are the whole trust story of
 * the version store, so they are tested against a REAL directory, and the
 * tamper test really flips a byte on disk.
 */

let dir: string;
const realPrivate = env.FILES_PRIVATE_DIR;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fmblobs-"));
  (env as { FILES_PRIVATE_DIR: string }).FILES_PRIVATE_DIR = path.join(dir, "private");
  resetFileBlobsCache();
});
afterAll(async () => {
  (env as { FILES_PRIVATE_DIR: string }).FILES_PRIVATE_DIR = realPrivate;
  resetFileBlobsCache();
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await clearVersionsRootForTests();
});

describe("putBlob", () => {
  it("stores under blobs/<aa>/<bb>/<hash> with mode 0400 and content = bytes", async () => {
    const buf = Buffer.from("hello versions");
    const r = await putBlob(buf);
    expect(r.hash).toBe(sha256Hex(buf));
    expect(r.deduped).toBe(false);
    expect(r.bytes).toBe(buf.length);
    const final = path.join(dir, "private", "rackmap-files-versions", "blobs", r.hash.slice(0, 2), r.hash.slice(2, 4), r.hash);
    const st = await fs.stat(final);
    expect(st.isFile()).toBe(true);
    // 0400 exactly: owner-read only (umask cannot make it wider, chmod made it exact).
    expect(st.mode & 0o777).toBe(0o400);
    expect(await fs.readFile(final)).toEqual(buf);
  });
  it("same bytes twice = dedup, single file, mtime NOT refreshed", async () => {
    const buf = Buffer.from("dedup me");
    const a = await putBlob(buf);
    const b = await putBlob(buf);
    expect(b).toEqual({ hash: a.hash, bytes: buf.length, deduped: true });
    const final = path.join(dir, "private", "rackmap-files-versions", "blobs", a.hash.slice(0, 2), a.hash.slice(2, 4), a.hash);
    const st1 = await fs.stat(final);
    await new Promise((r) => setTimeout(r, 1200));
    const c = await putBlob(buf);
    expect(c.deduped).toBe(true);
    const st2 = await fs.stat(final);
    // mtime unchanged: a dedup hit must NOT extend a blob's GC grace window.
    expect(st2.mtimeMs).toBe(st1.mtimeMs);
  });
  it("refuses a blob over FILES_VERSION_MAX_BYTES", async () => {
    const prev = env.FILES_VERSION_MAX_BYTES;
    (env as { FILES_VERSION_MAX_BYTES: number }).FILES_VERSION_MAX_BYTES = 8;
    try {
      await expect(putBlob(Buffer.from("definitely more than eight bytes"))).rejects.toBeInstanceOf(BlobIntegrityError);
    } finally {
      (env as { FILES_VERSION_MAX_BYTES: number }).FILES_VERSION_MAX_BYTES = prev;
    }
  });
  it("no .tmp litter survives a successful put", async () => {
    await putBlob(Buffer.from("clean tmp"));
    const tmp = path.join(dir, "private", "rackmap-files-versions", "tmp");
    expect((await fs.readdir(tmp)).length).toBe(0);
  });
});

describe("readBlob", () => {
  it("round-trips content", async () => {
    const buf = Buffer.from("α β γ unicode ⚡".normalize("NFC"), "utf8");
    const { hash } = await putBlob(buf);
    expect(await readBlob(hash)).toEqual(buf);
  });
  it("DETECTS a flipped byte (tamper == BlobIntegrityError, not a wrong version)", async () => {
    const buf = Buffer.from("integrity matters here");
    const { hash } = await putBlob(buf);
    const final = path.join(dir, "private", "rackmap-files-versions", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
    await fs.chmod(final, 0o600); // the operator's escape hatch IS the filesystem
    const raw = await fs.readFile(final);
    raw[3] = (raw[3] ?? 0) ^ 0xff;
    await fs.writeFile(final, raw, { mode: 0o600 });
    await expect(readBlob(hash)).rejects.toBeInstanceOf(BlobIntegrityError);
  });
  it("missing blob is a distinct integrity error (dangling row == visible corruption)", async () => {
    const fake = sha256Hex("never written");
    await expect(readBlob(fake)).rejects.toBeInstanceOf(BlobIntegrityError);
  });
  it("malformed hash never touches the filesystem", async () => {
    await expect(readBlob("../../etc/passwd")).rejects.toBeInstanceOf(BlobIntegrityError);
    await expect(putBlob(Buffer.from("x"), "nope" as string)).rejects.toBeInstanceOf(BlobIntegrityError);
    const st = await statBlob("../..");
    expect(st.present).toBe(false);
  });
});

describe("blobStream", () => {
  it("streams the bytes and verifies them", async () => {
    const buf = Buffer.from("stream me whole".repeat(500));
    const { hash } = await putBlob(buf);
    const { stream, verified } = blobStream(hash);
    const chunks: Buffer[] = [];
    for await (const ch of stream) chunks.push(ch as Buffer);
    await verified;
    expect(Buffer.concat(chunks)).toEqual(buf);
  });
  it("verified rejects when the stream is tampered mid-flight", async () => {
    const buf = Buffer.from("x".repeat(100));
    const { hash } = await putBlob(buf);
    const final = path.join(dir, "private", "rackmap-files-versions", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
    await fs.chmod(final, 0o600);
    const raw = await fs.readFile(final);
    raw[50] = 0x79; // 'y' instead of 'x'
    await fs.writeFile(final, raw, { mode: 0o600 });
    const { stream, verified } = blobStream(hash);
    stream.resume();
    await expect(verified).rejects.toBeInstanceOf(BlobIntegrityError);
  });
});

describe("statBlob / deleteBlob", () => {
  it("stat reports present+bytes, delete removes, double delete is false-not-throw", async () => {
    const { hash } = await putBlob(Buffer.from("stat me"));
    const a = await statBlob(hash);
    expect(a.present).toBe(true);
    expect(a.bytes).toBe(7);
    expect(await deleteBlob(hash)).toBe(true);
    expect((await statBlob(hash)).present).toBe(false);
    expect(await deleteBlob(hash)).toBe(false);
  });
});

describe("storeUsage", () => {
  it("sums blob bytes without reading content, and caches", async () => {
    await putBlob(Buffer.from("12345"));
    await putBlob(Buffer.from("678"));
    const t0 = Date.now();
    const u1 = await storeUsage({ nowMs: t0 });
    expect(u1.bytes).toBe(8);
    expect(u1.blobs).toBe(2);
    // Cached: a blob added after the measurement is invisible until force.
    await putBlob(Buffer.from("more"));
    const u2 = await storeUsage({ nowMs: t0 + 1000 });
    expect(u2.bytes).toBe(8);
    const u3 = await storeUsage({ force: true, nowMs: t0 + 2000 });
    expect(u3.bytes).toBe(12);
    expect(u3.measuredAt).toBe(t0 + 2000);
  });
});

describe("pathKey", () => {
  it("is sha256 of the NFC form — NFD and NFC of the same name collide", () => {
    const nfc = "docs/résumé.md".normalize("NFC");
    const nfd = "docs/résumé.md".normalize("NFD");
    expect(nfc).not.toBe(nfd);
    expect(pathKey(nfc)).toBe(pathKey(nfd));
    expect(isBlobHash(pathKey(""))).toBe(true);
  });
});
