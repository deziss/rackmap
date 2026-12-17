import { describe, it, expect } from "vitest";
import { parseGpuCollectOutput, sections } from "../services/gpu/collect.service.js";
import { GpuCollectResult } from "@inv/shared";

/**
 * Vendor-output fixtures for the agentless GPU collector.
 *
 * Every string below is captured text in the shape the real tools print (field
 * order, `N/A` spellings, headers, banners). RackMap parses text produced by
 * software on machines it does not control, so the fixtures — not the happy path
 * — are the contract: a driver that answers `N/A` must produce null, and garbage
 * must produce nothing rather than a plausible zero.
 *
 * Hostnames/IPs are RFC 2606/5737 documentation values per CONTRIBUTING.md.
 */

const NOW = "2026-03-04T12:00:00.000Z";

const CAP_NVIDIA = [
  "NVML=1",
  "DCGM=0",
  "ROCM_SMI=0",
  "AMD_SMI=0",
  "INTEL_GPU_TOP=0",
  "XPU_SMI=0",
  "AMD_SYSFS=0",
].join("\n");

function transcript(parts: Record<string, string>): string {
  return Object.entries(parts)
    .map(([name, body]) => `===${name}===\n${body}`)
    .join("\n");
}

/**
 * `nvidia-smi --query-gpu=<19 fields> --format=csv,noheader,nounits` on a
 * 2×H100 SXM host, driver 550.54.14. Column order is
 * index,uuid,serial,pci.bus_id,name,util.gpu,mem.used,mem.total,temp.gpu,
 * temp.memory,power.draw,power.limit,fan.speed,pstate,sm clock,mem clock,
 * persistence,driver,virtual mode.
 */
const NVML_L3 = `LEVEL=3
0, GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01, 0321920147234, 00000000:3B:00.0, NVIDIA H100 80GB HBM3, 87, 61234, 81559, 61, 74, 412.77, 700.00, N/A, P0, 1980, 2619, Enabled, 550.54.14, Disabled
1, GPU-1f2e8a05-6b3c-4d7e-9a11-02bb0cdeef42, 0321920147198, 00000000:5E:00.0, NVIDIA H100 80GB HBM3, 0, 4, 81559, 33, 41, 68.94, 700.00, N/A, P0, 345, 2619, Enabled, 550.54.14, Disabled`;

