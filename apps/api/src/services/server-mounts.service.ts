/**
 * T5 `files` (fm-view) — read-only mount / block-device view of a managed
 * server (the "show block or other type of files" requirement, resolved to
 * METADATA ONLY: see the rules below).
 *
 * One SSH round-trip, exact house command shapes (copied from
 * `services/metrics.service.ts` `df -P -B1` and `services/discovery.service.ts`
 * `lsblk -b -d -o …` — no new probing invented):
 *
 *   LC_ALL=C df -P -B1
 *   LC_ALL=C lsblk -b -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE
 *
 * Framing: `===DISK=== … ===DISKEND===` / `===BLK=== … ===BLKENDE===`, each
 * payload line base64'd — a hostile PATH/locale, a mountpoint that literally
 * contains "===" or a CRLF game cannot corrupt the parse: we decode locally,
 * the target never echoes our markers. `LC_ALL=C` forces stable columns.
 *
 * Rules this file exists to enforce:
 *  - READ-ONLY BY CONSTRUCTION: no code path here opens, writes or modifies
 *    anything on the target. Raw block devices surface as metadata rows
 *    (`devices[]`, lsblk TYPE) and are never browsable or editable — the UI
 *    says so in the row and in docs/files.md.
 *  - Pseudofilesystems (proc/tmpfs/overlay/…) and anything under
 *    /proc /sys /dev /run /boot are filtered out of `entries`: RackMap
 *    refuses to register a root there anyway (files.service registration
 *    validation), and surfacing them as "browse" candidates would be a lie.
 *  - Probe results cache per server for 60 s with a 5 s anti-stampede floor,
 *    so an operator flicking between mount views never fan-outs SSH sessions.
 *    Failures surface as `transport:"error"` + a scrubbed `note`; a stale good
 *    snapshot keeps rendering under the error banner.
 *  - Everything the client may see goes through `safeErrorDetail`.
 *  - Agentless: this runs over the same SSH credentials connectToServer()
 *    already resolves. No collector is installed, ever.
 */
import type { Client } from "ssh2";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { connectToServer } from "./ssh.service.js";
import { safeErrorDetail } from "../lib/files/types.js";

export type MountTransport = "ok" | "partial" | "error";

export interface ServerMountEntry {
  /** df source column, or /dev/<name> for lsblk rows. */
  device: string;
  fstype: string;
  mountpoint: string | null;
  sizeBytes: number | null;
  usedBytes: number | null;
  availBytes: number | null;
  usePct: number | null;
  /** "filesystem" = a mounted df row; "device" rows live in `devices` only. */
  kind: "filesystem";
}

export interface ServerDeviceEntry {
  device: string;
  fstype: string;
  mountpoint: string | null;
  sizeBytes: number | null;
  /** lsblk TYPE: disk | part | rom | lvm | crypt | … */
  deviceType: string;
  /** Always false by policy: devices are metadata, never browsable. */
  browsable: false;
}

export interface ServerMountsResult {
  target: { id: number; hostname: string };
  transport: MountTransport;
  /** ISO time of the actual probe (a cache hit carries the original time). */
  probedAt: string;
  cached: boolean;
  dfOk: boolean;
  lsblkOk: boolean;
  /** Credential-free one-liner when (part of) the probe failed. */
  note: string | null;
  /** Mounted real filesystems — "Browse this mount" applies to these. */
  entries: ServerMountEntry[];
  /** Everything lsblk saw that is not a browsable filesystem — metadata only. */
  devices: ServerDeviceEntry[];
}

/**
 * Never storage an operator browses; mirrors fm-core's registration refusal
 * prefixes. `df -P` has no type column, so classification works from the
 * SOURCE token as well as from lsblk's fstype when we have one — it errs by
 * HIDING a row (the row can still be registered as a root by path), which is
 * the safe direction for a "browse this" affordance.
 */
const PSEUDO_FSTYPES = new Set([
  "proc", "sysfs", "devfs", "devtmpfs", "tmpfs", "devpts", "autofs", "cgroup", "cgroup2", "pstore",
  "securityfs", "debugfs", "tracefs", "configfs", "fusectl", "mqueue", "hugetlbfs", "bpf", "ramfs",
  "binfmt_misc", "sunrpc", "rpc_pipefs", "nsfs", "overlay", "squashfs", "none", "udev", "shm",
]);
/** df SOURCE tokens that are kernel interfaces rather than storage. */
const PSEUDO_SOURCES = PSEUDO_FSTYPES;
/** Mountpoint prefixes RackMap refuses to register a root under (fm-core rule). */
export const PSEUDO_DEVICE_PREFIXES = ["/proc", "/sys", "/dev", "/run", "/boot", "/snap"];
/** Container-managed trees: the files underneath belong to an image, not the host. */
const PSEUDO_MOUNT_CONTAINERS = ["/var/lib/docker/", "/var/lib/kubelet/", "/var/lib/containers/"];

