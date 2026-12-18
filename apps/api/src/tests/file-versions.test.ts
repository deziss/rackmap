import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  commit,
  markDeleted,
  restore,
  listVersions,
  currentVersionOf,
  versionContent,
  pointerToken,
  FileVersionConflictError,
} from "../services/files/versions.js";
import { FsLocalVfs } from "../lib/files/local.js";
import { VfsConflictError, VfsNotSupportedError, VfsNotFoundError, type Vfs } from "../lib/files/types.js";
import { resetFileBlobsCache, readBlob, statBlob } from "../lib/file-blobs.js";
import { sha256Hex } from "../lib/file-blobs.js";
import type { FileRoot } from "@prisma/client";

/**
 * The version service against REAL Postgres + REAL blob storage + a REAL local
 * VFS (and two scripted fake VFSes for the remote-failure and s3-refusal
 * paths). Everything the header of services/files/versions.ts promises must be
 * true HERE before it means anything over HTTP.
 */

let base: string;
let blobDir: string;
let root: FileRoot;
let vfs: FsLocalVfs;
const saved: Record<string, unknown> = {};

const actor = { id: "test-user", kind: "user" as const };
const auditCtx = { actorId: "test-user", actorEmail: "t@t", ip: null, tenantId: null };

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fmver-")));
  blobDir = await fs.mkdtemp(path.join(os.tmpdir(), "fmver-blobs-"));
  Object.assign(saved, {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_PRIVATE_DIR: env.FILES_PRIVATE_DIR,
    FILES_VERSION_MIN_INTERVAL_SEC: env.FILES_VERSION_MIN_INTERVAL_SEC,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
  });
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_PRIVATE_DIR: blobDir,
    FILES_VERSION_MIN_INTERVAL_SEC: 0,
    FILES_ROOT_ALLOW_DIRS: base,
  });
  resetFileBlobsCache();

  // writeAuditDirect → AuditLog has an actorId FK; the ctx below needs a real user.
  await prisma.user.upsert({
    where: { id: "test-user" },
    create: { id: "test-user", name: "fmver tester", email: `fmver-${Date.now()}@t.local`, emailVerified: true, role: "admin", createdAt: new Date(), updatedAt: new Date() },
    update: {},
  });

  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "fmver " } } });
  root = await prisma.fileRoot.create({
    data: { name: "fmver main", slug: `fmver-${Date.now()}`, kind: "local", localBasePath: base },
  });
  vfs = new FsLocalVfs({ basePath: base });
});

afterAll(async () => {
  Object.assign(env, saved);
  resetFileBlobsCache();
  await prisma.fileRoot.deleteMany({ where: { id: root.id } });
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(blobDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.fileVersion.deleteMany({ where: { rootId: root.id } });
  await prisma.fileEntry.deleteMany({ where: { rootId: root.id } });
  for (const f of await fs.readdir(base)) await fs.rm(path.join(base, f), { recursive: true, force: true });
});

async function save(pathName: string, text: string, extra: Record<string, unknown> = {}) {
  return commit({ root, vfs, path: pathName, content: Buffer.from(text, "utf8"), actor, ctx: auditCtx, ...extra });
}

describe("commit — the happy path", () => {
  it("first save creates seq 1, moves the pointer, writes the blob, writes the remote file", async () => {
    const res = await save("a.txt", "hello v1", { expectedHash: null });
    expect(res.status).toBe("saved");
    expect(res.version?.seq).toBe(1);
    expect(res.version?.op).toBe("put");
    const remote = await fs.readFile(path.join(base, "a.txt"), "utf8");
    expect(remote).toBe("hello v1");
    const entry = await prisma.fileEntry.findFirst({ where: { rootId: root.id, displayPath: "a.txt" } });
    expect(entry?.currentVerId).toBe(res.version?.id);
    expect(entry?.contentHash).toBe(pointerToken(sha256Hex("hello v1")));
    expect(await readBlob(res.version!.blobRef!)).toEqual(Buffer.from("hello v1"));
    expect((await statBlob(res.version!.blobHash)).present).toBe(true);
  });

  it("identical content again creates NO version (the re-save/touch killer)", async () => {
    await save("a.txt", "same");
    const res = await save("a.txt", "same", { expectedHash: pointerToken(sha256Hex("same")) });
    expect(res.status).toBe("unchanged");
    expect(res.version).toBeUndefined();
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.length).toBe(1);
  });

  it("seq is monotonic per path and independent across paths", async () => {
    await save("a.txt", "1");
    const b2 = await save("a.txt", "2", { expectedHash: pointerToken(sha256Hex("1")) });
    expect(b2.version?.seq).toBe(2);
    await save("b.txt", "x", { expectedHash: null });
    const b3 = await save("a.txt", "3", { expectedHash: pointerToken(sha256Hex("2")) });
    expect(b3.version?.seq).toBe(3);
    const bb = await listVersions(root.id, "b.txt");
    expect(bb.versions[0]!.seq).toBe(1);
  });

  it("unicode keys NFC-stable (NFD save then NFC read = one path)", async () => {
    const nfd = "résumé.txt".normalize("NFD");
    const nfc = "résumé.txt".normalize("NFC");
    await save(nfd, "v1");
    const res = await save(nfc, "v2", { expectedHash: pointerToken(sha256Hex("v1")) });
    expect(res.version?.seq).toBe(2);
    const rows = await prisma.fileEntry.findMany({ where: { rootId: root.id } });
    expect(rows.length).toBe(1); // ONE pointer row, not two
  });
});