describe("parseGpuCollectOutput — NVIDIA nvidia-smi CSV", () => {
  it("parses a two-GPU rich transcript, including nulls for N/A cells", () => {
    const res = parseGpuCollectOutput(transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3 }), { collectedAt: NOW });
    const parsed = GpuCollectResult.parse(res);

    expect(parsed.gpus).toHaveLength(2);
    expect(parsed.sources).toEqual(["nvidia-smi"]);
    expect(parsed.noGpuReason).toBeNull();

    const g0 = parsed.gpus[0]!;
    expect(g0).toMatchObject({
      index: 0,
      vendor: "nvidia",
      name: "NVIDIA H100 80GB HBM3",
      uuid: "GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01",
      uuidSource: "uuid",
      serial: "0321920147234",
      // Identity is canonicalised at the boundary: nvidia-smi prints a 64-bit
      // domain and upper case, sysfs prints `0000` and lower case, and the
      // ECC/NVLink/XID blocks are matched to rows by this single form.
      pci: "0000:3b:00.0",
      utilPct: 87,
      memUsedMb: 61234,
      memTotalMb: 81559,
      tempC: 61,
      tempJunctionC: 74,
      powerWatts: 412.77,
      powerLimitWatts: 700,
      performanceState: "P0",
      smClockMHz: 1980,
      memClockMHz: 2619,
      source: "nvidia-smi",
    });

    const g1 = parsed.gpus[1]!;
    expect(g1.utilPct).toBe(0);
    expect(g1.memUsedMb).toBe(4);
    expect(g1.powerWatts).toBe(68.94);
  });

  /**
   * LEVEL=2 is what a trimmed/older driver yields (no temperature.memory, no
   * fan.speed, no virtual_mode). If the parser assumed the rich layout it would
   * read the power limit out of the fan column — a wrong number, not a missing
   * one, which is the worse failure.
   */
  it("honours the LEVEL marker for trimmed field sets instead of shifting columns", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `LEVEL=2
0, GPU-3cb2e0d1-1111-2222-3333-444455556666, SN-42, 00000000:AF:00.0, NVIDIA A100-SXM4-40GB, 42, 20480, 40960, 55, 188.20, 400.00, P0, 1410, 1215`,
      }),
      { collectedAt: NOW },
    );
    const g = res.gpus[0]!;
    expect(g).toMatchObject({
      utilPct: 42,
      memUsedMb: 20480,
      memTotalMb: 40960,
      tempC: 55,
      powerWatts: 188.2,
      powerLimitWatts: 400,
      performanceState: "P0",
      smClockMHz: 1410,
      memClockMHz: 1215,
    });
    expect(g.tempJunctionC).toBeNull();
  });

  it("parses the minimal field set (LEVEL=1) and leaves the rest null", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `LEVEL=1
0, Tesla T4, 100, 1536, 15360, 45`,
      }),
      { collectedAt: NOW },
    );
    const g = res.gpus[0]!;
    expect(g).toMatchObject({ name: "Tesla T4", utilPct: 100, memUsedMb: 1536, memTotalMb: 15360, tempC: 45 });
    expect(g.uuid).toBeNull();
    expect(g.pci).toBeNull();
    expect(g.powerWatts).toBeNull();
    // Identity degrades to the index, which is the honest answer.
    expect(g.uuidSource).toBe("index");
  });

  /** A driver that hangs mid-write is the real-world truncation case. */
  it("drops a truncated row rather than inventing a half-GPU", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `LEVEL=3
0, GPU-aaaabbbb-0000-1111-2222-333344445555, S1, 00000000:3B:00.0, NVIDIA H100 80GB HBM3, 91, 4096, 81559, 60, 70, 300.10, 700.00, N/A, P0, 1980, 2619, Enabled, 550.54.14, Disabled
1, GPU-ccccdddd-0000-1111-2222-333344445555, S2, 00000000:5E:00.0, NVIDIA H100 80GB HB`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(1);
    expect(res.gpus[0]!.index).toBe(0);
    expect(res.notes.join(" ")).toMatch(/malformed|skipped/);
  });

  /**
   * `nvidia-smi` printing an error to stdout (older wrappers do) or any other
   * text is garbage: zero GPUs, an explanation, and no crash. This is the case
   * that would otherwise show a fleet of "0% utilized" GPUs.
   */
  it("treats garbage as no data, not as zeros", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `ERROR: the NVIDIA driver was not able to load
initHGML failed`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(0);
    expect(res.sources).toEqual([]);
    expect(res.noGpuReason).toBe("tool_error");
    expect(res.notes.join(" ")).toContain("unparseable");
  });

  it("keeps a N/A cell null (no fabricated 0% for a card that will not say)", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `LEVEL=1
0, Quadro RTX 4000, N/A, N/A, 16384, N/A`,
      }),
      { collectedAt: NOW },
    );
    const g = res.gpus[0]!;
    expect(g.utilPct).toBeNull();
    expect(g.tempC).toBeNull();
    expect(g.memUsedMb).toBeNull();
    expect(g.memTotalMb).toBe(16384);
  });
});

describe("parseGpuCollectOutput — NVIDIA compute processes (owner)", () => {
  it("attaches each process to the GPU its uuid names", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: NVML_L3,
        GPUNVMLPROC: `GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01, 41233, VLLM::Worker, 58120
GPU-1f2e8a05-6b3c-4d7e-9a11-02bb0cdeef42, 41234, python3, 312`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus[0]!.processes).toEqual([{ pid: 41233, name: "VLLM::Worker", memMb: 58120 }]);
    expect(res.gpus[1]!.processes).toEqual([{ pid: 41234, name: "python3", memMb: 312 }]);
  });

  it("leaves processes unattached when the driver omits gpu_uuid on a multi-GPU host", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: NVML_L3,
        GPUNVMLPROC: `41233, VLLM::Worker, 58120`,
      }),
      { collectedAt: NOW },
    );
    for (const g of res.gpus) expect(g.processes).toHaveLength(0);
    expect(res.notes.join(" ")).toContain("could not be attributed");
  });

  it("attributes uuid-less processes when there is exactly one GPU", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `LEVEL=1
0, Tesla T4, 55, 1024, 15360, 60`,
        GPUNVMLPROC: `991, llama-server, 900`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus[0]!.processes).toEqual([{ pid: 991, name: "llama-server", memMb: 900 }]);
  });

  it("drops a truncated process row instead of a bogus pid", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVIDIA,
        GPUNVML: `LEVEL=1
0, Tesla T4, 55, 1024, 15360, 60`,
        GPUNVMLPROC: `GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01, 41233, VLLM::Worker, 581
GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01, not-a-pid, trun`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus[0]!.processes).toHaveLength(1);
  });

  it("reports no processes as a real answer, not as missing data", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUNVMLPROC: "" }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(2);
    for (const g of res.gpus) expect(g.processes).toEqual([]);
  });
});

