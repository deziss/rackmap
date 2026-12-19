/**
 * NVIDIA parsers: `nvidia-smi --query-gpu` CSV, `nvidia-smi -q -d ECC`,
 * `nvidia-smi nvlink -s`, `--query-compute-apps`, kernel-log XIDs, and
 * `dcgmi dmon` / `dcgmi discovery -l`.
 *
 * All of these return text shaped by a specific driver version on a machine we
 * do not control. Each parser therefore returns a partial record and lets the
 * collector merge them; nothing here fills a value it did not read.
 */
import type { GpuReading, GpuEccCounts, GpuNvlinkLink, GpuVendor } from "@inv/shared";
import { blankReading, int, num, normalizePci, pct, splitCsv, MAX_PARSE_LINES, MAX_ROWS } from "./parse-util.js";

function blank(index: number, vendor: GpuVendor, source: GpuReading["source"] = "nvidia-smi"): GpuReading {
  return blankReading(index, vendor, source);
}

export interface NvidiaCsvParse {
  gpus: GpuReading[];
  /** Field-set level the host actually answered: 3 rich, 2 mid, 1 minimal. */
  level: number;
  note: string | null;
}

/**
 * `nvidia-smi --query-gpu=… --format=csv,noheader,nounits`.
 *
 * Column layout depends on the `LEVEL=n` line the probe emits, because the
 * probe falls back to a smaller field set on trimmed drivers. `N/A` and
 * `[N/A]` cells become null. Rows whose first field is not an integer are
 * dropped (that is how garbage and truncation show up).
 */
export function parseNvidiaCsv(lines: string[]): NvidiaCsvParse {
  let level = 3;
  const rows: string[][] = [];
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const lvl = line.match(/^LEVEL=(\d)$/);
    if (lvl) {
      level = Number(lvl[1]);
      continue;
    }
    const cells = splitCsv(line);
    if (cells.length < 2) continue;
    rows.push(cells);
    if (rows.length >= MAX_ROWS) break;
  }

  const layouts: Record<number, string[]> = {
    3: [
      "index", "uuid", "serial", "pci", "name", "utilPct", "memUsedMb", "memTotalMb",
      "tempC", "tempJunctionC", "powerWatts", "powerLimitWatts", "fanPct", "performanceState",
      "smClockMHz", "memClockMHz", "persistenceMode", "driverVersion",
      // No "virtualMode": GPU_CSV_FIELDS_FULL stopped asking for virtual_mode
      // (it makes datacentre drivers refuse the whole table), so the 18th cell
      // does not exist. See vendor-script.ts.
    ],
    2: [
      "index", "uuid", "serial", "pci", "name", "utilPct", "memUsedMb", "memTotalMb",
      "tempC", "powerWatts", "powerLimitWatts", "performanceState", "smClockMHz", "memClockMHz",
    ],
    1: ["index", "name", "utilPct", "memUsedMb", "memTotalMb", "tempC"],
  };
  const layout = layouts[level] ?? layouts[1]!;

  const gpus: GpuReading[] = [];
  let sawGarbage = false;
  for (const cells of rows) {
    if (cells.length < layout.length) {
      // A short row is either a wrapped line or truncation. Skipping is safe;
      // padding would shift every later field into the wrong column.
      sawGarbage = true;
      continue;
    }
    const rec: Record<string, string> = {};
    for (let j = 0; j < layout.length; j++) rec[layout[j]!] = cells[j] ?? "";
    const index = int(rec.index);
    if (index === null || index < 0 || index > 63) {
      sawGarbage = true;
      continue;
    }
    const g = blank(index, "nvidia");
    g.uuid = rec.uuid && rec.uuid !== "N/A" ? rec.uuid.trim() : null;
    g.serial = rec.serial && rec.serial !== "N/A" ? rec.serial.trim() : null;
    g.pci = normalizePci(rec.pci);
    g.name = (rec.name ?? "").trim();
    g.utilPct = pct(rec.utilPct);
    g.memUsedMb = int(rec.memUsedMb);
    g.memTotalMb = int(rec.memTotalMb);
    g.tempC = int(rec.tempC);
    g.tempJunctionC = rec.tempJunctionC ? int(rec.tempJunctionC) : null;
    g.powerWatts = num(rec.powerWatts);
    g.powerLimitWatts = num(rec.powerLimitWatts);
    g.performanceState = rec.performanceState && rec.performanceState !== "N/A" ? rec.performanceState.trim() : null;
    g.smClockMHz = rec.smClockMHz ? int(rec.smClockMHz) : null;
    g.memClockMHz = rec.memClockMHz ? int(rec.memClockMHz) : null;
    // Identity: prefer uuid (survives a re-enumeration), then pci, serial, index.
    if (g.uuid) g.uuidSource = "uuid";
    else if (g.pci) g.uuidSource = "pci";
    else if (g.serial) g.uuidSource = "serial";
    gpus.push(g);
  }

  // Anything at all in the section that produced no row is "unparseable":
  // "no GPU rows" would read as an empty-but-healthy host, and an nvidia-smi
  // that prints its own error to stdout is exactly this case.
  const sawText = lines.some((l) => l.trim().length > 0 && !/^LEVEL=\d$/.test(l.trim()));
  const note =
    gpus.length === 0
      ? sawText
        ? "nvidia-smi output was unparseable (no GPU rows)"
        : "nvidia-smi returned no GPU rows"
      : sawGarbage
        ? "some nvidia-smi CSV rows were malformed and were skipped"
        : null;
  return { gpus, level, note };
}

