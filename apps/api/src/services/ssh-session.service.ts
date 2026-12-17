import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { ensurePrivateDir, isSameOrInside, resolveUnder, safeFileStem } from "../lib/safe-storage-dir.js";
import { buildHeader, encodeEvent, encodeHeader, encodeResize, parseAsciicast, renderTextTranscript, type AsciicastHeader } from "../lib/asciicast.js";
import { withJobLock } from "./job-lock.service.js";
import { writeAudit } from "../lib/audit.js";
import type { AuditCtx } from "../lib/audit.js";

/**
 * Recording of the browser SSH terminal, in asciicast v1.1.
 *
 * Why the server does the capture: `ws/ssh.ws.ts` already relays every byte in
 * both directions. Recording there costs nothing new and cannot be bypassed,
 * disabled per-browser, or "forgotten" by a client — which is the whole point of
 * a session record that anyone is expected to trust. The alternative (recording
 * in the web terminal) would mean the person being recorded decides whether they
 * are recorded.
 *
 * What is stored, and why each piece matters to an investigator:
 *   - who connected (user id, email, role *at the time*), from where (ip)
 *   - which host, as the inventory saw it then (hostname/ip/user snapshot, so the
 *     record survives the server being deleted from inventory)
 *   - **which approval authorised it** (`authBasis`: `request:N`, `grant:N`, or
 *     `role:admin`) — without this a recording cannot be turned into "should this
 *     person have been on that box at all?"
 *   - start/end/end reason, the terminal geometry over time
 *   - the exact command lines submitted, with the filter verdict per line
 *
 * Sensitivity is treated like a credential store, because that is what it is: a
 * recording contains passwords typed at a `sudo` prompt and the contents of
 * production files. Hence 0700 directory, 0600 files, filenames that cannot
 * escape the directory, reads behind `sshSession.read` with an audit row per
 * read, and a retention rule (see `pruneRecordings`) — evidence kept forever is
 * a liability, not a feature.
 */

const FLUSH_EVENTS = () => Math.max(1, env.SSH_RECORDING_FLUSH_EVENTS);

export class RecordingError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "RecordingError";
  }
}

// ── storage layout ──────────────────────────────────────────────────────────

const RECORDING_DIR_NAME = "rackmap-ssh-recordings";

let cachedDir: string | null = null;

/**
 * Where recordings live.
 *
 * `SSH_RECORDING_DIR` if set, else `$BACKUP_DIR/ssh-recordings` so recordings ride
 * on the backup volume an operator already has, else the OS temp directory. In all
 * three cases a path that lands inside the application directory is refused in
 * favour of the temp directory: a `.cast` containing production secrets is exactly
 * the file `git add -A` must never pick up.
 */
export function recordingDir(): string {
  if (cachedDir) return cachedDir;
  const cwd = process.cwd();
  const configured = (process.env.SSH_RECORDING_DIR ?? "").trim();
  if (configured) {
    const abs = path.resolve(configured);
    if (!isSameOrInside(cwd, abs)) {
      cachedDir = ensurePrivateDir(abs);
      return cachedDir;
    }
    console.warn(
      `[recording] SSH_RECORDING_DIR="${configured}" is inside the application directory (${cwd}); ` +
        "writing recordings to the OS temp directory instead. Recordings contain everything typed on a " +
        "production host and must not be inside a git checkout.",
    );
  } else if ((env.BACKUP_DIR ?? "").trim()) {
    const backupRoot = (env.BACKUP_DIR ?? "").trim();
    const abs = path.resolve(backupRoot, "ssh-recordings");
    if (!isSameOrInside(cwd, abs)) {
      cachedDir = ensurePrivateDir(abs);
      return cachedDir;
    }
    console.warn(`[recording] BACKUP_DIR resolves inside the application directory (${abs}); using the OS temp directory instead.`);
  }
  cachedDir = ensurePrivateDir(path.join(os.tmpdir(), RECORDING_DIR_NAME));
  return cachedDir;
}

/** Test hook. */
export function resetRecordingDirCache(): void {
  cachedDir = null;
}

/**
 * The ONE definition of a recording's name: `s<sessionId>-<serverId>`.
 *
 * It must stay a pure function of the session id. `createSessionRow` writes this
 * value into the row, and `startRecording` derives the `.cast` and `.index.json`
 * filenames from it independently — so anything non-deterministic here (a
 * timestamp, a random suffix) makes the row and the files disagree. That is not
 * cosmetic: `recordingPaths()`, retention and purge all rebuild the name from the
 * stored slug, so a divergent slug leaves every recording un-deletable and its
 * index unreadable while the database happily reports it as purged.
 *
 * Uniqueness comes from the primary key, which is why no nonce is needed. The
 * result is still pushed through `safeFileStem` so nothing but [A-Za-z0-9._-] can
 * ever reach a path join.
 */
