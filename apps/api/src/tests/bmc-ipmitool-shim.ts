import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/**
 * A stand-in for the `ipmitool` binary, for the T2-2 tests.
 *
 * `ipmitool` is deliberately NOT installed in the RackMap image or in this test
 * environment (see the header of services/bmc/ipmitool.ts: a missing binary is
 * `IPMITOOL_MISSING`, a value, not a crash). So the executor cannot be tested by
 * installing it. It is tested by pointing `binPath` / BMC_IPMITOOL_PATH at THIS
 * script — the same technique the Tier-1 GPU tests use to replay recorded
 * `nvidia-smi` payloads without a GPU.
 *
 * Why that is a faithful stand-in rather than a mock:
 *
 *  - the shim is executed as a REAL child process with the REAL argv RackMap
 *    builds, so the tests exercise the executor's argument construction, its
 *    shell-free spawn and its exit/timeout handling, not a mock's idea of them;
 *  - it records the exact argv it received (password REDACTED, so a credential
 *    can never be baked into an assertion or a snapshot), which lets a test assert
 *    that the command run was literally `ipmitool -I lanplus -H … chassis power off`;
 *  - it replays recorded stdout/stderr/exit-code per subcommand, from the fixture
 *    table at the bottom of this file;
 *  - it can hang on request, to exercise the wall-clock timeout.
 *
 * Nothing here touches a network or a BMC: the "binary" is a node script printing
 * text. And it is executable rather than `.sh`, so no shell is involved at any
 * point in the chain under test.
 */

export interface ShimCase {
  stdout?: string;
  stderr?: string;
  /** Exit code. Default 0. */
  code?: number;
  /** Print nothing and stay alive this long, to trigger the executor's timeout. */
  hangMs?: number;
  /** Answer with this case for EVERY subcommand, ignoring the key. */
  always?: boolean;
  /**
   * Answer differently on successive calls of the SAME subcommand. `chassis power
   * status` is asked twice by a power action (before and after), and a real BMC
   * changes its answer in between, so a single per-key fixture cannot express
   * "was on, now off". The last step repeats if called again.
   */
  steps?: ShimCase[];
}

/** Keyed by the subcommand RackMap asked for, e.g. "chassis power status". */
export type ShimScenario = Record<string, ShimCase>;

export interface IpmiShim {
  /** Executable to pass as `binPath` / BMC_IPMITOOL_PATH. */
  binPath: string;
  /** Every argv RackMap passed, in order, password redacted. */
  calls(): string[][];
  /** The subcommand tail (the args that are not flags) of each call. */
  callsOf(): string[];
  /** Byte length of each `-P` value, to prove verbatim pass-through safely. */
  passwordLengths(): number[];
  reset(): void;
  cleanup(): void;
}

const SHIM_DIR = path.join(os.tmpdir(), "rackmap-ipmi-shim");

/** Flags that consume a following value, so the subcommand tail can be recovered. */
/** Flags RackMap passes that consume a following value, so the subcommand tail can
 * be recovered from argv. Includes every flag services/bmc/ipmitool.ts emits. */
const VALUE_FLAGS = ["-I", "-H", "-p", "-U", "-P", "-L", "-C", "-N", "-R", "-r", "-g", "-m", "-b", "-t"];

/**
 * Writes one shim. The scenario is embedded in the script rather than passed by
 * env var, because the executor deliberately hands the child a minimal env
 * (PATH only) — a shim relying on env vars would be lying about what is actually
 * sent.
 */
