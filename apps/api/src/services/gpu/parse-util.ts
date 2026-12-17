/**
 * Parsing primitives for GPU vendor output.
 *
 * Every input here is UNTRUSTED TEXT FROM A REMOTE MACHINE: it can be empty,
 * truncated mid-line, bilingual, wildly oversized, or outright hostile. Rules
 * this module enforces for the whole GPU package:
 *
 *   - Nothing throws. A line that does not match its expected shape is skipped.
 *   - Numbers go through `num()`, which returns null for "N/A", "[N/A]", "N/A -
 *     Field not supported" and anything else unparseable. A missing reading is
 *     null forever after; it never silently becomes 0, because 0 util on an
 *     idle-but-billed GPU is exactly the lie the economics in this feature must
 *     not tell.
 *   - No `JSON.parse` of remote output without a try and a shape check.
 *   - Line and field counts are capped, so a 100k-line answer cannot allocate
 *     unboundedly.
 */

/** Hard caps, applied before any allocation. */
export const MAX_PARSE_LINES = 5_000;
export const MAX_FIELDS_PER_LINE = 64;
export const MAX_ROWS = 256;

/** A single GPU vendor's normalized reading, as stored/serialized. */
export type GpuVendor = "nvidia" | "amd" | "intel" | "unknown";

/**
 * Parse a number out of vendor text. Accepts "0", " 42 ", "85.5", "12,345",
 * "300 W", "1500 MHz". Returns null for every vendor "not available" spelling
 * and for anything non-numeric (including NaN/Infinity, which Prometheus text
 * and rocm-smi can both emit).
 */
export function num(raw: string | number | null | undefined): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/,/g, "");
  if (!s) return null;
  // Vendor "unknown" spellings, checked before the numeric scan.
  if (/^(n\/?a|na|null|none|not supported|unsupported|unknown|disabled|\[.*\]|-+|—)$/i.test(s)) return null;
  const m = s.match(/-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/);
  if (!m) return null;
  const v = Number(m[0]);
  return Number.isFinite(v) ? v : null;
}

/** Integer variant, clamped to a sane 32-bit range (counters, pids, indexes). */
export function int(raw: string | number | null | undefined, max = 2_147_483_647): number | null {
  const v = num(raw);
  if (v === null) return null;
  const r = Math.trunc(v);
  return Math.abs(r) <= max ? r : null;
}

/** Percent helper: clamps to 0-100 and keeps null as null. */
export function pct(raw: string | number | null | undefined): number | null {
  const v = num(raw);
  if (v === null) return null;
  if (v < 0) return 0;
  if (v > 100) return 100;
  return v;
}

/** Bytes → MiB, rounded; null passes through. */
export function bytesToMb(raw: string | number | null | undefined): number | null {
  const v = num(raw);
  return v === null ? null : Math.round(v / (1024 * 1024));
}

/** Splits one CSV line honouring double quotes ("a","b,c"). Empty fields kept. */
export function splitCsv(line: string, maxFields = MAX_FIELDS_PER_LINE): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length && out.length < maxFields; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === "," || ch === ";") {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (out.length < maxFields) out.push(cur.trim());
  return out;
}

/**
 * Splits a *named* row (a CSV header) and re-joins fields that were cut by a
 * comma inside parentheses or brackets.
 *
 * rocm-smi names a column `Temperature (sensor 1, edge, C)`: quoted CSV would
 * be easy, but it is not quoted, so a naive split produces one field too many
 * and every data row is then rejected as too short. Balancing the delimiters is
 * the only way to recover the real column count.
 */
export function splitCsvNamed(line: string, maxFields = MAX_FIELDS_PER_LINE): string[] {
  const raw = splitCsv(line, maxFields);
  const merged: string[] = [];
  let depth = 0;
  for (const cell of raw) {
    if (merged.length > 0 && depth > 0) merged[merged.length - 1] = `${merged[merged.length - 1]}, ${cell}`;
    else merged.push(cell);
    for (const ch of cell) {
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    }
  }
  return merged;
}

/**
 * Reads a CSV block whose header row names the columns. rocm-smi, amd-smi and
 * xpu-smi all reshuffle their columns between releases, so callers must look
 * columns up by name — never by position.
 *
 * Returns rows as name→value maps plus the normalized header. A block with no
 * header row yields { header: [], rows: [] } so the caller can report
 * "unrecognised output" instead of guessing.
 */
export function parseCsvBlock(lines: string[]): { header: string[]; rows: Record<string, string>[] } {
  const header: string[] = [];
  const rows: Record<string, string>[] = [];
  let start = -1;
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const cells = splitCsvNamed(lines[i]!);
    // A header cell is alphabetic; a data row starts with a device id or number.
    if (cells.length >= 2 && cells.every((c) => c.length === 0 || /[A-Za-z]/.test(c)) && cells.some((c) => /^[A-Za-z]/.test(c))) {
      header.push(...cells.map(normalizeColumn));
      start = i + 1;
      break;
    }
  }
  if (start < 0 || header.length === 0) return { header, rows };
  for (let i = start; i < Math.min(lines.length, MAX_PARSE_LINES) && rows.length < MAX_ROWS; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const cells = splitCsv(line);
    // Continuation lines (wrapped device names) and banners are skipped rather
    // than merged: a wrong merge attributes one GPU's reading to another.
    if (cells.length < header.length) continue;
    const row: Record<string, string> = {};
    for (let j = 0; j < header.length; j++) row[header[j]!] = cells[j] ?? "";
    rows.push(row);
  }
  return { header, rows };
}

