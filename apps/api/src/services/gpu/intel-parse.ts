/**
 * Intel parsers: `intel_gpu_top -J -c 1` (JSON, one sample), `xpu-smi` for
 * Data Center GPU Max series, and the shared PCIe display-class fallback.
 *
 * intel_gpu_top prints JSON on stdout with `-J`. Its shape is stable-ish but the
 * per-engine breakdown is an open object (v1.24+), and a truncated run leaves
 * unterminated JSON — so `JSON.parse` is always inside a try and every field is
 * re-validated afterwards. Never trust a remote JSON blob.
 *
 * Note on permissions: intel_gpu_top needs read access to /dev/dri/card* (it
 * usually runs as root). Where it cannot open the device it exits non-zero and
 * prints nothing, which is a "not collected" outcome, not "0% busy".
 */
import type { GpuReading, GpuVendor } from "@inv/shared";
import { blankReading, int, normalizePci, num, pct, parseKeyBlocks, MAX_PARSE_LINES } from "./parse-util.js";

function blank(index: number, vendor: GpuVendor, source: GpuReading["source"]): GpuReading {
  return blankReading(index, vendor, source);
}

/** Client → engine → busy%, the only utilisation intel_gpu_top reports. */
function worstEngineBusy(clients: unknown): number | null {
  if (!clients || typeof clients !== "object") return null;
  let worst: number | null = null;
  for (const client of Object.values(clients as Record<string, unknown>)) {
    if (!client || typeof client !== "object") continue;
    const engines = (client as Record<string, unknown>).engines;
    if (!engines || typeof engines !== "object") continue;
    for (const engine of Object.values(engines as Record<string, unknown>)) {
      const busy = (engine as Record<string, unknown> | null)?.["busy"];
      const v = typeof busy === "number" && Number.isFinite(busy) ? busy : null;
      if (v === null) continue;
      worst = worst === null ? v : Math.max(worst, v);
    }
  }
  return worst === null ? null : Math.min(100, Math.max(0, worst));
}

/**
 * Sum a per-client `mem`/`mem+_obj` MiB figure. Values are in bytes for the
 * /proc-style keys and MiB for the "mem" key depending on version; the caller
 * only stores it when the magnitude sanity check passes.
 */
function residentMemoryMb(clients: unknown): number | null {
  if (!clients || typeof clients !== "object") return null;
  let total = 0;
  let seen = false;
  for (const client of Object.values(clients as Record<string, unknown>)) {
    if (!client || typeof client !== "object") continue;
    const raw = (client as Record<string, unknown>)["mem"] ?? (client as Record<string, unknown>)["mem+_obj"];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) continue;
    // < 1e7 ⇒ megabytes (a 2 GB-per-process figure in bytes would be 2e9).
    total += raw > 10_000_000 ? raw / (1024 * 1024) : raw;
    seen = true;
  }
  return seen ? Math.round(total) : null;
}

export interface IntelGpuTopParse {
  gpus: GpuReading[];
  /** Reason the JSON could not be used, when it could not. */
  note: string | null;
}

/**
 * `intel_gpu_top -J -c 1` — concatenated JSON objects, one per client, wrapped
 * by a top-level object when `-c 1` finishes:
 *
 *   { "clients":{ "pid":{ "card_no":"0","name":"…","busy":…,"mem":…,"engines":{…} } },
 *     "card_info":[{ "card_no":"0","pci_dev":"0000:03:00.0","device":"0x56b0","subdevice":"…" }] }
 *
 * Older versions print ONE object per client with no wrapper. Both shapes are
 * handled; anything that is not valid JSON yields an empty result plus a note.
 */