export function buildSlug(input: { sessionId: number; serverId?: number | null }): string {
  const server = input.serverId ?? 0;
  return safeFileStem(`s${input.sessionId}-${server}`, 100);
}

// ── open / write / close ────────────────────────────────────────────────────

export interface StartRecordingInput {
  sessionId: number;
  serverId: number | null;
  hostname?: string | null;
  targetHost?: string | null;
  targetUser?: string | null;
  actorId?: string | null;
  actorEmail?: string | null;
  serverUsername?: string | null;
  actorRole?: string | null;
  authBasis: string;
  accessRequestId?: number | null;
  ip?: string | null;
  cols: number;
  rows: number;
  idleTimeoutMs?: number | null;
  maxSessionMs?: number | null;
}

export interface SessionRecorder {
  /** Terminal output (`o`) — the bytes the operator saw. */
  output(data: string): void;
  /** Keyboard input (`i`), recorded verbatim. */
  input(data: string): void;
  /** A geometry change, so the replay renders at the right size. */
  resize(cols: number, rows: number): void;
  /**
   * A note in the recording: a blocked command, a broken filter, a truncated
   * capture. Anything that changes how the replay should be read must be *in* the
   * replay, not only in the database.
   */
  note(text: string): void;
  readonly slug: string;
  readonly id: number;
  readonly startedAtMs: number;
  bytesWritten(): number;
  /** Flush and seal. Safe to call more than once; resolves when files are closed. */
  finish(reason: string): Promise<void>;
}

/**
 * Open a recording. Returns null when recording is off or the files could not be
 * created — the terminal must keep working when recording fails, exactly like an
 * audit-log write failure must not block the action; the failure is logged and
 * surfaced in the UI instead (a silently un-recorded session is what an operator
 * would want to know about, and a terminal that refuses to open helps nobody).
 */
export function startRecording(input: StartRecordingInput): SessionRecorder | null {
  if (!env.SSH_RECORDING_ENABLED) return null;
  const slug = buildSlug({ sessionId: input.sessionId, serverId: input.serverId });
  const startedAtMs = Date.now();
  const header = buildHeader({
    width: input.cols,
    height: input.rows,
    title: `${input.hostname ?? input.targetHost ?? "server"} — ${input.actorEmail ?? input.actorId ?? "unknown"} (${input.authBasis})`,
    idleTimeLimitMs: input.idleTimeoutMs,
    env: { TERM: "xterm-256color", SHELL: "/bin/bash" },
  });

  let fd: number;
  let fileName: string;
  try {
    const dir = recordingDir();
    fileName = `${slug}.cast`;
    const filePath = resolveUnder(dir, fileName);
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeSync(fd, encodeHeader(header));
  } catch (err) {
    console.error(`[recording] could not open recording for session ${input.sessionId}:`, err);
    return null;
  }

  return createRecorder({
    id: input.sessionId,
    slug,
    fileName,
    fd,
    header,
    startedAtMs,
    title: header.title,
    startedAtDate: new Date(startedAtMs),
  });
}

interface RecorderState {
  id: number;
  slug: string;
  fileName: string;
  fd: number;
  header: AsciicastHeader;
  startedAtMs: number;
  title: string;
  startedAtDate: Date;
}

/**
 * The writer. Events are buffered (a keystroke-sized `fs.write` per event would
 * make a paste expensive) and flushed on a timer, on note(), and at close. Every
 * buffer append is counted so `SSH_RECORDING_MAX_BYTES` can stop a runaway
 * `yes`/`cat /dev/urandom` from filling the volume — and when it does, the
 * recording says so in itself rather than silently ending.
 */