const under = (prefixes: string[], p: string): boolean =>
  prefixes.some((pre) => p === pre || p.startsWith(`${pre}/`) || (pre.endsWith("/") && p.startsWith(pre)));

export function isPseudoFilesystem(fstype: string, device: string, mountpoint: string | null): boolean {
  const low = (fstype || "").toLowerCase();
  if (PSEUDO_FSTYPES.has(low)) return true;
  if (low.startsWith("cgroup")) return true;
  const dev = (device || "").trim();
  const devLow = dev.toLowerCase();
  if (PSEUDO_SOURCES.has(devLow) || devLow.startsWith("fuse.")) return true;
  // A df source with no "/" and no ":" is not a device, not `host:/share` and
  // not a zfs dataset (`pool/ds`) — i.e. it is not storage RackMap can browse.
  if (dev && !dev.includes("/") && !dev.includes(":")) return true;
  const mp = mountpoint || "";
  return under(PSEUDO_DEVICE_PREFIXES, mp) || under(PSEUDO_MOUNT_CONTAINERS, mp);
}

/* ── parsers (pure; unit-tested against canned fixtures) ────────────────── */

function num(v: string | undefined): number | null {
  if (v === undefined || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * `df -P -B1` — POSIX guarantees a header then
 * `Filesystem 1B-blocks Used Available Capacity Mounted-on`. Capacity carries
 * `%` and may be `-` when unknown → usePct=null (an unknown utilisation is
 * never reported as 0%). Mountpoints with spaces (bind mounts of oddly-named
 * dirs) re-join the tail beyond six columns.
 */
export function parseDfOutput(stdout: string): { entries: ServerMountEntry[]; ok: boolean } {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("df:"));
  const entries: ServerMountEntry[] = [];
  let sawData = false;
  for (const line of lines) {
    const cols = line.split(/ +/);
    if (cols[0] === "Filesystem") continue;
    if (cols.length < 6) continue;
    sawData = true;
    const device = cols[0]!;
    const pctRaw = (cols[4] ?? "").replace(/%$/, "");
    const pct = Number(pctRaw);
    const mountpoint = cols.slice(5).join(" ");
    entries.push({
      device,
      fstype: "",
      mountpoint,
      sizeBytes: num(cols[1]),
      usedBytes: num(cols[2]),
      availBytes: num(cols[3]),
      usePct: Number.isFinite(pct) && String(pct) === pctRaw ? Math.round(pct) : null,
      kind: "filesystem",
    });
  }
  return { entries, ok: sawData };
}

/**
 * `lsblk -b -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE`: one row per top-level
 * device. Columns 1-3 never contain whitespace; 4-5 can (mountpoints such as
 * `/mnt/My Data`). Anchor: from the first token starting with `/` to the end is
 * `MOUNTPOINT [FSTYPE]`; a known fstype token at the very end separates from
 * the mountpoint. NAME must be a plain device token or the row is dropped —
 * refusing beats surfacing garbage.
 */
const KNOWN_FSTYPE_RE =
  /^(ext[234]|xfs|btrfs|zfs|f2fs|jfs|reiserfs|ntfs(?:3g)?|exfat|vfat|fat(?:32|16|12)?|iso9660|udf|swap|(nfs|nfs4|cifs|smb3?|glusterfs|fuse(?:\.[\w-]+)?|cephfs|sshfs|9p|virtiofs)(?:4|3)?|tmpfs|squashfs|overlay|crypto_LUKS|luks|LVM2_member|linux_raid_member|isw_raid_member|zfs_member|gpt|dos|minix)$/i;

export function parseLsblkOutput(stdout: string): { entries: ServerDeviceEntry[]; ok: boolean } {
  const out: ServerDeviceEntry[] = [];
  let sawData = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    const cols = line.trim().split(/\s+/);
    if (cols[0] === "NAME") continue;
    if (cols.length < 3) continue;
    const name = cols[0] ?? "";
    if (!/^[\w.:+/-]+$/.test(name)) continue;
    const size = cols[1];
    const type = (cols[2] ?? "").toLowerCase();
    if (!/^(disk|part|rom|ram|loop|crypt|lvm|md|raid[0-9]*|dm)$/.test(type)) continue;
    sawData = true;
    let mountpoint: string | null = null;
    let fstype = "";
    const tail = cols.slice(3);
    const mpStart = tail.findIndex((tok) => tok.startsWith("/"));
    if (mpStart >= 0) {
      const last = tail[tail.length - 1] ?? "";
      if (tail.length > 1 && KNOWN_FSTYPE_RE.test(last) && last !== tail[mpStart]) {
        fstype = last;
        mountpoint = tail.slice(mpStart, tail.length - 1).join(" ");
      } else {
        mountpoint = tail.slice(mpStart).join(" ");
      }
    } else if (tail.length > 0 && KNOWN_FSTYPE_RE.test(tail[tail.length - 1] ?? "")) {
      fstype = tail[tail.length - 1]!;
    }
    out.push({
      device: name.startsWith("/") ? name : `/dev/${name}`,
      fstype,
      mountpoint,
      sizeBytes: num(size),
      deviceType: type,
      browsable: false,
    });
  }
  return { entries: out, ok: sawData };
}