/**
 * `--query-compute-apps=gpu_uuid,pid,process_name,used_memory`.
 *
 * Empty means "no compute processes", which is a real answer. Rows without a
 * numeric pid are dropped (a truncated tail line is the common case).
 * Older drivers only emit `pid,process_name,used_memory` without gpu_uuid, in
 * which case gpuUuid stays null and the collector leaves processes unattached.
 */
export function parseNvidiaComputeApps(lines: string[]): Array<{ gpuUuid: string | null; pid: number; name: string; memMb: number | null }> {
  const out: Array<{ gpuUuid: string | null; pid: number; name: string; memMb: number | null }> = [];
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES) && out.length < MAX_ROWS; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const cells = splitCsv(line);
    if (cells.length < 3) continue;
    // First cell is a UUID when the field set includes it.
    const hasUuid = /^GPU-[0-9a-fA-F-]{8,}$/.test(cells[0]!);
    const uuid = hasUuid ? cells[0]! : null;
    const pidCell = hasUuid ? cells[1] : cells[0];
    const pid = int(pidCell, 4_194_304);
    if (pid === null || pid <= 0) continue;
    const nameCell = hasUuid ? cells[2] : cells[1];
    const memCell = hasUuid ? cells[3] : cells[2];
    out.push({ gpuUuid: uuid, pid, name: (nameCell ?? "").trim() || "unknown", memMb: int(memCell) });
  }
  return out;
}

/** Which XID numbers mean "attend to this card". Codes per NVIDIA's XID list. */
export const XID_FATAL = new Set([48, 63, 64, 74, 79, 92, 94, 95, 119, 120, 154, 162, 163, 164]);

/**
 * Kernel-log XID lines:
 *   `NVRM: Xid (PCI:0000:3b:00.0): 63, pid=1234, Row Remapper information…`
 *
 * Returns them newest-last, deduplicated per (pci, code) with the count, so a
 * card screaming XID 13 thousands times does not become thousands of samples.
 * An EMPTY section means the log was not readable (non-root, no journalctl) —
 * the caller must not report "no XIDs" in that case, so `readable` is explicit.
 */
export function parseXidLog(lines: string[]): { readable: boolean; entries: Array<{ pci: string | null; code: number; count: number }>; codes: number[] } {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return { readable: false, entries: [], codes: [] };
  const map = new Map<string, { pci: string | null; code: number; count: number }>();
  const order: string[] = [];
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const m = lines[i]!.match(/Xid \(PCI:([0-9a-fA-F:.]+)\): +(\d+)/);
    if (!m) continue;
    const code = Number(m[2]);
    if (!Number.isInteger(code) || code < 1 || code > 255) continue;
    const pci = normalizePci(m[1]!.includes(".") ? m[1]! : `${m[1]}.0`);
    const key = `${pci ?? "unknown"}:${code}`;
    const existing = map.get(key);
    if (existing) existing.count++;
    else {
      map.set(key, { pci, code, count: 1 });
      order.push(key);
    }
  }
  // Newest-last means keeping insertion order and dropping the oldest at the head.
  const entries = order.slice(-64).map((k) => map.get(k)!);
  return { readable: true, entries, codes: [...new Set(entries.map((e) => e.code))].sort((a, b) => a - b) };
}

/**
 * `nvidia-smi -q -d ECC,ROW_REMAPPER`.
 *
 * The output is one indented "GPU <pci or index>:" block per GPU. Blocks with
 * "ECC Errors" sections for Volatile / Aggregate, plus the row-remapper lines.
 * Anything unrecognized is ignored, and a block that carries no counters yields
 * a null ecc so `healthAvailable` stays honest.
 */
export function parseNvidiaEcc(lines: string[]): Map<string, { key: string; ecc: GpuEccCounts | null }> {
  const out = new Map<string, { key: string; ecc: GpuEccCounts | null }>();
  let key: string | null = null;
  let block: string[] = [];
  const flush = () => {
    if (!key) return;
    const ecc = parseEccBlock(block);
    if (!out.has(key)) out.set(key, { key, ecc });
  };
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const line = lines[i]!;
    // "GPU 00000000:3B:00.0" or "GPU 0" — accept both. The key is canonicalised
    // to the same form the GPU rows carry, otherwise the block below can never
    // find the row to attach its counters to (nvidia-smi prints a 64-bit domain
    // and upper case; rows store `0000:3b:00.0`).
    const m = line.match(/^\s*GPU (\S+)\s*:?\s*$/);
    if (m) {
      flush();
      const asPci = normalizePci(m[1]!);
      key = asPci ?? m[1]!.toLowerCase();
      block = [];
      continue;
    }
    if (key) block.push(line);
  }
  flush();
  return out;
}

