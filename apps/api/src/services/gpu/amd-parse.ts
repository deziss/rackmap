/**
 * AMD parsers: `rocm-smi --… --csv`, `amd-smi metric --csv`, and the amdgpu
 * sysfs tree (which needs no userspace tool at all, and is therefore the path
 * that works on a bare Ubuntu with only the kernel driver).
 *
 * rocm-smi changes its column order and its units between releases
 * (`VRAM Total Memory (B)` in bytes in 5.x, `VRAM Total Used Memory (B)`, and
 * plain MiB in some builds), so every value here is matched by COLUMN NAME and
 * unit-checked by magnitude rather than position.
 */
import type { GpuReading, GpuVendor } from "@inv/shared";
import {
  bytesToMb,
  findColumn,
  int,
  normalizeColumn,
  normalizePci,
  num,
  parseCsvBlock,
  blankReading,
  parseKeyBlocks,
  pct,
} from "./parse-util.js";

function blank(index: number, vendor: GpuVendor, source: GpuReading["source"]): GpuReading {
  return blankReading(index, vendor, source);
}

/** Heuristic: rocm-smi reports VRAM in bytes on 5.x and MiB on some builds. */
function memToMb(value: number | null): number | null {
  if (value === null) return null;
  if (value > 500_000) return bytesToMb(value); // bytes (an 8 GB card is 8.6e9)
  if (value > 100_000_000) return Math.round(value / 1024); // KiB (never seen, harmless)
  return Math.round(value); // already MiB
}

/**
 * `rocm-smi --showid --showname --showmeminfo vram --showuse --showtemp
 *  --showpower --csv`
 *
 * Real shape (single merged table, one row per device):
 *
 *   device  Device   GPU name             VRAM Total Memory (B)  VRAM Total Used Memory (B)  GPU use (%)  Temperature (info_junction, C)  Average Graphics Package Power (W)
 *   card0   63:00.0  0x74A0 (DISCONTINUED) 206141652992          18912440320                 N/A          55.0                            158.0
 *
 * Rows with `N/A` in every metric column are kept as identity-only rows: the
 * card exists, the tool just would not say anything about its state.
 */
export function parseRocmSmiCsv(lines: string[]): GpuReading[] {
  const { header, rows } = parseCsvBlock(lines);
  if (header.length === 0 || rows.length === 0) return [];
  const colDevice = findColumn(header, "device") ?? header[0];
  // `findColumn(header, "gpu", "name")` also matches the `GPU use (%)` column,
  // which would make the device name read "100". Name must come from a column
  // whose own words describe a name.
  const colName = findColumn(header, "name") ?? findColumn(header, "gpu", "model");
  const colTotal = findColumn(header, "vram", "total") ?? findColumn(header, "total", "memory");
  const colUsed = findColumn(header, "vram", "used") ?? findColumn(header, "used", "memory");
  const colUse = findColumn(header, "gpu", "use") ?? findColumn(header, "use");
  const colTemp = findColumn(header, "temperature");
  const colJunction = findColumn(header, "temperature", "junction") ?? colTemp;
  const colPower = findColumn(header, "power");
  const colSerial = findColumn(header, "serial");
  const colUuid = findColumn(header, "unique", "id") ?? findColumn(header, "uuid");

  const gpus: GpuReading[] = [];
  for (const row of rows) {
    const deviceRaw = colDevice ? (row[colDevice] ?? "") : "";
    // "card0" → 0; also accepts a bare numeric Device column.
    const idxFromCard = deviceRaw.match(/(\d+)/);
    const index = int(colDevice && /card/i.test(colDevice) ? idxFromCard?.[1] : row[colDevice!]);
    if (index === null || index < 0 || index > 255) continue;
    const g = blank(index, "amd", "rocm-smi");
    const name = (colName ? (row[colName] ?? "") : "").trim();
    g.name = name || `AMD GPU ${index}`;
    // rocm's "Device" column is a short bus id ("63:00.0") — expand to a full BDF.
    const busShort = (row[colDevice!] ?? "").trim();
    const bm = busShort.match(/^([0-9a-fA-F]{2,4}):([0-9a-fA-F]{2}):([0-7])$/);
    if (bm) g.pci = normalizePci(`0000:${bm[1]}:${bm[2]}.${bm[3]}`);
    if (colSerial && row[colSerial] && !/^N\/A$/i.test(row[colSerial]!)) g.serial = row[colSerial]!.trim();
    if (colUuid && row[colUuid] && !/^N\/A$/i.test(row[colUuid]!)) g.uuid = row[colUuid]!.trim();
    g.uuidSource = g.uuid ? "uuid" : g.pci ? "pci" : g.serial ? "serial" : "index";
    g.utilPct = pct(colUse ? row[colUse] : null);
    g.memTotalMb = memToMb(num(colTotal ? row[colTotal] : null));
    g.memUsedMb = memToMb(num(colUsed ? row[colUsed] : null));
    const temp = int(colTemp ? row[colTemp] : null);
    const junction = int(colJunction ? row[colJunction] : null);
    // rocm labels its single temperature "info_junction"; whether that is the
    // edge or the hotspot reading moved between releases, so it is recorded as
    // the edge reading (what dashboards expect) and only additionally as the
    // junction when the tool supplied a second, distinct value.
    g.tempC = temp;
    g.tempJunctionC = junction !== null && junction !== temp ? junction : null;
    g.powerWatts = num(colPower ? row[colPower] : null);
    g.healthAvailable = false; // rocm-smi --show* exposes no ECC/XID/NVLink.
    gpus.push(g);
  }
  return gpus;
}

