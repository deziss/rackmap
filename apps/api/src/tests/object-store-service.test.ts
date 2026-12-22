import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * T3-B: the service and route layer over the object-store seam.
 *
 * The seam itself is covered by s3-object-store.test.ts against a bucket that
 * verifies signatures. This file is about the CLAIMS the product makes on top of
 * it, and every test here is written so it would fail if the claim were a lie:
 *
 *  1. The secret access key never comes back — not in the DTO, not in a route
 *     response, not in an audit row. `hasSecret` is the only signal, and the
 *     literal secret string is searched for in raw response text and audit JSON.
 *  2. `verified` is not the same word as "the endpoint said 200". A PUT that is
 *     accepted while HEAD says the object does not exist — or reports a
 *     different size — must land as `failed`, never as `verified`.
 *  3. Retention cannot delete a bucket. Empty prefix, unparseable listing, and
 *     out-of-prefix keys are each refused or filtered, and a dry run deletes
 *     nothing even when called by an admin.
 *  4. The permission matrix is what the RBAC table says: an editor can look and
 *     test, only an admin can repoint the destination or delete from it.
 *
 * The fake bucket is real HTTP on loopback, so the outbound guard, the strict
 * size cap and the signature all run for real; only the address policy is
 * replaced (loopback would otherwise be refused as a private address).
 */

const { startFakeS3 } = await import("./fake-s3-server.js");
type FakeS3 = import("./fake-s3-server.js").FakeS3;
const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");
const { env } = await import("../env.js");
const { setOutboundPolicyForTests } = await import("../lib/outbound-http.js");
const { OBJECT_STORE_CONFIG_ID, saveObjectStoreConfig, toObjectStoreDto, testObjectStoreConnection } =
  await import("../services/object-store/config.service.js");
const { shipLocalBackups, pruneRemoteBackups, listRemoteBackups, downloadRemoteBackup, isRackmapDumpName } =
  await import("../services/object-store/shipping.service.js");

const SECRET = "wJalrXUtnFEMI-secretnik-not-in-any-response";
const CTX = { actorId: null, actorEmail: "test@inventory.local", ip: "127.0.0.1" };

const LOOPBACK = { allowPrivate: true, allowHttp: true, allowlist: [] };

const app = await createApp();

let fake: FakeS3;
let dir = "";
const saved = { backupDir: env.BACKUP_DIR, uploadMb: env.OBJECTSTORE_MAX_UPLOAD_MB };

/* ── fixtures ── */

const DAY = 86_400_000;

/**
 * A dump filename of the exact shape the backup service writes
 * (`rackmap-2026-09-25T02-00-00-000Z.dump`) — every ":" and "." becomes "-".
 * Getting this wrong is not cosmetic: the shipping scanner and the download
 * route both match this exact shape, so a near-miss name is silently not a dump.
 */
function dumpAt(date: Date): string {
  // Exactly what runBackup() writes: `[:.]` all become "-".
  return `rackmap-${date.toISOString().replace(/[:.]/g, "-")}.dump`;
}

function localDump(name: string, bytes: number): string {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes, 0x61));
  return p;
}

/** Put an object into the bucket directly, at an arbitrary key and age. */
function seedObject(key: string, bytes: number, ageDays: number): void {
  const body = Buffer.alloc(bytes, 0x62);
  fake.objects.set(key, {
    body,
    etag: createHash("md5").update(body).digest("hex"), // the fake's single-part rule
    lastModified: new Date(Date.now() - ageDays * DAY),
    headers: {},
  });
}

async function saveConfig(over: Partial<Parameters<typeof saveObjectStoreConfig>[0]> = {}) {
  return saveObjectStoreConfig(
    {
      enabled: true,
      endpoint: fake.endpoint,
      region: fake.region,
      bucket: fake.bucket,
      pathStyle: true,
      prefix: "backups",
      accessKeyId: fake.accessKeyId,
      secretAccessKey: SECRET,
      storageClass: "",
      serverSideEncryption: "",
      ssekmsKeyId: "",
      retentionDays: 30,
      ...over,
    },
    CTX,
  );
}

async function configRow() {
  return prisma.objectStoreConfig.findUnique({ where: { id: OBJECT_STORE_CONFIG_ID } });
}