/**
 * One ECC counter line. Driver versions disagree on wording —
 *   `DRAM Correctable                   : 12`        (550.x, per-location)
 *   `SRAM Uncorrectable Parity          : 0`         (550.x, split flavours)
 *   `DRAM Correctable Error             : 2`         (470.x)
 *   `Correctable Errors                 : 12`        (aggregate-only builds)
 *   `Total Uncorrectable                : 1`
 * so the location is optional, arbitrary trailing words are allowed, and the
 * value is re-validated. A line that does not name a kind is not a counter.
 */
const ECC_LINE =
  /^(?:(DRAM|SRAM|L1|L2|L*|Total|Register File)\s+)?(Correctable|Uncorrectable|Consistency)((?:\s+[A-Za-z][A-Za-z0-9/-]*)*)\s*:?\s*(?:Error|Errors|Counters)?\s*:\s*(.+)$/i;

/** Section headings that introduce a counter block ("Volatile", "Aggregate …"). */
const ECC_SECTION = /^(Volatile|Aggregate)\b(?!.*:)/i;

/**
 * Some drivers name the location on its own heading line with the counters
 * indented beneath it (`DRAM` / `Correctable : 12`); others put both on one
 * line (`DRAM Correctable : 12`). Supporting only the second form makes an
 * H100 report "no ECC data" when it does have counters.
 */
const ECC_LOC_HEADING = /^(DRAM|SRAM|L1|L2|L0|Total|Register File)$/i;

/**
 * Counts "N/A / N/A / N/A" style table rows, where a single line carries all
 * three per-location counts separated by slashes.
 */

/**
 * One GPU's ECC block → counts. Null when the driver said nothing at all (ECC
 * "Not Supported"), so `healthAvailable` cannot be set from an empty answer.
 */
