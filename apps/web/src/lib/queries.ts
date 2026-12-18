import type { SupportedLocale } from "@inv/shared";
import { apiFetch } from "./api";
import type {
  ServerListResponse,
  ServerDto,
  ServerMetricsDto,
  ServerHardwareInfo,
  OsUserInfo,
  SudoPermissionInput,
  CreateOsUserInput,
  UpdateOsUserInput,
  DeleteOsUserInput,
  LogQueryInput,
  LogResponse,
  AtopDatesResponse,
  AtopSnapshotsResponse,
  AtopQueryInput,
  AtopProcess,
  AtopTopProcessesResponse,
  VaultStatusResponse,
  SshKeyInfo,
  AddSshKeyInput,
  SshKeyTestResult,
  AutoUpdateStatus,
  AutoUpdateActionInput,
  AlertChannelsInfo,
  TestAlertResponse,
  LicenseStatusResponse,
  ActivateLicenseRequest,
  OrderItem,
  OrderListResponse,
} from "@inv/shared";

export const serverKeys = {
  all: ["servers"] as const,
  list: (params: Record<string, unknown>) => ["servers", "list", params] as const,
  detail: (id: number) => ["servers", id] as const,
  metrics: (id: number) => ["servers", id, "metrics"] as const,
  osUsers: (id: number) => ["servers", id, "os-users"] as const,
  atopDates: (id: number) => ["servers", id, "atop-dates"] as const,
  atopTopProcesses: (id: number, date: string, time?: string) => ["servers", id, "atop-top-processes", date, time] as const,
};

export const sshKeyKeys = {
  all: ["ssh-keys"] as const,
};

export const alertChannelKeys = {
  detail: (id: number) => ["servers", id, "alert-channels"] as const,
};

export const autoUpdateKeys = {
  detail: (id: number) => ["servers", id, "auto-update"] as const,
};

export const vaultKeys = {
  status: ["vault", "status"] as const,
};

export const lookupKeys = {
  list: (type: string) => ["lookups", type] as const,
};

export const systemKeys = {
  me: ["system", "me"] as const,
};

export function fetchServers(params: Record<string, string | number | boolean | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") q.set(k, String(v));
  }
  return apiFetch<ServerListResponse>(`/api/v1/servers?${q.toString()}`);
}

export function fetchServer(id: number) {
  return apiFetch<ServerDto>(`/api/v1/servers/${id}`);
}

export function updateServer(id: number, updates: Record<string, any>) {
  return apiFetch<ServerDto>(`/api/v1/servers/${id}`, {
    method: "PATCH",
    body: JSON.stringify(updates),
  });
}

export function fetchServerMetrics(id: number) {
  return apiFetch<ServerMetricsDto>(`/api/v1/servers/${id}/metrics`);
}

export function revealPassword(id: number) {
  return apiFetch<{ password: string | null }>(`/api/v1/servers/${id}/reveal-password`, { method: "POST" });
}

export function checkServer(id: number) {
  return apiFetch(`/api/v1/servers/${id}/check`, { method: "POST" });
}

export function checkAllServers() {
  return apiFetch<{ checked: number }>("/api/v1/servers/check-all", { method: "POST" });
}

export function autoDiscoverServer(id: number) {
  return apiFetch<{ server: ServerDto; hardware: ServerHardwareInfo }>(`/api/v1/servers/${id}/auto-discover`, {
    method: "POST",
  });
}

export function fetchServerOsUsers(id: number) {
  return apiFetch<{ users: OsUserInfo[] }>(`/api/v1/servers/${id}/os-users`);
}

/** One-time sudo password for a root action (header X-Sudo-Password; never stored). */
export interface SudoOpts {
  sudoPassword?: string;
}

function sudoHeaders(opts?: SudoOpts): Record<string, string> | undefined {
  return opts?.sudoPassword ? { "X-Sudo-Password": opts.sudoPassword } : undefined;
}