async function copyRow(fileName: string) {
  return prisma.backupObjectCopy.findUnique({ where: { fileName } });
}

async function latestAudit(action: string) {
  return prisma.auditLog.findFirst({ where: { action }, orderBy: { id: "desc" } });
}

/* ── lifecycle ── */

beforeAll(async () => {
  // The fake must verify with the SAME secret the config stores, or every signed
  // request 403s for the ordinary reason and the tests prove nothing.
  fake = await startFakeS3({ bucket: "rackmap-backups", secretAccessKey: SECRET });
});

afterAll(async () => {
  await fake.stop();
  env.BACKUP_DIR = saved.backupDir;
  env.OBJECTSTORE_MAX_UPLOAD_MB = saved.uploadMb;
});

beforeEach(async () => {
  fake.reset();
  dir = mkdtempSync(join(tmpdir(), "rackmap-objstore-"));
  env.BACKUP_DIR = dir;
  env.OBJECTSTORE_MAX_UPLOAD_MB = 512;
  setOutboundPolicyForTests(LOOPBACK);
  await prisma.backupObjectCopy.deleteMany({});
  await prisma.objectStoreConfig.deleteMany({});
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "object_store." } } });
});

afterEach(() => {
  setOutboundPolicyForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

/* ───────────────────────── 1. the secret never returns ────────────────────── */

describe("the secret access key is write-only", () => {
  it("DTO has hasSecret and no field that could hold the secret", async () => {
    const dto = await saveConfig();
    expect(dto.hasSecret).toBe(true);
    expect(Object.keys(dto).filter((k) => /secret/i.test(k))).toEqual(["hasSecret"]);
    expect(JSON.stringify(dto)).not.toContain(SECRET);
    // `accessKeyId` is not a secret in the AWS model and is shown on purpose.
    expect(dto.accessKeyId).toBe(fake.accessKeyId);
  });

  it("stores only a vault-sealed blob, and keeps it when the field is omitted", async () => {
    await saveConfig();
    const first = await configRow();
    expect(first!.secretAccessKeyEnc).not.toContain(SECRET);
    // No vault is unlocked in tests, so this is the APP_ENCRYPTION_KEY envelope.
    expect(first!.secretAccessKeyEnc.startsWith("v3.")).toBe(true);

    const second = await saveObjectStoreConfig(
      {
        enabled: true,
        endpoint: fake.endpoint,
        region: fake.region,
        bucket: "other-bucket",
        pathStyle: true,
        prefix: "backups",
        accessKeyId: "AKIACHANGEDKEYID01",
        secretAccessKey: undefined,
        storageClass: "STANDARD_IA",
        serverSideEncryption: "",
        ssekmsKeyId: "",
        retentionDays: 30,
      },
      CTX,
    );
    expect(second.bucket).toBe("other-bucket");
    const after = await configRow();
    expect(after!.secretAccessKeyEnc).toBe(first!.secretAccessKeyEnc);
  });

  it("refuses to ENABLE without a prefix, and without any secret to keep", async () => {
    await expect(saveConfig({ enabled: true, prefix: "  " })).rejects.toThrow(/prefix/i);

    await prisma.objectStoreConfig.deleteMany({});
    await expect(
      saveObjectStoreConfig(
        {
          enabled: true,
          endpoint: fake.endpoint,
          region: "us-east-1",
          bucket: "b",
          pathStyle: true,
          prefix: "backups",
          accessKeyId: "AKIAEXAMPLEKEY12",
          secretAccessKey: undefined,
          storageClass: "",
          serverSideEncryption: "",
          ssekmsKeyId: "",
          retentionDays: 0,
        } as Parameters<typeof saveObjectStoreConfig>[0],
        CTX,
      ),
    ).rejects.toThrow(/secretAccessKey/i);
  });

  it("resets the verification evidence when the destination changes", async () => {
    await saveConfig();
    await prisma.objectStoreConfig.update({
      where: { id: OBJECT_STORE_CONFIG_ID },
      data: { lastVerifiedAt: new Date(), lastVerifyStatus: "ok", lastVerifyMessage: "was fine", lastVerifyWritable: true },
    });
    await saveConfig({ bucket: "second-bucket" });
    const row = await configRow();
    expect(row!.lastVerifiedAt).toBeNull();
    expect(row!.lastVerifyStatus).toBeNull();
    expect(row!.lastVerifyWritable).toBeNull();
  });

  it("audits the change without the secret, but says it changed", async () => {
    await saveConfig();
    const row = await latestAudit("object_store.config_update");
    expect(row).not.toBeNull();
    const blob = `${row!.afterJson}${row!.beforeJson}${row!.diffJson}`;
    expect(blob).not.toContain(SECRET);
    expect(row!.afterJson).toContain("[changed]");
    expect(row!.afterJson).toContain("hasSecret");
  });

  it("toObjectStoreDto(null) is a truthful empty shape, not a crash", () => {
    const dto = toObjectStoreDto(null);
    expect(dto.configured).toBe(false);
    expect(dto.enabled).toBe(false);
    expect(dto.hasSecret).toBe(false);
    expect(dto.lastVerifyStatus).toBeNull();
  });
});

/* ───────────────────── 2. verified means "we checked" ─────────────────────── */

describe("shipping only claims a copy it verified", () => {
  it("skips and says why when nothing is configured", async () => {
    const out = await shipLocalBackups({ ctx: CTX });
    expect(out.attempted).toBe(0);
    expect(out.skipped).toMatch(/not enabled/i);
  });

  it("refuses to call a local directory an off-volume copy", async () => {
    localDump(dumpAt(new Date()), 10);
    await saveConfig({ enabled: false });
    const out = await shipLocalBackups({ ctx: CTX });
    expect(out.skipped).toMatch(/not enabled/i);

    // Enabled=false with BACKUP_DIR set would otherwise build an fs store; the
    // service must not record an fs write as a copy.
    expect(await prisma.backupObjectCopy.count()).toBe(0);
  });

  it("uploads, confirms with a fresh HEAD, and records the full key", async () => {
    await saveConfig({ prefix: "nightly" });
    const name = dumpAt(new Date(Date.now() - 2 * DAY));
    localDump(name, 4096);

    const out = await shipLocalBackups({ now: new Date(), ctx: CTX, onlyFiles: [name] });
    expect(out).toMatchObject({ attempted: 1, verified: 1, failed: 0, skipped: null });
    expect(fake.objects.get(`nightly/${name}`)?.body.length).toBe(4096);

    const row = await copyRow(name);
    expect(row!.status).toBe("verified");
    expect(row!.key).toBe(`nightly/${name}`);
    expect(row!.storeKind).toBe("s3");
    expect(row!.verifiedAt).not.toBeNull();
    expect(row!.verifyNote).toMatch(/HEAD confirmed 4096 bytes/);
    expect(row!.error).toBeNull();
  });

  it("is incremental and idempotent: a verified dump is not re-sent", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 3 * DAY));
    localDump(name, 1024);
    await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });

    const putsBefore = fake.log.filter((l) => l.method === "PUT").length;
    const again = await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    expect(again).toMatchObject({ attempted: 0, verified: 0 });
    expect(fake.log.filter((l) => l.method === "PUT").length).toBe(putsBefore);
  });

  it("does NOT trust a 200 when HEAD says the object is not there", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 4 * DAY));
    localDump(name, 512);
    fake.missingOnHead(true);

    const out = await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    expect(out).toMatchObject({ attempted: 1, verified: 0, failed: 1 });

    const row = await copyRow(name);
    expect(row!.status).toBe("failed");
    expect(row!.verifiedAt).toBeNull();
    expect(row!.error).toMatch(/reports the object does not exist/i);
  });

  it("does NOT trust a 200 when HEAD reports a different size", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 5 * DAY));
    localDump(name, 8192);
    fake.headReportsBytes(4096); // truncated silently, but 200

    const out = await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    expect(out.verified).toBe(0);
    const row = await copyRow(name);
    expect(row!.status).toBe("failed");
    expect(row!.error).toMatch(/size mismatch after upload: sent 8192 bytes, the endpoint reports 4096/);
  });

  it("records a failure instead of nothing when the endpoint refuses", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 6 * DAY));
    localDump(name, 64);
    fake.failEvery(403, "AccessDenied", "bucket policy");

    const out = await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    expect(out.failed).toBe(1);
    const row = await copyRow(name);
    expect(row!.status).toBe("failed");
    expect(row!.error).toContain("bucket policy");
  });

  it("refuses an oversized dump rather than buffering it", async () => {
    await saveConfig();
    env.OBJECTSTORE_MAX_UPLOAD_MB = 1;
    const name = dumpAt(new Date(Date.now() - 7 * DAY));
    localDump(name, 2 * 1024 * 1024);

    const out = await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    expect(out.verified).toBe(0);
    expect(out.details[0]!.note).toMatch(/OBJECTSTORE_MAX_UPLOAD_MB/);
    expect(out.details[0]!.note).toContain("docs/deployment.md");
    expect(fake.objects.size).toBe(0);
    const row = await copyRow(name);
    expect(row!.status).toBe("failed");
  });

  it("keeps a failure row honest when the local file vanished", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 8 * DAY));
    const out = await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    expect(out.failed).toBe(1);
    expect((await copyRow(name))!.error).toMatch(/unreadable/i);
  });

  it("audits the pass once, with counts and no secret", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 9 * DAY));
    localDump(name, 32);
    await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });

    const rows = await prisma.auditLog.findMany({ where: { action: "object_store.backup_copy" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.afterJson).toContain('"verified":1');
    expect(rows[0]!.afterJson).not.toContain(SECRET);
    // The row exists even though nobody clicked anything: the pass is auditable.
    expect(rows[0]!.actorEmail).toBe(CTX.actorEmail);
  });
});