function parseEccBlock(block: string[]): GpuEccCounts | null {
  type Acc = {
    dramCorrectable: number | null;
    dramUncorrectable: number | null;
    sramCorrectable: number | null;
    sramUncorrectable: number | null;
    totalCorrectable: number | null;
    totalUncorrectable: number | null;
  };
  let volatile: Acc | null = null;
  let aggregate: Acc | null = null;
  let eccMode: string | null = null;
  let remappingFailure: boolean | null = null;
  let rowRemapPending: boolean | null = null;
  let deferred: number | null = null;
  let sawAnyCounter = false;
  let inEccModeBlock = false;
  /** Location named on its own heading line, applies to following counters. */
  let locHeading: string | null = null;
  let section: "volatile" | "aggregate" | null = null;

  const ensure = (which: "volatile" | "aggregate"): Acc => {
    const cur = which === "volatile" ? volatile : aggregate;
    const fresh: Acc = {
      dramCorrectable: cur?.dramCorrectable ?? null,
      dramUncorrectable: cur?.dramUncorrectable ?? null,
      sramCorrectable: cur?.sramCorrectable ?? null,
      sramUncorrectable: cur?.sramUncorrectable ?? null,
      totalCorrectable: cur?.totalCorrectable ?? null,
      totalUncorrectable: cur?.totalUncorrectable ?? null,
    };
    if (which === "volatile") volatile = fresh;
    else aggregate = fresh;
    return fresh;
  };

  for (const raw of block.slice(0, MAX_PARSE_LINES)) {
    const line = raw.trim();
    if (!line) continue;

    // Row-remapper lines come before the section test so "Aggregate Remapping
    // Failure Occurred: No" (which starts with a section word) is not mistaken
    // for the start of a counter block.
    if (/^Remapping Failure Occurred\s*:\s*Yes/i.test(line) || /^Aggregate Remapping Failure Occurred\s*:\s*Yes/i.test(line)) remappingFailure = true;
    else if (/Remapping Failure Occurred\s*:\s*No/i.test(line)) remappingFailure = false;
    if (/^Remap State\s*:\s*Pending/i.test(line) || /Need a GPU Reset/i.test(line)) rowRemapPending = true;
    if (/^Pending\b/i.test(line) && /Fail(?:ed|ure)?\s*Rows\s*:/i.test(line)) rowRemapPending = true;
    const dm = line.match(/^Deferr(?:ed|al)\b.*?:\s*(\d+)/i);
    if (dm) deferred = int(dm[1]);

    // `ECC Mode` is a heading whose value is on the next line (`Current :
    // Enabled`); some builds put it on the same line. Both are read.
    if (/^ECC Mode\b/i.test(line) || /^Mode\s*:/i.test(line)) {
      const v = line.split(":").slice(1).join(":").trim();
      if (/^(enabled|disabled)$/i.test(v)) eccMode = v.toLowerCase();
      else if (!line.includes(":")) inEccModeBlock = true;
    } else if (inEccModeBlock && /^Current\s*:/i.test(line)) {
      const v = line.split(":").slice(1).join(":").trim();
      if (/^(enabled|disabled)$/i.test(v)) eccMode = v.toLowerCase();
      else if (/^n\/a|not supported/i.test(v)) eccMode = null;
      inEccModeBlock = false;
    } else if (/\S/.test(line) && !/Error|Remap|Histogram|Aggregate|Volatile/i.test(line)) {
      inEccModeBlock = false;
    }

    const sm = line.match(ECC_SECTION);
    if (sm) {
      section = sm[1]!.toLowerCase() === "volatile" ? "volatile" : "aggregate";
      locHeading = null;
      ensure(section);
      continue;
    }
    // Some drivers put the location on its own line and the counters under it:
    //     DRAM
    //         Correctable                   : 12
    // Others put both on one line ("DRAM Correctable : 12"). Both are supported.
    if (section !== null && ECC_LOC_HEADING.test(line)) {
      locHeading = line.toUpperCase();
      continue;
    }
    // A new top-level block (e.g. "Row Remapper", "Bank Remap Availability
    // Histogram") ends the current counter section and any location heading.
    if (section !== null && /^[A-Z][A-Za-z ]+$/.test(line) && !line.includes(":")) {
      locHeading = null;
      continue;
    }

    const em = line.match(ECC_LINE);
    if (!em || !section) continue;
    const kind = em[2]!.toLowerCase();
    if (kind === "consistency") continue;
    const loc = ((em[1] ?? "").trim() || locHeading || "").toUpperCase();
    const suffix = (em[3] ?? "").toUpperCase();
    const valueText = em[4]!.trim();
    if (/not supported|^n\/a$|^ns$/i.test(valueText)) continue;
    const value = int(valueText);
    if (value === null) continue;
    // "Parity" / "SEC-DED" / "Deferred" are sub-flavours of the same counter;
    // deferral has its own field, so it must not also land in the totals.
    const isTotal = loc === "TOTAL" || loc === "";
    const which: "correctable" | "uncorrectable" = kind === "correctable" ? "correctable" : "uncorrectable";
    if (/DEFER/i.test(suffix)) continue;

    const target = ensure(section);
    sawAnyCounter = true;
    if (isTotal) {
      if (which === "correctable") target.totalCorrectable = value;
      else target.totalUncorrectable = value;
    } else if (loc.includes("DRAM")) {
      if (which === "correctable") target.dramCorrectable = value;
      else target.dramUncorrectable = value;
    } else if (loc.includes("SRAM") || loc.includes("L1") || loc.includes("L2") || loc.includes("REGISTER")) {
      if (which === "correctable") target.sramCorrectable = value;
      else target.sramUncorrectable = value;
    }
  }

  if (!sawAnyCounter && eccMode === null && remappingFailure === null) return null;
  const sum = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  const close = (b: Acc | null) => {
    if (!b) return null;
    return {
      correctable: b.totalCorrectable ?? sum(b.dramCorrectable, b.sramCorrectable),
      uncorrectable: b.totalUncorrectable ?? sum(b.dramUncorrectable, b.sramUncorrectable),
      dramCorrectable: b.dramCorrectable,
      dramUncorrectable: b.dramUncorrectable,
      sramCorrectable: b.sramCorrectable,
      sramUncorrectable: b.sramUncorrectable,
    };
  };
  return {
    volatile: close(volatile),
    aggregate: close(aggregate),
    deferredUncorrigible: deferred,
    remappingFailureOccurred: remappingFailure,
    rowRemapPending: rowRemapPending,
    eccMode,
  };
}

/**
 * `nvidia-smi nvlink -s`:
 *   `GPU 0: NVIDIA H100 80GB HBM3 (Node ID: 0, PCIE Bus Id: 00000000:3B:00.0)`
 *   `  GPU Link 0: Status: NVLink Active`
 *   `  Link 1: Connection is disabled`
 *
 * "Supported" is inferred from the presence of any link line; a host without
 * NVLink prints `GPU 0: … \n  No supported links were found.` and gets
 * nvlinkSupported=false, which is a real answer rather than a missing one.
 */