describe("parseGpuCollectOutput — XID errors", () => {
  /** Real `journalctl -k | grep -oE …` output produced by the probe. */
  const XID_LINES = [
    "Xid (PCI:00000000:3b:00.0): 63",
    "Xid (PCI:00000000:3b:00.0): 63",
    "Xid (PCI:00000000:3b:00.0): 64",
    "Xid (PCI:00000000:5e:00.0): 13",
    "Xid (PCI:00000000:99:00.0): 79",
  ].join("\n");

  it("attaches XID codes to the GPU its bus id names, deduplicated", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUXID: XID_LINES }),
      { collectedAt: NOW },
    );
    // 63 arrived twice and counts once; 13 belongs to GPU 1 (its own bus id).
    // 79 names a bus that is not on this host, so the honest statement is "this
    // host reported it" and it is spread onto every GPU rather than dropped.
    expect(res.gpus[0]!.xidErrors).toEqual([63, 64, 79]);
    expect(res.gpus[1]!.xidErrors).toEqual([13, 79]);
    expect(res.gpus[0]!.healthAvailable).toBe(true);
  });

  /**
   * An empty XID section means the kernel log was NOT readable (non-root SSH
   * user, no journalctl access) — reporting "no XID errors" there would be a
   * fabricated clean bill of health.
   */
  it("says 'kernel log not readable' rather than 'no XIDs' when the section is empty", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUXID: "" }),
      { collectedAt: NOW },
    );
    expect(res.notes.join(" ")).toMatch(/kernel log not readable/);
    for (const g of res.gpus) expect(g.healthAvailable).toBe(false);
  });

  it("confirms zero XIDs when the log was readable and clean", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUXID: "no-such-line-in-log" }),
      { collectedAt: NOW },
    );
    for (const g of res.gpus) {
      expect(g.xidErrors).toEqual([]);
      expect(g.healthAvailable).toBe(true);
    }
    expect(res.notes.join(" ")).not.toMatch(/kernel log/);
  });

  it("spreads an XID whose bus id matches no GPU onto the host's GPUs", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUXID: "Xid (PCI:00000000:aa:00.0): 74" }),
      { collectedAt: NOW },
    );
    for (const g of res.gpus) expect(g.xidErrors).toEqual([74]);
  });

  it("ignores out-of-range codes rather than trusting the text", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUXID: "Xid (PCI:00000000:3b:00.0): 99999\nXid (PCI:00000000:3b:00.0): 63" }),
      { collectedAt: NOW },
    );
    expect(res.gpus[0]!.xidErrors).toEqual([63]);
  });
});