function createRecorder(state: RecorderState): SessionRecorder {
  const maxBytes = Math.max(1024, env.SSH_RECORDING_MAX_BYTES);
  const flushEvery = FLUSH_EVENTS();
  let buffer: string[] = [];
  let bufferedBytes = 0;
  let written = encodeHeader(state.header).length;
  let inputBytes = 0;
  let outputBytes = 0;
  let closed = false;
  let closing: Promise<void> | null = null;
  let truncateNoted = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  // Single-writer chain: `cleanup()` and the max-duration timer both call
  // finish(), and a paste can still be flushing when the socket dies. Writes and
  // the close therefore queue behind each other instead of racing on one fd.
  let queue: Promise<void> = Promise.resolve();

  const elapsedSec = () => (Date.now() - state.startedAtMs) / 1000;

  function enqueue(fn: () => void): Promise<void> {
    queue = queue.then(fn, fn);
    return queue;
  }

  function scheduleFlush(): void {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void enqueue(flushNow);
    }, 500);
    flushTimer.unref?.();
  }

  function flushNow(): void {
    if (closed || buffer.length === 0) return;
    const payload = buffer.join("");
    buffer = [];
    bufferedBytes = 0;
    try {
      fs.writeSync(state.fd, payload);
      written += Buffer.byteLength(payload);
    } catch (err) {
      console.error(`[recording] write failed for session ${state.id}:`, err);
      closed = true;
    }
  }

  function push(line: string, kind: "i" | "o" | "r" | "m"): void {
    if (closed) return;
    if (written + bufferedBytes + Buffer.byteLength(line) > maxBytes) {
      if (!truncateNoted) {
        truncateNoted = true;
        buffer.push(encodeEvent(elapsedSec(), "m", `recording truncated at ${maxBytes} bytes`));
        buffer.push(encodeEvent(elapsedSec(), "o", `\r\n*** recording truncated at ${maxBytes} bytes ***\r\n`));
        flushNow();
      }
      return;
    }
    buffer.push(line);
    bufferedBytes += Buffer.byteLength(line);
    if (kind === "i") inputBytes += line.length;
    if (kind === "o") outputBytes += line.length;
    if (buffer.length >= flushEvery || kind === "m") flushNow();
    else scheduleFlush();
  }

  function finish(reason: string): Promise<void> {
    if (closing) return closing;
    closing = (async () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      await enqueue(() => {
        if (closed) return;
        flushNow();
        closed = true;
        try {
          fs.closeSync(state.fd);
        } catch {
          /* already closed */
        }
      });
      await persistClose(reason);
    })();
    return closing;
  }

  async function persistClose(reason: string): Promise<void> {
    const endedAt = new Date();
    let sizeBytes: number | null = null;
    try {
      const dir = recordingDir();
      const castPath = resolveUnder(dir, state.fileName);
      sizeBytes = fs.statSync(castPath).size;
      if (sizeBytes > env.SSH_RECORDING_READ_LIMIT_BYTES) {
        console.warn(
          `[recording] session ${state.id} is larger than SSH_RECORDING_READ_LIMIT_BYTES (${sizeBytes}); reads will refuse it`,
        );
      }
      fs.writeFileSync(
        resolveUnder(dir, `${state.slug}.index.json`),
        JSON.stringify(
          {
            slug: state.slug,
            sessionId: state.id,
            cast: state.fileName,
            version: 1,
            title: state.title,
            startedAt: state.startedAtDate.toISOString(),
            endedAt: endedAt.toISOString(),
            durationSec: Math.round(((endedAt.getTime() - state.startedAtMs) / 1000) * 1000) / 1000,
            endReason: reason,
            width: state.header.width,
            height: state.header.height,
            inputBytes,
            outputBytes,
            sizeBytes,
            truncated: truncateNoted,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    } catch (err) {
      console.error(`[recording] could not write index for session ${state.id}:`, err);
    }
    try {
      await prisma.sshSessionRecord.update({
        where: { id: state.id },
        data: {
          status: "closed",
          endedAt,
          closedAt: endedAt,
          endReason: reason.slice(0, 200),
          fileName: state.fileName,
          fileSizeBytes: sizeBytes,
          inputBytes,
          outputBytes,
          headerJson: JSON.stringify(state.header),
        },
      });
    } catch (err) {
      console.error(`[recording] could not close session row ${state.id}:`, err);
    }
  }

  return {
    output(data) {
      if (!data) return;
      push(encodeEvent(elapsedSec(), "o", data), "o");
    },
    input(data) {
      if (!data) return;
      push(encodeEvent(elapsedSec(), "i", data), "i");
    },
    resize(cols, rows) {
      push(encodeResize(elapsedSec(), cols, rows), "r");
    },
    note(text) {
      push(encodeEvent(elapsedSec(), "m", text), "m");
    },
    slug: state.slug,
    id: state.id,
    startedAtMs: state.startedAtMs,
    bytesWritten: () => written + bufferedBytes,
    finish,
  };
}

// ── session rows ────────────────────────────────────────────────────────────

/**
 * `sessionId` is deliberately absent: the caller cannot know it before the row
 * exists. The recording file name embeds the row id, so the row is always inserted
 * first and its id handed to `startRecording` — a recording that exists only on
 * disk would be invisible to search, retention and the permission checks that gate
 * reads.
 */
export type CreateSessionRowInput = Omit<StartRecordingInput, "sessionId">;

/**
 * Insert the row first, then open the files: the `.cast` filename embeds the row
 * id, and a recording that exists only on disk is invisible to search, retention
 * and the permission checks that gate reads.
 */
export async function createSessionRow(input: CreateSessionRowInput): Promise<number> {
  const row = await prisma.sshSessionRecord.create({
    data: {
      slug: `pending-${Date.now()}-${randomBytes(4).toString("hex")}`,
      ...(input.serverId ? { serverId: input.serverId } : {}),
      hostname: input.hostname ?? null,
      targetHost: input.targetHost ?? null,
      targetUser: input.targetUser ?? null,
      actorId: input.actorId ?? null,
      actorEmail: input.actorEmail ?? null,
      serverUsername: input.serverUsername ?? null,
      actorRole: input.actorRole ?? null,
      authBasis: input.authBasis,
      accessRequestId: input.accessRequestId ?? null,
      ip: input.ip ?? null,
      cols: input.cols,
      rows: input.rows,
      width: input.cols,
      height: input.rows,
      idleTimeoutMs: input.idleTimeoutMs ?? null,
      maxSessionMs: input.maxSessionMs ?? null,
      status: "recording",
    },
  });
  // The slug is the filename, and the filename embeds the id — so set it once the
  // id exists rather than hoping a collision-safe name survives.
  const slug = buildSlug({ sessionId: row.id, serverId: input.serverId });
  if (slug !== row.slug) {
    await prisma.sshSessionRecord.update({ where: { id: row.id }, data: { slug } });
  }
  return row.id;
}

/** `recording` rows older than this had no live writer (crashed worker): seal them. */
export async function sealOrphanedRecordings(olderThanMs = 6 * 3600_000, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - olderThanMs);
  const stale = await prisma.sshSessionRecord.findMany({
    where: { status: "recording", startedAt: { lt: cutoff } },
    select: { id: true, endedAt: true },
    take: 500,
  });
  for (const row of stale) {
    await prisma.sshSessionRecord.update({
      where: { id: row.id },
      data: { status: "closed", endedAt: row.endedAt ?? cutoff, closedAt: cutoff, endReason: "orphaned (no writer at startup sweep)" },
    });
  }
  return stale.length;
}

// ── command lines ───────────────────────────────────────────────────────────

export async function recordCommand(input: {
  sessionId: number;
  offsetSec: number;
  line: string;
  action: "allow" | "block" | "bypass";
  matchedRuleIds?: string;
  ruleAction?: string | null;
  actorId?: string | null;
  serverId?: number | null;
}): Promise<void> {
  await prisma.sshSessionCommand.create({
    data: {
      sessionId: input.sessionId,
      offsetSec: Math.max(0, input.offsetSec),
      line: input.line.slice(0, 8000),
      action: input.action,
      matchedRuleIds: input.matchedRuleIds ?? "",
      ruleAction: input.ruleAction ?? null,
      actorId: input.actorId ?? null,
      serverId: input.serverId ?? null,
    },
  });
  await prisma.sshSessionRecord.update({
    where: { id: input.sessionId },
    data:
      input.action === "block"
        ? { commandCount: { increment: 1 }, blockedCount: { increment: 1 } }
        : { commandCount: { increment: 1 } },
  });
}

/** Fire-and-forget variant used from the hot path of a live terminal. */
export function recordCommandBestEffort(input: Parameters<typeof recordCommand>[0]): void {
  void recordCommand(input).catch((err) => console.error("[recording] command write failed:", err));
}

// ── reading back ────────────────────────────────────────────────────────────

export interface SessionDto {
  id: number;
  slug: string;
  serverId: number | null;
  hostname: string | null;
  targetHost: string | null;
  targetUser: string | null;
  actorId: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  serverUsername: string | null;
  authBasis: string | null;
  accessRequestId: number | null;
  status: string;
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  endReason: string | null;
  ip: string | null;
  width: number;
  height: number;
  commandCount: number;
  blockedCount: number;
  inputBytes: number;
  outputBytes: number;
  sizeBytes: number | null;
  hasRecording: boolean;
}

function toSessionDto(row: {
  id: number;
  slug: string;
  serverId: number | null;
  hostname: string | null;
  targetHost: string | null;
  targetUser: string | null;
  actorId: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  serverUsername: string | null;
  authBasis: string;
  accessRequestId: number | null;
  status: string;
  startedAt: Date;
  endedAt: Date | null;
  endReason: string | null;
  ip: string | null;
  width: number;
  height: number;
  commandCount: number;
  blockedCount: number;
  inputBytes: number;
  outputBytes: number;
  fileSizeBytes: number | null;
  fileName: string | null;
}): SessionDto {
  return {
    id: row.id,
    slug: row.slug,
    serverId: row.serverId,
    hostname: row.hostname,
    targetHost: row.targetHost,
    targetUser: row.targetUser,
    actorId: row.actorId,
    actorEmail: row.actorEmail,
    actorRole: row.actorRole,
    serverUsername: row.serverUsername,
    authBasis: row.authBasis === "role" ? "role:admin" : row.authBasis,
    accessRequestId: row.accessRequestId,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    durationSec: row.endedAt ? Math.round((row.endedAt.getTime() - row.startedAt.getTime()) / 100) / 10 : null,
    endReason: row.endReason,
    ip: row.ip,
    width: row.width,
    height: row.height,
    commandCount: row.commandCount,
    blockedCount: row.blockedCount,
    inputBytes: row.inputBytes,
    outputBytes: row.outputBytes,
    sizeBytes: row.fileSizeBytes,
    hasRecording: !!row.fileName && row.status !== "deleted",
  };
}

/**
 * List sessions. `actorId` scopes a non-admin to their own recordings — a
 * recording is a video of someone else's root shell, so that default is the
 * narrow one and the service (not the route) applies it.
 */
export async function listSessions(opts: {
  actorId: string;
  isAdmin: boolean;
  serverId?: number;
  userId?: string;
  authBasis?: string;
  status?: string;
  since?: Date;
  until?: Date;
  take?: number;
  cursor?: number;
}): Promise<{ items: SessionDto[]; nextCursor: number | null }> {
  const take = Math.min(Math.max(opts.take ?? 25, 1), 200);
  const scopedUser = opts.isAdmin ? opts.userId : opts.actorId;
  const rows = await prisma.sshSessionRecord.findMany({
    where: {
      status: opts.status && opts.status !== "all" ? opts.status : { not: "deleted" },
      ...(scopedUser ? { actorId: scopedUser } : {}),
      ...(opts.serverId ? { serverId: opts.serverId } : {}),
      ...(opts.authBasis ? { authBasis: opts.authBasis } : {}),
      ...(opts.since || opts.until
        ? { startedAt: { ...(opts.since ? { gte: opts.since } : {}), ...(opts.until ? { lte: opts.until } : {}) } }
        : {}),
      ...(opts.cursor ? { id: { lt: opts.cursor } } : {}),
    },
    orderBy: { id: "desc" },
    take: take + 1,
  });
  const items = rows.slice(0, take).map(toSessionDto);
  return { items, nextCursor: rows.length > take ? (items.at(-1)?.id ?? null) : null };
}

export interface SessionDetail extends SessionDto {
  commands: { offsetSec: number; line: string; action: string; ruleAction: string | null; matchedRuleIds: string[] }[];
  transcript: string;
  transcriptTruncated: boolean;
  events: number;
}

/**
 * Session detail with the command transcript (and, for search, the rendered
 * text). Reads the .cast from disk, so this is the function that needs
 * `sshSession.read` in front of it and an audit row after it.
 */
export async function getSessionDetail(id: number, opts: { actorId: string; isAdmin: boolean }): Promise<SessionDetail | null> {
  const row = await prisma.sshSessionRecord.findUnique({
    where: { id },
    include: { commands: { orderBy: { offsetSec: "asc" }, take: 2000 } },
  });
  if (!row || row.status === "deleted") return null;
  if (!opts.isAdmin && row.actorId !== opts.actorId) return null;

  const cast = await readCast(id);
  let transcript = "";
  let transcriptTruncated = true;
  let events = 0;
  if (cast) {
    try {
      const parsed = parseAsciicast(cast);
      events = parsed.events.length;
      const rendered = renderTextTranscript(parsed.events, { maxBytes: 1_000_000 });
      transcript = rendered.text;
      transcriptTruncated = rendered.truncated || parsed.truncated;
    } catch {
      transcript = "";
      transcriptTruncated = true;
    }
  }

  return {
    ...toSessionDto(row),
    commands: row.commands.map((c) => ({
      offsetSec: c.offsetSec,
      line: c.line,
      action: c.action,
      ruleAction: c.ruleAction,
      matchedRuleIds: c.matchedRuleIds ? c.matchedRuleIds.split(",").filter(Boolean) : [],
    })),
    transcript,
    transcriptTruncated,
    events,
  };
}

export async function resolveCastPathAsync(id: number): Promise<{ path: string; size: number; fileName: string } | null> {
  const row = await prisma.sshSessionRecord.findUnique({
    where: { id },
    select: { fileName: true, status: true, slug: true },
  });
  if (!row?.fileName || row.status === "deleted") return null;
  try {
    const dir = recordingDir();
    // Two guards, on purpose: the stored name is sanitised again (so a row written
    // by anything other than this module still cannot traverse), and resolveUnder
    // proves containment after the join.
    const safeName = `${safeFileStem(row.slug, 100)}.cast`;
    const storedName = safeFileStem(row.fileName, 120);
    const candidate = resolveUnder(dir, storedName.endsWith(".cast") ? storedName : safeName);
    if (!fs.existsSync(candidate)) {
      const fallback = resolveUnder(dir, safeName);
      if (!fs.existsSync(fallback)) return null;
      return { path: fallback, size: fs.statSync(fallback).size, fileName: row.fileName };
    }
    return { path: candidate, size: fs.statSync(candidate).size, fileName: row.fileName };
  } catch (err) {
    console.error(`[recording] refusing to resolve path for session ${id}:`, err);
    return null;
  }
}

/** Read the raw .cast (async, path-checked). */
export async function readCast(id: number): Promise<string | null> {
  const meta = await resolveCastPathAsync(id);
  if (!meta) return null;
  if (meta.size > env.SSH_RECORDING_READ_LIMIT_BYTES) {
    console.warn(`[recording] refusing to read ${meta.fileName} (${meta.size} bytes > SSH_RECORDING_READ_LIMIT_BYTES)`);
    return null;
  }
  try {
    return await fs.promises.readFile(meta.path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.error(`[recording] read failed for session ${id}:`, err);
    return null;
  }
}

// ── transcript search ───────────────────────────────────────────────────────

export interface CommandHit {
  sessionId: number;
  sessionSlug: string;
  startedAt: string;
  actorEmail: string | null;
  hostname: string | null;
  targetUser: string | null;
  authBasis: string;
  offsetSec: number;
  line: string;
  action: string;
}

/**
 * Search recorded command lines by server / user / text.
 *
 * The command table is the searchable index; the `.cast` files are the recording.
 * Keeping search on relational data (rather than grepping cast files) is what makes
 * "show me every server where anyone ran `tcpdump`" a query instead of a batch job,
 * and it is why parsing the lines out of the input stream at capture time was worth
 * the trouble.
 */
export async function searchCommands(opts: {
  q?: string;
  actorId: string;
  isAdmin: boolean;
  serverId?: number;
  userId?: string;
  action?: "allow" | "block" | "bypass";
  since?: Date;
  until?: Date;
  take?: number;
}): Promise<{ items: CommandHit[]; total: number }> {
  const take = Math.min(Math.max(opts.take ?? 50, 1), 200);
  const scopedUser = opts.isAdmin ? opts.userId : opts.actorId;
  const where = {
    ...(opts.q && opts.q.trim() ? { line: { contains: opts.q.trim(), mode: "insensitive" as const } } : {}),
    ...(opts.action ? { action: opts.action } : {}),
    ...(opts.serverId ? { serverId: opts.serverId } : { ...(scopedUser ? { session: { actorId: scopedUser } } : {}) }),
    ...(opts.since || opts.until
      ? { createdAt: { ...(opts.since ? { gte: opts.since } : {}), ...(opts.until ? { lte: opts.until } : {}) } }
      : {}),
  };
  // A non-admin searching by server must not be able to read other people's
  // commands on a host they both use, so the scope is applied even when a
  // serverId is given.
  const scopedWhere = scopedUser ? { ...where, session: { ...(where as { session?: object }).session, actorId: scopedUser } } : where;

  const [rows, total] = await Promise.all([
    prisma.sshSessionCommand.findMany({
      where: scopedWhere,
      take,
      orderBy: { id: "desc" },
      include: {
        session: { select: { slug: true, startedAt: true, actorEmail: true, hostname: true, targetUser: true, authBasis: true, status: true } },
      },
    }),
    prisma.sshSessionCommand.count({ where: scopedWhere }),
  ]);

  return {
    items: rows
      .filter((r) => r.session.status !== "deleted")
      .map((r) => ({
        sessionId: r.sessionId,
        sessionSlug: r.session.slug,
        startedAt: r.session.startedAt.toISOString(),
        actorEmail: r.session.actorEmail,
        hostname: r.session.hostname,
        targetUser: r.session.targetUser,
        authBasis: r.session.authBasis,
        offsetSec: r.offsetSec,
        line: r.line,
        action: r.action,
      })),
    total,
  };
}

// ── retention / deletion ────────────────────────────────────────────────────

export interface RetentionConfig {
  enabled: boolean;
  retentionDays: number;
  maxBytes: number;
}

export function retentionConfig(): RetentionConfig {
  return {
    enabled: env.SSH_RECORDING_ENABLED,
    retentionDays: env.SSH_RECORDING_RETENTION_DAYS,
    maxBytes: env.SSH_RECORDING_MAX_BYTES,
  };
}

export interface PruneResult {
  deleted: number;
  bytesFreed: number;
  errors: number;
  dryRun: boolean;
  reason: string;
}

/**
 * Delete recordings past their retention, mirroring how status history is already
 * pruned in this codebase.
 *
 * Two ceilings, because each solves a different failure: age (a recording is a
 * record of everything typed on a production host; keeping one forever is a
 * standing liability) and volume (a per-recording byte cap plus this sweep means a
 * busy fleet cannot fill the backup volume with terminal video).
 *
 * Only *closed* sessions are eligible: deleting an open .cast would corrupt the
 * live write. The row is kept with status "deleted" (the same pattern the rest of
 * the schema uses) so "there was a session here, its recording is gone, here is
 * who and when" survives the files themselves — which is usually the question that
 * gets asked after the retention window.
 */
export async function pruneRecordings(
  now: Date = new Date(),
  cfg: RetentionConfig = retentionConfig(),
  audit?: AuditCtx,
  opts: { dryRun?: boolean; batch?: number } = {},
): Promise<PruneResult> {
  const dryRun = opts.dryRun ?? false;
  const batch = Math.min(Math.max(opts.batch ?? 200, 1), 1000);
  const dir = recordingDir();
  const byAge: { id: number; fileName: string | null; slug: string; sizeBytes: number }[] = [];

  if (cfg.retentionDays > 0) {
    const cutoff = new Date(now.getTime() - cfg.retentionDays * 86_400_000);
    const rows = await prisma.sshSessionRecord.findMany({
      where: { status: { in: ["closed", "failed"] }, startedAt: { lt: cutoff } },
      select: { id: true, fileName: true, slug: true, fileSizeBytes: true },
      orderBy: { startedAt: "asc" },
      take: batch,
    });
    byAge.push(...rows.map((r) => ({ id: r.id, fileName: r.fileName, slug: r.slug, sizeBytes: r.fileSizeBytes ?? 0 })));
  }

  // Volume ceiling: the total on disk, oldest first, only when the per-file cap ×
  // a generous allowance is exceeded. Cheap by design — one stat per row at most.
  let totalOnDisk = 0;
  const all = await prisma.sshSessionRecord.findMany({
    where: { status: { in: ["closed", "failed"] }, fileName: { not: null } },
    select: { id: true, fileName: true, slug: true, fileSizeBytes: true, startedAt: true },
    orderBy: { startedAt: "asc" },
  });
  for (const row of all) totalOnDisk += row.fileSizeBytes ?? 0;
  const volumeBudget = Math.max(cfg.maxBytes, 1) * 500; // ~500 max-size recordings
  const overVolume = totalOnDisk > volumeBudget;
  const already = new Set(byAge.map((r) => r.id));
  let running = totalOnDisk;
  if (overVolume) {
    for (const row of all) {
      if (running <= volumeBudget) break;
      if (already.has(row.id)) continue;
      byAge.push({ id: row.id, fileName: row.fileName, slug: row.slug, sizeBytes: row.fileSizeBytes ?? 0 });
      already.add(row.id);
      running -= row.fileSizeBytes ?? 0;
    }
  }

  let deleted = 0;
  let bytesFreed = 0;
  let errors = 0;
  const deletedIds: number[] = [];

  for (const row of byAge) {
    try {
      const paths = recordingPaths(dir, row.slug, row.fileName);
      let freed = 0;
      for (const p of paths) {
        try {
          freed += fs.statSync(p).size;
          if (!dryRun) fs.rmSync(p, { force: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      bytesFreed += freed;
      deleted += 1;
      deletedIds.push(row.id);
      if (!dryRun) {
        await prisma.sshSessionRecord.update({
          where: { id: row.id },
          data: { status: "deleted", purgedAt: now, fileName: null, fileSizeBytes: null },
        });
        // Commands stay: the transcript index is the searchable record, and "what
        // was run" is usually answerable without the video of it.
      }
    } catch (err) {
      errors += 1;
      console.error(`[recording] retention could not delete session ${row.id}:`, err);
    }
  }

  const reason = `retentionDays=${cfg.retentionDays} volumeOverBudget=${overVolume} considered=${byAge.length}`;
  if (!dryRun && deleted > 0 && audit) {
    await writeAudit({
      ctx: audit,
      category: "security",
      action: "ssh_session.retention",
      entity: "SshSessionRecord",
      after: { deleted, bytesFreed, errors, retentionDays: cfg.retentionDays, deletedIds: deletedIds.slice(0, 200) },
    });
  }
  return { deleted, bytesFreed, errors, dryRun, reason };
}

/**
 * The files belonging to one recording, both path-checked.
 * Kept separate from the delete loop so a test can assert traversal in a stored
 * name throws instead of resolving outside the recording directory.
 */
export function recordingPaths(dir: string, slug: string, fileName: string | null): string[] {
  const safeSlug = safeFileStem(slug, 100);
  const paths = [resolveUnder(dir, `${safeSlug}.cast`), resolveUnder(dir, `${safeSlug}.index.json`)];
  if (fileName) {
    const safeName = safeFileStem(fileName, 120);
    // A stored name that no longer matches the slug is still only ever *inside*
    // the recording directory (or it throws), which is what makes this safe.
    const extra = resolveUnder(dir, safeName);
    if (!paths.includes(extra)) paths.push(extra);
  }
  return paths;
}

/** Explicit purge of one recording (admin, `sshSession.purge`, audited). */
export async function purgeRecording(
  id: number,
  audit: AuditCtx,
  opts: { reason?: string } = {},
): Promise<{ deleted: boolean; bytesFreed: number }> {
  const row = await prisma.sshSessionRecord.findUnique({
    where: { id },
    select: { id: true, slug: true, fileName: true, fileSizeBytes: true, status: true },
  });
  if (!row) throw new RecordingError("Recording not found.", 404);
  if (row.status === "recording") throw new RecordingError("This session is still running; close it before purging.", 409);

  let bytesFreed = 0;
  for (const p of recordingPaths(recordingDir(), row.slug, row.fileName)) {
    try {
      bytesFreed += fs.statSync(p).size;
      fs.rmSync(p, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  await prisma.sshSessionRecord.update({
    where: { id },
    data: { status: "deleted", purgedAt: new Date(), fileName: null, fileSizeBytes: null },
  });
  await writeAudit({
    ctx: audit,
    category: "security",
    action: "ssh_session.purge",
    entity: "SshSessionRecord",
    entityId: String(id),
    after: { slug: row.slug, bytesFreed, reason: opts.reason ?? null },
  });
  return { deleted: true, bytesFreed };
}

// ── background sweep ──────────────────────────────────────────────────────────

const RETENTION_JOB = "ssh:recordings:prune";
let retentionTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Hourly retention sweep, behind the existing job lock so N replicas do not all
 * delete the same files. Started from index.ts next to the status-history
 * retention it mirrors.
 */
export function startRecordingRetention(intervalMs = 3_600_000): void {
  if (retentionTimer || !env.SSH_RECORDING_ENABLED) return;
  const tick = async () => {
    const lock = await withJobLock(
      RETENTION_JOB,
      env.JOB_LOCK_TTL_MS,
      async () => {
        const result = await pruneRecordings();
        const orphans = await sealOrphanedRecordings();
        if (result.deleted > 0) {
          console.log(
            `[recording] retention removed ${result.deleted} recording(s) (${Math.round(result.bytesFreed / 1024)} KiB), ` +
              `${result.errors} error(s); ${orphans} orphaned session(s) sealed`,
          );
        } else if (orphans > 0) {
          console.log(`[recording] sealed ${orphans} orphaned session(s)`);
        }
        return result;
      },
    );
    if (!lock.acquired) return;
  };
  retentionTimer = setInterval(() => void tick().catch((err) => console.error("[recording] retention sweep failed:", err)), intervalMs);
  retentionTimer.unref?.();
  void tick().catch((err) => console.error("[recording] initial retention sweep failed:", err));
}

export function stopRecordingRetention(): void {
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = null;
}
