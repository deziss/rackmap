/**
 * The GPU probe: ONE fixed, read-only /bin/sh script, run over the SSH exec
 * channel, output section-delimited (same convention as metrics.service.ts).
 *
 * ── Agentless, and deliberately so ───────────────────────────────────────────
 * Every command below only *reads* state that already exists on the host. The
 * script never installs anything, never writes a file, never loads a module and
 * never changes a device setting. Specifically excluded because they mutate host
 * or device state (each of these would buy one more metric and cost the
 * agentless promise):
 *
 *   nvidia-smi -am/-pm/-rac/-lgc/-pl/-c, --reset*, --gpu-reset,
 *              --clear-compute-apps, --clear-ecc-errors
 *   dcgmi health -s / dcgmi action / dcgmi diag   (diag runs active tests)
 *   DCGM profiling fields (DCGM_FI_PROF_*)        (require enabling profiling
 *                                                  mode per GPU — a host change)
 *   rocm-smi --set… and amd-smi set …, intel_gpu_top without -c (streaming)
 *   /sys/kernel/debug/* (AMD RAS counters live in debugfs: root-only and not a
 *                        stable interface — not read)
 *
 * DCGM is USED, never STARTED: `dcgmi` talks to nv-hostengine; if no host engine
 * is running the command prints nothing on stdout and we fall back to nvidia-smi.
 * RackMap therefore works on a host with DCGM installed and one without it, and
 * installing/enabling DCGM stays an operator decision.
 *
 * ── Output budget ────────────────────────────────────────────────────────────
 * Everything here reads UNTRUSTED text from a remote machine, so each section is
 * capped by `head -c`/`head -n` and the whole transcript is additionally capped
 * by the caller (GPU_COLLECT_MAX_OUTPUT_BYTES). A host that answers with 500 MB
 * of garbage cannot exhaust the API process.
 *
 * ── Graceful degradation ─────────────────────────────────────────────────────
 * `command -v` gates every vendor tool, and the GPU block runs inside
 * `( set +e … )` with a wall-clock deadline, so a missing tool, a tool that
 * errors, a hung tool or a machine with no GPU at all simply produces an empty
 * section. Empty section ⇒ no claim. The parsers never invent a value.
 */

/** Cap on the whole transcript, enforced by the caller (defense in depth). */
export const GPU_COLLECT_MAX_OUTPUT_BYTES = 1_048_576;

/**
 * Wall-clock budget for the GPU block on the host, in seconds. With eight
 * ~1.5 s per-command caps it is generous for a healthy 8-GPU host and keeps a
 * hung vendor tool from stalling a metrics round past its SSH timeout.
 */
export const GPU_SSH_BUDGET_SECONDS = 8;

/**
 * DCGM field ids requested from `dcgmi dmon`. All read-only, all sampled once
 * (-c 1); verified against the DCGM "API Field IDs" reference:
 *
 *   150 GPU temp  151 memory temp  155 power draw  164 enforced power limit
 *   190 performance state  203 GPU util  204 memory copy util
 *   250 FB free  252 FB used  100 SM clock  101 memory clock
 *   310/311 volatile SBE/DBE total  312/313 aggregate SBE/DBE total
 *   393/394/395/396 rows remapped / uncorrectable / pending / remapping state
 *   415/416 NVLink throughput TX/RX
 *
 * XID (field 230/234) is deliberately NOT requested: it is an *event* field and
 * `dmon` only reports it when an XID fires during the sample window, so a
 * single-shot poll cannot tell "no XIDs" from "field unsupported". XID history
 * comes from the kernel log instead (see GPUXID below).
 */
export const DCGM_DMON_FIELDS = [
  // identity-free live gauges
  150, 140, 155, 164, 190, 203, 204, 250, 252, 100, 101,
  // ECC: volatile + aggregate totals, plus SRAM and DRAM detail
  310, 311, 312, 313, 342, 343, 318, 319,
  // row remapper (the "retire this card" signal)
  393, 394, 395, 396,
  // NVLink: P2P bitmap, error totals, per-link throughput
  64, 409, 419, 429, 440, 441, 442, 443, 444, 445,
];

