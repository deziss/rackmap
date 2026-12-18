import type { ServerMetricsDto, ProcInfo, GpuInfo, GpuProc, DiskInfo, NetInfo, GpuReading } from "@inv/shared";
import { env } from "../env.js";
import { connectToServer, SshError } from "./ssh.service.js";
import { formatStorageBytes } from "./discovery.service.js";
import { buildGpuProbeScript } from "./gpu/vendor-script.js";
import { parseGpuCollectOutput } from "./gpu/collect.service.js";

// One combined command, section-delimited, to minimize round-trips.
// Network is sampled twice ~1s apart so we can report bytes/sec server-side.
const METRICS_CMD = [
  'echo "===CPU==="', "cat /proc/loadavg", "nproc",
  'echo "===MEM==="', "free -m | awk 'NR==2{print $3, $2}'",
  'echo "===TOPCPU==="', "ps -eo pid,comm,pcpu,pmem --sort=-pcpu | head -n 11 | tail -n +2",
  'echo "===TOPMEM==="', "ps -eo pid,comm,pcpu,pmem --sort=-pmem | head -n 11 | tail -n +2",
  'echo "===DISK==="', "df -P -B1 | tail -n +2",
  'echo "===NET1==="', "cat /proc/net/dev | tail -n +3",
  "sleep 1",
  'echo "===NET2==="', "cat /proc/net/dev | tail -n +3",
  // Negotiated link speed per interface, so the UI can show traffic as a
  // percentage of the pipe. Empty for veth/lo/wireless, which is informative —
  // the UI then falls back to scaling against the busiest interface.
  'echo "===NETSPEED==="',
  'for f in /sys/class/net/*/speed; do [ -r "$f" ] || continue; n=$(basename "$(dirname "$f")"); v=$(cat "$f" 2>/dev/null); [ -n "$v" ] && echo "$n $v"; done; true',
  // GPU: delegated to the multi-vendor read-only probe (services/gpu). The
  // quick profile skips the cheap-but-slower extras (kernel-log XID scan, AMD
  // sysfs walk) that the periodic sampler has time for, because this path runs
  // inside the interactive metrics timeout. It emits its own section markers
  // (===GPUCAP===, ===GPUNVML===, …) which parseGpuCollectOutput() consumes.
  buildGpuProbeScript({ quick: true, budgetSeconds: gpuQuickBudgetSeconds() }),
  'echo "===END==="',
].join("\n");

/**
 * Wall-clock budget for the GPU probe inside the metrics round-trip. The
 * non-GPU part of the script sleeps ~1s, and the caller aborts the whole exec at
 * METRICS_SSH_TIMEOUT_MS + 2s, so the GPU block must finish well inside that.
 */
function gpuQuickBudgetSeconds(): number {
  return Math.max(2, Math.min(8, Math.floor(env.METRICS_SSH_TIMEOUT_MS / 1000) - 3));
}

const PSEUDO_FS = new Set(["tmpfs", "devtmpfs", "udev", "overlay", "squashfs"]);

/**
 * The legacy summary view of a GPU reading. `GpuInfo` cannot express "unknown",
 * so an unreadable field becomes 0 here exactly as it did before GPU detail
 * existed; the honest value is in `ServerMetricsDto.gpuDetail`, which is what the
 * GPU-aware UI renders.
 */
function toLegacyGpu(g: GpuReading): GpuInfo {
  return {
    index: g.index,
    name: g.name || `GPU ${g.index}`,
    utilPct: g.utilPct ?? 0,
    memUsedMb: g.memUsedMb ?? 0,
    memTotalMb: g.memTotalMb ?? 0,
    tempC: g.tempC,
  };
}

function sections(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current = "";
  for (const line of raw.split("\n")) {
    const m = line.match(/^===([A-Z0-9]+)===$/);
    if (m) { current = m[1]!; out[current] = []; continue; }
    if (current) out[current]!.push(line);
  }
  return out;
}

function parseProcs(lines: string[]): ProcInfo[] {
  const procs: ProcInfo[] = [];
  for (const line of lines) {
    const t = line.trim().split(/\s+/);
    if (t.length < 4) continue;
    const pid = Number(t[0]);
    const mem = Number(t[t.length - 1]);
    const cpu = Number(t[t.length - 2]);
    const comm = t.slice(1, t.length - 2).join(" ");
    if (!Number.isFinite(pid)) continue;
    procs.push({ pid, comm, cpu: Number.isFinite(cpu) ? cpu : 0, mem: Number.isFinite(mem) ? mem : 0 });
  }
  return procs;
}

function parseDisks(lines: string[]): DiskInfo[] {
  const disks: DiskInfo[] = [];
  for (const line of lines) {
    const t = line.trim().split(/\s+/);
    if (t.length < 6) continue;
    const fs = t[0]!;
    if (PSEUDO_FS.has(fs)) continue;
    const total = Number(t[1]);
    const used = Number(t[2]);
    const mount = t.slice(5).join(" ");
    if (mount.startsWith("/proc") || mount.startsWith("/sys") || mount.startsWith("/run") || mount.startsWith("/dev")) continue;
    if (!Number.isFinite(total) || total === 0) continue;
    disks.push({ mount, usedBytes: used, totalBytes: total, pct: Math.round((used / total) * 100) });
  }
  return disks;
}

