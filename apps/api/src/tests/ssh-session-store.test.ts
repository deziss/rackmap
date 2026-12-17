import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  buildSlug,
  createSessionRow,
  startRecording,
  recordCommand,
  sealOrphanedRecordings,
  listSessions,
  getSessionDetail,
  searchCommands,
  resolveCastPathAsync,
  readCast,
  recordingPaths,
  purgeRecording,
  pruneRecordings,
  retentionConfig,
  resetRecordingDirCache,
  recordingDir,
  type SessionRecorder,
} from "../services/ssh-session.service.js";
import { parseAsciicast } from "../lib/asciicast.js";

/**
 * Session recording: storage, retrieval, scoping and retention.
 *
 * The headline test here is the slug contract. `createSessionRow` writes a slug to
 * the database and `startRecording` independently derives the on-disk filename;
 * they are two calls to the same function, so a slug that is anything other than a
 * pure function of the session id makes the row and the files disagree. The
 * consequence is not cosmetic — recordingPaths()/purge/prune rebuild the name from
 * the STORED slug, so a divergence means a recording can never be deleted while the
 * database reports it deleted. That bug was present and is pinned below.
 */

let dir = "";
let serverId = 0;
let alice = "";
let bob = "";

const castPath = (slug: string) => path.join(dir, `${slug}.cast`);
const indexPath = (slug: string) => path.join(dir, `${slug}.index.json`);

beforeAll(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rm-rec-store-"));
  process.env.SSH_RECORDING_DIR = dir;
  process.env.SSH_RECORDING_ENABLED = "true";
  resetRecordingDirCache();

  const a = await prisma.user.findUnique({ where: { email: "editor@inventory.local" } });
  const b = await prisma.user.findUnique({ where: { email: "viewer@inventory.local" } });
  if (!a || !b) throw new Error("fixture users missing");
  alice = a.id;
  bob = b.id;
  const server = await prisma.server.create({
    data: { hostname: "rec-store-host", ip: "10.98.0.5", username: "root" },
  });
  serverId = server.id;
});

beforeEach(async () => {
  await prisma.sshSessionCommand.deleteMany();
  await prisma.sshSessionRecord.deleteMany();
  resetRecordingDirCache();
});

afterEach(async () => {
  for (const f of await fsp.readdir(dir)) {
    await fsp.rm(path.join(dir, f), { force: true });
  }
});

afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
  resetRecordingDirCache();
});

/** Insert a row and open a recorder the way ws/ssh.ws.ts does. */
async function openSession(opts: { actorId?: string; actorEmail?: string; authBasis?: string } = {}) {
  const input = {
    serverId,
    hostname: "rec-store-host",
    targetHost: "10.98.0.5",
    targetUser: "root",
    actorId: opts.actorId ?? alice,
    actorEmail: opts.actorEmail ?? "editor@inventory.local",
    serverUsername: "root",
    actorRole: "editor",
    authBasis: opts.authBasis ?? "request:7",
    accessRequestId: null,
    ip: "203.0.113.7",
    cols: 100,
    rows: 30,
    idleTimeoutMs: 300_000,
    maxSessionMs: 3_600_000,
  };
  const id = await createSessionRow(input);
  const recorder = startRecording({ sessionId: id, ...input });
  return { id, recorder };
}

