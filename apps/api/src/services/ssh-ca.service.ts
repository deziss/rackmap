import { randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  assertOpenSshPublicKey,
  certificateSignedByCa,
  fingerprintOfPublicKey,
  formatSshTime,
  generateCaKeyPair,
  openSshVersion,
  signUserCertificate,
  sshKeygenPresent,
  verifyChallenge,
  verifyUserCertificate,
  type CaKeyType,
  type ParsedCertificate,
} from "../lib/ssh-keygen.js";
import { decryptPasswordWithVault, encryptPasswordWithVault } from "./vault.service.js";
import type { AuditCtx } from "../lib/audit.js";
import { writeAudit } from "../lib/audit.js";
import { can } from "../lib/permissions.js";
import type { AuditAction, AuditCategory } from "@inv/shared";

/**
 * The OpenSSH user certificate authority.
 *
 * What this replaces: RackMap's original answer to "how does an operator get on
 * a box" was to store an SSH private key or a password and hand it out after an
 * approval. That is the loudest objection on the roadmap — a stolen RackMap
 * database is a permanent, reusable set of credentials for the whole fleet, and
 * revoking one means changing it everywhere it was ever used. Teleport,
 * JumpServer and Warpgate all answer with short-lived certificates minted per
 * approval, which is strictly stronger: nothing long-lived exists to steal, and
 * "revocation" is the certificate simply expiring.
 *
 * So: RackMap holds a CA private key. A user registers their OWN public key and
 * proves they hold the private half. Once — and only once — an approval exists,
 * RackMap signs a certificate whose principals and lifetime are bound to that
 * approval. Hosts opt in by putting the CA public key in `TrustedUserCAKeys`.
 *
 * Two properties this module exists to keep:
 *
 *  - **Agentless.** Signing happens entirely here. Nothing is installed on, or
 *    opened toward, a target host: no agent, no port, no package. The only
 *    change on a target is one authorized_keys-style line the operator pastes
 *    themselves, and removing it is instant revocation of every certificate.
 *
 *  - **No signing without an approval.** Every path into `signUserCertificate`
 *    goes through `resolveApproval`, which returns null unless a currently valid
 *    approval exists for *this user, this server, this target principal*. An
 *    unapproved certificate is the one outcome this feature must never produce,
 *    so the check is in the service rather than in the routes, and a refusal is
 *    audited too (`ssh_cert.attempt_denied`) — a stream of refusals is itself
 *    evidence.
 *
 * The CA private key is stored envelope-encrypted, exactly like a server
 * password: `encryptPasswordWithVault`. That means it rides on the same
 * guarantees operators already rely on (vault DEK when unlocked, system session
 * when VAULT_PASSPHRASE is set, APP_ENCRYPTION_KEY otherwise), and there is no
 * second, weaker secrets store to reason about. It is deliberately NOT available
 * as an env var: a CA key in a flat env file, a CI log, or a `docker inspect`
 * output is a fleet-wide credential. The consequence, stated plainly in
 * docs/CONFIGURATION.md, is that signing requires the vault-equivalent key to be
 * configured.
 */

export const CA_STATUS = { active: "active", retired: "retired" } as const;
export type CaStatus = (typeof CA_STATUS)[keyof typeof CA_STATUS];

/** The namespace `ssh-keygen -Y sign/verify` is given for key-ownership proofs. */
export const CHALLENGE_NAMESPACE = "rackmap-sshca-challenge";
const CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_CHALLENGES_PER_USER = 20;

// The pending challenge + its expiry live in process memory: they are single-use,
// ten-minute nonces, and persisting them would only create a replay window
// surviving a restart. The cost is that a challenge issued just before a restart
// has to be re-requested, which is the correct behaviour for a nonce.
const pendingChallenges = new Map<string, PendingChallenge>();

interface PendingChallenge {
  publicKey: string;
  fingerprint: string;
  challenge: string;
  expiresAt: number;
}

export class SshCaError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 423 | 429 | 500 | 503 = 400,
    readonly code = "ssh_ca_error",
  ) {
    super(message);
    this.name = "SshCaError";
  }
}

export interface CaActor {
  id: string;
  role: string;
  email?: string | null;
}

export interface BeginVerificationResult {
  challenge: string;
  command: string;
  fingerprint: string;
  expiresInSeconds: number;
}

export interface CaIssueCtx {
  actor: CaActor;
  audit: AuditCtx;
  /** Vault session token of the caller, for envelope decryption. */
  sessionToken?: string;
  /** Source IP, used for the optional `source-address` certificate option. */
  ip?: string | null;
}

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

/** Shape of SshCaKey rows; declared once because the private column must be excluded every single time. */
type CaRow = {
  id: number;
  keyType: string;
  bitSize: number | null;
  fingerprint: string;
  publicKey: string;
  caId: string;
  comment: string;
  status: string;
  nextSerial: bigint;
  ttlMinutes: number;
  extensionsJson: string;
  requireSourceIp: boolean;
  requireKeyVerification: boolean;
  rotatedAt: Date | null;
  createdAt: Date;
  retiredAt: Date | null;
};

const CA_PUBLIC_FIELDS = {
  id: true,
  keyType: true,
  bitSize: true,
  fingerprint: true,
  publicKey: true,
  caId: true,
  comment: true,
  status: true,
  nextSerial: true,
  ttlMinutes: true,
  extensionsJson: true,
  requireSourceIp: true,
  requireKeyVerification: true,
  rotatedAt: true,
  createdAt: true,
  retiredAt: true,
} as const;