/**
 * Join df + lsblk by MOUNTPOINT, not by device name: `df` reports the
 * partition (`/dev/sda1`) while `lsblk -d` reports the whole disk
 * (`sda`/`/dev/sda`) unless the filesystem sits on the raw device, so a
 * device-name join would match almost nothing. A mountpoint match is what the
 * operator actually sees: `lsblk` then supplies the missing FSTYPE (df -P has
 * no type column) and a whole-device size fallback. lsblk rows that no df row
 * claimed stay in `devices` as metadata, always `browsable: false`.
 */
export function mergeMounts(
  df: { entries: ServerMountEntry[]; ok: boolean },
  lsblk: { entries: ServerDeviceEntry[]; ok: boolean },
): { entries: ServerMountEntry[]; devices: ServerDeviceEntry[] } {
  const byMountpoint = new Map<string, ServerDeviceEntry>();
  for (const d of lsblk.entries) if (d.mountpoint) byMountpoint.set(d.mountpoint, d);
  const claimed = new Set<ServerDeviceEntry>();
  const entries: ServerMountEntry[] = [];
  for (const e of df.entries) {
    const dev = e.mountpoint ? byMountpoint.get(e.mountpoint) : undefined;
    const row: ServerMountEntry = {
      ...e,
      fstype: e.fstype || dev?.fstype || "",
      sizeBytes: e.sizeBytes ?? dev?.sizeBytes ?? null,
    };
    if (isPseudoFilesystem(row.fstype, row.device, row.mountpoint)) continue;
    if (dev) claimed.add(dev);
    entries.push(row);
  }
  const devices = lsblk.entries
    .filter((d) => !claimed.has(d))
    .map((d) => ({ ...d }))
    .sort((a, b) => a.device.localeCompare(b.device));
  entries.sort((a, b) => (a.mountpoint ?? "~").localeCompare(b.mountpoint ?? "~"));
  return { entries, devices };
}

/* ── probe (executed over the house SSH seam) ───────────────────────────── */

/** Base64 per line keeps framing honest against hostile content (see header). */
export const MOUNTS_CMD = [
  'echo "===DISK==="',
  "LC_ALL=C df -P -B1 2>/dev/null | tail -n +2 | while IFS= read -r _l; do printf '%s\\n' \"$_l\" | base64 -w0; echo; done",
  'echo "===DISKEND==="',
  'echo "===BLK==="',
  "LC_ALL=C lsblk -b -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE 2>/dev/null | tail -n +2 | while IFS= read -r _l; do printf '%s\\n' \"$_l\" | base64 -w0; echo; done",
  'echo "===BLKENDE==="',
].join("; ");

function framed(stdout: string): { df: string | null; blk: string | null } {
  const section = (start: string, end: string): string | null => {
    const s = stdout.indexOf(start);
    const e = stdout.indexOf(end);
    if (s === -1 || e === -1 || e <= s) return null;
    const lines = stdout
      .slice(s + start.length, e)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && /^[A-Za-z0-9+/=]+$/.test(l))
      .map((l) => {
        try {
          return Buffer.from(l, "base64").toString("utf8");
        } catch {
          return null;
        }
      })
      .filter((l): l is string => l !== null);
    return lines.join("\n");
  };
  return { df: section("===DISK===", "===DISKEND==="), blk: section("===BLK===", "===BLKENDE===") };
}

/** Pure: canned stdout → result. Exported for the fixture tests. */
export function buildMountsResult(target: { id: number; hostname: string }, stdout: string): Omit<ServerMountsResult, "cached"> {
  const { df, blk } = framed(stdout);
  const d = parseDfOutput(df ?? "");
  const b = parseLsblkOutput(blk ?? "");
  if (!d.ok && !b.ok) throw new Error("the server reported neither a filesystem table nor a device table (df and lsblk both failed?)");
  const merged = mergeMounts(d, b);
  const notes: string[] = [];
  if (!d.ok) notes.push("df failed; sizes shown are unallocated device totals and the usage columns are empty");
  if (!b.ok) notes.push("lsblk is not installed on this server; devices without a mount point are hidden");
  return {
    target,
    transport: d.ok && b.ok ? "ok" : "partial",
    probedAt: new Date().toISOString(),
    dfOk: d.ok,
    lsblkOk: b.ok,
    note: notes.join("; ") || null,
    ...merged,
  };
}