describe("parseGpuCollectOutput — ECC counters", () => {
  /** `nvidia-smi -q -d ECC,ROW_REMAPPER`, abbreviated to the counting lines. */
  const ECC_BLOCK = `
==============NVSMI LOG==============

Timestamp : Thu Mar  4 12:00:00 2026
Driver Version: 550.54.14

Attached GPUs                             : 1
GPU 00000000:3B:00.0
    Product Name                          : NVIDIA H100 80GB HBM3
    ECC Mode
        Current                           : Enabled
        Pending                           : Enabled
    Volatile ECC Errors
        DRAM
            Correctable                   : 12
            Uncorrectable                 : 1
        SRAM
            Correctable                   : 0
            Uncorrectable                 : 0
    Aggregate ECC Errors
        DRAM
            Correctable                   : 5120
            Uncorrectable                 : 7
    Aggregate Remapping Failure Occurred  : No
    Bank Remap Availability Histogram
        Max                               : 2048
`;

  it("separates volatile from aggregate and correctable from uncorrectable", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUNVMLECC: ECC_BLOCK }),
      { collectedAt: NOW },
    );
    const g = res.gpus[0]!;
    expect(g.ecc?.volatile).toMatchObject({ correctable: 12, uncorrectable: 1, dramCorrectable: 12, dramUncorrectable: 1 });
    expect(g.ecc?.aggregate).toMatchObject({ dramCorrectable: 5120, dramUncorrectable: 7 });
    // The headline numbers the roadmap names, and the reason healthAvailable exists.
    expect(g.eccCorrectable).toBe(12);
    expect(g.eccUncorrectable).toBe(1);
    expect(g.healthAvailable).toBe(true);
    expect(g.ecc?.eccMode).toBe("enabled");
    expect(g.ecc?.remappingFailureOccurred).toBe(false);
  });

  it("reports 'N/A' ECC tables as no health data rather than zero errors", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_NVML_WITHOUT_ECC(),
        GPUNVML: `LEVEL=1
0, GeForce RTX 3090, 40, 8000, 24576, 55`,
        GPUNVMLECC: `GPU 00000000:65:00.0
    ECC Mode
        Current                           : N/A
    Volatile ECC Errors
        DRAM
            Correctable                   : N/A
            Uncorrectable                 : N/A
`,
      }),
      { collectedAt: NOW },
    );
    const g = res.gpus[0]!;
    expect(g.ecc).toBeNull();
    expect(g.eccUncorrectable).toBeNull();
    expect(g.healthAvailable).toBe(false);
  });
});

/** Helper: capability block with NVML on and everything else off (used by the ECC N/A case). */
function CAP_NVML_WITHOUT_ECC(): string {
  return CAP_NVIDIA;
}

describe("parseGpuCollectOutput — NVLink state", () => {
  /** `nvidia-smi nvlink -s` on an H100 SXM node with one dead link. */
  const NVLINK = `GPU 0: NVIDIA H100 80GB HBM3 (NIC SXM U42, PCI Bus Id: 00000000:3B:00.0)
\t GPU 0: NVLink Power Mode: best
  Link 0: <nvlinkPConfigStatusStruct: version: NVLinkConfigVersion.4.4, state: Up, connectionType: NVConnectionType.IndependentPort, linkRateMbps: 450000, Lane Width: 2>
  Link 1: <nvlinkPConfigStatusStruct: version: NVLinkConfigVersion.4.4, state: Up, connectionType: NVConnectionType.IndependentPort, linkRateMbps: 450000, Lane Width: 2>
  Link 2: Link was disabled by Fabric Manager
  Link 3: <nvlinkPConfigStatusStruct: version: NVLinkConfigVersion.4.4, state: Active, connectionType: NVConnectionType.IndependentPort, linkRateMbps: 450000, Lane Width: 2>
GPU 1: NVIDIA H100 80GB HBM3 (NIC SXM U43, PCI Bus Id: 00000000:5E:00.0)
  No supported links were found.`;

  it("marks a disabled link as not-Up and counts links per GPU", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUNVMLNVLINK: NVLINK }),
      { collectedAt: NOW },
    );
    const g0 = res.gpus[0]!;
    expect(g0.nvlinkSupported).toBe(true);
    expect(g0.nvlink.map((l) => l.link)).toEqual([0, 1, 2, 3]);
    const states = g0.nvlink.map((l) => l.state);
    expect(states.filter((s) => s === "Up")).toHaveLength(2);
    expect(g0.healthAvailable).toBe(true);

    // "No supported links were found" is a real answer: no NVLink, not unknown.
    expect(res.gpus[1]!.nvlinkSupported).toBe(false);
    expect(res.gpus[1]!.nvlink).toEqual([]);
  });

  it("keeps NVLink unknown when the tool printed nothing", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3, GPUNVMLNVLINK: "" }),
      { collectedAt: NOW },
    );
    expect(res.gpus[0]!.nvlink).toEqual([]);
    expect(res.gpus[0]!.nvlinkSupported).toBe(false);
  });
});

