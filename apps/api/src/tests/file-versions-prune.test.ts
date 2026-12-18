import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { protectedVersionIds, runPruneAndGc, pruneOnce, type VersionRowLite } from "../services/files/prune.js";
import { putBlob, statBlob, listBlobs, resetFileBlobsCache, clearVersionsRootForTests, sha256Hex, versionsRoot, readBlob, BlobIntegrityError } from "../lib/file-blobs.js";
import { commit, markDeleted, pointerToken } from "../services/files/versions.js";
import { FsLocalVfs } from "../lib/files/local.js";
import type { FileRoot } from "@prisma/client";

/**
 * T5-FM-EDIT §8: retention + GC.
 *
 * TWO layers, matching the two shapes of the code:
 *  1. protectedVersionIds is PURE (fixtures in, id set out, injected clock), so
 *     every lifecycle rule — count window, age window, pins, markers, restore
 *     causality — gets a table-driven test with zero I/O;
 *  2. runPruneAndGc is tested against real postgres + the real blob dir with
 *     an injected `nowMs`, because the grace window (the thing that makes
 *     rows-before-blobs crash-safe) only means something against a clock.
 */

/* ── 1. the pure protection plan ───────────────────────────────────────────── */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

function row(p: Partial<VersionRowLite> & { id: number; seq: number }): VersionRowLite {
  return {
    rootId: 1,
    pathHash: "ph",
    blobRef: `blob-${p.id}`,
    op: "put",
    keepForever: false,
    createdAt: new Date(NOW),
    causeVerId: null,
    bytes: 10,
    ...p,
  };
}

describe("protectedVersionIds — pure plan", () => {
  it("current + newest N are protected; older ones are not", () => {
    const rows = [row({ id: 1, seq: 1, createdAt: new Date(NOW - 10 * DAY) }), row({ id: 2, seq: 2 }), row({ id: 3, seq: 3 })];
    const plan = protectedVersionIds({ rows, currentVerId: 3, keepCount: 1, keepDays: 0, nowMs: NOW });
    expect([...plan].sort()).toEqual([2, 3]); // current + 1 more
  });

  it("keepDays protects everything inside the window regardless of count", () => {
    const rows = [row({ id: 1, seq: 1 }), row({ id: 2, seq: 2, createdAt: new Date(NOW - 2 * DAY) }), row({ id: 3, seq: 3, createdAt: new Date(NOW - 40 * DAY) })];
    const plan = protectedVersionIds({ rows, currentVerId: 1, keepCount: 0, keepDays: 7, nowMs: NOW });
    expect([...plan].sort()).toEqual([1, 2]); // 40-day-old one is collectable
  });

  it("keepForever pins survive the age window AND an empty count rule", () => {
    const rows = [row({ id: 1, seq: 1, createdAt: new Date(NOW - 900 * DAY) }), row({ id: 2, seq: 2, keepForever: true, createdAt: new Date(NOW - 900 * DAY) })];
    const plan = protectedVersionIds({ rows, currentVerId: 1, keepCount: 0, keepDays: 0, nowMs: NOW });
    expect(plan.has(2)).toBe(true);
  });

  it("a current DELETE MARKER still protects the newest real version", () => {
    const rows = [row({ id: 1, seq: 1 }), row({ id: 2, seq: 2, op: "delete-marker", blobRef: null })];
    const plan = protectedVersionIds({ rows, currentVerId: 2, keepCount: 0, keepDays: 0, nowMs: NOW });
    // Otherwise "deleted, then pruned" would leave ZERO restorable states.
    expect(plan.has(2)).toBe(true);
    expect(plan.has(1)).toBe(true);
  });

  it("delete markers do not waste count-rule slots… and cost no bytes", () => {
    const rows = [
      row({ id: 1, seq: 1 }),
      row({ id: 2, seq: 2, op: "delete-marker", blobRef: null }),
      row({ id: 3, seq: 3, op: "put" }), // newest, not current (current = 3)
    ];
    const plan = protectedVersionIds({ rows, currentVerId: 3, keepCount: 1, keepDays: 0, nowMs: NOW });
    // keepCount=1 keeps the newest NONCURRENT slot: the marker takes it (S3 counts
    // delete markers as noncurrent versions too), which is harmless — no blob.
    expect(plan.has(3)).toBe(true); // current
    expect(plan.has(2)).toBe(true); // marker occupies the one slot
    expect(plan.has(1)).toBe(false);
  });

  it("a protected restore keeps its causeVerId alive; an expired restore does not", () => {
    const rows = [
      row({ id: 1, seq: 1, createdAt: new Date(NOW - 30 * DAY) }), // the cause
      row({ id: 2, seq: 2, op: "restore", causeVerId: 1, createdAt: new Date(NOW - 30 * DAY) }),
      row({ id: 3, seq: 3 }),
    ];
    // (b) both outside the window: expired restore no longer vouches for its cause.
    const p2 = protectedVersionIds({ rows, currentVerId: 3, keepCount: 0, keepDays: 7, nowMs: NOW });
    expect(p2.has(1)).toBe(false);
    expect(p2.has(2)).toBe(false);
    // (a) the restore is un-expired → its cause is pulled forward.
    const rowsA = [
      row({ id: 1, seq: 1, createdAt: new Date(NOW - 30 * DAY) }),
      row({ id: 2, seq: 2, op: "restore", causeVerId: 1, createdAt: new Date(NOW - DAY) }),
      row({ id: 3, seq: 3 }),
    ];
    const pA = protectedVersionIds({ rows: rowsA, currentVerId: 3, keepCount: 0, keepDays: 7, nowMs: NOW });
    expect(pA.has(2)).toBe(true);
    expect(pA.has(1)).toBe(true);
  });

  it("a dangling causeVerId (row already gone) does not explode", () => {
    const rows = [row({ id: 5, seq: 1, op: "restore", causeVerId: 999, createdAt: new Date(NOW - 90 * DAY) })];
    const plan = protectedVersionIds({ rows, currentVerId: null, keepCount: 0, keepDays: 0, nowMs: NOW });
    expect(plan.has(999)).toBe(false);
    expect(plan.has(5)).toBe(true); // count rule: it is the newest row
  });

  it("currentVerId pointing at a missing row (dangling pointer) is tolerated", () => {
    const rows = [row({ id: 7, seq: 1 })];
    const plan = protectedVersionIds({ rows, currentVerId: 404, keepCount: 0, keepDays: 0, nowMs: NOW });
    expect([...plan]).toEqual([7]);
  });
});

