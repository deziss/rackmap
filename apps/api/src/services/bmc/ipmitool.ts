import { spawn } from "node:child_process";
import { expectedPowerStateAfter, type BmcPowerAction, type BmcPowerState, type BmcSelEntryDto, type BmcSensorDto } from "@inv/shared";
import { env } from "../../env.js";
import { checkBmcAddressAllowed, getOutboundPolicy, OutboundBlockedError, type OutboundPolicy } from "../../lib/outbound-http.js";
import type { BmcActionResult, BmcCallOpts, BmcProviderAdapter, BmcSelResult, BmcStatusResult, BmcTarget } from "./types.js";
import { unreachable } from "./types.js";

/**
 * IPMI over LAN via the `ipmitool` binary — the older half of T2-2, and the half
 * that matters on hardware from 2008-2018 and on every board whose vendor shipped
 * a unusable Redfish implementation.
 *
 * ── Why a binary and not a wire encoder ─────────────────────────────────────
 * IPMI/RMCP+ is a binary UDP protocol with two generations of authentication
 * algorithms (HAVOC, the RAKP handshakes, and the cipher-suite-zero catastrophe
 * that is still the factory default on a lot of fleet hardware). Hand-rolling it
 * would put a crypto implementation in a product whose job is inventory. So the
 * wire work belongs entirely to `ipmitool`, the same binary every datacenter
 * operator already trusts, exactly as `ssh-keygen` owns the SSH CA work
 * (see lib/ssh-keygen.ts for the same argument).
 *
 * ── The command line, spelled out ───────────────────────────────────────────
 * Every invocation is this shape, built as an argv ARRAY and spawned with no
 * shell ever involved (`spawn` with `shell: false`, which is the default):
 *
 *   ipmitool -I lanplus -H <address> [-p <port>] -U <user> [-P <password>] [-L <priv>] <subcommand…>
 *
 *   status:   … chassis power status
 *   power on: … chassis power on      (likewise off | cycle | reset)
 *   sel:      … sel elist             (falls back to `sel list`)
 *   sensors:  … sdr elist             (falls back to `sdr`)
 *
 * Three properties make that safe with a password that came from a database and
 * an address that came from a form:
 *
 *  1. **No shell.** Nothing is ever interpolated into a command STRING, so there
 *     is no quoting to get wrong and no `; reboot` to escape. Each field is one
 *     argv element. (Even so, a password in argv is visible in `ps` — see the
 *     note on `passwordFlag` below for why that is the accepted trade and what a
 *     deployment can do about it.)
 *  2. **Every field is validated or sanitised on the way in** (`safeHost`,
 *     `safeUser`, `safePort`, and the closed `chassis power <word>` table below).
 *     An out-of-range byte is dropped, not escaped.
 *  3. **The action is never user text.** `actionToArgs` maps four enum values to
 *     four fixed argv suffixes. A request cannot reach `ipmitool raw`, `exec`,
 *     `chassis bootdev`, `user set`, `lan set`, `fwum` or `mc reset cold` — the
 *     subcommands that would let a power endpoint become remote code execution on
 *     a management controller.
 *
 * ── `ipmitool` is NOT installed in the RackMap image ─────────────────────────
 * Deliberately: it is ~1MB of attack surface only some deployments want, and
 * pulling it in silently would make the feature's failure mode invisible. So a
 * missing binary is a first-class, well-coded answer —
 * `IPMITOOL_MISSING`, "ipmitool is not installed", `ok: false` — never a crash
 * and never a hang. Operators who want IPMI install `ipmitool` in their image
 * (see the Dockerfile note in docs/CONFIGURATION.md) and point BMC_IPMITOOL_PATH
 * at it. Tests therefore never spawn the real binary: they point the executor at
 * a stub script that echoes recorded fixtures, the same technique the Tier-1 GPU
 * vendor-payload tests use for `nvidia-smi`.
 *
 * ── Parsing is conservative; `unknown` is an answer ─────────────────────────
 * ipmitool's text output has no schema and varies by firmware. Anything this file
 * cannot map to a documented value yields `unknown` plus the raw line, and the
 * power state is never inferred from a missing field.
 */

/**
 * The ONLY subcommand suffixes this module can ever produce. A closed table
 * keyed by the API's own enum: the HTTP layer's `action` field cannot reach any
 * other ipmitool subcommand, which is the property that keeps "power control"
 * from turning into "run an arbitrary IPMI command on a management controller".
 */