/** exec one command with a hard timeout; the channel is killed, never left draining. */
function execOnce(client: Client, command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("mount probe timed out")), timeoutMs);
    client.exec(command, (err, stream) => {
      if (err) return fail(new Error("remote exec failed"));
      stream.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
        if (stdout.length > 4_000_000) {
          stream.close();
          fail(new Error("mount probe output unexpectedly large"));
        }
      });
      stream.on("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(stdout);
      });
      stream.stderr.on("data", () => {
        /* stderr noise (lsblk absent etc.) is expected; the frames decide */
      });
    });
  });
}

/* ── cache ──────────────────────────────────────────────────────────────── */

const CACHE_TTL_MS = 60_000;
const MIN_PROBE_SPACING_MS = 5_000;

interface CacheRow {
  at: number;
  value: ServerMountsResult;
}
/**
 * Keyed `${tenantId}:${serverId}`, NOT serverId alone. The hit below is returned
 * BEFORE the tenant-scoped `findFirst`, so a bare-id key let tenant A read
 * tenant B's mount table (hostnames + every mount path) for up to CACHE_TTL_MS
 * simply by asking for the same numeric id.
 */
const cache = new Map<string, CacheRow>();
const lastProbeStarted = new Map<string, number>();

/** Test seam: drop every cached probe and spacing stamp. */
export function clearMountsCache(): void {
  cache.clear();
  lastProbeStarted.clear();
}

export class ServerNotFoundError extends Error {
  readonly code = "SERVER_NOT_FOUND";
  constructor() {
    super("Server not found");
    this.name = "ServerNotFoundError";
  }
}

/**
 * `tenantId === 0` is this module's sentinel for "MSP off, no scoping" (see
 * `scopedTenantId` in modules/files/shared.ts), so the falsy test is load-bearing
 * rather than a bug — a tenant can never actually be numbered 0.
 */
function tenantFilter(tenantId: number) {
  return tenantId ? { tenantId } : {};
}

/**
 * Cached entry point (the mounts route funnels here). Errors are cached too —
 * but a previously-good snapshot keeps its rows so the UI shows data under a
 * warning banner instead of a blank table.
 */
export async function getServerMounts(serverId: number, tenantId: number, opts: { refresh?: boolean } = {}): Promise<ServerMountsResult> {
  const now = Date.now();
  const key = `${tenantId}:${serverId}`;
  const hit = cache.get(key);
  if ((!opts.refresh || !hit) && hit && now - hit.at < CACHE_TTL_MS) return { ...hit.value, cached: true };
  if (hit && now - (lastProbeStarted.get(key) ?? 0) < MIN_PROBE_SPACING_MS) {
    // A probe just ran (or someone refresh-hammers): serve what we have.
    return { ...hit.value, cached: true };
  }
  const server = await prisma.server.findFirst({
    where: { id: serverId, deletedAt: null, ...tenantFilter(tenantId) },
    select: { id: true, hostname: true },
  });
  if (!server) throw new ServerNotFoundError();
  lastProbeStarted.set(key, now);
  const target = { id: server.id, hostname: server.hostname };
  try {
    const { client } = await connectToServer(serverId);
    let stdout: string;
    try {
      stdout = await execOnce(client, MOUNTS_CMD, env.FILES_SSH_TIMEOUT_MS + 5000);
    } finally {
      try {
        client.end();
      } catch {
        /* already closed */
      }
    }
    const built = buildMountsResult(target, stdout);
    const row: CacheRow = { at: Date.now(), value: { ...built, cached: false } };
    cache.set(key, row);
    return row.value;
  } catch (err) {
    const note = safeErrorDetail(err, "mount probe failed");
    if (hit && hit.value.entries.length + hit.value.devices.length > 0) {
      const stale: CacheRow = {
        at: hit.at,
        value: { ...hit.value, transport: "error", note: `${note} (showing the last good snapshot)` },
      };
      cache.set(key, stale);
      return { ...stale.value, cached: true };
    }
    const row: CacheRow = {
      at: Date.now(),
      value: {
        target,
        transport: "error",
        probedAt: new Date().toISOString(),
        cached: false,
        dfOk: false,
        lsblkOk: false,
        note: `${note}. Check that sshd is running and RackMap's stored credential for this server is valid.`,
        entries: [],
        devices: [],
      },
    };
    cache.set(key, row);
    return row.value;
  }
}