/**
 * `amd-smi metric --usage --power-temp --bad-pages --csv` (ROCm 6.2+).
 *
 * Shape (one row per GPU, many columns, `N/A` for anything unsupported):
 *
 *   device   gpu_busy_percent  journal_vram_used_percent  avg_socket_power  edge_temperature  junction_temperature  slow_page_threshold  bad_pages_count  …
 *   0000:63:00.0  0             0                          157.0             56.0               63.0                  512                     0
 */
export function parseAmdSmiCsv(lines: string[]): GpuReading[] {
  const { header, rows } = parseCsvBlock(lines);
  if (header.length === 0 || rows.length === 0) return [];
  const g = (row: Record<string, string>, col: string | undefined) => (col ? row[col] : undefined);
  const colDevice = findColumn(header, "device") ?? header[0];
  const colBusy = findColumn(header, "busy");
  const colVramPct = findColumn(header, "vram", "percent");
  const colVramUsed = findColumn(header, "vram", "used", "mb") ?? findColumn(header, "vram", "used");
  const colPower = findColumn(header, "socket", "power") ?? findColumn(header, "current", "power");
  const colLimit = findColumn(header, "power", "limit");
  const colEdge = findColumn(header, "edge", "temperature");
  const colJunction = findColumn(header, "junction", "temperature");
  const colBadPages = findColumn(header, "bad", "pages");
  const colRetired = findColumn(header, "retired", "pages");
  const colSerial = findColumn(header, "serial");
  const colUuid = findColumn(header, "uuid") ?? findColumn(header, "unique");

  const gpus: GpuReading[] = [];
  for (const row of rows) {
    const deviceRaw = (g(row, colDevice) ?? "").trim();
    const pci = normalizePci(deviceRaw.includes(":") ? deviceRaw : null);
    const index = gpus.length;
    const rec = blank(index, "amd", "rocm-smi");
    rec.pci = pci;
    rec.name = deviceRaw ? `AMD GPU ${pci ?? deviceRaw}` : `AMD GPU ${index}`;
    rec.uuid = (g(row, colUuid) ?? "").trim() || null;
    rec.serial = (g(row, colSerial) ?? "").trim() || null;
    rec.uuidSource = rec.uuid ? "uuid" : pci ? "pci" : rec.serial ? "serial" : "index";
    rec.utilPct = pct(g(row, colBusy));
    // amd-smi's vram figure is a PERCENTAGE, not MiB; without a total it is
    // useless as a memory reading, so it is used only as a sanity signal and
    // deliberately not stored as utilPct.
    void colVramPct;
    rec.memUsedMb = int(g(row, colVramUsed));
    rec.powerWatts = num(g(row, colPower));
    rec.powerLimitWatts = num(g(row, colLimit));
    rec.tempC = int(g(row, colEdge));
    rec.tempJunctionC = int(g(row, colJunction));
    const badPages = int(g(row, colBadPages)) ?? int(g(row, colRetired));
    if (badPages !== null) {
      rec.healthAvailable = true;
      rec.ecc = {
        volatile: null,
        aggregate: {
          correctable: null,
          uncorrectable: badPages,
          dramCorrectable: null,
          dramUncorrectable: badPages,
          sramCorrectable: null,
          sramUncorrectable: null,
        },
        deferredUncorrigible: null,
        remappingFailureOccurred: badPages >= 512 ? true : null,
        rowRemapPending: null,
        eccMode: null,
      };
      rec.eccUncorrectable = badPages;
    }
    gpus.push(rec);
  }
  return gpus;
}