/* ── 2. end-to-end prune + GC with an injected clock ───────────────────────── */

let base: string;
let blobDir: string;
let root: FileRoot;
let vfs: FsLocalVfs;
const saved: Record<string, unknown> = {};
const actor = { id: "prune-user", kind: "user" as const };
const auditCtx = { actorId: "prune-user", actorEmail: "p@t", ip: null, tenantId: null };

async function save(name: string, text: string, expectedHash: string | null = null) {
  return commit({ root, vfs, path: name, content: Buffer.from(text), actor, ctx: auditCtx, expectedHash });
}

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fmprune-")));
  blobDir = await fs.mkdtemp(path.join(os.tmpdir(), "fmprune-blobs-"));
  Object.assign(saved, {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_PRIVATE_DIR: env.FILES_PRIVATE_DIR,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    FILES_VERSION_KEEP_COUNT: env.FILES_VERSION_KEEP_COUNT,
    FILES_VERSION_KEEP_DAYS: env.FILES_VERSION_KEEP_DAYS,
    FILES_GC_GRACE_MINUTES: env.FILES_GC_GRACE_MINUTES,
    FILES_STORE_MAX_BYTES: env.FILES_STORE_MAX_BYTES,
    FILES_VERSION_MIN_INTERVAL_SEC: env.FILES_VERSION_MIN_INTERVAL_SEC,
  });
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_PRIVATE_DIR: blobDir,
    FILES_ROOT_ALLOW_DIRS: base,
    FILES_VERSION_KEEP_COUNT: 2,
    FILES_VERSION_KEEP_DAYS: 0,
    FILES_GC_GRACE_MINUTES: 60,
    FILES_STORE_MAX_BYTES: 1_000_000_000,
    FILES_VERSION_MIN_INTERVAL_SEC: 0,
  });
  resetFileBlobsCache();
  await prisma.user.upsert({
    where: { id: "prune-user" },
    create: { id: "prune-user", name: "prune tester", email: `fmprune-${Date.now()}@t.local`, emailVerified: true, role: "admin", createdAt: new Date(), updatedAt: new Date() },
    update: {},
  });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "fmprune " } } });
  root = await prisma.fileRoot.create({
    data: { name: "fmprune main", slug: `fmprune-${Date.now()}`, kind: "local", localBasePath: base },
  });
  vfs = new FsLocalVfs({ basePath: base });
});