/* ───────────────────────────── 3. listing ─────────────────────────────────── */

describe("the remote listing shows what the bucket actually holds", () => {
  it("is empty when disabled, and joins copy rows when enabled", async () => {
    expect(await listRemoteBackups()).toEqual([]);

    await saveConfig({ prefix: "backups" });
    const name = dumpAt(new Date(Date.now() - 2 * DAY));
    localDump(name, 256);
    await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    seedObject("backups/manual-2024.dump", 1200, 400);
    seedObject("backups/notes.txt", 5, 1);

    const list = await listRemoteBackups();
    const names = list.map((r) => r.fileName).sort();
    expect(names).toEqual(["backups/manual-2024.dump".split("/")[1], name].sort());

    const ours = list.find((r) => r.fileName === name)!;
    expect(ours.key).toBe(`backups/${name}`);
    expect(ours.copy?.status).toBe("verified");
    expect(ours.copy?.sizeMatches).toBe(true);

    // An object someone else put in the bucket is still listed: a restore
    // operator needs to see it, and hiding it is how a restore fails at 3am.
    const foreign = list.find((r) => r.fileName === "manual-2024.dump")!;
    expect(foreign.copy).toBeNull();
    expect(foreign.bytes).toBe(1200);
  });

  it("reports sizeMatches false when the bucket object differs from our record", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 3 * DAY));
    localDump(name, 100);
    await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    fake.objects.set(`backups/${name}`, {
      body: Buffer.alloc(70),
      etag: "deadbeef",
      lastModified: new Date(),
      headers: {},
    });

    const list = await listRemoteBackups();
    expect(list.find((r) => r.fileName === name)!.copy?.sizeMatches).toBe(false);
  });
});