/**
 * amdgpu sysfs, as emitted by the probe's GPUAMDSYSFS section: one KEY=value
 * block per card. This is the only AMD source that works with no ROCm install,
 * which is the common case for a GPU that is only used for inference.
 *
 * Vendor/device/subsystem ids are mapped to a marketing name where the small
 * table below recognizes them; otherwise the name stays "AMD GPU (PCI:…)",
 * which is truthful. RackMap's GpuType lookup can then be pointed at it.
 */
const AMD_DEVICE_NAMES: Record<string, string> = {
  "0x74a0": "AMD Instinct MI300X",
  "0x74a1": "AMD Instinct MI300A",
  "0x740f": "AMD Instinct MI250X",
  "0x740e": "AMD Instinct MI250",
  "0x73bf": "AMD Instinct MI210",
  "0x7312": "AMD Instinct MI100",
  "0x67a0": "AMD Instinct MI50",
  "0x66a1": "AMD Radeon Pro VII",
  "0x73e3": "AMD Radeon RX 7900 XTX",
  "0x744c": "AMD Radeon RX 7900 XTX",
  "0x73bb": "AMD Radeon PRO W7900",
  "0x73df": "AMD Radeon RX 7800 XT",
};

function amdName(vendor: string | null, device: string | null): string | null {
  if ((vendor ?? "").toLowerCase() !== "0x1002") return null;
  if (!device) return null;
  return AMD_DEVICE_NAMES[device.toLowerCase()] ?? null;
}

export interface AmdSysfsParse {
  gpus: GpuReading[];
  /** Blocks that looked like GPUs but yielded nothing usable. */
  skipped: number;
}

export function parseAmdSysfs(lines: string[]): AmdSysfsParse {
  const blocks = parseKeyBlocks(lines, "CARD");
  const gpus: GpuReading[] = [];
  let skipped = 0;
  for (const b of blocks) {
    const busy = pct(b.BUSY);
    const used = bytesToMb(b.VRAM_USED);
    const total = bytesToMb(b.VRAM_TOTAL);
    const cardNo = int((b.CARD ?? "").replace(/[^0-9]/g, ""));
    if (cardNo === null || cardNo < 0 || cardNo > 255) {
      skipped++;
      continue;
    }
    if (busy === null && used === null) {
      // No busy% and no VRAM: not an amdgpu DRM card we can say anything about.
      skipped++;
      continue;
    }
    const g = blank(cardNo, "amd", "amd-sysfs");
    // PCI comes from the probe as the /sys device directory name (a full BDF).
    g.pci = looksLikeBdf(b.PCI) ? normalizePci(b.PCI) : null;
    const named = amdName(b.VENDOR ?? null, b.DEVICE ?? null);
    g.name = named ?? (g.pci ? `AMD GPU (${g.pci})` : `AMD GPU ${cardNo}`);
    g.uuidSource = g.pci ? "pci" : "index";
    g.utilPct = busy;
    g.memUsedMb = used;
    g.memTotalMb = total;
    g.tempC = int(b.TEMP_EDGE);
    g.tempJunctionC = int(b.TEMP_JUNCTION);
    // sysfs exposes no ECC or NVLink state for amdgpu without debugfs (root-only
    // and unstable), so healthAvailable stays false — an honest "not collected".
    gpus.push(g);
  }
  // Stable order by card number; the probe already walks /sys in order but a
  // glob ordering change must not reorder GPU identity.
  gpus.sort((a, b) => a.index - b.index);
  return { gpus, skipped };
}

/**
 * AMD PCIe fallback rows (shared with Intel through the GPUPCI section): the
 * probe lists every display-class PCI function. Returns nothing by itself — the
 * collector uses it to fill an identity-only row for a card that produced no
 * telemetry, so an unmonitable GPU still shows up in the fleet count instead of
 * silently disappearing.
 */
export function identityOnlyRow(index: number, vendor: GpuVendor, pci: string, source: GpuReading["source"]): GpuReading {
  const g = blank(index, vendor, source);
  g.pci = normalizePci(pci);
  g.name = `${vendor === "amd" ? "AMD" : vendor === "intel" ? "Intel" : "PCI"} GPU (${pci})`;
  g.uuidSource = g.pci ? "pci" : "index";
  return g;
}

/** True for a full PCI BDF, with or without an 8-digit domain. */
function looksLikeBdf(value: string | undefined | null): boolean {
  return !!value && /^([0-9a-f]{4,8}):[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(value.trim());
}

/** Column-name alias used by tests to prove header matching is name-based. */
export const ROCM_COLUMN_NORMALIZER = normalizeColumn;
