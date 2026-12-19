import type { Client, SFTPWrapper } from "ssh2";
import { prisma } from "../../db.js";
import { connectToServer } from "../../services/ssh.service.js";
import { env } from "../../env.js";
import { normalizeHost } from "../../services/ssh-host-key.service.js";
import { decryptSecretDetailed } from "../../lib/crypto.js";

/**
 * Keep-alive connection pool for the Files SSH backend (`ssh.ts`).
 *
 * WHY ─────────────────────────────────────────────────────────────────────
 * The browser used to open a FRESH SSH connection per directory listing:
 * TCP + KEX + auth is ~1.5–2.5 s to a distant host, and browsing is nothing
 * but listings, so every click paid a full handshake. This reuses the
 * authenticated connection; a warm listing costs one indexed DB read.
 *
 * THE SECURITY CONTRACT (this file's whole reason for existing) ───────────
 * The pre-pool code refused caching because "a cached ssh2 client is a
 * credential-lifetime-living handle whose host key may go stale mid-life, and
 * connectToServer() re-checks the host-key policy per connect — that check is
 * exactly what caching would defeat". That is true, so the pool keeps the
 * check ON THE REUSE PATH instead of skipping it:
 *
 *  1. HOST KEY, re-verified on EVERY reuse. The pinned fingerprint for
 *     host:port is read fresh; if it no longer equals the fingerprint the
 *     connection was opened with (or it vanished, or the reads fail), the
 *     pooled client is destroyed and the next call opens a fresh connection
 *     through connectToServer's full verifyHostKey() again. A pooled client
 *     is trusted exactly as long as its fingerprint equals the pin. The pool
 *     NEVER bypasses verifyHostKey: every NEW connection goes through
 *     connectToServer exactly as before; only the SECOND+ use is shortcut,
 *     and only while the pin is unchanged.
 *  2. CREDENTIALS. Reuse requires Server.updatedAt to equal the value seen
 *     at pool-in time. Editing host/user/port/password anywhere bumps
 *     @updatedAt → the entry invalidates itself and reconnects with fresh
 *     row state; the servers routes additionally call closeFileSshPool(id)
 *     for immediacy. Private-key FILES edited on disk under /data do not
 *     bump the row: that exposure is bounded by FILES_SSH_POOL_IDLE_TTL_MS
 *     (default 2 min) — the handle's lifetime is the TTL, never the
 *     credential's lifetime.
 *  3. DELETION. The identity read already touches the Server row, so it
 *     fetches deletedAt too: a soft-deleted server's connection is destroyed
 *     on the spot.
 *  4. ENDPOINTS WITHOUT A PIN ARE NEVER POOLED. First sighting happens
 *     inside the fresh connect; if there is still no pin row when pooling
 *     would happen (e.g. an accept-any install whose store errored), the
 *     operation runs on a one-shot connection — reuse needs a pin to
 *     compare against, and without one there is nothing to verify.
 *
 * SEMANTICS PRESERVED ─────────────────────────────────────────────────────
 *  - One shared SFTP *session* per connection; each operation opens its own
 *    sftp channel over it (ssh2's SFTPWrapper multiplexes channels). Ops are
 *    additionally queue-serialised per entry, which also stops two
 *    concurrent panes racing sftp-subsystem setup on a just-opened client.
 *  - The jail is NOT relaxed: ssh.ts still runs realpath-base and the
 *    per-component lstat walk per operation. Only the handshake is
 *    amortised; nothing about path safety moves here.
 *  - FILES_SSH_POOL_ENABLED=false restores the exact old behavior and this
 *    module is never consulted for a connection. Tri-state "auto" (default)
 *    = pool on, except under the test runner, where suites wholesale-mock
 *    connectToServer and must never see cross-test connection state.
 *  - Wire-level failures destroy the entry (the safe assumption is the wire
 *    is at fault; the next call reconnects and re-verifies). Pure VFS
 *    refusals (not-found, jail, unsupported op) keep it: the refusal came
 *    from the far sftp server about PATHS and proves the transport works.
 */

export interface FreshHandle {
  client: Client;
  sftp: SFTPWrapper;
  fingerprint: string;
  /** Whose credential this connection rides ("account:<user>" or "server"). */
  profile: string;
}

/** Explicit credentials for one connection (provisioning verification). */
export interface ExplicitSftpCredentials {
  username: string;
  privateKey: string;
}

/**
 * The sealed dedicated SFTP account of a server, if one exists. Lives HERE
 * (not in the setup service) because the pool must consult it on every
 * connect AND every reuse (rotation must invalidate), and ssh-pool must not
 * import feature modules. Returns null when nothing is provisioned, the last
 * attempt failed, or the sealed key no longer decrypts (rotated
 * APP_ENCRYPTION_KEY ⇒ behave as "no dedicated account", which falls back to
 * the server's own credential — the pre-feature behavior).
 */