describe("commit — compare-and-set", () => {
  it("two concurrent saves with the SAME expectedHash: exactly one 200, one 409", async () => {
    await save("a.txt", "base");
    const baseTok = pointerToken(sha256Hex("base"));
    const results = await Promise.allSettled([
      save("a.txt", "mine A", { expectedHash: baseTok }),
      save("a.txt", "mine B", { expectedHash: baseTok }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled" && r.value.status === "saved");
    const clash = results.filter((r) => r.status === "rejected" && r.reason instanceof FileVersionConflictError);
    expect(ok.length).toBe(1);
    expect(clash.length).toBe(1);
    // The loser's payload carries the fresher state for the conflict dialog.
    const reason = (clash[0] as PromiseRejectedResult).reason as FileVersionConflictError;
    const winner = (ok[0] as PromiseFulfilledResult<{ version?: { id: number; blobHash: string } }>).value.version!;
    expect(reason.conflict.currentHash).toBe(pointerToken(winner.blobHash));
    expect(reason.conflict.currentVerId).toBe(winner.id);
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.length).toBe(2); // base + the one winner (append-only, no lost write)
  });

  it("a stale token is refused BEFORE the pointer moves and the remote is untouched", async () => {
    await save("a.txt", "v1");
    await save("a.txt", "v2", { expectedHash: pointerToken(sha256Hex("v1")) });
    await expect(save("a.txt", "stale", { expectedHash: pointerToken(sha256Hex("v1")) })).rejects.toBeInstanceOf(FileVersionConflictError);
    expect(await fs.readFile(path.join(base, "a.txt"), "utf8")).toBe("v2");
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.length).toBe(2);
  });

  it("blind overwrite of an existing real file is refused (expected=null + content)", async () => {
    await save("a.txt", "live data");
    await expect(save("a.txt", "trampled")).rejects.toBeInstanceOf(FileVersionConflictError);
  });
});

describe("commit — remote failure rollback (RESEARCH §3 rule 5)", () => {
  class ExplodingVfs extends FsLocalVfs {
    override async write(): Promise<never> {
      throw new VfsConflictError("remote exploded");
    }
  }

  it("pointer rolls back, orphan blob of THIS call is removed, status reports honestly", async () => {
    const ok = new FsLocalVfs({ basePath: base });
    const r1 = await commit({ root, vfs: ok, path: "a.txt", content: Buffer.from("good"), actor, ctx: auditCtx });
    const boom = new ExplodingVfs({ basePath: base });
    const before = await statBlob(sha256Hex("bad"));
    expect(before.present).toBe(false);
    const res = await commit({
      root,
      vfs: boom,
      path: "a.txt",
      content: Buffer.from("bad"),
      actor,
      expectedHash: pointerToken(sha256Hex("good")),
      ctx: auditCtx,
    });
    expect(res.remoteWriteFailed).toBe(true);
    expect(res.remoteError).toMatch(/exploded/);
    // Pointer back on the previous version, whose blob still reads fine.
    const cur = await currentVersionOf(root.id, (await import("../lib/file-blobs.js")).pathKey("a.txt"));
    expect(cur?.id).toBe(r1.version?.id);
    expect(await readBlob(cur!.blobRef!)).toEqual(Buffer.from("good"));
    // The blob this doomed call created is gone (orphan cleaned).
    expect((await statBlob(sha256Hex("bad"))).present).toBe(false);
    // The ATTEMPT is still in the log — honest, append-only.
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.map((v) => v.seq)).toEqual([2, 1]);
    expect(versions[0]!.op).toBe("put");
  });

  it("a dedup-hit blob is NOT deleted on rollback (someone else may reference it)", async () => {
    const ok = new FsLocalVfs({ basePath: base });
    await commit({ root, vfs: ok, path: "x.txt", content: Buffer.from("shared"), actor, ctx: auditCtx });
    const boom = new ExplodingVfs({ basePath: base });
    // Same bytes exist in the store already, so putBlob dedups; but the pointer
    // CAS must be against x.txt current content… identical-content rule would
    // make this an "unchanged" no-op — so use a DIFFERENT path: the blob is
    // shared across paths (that IS the dedup cross-path case).
    const res = await commit({ root, vfs: boom, path: "y.txt", content: Buffer.from("shared"), actor, ctx: auditCtx });
    expect(res.remoteWriteFailed).toBe(true);
    expect((await statBlob(sha256Hex("shared"))).present).toBe(true); // kept: x.txt references the same blob
  });
});

