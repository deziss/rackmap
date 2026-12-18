/**
 * Subnet discovery scan engine.
 *
 * What this is: an ACTIVE TCP connect scan of a CIDR the operator named, done
 * with plain `net.connect` from the API process. No nmap, no setuid helper, no
 * new dependency — deliberately. A connect scan is the least clever thing a
 * scanner can do, and that is its safety property: every probe is a full TCP
 * handshake initiated by an ordinary syscall from an ordinary process, which
 * means
 *
 *   - it cannot be turned into a spoofed or crafted-packet attack,
 *   - it is fully visible to the target's firewalls and IDS (there is nothing
 *     to hide, which is why the docs say so instead of pretending otherwise),
 *   - and it needs no elevated privileges, so an attacker who reaches this code
 *     still cannot do more than open a TCP connection.
 *
 * What this is NOT: a vulnerability scanner. The only application-level bytes we
 * ever read are the SSH protocol banner, only for ports in `sshBannerPorts`, and
 * only if the first line starts with "SSH-". Everything else is closed the
 * microsecond the connection opens. Result rows are metadata (address, port,
 * latency, maybe a banner), never content.
 *
 * The three brakes, in the order the engine applies them:
 *   1. Size ceiling before anything is created: DISCOVERY_MAX_SCAN_ADDRESSES
 *      refuses a /8 at request time with a message naming the prefix that fits.
 *   2. Range gate (lib/outbound-http.ts): metadata / link-local / reserved
 *      overlaps and non-allowlisted space kill the scan before a socket opens.
 *   3. Per-address gate at probe time, live — an address policy refuses is
 *      counted and skipped, never probed. Plus a token bucket and a concurrency
 *      cap so one admin cannot accidentally SYN-flood their own network.
 */
import net from "node:net";
import dns from "node:dns/promises";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import {
  CidrError,
  enumerateAddresses,
  normalizeAddress,
  parseCidrStrict,
  probeCount,
  type Cidr,
} from "../../lib/cidr.js";
import {
  OutboundBlockedError,
  assertDiscoveryRangeAllowed,
  checkDiscoveryAddressAllowed,
  getDiscoveryPolicy,
} from "../../lib/outbound-http.js";
import { acquireJobLock, releaseJobLock, renewJobLock } from "../job-lock.service.js";
import { isMspEnabled } from "../../lib/tenant.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import { conflict } from "../../lib/errors.js";

/** Ports we also read a protocol line from, when the caller didn't choose. */
const DEFAULT_SSH_BANNER_PORTS = [22];
/** Rows buffered before a results insert; also time-flushed (see FLUSH_MS). */
const RESULT_BATCH = 100;
const FLUSH_MS = 1000;
const LOCK_TTL_MS = 60_000;
/** How often a running scan re-reads `cancelRequested` from the DB. */
const CANCEL_POLL_MS = 1000;
/** A banner is only interesting (and only stored) if it looks like SSH. */
const SSH_BANNER_RE = /^SSH-\d/;
const REVERSE_DNS_TIMEOUT_MS = 2_000;
const MAX_PORTS_PER_SCAN = 16;

export class ScanPolicyError extends Error {
  constructor(
    readonly code:
      | "INVALID_CIDR"
      | "SCAN_TOO_LARGE"
      | "OUTBOUND_BLOCKED"
      | "DISABLED"
      | "INVALID_PORTS",
    message: string,
  ) {
    super(message);
    this.name = "ScanPolicyError";
  }
}

// ── probing ──────────────────────────────────────────────────────────────────

export interface ProbeOptions {
  timeoutMs: number;
  /** Read one protocol line after connecting (for the SSH banner). */
  readBannerFor?: boolean;
  bannerMaxBytes?: number;
}

export interface ProbeOutcome {
  reachable: boolean;
  latencyMs: number | null;
  /** Sanitised socket error code, null when reachable. */
  errorCode: string | null;
  sshBanner: string | null;
}