export const IPMI_POWER_ARGS: Record<BmcPowerAction, readonly string[]> = {
  on: ["chassis", "power", "on"],
  off: ["chassis", "power", "off"],
  // Power cycle: off, a pause, back on. Not graceful, hence the approval gate.
  cycle: ["chassis", "power", "cycle"],
  // Hardware reset: equivalent to a reset button press. Also not graceful.
  reset: ["chassis", "power", "reset"],
};

const STATUS_ARGS = ["chassis", "power", "status"] as const;
/** `sel elist` prints one entry per line (newer firmware); `sel list` is the fallback. */
const SEL_ARGS: readonly (readonly string[])[] = [["sel", "elist"], ["sel", "list"]];
/** Same story for the sensor data record. */
const SDR_ARGS: readonly (readonly string[])[] = [["sdr", "elist"], ["sdr"]];

/** Outcome of one ipmitool run. Never throws: every failure mode is a code. */
export interface IpmiRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** MISSING | TIMEOUT | SPAWN_FAILED | EXIT_NONZERO | OK */
  code: "OK" | "MISSING" | "TIMEOUT" | "SPAWN_FAILED" | "EXIT_NONZERO";
}

export interface IpmiSpawnOptions {
  /** Overridable only so tests can point at a stub. Production uses the env path. */
  binPath?: string;
  timeoutMs?: number;
}

/**
 * Run one ipmitool invocation. No shell, stdin closed, hard timeout (BMCs hang,
 * and a hung probe must not pin a request handler), output capped so a chatty
 * SEL cannot exhaust memory.
 */
export function runIpmi(
  args: readonly string[],
  opts: IpmiSpawnOptions = {},
): Promise<IpmiRunResult> {
  const bin = opts.binPath ?? env.BMC_IPMITOOL_PATH ?? "ipmitool";
  const timeoutMs = opts.timeoutMs ?? env.BMC_IPMITOOL_TIMEOUT_MS;
  const MAX_BYTES = 2 * 1024 * 1024;

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [...args], {
        // Explicit: no shell under any circumstance. This is the line that makes
        // the whole "no injection possible" argument true.
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        // Never inherit the environment into the child beyond what is needed; a
        // stray IPMI_PASSWORD in RackMap's own env must not leak into a probe of
        // someone else's chassis.
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      });
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: String((err as Error).message ?? err).slice(0, 300), exitCode: null, code: "SPAWN_FAILED" });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let killed = false;

    const finish = (code: IpmiRunResult["code"], exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === "OK", stdout, stderr, exitCode, code });
    };

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
      finish("TIMEOUT", null);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_BYTES) stdout += chunk.toString("utf8").slice(0, MAX_BYTES - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64_000) stderr += chunk.toString("utf8").slice(0, 64_000 - stderr.length);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      // ENOENT is the normal case here: the image has no ipmitool.
      finish(err.code === "ENOENT" ? "MISSING" : "SPAWN_FAILED", null);
    });

    child.on("close", (exitCode) => {
      if (settled) return;
      if (killed) return finish("TIMEOUT", null);
      finish(exitCode === 0 ? "OK" : "EXIT_NONZERO", exitCode);
    });
  });
}

// ─── Argument safety ─────────────────────────────────────────────────────────

/**
 * The BMC address. `Server.bmcAddress` schema already rejects scheme/port/path,
 * and this is the second gate: only the characters that can appear in an IP
 * literal or an RFC hostname survive. Because ipmitool is spawned without a
 * shell this is belt-and-braces, it is NOT what prevents injection — the
 * absence of a shell does that — but a field that has to survive a shell at the
 * OS level (an operator copy-pasting a debug command, a future wrapper) should
 * not be carrying metacharacters.
 */
export function safeHost(value: string): string | null {
  const v = (value ?? "").trim().replace(/^\[|\]$/g, "");
  if (!v || v.length > 253) return null;
  // Hostnames and IPv4/IPv6 literals only. No space, quote, backslash, $, `, ;,
  // |, &, newline, slash, at-sign, colon-port or wildcard.
  if (!/^[A-Za-z0-9._:\-]+$/.test(v)) return null;
  if (/\s/.test(v) || v.includes("..") || v.startsWith("-")) return null;
  return v;
}

/**
 * The IPMI username, same reasoning. Kept to the charset ipmitool's own user
 * table accepts (`ipmitool user new <id> <name>` is limited to 16 printable
 * bytes on most firmware), which is far narrower than what the shell would
 * tolerate. Mirrors `sanitizeArgument` in lib/ssh-keygen.ts.
 */
export function safeUser(value: string): string | null {
  const v = (value ?? "").trim();
  if (!v || v.length > 64) return null;
  if (!/^[A-Za-z0-9._@\-]+$/.test(v)) return null;
  if (v.startsWith("-")) return null;
  return v;
}