describe("slug contract: one source of truth", () => {
  it("buildSlug is a pure function of (sessionId, serverId)", () => {
    expect(buildSlug({ sessionId: 42, serverId: 3 })).toBe(buildSlug({ sessionId: 42, serverId: 3 }));
    expect(buildSlug({ sessionId: 42, serverId: 3 })).toBe("s42-3");
    expect(buildSlug({ sessionId: 42, serverId: null })).toBe("s42-0");
    // Two calls at different moments in time must agree, or files and rows diverge.
    const first = buildSlug({ sessionId: 9, serverId: 1 });
    const later = buildSlug({ sessionId: 9, serverId: 1 });
    expect(first).toBe(later);
  });

  it("the row's slug is exactly the name of the file that gets written", async () => {
    const { id, recorder } = await openSession();
    expect(recorder).not.toBeNull();
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });

    // This single equality is what retention and purge depend on.
    expect(row.slug).toBe(recorder!.slug);
    expect(fs.existsSync(castPath(row.slug))).toBe(true);

    recorder!.output("hello\r\n");
    await recorder!.finish("closed");

    // And the sidecar index must be findable from the stored slug too.
    expect(fs.existsSync(indexPath(row.slug))).toBe(true);
  });

  it("purge actually removes the file, not just the row", async () => {
    const { id, recorder } = await openSession();
    recorder!.output("ls\r\n");
    await recorder!.finish("closed");
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    const cast = castPath(row.slug);
    expect(fs.existsSync(cast)).toBe(true);

    const result = await purgeRecording(id, { actorId: alice, actorEmail: "editor@inventory.local" });
    expect(result.deleted).toBe(true);
    expect(result.bytesFreed).toBeGreaterThan(0);
    // Before the slug fix this stayed on disk forever.
    expect(fs.existsSync(cast)).toBe(false);
    expect(fs.existsSync(indexPath(row.slug))).toBe(false);
    const after = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    expect(after.status).toBe("deleted");
    expect(after.fileName).toBeNull();
  });

  it("retention removes files for expired sessions", async () => {
    const { id, recorder } = await openSession();
    recorder!.output("uptime\r\n");
    await recorder!.finish("closed");
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    const cast = castPath(row.slug);
    expect(fs.existsSync(cast)).toBe(true);

    // Backdate past a 0-day retention window.
    await prisma.sshSessionRecord.update({
      where: { id },
      data: { startedAt: new Date(Date.now() - 400 * 86_400_000) },
    });

    const result = await pruneRecordings(new Date(), { enabled: true, retentionDays: 1, maxBytes: 1_048_576 });
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(cast)).toBe(false);
  });

  it("dry-run retention reports but does not delete", async () => {
    const { id, recorder } = await openSession();
    await recorder!.finish("closed");
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    await prisma.sshSessionRecord.update({ where: { id }, data: { startedAt: new Date(Date.now() - 400 * 86_400_000) } });

    const result = await pruneRecordings(new Date(), { enabled: true, retentionDays: 1, maxBytes: 1_048_576 }, undefined, { dryRun: true });
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(castPath(row.slug))).toBe(true);
  });
});