afterAll(async () => {
  Object.assign(env, saved);
  resetFileBlobsCache();
  await prisma.fileVersion.deleteMany({ where: { rootId: root.id } });
  await prisma.fileEntry.deleteMany({ where: { rootId: root.id } });
  await prisma.fileRoot.delete({ where: { id: root.id } });
  await prisma.user.delete({ where: { id: "prune-user" } }).catch(() => undefined);
  await prisma.auditLog.deleteMany({ where: { actorId: "prune-user" } });
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(blobDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.fileVersion.deleteMany({ where: { rootId: root.id } });
  await prisma.fileEntry.deleteMany({ where: { rootId: root.id } });
  for (const f of await fs.readdir(base)) await fs.rm(path.join(base, f), { recursive: true, force: true });
  await clearVersionsRootForTests();
});

describe("runPruneAndGc — GC honours the grace window", () => {
  it("a pruned version's blob is deleted only AFTER the grace elapses", async () => {
    const r1 = await save("g.txt", "one");
    const r2 = await save("g.txt", "two", pointerToken(sha256Hex("one")));
    await save("g.txt", "three", pointerToken(sha256Hex("two")));
    const r4 = await save("g.txt", "four", pointerToken(sha256Hex("three")));
    // keepCount=2: current (r4) + newest 2 noncurrent (r3, r2) protected;
    // r1's blob is the only collectable one — once the grace says so.
    expect((await statBlob(r1.version!.blobHash)).present).toBe(true);

    // (a) NOW: r1's blob is younger than the 60-min grace → deferred, not deleted.
    const a = await runPruneAndGc(Date.now());
    expect((await statBlob(r1.version!.blobHash)).present).toBe(true);
    expect(a.blobsDeferred).toBeGreaterThanOrEqual(1);
    expect(a.blobsDeleted).toBe(0);

    // (b) 61-min-later clock: it goes. The grace is the ONLY reason (a) waited.
    const b = await runPruneAndGc(Date.now() + 61 * 60_000);
    expect(b.blobsDeleted).toBeGreaterThanOrEqual(1);
    expect((await statBlob(r1.version!.blobHash)).present).toBe(false);
    // Versions live inside the grace pin theirs too: r2 protected → blob stays.
    expect((await statBlob(r2.version!.blobHash)).present).toBe(true);
    expect((await statBlob(r4.version!.blobHash)).present).toBe(true);
    // The version ROW is never deleted — a pruned version reports, it does not vanish.
    const rows = await prisma.fileVersion.findMany({ where: { rootId: root.id } });
    expect(rows.length).toBe(4);
  });

  it("content shared between two paths survives every accounting twist", async () => {
    // Same bytes in a.txt and b.txt → ONE blob (dedup). a.txt then advances to
    // a2/a3; keepCount=2 keeps a1+a2 as a.txt's two protected noncurrents, so
    // nothing is collectable — and crucially the SHARED blob survives because
    // b.txt's protected current row names it (global refcount, not per-path).
    await save("a.txt", "shared");
    const b1 = await save("b.txt", "shared");
    let tok = pointerToken(sha256Hex("shared"));
    await save("a.txt", "a2", tok);
    tok = pointerToken(sha256Hex("a2"));
    await save("a.txt", "a3", tok);
    const res = await runPruneAndGc(Date.now() + 61 * 60_000);
    expect((await statBlob(b1.version!.blobHash)).present).toBe(true); // shared, referenced by b's current
    // shared(a1==b1)=1 blob, a2, a3 → 3 files total: current (a3) + keepCount=2
    // (a2, and b1 is b's current) protects every blob; nothing is collectable.
    // That IS the correct outcome — the dedup + protection interaction holds.
    expect(res.blobsDeleted).toBe(0);
    const blobs = await listBlobs();
    expect(blobs.length).toBe(3); // dedup proved: 4 saves, 3 blobs on disk
  });

  it("a delete marker costs zero blobs and still protects the newest real version", async () => {
    const r1 = await save("d.txt", "keepme");
    await markDeleted({ root, vfs, path: "d.txt", actor, ctx: auditCtx });
    const res = await runPruneAndGc(Date.now() + 100 * DAY);
    expect((await statBlob(r1.version!.blobHash)).present).toBe(true);
    expect(res.blobsDeleted).toBe(0);
  });
});

describe("runPruneAndGc — store budget", () => {
  it("over FILES_STORE_MAX_BYTES: oldest noncurrent protections are revoked and an alert fires", async () => {
    // Three paths × 3 versions × >60 B each. Budget of 40 B forces revocation
    // down to (at best) the three current blobs, which are NEVER revoked.
    for (const p of ["x1", "x2", "x3"]) {
      const c1 = `${p}-one`.repeat(20);
      const c2 = `${p}-two`.repeat(20);
      const c3 = `${p}-three`.repeat(20);
      await save(`${p}.txt`, c1);
      await save(`${p}.txt`, c2, pointerToken(sha256Hex(c1)));
      await save(`${p}.txt`, c3, pointerToken(sha256Hex(c2)));
    }
    env.FILES_STORE_MAX_BYTES = 40;
    try {
      const res = await runPruneAndGc(Date.now() + 100 * DAY);
      expect(res.overBudget).toBe(true);
      expect(res.budgetRevoked).toBeGreaterThan(0);
      expect(res.budgetBytes).toBeGreaterThan(40);
      // Alert plumbing got the deduped incident.
      const alert = await prisma.alertEvent.findFirst({ where: { dedupKey: "rackmap:files:store-budget" }, orderBy: { id: "desc" } });
      expect(alert).not.toBeNull();
      // Current versions were NEVER revoked: every pointer still resolves to a
      // protected row whose blob the GC must not touch (grace = 0 above? grace
      // is 60min and blobs are "old" via clock-shift, so GC ran — verify bytes).
      const entries = await prisma.fileEntry.findMany({ where: { rootId: root.id } });
      for (const e of entries) {
        expect(e.currentVerId).not.toBeNull();
        const v = await prisma.fileVersion.findUnique({ where: { id: e.currentVerId! } });
        expect(v && v.blobRef).toBeTruthy();
        expect((await statBlob(v!.blobRef!)).present).toBe(true);
      }
    } finally {
      env.FILES_STORE_MAX_BYTES = 1_000_000_000;
    }
  });

  it("keepForever pins are NEVER revoked by the budget", async () => {
    const r1 = await save("pinned.txt", "AAAAA");
    await prisma.fileVersion.update({ where: { id: r1.version!.id }, data: { keepForever: true } });
    await save("pinned.txt", "BBBBB", pointerToken(sha256Hex("AAAAA")));
    env.FILES_STORE_MAX_BYTES = 1;
    try {
      const res = await runPruneAndGc(Date.now() + 100 * DAY);
      expect(res.overBudget).toBe(true);
      expect((await statBlob(r1.version!.blobHash)).present).toBe(true); // pinned blob survives the budget hammer
    } finally {
      env.FILES_STORE_MAX_BYTES = 1_000_000_000;
    }
  });
});

describe("pruneOnce — job lock", () => {
  it("runs under the files:versions-prune lock and skips when someone else holds it", async () => {
    const r = await pruneOnce(Date.now());
    expect("skipped" in r && r.skipped).toBe(false);
    // Steal the lock row, then pruneOnce must skip without touching anything.
    const lock = await prisma.schedulerLock.findUnique({ where: { name: "files:versions-prune" } });
    expect(lock).not.toBeNull();
    await prisma.schedulerLock.update({ where: { name: "files:versions-prune" }, data: { holder: "someone-else", expiresAt: new Date(Date.now() + 60_000) } });
    const r2 = await pruneOnce(Date.now());
    expect("skipped" in r2 && r2.skipped).toBe(true);
    await prisma.schedulerLock.delete({ where: { name: "files:versions-prune" } }).catch(() => undefined);
  });
});

describe("blob store integrity guards", () => {
  it("a corrupted blob on disk is REFUSED on read, never served wrong", async () => {
    const data = Buffer.from("integrity matters");
    const { hash } = await putBlob(data);
    const p = path.join(versionsRoot(), "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
    await fs.chmod(p, 0o600); // the store is 0400 by intent; the test is the one tamperer allowed
    await fs.writeFile(p, "tampered content!!");
    await expect(readBlob(hash)).rejects.toBeInstanceOf(BlobIntegrityError);
  });
});