export function parseIntelGpuTop(lines: string[]): IntelGpuTopParse {
  const raw = lines.join("\n").trim();
  if (!raw) return { gpus: [], note: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A concatenated stream of top-level objects is valid for some versions;
    // retry by wrapping in an array. Anything that still fails is garbage.
    try {
      parsed = JSON.parse(`[${raw.replace(/\}\s*\n\s*\{/g, "},{")}]`);
    } catch {
      return { gpus: [], note: "intel_gpu_top JSON unparseable (truncated or non-JSON output)" };
    }
  }

  const items: Record<string, unknown>[] = [];
  const perCard = new Map<string, GpuReading>();
  const cardInfo: Record<string, unknown>[] = [];

  const collectClients = (obj: Record<string, unknown>) => {
    const clients = obj["clients"];
    if (clients && typeof clients === "object") {
      Object.assign(perCard, {});
      for (const client of Object.values(clients as Record<string, unknown>)) {
        if (client && typeof client === "object") items.push(client as Record<string, unknown>);
      }
    }
    const info = obj["card_info"] ?? obj["card"];
    if (Array.isArray(info)) {
      for (const c of info) if (c && typeof c === "object") cardInfo.push(c as Record<string, unknown>);
    } else if (info && typeof info === "object") {
      cardInfo.push(info as Record<string, unknown>);
    }
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (obj["clients"] || obj["card_info"] || obj["card"]) collectClients(obj);
      else items.push(obj);
    }
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (obj["clients"] || obj["card_info"] || obj["card"]) collectClients(obj);
    else items.push(obj);
  }

  const cardName = (cardNo: string): { pci: string | null; device: string | null } => {
    for (const info of cardInfo) {
      const cn = String(info["card_no"] ?? info["card"] ?? "");
      if (cn && cn !== cardNo) continue;
      const pci = info["pci_dev"] ?? info["pci"] ?? info["bus"];
      const device = info["device"] ?? info["device_id"];
      return {
        pci: typeof pci === "string" ? normalizePci(pci) : null,
        device: typeof device === "string" ? device : null,
      };
    }
    return { pci: null, device: null };
  };

  for (const client of items.slice(0, 256)) {
    const cardNoRaw = String(client["card_no"] ?? client["card"] ?? "0");
    const cardNo = int(cardNoRaw.match(/\d+/)?.[0], 63) ?? 0;
    let g = perCard.get(String(cardNo));
    if (!g) {
      g = blank(cardNo, "intel", "intel_gpu_top");
      const info = cardName(cardNoRaw);
      g.pci = info.pci;
      g.name = info.pci ? `Intel GPU (${info.pci})` : `Intel GPU ${cardNo}`;
      g.uuidSource = info.pci ? "pci" : "index";
      perCard.set(String(cardNo), g);
    }
    // Client busy values are fractions of one core's worth of time over the
    // sample window; the max across engines is the closest thing to "GPU busy".
    const busy = worstEngineBusy({ self: client });
    if (busy !== null) g.utilPct = g.utilPct === null ? busy : Math.max(g.utilPct, busy);
    const mem = residentMemoryMb({ self: client });
    if (mem !== null) g.memUsedMb = (g.memUsedMb ?? 0) + mem;
    const freq = client["frequency"];
    if (freq && typeof freq === "object") {
      const actRaw = (freq as Record<string, unknown>)["actual"];
      const act = typeof actRaw === "number" || typeof actRaw === "string" ? num(actRaw) : null;
      // intel_gpu_top reports MHz here (render frequency), not MHz*1000.
      if (act !== null) g.smClockMHz = Math.round(act);
    }
  }

  const gpus = [...perCard.values()].sort((a, b) => a.index - b.index);
  if (gpus.length === 0) return { gpus: [], note: "intel_gpu_top JSON held no client or card_info entries" };
  return { gpus, note: null };
}

/**
 * `xpu-smi dump` / `xpu-smi list` (XPU Manager) for Data Center GPU Max.
 *
 * dump emits comma-separated telemetry with a leading epoch column and a
 * device column ("0", "0_0" for a tile). Memory and utilisation come out of
 * `-m 0,1,2,3` (device / engine / memory / assistant) metric groups. The tool's
 * wording and column count move between releases, so this parser looks for the
 * numeric fields it recognizes by position AFTER the leading epoch+device pair
 * and validates the ranges; on any mismatch it yields nothing.
 *
 * This is the least stable vendor interface in the package, which is why it is
 * last in the fallback order and why a host with a working intel_gpu_top never
 * consults it.
 *
 * `defaultDevice` exists because the probe runs `xpu-smi dump -d 0`, and a
 * single-device dump prints NO device column at all — the device is the `-d`
 * argument. Guessing it from a data column would attribute one tile's counters
 * to another card, so the caller states it explicitly.
 */
