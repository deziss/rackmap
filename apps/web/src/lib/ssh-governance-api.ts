import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "./api";
import { fetchMe, systemKeys } from "./queries";

/**
 * Client for the SSH governance APIs: the certificate authority
 * (`/api/v1/ssh-ca`), recorded sessions (`/api/v1/ssh-sessions`) and the command
 * filter policy (`/api/v1/ssh-command-filter`).
 *
 * The types here mirror the API DTOs by hand (the API owns them in
 * apps/api/src/services/*). They are `type`-only imports of local interfaces on
 * purpose: the API does not export them to the browser bundle, so copying the
 * public projection is the narrowest honest surface.
 */

// ── SSH CA ──────────────────────────────────────────────────────────────────

export interface SshCaDto {
  id: number;
  caId: string;
  keyType: string;
  bitSize: number | null;
  fingerprint: string;
  publicKey: string;
  comment: string;
  status: string;
  ttlMinutes: number;
  extensions: string[];
  requireSourceIp: boolean;
  requireKeyVerification: boolean;
  certificateCount: number;
  openSshVersion: string | null;
  createdAt: string;
  retiredAt: string | null;
}

/** `GET /api/v1/ssh-ca` — status plus the host-side opt-in snippet. */
export interface CaStatusResponse {
  configured: boolean;
  active: SshCaDto | null;
  retired: SshCaDto[];
  signingEnabledByEnv: boolean;
  sshKeygenAvailable: boolean;
  openSshVersion: string | null;
  signingReady: boolean;
  signingBlockedReason: string | null;
  trustedUserCaKeys: string | null;
}

export interface CaKeyBody {
  keyType?: "ed25519" | "rsa" | "ecdsa";
  comment?: string;
  ttlMinutes?: number;
}

export interface CaPolicyBody {
  ttlMinutes?: number;
  extensions?: string[];
  requireSourceIp?: boolean;
  requireKeyVerification?: boolean;
}

export interface SelfTestResult {
  ok: boolean;
  detail: string;
}

export interface UserPublicKeyDto {
  id: number;
  label: string | null;
  keyType: string;
  fingerprint: string;
  publicKey: string;
  status: string;
  verifiedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  certificatesIssued: number;
}

/** `POST /me/challenge` — step 1 of proving you hold the private half. */
export interface ChallengeDto {
  challenge: string;
  command: string;
  fingerprint: string;
  expiresInSeconds: number;
}

export interface CertificateDto {
  id: number;
  userId: string | null;
  userEmail: string | null;
  serverId: number | null;
  serverName: string | null;
  principals: string[];
  keyId: string;
  keyFingerprint: string;
  serial: string;
  validFrom: string;
  validTo: string;
  ttlMinutes: number;
  extensions: string[];
  status: string;
  expired: boolean;
  authBasis: string | null;
  ip: string | null;
  createdAt: string;
}

export interface CertificateListParams {
  serverId?: number;
  mine?: boolean;
  includeExpired?: boolean;
  take?: number;
  cursor?: number;
}

// ── Recorded sessions ───────────────────────────────────────────────────────

export interface SessionDto {
  id: number;
  slug: string;
  serverId: number | null;
  hostname: string | null;
  targetHost: string | null;
  targetUser: string | null;
  actorId: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  serverUsername: string | null;
  authBasis: string | null;
  accessRequestId: number | null;
  status: string;
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  endReason: string | null;
  ip: string | null;
  width: number;
  height: number;
  commandCount: number;
  blockedCount: number;
  inputBytes: number;
  outputBytes: number;
  sizeBytes: number | null;
  hasRecording: boolean;
}

/** `SessionDetail` from the API: the row plus the captured command transcript. */
export interface SessionDetail extends SessionDto {
  commands: {
    offsetSec: number;
    line: string;
    action: string;
    ruleAction: string | null;
    matchedRuleIds: string[];
  }[];
  transcript: string;
  transcriptTruncated: boolean;
  events: number;
}

export interface CommandHit {
  sessionId: number;
  sessionSlug: string;
  startedAt: string;
  actorEmail: string | null;
  hostname: string | null;
  targetUser: string | null;
  authBasis: string;
  offsetSec: number;
  line: string;
  action: string;
}

export interface SessionListParams {
  serverId?: number;
  userId?: string;
  authBasis?: string;
  status?: string;
  take?: number;
  cursor?: number;
}

export interface SessionSearchParams {
  q?: string;
  serverId?: number;
  userId?: string;
  action?: "allow" | "block" | "bypass";
  take?: number;
}

