/**
 * The collector: run the fixed probe over SSH, cap the transcript, then merge
 * every section into normalized `GpuReading`s.
 *
 * Degradation contract (the property the whole feature rests on):
 *
 *   - Host has no GPU            → gpus=[] and noGpuReason="no_gpu_devices".
 *   - Host has a GPU but a tool is missing, hung or broken
 *                                → the sections it did not fill stay null, and
 *                                  the reading still exists.
 *   - Vendor output is garbage or truncated
 *                                → the affected rows are dropped, a note says
 *                                  so, and nothing panics. The transcript cap
 *                                  also reports output_truncated explicitly.
 *   - SSH fails                  → SshError propagates to the caller exactly as
 *                                  fetchMetrics() already behaves; the sampler
 *                                  records the failure and moves on.
 *
 * Nothing in this file invents a value: a field nobody reported is null, and no
 * collector error is ever reported to the UI as a 0% utilization reading.
 */
import { connectToServer, SshError } from "../ssh.service.js";
import { env } from "../../env.js";
import type { GpuCollectResult, GpuReading, GpuNoGpuReason, GpuSource } from "@inv/shared";
import { buildGpuProbeScript, GPU_COLLECT_MAX_OUTPUT_BYTES } from "./vendor-script.js";
import {
  mergeReading,
  parseDcgmDiscovery,
  parseDcgmDmon,
  parseNvidiaComputeApps,
  parseNvidiaCsv,
  parseNvidiaEcc,
  parseNvidiaNvlink,
  parseXidLog,
  nvlinkBandwidthGbPerSec,
  type DcgmRow,
} from "./nvidia-parse.js";
import { parseAmdSmiCsv, parseAmdSysfs, parseRocmSmiCsv, identityOnlyRow } from "./amd-parse.js";
import { parseIntelGpuTop, parsePciDisplayDevices, parseXpuList, parseXpuSmi } from "./intel-parse.js";
import { blankReading, MAX_PARSE_LINES } from "./parse-util.js";

/**
 * Splits the section-delimited transcript. Section names are `[A-Z0-9]+` only,
 * so a line of vendor output that happens to contain `===` cannot start a fake
 * section unless it is exactly a marker all by itself.
 */
export function sections(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current = "";
  for (const line of raw.split("\n").slice(0, MAX_PARSE_LINES * 20)) {
    const m = line.match(/^===([A-Z0-9]+)===\s*$/);
    if (m) {
      current = m[1]!;
      out[current] ??= [];
      continue;
    }
    if (current) {
      const bucket = out[current]!;
      if (bucket.length < MAX_PARSE_LINES) bucket.push(line);
    }
  }
  return out;
}

const SOURCE_ORDER: GpuSource[] = ["dcgm", "nvidia-smi", "rocm-smi", "amd-sysfs", "intel_gpu_top", "xpu-smi", "none"];

function capabilityFlags(lines: string[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const line of lines) {
    const m = line.trim().match(/^([A-Z_]+)=(\d)$/);
    if (m) out[m[1]!] = m[2] === "1";
  }
  return out;
}

const NV_DOMAIN = (pci: string | null): string | null => pci;

/**
 * A tool that says out loud that it sees no supported device. Distinguishes
 * "the driver was asked and answered none" from "the driver failed to answer",
 * which is the difference between a CPU-only host and a broken SSH user.
 */
function explicitNoDevices(s: Record<string, string[]>): boolean {
  const NO_DEVICES = /no (?:supported )?(?:gpu |devices? )*(?:were )?(?:found|supported)|no gpu devices|no devices were found/i;
  for (const name of ["GPUNVML", "GPUDCGM", "GPUROCM", "GPUAMDSMI", "GPUNTL", "GPUXPU"] as const) {
    for (const line of s[name] ?? []) if (NO_DEVICES.test(line)) return true;
  }
  return false;
}

/** Matches a `PCI:`-keyed health block to a GPU row. */
function healthKeyFor(g: GpuReading): string | null {
  return NV_DOMAIN(g.pci);
}