export function parseXpuSmi(lines: string[], defaultDevice = 0): GpuReading[] {
  const perDevice = new Map<number, GpuReading>();
  const ensure = (dev: number): GpuReading => {
    let g = perDevice.get(dev);
    if (!g) {
      g = blank(dev, "intel", "xpu-smi");
      g.name = `Intel GPU ${dev}`;
      perDevice.set(dev, g);
    }
    return g;
  };

  /** A leading time token marks a telemetry row. XPU Manager has printed it
   *  three ways across releases: `HH:MM:SS`, `MM/DD/YYYY HH:MM:SS`, epoch. */
  const TIME_CELL = /^(?:\d{10,}|\d{1,2}:\d{2}:\d{2}|\d{1,2}\/\d{1,2}\/\d{4})$/;
  const TILE_CELL = /^(\d{1,2})(?:_\d+)?$/;

  const cellsOf = (line: string) => line.split(",").map((c) => c.trim()).filter((c) => c.length > 0);

  /**
   * The legend column names, in order. Data rows are aligned to it from the
   * RIGHT: a row carries one or two leading tokens the legend does not (tile id,
   * device id), and anything counted from the left shifts every column by that
   * many — which is how temperature ends up reported as utilization.
   */
  let header: string[] | null = null;

  for (const raw of lines.slice(0, MAX_PARSE_LINES)) {
    const line = raw.replace(/^#\s?/, "").trim();
    if (!line) continue;
    const cells = cellsOf(line);
    if (cells.length < 3) continue;
    if (TIME_CELL.test(cells[0]!) || (TILE_CELL.test(cells[0]!) && TIME_CELL.test(cells[1] ?? ""))) {
      if (!header) continue; // telemetry with no legend: not interpreted at all
      let dev = defaultDevice;
      const lead = cells.length - header.length;
      if (lead < 0) continue; // shorter than the legend: truncated, unsafe
      const row = cells.slice(cells.length - header.length);
      const tile = cells[0]!.match(TILE_CELL);
      if (lead > 0 && tile) dev = int(tile[1], 63) ?? defaultDevice;
      else if (lead > 0) {
        const explicit = int(cells[header.length === cells.length ? 0 : cells.length - header.length - 1], 63);
        if (explicit !== null) dev = explicit;
      }
      if (dev < 0 || dev > 63) continue;
      applyHeaderRow(ensure(dev), header, row);
      continue;
    }
    // Not a telemetry row: the first line that looks like a legend wins.
    if (!header && looksLikeLegend(cells)) header = cells.map((c) => c.toLowerCase());
  }

  // A device whose every cell failed validation produced no usable figure at
  // all; reporting it as a 0%-busy GPU would be exactly the fabrication this
  // package exists to avoid.
  return [...perDevice.values()]
    .filter((g) => g.utilPct !== null || g.memUsedMb !== null)
    .sort((a, b) => a.index - b.index);
}

/** Column shapes recognized in a `xpu-smi dump` legend. */
function looksLikeLegend(cells: string[]): boolean {
  return cells.some((c) => /util/i.test(c) || /memory|vram/i.test(c) || /temperature/i.test(c));
}

/**
 * Copies the legend's recognized columns from one data row onto a reading.
 *
 * Every figure is range-checked and anything RackMap cannot name is left alone:
 * a plausible wrong number is worse than a missing one. Each new row OVERWRITES
 * the previous one (the freshest sample wins) except utilization, where the
 * legend repeats one column per engine and the busiest engine is the honest
 * single figure.
 */
function applyHeaderRow(g: GpuReading, header: string[], row: string[]): void {
  const patch: Partial<GpuReading> = {};
  let util: number | null = null;
  let memTotal: number | null = null;
  let memUsed: number | null = null;
  for (let i = 0; i < header.length; i++) {
    // Legend names use both spaces and underscores ("VRAM_Used", "GPU Temp"),
    // and abbreviate ("Temp", "Mem"); collapsing separators keeps one set of
    // patterns readable and lets an unrecognised column simply not match.
    const name = header[i]!.replace(/[^a-z0-9]+/gi, " ").trim();
    const cell = row[i] ?? "";
    if (/not supported|^n\/?a$/i.test(cell)) continue;
    if (/\butil/i.test(name)) {
      const v = pct(cell);
      if (v !== null) util = util === null ? v : Math.max(util, v);
    } else if (/(^|\b)(used)\b.*\b(mem|memory|vram)\b/.test(name) || /\b(mem|memory|vram)\b.*\bused\b/.test(name)) {
      const v = int(cell);
      if (v !== null && v >= 0 && v < 100_000_000) memUsed = v;
    } else if (/\b(mem|memory|vram)\b.*\b(total|free|physical)\b/.test(name)) {
      const v = int(cell);
      if (v !== null && v >= 0 && v < 100_000_000) memTotal = v;
    } else if (/\b(temp|temperature)\b/.test(name)) {
      const v = int(cell);
      if (v === null || v < -50 || v > 200) continue;
      if (/\b(junction|hotspot|memory)\b/.test(name)) patch.tempJunctionC = v;
      else patch.tempC = v;
    } else if (/\bpower\b/.test(name) && /\b(limit|cap)\b/.test(name)) {
      const v = num(cell);
      if (v !== null && v >= 0 && v < 5000) patch.powerLimitWatts = v;
    } else if (/\bpower\b/.test(name)) {
      const v = num(cell);
      if (v !== null && v >= 0 && v < 5000) patch.powerWatts = v;
    }
  }
  // A "free" column is only a total when the same row also gave "used". The
  // word test runs on the SEPARATORS-COLLAPSED legend ("VRAM_Free" → "VRAM
  // Free"); `\b` alone does not fire inside an identifier-like token.
  const totalIsFree = header.some((h) => {
    const n = h.replace(/[^a-z0-9]+/gi, " ");
    return /\bfree\b/i.test(n) && /\b(mem|memory|vram)\b/i.test(n);
  });
  if (memUsed !== null) patch.memUsedMb = memUsed;
  if (memTotal !== null) patch.memTotalMb = totalIsFree && memUsed !== null ? memTotal + memUsed : memTotal;

  Object.assign(g, patch);
  if (util !== null) g.utilPct = util;
}

/**
 * `xpu-smi list` identity rows. Only used to attach a PCI address (and therefore
 * a stable identity) to dump rows.
 *
 * XPU Manager has printed the table three ways — `  0) … 0000:03:00.0 …`,
 * `Device: 0 … 0000:05:00.0` and a box-drawn table — so the address is located
 * by shape and the device number by the first unambiguous small integer on the
 * same line. A line with a BDF but no readable index is skipped rather than
 * guessed: a wrong index would give one card another card's address.
 */
export interface XpuIdentity {
  pci: string;
  name: string | null;
}

export function parseXpuList(lines: string[]): Map<number, XpuIdentity> {
  const out = new Map<number, XpuIdentity>();
  for (const raw of lines.slice(0, MAX_PARSE_LINES)) {
    const bus = raw.match(/([0-9a-fA-F]{4,8}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7])/);
    if (!bus) continue;
    const explicit =
      raw.match(/device[^0-9]{0,6}(\d{1,2})\b/i) ?? raw.match(/^\s*(\d{1,2})\)/) ?? raw.match(/[║|]\s*(\d{1,2})\s*[║|]/);
    if (!explicit) continue;
    const dev = int(explicit[1], 63);
    if (dev === null) continue;
    // The same line often carries the marketing name, which is the only place
    // xpu-smi gives one — `dump` prints numbers only.
    const pci = normalizePci(bus[1]!);
    if (!pci) continue;
    // The same line often carries the marketing name, which is the only place
    // xpu-smi gives one — `dump` prints numbers only.
    const name = raw.match(/Intel\(R\)?\s+[^,"|]+/)?.[0]?.trim() ?? null;
    out.set(dev, { pci, name: name || null });
  }
  return out;
}

/**
 * The PCIe display-class fallback (GPUPCI section): every display controller
 * visible in sysfs, whichever driver owns it. Used ONLY to give a card an
 * identity row when no telemetry source answered, so the fleet count is honest.
 * Vendor comes from the PCI vendor id: 0x10de NVIDIA, 0x1002 AMD, 0x8086 Intel.
 */
export const PCI_VENDORS: Record<string, GpuVendor> = {
  "0x10de": "nvidia",
  "0x1002": "amd",
  "0x8086": "intel",
};

export interface PciDeviceRow {
  pci: string;
  vendorId: string | null;
  deviceId: string | null;
  vendor: GpuVendor;
  numaNode: number | null;
}

export function parsePciDisplayDevices(lines: string[]): PciDeviceRow[] {
  const blocks = parseKeyBlocks(lines, "PCI");
  const rows: PciDeviceRow[] = [];
  for (const b of blocks) {
    const pci = normalizePci(b.PCI);
    if (!pci) continue;
    const vendorId = (b.VENDOR ?? "").toLowerCase() || null;
    rows.push({
      pci,
      vendorId,
      deviceId: (b.DEVICE ?? "").toLowerCase() || null,
      vendor: PCI_VENDORS[vendorId ?? ""] ?? "unknown",
      numaNode: int(b.NUMA, 64),
    });
  }
  return rows;
}
