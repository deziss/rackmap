import { expectedPowerStateAfter, type BmcPowerAction, type BmcPowerState, type BmcSensorDto, type BmcSelEntryDto } from "@inv/shared";
import { env } from "../../env.js";
import { OutboundBlockedError, OutboundNetworkError, getBounded, getOutboundPolicy, postJson, type OutboundPolicy } from "../../lib/outbound-http.js";
import type { BmcActionResult, BmcCallOpts, BmcProviderAdapter, BmcSelResult, BmcStatusResult, BmcTarget } from "./types.js";
import { unreachable } from "./types.js";

/**
 * Redfish (DMTF DSP0266) — the modern, JSON-over-HTTPS management protocol that
 * iDRAC, iLO, XClarity, and every ASRock/Bvirt/Supermicro BMC ship.
 *
 * ── Exactly three endpoints, all reached through the guard ───────────────────
 *   GET  /redfish/v1/                     service root (liveness, auth sanity)
 *   GET  /redfish/v1/Systems              find the System collection member
 *   GET  /redfish/v1/Systems/{id}         power state + health + sensors link
 *   POST /redfish/v1/Systems/{id}/Actions/ComputerSystem.Reset
 *   GET  …/LogServices/Log/Entries        (SEL equivalent, best effort)
 *
 * Every one of those calls goes through `lib/outbound-http.ts` with rule `bmc`,
 * which means: the address must be allowlisted, https always, every DNS answer
 * checked, the socket pinned to the checked answer, redirects never followed,
 * responses size-capped. A refused target returns a `blocked` result naming
 * BMC_OUTBOUND_ALLOWLIST; it is never an exception.
 *
 * ── Parse conservatively ─────────────────────────────────────────────────────
 * Redfish's enums are stable, but vendors get them wrong. So anything we do not
 * explicitly recognise yields `unknown` — never a guess. In particular a
 * missing `PowerState` is `unknown`, NOT `off`: reading a dead-lookng answer as
 * "powered off" and then powering on is exactly the kind of mistake this file
 * must not make.
 *
 * ── Action set is closed and short ───────────────────────────────────────────
 * Only four ResetType values are ever sent (see RESET_TYPE). ForceOff/ForceReset
 * are what `off`/`reset` mean at chassis level; `cycle` maps to ForceRestart
 * because GracefulRestart needs the OS to cooperate, and the case for using a
 * BMC at all is that it may not.
 */

export const BMC_REDFISH_RESET_TYPE: Record<BmcPowerAction, string> = {
  on: "On",
  // Chassis-level: the equivalent of holding the power button for four seconds.
  // GracefulShutdown is deliberately NOT used — see the header. The route
  // requires an approval for these three, and the docs send the polite cases
  // to a runbook over SSH instead.
  off: "ForceOff",
  cycle: "ForceRestart",
  reset: "ForceReset",
};

/** Response-size budget for one Redfish read, from env (default 4 MiB → see env.ts). */
function maxBytes(): number {
  return env.BMC_REDFISH_MAX_RESPONSE_BYTES;
}

function bmcUrl(target: BmcTarget, path: string): string {
  const host = target.address.includes(":") ? `[${target.address}]` : target.address;
  const port = target.port ? `:${target.port}` : "";
  return `https://${host}${port}${path}`;
}

interface FetchOk {
  ok: true;
  status: number;
  json: unknown;
}
interface FetchFail {
  ok: false;
  errorCode: string;
  reason: string;
}

function reqOpts(target: BmcTarget, policy?: OutboundPolicy) {
  const opts: Parameters<typeof getBounded>[1] = {
    rule: "bmc",
    timeoutMs: env.BMC_REDFISH_TIMEOUT_MS,
    maxResponseBytes: maxBytes(),
    headers: { accept: "application/json" },
  };
  if (target.password) {
    const token = Buffer.from(`${target.username}:${target.password}`, "utf8").toString("base64");
    opts.headers = { ...opts.headers, authorization: `Basic ${token}` };
  }
  // The TLS posture belongs to the credential, so it is layered onto the policy
  // the guard owns (which also carries the allowlist and, in tests, the fake
  // resolver). Production passes nothing and gets the env-derived `bmc` rule.
  opts.policy = { ...(policy ?? getOutboundPolicy("bmc")), tlsVerify: target.tlsVerify };
  return opts;
}