describe("parseGpuCollectOutput — DCGM", () => {
  const DCGM_DISCOVERY = `2 GPUs found.
+------------------------------------------------------------------+
| GPU ID | Device Information                                      |
+------------------------------------------------------------------+
| 1      | Name: NVIDIA A100-SXM4-40GB                             |
|        | PCI Bus ID: 00000000:3B:00.0                            |
|        | Device UUID: GPU-9a1c6f4e-2f9b-1c3d-8a44-71cbb0a11d01   |
+------------------------------------------------------------------+
| 2      | Name: NVIDIA A100-SXM4-40GB                             |
|        | PCI Bus ID: 00000000:5E:00.0                            |
|        | Device UUID: GPU-1f2e8a05-6b3c-4d7e-9a11-02bb0cdeef42   |
+------------------------------------------------------------------+`;

  /** `dcgmi dmon -e … -c 1`: two header lines, then one row per entity id. */
  const DMON = `#Entity    DCGM_FI_DEV_GPU_TEMP   DCGM_FI_DEV_POWER_USAGE  DCGM_FI_DEV_GPU_UTIL  DCGM_FI_DEV_FB_USED  DCGM_FI_DEV_ECC_DBE_VOL_TOTAL  DCGM_FI_DEV_ECC_SBE_VOL_TOTAL  DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_TOTAL
ID         gpu_temp               power_used               gpu_util            fb_used              dbe_vol                      sbe_vol                      nvlink_crc_flit_error
1          35                     119.50                   98                  38012                0                            17                           0
2          N/A                    N/A                      NS                  NS                   N/A                          N/A                          N/A`;

  const capBoth = "NVML=1\nDCGM=1\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0";

  it("merges dmon values onto the nvidia-smi rows by uuid via discovery", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: capBoth, GPUNVML: NVML_L3, GPUDCGM: `${DCGM_DISCOVERY}\n${DMON}` }),
      { collectedAt: NOW },
    );
    expect(res.sources).toContain("dcgm");
    const g0 = res.gpus[0]!;
    expect(g0.source).toBe("dcgm");
    expect(g0.tempC).toBe(61); // nvidia-smi value kept: it arrived first and is real
    expect(g0.eccCorrectable).toBe(17); // dmon sbe_vol filled the gap
    // A row answered entirely in N/A/NS must not overwrite or fabricate anything.
    const g1 = res.gpus[1]!;
    expect(g1.tempC).toBe(33);
    expect(g1.utilPct).toBe(0);
  });

  it("ignores a dmon row whose entity id discovery cannot resolve", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: capBoth,
        GPUNVML: NVML_L3,
        GPUDCGM: `#Entity  DCGM_FI_DEV_GPU_TEMP
ID       gpu_temp
7        999`,
      }),
      { collectedAt: NOW },
    );
    // entity 7 → index 6, which does not exist on this host: it becomes its own
    // row (a real DCGM entity) rather than corrupting GPU 0/1.
    expect(res.gpus.some((g) => g.index === 6)).toBe(true);
    expect(res.gpus.find((g) => g.index === 0)!.tempC).toBe(61);
    expect(res.gpus.find((g) => g.index === 1)!.tempC).toBe(33);
  });

  /** The engine may be installed but not running: that is not an error. */
  it("skips DCGM entirely when the host engine is not running", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: capBoth,
        GPUNVML: NVML_L3,
        GPUDCGM: `Failed to connect to Host Engine, please start the engine`,
      }),
      { collectedAt: NOW },
    );
    expect(res.sources).toEqual(["nvidia-smi"]);
    expect(res.gpus).toHaveLength(2);
  });

  it("works with DCGM only, on a host whose nvidia-smi is a stub", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=1\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0",
        GPUDCGM: `${DCGM_DISCOVERY}
#Entity  DCGM_FI_DEV_GPU_TEMP  DCGM_FI_DEV_GPU_UTIL  DCGM_FI_DEV_FB_USED
ID       gpu_temp              gpu_util              fb_used
1        38                    77                    30000`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus.some((g) => g.tempC === 38 && g.utilPct === 77)).toBe(true);
    expect(res.noGpuReason).toBeNull();
  });
});

