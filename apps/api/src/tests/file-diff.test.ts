import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { diffVersions, looksBinary, BinaryContentError } from "../services/files/diff.js";
import { commit, markDeleted, pointerToken } from "../services/files/versions.js";
import { FsLocalVfs } from "../lib/files/local.js";
import { VfsConflictError, VfsNotFoundError } from "../lib/files/types.js";
import { sha256Hex, resetFileBlobsCache, clearVersionsRootForTests, pathKey } from "../lib/file-blobs.js";
import type { FileRoot } from "@prisma/client";

/**
 * T5-FM-EDIT §8: server-side diff (diff@9 structuredPatch).
 * The renderer lives in the web app; this suite pins the CONTRACT it renders:
 * hunk shape, ±stats, truncation cap, binary refusal, marker refusal,
 * "0 = current" resolution and the identical fast path.
 */

let base: string;
let blobDir: string;
let root: FileRoot;
let vfs: FsLocalVfs;
const saved: Record<string, unknown> = {};
const actor = { id: "diff-user", kind: "user" as const };
const auditCtx = { actorId: "diff-user", actorEmail: "d@t", ip: null, tenantId: null };

async function save(name: string, text: string, expectedHash: string | null = null) {
  return commit({ root, vfs, path: name, content: Buffer.from(text), actor, ctx: auditCtx, expectedHash });
}
const A = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fmdiff-")));
  blobDir = await fs.mkdtemp(path.join(os.tmpdir(), "fmdiff-blobs-"));
  Object.assign(saved, {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_PRIVATE_DIR: env.FILES_PRIVATE_DIR,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    FILES_TEXT_MAX_BYTES: env.FILES_TEXT_MAX_BYTES,
  });
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_PRIVATE_DIR: blobDir,
    FILES_ROOT_ALLOW_DIRS: base,
  });
  resetFileBlobsCache();
  await prisma.user.upsert({
    where: { id: "diff-user" },
    create: { id: "diff-user", name: "diff tester", email: `fmdiff-${Date.now()}@t.local`, emailVerified: true, role: "admin", createdAt: new Date(), updatedAt: new Date() },
    update: {},
  });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "fmdiff " } } });
  root = await prisma.fileRoot.create({
    data: { name: "fmdiff main", slug: `fmdiff-${Date.now()}`, kind: "local", localBasePath: base },
  });
  vfs = new FsLocalVfs({ basePath: base });
});