/**
 * Note: the list route has no date-range parameter and no "blocked only" flag —
 * the service supports `since`/`until` but the route does not expose them, so the
 * UI filters those client-side rather than pretending the API did it.
 */
export interface SessionListResponse {
  items: SessionDto[];
  nextCursor: number | null;
  retentionDays: number;
}

export interface SearchResult {
  items: CommandHit[];
  total: number;
}

/** `GET /:id/events` — the .cast parsed server-side, for the in-app player. */
export interface CastHeaderDto {
  version: number;
  width: number;
  height: number;
  stdout?: number;
  stdin?: number;
  title?: string;
  env?: Record<string, string>;
}

export interface CastEventDto {
  at: number;
  type: string;
  data: string;
}

export interface CastEventsResponse {
  header: CastHeaderDto | null;
  events: CastEventDto[];
  truncated?: boolean;
  missing: boolean;
  error?: string;
  session: SessionDetail;
}

// ── Command filter ──────────────────────────────────────────────────────────

export interface RuleDto {
  id: number;
  pattern: string;
  kind: "fixed" | "regex";
  action: "block" | "bypass";
  enabled: boolean;
  adminOnly: boolean;
  description: string | null;
  builtinKey: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * `GET /api/v1/ssh-command-filter` — `disclaimer` is the API's own wording about
 * what filtering does and does not do. The UI shows this string verbatim and must
 * never substitute a shorter, stronger-sounding one.
 */
export interface RuleListResponse {
  items: RuleDto[];
  disclaimer: string;
  bypassHint: string;
  enabledByEnv: boolean;
  denyCount: number;
  bypassCount: number;
}

// ── Query keys ──────────────────────────────────────────────────────────────

export const sshCaKeys = {
  all: ["ssh-ca"] as const,
  status: ["ssh-ca", "status"] as const,
  myKeys: ["ssh-ca", "me"] as const,
  certificates: (params: CertificateListParams) => ["ssh-ca", "certificates", params] as const,
};

export const sshSessionKeys = {
  all: ["ssh-sessions"] as const,
  list: (params: SessionListParams) => ["ssh-sessions", "list", params] as const,
  detail: (id: number) => ["ssh-sessions", id] as const,
  events: (id: number) => ["ssh-sessions", id, "events"] as const,
  search: (params: SessionSearchParams) => ["ssh-sessions", "search", params] as const,
};

export const commandFilterKeys = {
  all: ["command-filter"] as const,
  rules: ["command-filter", "rules"] as const,
};

// ── SSH CA calls ────────────────────────────────────────────────────────────

function qs(params: object): string {
  const q = new URLSearchParams();
  // `object` rather than an index-signature record so the named param interfaces
  // (SessionListParams, …) can be passed without a cast; the values are still
  // narrowed to what a query string can hold.
  for (const [k, v] of Object.entries(params) as [string, string | number | boolean | undefined][]) {
    if (v === undefined || v === "" || v === false) continue;
    q.set(k, String(v));
  }
  return q.toString();
}

export function fetchCaStatus() {
  return apiFetch<CaStatusResponse>("/api/v1/ssh-ca");
}

export function initCa(body: CaKeyBody) {
  return apiFetch<{ ca: SshCaDto }>("/api/v1/ssh-ca", { method: "POST", body: JSON.stringify(body) });
}

export function rotateCa(body: CaKeyBody) {
  return apiFetch<{ retired: SshCaDto; active: SshCaDto }>("/api/v1/ssh-ca/rotate", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function retireCa(id: number) {
  return apiFetch<{ ca: SshCaDto }>(`/api/v1/ssh-ca/${id}/retire`, { method: "POST", body: "{}" });
}

export function selfTestCa(id: number) {
  // The route answers 503 when the self-test fails, so the failure IS the answer:
  // surface the response body instead of letting apiFetch throw it away.
  return fetch(`/api/v1/ssh-ca/${id}/selftest`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  }).then(async (res) => {
    const body = (await res.json().catch(() => null)) as Partial<SelfTestResult> | { error?: { message?: string } } | null;
    if (body && "ok" in body && typeof body.ok === "boolean") return body as SelfTestResult;
    const message = body && "error" in body ? body.error?.message : null;
    return { ok: false, detail: message ?? `Self-test request failed (HTTP ${res.status}).` } satisfies SelfTestResult;
  });
}

export function updateCaPolicy(id: number, body: CaPolicyBody) {
  return apiFetch<{ ca: SshCaDto }>(`/api/v1/ssh-ca/${id}/policy`, { method: "PUT", body: JSON.stringify(body) });
}

export function fetchMySshKeys() {
  return apiFetch<{ items: UserPublicKeyDto[] }>("/api/v1/ssh-ca/me");
}

export function addMySshKey(body: { publicKey: string; label?: string }) {
  return apiFetch<{ key: UserPublicKeyDto | null }>("/api/v1/ssh-ca/me", { method: "POST", body: JSON.stringify(body) });
}

export function revokeMySshKey(id: number) {
  return apiFetch<{ key: UserPublicKeyDto }>(`/api/v1/ssh-ca/me/${id}`, { method: "DELETE" });
}

export function createKeyChallenge(body: { publicKey: string }) {
  return apiFetch<ChallengeDto>("/api/v1/ssh-ca/me/challenge", { method: "POST", body: JSON.stringify(body) });
}

export function submitKeyProof(body: { publicKey: string; signature: string; identity?: string }) {
  return apiFetch<{ key: UserPublicKeyDto }>("/api/v1/ssh-ca/me/verify", { method: "POST", body: JSON.stringify(body) });
}

export function fetchCertificates(params: CertificateListParams = {}) {
  const q = qs(params);
  return apiFetch<{ items: CertificateDto[]; nextCursor: number | null }>(
    `/api/v1/ssh-ca/certificates${q ? `?${q}` : ""}`,
  );
}

// ── Session calls ───────────────────────────────────────────────────────────

export function fetchSessions(params: SessionListParams = {}) {
  const q = qs(params);
  return apiFetch<SessionListResponse>(`/api/v1/ssh-sessions${q ? `?${q}` : ""}`);
}

export function fetchSessionSearch(params: SessionSearchParams) {
  const q = qs(params);
  return apiFetch<SearchResult>(`/api/v1/ssh-sessions/search${q ? `?${q}` : ""}`);
}

export function fetchSessionDetail(id: number) {
  return apiFetch<SessionDetail>(`/api/v1/ssh-sessions/${id}`);
}

export function fetchSessionEvents(id: number) {
  return apiFetch<CastEventsResponse>(`/api/v1/ssh-sessions/${id}/events`);
}

/**
 * The raw asciicast text, exactly as `GET /:id/cast` returns it.
 *
 * `apiFetch` JSON-parses, and a `.cast` is JSON *lines*, so the player reads the
 * body itself and does the parsing. Requires `sshSession.download` — the same
 * gate the Download button uses, so replay and download are never two different
 * levels of access to the same bytes.
 */
export async function fetchCastText(sessionId: number, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`/api/v1/ssh-sessions/${sessionId}/cast`, {
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body?.error?.message) message = body.error.message;
    } catch {
      /* not JSON — the status text is all we have */
    }
    throw new Error(message);
  }
  return res.text();
}