const GPU_CSV_FIELDS_FULL = [
  "index",
  "uuid",
  "serial",
  "pci.bus_id",
  "name",
  "utilization.gpu",
  "memory.used",
  "memory.total",
  "temperature.gpu",
  "temperature.memory",
  "power.draw",
  "power.limit",
  "fan.speed",
  // `pstate`, not `performance_state`: the long alias is rejected by modern
  // datacentre drivers (595.x on RTX PRO Blackwell answers
  // `Field "performance_state" is not a valid field to query.`), and both spell
  // ings read the same NVML property, so only the short one is asked for.
  "pstate",
  "clocks.current.sm",
  "clocks.current.memory",
  "persistence_mode",
  "driver_version",
  // `virtual_mode` is deliberately NOT asked for. Datacentre drivers reject it
  // the way they reject the long pstate alias, and the ladder would then fall
  // back to the mid set and lose driver_version, persistence_mode, fan.speed
  // and the junction temperature as well — five stored columns traded for one
  // that nothing in RackMap reads (GRID/vGPU mode).
].join(",");

/** Older / trimmed drivers lack temperature.memory, fan.speed, pstate… */
const GPU_CSV_FIELDS_MID = [
  "index",
  "uuid",
  "serial",
  "pci.bus_id",
  "name",
  "utilization.gpu",
  "memory.used",
  "memory.total",
  "temperature.gpu",
  "power.draw",
  "power.limit",
  "pstate",
  "clocks.current.sm",
  "clocks.current.memory",
].join(",");

/** Last resort: what every NVIDIA driver since 2014 answers. */
const GPU_CSV_FIELDS_MIN = "index,name,utilization.gpu,memory.used,memory.total,temperature.gpu";

/**
 * Runs a command only while the deadline has not passed, with a per-command cap.
 * `timeout` is coreutils; where it is missing the deadline still applies.
 */
const HELPERS = [
  // _g timeout_seconds command… — bounded no-op after the deadline.
  "_g() {",
  '  _t=$1;',
  "  shift;",
  '  _left=$(( _DL - $(date +%s) ));',
  '  [ "$_left" -ge 1 ] || return 0;',
  // Never let one command outlive the overall deadline: the SSH caller has a
  // hard timeout, and a hung vendor tool must not eat it all.
  '  [ "$_t" -gt "$_left" ] && _t=$_left;',
  '  if [ -n "$_TO" ]; then',
  '    "$_TO" "$_t" "$@" 2>/dev/null',
  "  else",
  '    "$@" 2>/dev/null',
  "  fi",
  "}",
  // _f file — read one sysfs attribute, trimmed, empty when absent.
  '_f() { [ -r "$1" ] && head -c 256 "$1" 2>/dev/null | tr -d "\\n\\r" || true; }',
  // _csv_ok — does $_o hold an nvidia-smi table rather than a complaint?
  //
  // nvidia-smi prints `Field "x" is not a valid field to query.` and
  // `ERROR: ...` on **stdout**, not stderr, when a --query-gpu name is unknown
  // to the installed driver. A plain `[ -n "$_o" ]` therefore accepts the
  // complaint as the answer, the fallback ladder stops at the first rung, and
  // every real column is thrown away with it. Column 1 of every field set is
  // the numeric GPU index, so a table is recognisable without knowing how many
  // GPUs the host has — and a host with none yields empty output, which fails
  // the `-n` test before this one.
  "_csv_ok() {",
  '  case "$_o" in ""|*"not a valid field"*|*"Invalid property name"*|*"ERROR:"*) return 1;; esac',
  '  _c=$(printf \'%s\\n\' "$_o" | head -n 1 | cut -d, -f1 | tr -d " \\t")',
  '  case "$_c" in ""|*[!0-9]*) return 1;; esac',
  "  return 0",
  "}",
].join("\n");