afterAll(async () => {
  Object.assign(env, saved);
  resetFileBlobsCache();
  await prisma.fileVersion.deleteMany({ where: { rootId: root.id } });
  await prisma.fileEntry.deleteMany({ where: { rootId: root.id } });
  await prisma.fileRoot.delete({ where: { id: root.id } });
  await prisma.user.delete({ where: { id: "diff-user" } }).catch(() => undefined);
  await prisma.auditLog.deleteMany({ where: { actorId: "diff-user" } });
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(blobDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.fileVersion.deleteMany({ where: { rootId: root.id } });
  await prisma.fileEntry.deleteMany({ where: { rootId: root.id } });
  for (const f of await fs.readdir(base)) await fs.rm(path.join(base, f), { recursive: true, force: true });
  await clearVersionsRootForTests();
});

describe("looksBinary — git's rule", () => {
  it("NUL anywhere in the first 8 kB is binary; after 8 kB is not sniffed", () => {
    expect(looksBinary(Buffer.from("plain text"))).toBe(false);
    expect(looksBinary(Buffer.from([0x61, 0x00, 0x62]))).toBe(true);
    const late = Buffer.alloc(9000, 0x61);
    late[8500] = 0;
    expect(looksBinary(late)).toBe(false); // beyond the window, like git
  });
  it("empty buffer is text (a diff of empty vs text is meaningful)", () => {
    expect(looksBinary(Buffer.alloc(0))).toBe(false);
  });
});

describe("diffVersions — structuredPatch contract", () => {
  it("one changed line ⇒ one hunk, exact ± counts, prefix-annotated lines", async () => {
    const r1 = await save("f.txt", "keep\nchange me\ntail\n");
    const r2 = await save("f.txt", "keep\nchanged\ntail\n", pointerToken(sha256Hex("keep\nchange me\ntail\n")));
    const d = await diffVersions(root, "f.txt", r1.version!.id, r2.version!.id, auditCtx);
    expect(d.identical).toBe(false);
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.truncated).toBe(false);
    expect(d.hunks.length).toBe(1);
    const h = d.hunks[0]!;
    expect(h.lines).toContain("-change me");
    expect(h.lines).toContain("+changed");
    // Context 3, the git-diff convention: both neighbours ride along.
    expect(h.lines).toContain(" keep");
    expect(h.lines).toContain(" tail");
    expect(d.oldFileName).toBe("v1");
    expect(d.newFileName).toBe("v2");
    // Side metadata is content-hash addressed — the UI keys its cache on it.
    expect(d.a.contentHash).toBe(`sha256:${sha256Hex("keep\nchange me\ntail\n")}`);
    expect(d.b.id).toBe(r2.version!.id);
  });

  it("id 0 resolves to CURRENT on either side (editor default \"vs current\")", async () => {
    const r1 = await save("f.txt", "a\n");
    await save("f.txt", "b\n", pointerToken(sha256Hex("a\n")));
    const d = await diffVersions(root, "f.txt", r1.version!.id, 0, auditCtx);
    expect(d.b.seq).toBe(2);
    const back = await diffVersions(root, "f.txt", 0, r1.version!.id, auditCtx);
    expect(back.a.seq).toBe(2);
  });

  it("identical hashes ⇒ identical:true with zero hunks (content-addressed fast path)", async () => {
    const r1 = await save("f.txt", "same bytes\n");
    // Same version id on both sides — the pointer CAS forbids an
    // identical-content NEW version, so hash-equality can only be id-equality.
    const d = await diffVersions(root, "f.txt", r1.version!.id, r1.version!.id, auditCtx);
    expect(d.identical).toBe(true);
    expect(d.hunks).toEqual([]);
    expect(d.added).toBe(0);
    expect(d.removed).toBe(0);
  });

  it("added-only shows only + lines in the hunk", async () => {
    const r1 = await save("f.txt", "x\ny\n");
    const r2 = await save("f.txt", "x\nnew\ny\n", pointerToken(sha256Hex("x\ny\n")));
    const r = await diffVersions(root, "f.txt", r1.version!.id, r2.version!.id, auditCtx);
    expect(r.hunks[0]!.lines.filter((l) => l.startsWith("+"))).toEqual(["+new"]);
    expect(r.removed).toBe(0);
  });

  it("insertions separated by >6 identical lines become SEPARATE hunks (context 3)", async () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
    await save("f.txt", before + "\n");
    const after = before.split("\n");
    after.splice(2, 0, "INS1");
    after.splice(14, 0, "INS2"); // 11 lines apart — no room to merge at context 3
    const r2 = await save("f.txt", after.join("\n") + "\n", pointerToken(sha256Hex(before + "\n")));
    const v1 = await prisma.fileVersion.findFirstOrThrow({ where: { rootId: root.id, seq: 1 } });
    const d = await diffVersions(root, "f.txt", v1.id, r2.version!.id, auditCtx);
    expect(d.hunks.length).toBe(2);
    expect(d.added).toBe(2);
    expect(d.removed).toBe(0);
  });

  it("a >2000-line change truncates the payload but keeps honest stats", async () => {
    const big = A(2400); // 2399 newline-separated lines
    await save("big.txt", "");
    const r2 = await save("big.txt", big + "\n", pointerToken(sha256Hex("")));
    const v1 = await prisma.fileVersion.findFirstOrThrow({ where: { rootId: root.id, seq: 1 } });
    const d = await diffVersions(root, "big.txt", v1.id, r2.version!.id, auditCtx);
    expect(d.truncated).toBe(true);
    expect(d.added).toBe(2400); // stats keep counting even when lines are clipped
    const shipped = d.hunks.reduce((n, h) => n + h.lines.length, 0);
    expect(shipped).toBeLessThanOrEqual(2000);
  });
});