describe("delete markers", () => {
  it("marker becomes current: content 404s via versionContent, list still shows it, remote file gone", async () => {
    await save("a.txt", "data");
    const res = await markDeleted({ root, vfs, path: "a.txt", actor, ctx: auditCtx });
    expect(res.status).toBe("marked");
    expect(res.version.op).toBe("delete-marker");
    await expect(fs.readFile(path.join(base, "a.txt"))).rejects.toThrow();
    const cur = await currentVersionOf(root.id, (await import("../lib/file-blobs.js")).pathKey("a.txt"));
    expect(cur?.id).toBe(res.version.id);
    await expect(versionContent(root.id, "a.txt", res.version.id)).rejects.toBeInstanceOf(VfsConflictError);
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.length).toBe(2);
    expect(versions[0]!.op).toBe("delete-marker");
    expect(versions[1]!.op).toBe("put");
  });

  it("deleting twice does not pile markers", async () => {
    await save("a.txt", "data");
    await markDeleted({ root, vfs, path: "a.txt", actor, ctx: auditCtx });
    // second delete: the remote file is gone → VfsNotFoundError from the VFS
    await expect(markDeleted({ root, vfs, path: "a.txt", actor, ctx: auditCtx })).rejects.toBeInstanceOf(VfsNotFoundError);
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.filter((v) => v.op === "delete-marker").length).toBe(1);
  });
});

