import { apiFetch } from "./api";
import type {
  AuthFeature,
  AuthPolicyView,
  CreateIdpConnectionInput,
  CreateIdpGroupMappingInput,
  CreateScimTokenInput,
  CreateScimTokenResult,
  GroupMappingPreview,
  IdpConnection,
  IdpGroupMapping,
  PasskeyView,
  ScimToken,
  UpdateAuthPolicyInput,
  UpdateIdpConnectionInput,
} from "@inv/shared";

/**
 * T4-AUTH admin client (Authentication page) + self-service passkey calls.
 * Types come from @inv/shared so a DTO drift on the API side is a build error
 * here, not a runtime undefined.
 */

export const authAdminKeys = {
  capabilities: ["auth-admin", "capabilities"] as const,
  policy: ["auth-admin", "policy"] as const,
  idps: ["auth-admin", "idps"] as const,
  mappings: (idpId: number) => ["auth-admin", "mappings", idpId] as const,
  approvals: ["auth-admin", "approvals"] as const,
  scimTokens: ["auth-admin", "scim-tokens"] as const,
  passkeys: ["me", "passkeys"] as const,
};

// ── licence capabilities ─────────────────────────────────────────────────────

export interface AuthCapabilitiesView {
  licensed: Record<AuthFeature, boolean>;
  tier: string;
}

export function fetchAuthCapabilities() {
  return apiFetch<AuthCapabilitiesView>("/api/v1/auth-admin/capabilities");
}

// ── policy ───────────────────────────────────────────────────────────────────

export function fetchAuthPolicy() {
  return apiFetch<AuthPolicyView>("/api/v1/auth-admin/policy");
}

export function updateAuthPolicy(input: UpdateAuthPolicyInput) {
  return apiFetch<AuthPolicyView>("/api/v1/auth-admin/policy", { method: "PATCH", body: JSON.stringify(input) });
}

// ── IdP connections ──────────────────────────────────────────────────────────

export function fetchIdps() {
  return apiFetch<IdpConnection[]>("/api/v1/auth-admin/idps");
}

export function createIdp(input: CreateIdpConnectionInput) {
  return apiFetch<IdpConnection>("/api/v1/auth-admin/idps", { method: "POST", body: JSON.stringify(input) });
}

export function updateIdp(id: number, input: UpdateIdpConnectionInput) {
  return apiFetch<IdpConnection>(`/api/v1/auth-admin/idps/${id}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteIdp(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/auth-admin/idps/${id}`, { method: "DELETE" });
}

export function testIdp(id: number) {
  return apiFetch<IdpConnection>(`/api/v1/auth-admin/idps/${id}/test`, { method: "POST" });
}

// ── group mappings ───────────────────────────────────────────────────────────

export function fetchMappings(idpId: number) {
  return apiFetch<IdpGroupMapping[]>(`/api/v1/auth-admin/idps/${idpId}/mappings`);
}

export function createMapping(input: CreateIdpGroupMappingInput) {
  return apiFetch<IdpGroupMapping>("/api/v1/auth-admin/mappings", { method: "POST", body: JSON.stringify(input) });
}

export function deleteMapping(id: number) {
  return apiFetch<{ ok: true }>(`/api/v1/auth-admin/mappings/${id}`, { method: "DELETE" });
}