describe("diffVersions — refusals", () => {
  it("a delete marker on either side is refused (no bytes, no hunks)", async () => {
    await save("f.txt", "data\n");
    const mk = await markDeleted({ root, vfs, path: "f.txt", actor, ctx: auditCtx });
    const v1 = await prisma.fileVersion.findFirstOrThrow({ where: { rootId: root.id, seq: 1 } });
    await expect(diffVersions(root, "f.txt", v1.id, mk.version.id, auditCtx)).rejects.toBeInstanceOf(VfsConflictError);
    await expect(diffVersions(root, "f.txt", mk.version.id, v1.id, auditCtx)).rejects.toBeInstanceOf(VfsConflictError);
  });

  it("NUL bytes in either side ⇒ 415 BinaryContentError (no CPU burned diffing)", async () => {
    const bin = Buffer.from([0xff, 0xd8, 0x00, 0x01, 0x02]);
    const r1 = await commit({ root, vfs, path: "b.bin", content: bin, actor, ctx: auditCtx, expectedHash: null });
    const r2 = await save("b.bin", "text now", pointerToken(sha256Hex(bin)));
    const p = await diffVersions(root, "b.bin", r1.version!.id, r2.version!.id, auditCtx).then(
      () => null,
      (e: unknown) => e as BinaryContentError,
    );
    expect(p).toBeInstanceOf(BinaryContentError);
    expect(p!.status).toBe(415);
    expect(p!.differ).toBe(true);
  });

  it("a version over FILES_TEXT_MAX_BYTES ⇒ 413 EDITOR_TOO_LARGE", async () => {
    const prev = env.FILES_TEXT_MAX_BYTES;
    await save("c.txt", "a".repeat(100) + "\n");
    (env as { FILES_TEXT_MAX_BYTES: number }).FILES_TEXT_MAX_BYTES = 50;
    try {
      const r2 = await commit({ root, vfs, path: "d.txt", content: Buffer.from("b".repeat(100)), actor, ctx: auditCtx, expectedHash: null });
      // diff needs TWO versions of the SAME path; make c.txt have v2 under the raised cap first
      await save("c.txt", "a".repeat(101) + "\n", pointerToken(sha256Hex("a".repeat(100) + "\n")));
      const v1 = await prisma.fileVersion.findFirstOrThrow({ where: { rootId: root.id, seq: 1, pathHash: pathKey("c.txt") } });
      await expect(diffVersions(root, "c.txt", v1.id, 0, auditCtx)).rejects.toMatchObject({ status: 413, code: "EDITOR_TOO_LARGE" });
      void r2;
    } finally {
      (env as { FILES_TEXT_MAX_BYTES: number }).FILES_TEXT_MAX_BYTES = prev;
    }
  });

  it("a version id from a DIFFERENT path is refused (no cross-path probing)", async () => {
    await save("a.txt", "one\n");
    await save("b.txt", "two\n");
    const va = await prisma.fileVersion.findFirstOrThrow({ where: { rootId: root.id, seq: 1, pathHash: pathKey("a.txt") } });
    await expect(diffVersions(root, "b.txt", va.id, 0, auditCtx)).rejects.toBeInstanceOf(VfsNotFoundError);
  });

  it("a path with no versions at all: 404, not an empty diff", async () => {
    await expect(diffVersions(root, "ghost.txt", 0, 0, auditCtx)).rejects.toBeInstanceOf(VfsNotFoundError);
  });
});