function parseExtensions(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The CA row, WITHOUT the encrypted private key.
 *
 * Private key material is loaded by exactly one function in this file
 * (`loadCaPrivateKey`), and every other consumer of a CA row uses this select, so
 * "the CA key never reaches a route response or an audit entry" is a structural
 * property rather than a habit.
 */
export async function findCaById(id: number): Promise<CaRow | null> {
  return prisma.sshCaKey.findUnique({ where: { id }, select: CA_PUBLIC_FIELDS });
}

export async function findActiveCa(): Promise<CaRow | null> {
  return prisma.sshCaKey.findFirst({
    where: { status: CA_STATUS.active },
    orderBy: { id: "desc" },
    select: CA_PUBLIC_FIELDS,
  });
}

export function toCaDto(row: CaRow, certificateCount = 0): SshCaDto {
  return {
    id: row.id,
    caId: row.caId,
    keyType: row.keyType,
    bitSize: row.bitSize,
    fingerprint: row.fingerprint,
    publicKey: row.publicKey,
    comment: row.comment,
    status: row.status,
    ttlMinutes: row.ttlMinutes,
    extensions: parseExtensions(row.extensionsJson),
    requireSourceIp: row.requireSourceIp,
    requireKeyVerification: row.requireKeyVerification,
    certificateCount,
    openSshVersion: openSshVersion(),
    createdAt: row.createdAt.toISOString(),
    retiredAt: row.retiredAt?.toISOString() ?? null,
  };
}

/** `sshCa.*` audit rows share one category and one entity name. */
function caAudit(
  ctx: AuditCtx,
  action: AuditAction,
  entityId: string | number | null,
  after: Record<string, unknown> | null = null,
  before: Record<string, unknown> | null = null,
) {
  return writeAudit({
    ctx,
    category: "security" as AuditCategory,
    action,
    entity: "SshCaKey",
    entityId: entityId === null ? undefined : String(entityId),
    before,
    after,
  });
}

// ── CA lifecycle ────────────────────────────────────────────────────────────

export interface InitCaInput {
  keyType?: CaKeyType;
  comment?: string;
  ttlMinutes?: number;
}

/**
 * Create the CA. Refuses if one is already active — silently replacing the
 * signing key would leave every previously issued certificate unverifiable
 * against the key operators put in TrustedUserCAKeys, which reads as "the CA
 * broke" rather than "someone rotated it". Rotation is a separate, explicit call.
 */
export async function initCa(ctx: CaIssueCtx, input: InitCaInput = {}): Promise<SshCaDto> {
  const existing = await findActiveCa();
  if (existing) {
    throw new SshCaError(`An active CA already exists (${existing.fingerprint}). Use rotate instead.`, 409, "ca_exists");
  }
  const generated = await generateCaKeyPair({
    keyType: input.keyType ?? "ed25519",
    comment: input.comment ?? "rackmap-ca",
  });
  const ttlMinutes = input.ttlMinutes ?? env.SSH_CA_DEFAULT_TTL_MINUTES;

  // Envelope-encrypt before anything is written, so a vault that cannot encrypt
  // (no APP_ENCRYPTION_KEY, no unlock) fails here rather than stranding a
  // plaintext key we would then have to delete.
  const privateKeyEnc = encryptPasswordWithVault(generated.privateKeyPem, ctx.sessionToken);

  const created = await prisma.sshCaKey.create({
    data: {
      keyType: generated.keyType,
      bitSize: generated.bitSize,
      fingerprint: generated.fingerprint,
      publicKey: generated.publicKey,
      privateKeyEnc,
      caId: "rackmap-ca:pending",
      comment: generated.publicKey.split(/\s+/)[2] ?? "rackmap-ca",
      ttlMinutes,
      createdById: ctx.actor.id,
    },
  });
  // caId embeds the row id so a line in a host's auth log ("Key ID:
  // rackmap-ca:3/…") identifies the exact CA that signed.
  const caId = `rackmap-ca:${created.id}`;
  const row = await prisma.sshCaKey.update({
    where: { id: created.id },
    data: { caId },
    select: CA_PUBLIC_FIELDS,
  });

  await caAudit(ctx.audit, "ssh_ca.init", row.id, {
    fingerprint: row.fingerprint,
    keyType: row.keyType,
    bitSize: row.bitSize,
    caId,
    ttlMinutes: row.ttlMinutes,
  });
  return toCaDto(row);
}

/**
 * Rotate: generate a new CA, retire the old one, keep both rows.
 *
 * The retired row stays because its *public* key is still in TrustedUserCAKeys on
 * hosts that have not been updated yet, and certificates issued by it are still
 * inside their validity window for up to one TTL. Deleting the row would make
 * those connections unexplainable. `rotateCa` therefore never deletes anything;
 * retiring explicitly does not either.
 */
export async function rotateCa(ctx: CaIssueCtx, input: InitCaInput = {}): Promise<{ retired: SshCaDto; active: SshCaDto }> {
  const old = await findActiveCa();
  if (!old) throw new SshCaError("There is no active CA to rotate.", 404, "ca_not_found");
  if (!sshKeygenPresent()) throw new SshCaError("ssh-keygen is unavailable on this host.", 503, "ssh_keygen_missing");

  const generated = await generateCaKeyPair({
    keyType: input.keyType ?? (old.keyType === "ssh-rsa" ? "rsa" : old.keyType === "ecdsa-sha2-nistp256" ? "ecdsa" : "ed25519"),
    comment: input.comment ?? old.comment,
  });
  const privateKeyEnc = encryptPasswordWithVault(generated.privateKeyPem, ctx.sessionToken);
  const now = new Date();

  const created = await prisma.sshCaKey.create({
    data: {
      keyType: generated.keyType,
      bitSize: generated.bitSize,
      fingerprint: generated.fingerprint,
      publicKey: generated.publicKey,
      privateKeyEnc,
      caId: "rackmap-ca:pending",
      comment: generated.publicKey.split(/\s+/)[2] ?? "rackmap-ca",
      ttlMinutes: input.ttlMinutes ?? old.ttlMinutes,
      extensionsJson: old.extensionsJson,
      requireSourceIp: old.requireSourceIp,
      requireKeyVerification: old.requireKeyVerification,
      createdById: ctx.actor.id,
    },
  });
  const caId = `rackmap-ca:${created.id}`;
  const [activeRow, retiredRow] = await prisma.$transaction([
    prisma.sshCaKey.update({ where: { id: created.id }, data: { caId }, select: CA_PUBLIC_FIELDS }),
    prisma.sshCaKey.update({
      where: { id: old.id },
      // RotatedAt on the retired row records when it stopped signing; retiredAt
      // is what the UI shows as "this key is no longer in use for new certs".
      data: { status: CA_STATUS.retired, retiredAt: now, retiredById: ctx.actor.id, rotatedAt: now },
      select: CA_PUBLIC_FIELDS,
    }),
  ]);

  await caAudit(ctx.audit, "ssh_ca.rotate", activeRow.id, {
    newFingerprint: activeRow.fingerprint,
    retiredFingerprint: retiredRow.fingerprint,
    caId,
    inheritedPolicy: true,
  });
  return { retired: toCaDto(retiredRow), active: toCaDto(activeRow) };
}

/** Retire a CA without replacing it. Certificates already issued keep running out on their own. */
export async function retireCa(ctx: CaIssueCtx, id: number): Promise<SshCaDto> {
  const ca = await findCaById(id);
  if (!ca) throw new SshCaError("CA not found.", 404, "ca_not_found");
  if (ca.status === CA_STATUS.retired) throw new SshCaError("That CA is already retired.", 409, "ca_already_retired");

  const row = await prisma.sshCaKey.update({
    where: { id },
    data: { status: CA_STATUS.retired, retiredAt: new Date(), retiredById: ctx.actor.id },
    select: CA_PUBLIC_FIELDS,
  });
  await caAudit(ctx.audit, "ssh_ca.retire", id, {
    fingerprint: row.fingerprint,
    note: "Existing certificates remain valid on hosts that still trust this CA until they expire.",
  });
  return toCaDto(row);
}

export interface CaPolicyInput {
  ttlMinutes?: number;
  extensions?: string[];
  requireSourceIp?: boolean;
  requireKeyVerification?: boolean;
}

/**
 * Edit the signing policy without touching the key.
 *
 * `requireSourceIp` binds each certificate to the exact /32 (v4) or /128 (v6)
 * address of the caller that requested it. That closes a real hole — a stolen
 * certificate is useless from any other machine — and it costs nothing when the
 * operator does not sit behind a NAT pool. The CIDR is derived from the
 * already-validated client IP, never from a request body.
 */
export async function updateCaPolicy(ctx: CaIssueCtx, id: number, input: CaPolicyInput): Promise<SshCaDto> {
  const ca = await findCaById(id);
  if (!ca) throw new SshCaError("CA not found.", 404, "ca_not_found");

  const extensions = input.extensions ? [...new Set(input.extensions)] : undefined;
  if (extensions?.includes("permit-user-rc")) {
    throw new SshCaError("permit-user-rc cannot be enabled: it lets a target host run code on the operator's machine.", 400);
  }
  const row = await prisma.sshCaKey.update({
    where: { id },
    data: {
      ...(input.ttlMinutes !== undefined ? { ttlMinutes: input.ttlMinutes } : {}),
      ...(extensions ? { extensionsJson: JSON.stringify(extensions) } : {}),
      ...(input.requireSourceIp !== undefined ? { requireSourceIp: input.requireSourceIp } : {}),
      ...(input.requireKeyVerification !== undefined ? { requireKeyVerification: input.requireKeyVerification } : {}),
    },
    select: CA_PUBLIC_FIELDS,
  });
  await caAudit(ctx.audit, "ssh_ca.update", id, {
    ttlMinutes: row.ttlMinutes,
    extensions: parseExtensions(row.extensionsJson),
    requireSourceIp: row.requireSourceIp,
    requireKeyVerification: row.requireKeyVerification,
  });
  return toCaDto(row);
}

export interface CaStatusDto {
  configured: boolean;
  active: SshCaDto | null;
  retired: SshCaDto[];
  signingEnabledByEnv: boolean;
  sshKeygenAvailable: boolean;
  openSshVersion: string | null;
  /** True when the stored CA key can currently be opened (vault/APP_ENCRYPTION_KEY OK). */
  signingReady: boolean;
  /** Why signing is not ready, when it is not. */
  signingBlockedReason: string | null;
}

/** Diagnostics for the CA page, so "why can't I sign?" has an in-product answer. */
export async function getCaStatus(opts: { sessionToken?: string } = {}): Promise<CaStatusDto> {
  const rows = await prisma.sshCaKey.findMany({
    orderBy: { id: "desc" },
    select: { ...CA_PUBLIC_FIELDS, certificates: { select: { id: true } } },
  });
  const withCounts = rows.map((r) => toCaDto(r, r.certificates.length));
  const active = withCounts.find((r) => r.status === CA_STATUS.active) ?? null;

  let signingReady = false;
  let signingBlockedReason: string | null = null;
  if (!sshKeygenPresent()) {
    signingBlockedReason = "ssh-keygen is not installed in this container.";
  } else if (!env.SSH_CA_ENABLED) {
    signingBlockedReason = "SSH_CA_ENABLED is false.";
  } else if (active) {
    try {
      signingReady = (await loadCaPrivateKey(active.id, opts.sessionToken)) !== null;
      if (!signingReady) signingBlockedReason = "The stored CA key could not be decrypted with the current encryption key.";
    } catch (err) {
      signingBlockedReason = err instanceof Error ? err.message : "The stored CA key could not be decrypted.";
    }
  } else {
    signingBlockedReason = "No CA has been created yet.";
  }

  return {
    configured: rows.length > 0,
    active,
    retired: withCounts.filter((r) => r.status === CA_STATUS.retired),
    signingEnabledByEnv: env.SSH_CA_ENABLED,
    sshKeygenAvailable: sshKeygenPresent(),
    openSshVersion: openSshVersion(),
    signingReady,
    signingBlockedReason,
  };
}

/**
 * The ONLY reader of the encrypted CA private key.
 *
 * Returns null when the envelope says "no key" and throws when a vault is locked
 * (the message from `decryptPasswordWithVault` already names the remedy). The
 * returned PEM is handed straight to `signUserCertificate`, which writes it into
 * a 0600 file inside a 0700 directory outside the checkout and deletes both in a
 * `finally` — so the plaintext exists on disk only for the length of one
 * ssh-keygen call, and never in an argv, a log line, or a response body.
 */
export async function loadCaPrivateKey(caId: number, sessionToken?: string): Promise<string | null> {
  const row = await prisma.sshCaKey.findUnique({ where: { id: caId }, select: { privateKeyEnc: true } });
  if (!row?.privateKeyEnc) return null;
  return decryptPasswordWithVault(row.privateKeyEnc, sessionToken);
}

/** Round-trip self-test: sign a throwaway key and read the cert back. */
export async function selfTestCa(caId: number, sessionToken?: string): Promise<{ ok: boolean; detail: string }> {
  const ca = await findCaById(caId);
  if (!ca) return { ok: false, detail: "CA not found." };
  const keyPem = await loadCaPrivateKey(caId, sessionToken);
  if (!keyPem) return { ok: false, detail: "Stored CA private key could not be read." };
  try {
    const probe = await generateCaKeyPair({ keyType: "ed25519", comment: "rackmap-selftest" });
    const now = new Date();
    const { certificate } = await signUserCertificate({
      caPrivateKeyPem: keyPem,
      userPublicKey: probe.publicKey,
      principals: ["rackmap-selftest"],
      keyId: `${ca.caId} selftest`,
      serial: 0n,
      validFrom: new Date(now.getTime() - 60_000),
      validTo: new Date(now.getTime() + 5 * 60_000),
      extensions: ["permit-pty"],
    });
    const parsed = await verifyUserCertificate(certificate);
    if (!certificateSignedByCa(parsed, ca.publicKey)) {
      return { ok: false, detail: "Certificate verified, but not against this CA's public key." };
    }
    const ttl = parsed.validTo && parsed.validFrom ? Math.round((parsed.validTo.getTime() - parsed.validFrom.getTime()) / 60_000) : -1;
    if (ttl < 4 || ttl > 6) return { ok: false, detail: `Validity window came back as ${ttl} minutes, expected 5.` };
    return { ok: true, detail: `Signed and re-read a throwaway certificate (validity ${ttl}m, principals ${parsed.principals.join(", ")}).` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

// ── approval gate ───────────────────────────────────────────────────────────

export interface Approval {
  /** "request:N" | "grant:N" | "role:admin" — what a certificate records as its authority. */
  basis: string;
  requestId: number | null;
  /** Max certificate lifetime this approval allows, in minutes. */
  maxTtlMinutes: number;
  /** Principals the approval itself dictates, when it dictates any. */
  principals: string[] | null;
  serverId: number | null;
  expiresAt: Date | null;
}

/**
 * THE gate. Returns the approval that authorises this user to hold an SSH
 * credential for this server right now, or null.
 *
 * The rules are copied deliberately and exactly from `evaluateAuthorization` in
 * ws/ssh.ws.ts — the code that already decides who may hold a root terminal —
 * so the CA can never be *more* permissive than the terminal. Two differences,
 * both in the stricter direction, and both deliberate:
 *
 *  - An admin gets `role:admin` (same as the terminal), but the certificate is
 *    still short-lived. Being an admin of RackMap is not a permanent SSH
 *    credential for every box; it is a reason to mint one for eight hours.
 *
 *  - No approval, no certificate — full stop. There is no argument, flag, or
 *    config value anywhere in this file that produces a signature without one of
 *    the branches below returning non-null. That single property is what an
 *    auditor should look for, and what the tests attack.
 */
export async function resolveApproval(
  actor: CaActor,
  serverId: number,
): Promise<Approval | null> {
  const server = await prisma.server.findUnique({ where: { id: serverId }, select: { id: true, username: true } });
  if (!server) return null;

  // A still-valid approval the holder could already use to open the terminal.
  const request = await prisma.accessRequest.findFirst({
    where: {
      requesterId: actor.id,
      serverId,
      type: "ssh",
      status: "approved",
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: [{ expiresAt: "desc" }, { id: "desc" }],
  });
  if (request) {
    return {
      basis: `request:${request.id}`,
      requestId: request.id,
      maxTtlMinutes: request.maxTtlMinutes ?? requestTtlCeiling(request.expiresAt),
      principals: parsePrincipalList(request.principals),
      serverId: server.id,
      expiresAt: request.expiresAt,
    };
  }

  // A temporary access grant for a *specific* target account is an approval too,
  // and the stronger kind: it names the username and the expiry. It has an
  // AccessRequest row written by us at grant time (source/sourceId), so the audit
  // trail points at a real object rather than a synthetic claim.
  const now = new Date();
  const grants = await prisma.accessGrant.findMany({
    where: { serverId, status: "active", kind: "ssh_key", expiresAt: { gt: now } },
    orderBy: { expiresAt: "asc" },
  });
  for (const grant of grants) {
    if (grant.createdById !== actor.id) continue;
    const minutes = Math.floor((grant.expiresAt.getTime() - now.getTime()) / 60_000);
    if (minutes < 1) continue;
    return {
      basis: `grant:${grant.id}`,
      requestId: null,
      maxTtlMinutes: minutes,
      principals: [grant.username],
      serverId: server.id,
      expiresAt: grant.expiresAt,
    };
  }

  // Admin fallback: exactly the terminal's `can(role, "server", "ssh")`.
  if (can(actor.role, "server", "ssh")) {
    return {
      basis: "role:admin",
      requestId: null,
      maxTtlMinutes: Infinity,
      principals: null,
      serverId: server.id,
      expiresAt: null,
    };
  }
  return null;
}

function requestTtlCeiling(expiresAt: Date | null): number {
  if (!expiresAt) return Infinity;
  return Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 60_000));
}

function parsePrincipalList(raw: string | null): string[] | null {
  if (!raw) return null;
  const list = raw
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

// ── registered public keys ──────────────────────────────────────────────────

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

const MAX_KEYS_PER_USER = 20;

function toKeyDto(row: {
  id: number;
  label: string | null;
  keyType: string;
  fingerprint: string;
  publicKey: string;
  status: string;
  verifiedAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
  _count?: { certificates: number };
}): UserPublicKeyDto {
  return {
    id: row.id,
    label: row.label,
    keyType: row.keyType,
    fingerprint: row.fingerprint,
    publicKey: row.publicKey,
    status: row.status,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    certificatesIssued: row._count?.certificates ?? 0,
  };
}

export async function listUserPublicKeys(userId: string): Promise<UserPublicKeyDto[]> {
  const rows = await prisma.userSshPublicKey.findMany({
    where: { userId, revokedAt: null },
    orderBy: { id: "desc" },
  });
  return rows.map(toKeyDto);
}

/**
 * Register one of the caller's own public keys.
 *
 * Validation is `ssh-keygen -lf` (so the stored value is guaranteed to be a key
 * sshd can read) and the key is created `unverified`. The purpose of that split
 * is a specific attack: a user registers a *coworker's* public key, which they
 * copied off a host's authorized_keys, and then mints certificates as that
 * colleague out of their own approvals. Verification (see `beginVerification`) is
 * what makes "this key is yours" a fact rather than an assertion.
 */
export async function addPublicKey(
  ctx: CaIssueCtx,
  input: { publicKey: string; label?: string },
): Promise<UserPublicKeyDto> {
  const info = await assertOpenSshPublicKey(input.publicKey).catch((err: unknown) => {
    throw new SshCaError(err instanceof Error ? err.message : "Invalid public key.", 400, "invalid_public_key");
  });

  const existing = await prisma.userSshPublicKey.findFirst({
    where: { userId: ctx.actor.id, fingerprint: info.fingerprint },
  });
  if (existing && existing.revokedAt === null) {
    throw new SshCaError("That public key is already registered.", 409, "key_exists");
  }

  const active = await prisma.userSshPublicKey.count({ where: { userId: ctx.actor.id, revokedAt: null } });
  if (active >= MAX_KEYS_PER_USER) {
    throw new SshCaError(`You can register at most ${MAX_KEYS_PER_USER} public keys. Revoke one first.`, 409, "key_limit");
  }

  const row = existing
    ? await prisma.userSshPublicKey.update({
        where: { id: existing.id },
        data: {
          revokedAt: null,
          status: "unverified",
          verifiedAt: null,
          publicKey: input.publicKey.trim(),
          keyType: info.keyType,
          label: input.label ?? existing.label,
        },
      })
    : await prisma.userSshPublicKey.create({
        data: {
          userId: ctx.actor.id,
          publicKey: input.publicKey.trim(),
          label: input.label,
          keyType: info.keyType,
          fingerprint: info.fingerprint,
          status: "unverified",
        },
      });

  await writeAudit({
    ctx: ctx.audit,
    category: "security",
    action: "ssh_public_key.add",
    entity: "UserSshPublicKey",
    entityId: String(row.id),
    after: { fingerprint: row.fingerprint, keyType: row.keyType, label: row.label, status: row.status },
  });
  return toKeyDto(row);
}

/**
 * Step 1 of proving key ownership: RackMap hands back a nonce the user must sign
 * with the private half, on their own machine, plus the exact command to do it.
 */
export async function beginVerification(
  ctx: CaIssueCtx,
  input: { publicKey: string },
): Promise<BeginVerificationResult> {
  const info = await assertOpenSshPublicKey(input.publicKey).catch((err: unknown) => {
    throw new SshCaError(err instanceof Error ? err.message : "Invalid public key.", 400, "invalid_public_key");
  });
  pruneExpiredChallenges();

  const mine = [...pendingChallenges.values()].filter((c) => c.fingerprint === info.fingerprint);
  if (pendingChallenges.size >= MAX_CHALLENGES_PER_USER && mine.length === 0) {
    throw new SshCaError("Too many verification challenges are outstanding. Try again in a moment.", 429, "challenge_limit");
  }

  const nonce = randomBytes(24).toString("base64url");
  // The fingerprint is inside the challenge text, so a signature cannot be reused
  // to verify a *different* key, and a challenge cannot be applied to a key the
  // user did not see when they signed it.
  const challenge = `${CHALLENGE_NAMESPACE} ${info.fingerprint} ${nonce}`;
  pendingChallenges.set(info.fingerprint, {
    publicKey: input.publicKey.trim(),
    fingerprint: info.fingerprint,
    challenge,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });

  return {
    challenge,
    fingerprint: info.fingerprint,
    expiresInSeconds: Math.floor(CHALLENGE_TTL_MS / 1000),
    command:
      `printf '%s' '${challenge}' | ssh-keygen -Y sign -n ${CHALLENGE_NAMESPACE} -f ~/.ssh/id_ed25519 /dev/stdin`,
  };
}

/**
 * Step 2: `ssh-keygen -Y verify` decides. Nothing here trusts the caller's word:
 * if the signature does not check out against the exact nonce we issued, the key
 * stays unverified.
 */
export async function completeVerification(
  ctx: CaIssueCtx,
  input: { publicKey: string; signature: string; identity?: string },
): Promise<UserPublicKeyDto> {
  const info = await assertOpenSshPublicKey(input.publicKey).catch((err: unknown) => {
    throw new SshCaError(err instanceof Error ? err.message : "Invalid public key.", 400, "invalid_public_key");
  });
  const pending = pendingChallenges.get(info.fingerprint);
  if (!pending || pending.expiresAt < Date.now()) {
    pendingChallenges.delete(info.fingerprint);
    throw new SshCaError("No outstanding verification challenge for that key. Request a new one.", 404, "challenge_expired");
  }
  if (pending.publicKey !== input.publicKey.trim()) {
    throw new SshCaError("The key under verification changed since the challenge was issued.", 409, "challenge_mismatch");
  }

  const identity = input.identity?.trim() || `${ctx.actor.email ?? ctx.actor.id}`.replace(/\s+/g, "-");
  const ok = await verifyChallenge({
    publicKey: pending.publicKey,
    identity,
    challenge: pending.challenge,
    signature: input.signature,
  });
  if (!ok) {
    // The challenge survives: a wrong paste should be retryable, but only until
    // it expires, so an attacker gets a bounded number of guesses.
    await writeAudit({
      ctx: ctx.audit,
      category: "security",
      action: "ssh_cert.attempt_denied",
      entity: "UserSshPublicKey",
      entityId: undefined,
      after: { reason: "challenge_signature_invalid", fingerprint: info.fingerprint },
    });
    throw new SshCaError("That signature does not verify against this public key.", 403, "challenge_failed");
  }
  pendingChallenges.delete(info.fingerprint);

  await addPublicKey(ctx, { publicKey: input.publicKey }).catch((err: unknown) => {
    // Already registered and unverified is the normal, expected state here.
    if (err instanceof SshCaError && err.code === "key_exists") return null;
    throw err;
  });

  const row = await prisma.userSshPublicKey.update({
    where: { userId_fingerprint: { userId: ctx.actor.id, fingerprint: info.fingerprint } },
    data: { status: "verified", verifiedAt: new Date(), revokedAt: null },
  });
  await writeAudit({
    ctx: ctx.audit,
    category: "security",
    action: "ssh_public_key.verify",
    entity: "UserSshPublicKey",
    entityId: String(row.id),
    after: { fingerprint: row.fingerprint, method: "challenge_signed_with_private_key", identity },
  });
  return toKeyDto(row);
}

export async function revokePublicKey(ctx: CaIssueCtx, userId: string, id: number): Promise<UserPublicKeyDto> {
  const row = await prisma.userSshPublicKey.findFirst({ where: { id, userId } });
  if (!row) throw new SshCaError("Public key not found.", 404, "key_not_found");
  if (row.revokedAt) throw new SshCaError("That key is already revoked.", 409, "key_revoked");
  const updated = await prisma.userSshPublicKey.update({
    where: { id },
    data: { revokedAt: new Date(), status: "revoked" },
  });
  await writeAudit({
    ctx: ctx.audit,
    category: "security",
    action: "ssh_public_key.revoke",
    entity: "UserSshPublicKey",
    entityId: String(id),
    after: { fingerprint: row.fingerprint, note: "Certificates already issued stay valid until they expire." },
  });
  return toKeyDto(updated);
}

function pruneExpiredChallenges(now: number = Date.now()): void {
  for (const [key, value] of pendingChallenges) {
    if (value.expiresAt < now) pendingChallenges.delete(key);
  }
}

/** Test seam: the pending-challenge map, so a test can drive expiry explicitly. */
export function _pendingChallengeCount(): number {
  pruneExpiredChallenges();
  return pendingChallenges.size;
}

// ── issuance ────────────────────────────────────────────────────────────────

export interface IssueInput {
  serverId: number;
  /** The registered key to certify. Looked up, never pasted, so it is always verified-checked. */
  publicKeyId: number;
  /**
   * Target account on the server. Optional: when the approval names one (a grant
   * always does) that name is used and this is ignored. A caller can never widen
   * the set of principals an approval allows.
   */
  username?: string;
  /** Requested lifetime; always clamped to the approval and the CA policy. */
  ttlMinutes?: number;
}

export interface IssuedCertificateDto {
  id: number;
  certificate: string;
  principals: string[];
  keyId: string;
  serial: string;
  validFrom: string;
  validTo: string;
  ttlMinutes: number;
  extensions: string[];
  authBasis: string;
  keyFingerprint: string;
  caFingerprint: string;
  /** Ready-to-use client instructions; the whole point is that this works. */
  client: ClientConnectInstructions;
  warnings: string[];
}

export interface ClientConnectInstructions {
  /** What the operator pastes on the TARGET host, once. */
  hostSide: string;
  /** Where to save the returned certificate on the user's machine. */
  certificateFile: string;
  identityFile: string;
  sshCommand: string;
  sshConfig: string;
}

/**
 * Mint a certificate. The only code path in RackMap that produces a signature.
 *
 * Order of operations is the security property, so it is spelled out:
 *   1. env kill-switch, ssh-keygen present.
 *   2. approval resolved for (actor, server)  →  403 + audit if none.
 *   3. the key is the caller's own, not revoked, and verified if policy demands.
 *   4. principals are derived from the approval and the server, never from the
 *      caller's preference alone.
 *   5. lifetime = min(CA policy, approval ceiling, caller's request) and the
 *      certificate also never outlives the approval.
 *   6. sign, re-read with `ssh-keygen -L`, and refuse to return anything whose
 *      re-read principals/lifetime/CA do not match what we intended.
 *   7. persist the row + the audit event, atomically.
 *
 * Step 6 is what makes this verifiable rather than merely plausible: if
 * ssh-keygen ever disagreed with our intent, the user gets an error, not a
 * certificate with the wrong rights in it.
 */
export async function issueCertificate(ctx: CaIssueCtx, input: IssueInput): Promise<IssuedCertificateDto> {
  const warnings: string[] = [];

  if (!env.SSH_CA_ENABLED) {
    throw new SshCaError("The SSH certificate authority is disabled (SSH_CA_ENABLED=false).", 423, "ca_disabled");
  }
  if (!sshKeygenPresent()) {
    throw new SshCaError("ssh-keygen is not available in this container, so no certificate can be signed.", 503, "ssh_keygen_missing");
  }

  const ca = await findActiveCa();
  if (!ca) throw new SshCaError("No active SSH certificate authority exists yet.", 404, "ca_not_found");

  const approval = await resolveApproval(ctx.actor, input.serverId);
  if (!approval) {
    // Audited refusal: "who tried to get a certificate without an approval, and
    // how often" is exactly the question an investigator asks.
    await writeAudit({
      ctx: ctx.audit,
      category: "security",
      action: "ssh_cert.attempt_denied",
      entity: "Server",
      entityId: String(input.serverId),
      after: { reason: "no_valid_approval", serverId: input.serverId, requestedKeyId: input.publicKeyId },
    }).catch(() => undefined);
    throw new SshCaError(
      "There is no approved, unexpired SSH access request for this server, so no certificate can be issued.",
      403,
      "no_approval",
    );
  }

  const key = await prisma.userSshPublicKey.findFirst({
    where: { id: input.publicKeyId, userId: ctx.actor.id },
  });
  if (!key) throw new SshCaError("That public key is not registered to your account.", 404, "key_not_found");
  if (key.revokedAt) throw new SshCaError("That public key has been revoked.", 403, "key_revoked");
  if (ca.requireKeyVerification && key.status !== "verified") {
    throw new SshCaError(
      "Register the key first, then prove you hold its private key (POST /api/v1/ssh-ca/me/verify) before it can be certified.",
      403,
      "key_unverified",
    );
  }

  // Principals. sshd matches the certificate against the *target* account name,
  // so the principal list is the actual access-control decision, not metadata.
  const server = await prisma.server.findUnique({
    where: { id: input.serverId },
    select: { id: true, username: true, ip: true, hostname: true },
  });
  if (!server) throw new SshCaError("Server not found.", 404, "server_not_found");

  const requested = input.username?.trim();
  let principals: string[];
  if (approval.principals && approval.principals.length > 0) {
    if (requested && !approval.principals.includes(requested)) {
      throw new SshCaError(
        `The approval only authorises ${approval.principals.join(", ")}; "${requested}" is not one of them.`,
        403,
        "principal_not_allowed",
      );
    }
    principals = requested ? [requested] : [...approval.principals];
  } else {
    // No named target account in the approval. We still refuse to mint a
    // principal-less or wildcard certificate: the login the operator used in
    // RackMap is included so the host-side logs always name a real person, plus
    // the server's own configured SSH user if there is one.
    principals = [ctx.actor.email ? localPart(ctx.actor.email) : ctx.actor.id];
    if (server.username && !principals.includes(server.username)) principals.push(server.username);
    if (requested) {
      if (requested !== server.username) {
        await writeAudit({
          ctx: ctx.audit,
          category: "security",
          action: "ssh_cert.attempt_denied",
          entity: "Server",
          entityId: String(server.id),
          after: { reason: "principal_not_in_approval", requested, allowed: principals },
        }).catch(() => undefined);
        throw new SshCaError(
          `This approval does not name a target account, so a certificate can only be issued for ${principals.join(" or ")}. ` +
            "Ask the approver to name the account in the request.",
          403,
          "principal_not_allowed",
        );
      }
      principals = [requested, ...principals.filter((p) => p !== requested)];
    }
  }
  principals = [...new Set(principals)].filter(Boolean);
  if (principals.length === 0) throw new SshCaError("Could not derive any certificate principal.", 400);

  // Lifetime. Three ceilings, and the certificate also stops at the approval.
  const caTtl = ca.ttlMinutes;
  const requestedTtl = input.ttlMinutes ?? caTtl;
  let ttlMinutes = Math.min(caTtl, requestedTtl, Number.isFinite(approval.maxTtlMinutes) ? approval.maxTtlMinutes : caTtl);
  if (requestedTtl < (Number.isFinite(approval.maxTtlMinutes) ? approval.maxTtlMinutes : caTtl)) {
    // Asking for less than you were granted is always fine.
    ttlMinutes = Math.min(ttlMinutes || caTtl, requestedTtl);
  }
  if (approval.expiresAt) {
    const untilApproval = Math.floor((approval.expiresAt.getTime() - Date.now()) / 60_000);
    ttlMinutes = Math.min(ttlMinutes, Math.max(1, untilApproval));
  }
  if (!Number.isFinite(ttlMinutes) || ttlMinutes < 1) {
    throw new SshCaError("The authorising approval has less than a minute left; nothing useful can be issued.", 403, "approval_expired");
  }
  if (input.ttlMinutes && ttlMinutes < input.ttlMinutes) {
    warnings.push(`Lifetime shortened to ${ttlMinutes} minutes by the approval.`);
  }

  const validFrom = new Date(Date.now() - 60_000); // one minute of clock-skew tolerance
  const validTo = new Date(Date.now() + ttlMinutes * 60_000);
  const grantedTtl = Math.round((validTo.getTime() - validFrom.getTime()) / 60_000);

  const keyPem = await loadCaPrivateKey(ca.id, ctx.sessionToken);
  if (!keyPem) {
    throw new SshCaError("The stored CA private key could not be decrypted. Unlock the vault or check APP_ENCRYPTION_KEY.", 423, "ca_key_unreadable");
  }

  const extensions = parseExtensions(ca.extensionsJson);
  const sourceAddress = ca.requireSourceIp ? cidrOf(ctx.ip) : undefined;
  if (ca.requireSourceIp && !sourceAddress) {
    // Better Auth returned no client IP (typically TRUST_PROXY off behind a
    // proxy). Signing without the pin would silently drop a promised control.
    throw new SshCaError(
      "This CA pins certificates to the requesting IP, but the client IP could not be determined. Configure TRUST_PROXY/TRUSTED_PROXY_CIDRS or disable requireSourceIp.",
      423,
      "source_ip_unknown",
    );
  }

  const keyId = `${ca.caId} user=${ctx.actor.id} ${approval.basis} srv=${server.id}`;
  const serial = await nextSerial(ca.id);

  const { certificate } = await signUserCertificate({
    caPrivateKeyPem: keyPem,
    userPublicKey: key.publicKey,
    principals,
    keyId,
    serial,
    validFrom,
    validTo,
    extensions,
    ...(sourceAddress ? { sourceAddress } : {}),
  });

  // Re-read the artifact before trusting it.
  const parsed = await verifyUserCertificate(certificate);
  const problems: string[] = [];
  if (parsed.keyId !== keyId.replace(/["'`$\\;]/g, "").replace(/\s+/g, " ").slice(0, 200)) {
    problems.push(`Key ID came back as ${JSON.stringify(parsed.keyId)}`);
  }
  if (!certificateSignedByCa(parsed, ca.publicKey)) problems.push("certificate is not signed by this CA");
  if (parsed.keyFingerprint !== key.fingerprint) problems.push("certified key fingerprint does not match the registered key");
  const issuedPrincipals = parsed.principals;
  if (issuedPrincipals.length !== principals.length || !principals.every((p) => issuedPrincipals.includes(p))) {
    problems.push(`principals came back as ${issuedPrincipals.join(",")}`);
  }
  if (!parsed.validFrom || !parsed.validTo) {
    problems.push("validity window could not be read back");
  } else {
    const gotMinutes = (parsed.validTo.getTime() - parsed.validFrom.getTime()) / 60_000;
    if (Math.abs(gotMinutes - grantedTtl) > 1) {
      problems.push(`lifetime came back as ${gotMinutes.toFixed(1)} minutes, expected ${grantedTtl}`);
    }
    if (parsed.validTo > new Date(validTo.getTime() + 5000) || parsed.validFrom < new Date(validFrom.getTime() - 5000)) {
      problems.push("validity window is wider than the approval allows");
    }
  }
  const grantedExtensions = parsed.extensions;
  if (!extensions.every((e) => grantedExtensions.includes(e))) {
    problems.push(`expected extensions ${extensions.join(",")} but got ${grantedExtensions.join(",") || "none"}`);
  }
  // The important direction: anything *extra* on the certificate is a privilege
  // we did not grant, so refuse to hand it out rather than explain it away.
  const extra = grantedExtensions.filter((e) => !extensions.includes(e));
  if (extra.length > 0) problems.push(`certificate carries unrequested extensions ${extra.join(",")}`);
  if (problems.length > 0) {
    await writeAudit({
      ctx: ctx.audit,
      category: "security",
      action: "ssh_cert.attempt_denied",
      entity: "Server",
      entityId: String(server.id),
      after: { reason: "certificate_self_check_failed", problems, authBasis: approval.basis },
    }).catch(() => undefined);
    throw new SshCaError(`Issued certificate failed self-verification: ${problems.join("; ")}`, 500, "cert_self_check_failed");
  }
  if (sourceAddress) {
    const pinned = parsed.criticalOptions.find((o) => o.startsWith("source-address"));
    if (!pinned?.includes(sourceAddress)) problems.push("source-address pin missing");
  }

  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.sshUserCertificate.create({
      data: {
        caId: ca.id,
        userId: ctx.actor.id,
        serverId: server.id,
        requestId: approval.requestId,
        certificate,
        keyFingerprint: key.fingerprint,
        principals: issuedPrincipals.join(","),
        keyId: parsed.keyId,
        serial: BigInt(serial.toString()),
        validFrom: parsed.validFrom ?? validFrom,
        validTo: parsed.validTo ?? validTo,
        ttlMinutes: grantedTtl,
        extensionsJson: JSON.stringify(grantedExtensions),
        ip: ctx.ip ?? null,
        status: "active",
      },
    });
    await tx.userSshPublicKey.update({ where: { id: key.id }, data: { lastSeenAt: new Date() } });
    await writeAudit({
      ctx: ctx.audit,
      category: "security",
      action: "ssh_cert.issue",
      entity: "SshUserCertificate",
      entityId: String(created.id),
      after: {
        caFingerprint: ca.fingerprint,
        keyFingerprint: key.fingerprint,
        serverId: server.id,
        principals: issuedPrincipals,
        ttlMinutes: grantedTtl,
        validFrom: (parsed.validFrom ?? validFrom).toISOString(),
        validTo: (parsed.validTo ?? validTo).toISOString(),
        serial: String(serial),
        extensions: grantedExtensions,
        authBasis: approval.basis,
        keyId: parsed.keyId,
      },
    });
    return created;
  });

  return {
    id: row.id,
    certificate,
    principals: issuedPrincipals,
    keyId: parsed.keyId,
    serial: String(serial),
    validFrom: (parsed.validFrom ?? validFrom).toISOString(),
    validTo: (parsed.validTo ?? validTo).toISOString(),
    ttlMinutes: grantedTtl,
    extensions: grantedExtensions,
    authBasis: approval.basis,
    keyFingerprint: key.fingerprint,
    caFingerprint: ca.fingerprint,
    client: clientInstructions(ca, server, principals, input.username ?? principals[0] ?? server.username),
    warnings,
  };
}

/**
 * What `ssh` has to be told, spelled out. A CA nobody can figure out how to use
 * gets switched off, so the API returns the exact files and command rather than
 * leaving it to a wiki.
 */
function clientInstructions(
  ca: { publicKey: string },
  server: { ip: string | null; hostname: string | null },
  principals: string[],
  user: string,
): ClientConnectInstructions {
  const host = server.ip || server.hostname || "target.example.com";
  return {
    hostSide: `# On the target host, once (any user with root):
sudo install -d -m 0755 -o root -g root /etc/ssh/rackmap
printf '%s\\n' '${ca.publicKey}' | sudo tee /etc/ssh/rackmap/ca.pub >/dev/null
# then add to /etc/ssh/sshd_config and reload:
#   TrustedUserCAKeys /etc/ssh/rackmap/ca.pub
# Optional, to revoke by key later:
#   RevokedKeys /etc/ssh/rackmap/revoked.krl
sudo sshd -t && sudo systemctl reload ssh`,
    certificateFile: "~/.ssh/rackmap-cert.pub",
    identityFile: "~/.ssh/id_ed25519",
    sshCommand: `ssh -i ~/.ssh/id_ed25519 -o CertificateFile=~/.ssh/rackmap-cert.pub ${user}@${host}`,
    sshConfig: `# ~/.ssh/config  — the certificate expires on its own; re-issue and replace the file.
Host ${host}
    User ${user}
    IdentityFile ~/.ssh/id_ed25519
    CertificateFile ~/.ssh/rackmap-cert.pub
    IdentitiesOnly yes

# Principals this certificate is valid for: ${principals.join(", ")}`,
  };
}

/** RFC822 local part, used as a human-readable principal. */
function localPart(email: string): string {
  const at = email.indexOf("@");
  return (at > 0 ? email.slice(0, at) : email).replace(/[^A-Za-z0-9._+-]/g, "_").slice(0, 64);
}

/** /32 or /128 for the `source-address` critical option. */
export function cidrOf(ip: string | null | undefined): string | undefined {
  const value = (ip ?? "").trim();
  if (!value) return undefined;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    const octets = value.split(".").map(Number);
    if (octets.every((o) => o <= 255)) return `${value}/32`;
  }
  if (/^[0-9A-Fa-f:]+$/.test(value) && value.includes(":")) {
    const withoutZone = value.split("%")[0] ?? value;
    if (isIpv6(withoutZone)) return `${withoutZone}/128`;
  }
  return undefined;
}

function isIpv6(value: string): boolean {
  const parts = value.split("::");
  if (parts.length > 2) return false;
  const groups = parts.flatMap((p) => (p === "" ? [""] : p.split(":")));
  if (groups.some((g) => g !== "" && !/^[0-9A-Fa-f]{1,4}$/.test(g))) return false;
  return groups.filter((g) => g !== "").length >= 2;
}

/**
 * Monotonic serial per CA. Certificates must never reuse a serial under one CA or
 * a future KRL revocation-by-serial would silently revoke the wrong credential.
 * The update-then-read is atomic per row, which is enough: it is a counter with
 * no expectation baked in, so two concurrent issuances cannot collide.
 */
async function nextSerial(caId: number): Promise<bigint> {
  const updated = await prisma.sshCaKey.update({
    where: { id: caId },
    data: { nextSerial: { increment: 1n } },
    select: { nextSerial: true },
  });
  return updated.nextSerial - 1n;
}

// ── issuance log ────────────────────────────────────────────────────────────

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

/** Page the issuance log. The certificate body itself is omitted; it is public but huge. */
export async function listCertificates(opts: {
  userId?: string;
  serverId?: number;
  includeExpired?: boolean;
  take?: number;
  cursor?: number;
}): Promise<{ items: CertificateDto[]; nextCursor: number | null }> {
  const take = Math.min(Math.max(opts.take ?? 50, 1), 200);
  const rows = await prisma.sshUserCertificate.findMany({
    where: {
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.serverId ? { serverId: opts.serverId } : {}),
      ...(opts.includeExpired ? {} : { validTo: { gte: new Date() } }),
      ...(opts.cursor ? { id: { lt: opts.cursor } } : {}),
    },
    orderBy: { id: "desc" },
    take: take + 1,
    include: { user: { select: { email: true } }, server: { select: { hostname: true } } },
  });
  const items = rows.slice(0, take).map((row) => ({
    ...toCertificateDto(row),
    userEmail: row.user?.email ?? null,
    serverName: row.server?.hostname ?? null,
  }));
  return { items, nextCursor: rows.length > take ? (items.at(-1)?.id ?? null) : null };
}

function toCertificateDto(row: {
  id: number;
  userId: string | null;
  serverId: number | null;
  principals: string;
  keyId: string;
  keyFingerprint: string;
  serial: bigint;
  validFrom: Date;
  validTo: Date;
  ttlMinutes: number;
  extensionsJson: string;
  status: string;
  requestId: number | null;
  ip: string | null;
  createdAt: Date;
}): CertificateDto {
  return {
    id: row.id,
    userId: row.userId,
    userEmail: null,
    serverId: row.serverId,
    serverName: null,
    principals: row.principals.split(",").filter(Boolean),
    keyId: row.keyId,
    keyFingerprint: row.keyFingerprint,
    serial: row.serial.toString(),
    validFrom: row.validFrom.toISOString(),
    validTo: row.validTo.toISOString(),
    ttlMinutes: row.ttlMinutes,
    extensions: parseExtensions(row.extensionsJson),
    status: row.status,
    expired: row.validTo.getTime() <= Date.now(),
    authBasis: row.requestId ? `request:${row.requestId}` : null,
    ip: row.ip,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Everything the UI needs to render the connect instructions for one certificate. */
export async function getCertificateBundle(id: number, userId: string | null): Promise<{ certificate: string; sshConfig: string } | null> {
  const row = await prisma.sshUserCertificate.findUnique({
    where: { id },
    include: {
      ca: { select: { publicKey: true } },
      server: { select: { ip: true, hostname: true, username: true } },
    },
  });
  if (!row) return null;
  if (userId && row.userId !== userId) return null;
  const principals = row.principals.split(",").filter(Boolean);
  const instructions = clientInstructions(
    { publicKey: row.ca.publicKey },
    row.server ?? { ip: null, hostname: null },
    principals,
    principals[0] ?? "root",
  );
  return { certificate: row.certificate, sshConfig: instructions.sshConfig };
}

/** Flip rows to "expired" lazily so a status filter is meaningful without a cron. */
export async function markExpiredCertificates(now: Date = new Date()): Promise<number> {
  const res = await prisma.sshUserCertificate.updateMany({
    where: { status: "active", validTo: { lt: now } },
    data: { status: "expired" },
  });
  return res.count;
}

/**
 * The CA public key plus the exact host-side lines — the *only* thing the target
 * has to change. Kept in the service so the docs, the UI and the API agree.
 */
export function trustedUserCaKeysSnippet(caPublicKey: string): string {
  return [
    "# /etc/ssh/sshd_config.d/99-rackmap-ca.conf",
    "TrustedUserCAKeys /etc/ssh/rackmap/ca.pub",
    "# Optional but recommended: honour a KRL so a certificate can be killed early",
    "# RevokedKeys /etc/ssh/rackmap/revoked.krl",
    "",
    `# /etc/ssh/rackmap/ca.pub`,
    caPublicKey,
  ].join("\n");
}

/** Preview an issuance WITHOUT signing, so an operator can see the binding first. */
export async function previewIssuance(
  ctx: CaIssueCtx,
  input: IssueInput,
): Promise<{ allowed: boolean; reason?: string; principals: string[]; ttlMinutes: number | null; authBasis: string | null }> {
  const approval = await resolveApproval(ctx.actor, input.serverId);
  if (!approval) return { allowed: false, reason: "no_valid_approval", principals: [], ttlMinutes: null, authBasis: null };
  const ca = await findActiveCa();
  if (!ca) return { allowed: false, reason: "ca_not_found", principals: [], ttlMinutes: null, authBasis: null };
  const ceiling = Number.isFinite(approval.maxTtlMinutes) ? approval.maxTtlMinutes : ca.ttlMinutes;
  const ttl = Math.min(ca.ttlMinutes, ceiling, input.ttlMinutes ?? ca.ttlMinutes);
  return {
    allowed: true,
    principals: approval.principals ?? [],
    ttlMinutes: Math.max(1, ttl),
    authBasis: approval.basis,
  };
}

/** Formats a Date the way the UI shows validity windows next to `ssh-keygen -L`. */
export function certificateTimeLabel(date: Date): string {
  return formatSshTime(date);
}