describe("capture fidelity", () => {
  it("output, input, resize and notes all land in a valid v1.1 file", async () => {
    const { id, recorder } = await openSession();
    recorder!.output("root@host:~# ");
    recorder!.input("id\r");
    recorder!.resize(120, 40);
    recorder!.output("uid=0(root)\r\n");
    recorder!.note("blocked: rm -rf /");
    await recorder!.finish("closed");

    const text = (await readCast(id))!;
    const parsed = parseAsciicast(text);
    expect(parsed.header.width).toBe(100);
    expect(parsed.header.height).toBe(30);
    expect(parsed.truncated).toBe(false);
    expect(parsed.events.map((e) => e.type)).toEqual(["o", "i", "r", "o", "m"]);
    // Timestamps cumulative and non-decreasing, so a replay is paced correctly.
    for (let i = 1; i < parsed.events.length; i += 1) {
      expect(parsed.events[i]!.at).toBeGreaterThanOrEqual(parsed.events[i - 1]!.at);
    }
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("closed");
    expect(row.fileName).toBe(`${row.slug}.cast`);
    expect(row.outputBytes).toBeGreaterThan(0);
    expect(row.inputBytes).toBeGreaterThan(0);
    expect(row.fileSizeBytes).toBe(fs.statSync(castPath(row.slug)).size);
  });

  it("writes the header once at open, so the file stays append-only evidence", async () => {
    const { id, recorder } = await openSession();
    const row0 = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    expect(row0.status).toBe("recording");
    const firstLine = fs.readFileSync(castPath(row0.slug), "utf8").split("\n")[0] ?? "";
    expect(JSON.parse(firstLine).version).toBe(1);
    // Facts learned at close go in the row/index, NOT back into the cast header.
    recorder!.output("x");
    await recorder!.finish("closed");
    const nowFirst = fs.readFileSync(castPath(row0.slug), "utf8").split("\n")[0];
    expect(nowFirst).toBe(firstLine);
  });

  it("finish() is idempotent and serialised (cleanup races the max-duration timer)", async () => {
    const { recorder } = await openSession();
    recorder!.output("data");
    await Promise.all([recorder!.finish("closed"), recorder!.finish("max session duration"), recorder!.finish("idle timeout")]);
    // One header, and the file is closed exactly once (no double-close throw).
    const row = await prisma.sshSessionRecord.findFirstOrThrow({ where: { status: "closed" }, orderBy: { id: "desc" } });
    const text = fs.readFileSync(castPath(row.slug), "utf8");
    expect(text.split("\n").filter((l) => l.includes('"version"'))).toHaveLength(1);
  });

  it("keeps working after finish() rather than writing to a closed fd", async () => {
    const { recorder } = await openSession();
    await recorder!.finish("closed");
    expect(() => {
      recorder!.output("late output");
      recorder!.input("late input");
      recorder!.note("late note");
    }).not.toThrow();
  });

  it("stops at the byte cap and records that it truncated", async () => {
    // The cap is read from the parsed env object (validated once at boot), so that
    // is what has to change here — not process.env.
    const saved = env.SSH_RECORDING_MAX_BYTES;
    env.SSH_RECORDING_MAX_BYTES = 2048;
    try {
      const { id, recorder } = await openSession();
      // A stray `yes` must not fill the volume.
      for (let i = 0; i < 400; i += 1) recorder!.output("y".repeat(200) + "\r\n");
      await recorder!.finish("closed");
      const size = fs.statSync(castPath((await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } })).slug)).size;
      expect(size).toBeLessThan(8192);
      const parsed = parseAsciicast((await readCast(id))!);
      expect(parsed.events.some((e) => e.type === "m" && /truncated/.test(e.data))).toBe(true);
    } finally {
      env.SSH_RECORDING_MAX_BYTES = saved;
    }
  });

  it("a recording failure returns null instead of throwing (a terminal must still open)", () => {
    const saved = process.env.SSH_RECORDING_DIR;
    const bogus = path.join(os.tmpdir(), "rm-rec-impossible-" + process.pid, "a", "b", "c");
    // Point at an uncreatable path by making the parent a regular file.
    const blocker = path.join(os.tmpdir(), `rm-rec-blocker-${process.pid}`);
    fs.writeFileSync(blocker, "not a directory");
    process.env.SSH_RECORDING_DIR = blocker;
    resetRecordingDirCache();
    try {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const recorder = startRecording({
        sessionId: 999_999,
        serverId: null,
        authBasis: "role:admin",
        cols: 80,
        rows: 24,
      });
      expect(recorder).toBeNull();
      errSpy.mockRestore();
    } finally {
      process.env.SSH_RECORDING_DIR = saved;
      resetRecordingDirCache();
      fs.rmSync(blocker, { force: true });
    }
  });
});

describe("command index", () => {
  it("records a line with its rule outcome and counts commands and blocks", async () => {
    const { id, recorder } = await openSession();
    await recordCommand({ sessionId: id, offsetSec: 1, line: "ls", action: "allow", ruleAction: null, actorId: alice, serverId });
    await recordCommand({ sessionId: id, offsetSec: 2, line: "rm -rf /", action: "block", matchedRuleIds: "1,4", ruleAction: "block", actorId: alice, serverId });
    await recorder!.finish("closed");

    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    expect(row.commandCount).toBe(2);
    expect(row.blockedCount).toBe(1);

    const detail = await getSessionDetail(id, { actorId: alice, isAdmin: false });
    expect(detail!.commands.map((c) => c.action)).toEqual(["allow", "block"]);
    expect(detail!.commands[1]!.matchedRuleIds).toEqual(["1", "4"]);
  });

  it("rejects a command row for a session that does not exist", async () => {
    await expect(
      recordCommand({ sessionId: 98_765_432, offsetSec: 0, line: "x", action: "allow" }),
    ).rejects.toThrow();
  });

  it("truncates an absurd command line rather than bloating the row", async () => {
    const { id, recorder } = await openSession();
    await recordCommand({ sessionId: id, offsetSec: 0, line: "a".repeat(50_000), action: "allow" });
    await recorder!.finish("closed");
    const cmd = await prisma.sshSessionCommand.findFirstOrThrow({ where: { sessionId: id } });
    expect(cmd.line.length).toBeLessThanOrEqual(8000);
  });
});