export function previewMapping(input: { idpId: number; claimsJson: string }) {
  return apiFetch<GroupMappingPreview>("/api/v1/auth-admin/mappings/preview", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ── JIT approvals ────────────────────────────────────────────────────────────

export interface JitApprovalRow {
  id: number;
  userId: string;
  email: string;
  name: string;
  idpId: number;
  idpName: string;
  createdAt: string;
}

export function fetchApprovals() {
  return apiFetch<JitApprovalRow[]>("/api/v1/auth-admin/approvals");
}

export function resolveApproval(id: number, decision: "approve" | "reject") {
  return apiFetch<{ ok: boolean; email: string; decision: string }>(`/api/v1/auth-admin/approvals/${id}`, {
    method: "POST",
    body: JSON.stringify({ decision }),
  });
}

// ── SCIM tokens ──────────────────────────────────────────────────────────────

export function fetchScimTokens() {
  return apiFetch<ScimToken[]>("/api/v1/auth-admin/scim/tokens");
}

export function createScimToken(input: CreateScimTokenInput) {
  return apiFetch<CreateScimTokenResult>("/api/v1/auth-admin/scim/tokens", { method: "POST", body: JSON.stringify(input) });
}

export function revokeScimToken(id: number) {
  return apiFetch<ScimToken>(`/api/v1/auth-admin/scim/tokens/${id}`, { method: "DELETE" });
}

// ── passkeys (self-service; session-required endpoints) ──────────────────────

export function fetchMyPasskeys() {
  return apiFetch<PasskeyView[]>("/api/v1/passkeys");
}

export function deleteMyPasskey(id: string) {
  return apiFetch<{ ok: true }>(`/api/v1/passkeys/${id}`, { method: "DELETE" });
}

/**
 * Browser side of registration. The server owns rp/challenge (see
 * passkey.routes.ts); navigator.credentials' own checks (UV, origin binding
 * inside the signature) are the security here — this function is plumbing:
 * fetch options → WebAuthn ceremony → POST verify.
 */
export async function registerPasskey(name: string): Promise<PasskeyView> {
  const options = await apiFetch<{
    challenge: string;
    rp: { id: string; name: string };
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: PublicKeyCredentialParameters[];
    excludeCredentials: PublicKeyCredentialDescriptor[];
    authenticatorSelection: AuthenticatorSelectionCriteria;
    attestation: AttestationConveyancePreference;
    timeout: number;
  }>("/api/v1/passkeys/register/options", { method: "POST" });

  const ceremony = (await navigator.credentials.create({
    publicKey: {
      challenge: b64uDecode(options.challenge),
      rp: options.rp,
      user: {
        id: b64uDecode(options.user.id),
        name: options.user.name,
        displayName: options.user.displayName,
      },
      pubKeyCredParams: options.pubKeyCredParams,
      excludeCredentials: options.excludeCredentials,
      authenticatorSelection: options.authenticatorSelection,
      attestation: options.attestation,
      timeout: options.timeout,
    },
  })) as PublicKeyCredential | null;
  if (!ceremony) throw new Error("Passkey ceremony cancelled");
  const response = ceremony.response as AuthenticatorAttestationResponse;
  return apiFetch<PasskeyView>("/api/v1/passkeys/register/verify", {
    method: "POST",
    body: JSON.stringify({
      name,
      id: b64uEncode(ceremony.rawId),
      rawId: b64uEncode(ceremony.rawId),
      type: "public-key",
      response: {
        attestationObject: b64uEncode(response.attestationObject),
        clientDataJSON: b64uEncode(response.clientDataJSON),
      },
    }),
  });
}

/**
 * Passwordless sign-in from the login page (no session). Returns the one-time
 * token; `redeemOneTimeToken` turns it into a normal cookie session.
 */
export async function signInWithPasskey(email?: string, allowNames?: string[]): Promise<string> {
  const options = await apiFetch<{
    challenge: string;
    rpId?: string;
    allowCredentials: PublicKeyCredentialDescriptor[];
    userVerification: UserVerificationRequirement;
    timeout: number;
  }>("/api/v1/passkeys/authenticate/options", {
    method: "POST",
    body: JSON.stringify({ email: email || undefined, names: allowNames?.length ? allowNames : undefined }),
  });

  const ceremony = (await navigator.credentials.get({
    publicKey: {
      challenge: b64uDecode(options.challenge),
      allowCredentials: options.allowCredentials,
      userVerification: options.userVerification,
      timeout: options.timeout,
      ...(options.rpId ? { rpId: options.rpId } : {}),
    },
  })) as PublicKeyCredential | null;
  if (!ceremony) throw new Error("Passkey ceremony cancelled");
  const response = ceremony.response as AuthenticatorAssertionResponse;
  const result = await apiFetch<{ ott: string }>("/api/v1/passkeys/authenticate/verify", {
    method: "POST",
    body: JSON.stringify({
      id: b64uEncode(ceremony.rawId),
      rawId: b64uEncode(ceremony.rawId),
      type: "public-key",
      response: {
        authenticatorData: b64uEncode(response.authenticatorData),
        clientDataJSON: b64uEncode(response.clientDataJSON),
        signature: b64uEncode(response.signature),
        userHandle: response.userHandle ? b64uEncode(response.userHandle) : null,
      },
    }),
  });
  await redeemOneTimeToken(result.ott);
  return result.ott;
}

/**
 * Redeems an SSO/passkey one-time token for a cookie session via better-auth's
 * own endpoint (the ONLY place session cookies are written — hand-copying the
 * cookie here would fight the framework and its CSRF checks).
 */
export async function redeemOneTimeToken(token: string): Promise<void> {
  const res = await fetch("/api/auth/one-time-token/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error("Sign-in handoff failed; start again");
}

// ── base64url plumbing (ArrayBuffer <-> base64url, no padding) ───────────────

export function b64uEncode(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