/** Port: only 1-65535 integers, else provider default. Never a string into argv. */
export function safePort(port: number | null | undefined, fallback: number): number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

export const IPMI_DEFAULT_PORT = 623;
/** Privilege level: operator is enough for chassis power and can read SEL/SDR. */
const PRIVILEGE_LEVEL = "OPERATOR";

/** Cipher suite 17 (AES-KG+HMAC-SHA256) is the modern default; 3 is the widest
 * supported. We let ipmitool negotiate rather than forcing a suite, EXCEPT that
 * cipher 0 (none / no authentication) is refused: an unauthenticated chassis is
 * not a machine RackMap will drive. */
const CIPHER_SUITE_ARG = "-C";
const CIPHER_SUITE = "17";

/**
 * Builds the common argv prefix. Returns null with a reason when a field is
 * unusable, so the caller reports a validation problem rather than spawning
 * something odd.
 *
 * The password: passed with `-P`. ipmitool also accepts IPMI_PASSWORD in the
 * environment, and that is the better option where available, but it is not
 * honoured on all builds, and passing the environment through would risk one
 * operator's BMC password being used against another operator's chassis (the
 * executor runs in a single process with one shared env). Passing it per-argv is
 * correct and process-scoped; the residual risk is that a local user with `ps`
 * on the API host could observe it. RackMap's container is single-user and
 * `--pid=host` is not used, so this is accepted, documented in CONFIGURATION.md,
 * and Redfish (which puts the password in a header body, never in argv) is the
 * recommended provider for anyone who cannot accept it.
 */
export function buildIpmiArgv(
  target: BmcTarget,
  suffix: readonly string[],
  /** Test seam: an injected policy stands in for BMC_OUTBOUND_ALLOWLIST. */
  policy?: OutboundPolicy,
): { argv: string[] } | { reason: string; errorCode: string } {
  const host = safeHost(target.address);
  if (!host) return { errorCode: "INVALID_BMC_ADDRESS", reason: "The BMC address is not a valid hostname or IP address." };
  const user = safeUser(target.username);
  if (!user) return { errorCode: "INVALID_IPMI_USER", reason: "The IPMI username contains characters ipmitool cannot accept." };
  if (!target.password) {
    // LAN+ (rmcpplus) always authenticates. Unlike Redfish, there is no
    // anonymous read.
    return { errorCode: "NO_IPMI_PASSWORD", reason: "No IPMI password is stored for this BMC, and LAN IPMI always authenticates." };
  }
  if (target.password.length > 20) {
    // IPMI 1.5/2.0 passwords are capped at 16 and 20 bytes respectively; sending
    // a longer string would produce an opaque auth error from the BMC.
    return { errorCode: "IPMI_PASSWORD_TOO_LONG", reason: "The stored IPMI password is longer than the 20-byte IPMI limit." };
  }

  // The network policy gate for this lane. IPMI/UDP cannot pass through
  // lib/outbound-http.ts's pinned request, so it asks the SAME `bmc` rule the
  // Redfish lane uses: the address must be on BMC_OUTBOUND_ALLOWLIST, and
  // link-local / metadata / reserved space is refused whatever the allowlist
  // says. Checked here — in the one function that builds argv — so no call path
  // can reach `spawn` without having passed it.
  try {
    checkBmcAddressAllowed(target.address, policy ?? getOutboundPolicy("bmc"));
  } catch (err) {
    if (err instanceof OutboundBlockedError) return { errorCode: err.code, reason: err.message };
    throw err;
  }

  const argv = [
    "-I", "lanplus",
    "-H", host,
    "-p", String(safePort(target.port, IPMI_DEFAULT_PORT)),
    "-U", user,
    "-P", target.password,
    "-L", PRIVILEGE_LEVEL,
    // Explicitly NOT cipher 0. A BMC configured for cipher-zero only is refused.
    CIPHER_SUITE_ARG, CIPHER_SUITE,
    // Never let ipmitool retry forever against a dead BMC; the outer timeout
    // would otherwise be the only bound on the call.
    "-N", "5", "-R", "2",
    ...suffix,
  ];
  return { argv };
}

// ─── Output classification ───────────────────────────────────────────────────

/**
 * ipmitool exits non-zero for a dozen different reasons and prints a distinctive
 * sentence for each. Classifying them is what turns "exit status 1" into
 * something an operator can act on, and it is the difference between "the BMC is
 * unreachable" and "your password is wrong" in the UI.
 */