/* ─────────────────────── 4. retention cannot wipe a bucket ────────────────── */

describe("retention", () => {
  it("refuses an empty prefix and deletes nothing", async () => {
    await saveConfig({ prefix: "backups" });
    await prisma.objectStoreConfig.update({ where: { id: OBJECT_STORE_CONFIG_ID }, data: { prefix: "" } });
    seedObject("old.dump", 10, 90);
    seedObject("backups/old.dump", 10, 90);

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.refused).toMatch(/bucket root|dedicated prefix/i);
    expect(res.deleted).toEqual([]);
    expect(fake.objects.size).toBe(2);
    const audit = await latestAudit("object_store.retention_refused");
    expect(audit).not.toBeNull();
  });

  it.each([
    ["", "the bucket root"],
    ["/", "an absolute path"],
    [".", "a dot prefix"],
    ["..", "a parent reference"],
    ["backups/../shared", "a prefix that escapes via dot-dot"],
    ["*", "a wildcard"],
    ["a prefix with spaces", "something that is not a path segment"],
  ])("refuses the prefix %j (%s) and deletes nothing", async (prefix, _why) => {
    await saveConfig({ prefix: "backups" });
    await prisma.objectStoreConfig.update({ where: { id: OBJECT_STORE_CONFIG_ID }, data: { prefix } });
    seedObject("backups/old.dump", 10, 90);
    seedObject("shared/old.dump", 10, 90);
    seedObject("old.dump", 10, 90);

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.refused).toMatch(/retention refused/i);
    expect(res.deleted).toEqual([]);
    expect(fake.objects.size).toBe(3);
    const audit = await latestAudit("object_store.retention_refused");
    expect(audit).not.toBeNull();
  });

  it("an ugly but legal prefix is still scoped to itself", async () => {
    await saveConfig({ prefix: "CHANGE_ME" });
    seedObject("CHANGE_ME/old.dump", 10, 90);
    seedObject("shared/keep.dump", 10, 90);
    seedObject("old.dump", 10, 90);

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.prefix).toBe("CHANGE_ME");
    expect(res.deleted).toEqual(["CHANGE_ME/old.dump"]);
    expect(fake.objects.has("shared/keep.dump")).toBe(true);
    expect(fake.objects.has("old.dump")).toBe(true);
  });

  it("dry run lists candidates and deletes nothing", async () => {
    await saveConfig();
    seedObject("backups/a.dump", 100, 60);
    seedObject("backups/b.dump", 200, 45);
    seedObject("backups/fresh.dump", 300, 0.5);

    const res = await pruneRemoteBackups({ dryRun: true, olderThanDays: 30 }, CTX);
    expect(res.dryRun).toBe(true);
    expect(res.prefix).toBe("backups");
    expect(res.candidates.map((c) => c.key).sort()).toEqual(["backups/a.dump", "backups/b.dump"]);
    expect(res.deleted).toEqual([]);
    expect(fake.objects.size).toBe(3);
  });

  it("a real run deletes only in-prefix candidates, and audits the exact keys", async () => {
    await saveConfig();
    seedObject("backups/a.dump", 100, 60);
    seedObject("backups/b.dump", 200, 45);
    seedObject("backups/fresh.dump", 300, 0.5);
    seedObject("shared/keep.dump", 400, 900);
    seedObject("root.dump", 500, 900);

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.deleted.sort()).toEqual(["backups/a.dump", "backups/b.dump"]);
    expect(fake.objects.has("shared/keep.dump")).toBe(true);
    expect(fake.objects.has("root.dump")).toBe(true);
    expect(fake.objects.has("backups/fresh.dump")).toBe(true);

    const audit = await latestAudit("object_store.retention_prune");
    expect(audit!.afterJson).toContain("backups/a.dump");
    expect(audit!.afterJson).not.toContain(SECRET);
  });

  it("never deletes outside the prefix even when the endpoint lies in the listing", async () => {
    await saveConfig();
    seedObject("backups/a.dump", 100, 60);
    seedObject("other-team/production.dump", 900, 60);
    fake.ignorePrefixFilter(true); // the bucket answers with EVERY key regardless of prefix

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.deleted).toEqual(["backups/a.dump"]);
    expect(fake.objects.has("other-team/production.dump")).toBe(true);
  });

  it("never deletes an object with no timestamp", async () => {
    await saveConfig();
    seedObject("backups/a.dump", 100, 60);
    fake.omitLastModified(true);

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.candidates).toEqual([]);
    expect(res.deleted).toEqual([]);
    expect(fake.objects.has("backups/a.dump")).toBe(true);
  });

  it("caps deletions per run and says so", async () => {
    await saveConfig();
    for (let i = 0; i < 5; i++) seedObject(`backups/old${i}.dump`, 10, 60 + i);

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30, maxDeletes: 2 }, CTX);
    expect(res.deleted).toHaveLength(2);
    expect(res.refused).toMatch(/Only 2 of 5/);
    expect(fake.objects.size).toBe(3);
  });

  it("never prunes something younger than a day, whatever the config says", async () => {
    await saveConfig();
    seedObject("backups/minutes-old.dump", 10, 60 / DAY); // 60 seconds
    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 0 }, CTX);
    expect(res.deleted).toEqual([]);
    const audit = await latestAudit("object_store.retention_prune");
    expect(audit!.afterJson).toContain('"effectiveFloorApplied":true');
  });

  it("refuses everything when the listing fails", async () => {
    await saveConfig();
    seedObject("backups/a.dump", 100, 60);
    fake.failEvery(500, "InternalError", "boom");

    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.refused).toMatch(/listing failed.*Nothing was deleted/i);
    expect(res.deleted).toEqual([]);
    expect(fake.objects.has("backups/a.dump")).toBe(true);
  });

  it("refuses while the destination is disabled", async () => {
    await saveConfig({ enabled: false, prefix: "backups" });
    const res = await pruneRemoteBackups({ dryRun: false, olderThanDays: 30 }, CTX);
    expect(res.refused).toMatch(/not enabled/i);
    expect(fake.objects.size).toBe(0);
  });

  it("uses the configured age when the caller does not override it", async () => {
    await saveConfig({ retentionDays: 20 });
    seedObject("backups/in25.dump", 10, 25);
    seedObject("backups/in15.dump", 10, 15);
    const res = await pruneRemoteBackups({ dryRun: true }, CTX);
    expect(res.candidates.map((c) => c.key)).toEqual(["backups/in25.dump"]);
  });
});