describe("scoping: a recording is a video of someone's root shell", () => {
  it("a non-admin only ever sees their own sessions", async () => {
    const mine = await openSession({ actorId: alice, actorEmail: "editor@inventory.local" });
    const theirs = await openSession({ actorId: bob, actorEmail: "viewer@inventory.local" });
    await mine.recorder!.finish("closed");
    await theirs.recorder!.finish("closed");

    const asAlice = await listSessions({ actorId: alice, isAdmin: false });
    expect(asAlice.items.map((s) => s.id)).toContain(mine.id);
    expect(asAlice.items.map((s) => s.id)).not.toContain(theirs.id);

    const asAdmin = await listSessions({ actorId: alice, isAdmin: true });
    expect(asAdmin.items.map((s) => s.id)).toContain(theirs.id);
  });

  it("a non-admin cannot open someone else's session detail", async () => {
    const { id, recorder } = await openSession({ actorId: bob, actorEmail: "viewer@inventory.local" });
    await recorder!.finish("closed");
    expect(await getSessionDetail(id, { actorId: alice, isAdmin: false })).toBeNull();
    expect((await getSessionDetail(id, { actorId: bob, isAdmin: false }))!.id).toBe(id);
    expect((await getSessionDetail(id, { actorId: alice, isAdmin: true }))!.id).toBe(id);
  });

  it("search cannot be widened by passing a serverId", async () => {
    const mine = await openSession({ actorId: alice });
    const theirs = await openSession({ actorId: bob });
    await recordCommand({ sessionId: mine.id, offsetSec: 0, line: "tcpdump -i eth0", action: "allow", actorId: alice, serverId });
    await recordCommand({ sessionId: theirs.id, offsetSec: 0, line: "tcpdump -i bond0", action: "allow", actorId: bob, serverId });
    await mine.recorder!.finish("closed");
    await theirs.recorder!.finish("closed");

    const asAlice = await searchCommands({ q: "tcpdump", actorId: alice, isAdmin: false, serverId });
    expect(asAlice.items.length).toBe(1);
    expect(asAlice.items[0]!.line).toBe("tcpdump -i eth0");

    const asAdmin = await searchCommands({ q: "tcpdump", actorId: alice, isAdmin: true, serverId });
    expect(asAdmin.items.length).toBe(2);
  });

  it("filters search by allow/block/bypass", async () => {
    const { id, recorder } = await openSession();
    await recordCommand({ sessionId: id, offsetSec: 0, line: "rm -rf /", action: "block", actorId: alice, serverId });
    await recordCommand({ sessionId: id, offsetSec: 1, line: "uptime", action: "allow", actorId: alice, serverId });
    await recorder!.finish("closed");
    const blocked = await searchCommands({ actorId: alice, isAdmin: false, action: "block" });
    expect(blocked.items.every((i) => i.action === "block")).toBe(true);
    expect(blocked.items.length).toBeGreaterThanOrEqual(1);
  });
});