/** Socket error codes worth storing. Anything else becomes a generic label so a
 * raw OS message (which can name interfaces or socket paths) never lands in a
 * table the UI renders. */
const SANITISED_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ECONNRESET",
  "EACCES",
  "EPERM",
  "ENOTFOUND",
  "EHOSTDOWN",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
]);

/**
 * One TCP connect probe. Never rejects: a probe always produces a value, because
 * the caller runs thousands of them and a throw per unreachable host would bury
 * real bugs in expected noise.
 */
export function probeAddress(address: string, port: number, opts: ProbeOptions): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    let settled = false;
    let chunks = "";
    const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;
    const bannerCap = opts.bannerMaxBytes ?? env.DISCOVERY_BANNER_MAX_BYTES;

    const socket = net.connect({ host: address, port, keepAlive: false });
    socket.setNoDelay(true);

    const finish = (reachable: boolean, errorCode: string | null, bannerText: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({
        reachable,
        latencyMs: reachable ? Math.round(elapsedMs()) : null,
        errorCode: reachable || !errorCode ? null : SANITISED_CODES.has(errorCode) ? errorCode : "EPROBE_FAILED",
        sshBanner: bannerText,
      });
    };

    const timer = setTimeout(() => finish(false, "ETIMEDOUT", null), opts.timeoutMs);
    timer.unref?.();

    /**
     * Collect the first protocol line, then close. Stops at a newline, at the
     * size cap, or as soon as the bytes cannot be an SSH banner — an HTTP
     * listener that waits for a request must not cost the whole banner timeout.
     */
    const collectBanner = (chunk: Buffer) => {
      chunks += chunk.toString("latin1");
      const lineEnd = chunks.indexOf("\n");
      const line = (lineEnd >= 0 ? chunks.slice(0, lineEnd) : chunks).replace(/\r$/, "");
      if (lineEnd < 0 && chunks.length < 5) return; // too short to judge yet
      if (!SSH_BANNER_RE.test(line)) {
        finish(true, null, null);
        return;
      }
      if (lineEnd >= 0 || chunks.length >= bannerCap) {
        finish(true, null, line.slice(0, bannerCap));
      }
    };

    socket.on("connect", () => {
      if (opts.readBannerFor) {
        socket.setEncoding("latin1");
        socket.on("data", collectBanner);
        // If the peer stays silent we still report the port open now instead of
        // waiting out the connect timeout: the banner is a bonus, not a gate.
        const bannerTimer = setTimeout(() => finish(true, null, null), Math.min(opts.timeoutMs, 1500));
        bannerTimer.unref?.();
        socket.once("close", () => clearTimeout(bannerTimer));
        return;
      }
      finish(true, null, null);
    });
    socket.on("error", (err: NodeJS.ErrnoException) => finish(false, err.code ?? "EPROBE_FAILED", null));
    socket.on("timeout", () => finish(false, "ETIMEDOUT", null));
    socket.setTimeout(opts.timeoutMs);
  });
}

// ── pacing ───────────────────────────────────────────────────────────────────

/**
 * Strict token bucket: `take()` resolves when the scan may send its next probe.
 * Without this, a /24 with concurrency 64 fires its first 64 SYNs in the same
 * millisecond. The ceiling that matters to a network is rate, not concurrency.
 */
export class TokenBucket {
  private tokens: number;
  private last = Date.now();
  private queue: (() => void)[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly ratePerSecond: number) {
    // Start with a small burst: enough to keep the pipe full, small enough that
    // a scan resuming after a stall cannot dump a backlog at once.
    this.tokens = Math.max(1, Math.min(ratePerSecond, 10));
  }

  take(): Promise<void> {
    if (this.ratePerSecond <= 0) return Promise.resolve();
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
      this.schedule();
    });
  }

  private refill() {
    const now = Date.now();
    const delta = (now - this.last) / 1000;
    if (delta <= 0) return;
    this.last = now;
    this.tokens = Math.min(this.ratePerSecond, this.tokens + delta * this.ratePerSecond);
  }

  private schedule() {
    if (this.timer || this.queue.length === 0) return;
    const ms = Math.max(5, Math.ceil(1000 / this.ratePerSecond));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refill();
      while (this.queue.length > 0 && this.tokens >= 1) {
        this.tokens -= 1;
        this.queue.shift()?.();
      }
      this.schedule();
    }, ms);
    this.timer.unref?.();
  }
}

