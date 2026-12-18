import type { BmcPowerAction, BmcPowerState, BmcProvider, BmcSensorDto, BmcSelEntryDto } from "@inv/shared";
import type { OutboundPolicy } from "../../lib/outbound-http.js";

/**
 * The provider seam for T2-2.
 *
 * Two implementations sit behind this: `redfish.ts` (HTTPS through the guarded
 * outbound client) and `ipmitool.ts` (the `ipmitool` binary over LAN IPMI). Both
 * return DATA, never throw, for anything that is a property of the remote
 * machine: an unreachable BMC, a 401, a firmware that answers with nonsense and
 * an absent `ipmitool` binary all come back as `reachable: false` plus a
 * machine-readable `errorCode` and a sentence a human can act on. That is the
 * whole point of the feature — it has to work when the host is down, so a
 * failure has to be a value the UI can render, not an exception page.
 */

/** Everything the credential row has to offer a provider. Password is plaintext here. */
export interface BmcTarget {
  serverId: number;
  /** Bare host or IPv6 literal, NO scheme/port (validated at write time). */
  address: string;
  provider: BmcProvider;
  /** Effective port already defaulted (443 / 623). */
  port: number;
  username: string;
  /**
   * Decoded BMC password. `null` when none is stored, which for Redfish is a
   * legitimate anonymous-read configuration but is refused for IPMI (LAN+ always
   * authenticates).
   */
  password: string | null;
  /** Effective TLS posture for Redfish: true = verify (the default). */
  tlsVerify: boolean;
  /** Optional Redfish System id override; null = discover. */
  redfishSystemId: string | null;
}

/** Unified result of "what does this chassis say about itself". */
export interface BmcStatusResult {
  reachable: boolean;
  powerState: BmcPowerState;
  /** PowerSupplyStatus / chassis-status summary across redundancy. */
  powerSupplyState: "ok" | "warning" | "critical" | "unknown";
  health: "ok" | "warning" | "critical" | "unknown";
  /**
   * Best-effort sensor sanity check. Empty with `reachable: true` means the
   * provider could list nothing — NOT that nothing is wrong; the UI says so.
   */
  sensors: BmcSensorDto[];
  /** Why not (un)reachable in one sentence, or the odd-state explanation. */
  reason: string | null;
  /**
   * Machine code: OUTBOUND_BLOCKED | OUTBOUND_NETWORK | HTTP_401 | HTTP_403 |
   * AUTH_FAILED | REDIRECT_REFUSED | IPMITOOL_MISSING | IPMI_AUTH_ERROR |
   * IPMI_TIMEOUT | PARSE_UNRECOGNISED … Never a raw response body.
   */
  errorCode: string | null;
  provider: BmcProvider;
}

export interface BmcActionResult {
  /** True when the BMC accepted the action (HTTP 2xx / ipmitool exit 0). */
  accepted: boolean;
  /** State read back AFTER the action. `unknown` when the read failed. */
  powerStateAfter: BmcPowerState;
  reason: string | null;
  errorCode: string | null;
}

export interface BmcSelResult {
  ok: boolean;
  reason: string | null;
  entries: BmcSelEntryDto[];
  /** True when `limit` forced us to drop older entries. */
  truncated: boolean;
  errorCode: string | null;
}

/**
 * Per-call seam. `policy` exists ONLY so tests can inject a resolver/policy
 * without a real network; production code never passes it, and the providers
 * fall through to the env-derived `bmc` rule when it is absent.
 */
export interface BmcCallOpts {
  policy?: OutboundPolicy;
}

export interface BmcProviderAdapter {
  readonly provider: BmcProvider;
  status(target: BmcTarget, opts?: BmcCallOpts): Promise<BmcStatusResult>;
  power(target: BmcTarget, action: BmcPowerAction, opts?: BmcCallOpts): Promise<BmcActionResult>;
  /** Both Redfish and IPMI support SELs, but a provider may decline with a reason. */
  sel(target: BmcTarget, limit: number, opts?: BmcCallOpts): Promise<BmcSelResult>;
}

/**
 * A provider may accept MORE than `BmcCallOpts` on its own seam (IPMI has a
 * `binPath` and a spawn override). Implementations should declare an interface
 * that extends this one with those extras and annotate themselves with THAT, so
 * the extra options stay typed for its own tests while `PROVIDERS` in
 * bmc.service.ts still sees only the shared contract — production cannot pass an
 * IPMI-specific option to Redfish by accident, and a test does not need a cast.
 * `ipmitool.ts` does exactly this: it is annotated with `satisfies`, which checks
 * the contract without erasing the wider options from its exported type.
 */

/** Shared failure helper so both providers phrase refusals the same way. */
export function unreachable(
  provider: BmcProvider,
  errorCode: string,
  reason: string,
  extra: Partial<BmcStatusResult> = {},
): BmcStatusResult {
  return {
    reachable: false,
    powerState: "unknown",
    powerSupplyState: "unknown",
    health: "unknown",
    sensors: [],
    reason,
    errorCode,
    provider,
    ...extra,
  };
}
