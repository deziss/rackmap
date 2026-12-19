import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGpuProbeScript } from "../services/gpu/vendor-script.js";

/**
 * The GPU probe is a POSIX script that runs on a remote host, so the only
 * honest test for its field-set ladder is to run it for real against a fake
 * `nvidia-smi`.
 *
 * The bug this file exists for: `nvidia-smi` prints
 * `Field "x" is not a valid field to query.` on **stdout**, so a `--query-gpu`
 * name the installed driver does not know does not produce empty output — it
 * produces a sentence, which a `[ -n "$_o" ]` fallback check happily accepts as
 * the answer. The first rung then "wins", the CSV parser gets prose, every
 * field is lost, and a rack of 8 RTX PRO 6000s running driver 595.x renders as
 * eight nameless GPUs with no util, no memory, no temperature and no power.
 * The fallback must test whether the answer is a TABLE.
 */

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/**
 * Builds a fake `nvidia-smi` that refuses any field in `rejects` the way the
 * real tool does (message on stdout, exit 0) and answers the rest with `rows`
 * CSV rows whose first column is the GPU index.
 */
function stubNvidiaSmi(rejects: string[], rows = 2): string {
  const bin = mkdtempSync(join(tmpdir(), "rackmap-nvsmi-"));
  dirs.push(bin);
  const guard = rejects
    .map((f) => `    ${f}) printf 'Field "${f}" is not a valid field to query.\\n'; exit 0 ;;`)
    .join("\n");
  writeFileSync(
    join(bin, "nvidia-smi"),
    `#!/bin/sh
if [ "$1" = "-L" ]; then
  i=0
  while [ "$i" -lt ${rows} ]; do echo "GPU $i: NVIDIA MOCK (UUID: GPU-mock-$i)"; i=$((i+1)); done
  exit 0
fi
case "$1" in
  --query-gpu=*)
    _fields=$(printf '%s' "\${1#--query-gpu=}" | tr ',' ' ')
    for _f in $_fields; do
       case "$_f" in
  ${guard}
       esac
    done
    _r=0
    while [ "$_r" -lt ${rows} ]; do
      _row="" _first=1
      for _f in $_fields; do
        case "$_f" in
          index) _v=$_r ;;
          pstate|performance_state) _v=P0 ;;
          driver_version) _v=595.91.07 ;;
          uuid) _v="GPU-mock-$_r" ;;
          name) _v="NVIDIA RTX PRO 6000" ;;
          pci.bus_id) _v="00000000:03:00.0" ;;
          persistence_mode) _v=Enabled ;;
          *) _v=$((_r + 40)) ;;
        esac
        if [ "$_first" = 1 ]; then _row="$_v"; _first=0; else _row="$_row, $_v"; fi
      done
      echo "$_row"
      _r=$((_r + 1))
    done
    ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(join(bin, "nvidia-smi"), 0o755);
  return bin;
}

function runProbe(bin: string): string {
  const script = buildGpuProbeScript({ budgetSeconds: 20 });
  const r = spawnSync("/bin/sh", ["-s"], {
    input: script,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
    timeout: 30_000,
  });
  return r.stdout ?? "";
}

/** The GPUNVML section body, without its marker or the LEVEL line. */
function nvmlRows(out: string): string[] {
  const sec = out.split("===GPUNVML===")[1]?.split("===")[0] ?? "";
  return sec
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^LEVEL=\d$/.test(l));
}

function nvmlLevel(out: string): string | undefined {
  return out.split("===GPUNVML===")[1]?.split("===")[0]?.match(/^LEVEL=(\d)$/m)?.[1];
}

// The two names a modern datacentre driver (595.x, RTX PRO Blackwell) refuses,
// captured from a real host. They must never be asked for at the top rung.
const REJECTED_BY_MODERN_DRIVER = ["performance_state", "virtual_mode"];

describe.skipIf(process.platform === "win32")("GPU probe field-set ladder (run for real)", () => {
  it("never asks a driver for a field that makes it refuse the whole table", () => {
    const script = buildGpuProbeScript({});
    for (const bad of REJECTED_BY_MODERN_DRIVER) {
      expect(script).not.toContain(`--query-gpu=${bad}`);
      expect(script).not.toContain(`,${bad},`);
    }
    // pstate is the spelling that works on both old and new drivers.
    expect(script).toMatch(/--query-gpu=[^\n]*,pstate/);
  });

  it("a driver that rejects the long pstate alias still yields a full table", () => {
    // Exactly the real-world failure: `performance_state` is unknown, so the
    // first rung answers with one sentence and used to stop the ladder there.
    const out = runProbe(stubNvidiaSmi(["performance_state"]));
    expect(out).toContain("NVML=1");
    expect(nvmlLevel(out)).toBe("3");
    const rows = nvmlRows(out);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("NVIDIA RTX PRO 6000");
    expect(rows[0]).not.toMatch(/not a valid field/);
  });

  it("falls to the mid field set when a driver lacks the rich columns", () => {
    const out = runProbe(stubNvidiaSmi(["temperature.memory", "fan.speed", "persistence_mode", "driver_version"]));
    expect(nvmlLevel(out)).toBe("2");
    const rows = nvmlRows(out);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/P0/);
  });

  it("falls to the minimal field set, not to prose, when both rich sets are refused", () => {
    const out = runProbe(stubNvidiaSmi(["performance_state", "virtual_mode", "pstate", "temperature.memory"]));
    expect(nvmlLevel(out)).toBe("1");
    const rows = nvmlRows(out);
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toMatch(/not a valid field/);
  });

  it("emits no CSV at all when nvidia-smi cannot answer any field set", () => {
    // Every rung refused: an honest empty section beats a fake row built from
    // an error message (the parser reports "returned no GPU rows" either way).
    const out = runProbe(stubNvidiaSmi(["index", "name", "utilization.gpu"]));
    expect(out).toContain("NVML=1");
    expect(nvmlRows(out)).toHaveLength(0);
  });

  it("a host without nvidia-smi produces an empty section, not an error", () => {
    const bin = mkdtempSync(join(tmpdir(), "rackmap-nonv-"));
    dirs.push(bin);
    const out = runProbe(bin);
    expect(out).toContain("NVML=0");
    expect(nvmlRows(out)).toHaveLength(0);
  });
});
