import { apiFetch } from "./api";
import type {
  BmcCredentialCreateInput,
  BmcCredentialDto,
  BmcCredentialListResponse,
  BmcCredentialUpdateInput,
  BmcPowerAction,
  BmcPowerResultDto,
  BmcSelListResponse,
  BmcStatusDto,
  ServerBmcConfigDto,
  ServerBmcConfigInput,
} from "@inv/shared";

/**
 * Out-of-band management client (T2-2).
 *
 * Two rules from the API shape survive into this file and the UI has to honour
 * both, because they are what makes the feature safe to trust:
 *
 * 1. A failed conversation with a BMC is DATA, not an error. `GET .../bmc/status`
 *    answers 200 with `reachable: false`, a machine-readable `errorCode` and a
 *    human `reason` for an unwired, firewalled, un-authenticated or dead BMC.
 *    Only real API problems (no permission, unknown server, locked vault) are
 *    thrown. So the caller must render `reachable === false` as content and must
 *    never translate it into "the server is off" — those are different claims, and
 *    collapsing them is exactly the lie an operator acts on.
 *
 * 2. There is no reveal. `BmcCredentialDto` carries `hasPassword`. Nothing in this
 *    file can return a stored BMC secret, because the API has no endpoint that
 *    would; the password travels one way, in the body of a create/update.
 */

export const bmcKeys = {
  all: ["bmc"] as const,
  config: (serverId: number) => ["bmc", "config", serverId] as const,
  status: (serverId: number) => ["bmc", "status", serverId] as const,
  sel: (serverId: number, limit: number) => ["bmc", "sel", serverId, limit] as const,
  credentials: ["bmc", "credentials"] as const,
};

/**
 * The stored wiring: no network, no decryption.
 *
 * Cheap enough to fetch on mount, and the panel needs it before anything else —
 * it is what says "this host has no BMC", which is the normal case, not an error.
 */
export function fetchServerBmcConfig(serverId: number): Promise<ServerBmcConfigDto> {
  return apiFetch<ServerBmcConfigDto>(`/api/v1/servers/${serverId}/bmc`);
}

/** Attach or detach the BMC address and credential. Returns the new wiring. */
export function setServerBmcConfig(serverId: number, input: ServerBmcConfigInput): Promise<ServerBmcConfigDto> {
  return apiFetch<ServerBmcConfigDto>(`/api/v1/servers/${serverId}/bmc`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/**
 * Live out-of-band health: power state, PSU state, sensor sanity.
 *
 * Rate-limited per user server-side (30/min), which is why the UI triggers it from
 * a button rather than polling it — an auto-refresh here would be an unattended
 * stream of probes against management processors, which are notorious for
 * dropping sessions when hammered.
 */
export function fetchBmcStatus(serverId: number): Promise<BmcStatusDto> {
  return apiFetch<BmcStatusDto>(`/api/v1/servers/${serverId}/bmc/status`);
}

/** The chassis-side journal: what the hardware saw, independent of the OS. */
export function fetchBmcSel(serverId: number, limit = 50): Promise<BmcSelListResponse> {
  return apiFetch<BmcSelListResponse>(`/api/v1/servers/${serverId}/bmc/sel?limit=${limit}`);
}

/**
 * Send a power action.
 *
 * Throws 403 FORBIDDEN / SELF_APPROVAL for off/cycle/reset when the caller has no
 * approval minted by a *different* admin (the four-eyes gate, lib/bmc-approval.ts),
 * and 403 when `bmc.control` is missing. A resolved promise is not by itself
 * success: `verified` says whether the BMC both accepted the action and agreed with
 * it on the follow-up read. Render `verified === false` loudly.
 */
export function requestBmcPower(
  serverId: number,
  action: BmcPowerAction,
  reason?: string,
): Promise<BmcPowerResultDto> {
  return apiFetch<BmcPowerResultDto>(`/api/v1/servers/${serverId}/bmc/power`, {
    method: "POST",
    body: JSON.stringify({ action, ...(reason ? { reason } : {}) }),
  });
}

export function fetchBmcCredentials(): Promise<BmcCredentialListResponse> {
  return apiFetch<BmcCredentialListResponse>("/api/v1/bmc-credentials");
}

/**
 * `password` is sent here and nowhere else ever again. The response is a DTO with
 * `hasPassword`; the caller must not keep the typed secret in query or form state
 * after submit (see the credential dialog, which clears it on success).
 */
export function createBmcCredential(input: BmcCredentialCreateInput): Promise<BmcCredentialDto> {
  return apiFetch<BmcCredentialDto>("/api/v1/bmc-credentials", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateBmcCredential(id: number, input: BmcCredentialUpdateInput): Promise<BmcCredentialDto> {
  return apiFetch<BmcCredentialDto>(`/api/v1/bmc-credentials/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/** Refused with 400 while any server still points at the credential. */
export function deleteBmcCredential(id: number): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/v1/bmc-credentials/${id}`, { method: "DELETE" });
}

/**
 * Ask another admin to approve a destructive power action.
 *
 * Reuses the existing access-request queue rather than inventing a BMC-specific
 * one, so an approver sees it in the same place they already look. `requestType`
 * comes from the server's `approvalTypes` map, per action — `bmc_power_off` never
 * authorises a reset.
 */
export function requestBmcPowerApproval(requestType: string, serverId: number, note?: string): Promise<unknown> {
  return apiFetch("/api/v1/access-requests", {
    method: "POST",
    body: JSON.stringify({ serverId, type: requestType, ...(note ? { note } : {}) }),
  });
}

/**
 * Text shown when a probe failed, verbatim where the API gave us a `reason`.
 *
 * Maps the two codes an operator can actually do something about to the exact
 * setting they need, because guessing here would mean a support question every
 * time a fresh install tries out the feature.
 */
export function bmcErrorCodeHint(code: string | null): string | null {
  switch (code) {
    case "OUTBOUND_BLOCKED":
      return "The API server refused to reach this address: add its network to BMC_OUTBOUND_ALLOWLIST (outbound traffic is denied by default).";
    case "IPMITOOL_MISSING":
      return "ipmitool is not installed where the API server runs. In Docker, add it to the API image (apk add ipmitool / apt-get install -y ipmitool) and rebuild.";
    case "TLS_VERIFY_FAILED":
      return "The BMC certificate was not trusted. Fix the certificate, or import its CA into the API container; the per-credential tlsMode=insecure opt-in exists but weakens this.";
    case "VAULT_LOCKED":
      return "The secret vault is locked. Unlock it from the Servers page, then retry.";
    case "NO_BMC_ADDRESS":
      return "This server has no BMC address set. Wire one up in the Out-of-band tab.";
    case "AUTH_FAILED":
      return "The BMC rejected these credentials. Check the username and password, and that the user has operator privilege.";
    default:
      return null;
  }
}