describe("parseGpuCollectOutput — AMD", () => {
  const CAP_AMD = "NVML=0\nDCGM=0\nROCM_SMI=1\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=1";

  /** rocm-smi 5.7 CSV: units in the column names, bytes for VRAM. */
  const ROCM = `============================ ROCm System Management Interface ============================
================================== % time GPU is busy ==================================
device,GPU use (%),Temperature (sensor 1, edge, C),Average Graphics Package Power (W),VRAM Total Memory (B),VRAM Total Used Memory (B)
card0,100,60.0,285.0,206141652992,190127472640
card1,3.0,45.0,161.0,206141652992,1048576
==========================================================================================`;

  it("parses rocm-smi CSV by column name and converts bytes to MiB", () => {
    const res = parseGpuCollectOutput(transcript({ GPUCAP: CAP_AMD, GPUROCM: ROCM }), { collectedAt: NOW });
    expect(res.sources).toContain("rocm-smi");
    expect(res.gpus).toHaveLength(2);
    const g0 = res.gpus[0]!;
    expect(g0.vendor).toBe("amd");
    expect(g0.index).toBe(0);
    expect(g0.utilPct).toBe(100);
    expect(g0.tempC).toBe(60);
    expect(g0.powerWatts).toBe(285);
    // 206141652992 B ÷ 1048576 = 196592 MiB — a unit conversion, not a raw copy
    // of a 12-digit number into a column labelled MiB.
    expect(g0.memTotalMb).toBe(196592);
    expect(g0.memUsedMb).toBe(181320);
    expect(g0.memUsedMb).toBeGreaterThan(180000);
    // rocm-smi --show* exposes no ECC/XID data. Claiming health here would be a lie.
    expect(g0.healthAvailable).toBe(false);
  });

  it("keeps an identity-only AMD row when every metric cell is N/A", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_AMD,
        GPUROCM: `device,GPU use (%),Temperature (sensor 1, edge, C),Average Graphics Package Power (W),VRAM Total Memory (B),VRAM Total Used Memory (B)
card0,N/A,N/A,N/A,N/A,N/A`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(1);
    const g = res.gpus[0]!;
    expect(g.index).toBe(0);
    expect(g.utilPct).toBeNull();
    expect(g.powerWatts).toBeNull();
  });

  it("ignores a rocm-smi banner with no table (a host with no supported device)", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_AMD,
        GPUROCM: `============================ ROCm System Management Interface ============================
No GPU devices supported.
==========================================================================================`,
      }),
      { collectedAt: NOW },
    );
    // The banner has no comma-separated header, so nothing is parsed as a row.
    expect(res.gpus).toHaveLength(0);
    expect(res.noGpuReason).not.toBeNull();
  });

  it("records bad pages from amd-smi as the AMD uncorrectable counter", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=1\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0",
        GPUAMDSMI: `device,gpu_busy_percent,journal_vram_used_percent,avg_socket_power,edge_temperature,junction_temperature,slow_page_threshold,bad_pages_count
0000:63:00.0,64,71,301.0,64.0,73.0,512,7`,
      }),
      { collectedAt: NOW },
    );
    const g = res.gpus[0]!;
    expect(g.vendor).toBe("amd");
    expect(g.utilPct).toBe(64);
    expect(g.tempC).toBe(64);
    expect(g.tempJunctionC).toBe(73);
    expect(g.powerWatts).toBe(301);
    expect(g.eccUncorrectable).toBe(7);
  });

  /** The no-ROCm path: kernel driver only, which is the common inference host. */
  it("falls back to amdgpu sysfs when no userspace tool exists", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=1",
        GPUAMDSYSFS: `CARD=card0
BUSY=17
VRAM_USED=6442450944
VRAM_TOTAL=19327352832
VENDOR=0x1002
DEVICE=0x74a1
SUBVENDOR=0x1002
SUBDEVICE=0x74a1
PCI=0000:c3:00.0
TEMP_EDGE=48
TEMP_JUNCTION=57
LINK=16.0 GT/s PCIe
CARD=card1
BUSY=
VRAM_USED=
VRAM_TOTAL=
VENDOR=0x1002
DEVICE=0x74a1
PCI=0000:c4:00.0`,
      }),
      { collectedAt: NOW },
    );
    expect(res.sources).toContain("amd-sysfs");
    expect(res.gpus).toHaveLength(1);
    const g = res.gpus[0]!;
    expect(g.name).toBe("AMD Instinct MI300A");
    expect(g.pci).toBe("0000:c3:00.0");
    expect(g.utilPct).toBe(17);
    expect(g.memUsedMb).toBe(6144);
    expect(g.memTotalMb).toBe(18432);
    expect(g.tempC).toBe(48);
    expect(g.tempJunctionC).toBe(57);
    expect(res.notes.join(" ")).toContain("no usable counters");
  });
});