describe("orphan and active-session accounting", () => {
  it("seals rows whose writer died, so the UI stops calling them live", async () => {
    const id = await createSessionRow({
      serverId, hostname: "h", authBasis: "role:admin", cols: 80, rows: 24, actorId: alice,
    });
    await prisma.sshSessionRecord.update({ where: { id }, data: { startedAt: new Date(Date.now() - 8 * 3600_000) } });

    expect(await sealOrphanedRecordings(6 * 3600_000)).toBe(1);
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("closed");
    expect(row.endReason).toMatch(/orphaned/);
  });

  it("leaves a genuinely live session alone", async () => {
    const id = await createSessionRow({ serverId, hostname: "h", authBasis: "role:admin", cols: 80, rows: 24, actorId: alice });
    expect(await sealOrphanedRecordings(6 * 3600_000)).toBe(0);
    expect((await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } })).status).toBe("recording");
  });
});

describe("path safety on the read path", () => {
  it("a stored fileName containing traversal is neutralised, not followed", async () => {
    const id = await createSessionRow({ serverId, hostname: "h", authBasis: "role:admin", cols: 80, rows: 24, actorId: alice });
    const secret = path.join(dir, "..", "escaped.cast");
    fs.writeFileSync(secret, "SHOULD NOT BE READABLE VIA THE API");
    try {
      await prisma.sshSessionRecord.update({
        where: { id },
        data: { fileName: "../../../../etc/escaped.cast", status: "closed" },
      });
      const resolved = await resolveCastPathAsync(id);
      // Either nothing resolves, or what resolves is inside the recording dir.
      if (resolved) {
        expect(path.resolve(resolved.path).startsWith(path.resolve(dir))).toBe(true);
      }
      // Nothing may be served from outside the recording directory; null is the
      // correct answer when the sanitised name matches no file.
      expect(await readCast(id)).toBeNull();
      expect(recordingPaths(dir, "s1-1", "../../escape.cast").every((p) => p.startsWith(path.resolve(dir)))).toBe(true);
    } finally {
      await fsp.rm(secret, { force: true });
    }
  });

  it("a slug or fileName cannot escape the recording directory", () => {
    // safeFileStem removes the separators, so these collapse to inert names inside
    // the directory rather than resolving outside it; resolveUnder is the backstop.
    for (const bad of ["../../etc/passwd", path.join(dir, "..", "..", "outside.cast"), "..", "....//x"]) {
      for (const p of recordingPaths(dir, bad, bad)) {
        expect(path.resolve(p).startsWith(path.resolve(dir) + path.sep)).toBe(true);
      }
    }
  });

  it("returns null (not an exception) for a recording whose file is gone", async () => {
    const { id, recorder } = await openSession();
    await recorder!.finish("closed");
    const row = await prisma.sshSessionRecord.findUniqueOrThrow({ where: { id } });
    await fsp.rm(castPath(row.slug), { force: true });
    expect(await readCast(id)).toBeNull();
    expect(await resolveCastPathAsync(id)).toBeNull();
    // Detail still renders — the command index is the searchable record.
    const detail = await getSessionDetail(id, { actorId: alice, isAdmin: false });
    expect(detail).not.toBeNull();
    expect(detail!.transcript).toBe("");
  });
});

describe("storage directory", () => {
  it("honours an explicitly configured directory outside the checkout", () => {
    expect(recordingDir()).toBe(path.resolve(dir));
  });

  it("refuses a directory inside the working directory", () => {
    const errLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    const saved = process.env.SSH_RECORDING_DIR;
    process.env.SSH_RECORDING_DIR = path.join(process.cwd(), "scratch-recordings");
    resetRecordingDirCache();
    try {
      const resolved = recordingDir();
      expect(resolved.startsWith(process.cwd())).toBe(false);
      expect(errLog.mock.calls.length).toBeGreaterThan(0);
      expect(fs.statSync(resolved).mode & 0o777).toBe(0o700);
    } finally {
      process.env.SSH_RECORDING_DIR = saved;
      resetRecordingDirCache();
      errLog.mockRestore();
    }
  });

  it("reports the retention config the sweep will use", () => {
    const cfg = retentionConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.retentionDays).toBeGreaterThanOrEqual(0);
    expect(cfg.maxBytes).toBeGreaterThan(0);
  });
});