async function getJson(target: BmcTarget, path: string, policy?: OutboundPolicy): Promise<FetchOk | FetchFail> {
  let res;
  try {
    res = await getBounded(bmcUrl(target, path), reqOpts(target, policy));
  } catch (err) {
    if (err instanceof OutboundBlockedError) return { ok: false, errorCode: err.code, reason: err.message };
    if (err instanceof OutboundNetworkError) {
      return { ok: false, errorCode: err.timedOut ? "BMC_TIMEOUT" : err.code, reason: err.timedOut ? `The BMC did not answer within ${env.BMC_REDFISH_TIMEOUT_MS}ms.` : "The BMC could not be reached." };
    }
    return { ok: false, errorCode: "REDFISH_REQUEST_FAILED", reason: "The request to the BMC failed." };
  }
  if (res.status >= 300 && res.status < 400) {
    // The guard does not follow redirects; neither do we, especially not with a
    // Basic-auth header attached.
    return { ok: false, errorCode: "REDIRECT_REFUSED", reason: `The BMC answered with a redirect (HTTP ${res.status}), which RackMap never follows.` };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, errorCode: res.status === 401 ? "AUTH_FAILED" : "AUTH_FORBIDDEN", reason: `The BMC refused the credentials (HTTP ${res.status}).` };
  }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, errorCode: `HTTP_${res.status}`, reason: `The BMC answered HTTP ${res.status}.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    // A 200 whose body is not JSON is not a Redfish service; say so, do not guess.
    return { ok: false, errorCode: "PARSE_UNRECOGNISED", reason: "The BMC answered with something that is not JSON (is Redfish enabled on it?)." };
  }
  return { ok: true, status: res.status, json };
}

async function postJsonBody(target: BmcTarget, path: string, body: string, policy?: OutboundPolicy): Promise<FetchOk | FetchFail> {
  let res;
  try {
    res = await postJson(bmcUrl(target, path), body, reqOpts(target, policy));
  } catch (err) {
    if (err instanceof OutboundBlockedError) return { ok: false, errorCode: err.code, reason: err.message };
    if (err instanceof OutboundNetworkError) return { ok: false, errorCode: err.timedOut ? "BMC_TIMEOUT" : err.code, reason: err.timedOut ? "The BMC did not answer in time." : "The BMC could not be reached." };
    return { ok: false, errorCode: "REDFISH_REQUEST_FAILED", reason: "The request to the BMC failed." };
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, errorCode: "REDIRECT_REFUSED", reason: `Redirect (HTTP ${res.status}) refused.` };
  if (res.status === 400) return { ok: false, errorCode: "RESET_REJECTED", reason: "The BMC rejected the reset type as unsupported on this system." };
  if (res.status === 405 || res.status === 501) return { ok: false, errorCode: "RESET_UNSUPPORTED", reason: `This BMC does not support that power action (HTTP ${res.status}).` };
  if (res.status === 401 || res.status === 403) return { ok: false, errorCode: res.status === 401 ? "AUTH_FAILED" : "AUTH_FORBIDDEN", reason: `The BMC refused the credentials (HTTP ${res.status}).` };
  if (res.status < 200 || res.status >= 300) return { ok: false, errorCode: `HTTP_${res.status}`, reason: `The BMC answered HTTP ${res.status}.` };
  return { ok: true, status: res.status, json: safeJson(res.body) };
}

function safeJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// ─── Conservative field readers ──────────────────────────────────────────────

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Redfish enumerations are case-sensitive; the readers accept the documented spellings only. */
function readPowerState(v: unknown): BmcPowerState {
  if (v === "Enabled") return "on";
  if (v === "Off") return "off";
  return "unknown";
}

function readHealth(v: unknown): "ok" | "warning" | "critical" | "unknown" {
  if (v === "OK") return "ok";
  if (v === "Warning") return "warning";
  if (v === "Critical") return "critical";
  return "unknown";
}

const POWER_SUPPLY_OK = new Set(["Enabled", "OK"]);
const POWER_SUPPLY_BAD = new Set(["Failed", "Critical", "LostInput", "PowerOff", "Unreachable"]);

/**
 * PowerSupplyState across redundant PSUs: Redfish puts an array of redundancy
 * members on newer firmware and a single object on older. Worst state wins —
 * "one of two PSUs is dead" is a warning a human must see, not an `ok`.
 */
export function readPowerSupplyState(system: Record<string, unknown>): "ok" | "warning" | "critical" | "unknown" {
  const raw = system.PowerSupply;
  const members: unknown[] = Array.isArray(raw) ? raw : record(raw) ? [raw] : [];
  if (members.length === 0) return "unknown";
  let worst: "ok" | "warning" | "critical" | "unknown" = "ok";
  let seen = false;
  for (const member of members) {
    const rec = record(member);
    if (!rec) continue;
    // Newer firmware: Status.Health + redundant members. Older iDRAC: a flat
    // PowerSupplyState string per PSU. Both spellings mean the same to an operator.
    const status = record(rec.Status);
    const health = str(status?.Health) ?? str(status?.HealthRollup);
    const state = str(rec.PowerSupplyState);
    if (!health && !state) continue;
    seen = true;
    const rank: Record<string, number> = { ok: 0, unknown: 1, warning: 2, critical: 3 };
    const thisOne =
      (state && POWER_SUPPLY_BAD.has(state)) || health === "Critical"
        ? "critical"
        : health === "Warning" || state === "FailureDetected"
          ? "warning"
          : (state && POWER_SUPPLY_OK.has(state)) || health === "OK"
            ? "ok"
            : "unknown";
    if ((rank[thisOne] ?? 1) > (rank[worst] ?? 1)) worst = thisOne as "ok" | "warning" | "critical" | "unknown";
  }
  return seen ? worst : "unknown";
}

const REDFISH_SENSOR_TYPES: Record<string, BmcSensorDto["kind"]> = {
  Temperature: "temperature",
  Fan: "fan",
  Voltage: "voltage",
  Power: "power",
  Current: "other",
  Frequency: "other",
  Humidity: "other",
  Pressure: "other",
};

/** Unambiguous PhysicalContext values. Most of that enum describes LOCATION
 * ("Exhaust", "Front", "Board"), which says nothing about what is measured, so
 * only the positions that name a device are mapped. */
const PHYSICAL_CONTEXT_KIND: Record<string, BmcSensorDto["kind"]> = {
  PowerSupply: "power",
  PowerElement: "power",
  Motor: "fan",
};

/**
 * What kind of thing a thermal sensor measures.
 *
 * `SensorType` (DMTF: Temperature | Fan | Voltage | Power | …) is the field that
 * actually answers this, and it is what the map is keyed on. Firmware that omits
 * it is common, so the fallback is the READING FIELD that carries a number —
 * `ReadingCelsius` only ever exists on a temperature sensor — and finally
 * `PhysicalContext`, but only for the positions that name a device. Reading
 * `PhysicalContext` against the SensorType values instead (as this file
 * originally did) silently classifies every sensor as `other`, which makes the
 * power-supply sanity check in the UI permanently blind on Redfish hardware.
 */
function sensorKind(rec: Record<string, unknown>): BmcSensorDto["kind"] {
  const byType = REDFISH_SENSOR_TYPES[str(rec.SensorType) ?? ""];
  if (byType) return byType;
  const byContext = PHYSICAL_CONTEXT_KIND[str(rec.PhysicalContext) ?? ""];
  if (byContext) return byContext;
  if (typeof rec.ReadingCelsius === "number") return "temperature";
  if (typeof rec.ReadingRotationsPerMin === "number") return "fan";
  if (typeof rec.ReadingVolts === "number") return "voltage";
  if (typeof rec.ReadingAmps === "number" || typeof rec.ReadingWatt === "number") return "power";
  return "other";
}

/**
 * ThermalSubsystem (classic Redfish) or Chassis/Members/Thermal (newer). Either
 * spelling is accepted; a missing Thermal is not an error, just no sensors.
 */
export function parseRedfishThermal(body: unknown): BmcSensorDto[] {
  const root = record(body);
  if (!root) return [];
  const temps = record(root.Temperatures) ?? root.Temperatures;
  const fansArr = Array.isArray(root.Fans) ? root.Fans : [];
  const tempArr = Array.isArray(temps) ? temps : [];
  const out: BmcSensorDto[] = [];
  for (const item of [...tempArr, ...fansArr]) {
    const rec = record(item);
    if (!rec) continue;
    const kind = sensorKind(rec);
    const status = record(rec.Status);
    const health = str(status?.Health);
    const state = str(status?.HealthRollup) ?? health;
    out.push({
      name: str(rec.Name) ?? "unnamed sensor",
      kind,
      status: state === "OK" ? "ok" : state === "Warning" ? "warning" : state === "Critical" ? "critical" : "unknown",
      reading: typeof rec.ReadingCelsius === "number" ? rec.ReadingCelsius : typeof rec.ReadingRotationsPerMin === "number" ? rec.ReadingRotationsPerMin : typeof rec.ReadingVolts === "number" ? rec.ReadingVolts : null,
      unit: typeof rec.ReadingCelsius === "number" ? "C" : typeof rec.ReadingRotationsPerMin === "number" ? "RPM" : typeof rec.ReadingVolts === "number" ? "V" : null,
    });
  }
  return out;
}

/**
 * Redfish LogService entries → our SEL shape. Vendors put the severity in
 * different fields (`Severity`, `MessageSeverity`, `EventSeverity`); we take the
 * first that parses and fall back to `unknown`.
 */
export function parseRedfishLogEntries(body: unknown): BmcSelEntryDto[] {
  const root = record(body);
  const members = Array.isArray(root?.Members) ? root!.Members : [];
  const out: BmcSelEntryDto[] = [];
  for (const m of members) {
    const rec = record(m);
    if (!rec) continue;
    const sev = str(rec.MessageSeverity) ?? str(rec.Severity) ?? str(rec.EventSeverity) ?? str(record(rec.Status)?.Health);
    const severity = sev === "OK" ? "ok" : sev === "Warning" ? "warning" : sev === "Critical" ? "critical" : sev === "Informational" || sev === "Info" ? "info" : "unknown";
    out.push({
      id: str(rec.Id),
      timestamp: str(rec.Created),
      sensor: str(rec.Name) ?? str(rec.MessageId)?.split(".")[0] ?? null,
      severity,
      message: str(rec.Message) ?? "",
      raw: str(rec.MessageId),
    });
  }
  return out;
}

// ─── The adapter ─────────────────────────────────────────────────────────────

/** The System member RackMap picks when firmware lists several. */
export function pickSystemMember(body: unknown, override: string | null): string | null {
  if (override) return override;
  const root = record(body);
  const members = Array.isArray(root?.Members) ? root!.Members : [];
  const ids: string[] = [];
  for (const m of members) {
    const rec = record(m);
    const id = str(rec?.["@odata.id"]);
    if (id) ids.push(id);
  }
  if (ids.length === 0) return null;
  // Compute Systems are named `Systems/1`, `Systems/system-0`, `Self`, …; take
  // the lexicographically first so the pick is stable across repeated GETs.
  return [...ids].sort()[0]!;
}

async function discoverSystemPath(target: BmcTarget, policy?: OutboundPolicy): Promise<{ path: string } | FetchFail> {
  if (target.redfishSystemId) {
    const id = target.redfishSystemId.replace(/^\/+|\/+$/g, "");
    return { path: id.includes("/") ? `/${id}` : `/redfish/v1/Systems/${encodeURIComponent(id)}` };
  }
  const coll = await getJson(target, "/redfish/v1/Systems", policy);
  if (!coll.ok) return coll;
  const pick = pickSystemMember(coll.json, null);
  if (!pick) return { ok: false, errorCode: "NO_SYSTEM_MEMBER", reason: "The BMC's Redfish service lists no ComputerSystem, so RackMap cannot read or change power." };
  return { path: pick };
}

export const redfishProvider: BmcProviderAdapter = {
  provider: "redfish",

  async status(target, opts?: BmcCallOpts): Promise<BmcStatusResult> {
    const p = opts?.policy;
    const sys = await discoverSystemPath(target, p);
    if ("path" in sys === false) return unreachable("redfish", sys.errorCode, sys.reason);

    const doc = await getJson(target, sys.path, p);
    if (!doc.ok) return unreachable("redfish", doc.errorCode, doc.reason);
    const rec = record(doc.json);
    if (!rec) return unreachable("redfish", "PARSE_UNRECOGNISED", "The BMC's System document was not an object.");

    const power = readPowerState(rec.PowerState);
    const status = record(rec.Status);
    const health = readHealth(status?.Health ?? status?.HealthRollup);
    const psu = readPowerSupplyState(rec);

    const reason =
      power === "unknown"
        ? describeUnknownPower(rec)
        : health !== "ok" || psu !== "ok"
          ? summarizeUnhealthy(health, psu)
          : null;

    // Sensors are a bonus on the status read: a failed Thermal GET must not
    // make an otherwise perfect status unreachable.
    let sensors: BmcSensorDto[] = [];
    const thermalPath = str(record(rec.Thermal)?.["@odata.id"]) ?? sys.path.replace(/\/$/, "") + "/Thermal";
    const thermal = await getJson(target, thermalPath, p);
    if (thermal.ok) sensors = parseRedfishThermal(thermal.json);

    return {
      reachable: true,
      powerState: power,
      powerSupplyState: psu,
      health,
      sensors,
      reason,
      // `unknown` power on a reachable BMC is itself the finding worth coding.
      errorCode: power === "unknown" ? "POWER_STATE_UNRECOGNISED" : null,
      provider: "redfish",
    };
  },

  async power(target, action, opts?: BmcCallOpts): Promise<BmcActionResult> {
    const p = opts?.policy;
    const before = await this.status(target, opts);
    const sys = await discoverSystemPath(target, p);
    if ("path" in sys === false) {
      return { accepted: false, powerStateAfter: "unknown", reason: sys.reason, errorCode: sys.errorCode };
    }
    const resetType = BMC_REDFISH_RESET_TYPE[action];
    const r = await postJsonBody(target, `${sys.path.replace(/\/$/, "")}/Actions/ComputerSystem.Reset`, JSON.stringify({ ResetType: resetType }), p);
    if (!r.ok) {
      return { accepted: false, powerStateAfter: before.powerState, reason: r.reason, errorCode: r.errorCode };
    }
    // Read back once. A BMC commonly reports the OLD state for a second after
    // accepting a reset, so a mismatch is reported, not retried into a loop.
    const after = await this.status(target, opts);
    const expected = expectedPowerStateAfter(action);
    const agreed = after.reachable && after.powerState === expected;
    return {
      accepted: true,
      powerStateAfter: after.powerState,
      reason: agreed
        ? null
        : after.reachable
          ? `The BMC accepted the action; the follow-up read says "${after.powerState}". Give the firmware a few seconds — BMC state lags the hardware.`
          : `The BMC accepted the action but the follow-up status read failed: ${after.reason ?? "no reason given"}.`,
      errorCode: agreed ? null : after.errorCode ?? "POWER_STATE_UNCONFIRMED",
    };
  },

  async sel(target, limit, opts?: BmcCallOpts): Promise<BmcSelResult> {
    const p = opts?.policy;
    const sys = await discoverSystemPath(target, p);
    if ("path" in sys === false) return { ok: false, reason: sys.reason, entries: [], truncated: false, errorCode: sys.errorCode ?? "REDFISH_FAILED" };
    const base = sys.path.replace(/\/$/, "");
    // LogServices layout varies; try the two spellings that cover iDRAC/iLO/
    // XClarity/AST2500 and take whichever answers.
    const candidates = [`${base}/LogServices/Log/Entries`, `${base}/LogServices/SEL/Entries`, "/redfish/v1/Systems/1/LogServices/Log/Entries"];
    for (const path of candidates) {
      const r = await getJson(target, path, p);
      if (!r.ok) continue;
      const all = parseRedfishLogEntries(r.json);
      // Newest-first, matching how a human reads a log.
      const entries = all.slice().reverse().slice(0, limit);
      return { ok: true, reason: all.length === 0 ? "The BMC's event log is empty." : null, entries, truncated: all.length > entries.length, errorCode: null };
    }
    return {
      ok: false,
      reason: "This BMC's Redfish service exposes no readable log service. It may need the LogService path setting, or the firmware predates it.",
      entries: [],
      truncated: false,
      errorCode: "NO_LOG_SERVICE",
    };
  },
};

function describeUnknownPower(rec: Record<string, unknown>): string {
  const raw = rec.PowerState;
  if (raw === undefined || raw === null) return "The BMC did not report a power state, so RackMap says nothing about it.";
  if (typeof raw === "string") return `Unrecognised power state "${raw.trim().slice(0, 40)}" from this firmware — not guessed.`;
  return `Power state was not a string (${typeof raw}) — not guessed.`;
}

function summarizeUnhealthy(health: string, psu: string): string | null {
  const bits: string[] = [];
  if (health !== "ok" && health !== "unknown") bits.push(`overall health ${health}`);
  if (psu === "warning" || psu === "critical") bits.push(`power supply ${psu}`);
  if (psu === "unknown") bits.push("power supply state not reported");
  return bits.length ? `The BMC reports ${bits.join(" and ")}.` : null;
}