/** nvidia-smi with three field-set fallbacks: rich → mid → minimal. */
function nvidiaSection(): string[] {
  const q = (fields: string) =>
    `_g 15 nvidia-smi --query-gpu=${fields} --format=csv,noheader,nounits | head -c 65536`;
  return [
    'echo "===GPUNVML==="',
    "if [ \"$_HAVE_NVML\" = 1 ]; then",
    // LEVEL tells the parser which columns were actually requested, so a
    // trimmed driver yields nulls for the fields it never answered instead of
    // zeros. _csv_ok (see HELPERS) is what decides a rung failed, because an
    // unsupported field name produces text on stdout, not an empty answer.
    `  _o=$(${q(GPU_CSV_FIELDS_FULL)}); _lvl=3`,
    `  _csv_ok || { _o=$(${q(GPU_CSV_FIELDS_MID)}); _lvl=2; }`,
    `  _csv_ok || { _o=$(${q(GPU_CSV_FIELDS_MIN)}); _lvl=1; }`,
    // The last rung is allowed to fail: with three field sets refused, what is
    // in $_o is a complaint about a field name, and forwarding it would make
    // the parser say "unparseable" instead of the more useful "no GPU rows".
    '  if _csv_ok; then',
    '    echo "LEVEL=$_lvl"',
    '    printf \'%s\\n\' "$_o"',
    "  fi",
    "fi",
  ];
}

export interface GpuScriptOptions {
  /** Per-command cap in seconds; also the deadline budget. */
  budgetSeconds?: number;
  /** Ask the vendor tools fewer questions: for the on-demand metrics path. */
  quick?: boolean;
}