export function parseNvidiaNvlink(lines: string[]): Map<string, { links: GpuNvlinkLink[]; supported: boolean; gpuKey: string | null }> {
  const out = new Map<string, { links: GpuNvlinkLink[]; supported: boolean; gpuKey: string | null }>();
  let gpuKey: string | null = null;
  let links: GpuNvlinkLink[] = [];
  let supported = false;
  const flush = () => {
    if (!gpuKey) return;
    if (!out.has(gpuKey)) out.set(gpuKey, { links, supported, gpuKey });
    links = [];
    supported = false;
  };
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    // Bus id sits anywhere in the trailing parenthesis, and the wording before
    // it changed twice ("(Node ID: 0, PCIE Bus Id: …)", "(NIC SXM U42, PCI Bus
    // Id: …)"), so it is located by shape rather than by position.
    // Sub-lines that also begin with "GPU N:" ("GPU 0: NVLink Power Mode: best")
    // belong to the current GPU; treating one as a new block would move every
    // following link onto a key that matches no row, losing the whole section.
    const head = line.match(/^GPU (\d+):\s*(.+)$/) && !/\b(?:power\s+mode|status|capability|error|warning)\b/i.test(line)
      ? line.match(/^GPU (\d+):\s*(.+)$/)
      : null;
    const headBus = head ? head[2]!.match(/([0-9a-fA-F]{4,8}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7])/) : null;
    if (head) {
      flush();
      gpuKey = (headBus ? normalizePci(headBus[1]!) : null) ?? `index:${head[1]}`;
      continue;
    }
    if (!gpuKey) continue;
    if (/No supported links were found/i.test(line)) {
      supported = false;
      continue;
    }
    // "GPU Link 3: Status: NVLink Active" / "Link 0: Connection is disabled"
    const lm = line.match(/^(?:GPU\s+)?Link\s+(\d+)\s*:?\s*(.*)$/i);
    if (!lm) continue;
    const link = int(lm[1], 63);
    if (link === null) continue;
    supported = true;
    const rest = (lm[2] ?? "").toLowerCase();
    let state: string | null = null;
    // "Active" and "Up" are distinct driver states; collapsing them would let a
    // dashboard report 8/8 links healthy when one is only trained, not active.
    if (/status:\s*up|\bup\b/.test(rest)) state = "Up";
    else if (/\bactive\b/.test(rest)) state = "Active";
    else if (/disabled|inactive|down/.test(rest)) state = "Down";
    else if (/init|training|poll/.test(rest)) state = "Init";
    const gen = rest.match(/(?:gen|generation)\s*(\d)/);
    const speed = rest.match(/(\d+(?:\.\d+)?)\s*gb\/s/);
    links.push({
      link,
      state,
      generation: gen ? int(gen[1]) : null,
      laneWidth: null,
      speedGbPerSec: speed ? num(speed[1]) : null,
      remote: null,
    });
  }
  flush();
  return out;
}

// ─── DCGM ────────────────────────────────────────────────────────────────────

/** One `dcgmi dmon` row: the reading plus the derived health extras. */
export interface DcgmRow {
  reading: Partial<GpuReading>;
  /** NVLink throughput per link, GB/s (fields 440-445 / 475-480). */
  throughput: Map<number, number>;
  /** Summed NVLink CRC/replay error counters, when any were answered. */
  nvlinkErrors?: number;
  /** NVLink P2P bitmap (field 64): bit n set = P2P path to GPU n is up. */
  p2pBitmap?: number;
}

/**
 * `dcgmi dmon -e <ids> -c 1`. Real shape (two header lines, then one row per
 * GPU entity; values unsupported on this driver come back `N/A` / `NS`):
 *
 *   #Entity    DCGM_FI_DEV_GPU_TEMP   DCGM_FI_DEV_BOARD_POWER_WATTS …
 *   ID         gpu_temp               power_used …
 *   1          35                     119.50 …
 *   GPU 1      N/A                    N/A …            (health rows, skipped)
 *
 * Rows are keyed by DCGM entity id. Anything whose first column is not a small
 * integer (banners, error text, a truncated tail) is ignored, so a broken host
 * engine cannot conjure a phantom GPU.
 */
export function parseDcgmDmon(lines: string[]): Map<number, DcgmRow> {
  const fieldNames: string[] = [];
  const out = new Map<number, DcgmRow>();
  for (const raw of lines.slice(0, MAX_PARSE_LINES)) {
    const trimmed = raw.replace(/\t/g, " ").trim();
    if (!trimmed) continue;
    // "#Entity    DCGM_FI_DEV_GPU_TEMP  gpu_temp …". Other comment lines
    // (banners, the "dcgmi dmon" preamble) are ignored, never parsed.
    if (trimmed.startsWith("#")) {
      if (/\bentity\b/i.test(trimmed)) {
        fieldNames.length = 0;
        fieldNames.push(...trimmed.split(/\s+/).filter((t) => !t.startsWith("#")));
      }
      continue;
    }
    if (fieldNames.length === 0) continue; // dmon output with no header is unusable
    const cells = trimmed.split(/\s+/);
    const idRaw = cells[0] ?? "";
    if (!/^\d{1,3}$/.test(idRaw)) continue; // "ID" legend line, "GPU 1", garbage
    const id = Number(idRaw);
    if (id < 1 || id > 256) continue;
    const values = cells.slice(1);
    const row: DcgmRow = { reading: {}, throughput: new Map() };
    for (let j = 0; j < fieldNames.length; j++) {
      const name = fieldNames[j]!;
      const fieldId = dcgmFieldId(name);
      if (fieldId === undefined) continue; // a field we did not ask for
      const token = (values[j] ?? "").trim();
      if (!token || /^n\/a$|^ns$/i.test(token)) continue; // unsupported on this driver
      if (fieldId === -1) {
        const value = num(token);
        if (value !== null) assignDcgmField(row, -1, name, value);
        continue;
      }
      const value = num(token);
      if (value !== null) assignDcgmField(row, fieldId, name, value);
    }
    out.set(id, row);
    if (out.size >= MAX_ROWS) break;
  }
  return out;
}