export function createServerOsUser(id: number, input: CreateOsUserInput, opts?: SudoOpts) {
  return apiFetch<{ ok: boolean; message: string }>(`/api/v1/servers/${id}/os-users`, {
    method: "POST",
    body: JSON.stringify(input),
    headers: sudoHeaders(opts),
  });
}

export function updateServerOsUser(id: number, username: string, input: UpdateOsUserInput, opts?: SudoOpts) {
  return apiFetch<{ ok: boolean; message: string }>(`/api/v1/servers/${id}/os-users/${encodeURIComponent(username)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
    headers: sudoHeaders(opts),
  });
}

export function deleteServerOsUser(id: number, username: string, input: DeleteOsUserInput, opts?: SudoOpts) {
  const query = new URLSearchParams();
  if (input.removeHome !== undefined) query.set("removeHome", String(input.removeHome));
  if (input.force !== undefined) query.set("force", String(input.force));
  return apiFetch<{ ok: boolean; message: string }>(`/api/v1/servers/${id}/os-users/${encodeURIComponent(username)}?${query.toString()}`, {
    method: "DELETE",
    headers: sudoHeaders(opts),
  });
}

export function updateServerSudoPermission(id: number, input: SudoPermissionInput, opts?: SudoOpts) {
  return apiFetch<{ success: boolean; message: string }>(`/api/v1/servers/${id}/os-users/sudo`, {
    method: "POST",
    body: JSON.stringify(input),
    headers: sudoHeaders(opts),
  });
}

export function queryServerLogs(id: number, input: LogQueryInput) {
  return apiFetch<LogResponse>(`/api/v1/servers/${id}/logs`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function fetchAtopDates(id: number) {
  return apiFetch<AtopDatesResponse>(`/api/v1/servers/${id}/atop/dates`);
}

export function fetchAtopSnapshots(id: number, input: AtopQueryInput) {
  return apiFetch<AtopSnapshotsResponse>(`/api/v1/servers/${id}/atop/snapshots`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function fetchAtopTopProcesses(id: number, date: string, time?: string) {
  return apiFetch<AtopTopProcessesResponse>(`/api/v1/servers/${id}/atop/top-processes`, {
    method: "POST",
    body: JSON.stringify({ date, time }),
  });
}

export function fetchAtopIntervalProcesses(id: number, date: string, time: string) {
  return apiFetch<{ processes: AtopProcess[] }>(`/api/v1/servers/${id}/atop/interval-processes`, {
    method: "POST",
    body: JSON.stringify({ date, time }),
  });
}

// Vault
export function fetchVaultStatus() {
  return apiFetch<VaultStatusResponse>("/api/v1/vault/status");
}

export function initVault(passphrase: string) {
  return apiFetch<{ initialized: boolean; unlocked: boolean }>("/api/v1/vault/init", {
    method: "POST",
    body: JSON.stringify({ passphrase }),
  });
}

export function unlockVault(passphrase: string) {
  return apiFetch<{ unlocked: boolean; expiresAt: string }>("/api/v1/vault/unlock", {
    method: "POST",
    body: JSON.stringify({ passphrase }),
  });
}

export function lockVault() {
  return apiFetch<{ locked: boolean }>("/api/v1/vault/lock", {
    method: "POST",
  });
}

export function unlockVaultGlobal(passphrase: string, persistToEnv: boolean = false) {
  return apiFetch<{ ok: boolean; isGlobalUnlocked: boolean }>("/api/v1/vault/unlock-global", {
    method: "POST",
    body: JSON.stringify({ passphrase, persistToEnv }),
  });
}

export function lockVaultGlobal() {
  return apiFetch<{ ok: boolean }>("/api/v1/vault/lock-global", {
    method: "POST",
  });
}

/**
 * Change the master vault passphrase.
 *
 * Supplying `currentPassphrase` re-keys in place and preserves every stored
 * credential. `forceDestroy` is the recovery path for a forgotten passphrase:
 * it mints a brand-new data-encryption key, which permanently orphans anything
 * encrypted under the old one.
 */
export function resetVault(args: {
  newPassphrase: string;
  currentPassphrase?: string;
  forceDestroy?: true;
}) {
  return apiFetch<{ ok: boolean; mode: "initialized" | "rekeyed" | "destroyed" }>(
    "/api/v1/vault/reset",
    { method: "POST", body: JSON.stringify(args) },
  );
}

export const serviceKeys = {
  all: ["services"] as const,
  list: (params: Record<string, unknown>) => ["services", "list", params] as const,
  detail: (id: number) => ["services", id] as const,
};

export function fetchServices(params: Record<string, string | number | boolean | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") q.set(k, String(v));
  }
  return apiFetch<any>(`/api/v1/services?${q.toString()}`);
}

export function fetchService(id: number) {
  return apiFetch<any>(`/api/v1/services/${id}`);
}

export function revealServicePassword(id: number) {
  return apiFetch<{ password: string | null }>(`/api/v1/services/${id}/reveal-password`, { method: "POST" });
}

export function checkService(id: number) {
  return apiFetch(`/api/v1/services/${id}/check`, { method: "POST" });
}

export function checkAllServices() {
  return apiFetch<{ checked: number }>("/api/v1/services/check-all", { method: "POST" });
}

export function createService(data: unknown) {
  return apiFetch<any>("/api/v1/services", { method: "POST", body: JSON.stringify(data) });
}

export function updateService(id: number, data: unknown) {
  return apiFetch<any>(`/api/v1/services/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export function deleteService(id: number) {
  return apiFetch(`/api/v1/services/${id}`, { method: "DELETE" });
}

export interface MeResponse {
  id: string;
  email: string;
  name: string;
  role: string;
  /** Stored UI language (T4-i18n); null = follow the browser. */
  locale: string | null;
  can: Record<string, any>;
  /** mspEnabled is PRESENT (true) only on MSP-licensed installs (T4). */
  /** filesEnabled is always present; false = the FILES feature is off (T5). */
  features: { sshEnabled: boolean; filesEnabled?: boolean; backupEnabled?: boolean; mspEnabled?: boolean };
  mfaDeadlineAt?: string | null;
}

export function fetchMe() {
  return apiFetch<MeResponse>("/api/v1/me");
}

/** Persist the caller's UI language. `null` clears it (fall back to browser). */
export function updateMeLocale(locale: SupportedLocale | null) {
  return apiFetch<{ id: string; locale: string | null }>("/api/v1/me/locale", {
    method: "PATCH",
    body: JSON.stringify({ locale }),
  });
}

export function fetchPreferences() {
  return apiFetch<Record<string, any>>("/api/v1/me/preferences");
}

export function updatePreferences(updates: Record<string, any>) {
  return apiFetch<Record<string, any>>("/api/v1/me/preferences", {
    method: "PATCH",
    body: JSON.stringify(updates),
  });
}

export const sslKeys = {
  all: ["ssl"] as const,
  list: (params: Record<string, unknown>) => ["ssl", "list", params] as const,
};

export function fetchSslList(params: Record<string, string | number | boolean | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") q.set(k, String(v));
  }
  return apiFetch<any>(`/api/v1/ssl?${q.toString()}`);
}

export function scanAllSsl() {
  return apiFetch("/api/v1/ssl/scan", { method: "POST" });
}

export function scanSslDomain(id: number) {
  return apiFetch(`/api/v1/ssl/${id}/scan`, { method: "POST" });
}

export function createSslDomain(data: unknown) {
  return apiFetch<any>("/api/v1/ssl", { method: "POST", body: JSON.stringify(data) });
}

export function updateSslDomain(id: number, data: unknown) {
  return apiFetch<any>(`/api/v1/ssl/${id}`, { method: "PATCH", body: JSON.stringify(data) });
}

export function deleteSslDomain(id: number) {
  return apiFetch(`/api/v1/ssl/${id}`, { method: "DELETE" });
}

// SSH Keys
export function fetchSshKeys() {
  return apiFetch<{ keys: SshKeyInfo[] }>("/api/v1/ssh-keys");
}

export function addSshKey(input: AddSshKeyInput) {
  return apiFetch<SshKeyInfo>("/api/v1/ssh-keys", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function removeSshKey(id: string) {
  return apiFetch<{ success: boolean; message: string }>(`/api/v1/ssh-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function testServerSshKey(
  serverId: number,
  options?: { authMethod?: "auto" | "key" | "password"; password?: string; keyId?: string }
) {
  return apiFetch<SshKeyTestResult>(`/api/v1/ssh-keys/test-server/${serverId}`, {
    method: "POST",
    body: options ? JSON.stringify(options) : undefined,
  });
}

// Auto-Update (Unattended-Upgrades)
export function fetchAutoUpdateStatus(serverId: number) {
  return apiFetch<AutoUpdateStatus>(`/api/v1/servers/${serverId}/auto-update`);
}

export function updateAutoUpdateStatus(serverId: number, input: AutoUpdateActionInput) {
  return apiFetch<{ success: boolean; message: string }>(`/api/v1/servers/${serverId}/auto-update`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}


// Alert Channels & Test Dispatcher
export function fetchServerAlertChannels(serverId: number) {
  return apiFetch<AlertChannelsInfo>(`/api/v1/servers/${serverId}/alert-channels`);
}

export function sendServerTestAlert(serverId: number) {
  return apiFetch<TestAlertResponse>(`/api/v1/servers/${serverId}/test-alert`, {
    method: "POST",
  });
}

// ─── Licencia Subscription & Entitlements ──────────────────────────────────
export const licenseKeys = {
  all: ["license"] as const,
  status: () => [...licenseKeys.all, "status"] as const,
};

export function fetchLicenseStatus() {
  return apiFetch<LicenseStatusResponse>("/api/v1/license");
}

export function activateLicense(data: ActivateLicenseRequest) {
  return apiFetch<LicenseStatusResponse>("/api/v1/license/activate", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export function deactivateLicense() {
  return apiFetch<LicenseStatusResponse>("/api/v1/license/deactivate", {
    method: "POST",
  });
}


// ─── Checkout & Billing History ─────────────────────────────────────────────
export const checkoutKeys = {
  all: ["checkout"] as const,
  orders: () => [...checkoutKeys.all, "orders"] as const,
  order: (id: string) => [...checkoutKeys.all, "order", id] as const,
};

export function fetchUserOrders() {
  return apiFetch<OrderListResponse>("/api/v1/checkout/orders");
}

export function fetchOrderById(id: string) {
  return apiFetch<{ order: OrderItem }>(`/api/v1/checkout/orders/${id}`);
}

// ─── T5-FM-TRANSFER ─────────────────────────────────────────────────────────
// One new hook by slice contract (see AGENT-BRIEF-T5-FM-TRANSFER Part 2): the
// transfer PLAN mutation. Everything transfer-specific else lives in
// lib/files-api.ts (fetchers/types) and components/files/transfer-dialog*.
import { useMutation } from "@tanstack/react-query";
import { fetchTransferCommands, type TransferPlan, type TransferRequestBody } from "./files-api";

/**
 * POST /files/roots/:ident/transfer-commands as a mutation: a plan is a
 * deliberate operator action (Generate button), not a page-load — caching it
 * would resurrect stale `requires[]`/path facts after inventory edits. The
 * returned `TransferPlan.commands[]` is in RUN ORDER (dry-run twins before
 * their executable twin); consumers must not re-sort.
 */
export function useTransferCommands() {
  return useMutation<TransferPlan, Error, { ident: string; body: TransferRequestBody }>({
    mutationFn: ({ ident, body }) => fetchTransferCommands(ident, body),
  });
}