export function classifyIpmiFailure(stderr: string, code: IpmiRunResult["code"]): { errorCode: string; reason: string } {
  const s = stderr.toLowerCase();
  if (code === "MISSING") {
    return {
      errorCode: "IPMITOOL_MISSING",
      reason: "ipmitool is not installed in the RackMap container, so IPMI is unavailable. Install it and set BMC_IPMITOOL_PATH, or use Redfish.",
    };
  }
  if (code === "TIMEOUT") {
    return { errorCode: "IPMI_TIMEOUT", reason: `The BMC did not answer IPMI within ${env.BMC_IPMITOOL_TIMEOUT_MS}ms. It may be down, firewalled, or wedged.` };
  }
  if (code === "SPAWN_FAILED") {
    return { errorCode: "IPMITOOL_SPAWN_FAILED", reason: "ipmitool could not be started. Check BMC_IPMITOOL_PATH points at a working binary." };
  }
  if (s.includes("authentication") || s.includes("password can not be blank") || s.includes("rakp") || s.includes("invalid user name") || s.includes("incoming") || s.includes("authentication can not be provided")) {
    return { errorCode: "IPMI_AUTH_ERROR", reason: "The BMC rejected the IPMI credentials (authentication failed)." };
  }
  if (s.includes("cipher suite id 17") || s.includes("cipher suite 17") || s.includes("invalid cipher")) {
    return { errorCode: "IPMI_CIPHER_UNSUPPORTED", reason: "This BMC does not support IPMI cipher suite 17, and RackMap will not fall back to unauthenticated cipher 0. Enable an authenticated cipher suite on the BMC." };
  }
  if (s.includes("unable to establish") || s.includes("no route") || s.includes("connection refused") || s.includes("host is down") || s.includes("network is unreachable")) {
    return { errorCode: "IPMI_UNREACHABLE", reason: "The BMC did not accept the IPMI session. Check its address, that IPMI-over-LAN is enabled, and that UDP/623 is reachable from RackMap." };
  }
  if (s.includes("privilege level") || s.includes("insufficient privilege")) {
    return { errorCode: "IPMI_PRIVILEGE", reason: "The IPMI user lacks the Operator privilege this action needs." };
  }
  if (s.includes("unknown command") || s.includes("command not supported") || s.includes("invalid command") || s.includes("sub-command")) {
    return { errorCode: "IPMI_UNSUPPORTED", reason: "This BMC's firmware does not support that IPMI command." };
  }
  if (s.includes("could not open device") || s.includes("open device")) {
    return { errorCode: "IPMI_NOT_INTERFACE", reason: "ipmitool could not open the IPMI interface. This path is for a remote BMC address, not the local host." };
  }
  return { errorCode: "IPMI_COMMAND_FAILED", reason: `ipmitool failed${stderr.trim() ? `: ${clip(stderr.trim(), 200)}` : "."}` };
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// ─── Parsers ─────────────────────────────────────────────────────────────────

/**
 * `chassis power status` → the power state.
 *
 * Typical output, and the two shapes firmware actually produces:
 *   Chassis Power is on                  ← modern, the line we trust
 *   Chassis Identify is off
 *   Chassis Power Control: Up/On         ← older boards print only this line
 * `Up/On` and `Down/Off` are the documented control words. Anything else is
 * `unknown` with the raw text — never a guess. See the header.
 */
export function parseIpmiPowerStatus(stdout: string): { powerState: BmcPowerState; reason: string | null } {
  const text = stdout ?? "";
  const explicit = text.match(/^\s*Chassis Power\s+is\s+(on|off)\b/im);
  if (explicit) {
    return { powerState: explicit[1]!.toLowerCase() === "on" ? "on" : "off", reason: null };
  }
  // Older firmware reports only the control-word line. `Up/On` and `Down/Off`
  // are the documented pair; be strict about the whole token so a line like
  // "Chassis Power Control: Up/On" appearing in some other context cannot flip
  // a state on its own.
  const control = text.match(/^\s*Chassis Power Control:\s*(\S+)/im);
  const token = control?.[1]?.trim().toLowerCase().replace(/[.,;]$/, "");
  if (token === "up/on") return { powerState: "on", reason: null };
  if (token === "down/off") return { powerState: "off", reason: null };
  if (token) {
    return { powerState: "unknown", reason: `Unrecognised chassis power answer "${clip(token, 40)}" from this firmware — not guessed.` };
  }
  return { powerState: "unknown", reason: "ipmitool did not report a chassis power state." };
}

/** Sensor kinds, keyed by the `Type` column ipmitool prints. */
const SDR_TYPE_KINDS: Record<string, BmcSensorDto["kind"]> = {
  Temperature: "temperature",
  Fan: "fan",
  "Tach: Fan Fan": "fan",
  Voltage: "voltage",
  Current: "other",
  "Power Supply": "power",
  "Power Unit": "power",
  "ACPI Power State": "power",
};

const SDR_STATUS: Record<string, BmcSensorDto["status"]> = {
  ok: "ok",
  "ok-": "ok",
  ns: "unknown",
  "nc": "unknown",
  "cr": "critical",
  "nr": "critical",
  "ic": "unknown",
  unr: "unknown",
};

/**
 * `sdr elist` / `sdr` → sensor sanity rows.
 *
 * `sdr elist` is comma-separated: Name, ID, Status, Entity ID, Reading, Raw.
 * `sdr` is fixed-width columns with a different shape and no ID. Both are
 * accepted; a row whose status cannot be read becomes `unknown` rather than
 * `ok`, because "we could not tell you if this fan is wrong" is the honest
 * answer and `ok` would be a lie.
 *
 * The status vocabulary is IPMI's own: `ok`, `ok|rc`/`uc`, `cr`/`lc`/`nc`,
 * `ns` (not available for sensing), `unr`/`nr` (not readable), `ic`
 * (initializing). Unknown tokens map to `unknown`.
 *
 * Deliberately does NOT compute an aggregate health value from these rows — the
 * BMC's own aggregate (from `sdr type`, or Redfish Status) is the authority, and
 * guessing "any critical row ⇒ critical" would report a stale non-critical sensor
 * as an outage. The UI shows the rows and says what they are.
 */
export function parseIpmiSdr(stdout: string): BmcSensorDto[] {
  const out: BmcSensorDto[] = [];
  for (const line of (stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^-+$/.test(trimmed.replace(/\s/g, ""))) continue;
    if (/^-\s*id\s+name/i.test(trimmed) || /^sensor id/i.test(trimmed)) continue; // header row
    // `sdr elist` with a machine-printed header line: Name,ID,Status,Entity,Reading,Raw
    if (/^name,\s*id,\s*status/i.test(trimmed)) continue;

    if (trimmed.includes(",")) {
      const row = parseSdrElistRow(trimmed);
      if (row) out.push(row);
      continue;
    }
    const row = parseSdrFixedWidthRow(trimmed);
    if (row) out.push(row);
  }
  // 200 rows is generous for a real board and bounds the response if a BMC
  // streams something pathological.
  return out.slice(0, 200);
}

function parseSdrElistRow(line: string): BmcSensorDto | null {
  const parts = line.split(",").map((p) => p.trim());
  if (parts.length < 4) return null;
  const [name, , status, entityOrReading] = parts;
  if (!name) return null;
  const kind = classifySdrName(name, entityOrReading);
  const reading = parseReading(parts.join(", "));
  return {
    name: clip(name, 80),
    kind,
    status: SDR_STATUS[(status ?? "").toLowerCase()] ?? "unknown",
    reading: reading.value,
    unit: reading.unit,
  };
}

/**
 * Fixed-width `sdr` row, e.g.
 *   CPU1 Temp        | 30h | ok  |  3.1 | 38 degrees C
 *   FAN1             | 10h | ns  |  7.1 | No Reading
 * Splitting on `|` is what ipmitool itself guarantees (its own docs use it for
 * machine parsing) and is more robust than counting spaces.
 */
function parseSdrFixedWidthRow(line: string): BmcSensorDto | null {
  if (!line.includes("|")) return null;
  const parts = line.split("|").map((p) => p.trim());
  const [name, , status, , readingRaw] = parts;
  if (!name || name === "Sensor Id" || /^ID\b/i.test(name)) return null;
  const kind = classifySdrName(name, readingRaw);
  const reading = parseReading(readingRaw);
  return {
    name: clip(name, 80),
    kind,
    status: SDR_STATUS[(status ?? "").toLowerCase()] ?? "unknown",
    reading: reading.value,
    unit: reading.unit,
  };
}

function classifySdrName(name: string, hint?: string): BmcSensorDto["kind"] {
  const key = `${name} ${hint ?? ""}`.toLowerCase();
  // A power-supply sensor is reported as `power` even when the reading it prints
  // is in volts. The UI's power-supply sanity check keys off this kind, and
  // `PSU2 Voltage, cr, No Reading` means a dead PSU — not a voltage curiosity —
  // so classifying it as `voltage` would hide a failed supply from that check.
  if (/\bpsu\b|psu\d|\bpwr supply\b|power supply|power unit/.test(name.toLowerCase())) return "power";
  for (const [token, kind] of Object.entries(SDR_TYPE_KINDS)) {
    if (key.includes(token.toLowerCase())) return kind;
  }
  if (/\btemp/.test(key)) return "temperature";
  if (/fan|tach/.test(key)) return "fan";
  if (/volt|\bv\d/.test(key)) return "voltage";
  if (/psu|power|pwr/.test(key)) return "power";
  return "other";
}

/** "38 degrees C" / "4400 RPM" / "12.1 Volts" / "33 Watts" → {value, unit}. */
function parseReading(raw: string | null | undefined): { value: number | null; unit: string | null } {
  if (!raw) return { value: null, unit: null };
  const m = raw.match(/(-?\d+(?:\.\d+)?)\s*(degrees C|deg C|C\b|RPM|rpm|Volts|Volts\s+|\bV\b|Watts|\bW\b)/);
  if (!m) return { value: null, unit: null };
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return { value: null, unit: null };
  const u = (m[2] ?? "").trim().toLowerCase();
  const unit = u.startsWith("deg") || u === "c" ? "C" : u === "rpm" ? "RPM" : u.startsWith("volt") || u === "v" ? "V" : u === "w" || u === "watts" ? "W" : null;
  return { value, unit };
}

/**
 * Worst status across parsed sensor rows. Empty ⇒ `unknown`: an unread fleet of
 * sensors is not a healthy fleet, and reporting `ok` there would hide the fact
 * that the sanity check never happened.
 */
export function worstSensorStatus(sensors: readonly BmcSensorDto[]): "ok" | "warning" | "critical" | "unknown" {
  if (sensors.some((s) => s.status === "critical")) return "critical";
  if (sensors.some((s) => s.status === "warning")) return "warning";
  return sensors.length > 0 ? "ok" : "unknown";
}

/** Severity words appearing in SEL text. */
function severityFromSel(line: string): BmcSelEntryDto["severity"] {
  const s = line.toLowerCase();
  if (/\bcritical\b|non-recoverable|fatal|thermal trip|(psu|power unit|power supply).*lost/.test(s)) return "critical";
  if (/\bwarning\b|correctable|non-critical|degraded|out of range|lower critical|upper critical/.test(s)) return "warning";
  if (/asserted|deasserted|transition|button|boot|init/.test(s)) return "info";
  if (/ok\b|state enabled|presence detected/.test(s)) return "ok";
  return "unknown";
}

/**
 * SEL entry timestamp parsing.
 *
 * ipmitool prints two shapes:
 *   `   1 | 10/21/2024 | 06:14:22 | Power Unit PSU Lost | Asserted`  (elist / newer)
 *   `   1 | 10/21/2024 | 06:14:22 | 0x07 | 0x00 | 0xff | Power Unit PSU Lost | Asserted` (list)
 *   `   1 | Pre-Init  | 0000000001 | Power Unit PSU Lost | Asserted`  (before RTC set)
 * The BMC clock is frequently wrong or unset; a date is only produced when both
 * date and time parts are real, and `raw` always keeps the original line so the
 * human can see what was actually said. Month-first is what ipmitool prints
 * (it uses the C locale `%m/%d/%Y`), so that is the assumption; the result is
 * still labelled as BMC-clock-quality in the DTO docs.
 */
export function parseIpmiSel(stdout: string): BmcSelEntryDto[] {
  const out: BmcSelEntryDto[] = [];
  for (const line of (stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // SEL listing header / separator, and the "SEL has no entries" sentence.
    if (/^-\s*sel\s+info/i.test(trimmed) || /^-\s*date\s+/i.test(trimmed)) continue;
    if (/^sel has no entries|no entries|^=\^/.test(trimmed)) continue;
    if (!trimmed.includes("|")) continue;

    const parts = trimmed.split("|").map((p) => p.trim());
    const [idPart, datePart, timePart, ...rest] = parts;
    if (!idPart || !/^\d+$/i.test(idPart)) continue; // not an entry row

    const timestamp = toIso(datePart, timePart);
    // The human message is the trailing prose. Raw byte fields (`0x07 | 0x00`)
    // are skipped when looking for it.
    const prose = rest.filter((p) => p && !/^0x[0-9a-f]{2}$/i.test(p));
    const message = prose.join(" — ") || trimmed;
    out.push({
      id: idPart,
      timestamp,
      sensor: prose[0] ? clip(prose[0], 60) : null,
      severity: severityFromSel(trimmed),
      message: clip(message, 300),
      raw: clip(trimmed, 400),
    });
  }
  return out.slice(0, 2000);
}

function toIso(datePart: string | undefined, timePart: string | undefined): string | null {
  if (!datePart || !timePart) return null;
  if (/pre-init/i.test(datePart) || /^0{4}/.test(datePart)) return null;
  const dm = datePart.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const tm = timePart.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!dm || !tm) return null;
  const [, mm, dd, yyyy] = dm;
  const [hh, mi, ss] = [tm[1], tm[2], tm[3]];
  const iso = `${yyyy}-${pad(mm!)}-${pad(dd!)}T${pad(hh!)}:${pad(mi!)}:${pad(ss!)}`;
  const t = Date.parse(`${iso}Z`);
  return Number.isFinite(t) ? `${iso}Z` : null;
}

function pad(v: string): string {
  return v.length === 1 ? `0${v}` : v;
}

// ─── The adapter ─────────────────────────────────────────────────────────────

type SpawnFn = (argv: readonly string[], opts?: IpmiSpawnOptions) => Promise<IpmiRunResult>;

/**
 * Seam so route/guard tests can drive the executor without ipmitool: `deps.spawn`
 * replaces the process launch (the stub-shim tests point `binPath` at a script
 * that replays recorded fixtures instead). Production passes nothing.
 */
export interface IpmiDeps extends IpmiSpawnOptions {
  spawn?: SpawnFn;
}

interface ResolvedDeps {
  run: SpawnFn;
  spawnOpts: IpmiSpawnOptions;
  policy?: OutboundPolicy;
}

function depsFor(opts?: BmcCallOpts & IpmiDeps): ResolvedDeps {
  const spawnOpts: IpmiSpawnOptions = { ...(opts?.binPath ? { binPath: opts.binPath } : {}), ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) };
  return {
    run: opts?.spawn ?? ((argv, o) => runIpmi(argv, { ...spawnOpts, ...o })),
    spawnOpts,
    policy: opts?.policy,
  };
}