export function calculateTotalStorageFromMetrics(disks: DiskInfo[]): { totalBytes: number; formatted: string } {
  let totalBytes = 0;
  for (const d of disks) {
    if (d.totalBytes > 0) {
      totalBytes += d.totalBytes;
    }
  }
  return {
    totalBytes,
    formatted: formatStorageBytes(totalBytes),
  };
}

function parseNetSample(lines: string[]): Record<string, { rx: number; tx: number }> {
  const map: Record<string, { rx: number; tx: number }> = {};
  for (const line of lines) {
    const [ifacePart, rest] = line.split(":");
    if (!rest) continue;
    const iface = ifacePart!.trim();
    if (iface === "lo" || !iface) continue;
    const n = rest.trim().split(/\s+/).map(Number);
    // /proc/net/dev: rx bytes = n[0], tx bytes = n[8]
    if (n.length < 9) continue;
    map[iface] = { rx: n[0]!, tx: n[8]! };
  }
  return map;
}

/** `iface <Mbps>` lines from /sys/class/net/[iface]/speed. Non-numeric
 * (unknown, -1) becomes "no speed", same as a missing line. */
function parseNetSpeeds(lines: string[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (const line of lines) {
    const [iface, speed] = line.trim().split(/\s+/);
    if (!iface || !speed) continue;
    const mbps = Number(speed);
    if (Number.isFinite(mbps) && mbps > 0) map[iface] = mbps;
  }
  return map;
}

export function parseNet(s1: string[], s2: string[], speeds: string[]): NetInfo[] {
  const a = parseNetSample(s1);
  const b = parseNetSample(s2);
  const speedMap = parseNetSpeeds(speeds);
  const net: NetInfo[] = [];
  for (const iface of Object.keys(b)) {
    const prev = a[iface];
    const cur = b[iface]!;
    if (!prev) continue;
    net.push({
      iface,
      rxBytesPerSec: Math.max(0, cur.rx - prev.rx),
      txBytesPerSec: Math.max(0, cur.tx - prev.tx),
      rxBytesTotal: cur.rx,
      txBytesTotal: cur.tx,
      speedMbps: speedMap[iface] ?? null,
    });
  }
  return net;
}

function parseMetrics(raw: string): Omit<ServerMetricsDto, "collectedAt"> {
  const s = sections(raw);

  const loadParts = (s.CPU?.[0] ?? "").trim().split(/\s+/);
  const cores = Number(s.CPU?.[1]) || 1;

  const memParts = (s.MEM?.[0] ?? "").trim().split(/\s+/);

  // The GPU probe is a self-contained script with its own markers; hand it the
  // transcript from its first marker onward and let the vendor parsers own it.
  const gpuStart = raw.indexOf("===GPUCAP===");
  const gpu = (gpuStart >= 0 ? parseGpuCollectOutput(raw.slice(gpuStart), { collectedAt: new Date().toISOString() }) : null) ?? {
    gpus: [],
    sources: [],
    noGpuReason: "tool_error" as const,
    notes: ["host returned no GPU section"],
    collectedAt: new Date().toISOString(),
  };
  const gpus = gpu.gpus.map(toLegacyGpu);

  return {
    reachable: true,
    cpu: {
      loadAvg1: Number(loadParts[0]) || 0,
      loadAvg5: Number(loadParts[1]) || 0,
      loadAvg15: Number(loadParts[2]) || 0,
      cores,
    },
    mem: { usedMb: Number(memParts[0]) || 0, totalMb: Number(memParts[1]) || 0 },
    topCpu: parseProcs(s.TOPCPU ?? []),
    topMem: parseProcs(s.TOPMEM ?? []),
    disks: parseDisks(s.DISK ?? []),
    net: parseNet(s.NET1 ?? [], s.NET2 ?? [], s.NETSPEED ?? []),
    gpus,
    // Per-process owners, still attached to the GPU they belong to in
    // gpuDetail; flattened here for the summary view that already existed.
    // GpuProc.memMb cannot be null, so an unreported figure becomes 0 as before.
    gpuProcs: gpu.gpus.flatMap((g) => g.processes.map((p) => ({ pid: p.pid, name: p.name, memMb: p.memMb ?? 0 }))),
    hasGpu: gpus.length > 0,
    gpuDetail: gpu.gpus,
    gpuSources: gpu.sources,
    gpuNotes: gpu.notes,
    gpuNoGpuReason: gpu.noGpuReason,
  };
}

/** SSH into a server, collect resource metrics, parse to a typed DTO. Throws SshError on failure. */
export async function fetchMetrics(serverId: number, overridePassword?: string): Promise<ServerMetricsDto> {
  const { client } = await connectToServer(serverId, overridePassword);

  return new Promise<ServerMetricsDto>((resolve, reject) => {
    let stdout = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.end();
      reject(new SshError("unreachable", "Metrics collection timed out"));
    }, env.METRICS_SSH_TIMEOUT_MS + 2000); // +2s over the in-command sleep

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      fn();
    };

    client.exec(METRICS_CMD, (err, stream) => {
      if (err) { finish(() => reject(new SshError("unreachable", err.message))); return; }
      stream
        .on("data", (d: Buffer) => { stdout += d.toString("utf8"); })
        .on("close", () => {
          finish(() => {
            try {
              resolve({ ...parseMetrics(stdout), collectedAt: new Date().toISOString() });
            } catch (e) {
              reject(new SshError("unreachable", `Failed to parse metrics: ${(e as Error).message}`));
            }
          });
        });
      stream.stderr.on("data", () => { /* ignore stderr noise (e.g. nvidia-smi absent) */ });
    });
  });
}