export function createIpmiShim(scenario: ShimScenario, opts: { name?: string } = {}): IpmiShim {
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  const id = `${opts.name ?? "shim"}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const binPath = path.join(SHIM_DIR, `ipmitool-${id}.mjs`);
  const logPath = path.join(SHIM_DIR, `argv-${id}.jsonl`);

  const script = [
    "#!/usr/bin/env node",
    'import fs from "node:fs";',
    "const SCENARIO = " + JSON.stringify(scenario) + ";",
    "const VALUE_FLAGS = new Set(" + JSON.stringify(VALUE_FLAGS) + ");",
    "const argv = process.argv.slice(2);",
    "const tail = [];",
    "for (let i = 0; i < argv.length; i++) {",
    "  const a = argv[i];",
    "  if (VALUE_FLAGS.has(a)) { i++; continue; }",
    "  tail.push(a);",
    "}",
    "// Redact the password before recording anything. Only its LENGTH is kept, so",
    "// a test can prove the bytes were passed verbatim without the secret ever",
    "// reaching an assertion, a snapshot or a log file.",
    'const PW = argv.indexOf("-P");',
    "const PWLEN = PW >= 0 ? String(argv[PW + 1] ?? \"\").length : -1;",
    'if (PW >= 0) argv[PW + 1] = "[REDACTED]";',
    "fs.appendFileSync(" + JSON.stringify(logPath) + ", JSON.stringify({ argv: argv, tail: tail.join(\" \"), pwLength: PWLEN }) + \"\\n\");",
    'const key = tail.join(" ");',
    // How many earlier calls asked for the same subcommand? Lets `steps` replay a
    // BMC whose answer changes between the before/after status reads of a power op.
    "function priorSameKey() {",
    "  if (!fs.existsSync(" + JSON.stringify(logPath) + ")) return 0;",
    "  const lines = fs.readFileSync(" + JSON.stringify(logPath) + ", \"utf8\").split(\"\\n\").filter(Boolean);",
    "  let n = 0;",
    "  for (const l of lines) { try { if (JSON.parse(l).tail === key) n++; } catch (e) { /* ignore */ } }",
    "  return n;",
    "}",
    "function respond(c) {",
    "  if (c.hangMs) { setTimeout(function () { process.exit(c.code ?? 0); }, c.hangMs); return; }",
    "  if (c.stdout) process.stdout.write(c.stdout);",
    "  if (c.stderr) process.stderr.write(c.stderr);",
    "  process.exit(c.code ?? 0);",
    "}",
    "const entry = SCENARIO[key] ?? Object.values(SCENARIO).find(function (c) { return c.always; }) ?? {};",
    "if (Array.isArray(entry.steps) && entry.steps.length) {",
    "  const idx = Math.max(Math.min(priorSameKey() - 1, entry.steps.length - 1), 0);",
    "  respond(entry.steps[idx]);",
    "} else {",
    "  respond(entry);",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(binPath, script, { mode: 0o755 });

  const read = (): { argv: string[]; tail: string; pwLength: number }[] => {
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { argv: string[]; tail: string; pwLength: number });
  };

  return {
    binPath,
    calls: () => read().map((r) => r.argv),
    callsOf: () => read().map((r) => r.tail),
    passwordLengths: () => read().map((r) => r.pwLength),
    reset: () => fs.rmSync(logPath, { force: true }),
    cleanup: () => {
      fs.rmSync(binPath, { force: true });
      fs.rmSync(logPath, { force: true });
    },
  };
}

/** The recorded transcripts every expectation below was written against. */
export const IPMI_FIXTURES = {
  /** Supermicro X10 class, ipmitool 1.8.18. */
  powerStatusOn: "Chassis Power is on\nChassis Identify is on\n",
  powerStatusOff: "Chassis Power is off\nChassis Identify is off\n",
  /** Older firmware (iLO4, early iDRAC) prints only the control-word line. */
  powerStatusLegacyOn: "Chassis Power Control: Up/On\n",
  powerStatusLegacyOff: "Chassis Power Control: Down/Off\n",
  /** Firmware that invented a spelling. Must NOT be guessed either way. */
  powerStatusWeird: "Chassis Power is transitioning\nChassis Power Control: Transitioning\n",
  powerStatusEmpty: "\n",

  powerOnAck: "Chassis Power Control: Up/On\n",
  powerOffAck: "Chassis Power Control: Down/Off\n",
  powerCycleAck: "Chassis Power Control: Cycle to, S= 0x0\n",
  powerResetAck: "Chassis Power Control: Hard Reset\n",

  /** `sdr elist`, comma separated. */
  sdrElist: [
    "Name,ID,Status,Entity,Reading,Raw",
    "CPU1 Temp,30h,ok,3.1,38 degrees C,26",
    "CPU2 Temp,31h,cr,3.2,96 degrees C,60",
    "FAN1,10h,ok,7.1,4400 RPM,44",
    "FAN2,11h,ns,7.2,No Reading,c0",
    "Inlet Temp,32h,ok,29.1,21 degrees C,15",
    "PSU1 Voltage,40h,ok,33.1,120 Volts,78",
    "PSU2 Voltage,41h,cr,33.2,No Reading,00",
  ].join("\n"),
  /** All-OK variant, for the "healthy" assertion. */
  sdrElistHealthy: [
    "CPU1 Temp,30h,ok,3.1,38 degrees C,26",
    "FAN1,10h,ok,7.1,4400 RPM,44",
    "PSU1 Voltage,40h,ok,33.1,120 Volts,78",
  ].join("\n"),
  /** `sdr`, pipe separated. */
  sdrPiped: [
    "CPU1 Temp        | 30h | ok  |  3.1 | 38 degrees C",
    "FAN1             | 10h | ok  |  7.1 | 4400 RPM",
    "PSU1 Status      | 41h | ns  | 33.1 | Disabled",
    "Inlet Temp       | 32h | cr  | 29.1 | 45 degrees C",
  ].join("\n"),

  selElist: [
    "   1 | 10/21/2024 | 06:14:22 | Power Unit PSU Lost | Asserted",
    "   2 | 10/21/2024 | 06:15:01 | Processor CPU2 Status | Presence Asserted",
    "   3 | 10/22/2024 | 11:02:09 | Temperature CPU2 Temp | Upper Critical going high | Asserted",
    "   4 | Pre-Init  | 0000000001 | Power Unit Power Unit Lost or Assumed Not Present | Asserted",
    "   5 | 10/22/2024 | 11:05:44 | Button Button Pressed | BIOS Boot Button Pressed | Asserted",
  ].join("\n"),
  selEmpty: "Sel ID   65535  Date   0/0/0  Time   0:0:0\nSEL has no entries\n",
  /** Firmware whose plugin prints something that is not an event log at all. */
  selGibberish: "Some vendor plugin loaded\nnothing resembling an event log here\n",

  /** Failure transcripts. These are ipmitool's own sentences. */
  errAuth: "Error: Unable to establish IPMI v2 / RMCP+ session\n",
  errAuthRakp: "Error: RAKP message 2 Response returns authentication code when expected null\nError: Invalid user name specified at integrity check!\n",
  errPasswordBlank: "Error: password can not be blank, Exiting!\n",
  errCipher17: "Error: Unable to establish IPMI v2 / RMCP+ session: cipher suite id 17 not supported\n",
  errNoRoute: "Error: Unable to establish LAN message processor interface (no route to host)\n",
  errPrivilege: "Invalid command 81  Insufficient privilege level\n",
  errUnsupported: "Unknown command (0x00) or command not supported\n",
  errDevice: "Could not open device at /dev/ipmi0 or /dev/ipmi/0 or /dev/ipmidev/0: No such file or directory\n",
} as const;