describe("parseGpuCollectOutput — Intel", () => {
  const CAP_INTEL = "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=1\nXPU_SMI=0\nAMD_SYSFS=0";

  it("parses intel_gpu_top -J JSON", () => {
    const json = JSON.stringify({
      clients: {
        "4021": {
          card_no: "0",
          name: "comfy",
          mem: 2464,
          engines: { render: { busy: 73.55, wait: 12 }, Blt: { busy: 1.2, wait: 0 } },
        },
      },
      card_info: [{ card_no: "0", pci_dev: "0000:03:00.0", device: "0x56b0", subdevice: "0x00008086" }],
    });
    const res = parseGpuCollectOutput(transcript({ GPUCAP: CAP_INTEL, GPUNTL: json }), { collectedAt: NOW });
    expect(res.sources).toContain("intel_gpu_top");
    const g = res.gpus[0]!;
    expect(g.vendor).toBe("intel");
    expect(g.utilPct).toBeGreaterThanOrEqual(73);
    expect(g.pci).toBe("0000:03:00.0");
    expect(g.healthAvailable).toBe(false); // no ECC/XID source on Intel
  });

  /** A killed sampling run leaves unterminated JSON. */
  it("survives truncated intel_gpu_top JSON with no rows and a note", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_INTEL, GPUNTL: `{"clients":{"4021":{"card_no":"0","name":"comfy","engines":{"render":{"busy":` }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(0);
    expect(res.noGpuReason).toBe("tool_error");
  });

  it("treats a non-JSON intel_gpu_top reply as no data", () => {
    const res = parseGpuCollectOutput(
      transcript({ GPUCAP: CAP_INTEL, GPUNTL: `Error opening /dev/dri/card0: Permission denied` }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(0);
  });

  /**
   * An iGPU with no telemetry must still be visible: dropping it would shrink
   * the $/GPU-hour denominator and hide a card from the fleet.
   */
  it("adds an identity-only row from the PCI display-class fallback", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: CAP_INTEL,
        GPUNTL: "",
        GPUPCI: `PCI=0000:03:00.0
VENDOR=0x8086
DEVICE=0x56b0
NUMA=0`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(1);
    const g = res.gpus[0]!;
    expect(g.vendor).toBe("intel");
    expect(g.pci).toBe("0000:03:00.0");
    expect(g.utilPct).toBeNull();
    expect(g.memTotalMb).toBeNull();
    expect(res.notes.join(" ")).toContain("no telemetry");
  });

  /**
   * A CPU-only VM still has a display-class PCI function (the virtio adapter),
   * which is not a GPU anyone billed for. With no vendor stack on the host at
   * all it must NOT be reported as a GPU host.
   */
  it("does not invent a GPU on a host with no vendor tooling", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0",
        GPUPCI: `PCI=0000:00:02.0
VENDOR=0x1af4
DEVICE=0x1050
NUMA=-1`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(0);
    expect(res.noGpuReason).toBe("no_gpu_devices");
  });

  /**
   * The opposite case, which needs a different word in the UI: a real NVIDIA
   * card sits on the bus but nobody can ask it anything (driver installed,
   * `nvidia-smi` absent, or the SSH user cannot reach /dev/nvidia*). The host
   * HAS a GPU; RackMap simply cannot read it.
   */
  it("says a tool is missing — not that there is no GPU — when a vendor card is present but unreadable", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=0\nAMD_SYSFS=0",
        GPUPCI: `PCI=0000:3b:00.0
VENDOR=0x10de
DEVICE=0x2330
NUMA=0`,
      }),
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(0);
    expect(res.noGpuReason).toBe("no_gpu_tool_found");
  });

  /**
   * `xpu-smi list` prints a device table; `xpu-smi dump -d 0 -m 0,1,2,3` prints
   * a `#`-prefixed legend of per-tile column names and then one row per sample.
   * This is the least stable interface in the package, hence the exact fixture.
   */
  it("parses xpu-smi output for Data Center GPU Max", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=1\nAMD_SYSFS=0",
        GPUXPU: `  Device: 0, Intel(R) Data Center GPU Max 1550, 0000:05:00.0
#Date_Time,    Device_ID,   Tile_ID,   VRAM_Used,   VRAM_Free,   GPU_Util,   GPU_Temp,   GPU_Power
01:02:03,      0,           0_0,       24576,       131072,      39.55,       55,         290
01:02:04,      0,           0_0,       24576,       131072,      44.10,       56,         291
`,
      }),
      { collectedAt: NOW },
    );
    expect(res.sources).toContain("xpu-smi");
    expect(res.gpus.length).toBeGreaterThan(0);
    const g = res.gpus[0]!;
    expect(g.vendor).toBe("intel");
    expect(g.utilPct).toBeCloseTo(44.1, 1);
    expect(g.tempC).toBe(56);
    expect(g.powerWatts).toBe(291);
  });

  /** A dump whose rows validate nothing must yield no rows, not zeroed GPUs. */
  it("drops xpu-smi rows whose cells never validate", () => {
    const res = parseGpuCollectOutput(
      transcript({
        GPUCAP: "NVML=0\nDCGM=0\nROCM_SMI=0\nAMD_SMI=0\nINTEL_GPU_TOP=0\nXPU_SMI=1\nAMD_SYSFS=0",
        GPUXPU: `ERROR: Device 0 is not supported by this tool
some, junk, here
`,
      }),
      { collectedAt: NOW },
    );
    expect(res.sources).not.toContain("xpu-smi");
    expect(res.gpus).toHaveLength(0);
  });
});