/** Runs `suffix`, trying each candidate in order until one succeeds. */
async function runFirst(
  deps: ResolvedDeps,
  target: BmcTarget,
  candidates: readonly (readonly string[])[],
): Promise<{ result: IpmiRunResult; argv: readonly string[] } | { failure: { errorCode: string; reason: string }; argv: readonly string[] }> {
  let last: { errorCode: string; reason: string } | null = null;
  let lastArgv: readonly string[] = [];
  for (const suffix of candidates) {
    const built = buildIpmiArgv(target, suffix, deps.policy);
    if ("argv" in built === false) return { failure: { errorCode: built.errorCode, reason: built.reason }, argv: suffix };
    lastArgv = built.argv;
    const result = await deps.run(built.argv, deps.spawnOpts);
    if (result.ok) return { result, argv: suffix };
    // Only the FIRST failure is reported: it is the modern command, and if the
    // fallback also failed the interesting sentence came from the first attempt.
    last ??= classifyIpmiFailure(result.stderr, result.code);
    // A missing binary or an address problem will not fix itself on retry.
    if (result.code === "MISSING" || result.code === "SPAWN_FAILED" || result.code === "TIMEOUT") break;
  }
  return { failure: last ?? { errorCode: "IPMI_COMMAND_FAILED", reason: "The IPMI command failed." }, argv: lastArgv };
}