export async function resolveDedicatedSftpCredential(
  serverId: number,
): Promise<{ username: string; privateKey: string } | null> {
  const row = await prisma.serverSftpAccess.findUnique({
    where: { serverId },
    select: { username: true, privateKeyEnc: true, status: true },
  });
  if (!row || row.status !== "provisioned") return null;
  const dec = decryptSecretDetailed(row.privateKeyEnc);
  if (!dec.ok || !dec.plaintext) return null;
  return { username: row.username, privateKey: dec.plaintext };
}

interface Identity {
  host: string;
  port: number;
  username: string;
  /** Server.updatedAt ms — any host/user/port/password edit changes it. */
  updatedAtMs: number;
  deleted: boolean;
  pinnedFingerprint?: string;
}

interface PoolEntry {
  serverId: number;
  fingerprint: string;
  profile: string;
  identity: Identity;
  client: Client;
  sftp: SFTPWrapper;
  queue: Promise<unknown>;
  lastUsed: number;
  idleTimer: NodeJS.Timeout | null;
  closed: boolean;
}

const pool = new Map<number, PoolEntry>();

/** Raised when the far sshd exports no sftp subsystem (or is too slow to
 * say so). Mapped to VfsNotSupportedError by ssh.ts, exactly as before. */
export class SftpSubsystemUnavailable extends Error {
  constructor() {
    super("SSH SFTP subsystem unavailable — this server allows exec only");
    this.name = "SftpSubsystemUnavailable";
  }
}

/** Open a fresh authenticated connection + sftp session — the pre-pool path
 * verbatim: connectToServer (per-connect host-key policy applied inside it)
 * then the bounded sftp-subsystem request, closing the client if sftp fails. */
export async function openFileSshConnection(
  serverId: number,
  sftpTimeoutMs: number,
  explicit?: ExplicitSftpCredentials,
): Promise<FreshHandle> {
  const creds = explicit ?? (await resolveDedicatedSftpCredential(serverId)) ?? undefined;
  const conn = await connectToServer(
    serverId,
    creds ? { useUsername: creds.username, usePrivateKey: creds.privateKey } : undefined,
  );
  const client = conn.client;
  try {
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      const t = setTimeout(() => reject(new SftpSubsystemUnavailable()), Math.max(1000, sftpTimeoutMs));
      client.sftp((err, handle) => {
        clearTimeout(t);
        if (err || !handle) {
          reject(new SftpSubsystemUnavailable());
          return;
        }
        resolve(handle);
      });
    });
    return {
      client,
      sftp,
      fingerprint: conn.hostKey?.fingerprint ?? "",
      profile: creds ? `account:${creds.username}` : "server",
    };
  } catch (err) {
    try {
      client.end();
    } catch {
      /* already gone */
    }
    throw err;
  }
}

function closeHandle(h: { client: Client }): void {
  try {
    h.client.end();
  } catch {
    /* already gone */
  }
}

/** Tri-state gate mirroring the editor's `auto` idiom. */
export function fileSshPoolEnabled(): boolean {
  const v = env.FILES_SSH_POOL_ENABLED;
  if (v === "true") return true;
  if (v === "false") return false;
  return process.env.VITEST === undefined && process.env.NODE_ENV !== "test";
}

export interface WithFileSshResult<T> {
  result: T;
  /** Diagnostics only: did this call reuse a pooled connection? */
  reused: boolean;
}

/**
 * The pool's only public entry: run `fn` against an sftp session for this
 * server, reusing a still-verified pooled connection when possible.
 */