/**
 * Compares two spellings of the same PCI address. Vendor tools disagree on the
 * domain (`00000000:3B:00.0` from nvidia-smi, `0000:3b:00.0` from sysfs,
 * `63:00.0` from rocm-smi) so equality after normalization is not enough —
 * suffix matching is what attributes an ECC or NVLink block to the right GPU.
 */
export function pciEquivalent(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizePci(a ?? null);
  const nb = normalizePci(b ?? null);
  if (!na || !nb) return false;
  return na === nb || na.endsWith(`:${nb}`) || nb.endsWith(`:${na}`);
}

/** `GPU use (%)` → `gpu_use`. Used for header matching. */
export function normalizeColumn(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Finds the first header whose name contains all given tokens. */
export function findColumn(header: string[], ...tokens: string[]): string | undefined {
  return header.find((h) => tokens.every((t) => h.includes(t)));
}

/** `KEY=value` lines into a map; last write wins, blank lines ignored. */
export function parseKeyValue(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toUpperCase();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    out[key] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Splits a `KEY=VALUE` stream into blocks that each start with a given key
 * (AMD sysfs emits one block per card, Intel PCI one per device).
 */
export function parseKeyBlocks(lines: string[], startKey: string): Record<string, string>[] {
  const blocks: Record<string, string>[] = [];
  let current: Record<string, string> | null = null;
  for (let i = 0; i < Math.min(lines.length, MAX_PARSE_LINES); i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toUpperCase();
    const value = line.slice(eq + 1).trim();
    if (key === startKey) {
      if (blocks.length >= MAX_ROWS) break;
      current = {};
      blocks.push(current);
    }
    if (!current) continue;
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    current[key] = value;
  }
  return blocks;
}

/**
 * Vendor guess from a device name, used to fill `vendor` when the collector
 * itself does not label it. Deliberately conservative: an unrecognised name
 * stays "unknown" rather than being filed under a plausible vendor.
 */
export function vendorFromName(name: string): GpuVendor {
  const n = name.toLowerCase();
  if (/(nvidia|tesla |geforce|quadro|rtx |gtx |titan |a100|a800|h100|h200|h800|b100|b200|l40|l40s|a40|a30|p40|p100|v100|k80|jetson)/.test(n))
    return "nvidia";
  if (/(radeon|instinct|amd.*(gpu|mi[1-9])|mi50|mi100|mi210|mi250|mi300)/.test(n)) return "amd";
  if (/(intel|arc |iris|uhd |data center gpu max|max 1100|max 1550)/.test(n)) return "intel";
  return "unknown";
}

/** NVIDIA normalizes bus ids to an 8-hex-digit domain; everyone else uses 4. */
export function normalizePci(pci: string | null | undefined): string | null {
  if (!pci) return null;
  const s = pci.trim().toLowerCase().replace(/^0{4}(?=[0-9a-f]{4}:)/, "");
  return /^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(s) ? s : null;
}

/**
 * The identity used to line a sample up with the same device next round.
 * uuid > pci > serial > index, with the source recorded so a reindexed device
 * can be told apart from a replaced one.
 */
export function pickIdentity(g: {
  uuid?: string | null;
  pci?: string | null;
  serial?: string | null;
  index: number;
}): { identity: string; uuidSource: "uuid" | "pci" | "serial" | "index" } {
  if (g.uuid && /^GPU-[0-9a-f-]{8,}$/i.test(g.uuid.trim())) return { identity: g.uuid.trim().toLowerCase(), uuidSource: "uuid" };
  if (g.uuid && g.uuid.trim().length >= 8) return { identity: g.uuid.trim().toLowerCase(), uuidSource: "uuid" };
  const pci = normalizePci(g.pci);
  if (pci) return { identity: pci, uuidSource: "pci" };
  if (g.serial && g.serial.trim().length >= 4) return { identity: g.serial.trim().toLowerCase(), uuidSource: "serial" };
  return { identity: `index:${g.index}`, uuidSource: "index" };
}

/**
 * A reading with every field explicitly null/empty and identity fields set.
 * Shared by all three vendor parsers on purpose: the "unknown reads as null"
 * contract must be expressed once, not three times.
 */
export function blankReading(
  index: number,
  vendor: GpuVendor,
  source: import("@inv/shared").GpuSource,
): import("@inv/shared").GpuReading {
  return {
    index,
    vendor,
    name: "",
    uuid: null,
    pci: null,
    serial: null,
    uuidSource: "index",
    utilPct: null,
    memUsedMb: null,
    memTotalMb: null,
    tempC: null,
    tempJunctionC: null,
    powerWatts: null,
    powerLimitWatts: null,
    ecc: null,
    eccCorrectable: null,
    eccUncorrectable: null,
    xidErrors: [],
    healthAvailable: false,
    nvlink: [],
    nvlinkSupported: false,
    nvlinkBandwidthGbPerSec: null,
    nvlinkDegraded: false,
    performanceState: null,
    smClockMHz: null,
    memClockMHz: null,
    processes: [],
    source,
  };
}