/** Builds the probe. No user input reaches this function — the script is fixed. */
export function buildGpuProbeScript(opts: GpuScriptOptions = {}): string {
  const budget = Math.max(2, Math.min(opts.budgetSeconds ?? GPU_SSH_BUDGET_SECONDS, 60));
  const lines: string[] = [
    // Subshell: `set +e` and our variables cannot disturb anything else, and a
    // signal from the deadline cannot kill the parent exec session.
    "( set +e",
    `_DL=$(( $(date +%s) + ${budget} ))`,
    "_TO=$(command -v timeout 2>/dev/null || true)",
    ...HELPERS.split("\n"),
    "",
    "# ── Capability probe: what vendor tooling exists on this host ──────────",
    'echo "===GPUCAP==="',
    "_HAVE_NVML=0",
    "if command -v nvidia-smi >/dev/null 2>&1 && _g 10 nvidia-smi -L | grep -q 'GPU 0'; then _HAVE_NVML=1; fi",
    "_HAVE_DCGM=0",
    'if command -v dcgmi >/dev/null 2>&1 && _g 6 dcgmi discovery -l | grep -q "GPU ID"; then _HAVE_DCGM=1; fi',
    "_HAVE_ROCM=0",
    "command -v rocm-smi >/dev/null 2>&1 && _HAVE_ROCM=1",
    "_HAVE_AMDSMI=0",
    "command -v amd-smi >/dev/null 2>&1 && _HAVE_AMDSMI=1",
    "_HAVE_IGT=0",
    "command -v intel_gpu_top >/dev/null 2>&1 && _HAVE_IGT=1",
    "_HAVE_XPU=0",
    "command -v xpu-smi >/dev/null 2>&1 && _HAVE_XPU=1",
    "_AMD_SYSFS=0",
    'for _d in /sys/class/drm/card[0-9]*; do',
    '  [ -f "$_d/device/gpu_busy_percent" ] && _AMD_SYSFS=1 && break',
    "done",
    'echo "NVML=$_HAVE_NVML"',
    'echo "DCGM=$_HAVE_DCGM"',
    'echo "ROCM_SMI=$_HAVE_ROCM"',
    'echo "AMD_SMI=$_HAVE_AMDSMI"',
    'echo "INTEL_GPU_TOP=$_HAVE_IGT"',
    'echo "XPU_SMI=$_HAVE_XPU"',
    'echo "AMD_SYSFS=$_AMD_SYSFS"',

    // ── NVIDIA: identity, live gauges, ECC, NVLink, processes ─────────────
    ...nvidiaSection(),

    'echo "===GPUNVMLPROC==="',
    "if [ \"$_HAVE_NVML\" = 1 ]; then",
    // gpu_uuid lets the parser attach a process to the right GPU instead of
    // guessing from ordering. `pid` here is a host PID; the name is the owner.
    "  _g 15 nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits",
    "fi",

    // ECC counters are not --query-gpu fields; the verbose query is the only
    // agentless way to get correctable/uncorrectable totals without DCGM.
    'echo "===GPUNVMLECC==="',
    "if [ \"$_HAVE_NVML\" = 1 ]; then",
    // Verbatim output; the parsing lives in TS where it can be unit-tested.
    "  _g 20 nvidia-smi -q -d ECC,ROW_REMAPPER | head -c 262144",
    "fi",

    'echo "===GPUNVMLNVLINK==="',
    "if [ \"$_HAVE_NVML\" = 1 ]; then",
    // `-s` is the status query. `-e` (error counters) is also read-only but is
    // unsupported on many driver branches, where it exits non-zero and prints
    // nothing — so it stays out of the default probe.
    "  _g 20 nvidia-smi nvlink -s | head -c 262144",
    "fi",

    // ── DCGM: only merged in when a host engine is already running ─────────
    'echo "===GPUDCGM==="',
    "if [ \"$_HAVE_DCGM\" = 1 ]; then",
    "  _g 10 dcgmi discovery -l | head -c 131072",
    `  _g 20 dcgmi dmon -e ${DCGM_DMON_FIELDS.join(",")} -c 1 | head -c 262144`,
    "fi",
  ];

  // ── AMD ─────────────────────────────────────────────────────────────────
  lines.push(
    'echo "===GPUROCM==="',
    "if [ \"$_HAVE_ROCM\" = 1 ]; then",
    // CSV + header-driven parsing: rocm-smi reorders its columns between
    // releases, so the parser matches on column NAMES, not positions.
    "  _g 20 rocm-smi --showid --showname --showmeminfo vram --showuse --showtemp --showpower --csv | head -c 262144",
    "fi",

    'echo "===GPUAMDSMI==="',
    "if [ \"$_HAVE_AMDSMI\" = 1 ]; then",
    // amd-smi (ROCm 6+) is the only agentless AMD source for ECC / bad pages.
    "  _g 20 amd-smi metric --usage --power-temp --bad-pages --csv | head -c 262144",
    "fi",
  );

  if (!opts.quick) {
    lines.push(
// ── XID history from the kernel log ───────────────────────────────────
      // Neither nvidia-smi nor a one-shot dmon sample returns XID *history*, and
      // the driver's own event field only fires while you are listening. The
      // kernel ring buffer is where the codes actually live. Both readers are
      // optional and non-root users may only see a subset — an empty section
      // means "could not read", never "no XIDs".
      'echo "===GPUXID==="',
      "if [ \"$_HAVE_NVML\" = 1 ]; then",
      '  if command -v journalctl >/dev/null 2>&1; then',
      '    _g 15 journalctl -k --no-pager -n 5000 | grep -oE "Xid \\(PCI:[0-9a-fA-F:.]+\\): +[0-9]+" | tail -400',
      "  else",
      '    _g 15 dmesg | grep -oE "Xid \\(PCI:[0-9a-fA-F:.]+\\): +[0-9]+" | tail -400',
      "  fi",
      "fi",
      'echo "===GPUAMDSYSFS==="',
      "if [ \"$_AMD_SYSFS\" = 1 ]; then",
      '  for _d in /sys/class/drm/card[0-9]*; do',
      '    [ -f "$_d/device/gpu_busy_percent" ] || continue',
      '    _c=$(basename "$_d")',
      '    printf \'CARD=%s\\n\' "$_c"',
      '    printf \'BUSY=%s\\n\' "$(_f "$_d/device/gpu_busy_percent")"',
      '    printf \'VRAM_USED=%s\\n\' "$(_f "$_d/device/mem_info_vram_used")"',
      '    printf \'VRAM_TOTAL=%s\\n\' "$(_f "$_d/device/mem_info_vram_total")"',
      '    printf \'VENDOR=%s\\n\' "$(_f "$_d/device/vendor")"',
      '    printf \'DEVICE=%s\\n\' "$(_f "$_d/device/device")"',
      '    printf \'SUBVENDOR=%s\\n\' "$(_f "$_d/device/subsystem_vendor")"',
      '    printf \'SUBDEVICE=%s\\n\' "$(_f "$_d/device/subsystem_device")"',
      // The device directory *name* is the BDF (card0 → ../0000:63:00.0/drm/card0),
    // which is what the parser matches NVIDIA/PCI identities against. uevent's
    // PCI_ID is a vendor:device pair, not an address, so it is not used here.
    '    _dp=$(readlink -f "$_d/device" 2>/dev/null)',
    '    printf \'PCI=%s\\n\' "${_dp##*/}"',
      '    for _h in "$_d"/device/hwmon/hwmon*; do',
      '      [ -d "$_h" ] || continue',
      '      for _ti in "$_h"/temp*_input; do',
      '        [ -f "$_ti" ] || continue',
      '        _n=${_ti##*/}',
      '        _n=${_n%_input}',
      '        _lb=$(_f "$_h/$_n"_label | tr -cd "A-Za-z")',
      '        [ -n "$_lb" ] || _lb=edge',
      '        printf \'TEMP_%s=%s\\n\' "$(echo "$_lb" | tr \'a-z\' \'A-Z\')" "$(_f "$_ti")"',
      "      done",
      "    done",
      '    _cf=$(find "$_d/device" -maxdepth 2 -name "current_link_speed" 2>/dev/null | head -1)',
      '    printf \'LINK=%s\\n\' "$(_f "$_cf")"',
      "  done",
      "fi",
    );
  }

  // ── Intel ───────────────────────────────────────────────────────────────
  lines.push(
    'echo "===GPUNTL==="',
    "if [ \"$_HAVE_IGT\" = 1 ]; then",
    // -J JSON, -c 1 = exactly one sample then exit. No -s: a streaming run
    // would never close the SSH channel.
    "  _g 20 intel_gpu_top -J -c 1 | head -c 131072",
    "fi",

    'echo "===GPUXPU==="',
    "if [ \"$_HAVE_XPU\" = 1 ]; then",
    // xpu-smi dump emits CSV-ish telemetry; device list first for identity.
    "  _g 15 xpu-smi list | head -c 65536",
    "  _g 20 xpu-smi dump -d 0 -m 0,1,2,3 -l 0 -t s | head -c 131072",
    "fi",

    // Fallback identity row for Intel accelerators that expose no telemetry to
    // unprivileged users at all. Util/memory stay null — never invented.
    'echo "===GPUPCI==="',
    'for _p in /sys/bus/pci/devices/*; do',
    '  _cl=$(cat "$_p/class" 2>/dev/null)',
    '  case "$_cl" in 0x030000|0x030200) ;; *) continue ;; esac',
    '  [ "$(date +%s)" -lt "$_DL" ] || break',
    '  printf \'PCI=%s\\n\' "$(basename "$_p")"',
    '  printf \'VENDOR=%s\\n\' "$(cat "$_p/vendor" 2>/dev/null)"',
    '  printf \'DEVICE=%s\\n\' "$(cat "$_p/device" 2>/dev/null)"',
    '  printf \'NUMA=%s\\n\' "$(cat "$_p/numa_node" 2>/dev/null)"',
    "done | head -c 131072",

    'echo "===END==="',
    ")",
  );

  return lines.join("\n");
}

/** The section names buildGpuProbeScript can emit. Unknown ones are ignored. */
export const GPU_SECTION_NAMES = [
  "GPUCAP",
  "GPUNVML",
  "GPUNVMLPROC",
  "GPUNVMLECC",
  "GPUNVMLNVLINK",
  "GPUDCGM",
  "GPUXID",
  "GPUROCM",
  "GPUAMDSMI",
  "GPUAMDSYSFS",
  "GPUNTL",
  "GPUXPU",
  "GPUPCI",
  "END",
] as const;

export type GpuSectionName = (typeof GPU_SECTION_NAMES)[number];