/**
 * DCGM field id → the constant name `dcgmi dmon` prints in its `#Entity`
 * header, for exactly the fields DCGM_DMON_FIELDS requests. Older releases use
 * a few legacy spellings (POWER_USAGE, FB_TOTAL aliases); both are accepted.
 * Anything not listed here is a field we did not ask for and is ignored — that
 * is deliberate: an id we did not request must never be reinterpreted.
 */
const DCGM_FIELD_IDS: Record<string, number> = {
  DCGM_FI_DEV_GPU_TEMP_CELSIUS: 150,
  DCGM_FI_DEV_GPU_TEMP: 150,
  DCGM_FI_DEV_MEMORY_TEMP_CELSIUS: 140,
  DCGM_FI_DEV_MEMORY_TEMP: 140,
  DCGM_FI_DEV_BOARD_POWER_WATTS: 155,
  DCGM_FI_DEV_POWER_USAGE: 155,
  DCGM_FI_DEV_BOARD_POWER_LIMIT_ENFORCED_WATTS: 164,
  DCGM_FI_DEV_ENFORCED_POWER_LIMIT: 164,
  DCGM_FI_DEV_GPU_PSTATE: 190,
  DCGM_FI_DEV_GPU_UTIL_RATIO: 203,
  DCGM_FI_DEV_GPU_UTIL: 203,
  DCGM_FI_DEV_MEM_COPY_UTIL: 204,
  DCGM_FI_DEV_FB_TOTAL: 250,
  DCGM_FI_DEV_FB_USED: 252,
  DCGM_FI_DEV_SM_CLOCK: 100,
  DCGM_FI_DEV_MEM_CLOCK: 101,
  DCGM_FI_DEV_ECC_SBE_VOL_TOTAL: 310,
  DCGM_FI_DEV_ECC_DBE_VOL_TOTAL: 311,
  DCGM_FI_DEV_ECC_SBE_AGG_TOTAL: 312,
  DCGM_FI_DEV_ECC_DBE_AGG_TOTAL: 313,
  DCGM_FI_DEV_ECC_SBE_VOL_SRM: 342,
  DCGM_FI_DEV_ECC_DBE_VOL_SRM: 343,
  DCGM_FI_DEV_ECC_SBE_VOL_DEV: 318,
  DCGM_FI_DEV_ECC_DBE_VOL_DEV: 319,
  DCGM_FI_DEV_ROW_REMAP_UNCORRECTABLE_TOTAL: 393,
  DCGM_FI_DEV_ROW_REMAP_CORRECTABLE_TOTAL: 394,
  DCGM_FI_DEV_ROW_REMAP_FAILED: 395,
  DCGM_FI_DEV_ROW_REMAP_PENDING: 396,
  DCGM_FI_DEV_NVLINK_P2P_STATUS: 64,
  DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_TOTAL: 409,
  DCGM_FI_DEV_NVLINK_CRC_DATA_ERROR_TOTAL: 419,
  DCGM_FI_DEV_NVLINK_REPLAY_ERROR_TOTAL: 429,
};

/**
 * Short column names `dcgmi dmon` prints on its `ID …` legend line. Older
 * releases put the short form in the `#Entity` header instead of the full
 * constant, so both spellings must resolve to the same field id.
 */
const DCGM_SHORT_NAMES: Record<string, number> = {
  gpu_temp: 150,
  mem_temp: 140,
  power_used: 155,
  power: 155,
  power_limit: 164,
  pstate: 190,
  gpu_util: 203,
  mem_copy_util: 204,
  fb_total: 250,
  fb_used: 252,
  sm_clk: 100,
  mem_clk: 101,
  sbe_vol: 310,
  dbe_vol: 311,
  agg_sbe_vol: 312,
  agg_dbe_vol: 313,
  sbe_vol_sram_total: 342,
  dbe_vol_sram_total: 343,
  sbe_vol_dev_total: 318,
  dbe_vol_dev_total: 319,
  rows_remap_uncorrectable: 393,
  rows_remap_correctable: 394,
  rows_remap_failed: 395,
  rows_remap_pending: 396,
  nvlink_p2p_status_bitmap: 64,
  nvlink_crc_flit_error: 409,
  nvlink_crc_data_error: 419,
  nvlink_replay_error: 429,
};

/** Field id for a header token, or undefined for a field we did not request. */
export function dcgmFieldId(name: string): number | undefined {
  const key = name.trim().toUpperCase();
  if (DCGM_FIELD_IDS[key] !== undefined) return DCGM_FIELD_IDS[key];
  const short = DCGM_SHORT_NAMES[key.toLowerCase()];
  if (short !== undefined) return short;
  // Per-link NVLink throughput (440-445, 475-480) is keyed by link, not id.
  return nvlinkLinkNumber(key) !== null ? -1 : undefined;
}