/* ───────────────────────── 5. connection test behaviours ──────────────────── */

describe("connection test", () => {
  it("proves WRITABILITY, not just reachability", async () => {
    await saveConfig();
    const res = await testObjectStoreConnection(CTX);
    expect(res.ok).toBe(true);
    expect(res.writable).toBe(true);
    expect(res.status).toBe("ok");
    expect(res.tls).toBe(false);
    expect(res.message).toMatch(/PLAINTEXT/);
    // The probe is deleted, whatever happened.
    expect([...fake.objects.keys()].filter((k) => k.includes("rackmap-connection-test"))).toEqual([]);
    const row = await configRow();
    expect(row!.lastVerifyWritable).toBe(true);
    expect(row!.lastVerifyStatus).toBe("ok");
  });

  it("says NOT_WRITABLE when PutObject is denied", async () => {
    await saveConfig();
    // List/read allowed, every write refused: exactly the shape of a read-only key.
    fake.denyWrites(true);
    const res = await testObjectStoreConnection(CTX);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("NOT_WRITABLE");
    expect(res.writable).toBe(false);
    expect(res.message).toMatch(/s3:PutObject/);
    const row = await configRow();
    expect(row!.lastVerifyWritable).toBe(false);
  });

  it("reports a blocked endpoint without leaking it", async () => {
    await saveConfig();
    // http is allowed here so the ADDRESS rule is the one that refuses, and the
    // message must name the switch that would allow it.
    setOutboundPolicyForTests({ allowPrivate: false, allowHttp: true, allowlist: [] });
    const res = await testObjectStoreConnection(CTX);
    expect(res.status).toBe("blocked");
    expect(res.code).toBe("OUTBOUND_BLOCKED");
    expect(res.writable).toBeNull();
    expect(res.message).toContain("OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE");
    expect(res.message).not.toContain(SECRET);
  });

  it("flags a prefix retention would refuse", async () => {
    await saveConfig({ prefix: "backups" });
    await prisma.objectStoreConfig.update({ where: { id: OBJECT_STORE_CONFIG_ID }, data: { prefix: "" } });
    const res = await testObjectStoreConnection(CTX);
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/WARNING/);
  });

  it("does not pretend a local directory is a connection", async () => {
    await saveConfig({ enabled: false });
    const res = await testObjectStoreConnection(CTX);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("NOT_CONFIGURED");
    expect(res.writable).toBeNull();
  });

  it("reports VAULT_LOCKED rather than 'no secret' when the blob cannot be read", async () => {
    await saveConfig({ secretAccessKey: "abcdefgh12345678" });
    await prisma.objectStoreConfig.update({
      where: { id: OBJECT_STORE_CONFIG_ID },
      data: { secretAccessKeyEnc: "v2.bogus.bogus.bogus" },
    });
    const res = await testObjectStoreConnection(CTX);
    expect(res.ok).toBe(false);
    expect(res.code).toMatch(/VAULT_LOCKED|CREDENTIAL_UNDECRYPTABLE/);
  });
});