export function purgeSession(id: number) {
  return apiFetch<{ deleted: boolean; bytesFreed: number }>(`/api/v1/ssh-sessions/${id}`, { method: "DELETE" });
}

// ── Command filter calls ────────────────────────────────────────────────────

export function fetchFilterRules() {
  return apiFetch<RuleListResponse>("/api/v1/ssh-command-filter");
}

// ── Permissions ─────────────────────────────────────────────────────────────

/**
 * Gating for both pages, from the same `/api/v1/me` `can` map every other page
 * uses. Mirrors `useAccessGrantPermissions` / `usePatchPermissions`.
 */
export function useSshGovernancePermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  const caRead = !!can["sshCa.read"];
  const caManage = !!can["sshCa.manage"];
  const sessionRead = !!can["sshSession.read"];
  return {
    loaded: !!me,
    caRead,
    /** Creating / rotating / retiring the CA key and editing its policy: admin only. */
    caManage: caRead && caManage,
    caSign: !!can["sshCa.sign"],
    myKeys: !!can["sshCredential.manage"],
    sessionRead,
    sessionSearch: !!can["sshSession.search"],
    sessionDownload: !!can["sshSession.download"],
    /** Delete one recording; also the flag that widens a list to everyone's rows. */
    sessionManage: sessionRead && !!can["sshSession.manage"],
    /**
     * Holds `sshSession.purge`. It widens the same lists as `sessionManage` (see
     * `scopeOf` in the route) but there is no purge/retention endpoint to call, so
     * the recordings page shows it as scope, never as a button.
     */
    sessionPurge: sessionRead && !!can["sshSession.purge"],
    filterRead: !!can["commandFilter.read"],
  };
}