/** Concurrency limiter, dependency-free (instead of adding a p-limit dep). */
export function pLimit(concurrency: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  const next = () => {
    active -= 1;
    waiting.shift()?.();
  };
  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1;
        fn().then(
          (v) => {
            next();
            resolve(v);
          },
          (e) => {
            next();
            reject(e);
          },
        );
      };
      if (active < concurrency) run();
      else waiting.push(run);
    });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

/** PTR lookup with a hard deadline. Reverse DNS must never extend a scan's tail. */
async function reverseDns(address: string): Promise<string | null> {
  try {
    const names = await Promise.race([
      dns.reverse(address),
      new Promise<null>((resolve) => {
        const t = setTimeout(() => resolve(null), REVERSE_DNS_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
    const first = names?.[0];
    return first ? first.slice(0, 253) : null;
  } catch {
    return null; // ENOTFOUND / EAI_ADDRFAMILY / resolver disabled: same answer.
  }
}

// ── run registry (in-process cancel) ─────────────────────────────────────────

interface RunningScan {
  cancelRequested: boolean;
  leaseTimer: NodeJS.Timeout | null;
}

const running = new Map<number, RunningScan>();

/** Ask a locally-running scan to stop between probes. The DB flag covers other
 * processes, so a miss here is not an error — it means another worker (or a
 * finished scan) owns it. */
export function requestLocalCancel(scanId: number): boolean {
  const entry = running.get(scanId);
  if (!entry) return false;
  entry.cancelRequested = true;
  return true;
}

export function localRunningCount(): number {
  return running.size;
}

// ── starting a scan ──────────────────────────────────────────────────────────

export interface StartScanArgs {
  cidr: string;
  ports: number[];
  ctx: AuditCtx;
  sshBannerPorts?: number[];
  /** MSP: the tenant the scan runs in. Null (flag off) leaves the row default. */
  tenantId?: number | null;
}

export interface StartScanResult {
  scanId: number;
  cidr: string;
  totalAddresses: number;
  totalProbes: number;
}

function normalisePorts(ports: number[], label: string): number[] {
  const out: number[] = [];
  for (const p of ports) {
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new ScanPolicyError("INVALID_PORTS", `${label} must contain TCP ports in 1-65535`);
    }
    if (!out.includes(p)) out.push(p);
  }
  if (out.length === 0) throw new ScanPolicyError("INVALID_PORTS", `${label} must contain at least one port`);
  if (out.length > MAX_PORTS_PER_SCAN) {
    throw new ScanPolicyError("INVALID_PORTS", `${label} may contain at most ${MAX_PORTS_PER_SCAN} ports`);
  }
  return out.sort((a, b) => a - b);
}

/**
 * The LARGEST range (smallest prefix) that still fits the ceiling. Used only to
 * phrase a refusal helpfully: "your /8 is too big; /22 is the largest range this
 * install will scan".
 */
function prefixThatFits(family: 4 | 6, ceiling: number): number {
  const bits = family === 4 ? 32 : 128;
  const floorPrefix = family === 4 ? 0 : 64;
  const max = BigInt(Math.max(1, Math.floor(ceiling)));
  // Ascending: the FIRST prefix whose count fits is the LARGEST range that fits,
  // which is the advice an operator wants ("a /26 is the biggest I can ask for").
  // Counting downwards would answer "/32 or smaller" — true, and useless.
  for (let prefix = floorPrefix; prefix <= bits; prefix += 1) {
    if (2n ** BigInt(bits - prefix) <= max) return prefix;
  }
  return bits;
}

/**
 * Validate, gate, and create a scan; the probing itself runs detached.
 * Everything answerable from policy answers HERE, so the operator gets a 400 or
 * 403 with a reason instead of a scan row that fails mysteriously later.
 */
export async function startScan(args: StartScanArgs): Promise<StartScanResult> {
  if (!env.DISCOVERY_ENABLED) {
    throw new ScanPolicyError("DISABLED", "Subnet discovery is disabled (set DISCOVERY_ENABLED=true to enable it)");
  }
  const ports = normalisePorts(args.ports, "ports");
  /**
   * Banner ports are allowed to be EMPTY — that simply means "read no banner",
   * the normal case for a scan of [80, 443]. Only an explicitly supplied list is
   * validated as a port list; the derived default (whichever of `ports` is 22)
   * must not go through the "at least one port" rule, or scanning a non-SSH
   * range would be impossible.
   */
  const sshBannerPorts =
    args.sshBannerPorts === undefined
      ? ports.filter((p) => DEFAULT_SSH_BANNER_PORTS.includes(p))
      : normalisePorts(args.sshBannerPorts, "sshBannerPorts").filter((p) => ports.includes(p));

  let cidr: Cidr;
  try {
    cidr = parseCidrStrict(args.cidr);
  } catch (err) {
    throw new ScanPolicyError("INVALID_CIDR", err instanceof CidrError ? err.message : "CIDR could not be parsed");
  }

  // Brake 1: the size ceiling, computed BEFORE probing anything.
  const addressCount = Number(cidr.count);
  const ceiling = env.DISCOVERY_MAX_SCAN_ADDRESSES;
  if (addressCount > ceiling) {
    const fits = prefixThatFits(cidr.family, ceiling);
    throw new ScanPolicyError(
      "SCAN_TOO_LARGE",
      `Scan range ${cidr.canonical} has ${addressCount.toLocaleString("en-US")} addresses; this install allows ${ceiling.toLocaleString("en-US")} (DISCOVERY_MAX_SCAN_ADDRESSES). Split the range up: /${fits} or smaller fits.`,
    );
  }
  const probes = probeCount(cidr, ports);

  // Brake 2: the range gate. A refusal is audited under `security` — an attempt
  // to scan metadata space deserves a log line even though it did nothing.
  let canonical: string;
  try {
    canonical = assertDiscoveryRangeAllowed({ network: cidr.network, prefix: cidr.prefix, family: cidr.family });
  } catch (err) {
    if (err instanceof OutboundBlockedError) {
      await writeAuditDirect({
        ctx: args.ctx,
        category: "security",
        action: "discovery.target_blocked",
        entity: "DiscoveryScan",
        after: { cidr: cidr.canonical, ports, reason: err.message },
      });
      throw new ScanPolicyError("OUTBOUND_BLOCKED", err.message);
    }
    throw err;
  }

  // One live scan per range. The lease is taken here, not inside the detached
  // run, so a duplicate request gets a 409 instead of a doomed queued row.
  const lockName = `discovery:scan:${canonical}`;
  const locked = await acquireJobLock(lockName, LOCK_TTL_MS);
  if (!locked) {
    throw conflict(`A discovery scan of ${canonical} is already running`);
  }

  let scanId: number;
  try {
    const row = await prisma.discoveryScan.create({
      data: {
        cidr: canonical,
        ports,
        sshBannerPorts,
        status: "queued",
        totalAddresses: addressCount,
        totalProbes: probes,
        createdBy: args.ctx.actorEmail ?? null,
        ...(args.tenantId !== null && args.tenantId !== undefined ? { tenantId: args.tenantId } : {}),
      },
    });
    scanId = row.id;
  } catch (err) {
    await releaseJobLock(lockName).catch(() => undefined);
    throw err;
  }

  await writeAuditDirect({
    ctx: args.ctx,
    category: "security",
    action: "discovery.scan_start",
    entity: "DiscoveryScan",
    entityId: String(scanId),
    after: {
      scanId,
      cidr: canonical,
      ports,
      sshBannerPorts,
      totalAddresses: addressCount,
      totalProbes: probes,
      maxProbesPerSecond: env.DISCOVERY_MAX_PROBES_PER_SECOND,
      concurrency: env.DISCOVERY_MAX_CONCURRENCY,
    },
  });

  // Detached on purpose: the HTTP request returns the scan id immediately. A
  // crash must still leave a `failed` row and a released lease, never a scan
  // stuck in `running` holding the range lock until its TTL expires.
  void runScan(scanId, cidr, canonical, lockName).catch(async (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await prisma.discoveryScan.update({
        where: { id: scanId },
        data: { status: "failed", error: message.slice(0, 500), finishedAt: new Date() },
      });
    } catch {
      /* the database is already unhappy; the lease TTL is the backstop */
    }
    await releaseJobLock(lockName).catch(() => undefined);
  });

  return { scanId, cidr: canonical, totalAddresses: addressCount, totalProbes: probes };
}

// ── the run itself ───────────────────────────────────────────────────────────

interface ResultBufferRow {
  scanId: number;
  tenantId: number;
  address: string;
  port: number;
  reachable: boolean;
  errorCode: string | null;
  latencyMs: number | null;
  sshBanner: string | null;
  reverseDns: string | null;
  promotionState: string;
}

/** Keyed `${address}|${port}`. Loaded once per scan: the ignore set is small, and
 * an operator's "stop showing me this" decision must survive into every later
 * scan, which is only true if it is consulted when results are written. */
async function loadIgnoredSet(): Promise<Set<string>> {
  const rows = await prisma.discoveryIgnored.findMany({ select: { address: true, port: true } });
  return new Set(rows.map((r) => `${r.address}|${r.port}`));
}

interface RunState {
  probesDone: number;
  written: number;
  blockedCount: number;
  firstBlockedReason: string | null;
  deadlineHit: boolean;
}

async function runScan(scanId: number, cidr: Cidr, canonical: string, lockName: string): Promise<void> {
  const entry: RunningScan = { cancelRequested: false, leaseTimer: null };
  running.set(scanId, entry);

  const lease = { lost: false };
  entry.leaseTimer = setInterval(() => {
    void renewJobLock(lockName, LOCK_TTL_MS)
      .then((ok) => {
        if (!ok) {
          lease.lost = true;
          entry.cancelRequested = true; // someone else owns the range; stop quietly.
        }
      })
      .catch(() => undefined);
  }, Math.floor(LOCK_TTL_MS / 3));
  entry.leaseTimer.unref?.();

  try {
    const row = await prisma.discoveryScan.findUnique({ where: { id: scanId } });
    if (!row) return;
    // MSP: every result row inherits the scan's tenant, so a tenant's triage
    // table only ever shows its own discoveries.
    const scanTenantId = row.tenantId;
    const ports = (Array.isArray(row.ports) ? (row.ports as unknown[]) : [])
      .filter((p): p is number => typeof p === "number" && p >= 1 && p <= 65535)
      .sort((a, b) => a - b);
    const bannerPorts = new Set(
      (Array.isArray(row.sshBannerPorts) ? (row.sshBannerPorts as unknown[]) : []).filter(
        (p): p is number => typeof p === "number",
      ),
    );
    if (ports.length === 0) {
      await prisma.discoveryScan.update({
        where: { id: scanId },
        data: { status: "failed", error: "Stored scan has no usable ports", finishedAt: new Date() },
      });
      return;
    }

    await prisma.discoveryScan.update({
      where: { id: scanId },
      data: { status: "running", startedAt: new Date(), probesDone: 0, reachableCount: 0 },
    });

    const ignored = await loadIgnoredSet();
    const addresses = enumerateAddresses(cidr, env.DISCOVERY_MAX_SCAN_ADDRESSES).map(normalizeAddress);
    const bucket = new TokenBucket(env.DISCOVERY_MAX_PROBES_PER_SECOND);
    const limit = pLimit(Math.max(1, env.DISCOVERY_MAX_CONCURRENCY));
    const deadlineAt = Date.now() + env.DISCOVERY_SCAN_TIMEOUT_MS;

    const state: RunState = {
      probesDone: 0,
      written: 0,
      blockedCount: 0,
      firstBlockedReason: null,
      deadlineHit: false,
    };
    let buffer: ResultBufferRow[] = [];
    let lastFlush = Date.now();
    const reachableAddresses = new Set<string>();

    const flush = async () => {
      if (buffer.length === 0) return;
      const rows = buffer;
      buffer = [];
      lastFlush = Date.now();
      await prisma.discoveryResult.createMany({ data: rows, skipDuplicates: true });
      state.written += rows.length;
      await prisma.discoveryScan.update({
        where: { id: scanId },
        data: { probesDone: state.probesDone, reachableCount: reachableAddresses.size },
      });
    };

    let lastCancelPoll = Date.now();
    const shouldStop = async (): Promise<boolean> => {
      if (entry.cancelRequested) return true;
      if (Date.now() - lastCancelPoll >= CANCEL_POLL_MS) {
        lastCancelPoll = Date.now();
        const fresh = await prisma.discoveryScan.findUnique({
          where: { id: scanId },
          select: { cancelRequested: true },
        });
        if (fresh?.cancelRequested) {
          entry.cancelRequested = true;
          return true;
        }
      }
      return false;
    };

    await Promise.all(
      addresses.flatMap((address) =>
        ports.map((port) =>
          limit(async () => {
            if (entry.cancelRequested) return;
            if (await shouldStop()) return;
            if (Date.now() >= deadlineAt) {
              state.deadlineHit = true;
              entry.cancelRequested = true;
              return;
            }

            // Brake 3: live per-address policy. A refused address produces no
            // packet and no result row, but it is counted and reported.
            const decision = checkDiscoveryAddressAllowed(address);
            if (!decision.allowed) {
              state.blockedCount += 1;
              state.firstBlockedReason ??= decision.reason;
              return;
            }

            await bucket.take();
            const probe = await probeAddress(address, port, {
              timeoutMs: env.DISCOVERY_PROBE_TIMEOUT_MS,
              readBannerFor: bannerPorts.has(port),
              bannerMaxBytes: env.DISCOVERY_BANNER_MAX_BYTES,
            });
            state.probesDone += 1;
            if (probe.reachable) reachableAddresses.add(address);

            // One PTR per reachable address, on its first port only: the answer
            // belongs to the host, and repeating it per port is resolver spam.
            let ptr: string | null = null;
            if (probe.reachable && env.DISCOVERY_REVERSE_DNS && port === ports[0]) {
              ptr = await reverseDns(address);
            }

            buffer.push({
              scanId,
              tenantId: scanTenantId,
              address,
              port,
              reachable: probe.reachable,
              errorCode: probe.errorCode,
              latencyMs: probe.latencyMs,
              sshBanner: probe.sshBanner,
              reverseDns: ptr,
              promotionState: ignored.has(`${address}|${port}`) ? "ignored" : "new",
            });
            if (buffer.length >= RESULT_BATCH || Date.now() - lastFlush >= FLUSH_MS) {
              await flush();
            }
          }),
        ),
      ),
    );

    await flush();

    const cancelled = entry.cancelRequested && !state.deadlineHit;
    const status = cancelled ? "cancelled" : state.deadlineHit ? "timeout" : "completed";
    const error = state.deadlineHit
      ? `Stopped after DISCOVERY_SCAN_TIMEOUT_MS (${env.DISCOVERY_SCAN_TIMEOUT_MS} ms)`
      : cancelled
        ? lease.lost
          ? "Stopped: another process holds the lock for this range"
          : "Cancelled by operator"
        : state.blockedCount > 0 && state.firstBlockedReason
          ? `${state.blockedCount} probe target(s) skipped by policy: ${state.firstBlockedReason}`
          : null;

    await prisma.discoveryScan.update({
      where: { id: scanId },
      data: {
        status,
        finishedAt: new Date(),
        probesDone: state.probesDone,
        reachableCount: reachableAddresses.size,
        error,
      },
    });

    await writeAuditDirect({
      ctx: { actorId: null, actorEmail: "system", ip: null },
      category: "security",
      action: "discovery.scan_finish",
      entity: "DiscoveryScan",
      entityId: String(scanId),
      after: {
        scanId,
        cidr: canonical,
        status,
        probesDone: state.probesDone,
        resultsWritten: state.written,
        reachableAddresses: reachableAddresses.size,
        blockedByPolicy: state.blockedCount,
        ...(error ? { error } : {}),
      },
    });

    await annotateKnownServers(scanId);
  } finally {
    if (entry.leaseTimer) clearInterval(entry.leaseTimer);
    entry.leaseTimer = null;
    running.delete(scanId);
    await releaseJobLock(lockName).catch(() => undefined);
  }
}

/**
 * Denormalise `knownServerId` when a scan finishes, so an operator triaging
 * results sees "already in inventory" without promoting anything first.
 * Matched on the Server's ip only: hostnames lie, and an address is what the
 * scan actually observed.
 */
export async function annotateKnownServers(scanId: number): Promise<number> {
  const rows = await prisma.discoveryResult.findMany({
    where: { scanId, reachable: true },
    select: { address: true },
    distinct: ["address"],
  });
  if (rows.length === 0) return 0;
  const mspOn = await isMspEnabled();
  const scanRow = mspOn
    ? await prisma.discoveryScan.findUnique({ where: { id: scanId }, select: { tenantId: true } })
    : null;
  const servers = await prisma.server.findMany({
    where: {
      deletedAt: null,
      ip: { in: rows.map((r) => r.address) },
      ...(scanRow ? { tenantId: scanRow.tenantId } : {}),
    },
    select: { id: true, ip: true },
  });
  const byIp = new Map<string, number>();
  for (const s of servers) {
    if (s.ip) byIp.set(normalizeAddress(s.ip), s.id);
  }
  let updated = 0;
  for (const [ip, serverId] of byIp) {
    const res = await prisma.discoveryResult.updateMany({
      where: { scanId, address: ip, knownServerId: null },
      data: { knownServerId: serverId },
    });
    updated += res.count;
  }
  return updated;
}

// ── limits, for GET /discovery/limits ────────────────────────────────────────

export interface DiscoveryLimits {
  enabled: boolean;
  /** Raw DISCOVERY_ALLOWED_CIDRS entries; empty means "private space only". */
  allowedCidrs: string[];
  maxScanAddresses: number;
  probeTimeoutMs: number;
  maxConcurrency: number;
  maxProbesPerSecond: number;
  scanTimeoutMs: number;
  bannerMaxBytes: number;
  reverseDns: boolean;
  maxPortsPerScan: number;
  runningLocally: number;
}

/**
 * What this install will and will not scan. The UI renders it next to the CIDR
 * field so the ceiling is visible before a request is refused, and so an
 * operator can tell "discovery is off" apart from "that range is refused".
 */
export function discoveryLimits(): DiscoveryLimits {
  return {
    enabled: env.DISCOVERY_ENABLED,
    allowedCidrs: getDiscoveryPolicy().allowRanges.map((r) => r.raw),
    maxScanAddresses: env.DISCOVERY_MAX_SCAN_ADDRESSES,
    probeTimeoutMs: env.DISCOVERY_PROBE_TIMEOUT_MS,
    maxConcurrency: env.DISCOVERY_MAX_CONCURRENCY,
    maxProbesPerSecond: env.DISCOVERY_MAX_PROBES_PER_SECOND,
    scanTimeoutMs: env.DISCOVERY_SCAN_TIMEOUT_MS,
    bannerMaxBytes: env.DISCOVERY_BANNER_MAX_BYTES,
    reverseDns: env.DISCOVERY_REVERSE_DNS,
    maxPortsPerScan: MAX_PORTS_PER_SCAN,
    runningLocally: localRunningCount(),
  };
}