/* ─────────────────────────── 6. download / restore ────────────────────────── */

describe("restore download", () => {
  it("returns the bytes only for a RackMap dump name", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 2 * DAY));
    localDump(name, 1234);
    await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });

    const got = await downloadRemoteBackup(name);
    expect(got.bytes).toBe(1234);
    expect(got.key).toBe(`backups/${name}`);

    await expect(downloadRemoteBackup("../../etc/passwd")).rejects.toThrow(/Only a RackMap database dump/i);
    await expect(downloadRemoteBackup("somebody-elses-file.tar")).rejects.toThrow(/Only a RackMap database dump/i);
    expect(isRackmapDumpName(name)).toBe(true);
    expect(isRackmapDumpName("rackmap-2026.dump")).toBe(false);
  });

  it("refuses rather than truncating a dump above the download cap", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 2 * DAY));
    seedObject(`backups/${name}`, 5 * 1024 * 1024, 2);
    // Cap is 512 MB by default; tighten it the way a small install would.
    const prev = env.OBJECTSTORE_MAX_DOWNLOAD_MB;
    env.OBJECTSTORE_MAX_DOWNLOAD_MB = 1;
    try {
      await expect(downloadRemoteBackup(name)).rejects.toThrow();
    } finally {
      env.OBJECTSTORE_MAX_DOWNLOAD_MB = prev;
    }
  });

  it("errors (not a partial dump) for a key that is not in the bucket", async () => {
    await saveConfig();
    await expect(downloadRemoteBackup(dumpAt(new Date()))).rejects.toThrow(/No object stored at/i);
  });
});