// `satisfies`, not a type annotation: this adapter deliberately accepts more than
// `BmcCallOpts` (binPath / timeoutMs / spawn, for the shim-driven tests), and an
// annotation would erase those from the exported type, forcing every test into a
// cast. `satisfies` still proves the shared contract is implemented.
export const ipmiProvider = {
  provider: "ipmi",

  async status(target, opts?: BmcCallOpts & IpmiDeps): Promise<BmcStatusResult> {
    const { run, spawnOpts, policy } = depsFor(opts);

    const powerAttempt = await runFirst({ run, spawnOpts, policy }, target, [STATUS_ARGS]);
    if ("failure" in powerAttempt) {
      return unreachable("ipmi", powerAttempt.failure.errorCode, powerAttempt.failure.reason);
    }
    const power = parseIpmiPowerStatus(powerAttempt.result.stdout);

    // Sensors are a bonus, exactly as in Redfish: a failed SDR read must not
    // make an otherwise good status unreachable, but it IS reported.
    let sensors: BmcSensorDto[] = [];
    let sensorNote: string | null = null;
    if (power.powerState !== "off") {
      // `sdr` against a powered-off chassis returns a wall of "no reading" rows
      // and, on some firmware, an error; skip it rather than show nonsense.
      const sdrAttempt = await runFirst({ run, spawnOpts, policy }, target, SDR_ARGS);
      if ("result" in sdrAttempt) {
        sensors = parseIpmiSdr(sdrAttempt.result.stdout);
        if (sensors.length === 0) sensorNote = "The BMC returned a sensor list RackMap could not read, so no sensor sanity check was possible.";
      } else {
        sensorNote = `Sensor read failed: ${sdrAttempt.failure.reason}`;
      }
    }

    // Power-supply state is inferred from PSU rows ONLY when such rows exist;
    // absence is `unknown`, never `ok`.
    const psuRows = sensors.filter((s) => s.kind === "power");
    const powerSupplyState =
      psuRows.length === 0
        ? "unknown"
        : psuRows.some((s) => s.status === "critical")
          ? "critical"
          : psuRows.some((s) => s.status === "warning")
            ? "warning"
            : psuRows.every((s) => s.status === "ok")
              ? "ok"
              : "unknown";

    // IPMI has no single aggregate-health field the way Redfish does, so the
    // honest value when nothing was read is `unknown`, not `ok`.
    const health =
      powerSupplyState === "critical" ? "critical" : worstSensorStatus(sensors);

    const reasonBits: string[] = [];
    if (power.powerState === "unknown") reasonBits.push(power.reason ?? "Power state not reported.");
    if (sensorNote) reasonBits.push(sensorNote);
    if (powerSupplyState === "unknown") reasonBits.push("Power-supply state not reported by this firmware.");

    return {
      reachable: true,
      powerState: power.powerState,
      powerSupplyState,
      health,
      sensors,
      reason: reasonBits.length ? reasonBits.join(" ") : null,
      errorCode: power.powerState === "unknown" ? "POWER_STATE_UNRECOGNISED" : null,
      provider: "ipmi",
    };
  },

  async power(target, action, opts?: BmcCallOpts & IpmiDeps): Promise<BmcActionResult> {
    const { run, spawnOpts, policy } = depsFor(opts);
    const suffix = IPMI_POWER_ARGS[action];
    const built = buildIpmiArgv(target, suffix, policy);
    if ("argv" in built === false) {
      return { accepted: false, powerStateAfter: "unknown", reason: built.reason, errorCode: built.errorCode };
    }

    const before = await this.status(target, opts);
    const result = await run(built.argv, spawnOpts);
    if (!result.ok) {
      const failure = classifyIpmiFailure(result.stderr, result.code);
      return { accepted: false, powerStateAfter: before.powerState, reason: failure.reason, errorCode: failure.errorCode };
    }

    // ipmitool prints the transition for power actions, e.g.
    //   Chassis Power Control: Up/On
    const echoed = parseIpmiPowerStatus(result.stdout);
    const after = await this.status(target, opts);
    const expected = expectedPowerStateAfter(action);
    const agreed = after.reachable && after.powerState === expected;
    return {
      accepted: true,
      powerStateAfter: after.powerState,
      reason: agreed
        ? null
        : after.reachable
          // A BMC (and the chassis) lags the real hardware by seconds after a
          // cycle/reset; report the mismatch instead of retrying a destructive call.
          ? `The BMC accepted the command${echoed.powerState !== "unknown" ? ` (it echoed "${echoed.powerState}")` : ""}; the follow-up read says "${after.powerState}". Give the firmware a few seconds — BMC state lags the hardware.`
          : `The BMC accepted the command but the follow-up status read failed: ${after.reason ?? "no reason given"}.`,
      errorCode: agreed ? null : after.errorCode ?? "POWER_STATE_UNCONFIRMED",
    };
  },

  async sel(target, limit, opts?: BmcCallOpts & IpmiDeps): Promise<BmcSelResult> {
    const { run, spawnOpts, policy } = depsFor(opts);
    const attempt = await runFirst({ run, spawnOpts, policy }, target, SEL_ARGS);
    if ("failure" in attempt) {
      return { ok: false, reason: attempt.failure.reason, entries: [], truncated: false, errorCode: attempt.failure.errorCode };
    }
    const all = parseIpmiSel(attempt.result.stdout);
    if (all.length === 0) {
      const empty = /^\s*sel has no entries/im.test(attempt.result.stdout);
      return {
        ok: true,
        reason: empty ? "The BMC's System Event Log is empty." : "ipmitool returned a System Event Log RackMap could not parse. The raw output is not repeated here.",
        entries: [],
        truncated: false,
        errorCode: empty ? null : "PARSE_UNRECOGNISED",
      };
    }
    // Newest last in ipmitool's own output; present newest first.
    const entries = all.slice().reverse().slice(0, limit);
    return { ok: true, reason: null, entries, truncated: all.length > entries.length, errorCode: null };
  },
} satisfies BmcProviderAdapter;