/** Per-link NVLink throughput column? Returns the link number (0-based). */
function nvlinkLinkNumber(fieldName: string): number | null {
  const m = fieldName.toUpperCase().match(/NVLINK_THROUGHPUT_L(\d{1,2})$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 0 && n <= 17 ? n : null;
}

/** Writes one field value into a row. Fields we do not model are ignored. */
function assignDcgmField(row: DcgmRow, fieldId: number, fieldName: string, value: number): void {
  const rec = row.reading;
  const link = nvlinkLinkNumber(fieldName);
  if (link !== null) {
    if (fieldId !== -1) return; // defensive: only the throughput columns land here
    row.throughput.set(link, value);
    rec.nvlinkSupported = true;
    return;
  }
  switch (fieldId) {
    case 150:
      rec.tempC = value;
      return;
    case 140:
      rec.tempJunctionC = value;
      return;
    case 155:
      rec.powerWatts = value;
      return;
    case 164:
      rec.powerLimitWatts = value;
      return;
    case 190:
      rec.performanceState = `P${Math.trunc(value)}`;
      return;
    case 203:
      rec.utilPct = pct(value);
      return;
    case 204:
      return; // memory-copy util: not comparable with a memory-used figure
    case 250:
      rec.memTotalMb = Math.round(value);
      return;
    case 252:
      rec.memUsedMb = Math.round(value);
      return;
    case 100:
      rec.smClockMHz = Math.round(value);
      return;
    case 101:
      rec.memClockMHz = Math.round(value);
      return;
    case 64:
      rec.nvlinkSupported = value !== 0;
      row.p2pBitmap = value;
      return;
    default:
      break;
  }

  // Health fields below: ECC totals, row remapper, NVLink error totals.
  const ecc = ensureEcc(rec);
  switch (fieldId) {
    case 310:
      rec.eccCorrectable = Math.round(value);
      ecc.volatile!.correctable = Math.round(value);
      return;
    case 311:
      rec.eccUncorrectable = Math.round(value);
      ecc.volatile!.uncorrectable = Math.round(value);
      return;
    case 312:
      ecc.aggregate!.correctable = Math.round(value);
      return;
    case 313:
      ecc.aggregate!.uncorrectable = Math.round(value);
      return;
    case 342:
      ecc.volatile!.sramCorrectable = Math.round(value);
      return;
    case 343:
      ecc.volatile!.sramUncorrectable = Math.round(value);
      return;
    case 318:
      ecc.volatile!.dramCorrectable = Math.round(value);
      return;
    case 319:
      ecc.volatile!.dramUncorrectable = Math.round(value);
      return;
    case 393:
      ecc.aggregate!.uncorrectable = Math.max(ecc.aggregate!.uncorrectable ?? 0, Math.round(value));
      return;
    case 394:
      ecc.aggregate!.correctable = Math.max(ecc.aggregate!.correctable ?? 0, Math.round(value));
      return;
    case 395:
      ecc.remappingFailureOccurred = value === 1;
      return;
    case 396:
      ecc.rowRemapPending = value === 1;
      return;
    case 409:
    case 419:
    case 429:
      if (value > 0) row.nvlinkErrors = (row.nvlinkErrors ?? 0) + Math.round(value);
      return;
    default:
      return;
  }
}

/** Lazily build the ECC block so a GPU with no health fields keeps `ecc: null`. */
function ensureEcc(rec: Partial<GpuReading>): NonNullable<GpuReading["ecc"]> {
  rec.healthAvailable = true;
  if (!rec.ecc) {
    rec.ecc = {
      volatile: {
        correctable: null,
        uncorrectable: null,
        dramCorrectable: null,
        dramUncorrectable: null,
        sramCorrectable: null,
        sramUncorrectable: null,
      },
      aggregate: {
        correctable: null,
        uncorrectable: null,
        dramCorrectable: null,
        dramUncorrectable: null,
        sramCorrectable: null,
        sramUncorrectable: null,
      },
      deferredUncorrigible: null,
      remappingFailureOccurred: null,
      rowRemapPending: null,
      eccMode: null,
    };
  }
  rec.ecc.volatile ??= {
    correctable: null,
    uncorrectable: null,
    dramCorrectable: null,
    dramUncorrectable: null,
    sramCorrectable: null,
    sramUncorrectable: null,
  };
  rec.ecc.aggregate ??= {
    correctable: null,
    uncorrectable: null,
    dramCorrectable: null,
    dramUncorrectable: null,
    sramCorrectable: null,
    sramUncorrectable: null,
  };
  return rec.ecc;
}

/**
 * `dcgmi discovery -l`.
 *
 * DCGM prints an ASCII table whose label/value pairs are spread over several
 * physical lines, e.g.
 *
 *   2 GPUs found.
 *   +--------+--------------------------------------------------+
 *   | GPU ID | Device Information                               |
 *   +--------+--------------------------------------------------+
 *   | 1      | Name: NVIDIA A100-SXM4-40GB                      |
 *   |        | PCI Bus ID: 00000000:3B:00.0                     |
 *   |        | Device UUID: GPU-1a15b520-ab66-cf0d-9f5f-…      |
 *   +--------+--------------------------------------------------+
 *
 * and older/other builds print a flat `ID  name  uuid  busid` line. Both are
 * handled; identity is located by *shape* (uuid, bus id) rather than column
 * position, because neither the column set nor its order is stable across
 * releases. A line that carries neither a uuid nor a bus id is skipped, so a
 * banner can never create a phantom GPU.
 *
 * Used to attach DCGM entity ids to the uuid/pci the CSV path already found —
 * dmon identifies GPUs by numeric entity id, not uuid.
 */
export function parseDcgmDiscovery(lines: string[]): Map<number, { name: string; uuid: string | null; pci: string | null }> {
  const out = new Map<number, { name: string; uuid: string | null; pci: string | null }>();
  const put = (id: number, patch: { name?: string; uuid?: string | null; pci?: string | null }) => {
    const cur = out.get(id) ?? { name: "", uuid: null, pci: null };
    if (patch.name) cur.name = patch.name;
    if (patch.uuid) cur.uuid = patch.uuid;
    if (patch.pci) cur.pci = patch.pci;
    out.set(id, cur);
    if (out.size >= MAX_ROWS) return true;
    return false;
  };

  let current: number | null = null;
  for (const raw of lines.slice(0, MAX_PARSE_LINES)) {
    const line = raw.replace(/\r/g, "").trim();
    if (!line || line.startsWith("#") || /^[-+=|\s]*$/.test(line)) continue;
    if (/GPUs?\s+found/i.test(line)) continue;
    if (/^\|?\s*GPU ID\b/i.test(line) || /^ID\b/i.test(line)) continue; // header row

    // Labeled form, possibly inside table borders: "… | Name: NVIDIA A100…".
    const labeled = (key: string): string | null => {
      const m = line.match(new RegExp(`\\b${key}\\s*:\\s*(.+?)\\s*\\|?\\s*$`, "i"));
      return m ? m[1]!.trim() : null;
    };
    const nameLabel = labeled("Name");
    const uuidLabel = labeled("Device UUID") ?? labeled("UUID");
    const pciLabel = labeled("PCI Bus ID");
    if (nameLabel !== null || uuidLabel !== null || pciLabel !== null) {
      // The GPU id rides on the first line of the block ("| 1 | Name: …"); the
      // label lines that follow carry no id of their own.
      const idCell = line.match(/^\|?\s*(\d{1,3})\s*\|/);
      if (idCell) current = Number(idCell[1]);
      if (current === null) continue;
      const full = uuidLabel?.match(/^(GPU-[0-9a-fA-F-]{8,})/);
      if (put(current, {
        ...(nameLabel !== null ? { name: nameLabel } : {}),
        ...(full ? { uuid: full[1]! } : {}),
        ...(pciLabel ? { pci: normalizePci(pciLabel) } : {}),
      }))
        break;
      continue;
    }

    // Flat form: `1  NVIDIA A100-SXM4-40GB  GPU-…  0000:3b:00.0`, possibly with
    // leading/trailing pipes from a table renderer.
    const cells = line.replace(/^\|\s*/, "").replace(/\s*\|$/, "").split(/\s+/);
    if (!/^\d{1,3}$/.test(cells[0]!)) continue;
    const id = Number(cells[0]);
    if (!Number.isInteger(id) || id < 1 || id > 64) continue;
    current = id;
    const uuidIdx = cells.findIndex((c) => /^GPU-[0-9a-fA-F-]{8,}$/.test(c));
    const pciIdx = cells.findIndex((c, i) => i > 0 && /^[0-9a-fA-F]{4,8}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7]$/.test(c));
    const nameCells: string[] = [];
    for (let i = 1; i < cells.length; i++) {
      if (i === uuidIdx || i === pciIdx) break;
      if (/^[0-9A-F]{10,}$/i.test(cells[i]!)) break; // serial column
      nameCells.push(cells[i]!);
    }
    if (uuidIdx < 0 && pciIdx < 0 && nameCells.length < 2) continue;
    if (
      put(id, {
        ...(nameCells.length > 0 ? { name: nameCells.join(" ") } : {}),
        ...(uuidIdx >= 0 ? { uuid: cells[uuidIdx]! } : {}),
        ...(pciIdx >= 0 ? { pci: normalizePci(cells[pciIdx]!) } : {}),
      })
    )
      break;
  }
  // Drop blocks that named an id but never produced an identity.
  for (const [id, v] of out) if (!v.uuid && !v.pci) out.delete(id);
  for (const [id, v] of out) if (!v.name) v.name = `DCGM entity ${id}`;
  return out;
}

/** Aggregate NVLink throughput for a dmon row, GB/s, or null when unknown. */
export function nvlinkBandwidthGbPerSec(row: DcgmRow | undefined): number | null {
  if (!row || row.throughput.size === 0) return null;
  let total = 0;
  for (const v of row.throughput.values()) total += v;
  return Math.round(total * 100) / 100;
}

/** Merge helper used by the collector: fill only fields that are still null/empty. */
export function mergeReading(target: GpuReading, patch: Partial<GpuReading>): GpuReading {
  for (const [k, v] of Object.entries(patch) as Array<[keyof GpuReading, unknown]>) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    const cur = target[k];
    if (cur === null || cur === undefined || cur === "" || cur === false) {
      (target[k] as unknown) = v;
    }
  }
  return target;
}