/* ────────────────────────────── 7. the routes ─────────────────────────────── */

async function req(method: string, url: string, cookie?: string, body?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: res.status,
    headers: res.headers,
    text: () => res.text(),
    json: async () => (await res.json()) as any,
    arrayBuffer: () => res.arrayBuffer(),
  };
}

describe("object-store routes", () => {
  let adminCookie = "";
  let editorCookie = "";
  let viewerCookie = "";

  beforeAll(async () => {
    adminCookie = await loginAs(app, "admin");
    editorCookie = await loginAs(app, "editor");
    viewerCookie = await loginAs(app, "viewer");
  });

  it("needs a session", async () => {
    const res = await req("GET", "/api/v1/object-store/config");
    expect(res.status).toBe(401);
  });

  it("viewer can see nothing at all", async () => {
    const res = await req("GET", "/api/v1/object-store/config", viewerCookie);
    expect(res.status).toBe(403);
    const list = await req("GET", "/api/v1/object-store/backups", viewerCookie);
    expect(list.status).toBe(403);
    const prune = await req("POST", "/api/v1/object-store/retention", viewerCookie, { dryRun: true });
    expect(prune.status).toBe(403);
  });

  it("editor can read and test, but cannot change the destination or delete", async () => {
    const res = await req("GET", "/api/v1/object-store/config", editorCookie);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toHaveProperty("hasSecret");

    // An editor may not repoint the bucket: that is the exfiltration vector.
    const put = await req("PUT", "/api/v1/object-store/config", editorCookie, {
      enabled: true,
      endpoint: fake.endpoint,
      region: "us-east-1",
      bucket: "attacker-bucket",
      accessKeyId: "AKIAEXAMPLEKEY12",
      secretAccessKey: "attackersecret123",
    });
    expect(put.status).toBe(403);
    expect(await configRow()).toBeNull();

    const real = await req("POST", "/api/v1/object-store/retention", editorCookie, { dryRun: false });
    expect(real.status).toBe(403);
  });

  it("admin saves config, tests it, and it is all audited without the secret", async () => {
    const put = await req("PUT", "/api/v1/object-store/config", adminCookie, {
      enabled: true,
      endpoint: fake.endpoint,
      region: fake.region,
      bucket: fake.bucket,
      pathStyle: true,
      prefix: "backups",
      accessKeyId: fake.accessKeyId,
      secretAccessKey: SECRET,
      retentionDays: 30,
    });
    expect(put.status).toBe(200);
    const putBody = await put.text();
    expect(putBody).not.toContain(SECRET);

    const get = await req("GET", "/api/v1/object-store/config", adminCookie);
    const getBody = await get.text();
    expect(getBody).not.toContain(SECRET);
    expect(JSON.parse(getBody).hasSecret).toBe(true);

    const test = await req("POST", "/api/v1/object-store/test", adminCookie);
    expect(test.status).toBe(200);
    const testBody = await test.text();
    expect(testBody).not.toContain(SECRET);
    expect(JSON.parse(testBody)).toMatchObject({ ok: true, writable: true });

    const last = await latestAudit("object_store.test");
    expect(last!.afterJson).not.toContain(SECRET);

    const summary = await req("GET", "/api/v1/object-store/summary", adminCookie);
    expect(summary.status).toBe(200);
    expect(await summary.json()).toMatchObject({ configured: true, enabled: true, storeKind: "s3" });

    const copies = await req("GET", "/api/v1/object-store/copies", adminCookie);
    expect(copies.status).toBe(200);
    expect(Array.isArray(await copies.json())).toBe(true);
  });

  it("ships on demand and lists the bucket", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 2 * DAY));
    localDump(name, 640);

    const ship = await req("POST", "/api/v1/object-store/ship", adminCookie);
    expect(ship.status).toBe(200);
    expect(await ship.json()).toMatchObject({ attempted: 1, verified: 1 });

    const list = await req("GET", "/api/v1/object-store/backups", adminCookie);
    expect(list.status).toBe(200);
    const body = (await list.json()) as Array<{ fileName: string; copy: { status: string } | null }>;
    expect(body.find((r) => r.fileName === name)?.copy?.status).toBe("verified");

    const bad = await req("GET", "/api/v1/object-store/backups/not-a-dump.tar", adminCookie);
    expect(bad.status).toBe(400);
    const audit = await latestAudit("object_store.backup_download");
    expect(audit!.afterJson).toContain("not-a-dump.tar");
  });

  it("serves a dump as an attachment, audited, and never another object", async () => {
    await saveConfig();
    const name = dumpAt(new Date(Date.now() - 3 * DAY));
    localDump(name, 700);
    await shipLocalBackups({ ctx: CTX, onlyFiles: [name] });
    seedObject("backups/secret-others.dump", 10, 1);

    const res = await req("GET", `/api/v1/object-store/backups/${name}`, adminCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`filename="${name}"`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.arrayBuffer()).byteLength).toBe(700);

    const ok = await latestAudit("object_store.backup_download");
    expect(ok!.afterJson).toContain('"ok":true');

    const nope = await req("GET", "/api/v1/object-store/backups/secret-others.dump", adminCookie);
    expect(nope.status).toBe(400);
  });

  it("retention needs prune to delete and read for a dry run", async () => {
    await saveConfig();
    seedObject("backups/old.dump", 100, 60);

    const dry = await req("POST", "/api/v1/object-store/retention", adminCookie, { dryRun: true, olderThanDays: 30 });
    expect(dry.status).toBe(200);
    expect((await dry.json()).deleted).toEqual([]);
    expect(fake.objects.size).toBe(1);

    const real = await req("POST", "/api/v1/object-store/retention", adminCookie, { dryRun: false, olderThanDays: 30 });
    expect(real.status).toBe(200);
    expect((await real.json()).deleted).toEqual(["backups/old.dump"]);
    expect(fake.objects.size).toBe(0);

    // The route's own default is a dry run, so a missing field cannot delete.
    await seedObject("backups/old2.dump", 100, 60);
    const implicit = await req("POST", "/api/v1/object-store/retention", editorCookie, { olderThanDays: 30 });
    expect(implicit.status).toBe(200);
    expect(fake.objects.has("backups/old2.dump")).toBe(true);
  });

  it("answers honestly when no destination is configured (skip, not a green tick)", async () => {
    const ship = await req("POST", "/api/v1/object-store/ship", adminCookie);
    expect(ship.status).toBe(200); // skipping IS the honest answer, not an error
    expect(await ship.json()).toMatchObject({ attempted: 0, verified: 0 });

    const list = await req("GET", "/api/v1/object-store/backups", adminCookie);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([]);
  });
});