export interface ParseGpuOutputOptions {
  /** Collected-at stamp (caller supplies it so the parse stays pure). */
  collectedAt: string;
  /** Set when the SSH transcript hit the byte cap. */
  truncated?: boolean;
}

/**
 * Pure function: transcript in, readings out. Exported for the fixture tests —
 * every vendor path in the package is testable against captured text with no
 * SSH and no database.
 */
export function parseGpuCollectOutput(raw: string, opts: ParseGpuOutputOptions): GpuCollectResult {
  const notes: string[] = [];
  const s = sections(raw);
  const cap = capabilityFlags(s.GPUCAP ?? []);
  const sources = new Set<GpuSource>();

  if (opts.truncated) notes.push(`SSH output exceeded ${GPU_COLLECT_MAX_OUTPUT_BYTES} bytes and was cut short`);

  // A transcript with no GPUCAP section at all means the script never got to
  // run (shell too exotic, exec refused, connection cut at once). Report it as
  // a tool error rather than as "0 GPUs", which would look like a healthy host.
  if (!s.GPUCAP) {
    return {
      gpus: [],
      sources: [],
      noGpuReason: opts.truncated ? "output_truncated" : "tool_error",
      notes: notes.length ? notes : ["host produced no GPU capability section"],
      collectedAt: opts.collectedAt,
    };
  }

  // ── NVIDIA ───────────────────────────────────────────────────────────────
  const byIndex = new Map<number, GpuReading>();
  const byIdentity = new Map<string, GpuReading>();
  const put = (g: GpuReading) => {
    const existing = byIdentity.get(g.uuidSource === "index" ? `idx:${g.index}` : (g.uuid ?? g.pci ?? `idx:${g.index}`));
    if (existing) {
      mergeReading(existing, g);
      byIndex.set(existing.index, existing);
      return existing;
    }
    byIndex.set(g.index, g);
    byIdentity.set(g.uuidSource === "index" ? `idx:${g.index}` : (g.uuid ?? g.pci ?? `idx:${g.index}`), g);
    return g;
  };

  if (cap.NVML) {
    const csv = parseNvidiaCsv(s.GPUNVML ?? []);
    for (const g of csv.gpus) put(g);
    if (csv.note) notes.push(csv.note);
    if (csv.gpus.length > 0) sources.add("nvidia-smi");
  }

  // DCGM: merged on top of whatever nvidia-smi produced (richer ECC/health), or
  // used alone on a host where nvidia-smi exists only as a stub. A host engine
  // that is not running answers nothing, so this block is simply skipped.
  const dcgmRows = cap.DCGM ? parseDcgmDmon(s.GPUDCGM ?? []) : new Map<number, DcgmRow>();
  if (dcgmRows.size > 0) {
    sources.add("dcgm");
    const discovery = parseDcgmDiscovery(s.GPUDCGM ?? []);
    for (const [entityId, row] of dcgmRows) {
      // dmon identifies GPUs by numeric entity id; discovery maps it to the
      // uuid/pci our CSV rows already carry, so health lands on the right card.
      const info = discovery.get(entityId);
      let target: GpuReading | undefined;
      if (info) {
        target = [...byIdentity.values()].find(
          (g) => (info.uuid && g.uuid && g.uuid.toLowerCase() === info.uuid.toLowerCase()) || (info.pci && g.pci === info.pci),
        );
        if (!target) {
          target = put({
            ...blankReading(entityId - 1, "nvidia", "dcgm"),
            ...row.reading,
            uuid: info.uuid,
            pci: info.pci,
            name: info.name,
            uuidSource: info.uuid ? "uuid" : info.pci ? "pci" : "index",
          });
        }
      } else {
        target = byIndex.get(entityId - 1) ?? put({ ...blankReading(entityId - 1, "nvidia", "dcgm"), name: `DCGM entity ${entityId}` });
      }
      const hadEcc = target.ecc;
      mergeReading(target, row.reading);
      target.source = "dcgm";
      if (row.reading.healthAvailable) target.healthAvailable = true;
      if (!hadEcc) {
        target.healthAvailable = target.healthAvailable || row.reading.healthAvailable === true;
        if (row.reading.ecc) target.ecc = row.reading.ecc;
      }
      // NVLink: DCGM only reports throughput and error counters, not link
      // state. A link reporting zero throughput with errors set is "Down".
      if (nvlinkBandwidthGbPerSec(row) !== null) {
        target.nvlinkSupported = true;
        target.nvlinkBandwidthGbPerSec = nvlinkBandwidthGbPerSec(row) ?? target.nvlinkBandwidthGbPerSec;
        if (target.nvlink.length === 0) {
          target.nvlink = [...row.throughput.keys()].sort((a, b) => a - b).map((link) => ({
            link,
            // Throughput alone cannot prove a link is up; only an error counter
            // or a zero-with-traffic host lets us say anything, so state stays
            // null (unknown) unless nvidia-smi nvlink already filled it.
            state: null,
            generation: null,
            laneWidth: null,
            speedGbPerSec: row.throughput.get(link) ?? null,
            remote: null,
          }));
        }
      }
      if (row.nvlinkErrors && row.nvlinkErrors > 0) {
        target.nvlinkDegraded = true;
        target.nvlinkSupported = true;
      }
    }
  }

  // NVIDIA ECC verbose block.
  if (cap.NVML && (s.GPUNVMLECC?.length ?? 0) > 0) {
    const ecc = parseNvidiaEcc(s.GPUNVMLECC!);
    for (const [key, entry] of ecc) {
      if (!entry.ecc) continue;
      const target =
        [...byIdentity.values()].find((g) => g.pci && (g.pci.endsWith(`:${key}`) || g.pci === key)) ??
        (byIndex.size === 1 ? [...byIdentity.values()][0] : byIndex.get(Number(key)));
      if (!target) continue;
      target.ecc = entry.ecc;
      target.healthAvailable = true;
      const vol = entry.ecc.volatile;
      if (vol) {
        target.eccCorrectable = vol.correctable;
        target.eccUncorrectable = vol.uncorrectable;
      }
    }
  }

  // NVIDIA NVLink state.
  if (cap.NVML && (s.GPUNVMLNVLINK?.length ?? 0) > 0) {
    const links = parseNvidiaNvlink(s.GPUNVMLNVLINK!);
    for (const [key, entry] of links) {
      const target = [...byIdentity.values()].find((g) => g.pci === key) ?? (byIndex.size === 1 ? [...byIdentity.values()][0] : undefined);
      if (!target) continue;
      target.healthAvailable = true;
      target.nvlinkSupported = entry.supported;
      if (entry.links.length > 0) target.nvlink = entry.links;
    }
  }

  // XID history from the kernel log.
  if (cap.NVML) {
    const xid = parseXidLog(s.GPUXID ?? []);
    if (!xid.readable) {
      notes.push("kernel log not readable for this SSH user; XID history not collected");
    } else if (xid.entries.length > 0) {
      // Attribute per PCI when it matched a row, else spread onto every GPU on
      // the host (the driver log line carries a bus id; without a match the
      // safest honest statement is "this host reported these XIDs").
      for (const entry of xid.entries) {
        const target = entry.pci ? [...byIdentity.values()].find((g) => g.pci === entry.pci) : undefined;
        const targets = target ? [target] : [...byIdentity.values()];
        for (const g of targets) {
          g.healthAvailable = true;
          if (!g.xidErrors.includes(entry.code)) g.xidErrors.push(entry.code);
        }
      }
      for (const g of byIdentity.values()) g.xidErrors.sort((a, b) => a - b);
    } else {
      for (const g of byIdentity.values()) {
        g.healthAvailable = true;
        g.xidErrors = [];
      }
    }
  }

  // Compute processes with their owner name.
  if (cap.NVML && (s.GPUNVMLPROC?.length ?? 0) > 0) {
    const apps = parseNvidiaComputeApps(s.GPUNVMLPROC!);
    const unattached: typeof apps = [];
    for (const app of apps) {
      const target = app.gpuUuid ? [...byIdentity.values()].find((g) => (g.uuid ?? "").toLowerCase() === app.gpuUuid!.toLowerCase()) : undefined;
      if (target) target.processes.push({ pid: app.pid, name: app.name, memMb: app.memMb });
      else unattached.push(app);
    }
    // No gpu_uuid column (old driver) and exactly one GPU: unambiguous.
    if (unattached.length > 0 && byIdentity.size === 1) {
      const only = [...byIdentity.values()][0]!;
      for (const app of unattached) only.processes.push({ pid: app.pid, name: app.name, memMb: app.memMb });
    } else if (unattached.length > 0) {
      notes.push(`${unattached.length} compute process(es) could not be attributed to a GPU`);
    }
    for (const g of byIdentity.values()) g.processes.sort((a, b) => b.memMb! - a.memMb!);
  }

  // ── AMD ──────────────────────────────────────────────────────────────────
  const amdReadings: GpuReading[] = [];
  if (cap.ROCM_SMI) {
    const rows = parseRocmSmiCsv(s.GPUROCM ?? []);
    if (rows.length > 0) {
      sources.add("rocm-smi");
      amdReadings.push(...rows);
    }
  }
  if (cap.AMD_SMI) {
    for (const g of parseAmdSmiCsv(s.GPUAMDSMI ?? [])) {
      const existing = amdReadings.find((x) => (g.pci && x.pci === g.pci) || x.index === g.index);
      if (existing) mergeReading(existing, g);
      else amdReadings.push(g);
    }
    if (amdReadings.length > 0) sources.add("rocm-smi");
  }
  if (amdReadings.length === 0 && cap.AMD_SYSFS) {
    const sysfs = parseAmdSysfs(s.GPUAMDSYSFS ?? []);
    if (sysfs.gpus.length > 0) {
      sources.add("amd-sysfs");
      amdReadings.push(...sysfs.gpus);
    }
    if (sysfs.skipped > 0) notes.push(`${sysfs.skipped} amdgpu device(s) reported no usable counters`);
  }
  for (const g of amdReadings) put(g);

  // ── Intel ────────────────────────────────────────────────────────────────
  if (cap.INTEL_GPU_TOP) {
    const igt = parseIntelGpuTop(s.GPUNTL ?? []);
    if (igt.note) notes.push(igt.note);
    if (igt.gpus.length > 0) {
      sources.add("intel_gpu_top");
      for (const g of igt.gpus) put(g);
    }
  }
  if (cap.XPU_SMI) {
    const xpu = parseXpuSmi(s.GPUXPU ?? []);
    const ids = parseXpuList(s.GPUXPU ?? []);
    if (xpu.length > 0) {
      sources.add("xpu-smi");
      for (const g of xpu) {
        const identity = ids.get(g.index);
        if (identity && !g.pci) {
          g.pci = identity.pci;
          g.uuidSource = "pci";
          g.name = identity.name ?? `Intel GPU (${identity.pci})`;
        }
        put(g);
      }
    }
  }

  // ── PCIe identity fallback ───────────────────────────────────────────────
  // A display-class PCI function nobody produced telemetry for still counts as
  // a GPU in the fleet (an unmonitable card must not quietly disappear from the
  // $/GPU-hour denominator). Only added when at least one tool was present, so
  // a plain VM with a virtual display adapter does not turn into a "GPU host".
  const pciRows = parsePciDisplayDevices(s.GPUPCI ?? []);
  const knownPcis = new Set([...byIdentity.values()].map((g) => g.pci).filter(Boolean) as string[]);
  const anyVendorTool = cap.NVML || cap.DCGM || cap.ROCM_SMI || cap.AMD_SMI || cap.AMD_SYSFS || cap.INTEL_GPU_TOP || cap.XPU_SMI;
  const realPciRows = pciRows.filter((r) => r.vendor !== "unknown");
  let identityIndex = byIdentity.size;
  // Gate on "a GPU stack exists here", not on "a tool answered": a card whose
  // telemetry needs root (intel_gpu_top with a non-root SSH user, a ROCm install
  // that refuses the query) must still be counted, or the $/GPU-hour denominator
  // silently loses a card. A plain VM has no vendor tool at all, so it stays out.
  if (anyVendorTool) {
    for (const row of realPciRows) {
      if (knownPcis.has(row.pci)) continue;
      put(identityOnlyRow(identityIndex++, row.vendor, row.pci, row.vendor === "amd" ? "amd-sysfs" : row.vendor === "nvidia" ? "nvidia-smi" : "intel_gpu_top"));
      notes.push(`${row.pci} reported no telemetry (driver or permission); identity only`);
    }
  }

  const gpus = [...byIndex.values()].sort((a, b) => a.index - b.index);

  let noGpuReason: GpuNoGpuReason | null = null;
  if (gpus.length === 0) {
    if (opts.truncated) noGpuReason = "output_truncated";
    else if (!anyVendorTool)
      // Nothing that could have been asked. A vendor display function on the bus
      // means "unmonitorable host"; none at all means it is simply not a GPU box.
      noGpuReason = realPciRows.length > 0 ? "no_gpu_tool_found" : "no_gpu_devices";
    else if (explicitNoDevices(s)) noGpuReason = "no_gpu_devices";
    else noGpuReason = "tool_error";
  }

  return {
    gpus,
    sources: SOURCE_ORDER.filter((x) => sources.has(x)),
    noGpuReason,
    notes: notes.slice(0, 32),
    collectedAt: opts.collectedAt,
  };
}