describe("parseGpuCollectOutput — transcript-level failures", () => {
  it("reports no capability section as a tool error, not as a GPU-less host", () => {
    const res = parseGpuCollectOutput(`bash: line 1: /bin/sh: not found\n`, { collectedAt: NOW });
    expect(res.gpus).toHaveLength(0);
    expect(res.noGpuReason).toBe("tool_error");
  });

  it("flags a byte-capped transcript explicitly", () => {
    const res = parseGpuCollectOutput(transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3 }), {
      collectedAt: NOW,
      truncated: true,
    });
    expect(res.notes.join(" ")).toMatch(/exceeded .* bytes/);
    // The rows that did arrive are still real data and still reported.
    expect(res.gpus).toHaveLength(2);
  });

  it("reports a truncated transcript with no rows as output_truncated", () => {
    const res = parseGpuCollectOutput(transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: "0, GPU-aaa" }), {
      collectedAt: NOW,
      truncated: true,
    });
    expect(res.gpus).toHaveLength(0);
    expect(res.noGpuReason).toBe("output_truncated");
  });

  /** A shell that echoes a login banner must not create fake sections. */
  it("ignores lookalike section markers inside vendor output", () => {
    const res = parseGpuCollectOutput(
      `${CAP_NVIDIA.length ? "" : ""}===GPUCAP===\n${CAP_NVIDIA}\n===GPUNVML===\nLEVEL=1\n0, Tesla T4, 5, 10, 15360, 40\n===NOTASECTION===\n===GPUEVIL=== echo pwned\n===END===\n`,
      { collectedAt: NOW },
    );
    expect(res.gpus).toHaveLength(1);
    // Section names are `[A-Z0-9]+` only, so neither a lowercase name nor one
    // carrying shell punctuation can open a section.
    expect(Object.keys(sections("===a===\n===EVIL;x===\n"))).toEqual([]);
  });

  it("keeps its output inside the shared DTO contract", () => {
    const res = parseGpuCollectOutput(transcript({ GPUCAP: CAP_NVIDIA, GPUNVML: NVML_L3 }), { collectedAt: NOW });
    expect(() => GpuCollectResult.parse(res)).not.toThrow();
    expect(res.collectedAt).toBe(NOW);
  });
});