export async function withFileSshSftp<T>(
  serverId: number,
  sftpTimeoutMs: number,
  fn: (sftp: SFTPWrapper) => Promise<T>,
): Promise<WithFileSshResult<T>> {
  if (!fileSshPoolEnabled()) {
    const fresh = await openFileSshConnection(serverId, sftpTimeoutMs);
    try {
      return { result: await fn(fresh.sftp), reused: false };
    } finally {
      closeHandle(fresh);
    }
  }

  let entry = pool.get(serverId);
  if (entry && !entry.closed) {
    // Credential-profile freshness: provisioning, revoking or a rotated
    // APP_ENCRYPTION_KEY flip which identity browsing rides (dedicated sftp
    // account vs the server's own credential). The profile string is derived
    // from the same resolution a fresh connect would perform; a mismatch
    // destroys the entry so THIS call reconnects with the current one.
    const creds = await resolveDedicatedSftpCredential(serverId).catch(() => null);
    const wantProfile = creds ? `account:${creds.username}` : "server";
    const identity = await readIdentity(serverId);
    const stale =
      !identity ||
      identity.deleted ||
      identity.updatedAtMs !== entry.identity.updatedAtMs ||
      !identity.pinnedFingerprint ||
      entry.fingerprint !== identity.pinnedFingerprint ||
      entry.profile !== wantProfile;
    if (stale) {
      destroy(entry, identity?.deleted ? "server deleted" : "server row, host-key pin or sftp credential changed");
      entry = undefined;
    }
  }

  let fresh: FreshHandle | undefined;
  if (!entry || entry.closed) {
    fresh = await openFileSshConnection(serverId, sftpTimeoutMs);
    // No pin row (or server gone): one-shot, per contract point 4. The fresh
    // connect itself performed the full verification, so the ONE-SHOT op is
    // as trusted as the old per-call behavior; pooling is what needs the row.
    const identity =
      fresh.fingerprint === "" ? null : await readIdentity(serverId).catch(() => null);
    if (!identity || identity.deleted || identity.pinnedFingerprint !== fresh.fingerprint) {
      try {
        return { result: await fn(fresh.sftp), reused: false };
      } finally {
        closeHandle(fresh);
      }
    }
    evictForCapacity();
    entry = {
      serverId,
      fingerprint: fresh.fingerprint,
      profile: fresh.profile,
      identity,
      client: fresh.client,
      sftp: fresh.sftp,
      queue: Promise.resolve(),
      lastUsed: Date.now(),
      idleTimer: null,
      closed: false,
    };
    pool.set(serverId, entry);
  }

  const e = entry;
  if (e.idleTimer) clearTimeout(e.idleTimer);
  e.lastUsed = Date.now();

  const run = e.queue.then(async () => {
    if (e.closed) throw new SftpSubsystemUnavailable();
    return fn(e.sftp);
  });
  // Keep the chain alive regardless of this op's outcome.
  e.queue = run.catch(() => undefined);
  try {
    const result = await run;
    armIdle(e);
    return { result, reused: true };
  } catch (err) {
    if (isWireError(err)) destroy(e, `wire error: ${(err as Error).message?.slice(0, 160)}`);
    else armIdle(e);
    throw err;
  }
}

/**
 * Cheap identity read: the Server row already must be touched (identity +
 * deletedAt + updatedAt), then one indexed pin read.
 */
async function readIdentity(serverId: number): Promise<Identity | null> {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { hostname: true, ip: true, sshPort: true, username: true, updatedAt: true, deletedAt: true },
  });
  if (!server) return null;
  const host = normalizeHost(server.ip || server.hostname);
  const port = server.sshPort ?? 22;
  const key = await prisma.sshHostKey.findUnique({
    where: { host_port: { host, port } },
    select: { fingerprint: true },
  });
  return {
    host,
    port,
    username: server.username,
    updatedAtMs: server.updatedAt.getTime(),
    deleted: server.deletedAt != null,
    pinnedFingerprint: key?.fingerprint,
  };
}

function armIdle(e: PoolEntry): void {
  if (e.idleTimer) clearTimeout(e.idleTimer);
  e.idleTimer = setTimeout(() => destroy(e, "idle TTL"), env.FILES_SSH_POOL_IDLE_TTL_MS);
  // Never keep the process alive for an idle keep-alive.
  e.idleTimer.unref?.();
}

function evictForCapacity(): void {
  const max = Math.max(1, env.FILES_SSH_POOL_MAX);
  while (pool.size >= max) {
    let oldest: PoolEntry | undefined;
    for (const e of pool.values()) if (!oldest || e.lastUsed < oldest.lastUsed) oldest = e;
    if (!oldest) break;
    destroy(oldest, "pool at capacity (LRU)");
  }
}

function destroy(e: PoolEntry, why?: string): void {
  if (e.closed) return;
  e.closed = true;
  if (e.idleTimer) clearTimeout(e.idleTimer);
  e.idleTimer = null;
  pool.delete(e.serverId);
  closeHandle(e);
  if (why) console.warn(`[files-ssh-pool] closed connection to server #${e.serverId}: ${why}`);
}

/**
 * Wire-level problems destroy the entry; sftp status refusals do not.
 * sftpFailure() (ssh.ts) renders transport trouble as "…the SSH connection
 * to the server failed" / "…SSH file request failed" plus the raw message,
 * while path refusals carry their own distinct wording.
 */
function isWireError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof SftpSubsystemUnavailable) return true;
  const msg = String((err as Error).message ?? "");
  return /connection failed|file request failed|handshake|timed out|timeout|ECONN|EPIPE|EHOST|ENET|EPRESET|socket|kex|broken pipe|closed/i.test(
    msg,
  );
}

/**
 * Immediately drop pooled connections for a server (or all of them). Call
 * when a server record is deleted or its SSH-relevant fields change, and on
 * shutdown. The reuse path is defensive even without this; this makes the
 * effect immediate instead of next-call.
 */
export function closeFileSshPool(serverId?: number): void {
  if (serverId === undefined) {
    for (const e of [...pool.values()]) destroy(e, "pool shutdown");
    return;
  }
  const e = pool.get(serverId);
  if (e) destroy(e, "server changed or deleted");
}

/** Test/diagnostic hook. */
export function fileSshPoolSize(): number {
  return pool.size;
}