describe("restore", () => {
  it("creates a NEW version with causeVerId and never rewinds the log", async () => {
    const v1 = await save("a.txt", "one");
    await save("a.txt", "two", { expectedHash: pointerToken(sha256Hex("one")) });
    const r = await restore({ root, vfs, path: "a.txt", versionId: v1.version!.id, actor, ctx: auditCtx });
    expect(r.status).toBe("saved");
    expect(r.version?.seq).toBe(3);
    expect(r.version?.op).toBe("restore");
    expect(r.version?.causeVerId).toBe(v1.version?.id);
    expect(await fs.readFile(path.join(base, "a.txt"), "utf8")).toBe("one");
    const { versions } = await listVersions(root.id, "a.txt");
    expect(versions.length).toBe(3); // nothing deleted
  });

  it("restoring a MARKER is refused with clear guidance", async () => {
    await save("a.txt", "data");
    const m = await markDeleted({ root, vfs, path: "a.txt", actor, ctx: auditCtx });
    // re-create the file for CAS sanity (saves restore-from-marker attempt)
    await save("a.txt", "new", { expectedHash: null });
    await expect(restore({ root, vfs, path: "a.txt", versionId: m.version.id, actor, ctx: auditCtx })).rejects.toBeInstanceOf(VfsConflictError);
  });

  it("restore onto an S3 root is refused outright (RESEARCH §9)", async () => {
    const s3root: FileRoot = { ...root, kind: "s3" };
    await expect(restore({ root: s3root, vfs, path: "a.txt", versionId: 1, actor, ctx: auditCtx })).rejects.toBeInstanceOf(VfsNotSupportedError);
  });

  it("a corrupt blob is never restored (integrity error surfaces, nothing written)", async () => {
    const v1 = await save("a.txt", "original bytes");
    const p = (await import("../lib/file-blobs.js")) as typeof import("../lib/file-blobs.js");
    const hash = v1.version!.blobHash;
    // tamper on disk
    const loc = path.join(blobDir, "rackmap-files-versions", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
    await fs.chmod(loc, 0o600);
    const raw = await fs.readFile(loc);
    raw[1] = (raw[1] ?? 0) ^ 0xff;
    await fs.writeFile(loc, raw, { mode: 0o600 });
    await expect(restore({ root, vfs, path: "a.txt", versionId: v1.version!.id, actor, ctx: auditCtx })).rejects.toThrow(/verification|missing|sha256/i);
    expect(await fs.readFile(path.join(base, "a.txt"), "utf8")).toBe("original bytes");
    void p;
  });
});

describe("debounce (backup-job writes only)", () => {
  it("a second backup-job write inside the window is dropped; user writes never are", async () => {
    (env as { FILES_VERSION_MIN_INTERVAL_SEC: number }).FILES_VERSION_MIN_INTERVAL_SEC = 300;
    const job = { id: "job-1", kind: "backup-job" as const };
    const a = await commit({ root, vfs, path: "d.txt", content: Buffer.from("t1"), actor: job, ctx: auditCtx });
    const b = await commit({ root, vfs, path: "d.txt", content: Buffer.from("t2"), actor: job, ctx: auditCtx });
    expect(a.status).toBe("saved");
    expect(b.status).toBe("debounced");
    // Pointer still names t1 (b was dropped), so the operator's If-Match is t1's token.
    const c = await commit({ root, vfs, path: "d.txt", content: Buffer.from("t3"), actor, ctx: auditCtx, expectedHash: pointerToken(sha256Hex("t1")) });
    expect(c.status).toBe("saved"); // an operator save is never silently dropped
    (env as { FILES_VERSION_MIN_INTERVAL_SEC: number }).FILES_VERSION_MIN_INTERVAL_SEC = 0;
  });
});

describe("commit — refusals that must never touch disk", () => {
  it("a symlink target is refused before any write", async () => {
    await fs.symlink("/etc/passwd", path.join(base, "link"));
    await expect(save("link", "pwned")).rejects.toBeInstanceOf(VfsConflictError);
    expect(await fs.readFile("/etc/passwd", "utf8").then((s) => s.includes("pwned"))).toBe(false);
  });

  it("a read-only root refuses without touching the VFS", async () => {
    const roVfs: Vfs = new Proxy(vfs, { get(t, k) { if (k === "write") throw new Error("must not be called"); return Reflect.get(t, k); } });
    const roRoot = { ...root, readOnly: true };
    await expect(commit({ root: roRoot, vfs: roVfs, path: "a.txt", content: Buffer.from("x"), actor, ctx: auditCtx })).rejects.toBeInstanceOf(VfsConflictError);
  });

  it("content over FILES_VERSION_MAX_BYTES is refused with 413", async () => {
    const prev = env.FILES_VERSION_MAX_BYTES;
    (env as { FILES_VERSION_MAX_BYTES: number }).FILES_VERSION_MAX_BYTES = 4;
    await expect(save("a.txt", "far too long")).rejects.toThrow(Error);
    try {
      await save("a.txt", "far too long");
      expect.unreachable(" oversized content must be refused");
    } catch (err) {
      expect((err as { status: number; code: string }).status).toBe(413);
      expect((err as { status: number; code: string }).code).toBe("PAYLOAD_TOO_LARGE");
    }
    (env as { FILES_VERSION_MAX_BYTES: number }).FILES_VERSION_MAX_BYTES = prev;
  });
});