export interface CollectGpuOptions {
  /** Short probe for the interactive metrics view; full probe for the sampler. */
  quick?: boolean;
  /** Password for a one-off connect (server detail modal). */
  overridePassword?: string;
  timeoutMs?: number;
}

/**
 * Collect GPU readings from one host over SSH. Throws SshError on transport
 * failure; a host with no GPU is NOT an error.
 */
export async function collectGpus(serverId: number, opts: CollectGpuOptions = {}): Promise<GpuCollectResult> {
  const timeoutMs = opts.timeoutMs ?? env.GPU_SSH_TIMEOUT_MS;
  const { client } = await connectToServer(serverId, opts.overridePassword);
  const script = buildGpuProbeScript({ quick: opts.quick, budgetSeconds: Math.max(2, Math.floor(timeoutMs / 1000) - 2) });

  return new Promise<GpuCollectResult>((resolve, reject) => {
    let stdout = "";
    let bytes = 0;
    let truncated = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.end();
      // A partial transcript is still worth parsing: whatever complete sections
      // arrived is real data, and the sampler keeps the history moving.
      if (stdout.includes("===GPUCAP===")) {
        resolve(parseGpuCollectOutput(stdout, { collectedAt: new Date().toISOString(), truncated: true }));
      } else {
        reject(new SshError("unreachable", "GPU collection timed out"));
      }
    }, timeoutMs + 2000);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      fn();
    };

    client.exec(script, (err, stream) => {
      if (err) {
        finish(() => reject(new SshError("unreachable", err.message)));
        return;
      }
      stream
        .on("data", (d: Buffer) => {
          // Cap the transcript: remote output is untrusted and can be huge.
          bytes += d.length;
          if (bytes > GPU_COLLECT_MAX_OUTPUT_BYTES) {
            truncated = true;
            const room = GPU_COLLECT_MAX_OUTPUT_BYTES - stdout.length;
            if (room > 0) stdout += d.toString("utf8").slice(0, room);
            return;
          }
          stdout += d.toString("utf8");
        })
        .on("close", () => {
          finish(() => {
            try {
              resolve(parseGpuCollectOutput(stdout, { collectedAt: new Date().toISOString(), truncated }));
            } catch (e) {
              // Defensive: the parsers are written not to throw. If one ever
              // does, that is a bug to surface, not to hide behind fake zeros.
              reject(new SshError("unreachable", `GPU output could not be parsed: ${(e as Error).message}`));
            }
          });
        });
      // Vendor tools write their complaints to stderr (nvidia-smi: "command not
      // found", dcgmi: "Failed to connect"). stderr is deliberately dropped:
      // an absent tool is expected, and its text must never reach the UI.
      stream.stderr.on("data", () => {});
    });
  });
}

