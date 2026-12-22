/**
 * T1-2 credential rotation ENGINE — the side effects.
 *
 * This module owns everything that touches a host. Routes only validate and
 * audit; the scheduler only decides WHEN. Keeping the SSH write path in one file
 * matters because the safety properties live in the ORDER of operations:
 *
 *   generate → INSTALL → VERIFY NEW → (only now) record current/previous
 *            → sweep expired keys (guarded) → prune history per retention
 *
 * The single most important property: a credential is never removed from a host
 * before the replacement has been proven to authenticate. Every early return
 * leaves the host exactly as it was found and marks nothing as current, so a
 * failed run cannot lock anybody out — the previous key is still the only key.
 *
 * The second property: the only lines ever deleted are ones this engine wrote,
 * matched on exact key material, and only while the file still hashes to the
 * value read moments earlier in the same run (see rotation-host-script.ts).
 *
 * Management connection: every remote edit happens over the host's NORMAL login
 * (inventory user + stored password / global key), never over a rotation key.
 * Rotation keys belong to the account the policy names, which is usually not the
 * account RackMap administers the box with — and if it is, rotation must still
 * work when that account's key is the very thing being replaced.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client } from "ssh2";

import {
  authorizedKeysLine,
  buildChpasswdStep,
  buildRotationInstallScript,
  buildRotationPortScript,
  buildRotationProbeScript,
  buildRotationRemoveScript,
  generateRotationPassword,
  isChpasswdSuccess,
  isConcurrentModification,
  isOnlyKeyRefusal,
  isPortApplied,
  keygenArgsForPolicyKeyType,
  openSshAlgorithmForPolicyKeyType,
  parseFileSha,
  parseProbeOutput,
  passwordFingerprint,
  resolveAuthorizedKeysPath,
  rotationKeyComment,
  templateNeedsHome,
} from "./rotation-host-script.js";
import { fingerprintOfPublicKey, sshKeygenPresent } from "../lib/ssh-keygen.js";
import { decryptPasswordWithVault, encryptPasswordWithVault } from "./vault.service.js";
import { decryptSecret, getAppEncryptionKey } from "../lib/crypto.js";
import { connectToServer, sshErrorToHttp } from "./ssh.service.js";
import { describeRemoteFailure, execPreferRoot, type RemoteScriptResult } from "./remote-exec.service.js";
import { prisma } from "../db.js";
import { nextCronRuns } from "@inv/shared";
import type { RotateNowResult, RotationHistoryEntry, RotationPolicyView } from "@inv/shared";

/** Domain error: `code` maps to an HTTP status in the route layer. */
export class RotationError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "CONFLICT" | "PRECONDITION_FAILED" | "INVALID" | "HOST_UNREACHABLE",
    message: string,
  ) {
    super(message);
    this.name = "RotationError";
  }
}

export const ROTATION_DEFAULT_KEY_TYPE = "ssh-ed25519";
export const ROTATION_DEFAULT_PASSWORD_LENGTH = 24;
/** Cap on keys removed per host per run, so one host cannot stall a scheduler tick. */
const MAX_REMOVALS_PER_RUN = 10;
/** `lastError` budget — a megabyte of stderr in every list response is useless. */
const MAX_ERROR_CHARS = 500;

type PolicyRow = Awaited<ReturnType<typeof loadPolicy>>;

// ── keypair generation ──────────────────────────────────────────────────────

export interface GeneratedRotationKey {
  publicKey: string;
  privateKeyPem: string;
  fingerprint: string;
  algorithm: string;
}

/**
 * Run ssh-keygen in a private temp directory.
 *
 * Deliberately NOT reusing the CA generator: a CA key needs a passphrase and a
 * fixed algorithm, a rotation key needs neither (it is envelope-encrypted at
 * rest, and a per-policy algorithm is the point). The directory comes from
 * mkdtempSync (0700), the private key is read straight back, and the directory is
 * removed in the `finally`, so nothing survives the call.
 *
 * A missing ssh-keygen is a RotationError, not a crash: the rest of RackMap runs
 * fine without OpenSSH, only key rotation is unavailable.
 */
export function generateRotationKeyPair(opts: { keyType: string; comment: string }): GeneratedRotationKey {
  if (!sshKeygenPresent()) {
    throw new RotationError(
      "INVALID",
      "ssh-keygen is not installed on the RackMap server, so keypairs cannot be generated. Install openssh-client, or use a vault_password policy.",
    );
  }
  const args = keygenArgsForPolicyKeyType(opts.keyType);
  const dir = mkdtempSync(path.join(tmpdir(), "rackmap-rot-"));
  const base = path.join(dir, "id");
  try {
    const res = spawnSync("ssh-keygen", [...args, "-m", "PEM", "-C", opts.comment, "-f", base, "-N", ""], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    if (res.error) throw new RotationError("INVALID", `ssh-keygen could not be started: ${res.error.message}`);
    if (res.status !== 0) {
      throw new RotationError("INVALID", `ssh-keygen failed: ${(res.stderr ?? "").trim() || `exit ${res.status}`}`);
    }
    const privateKeyPem = readFileSync(base, "utf8");
    const publicKey = readFileSync(`${base}.pub`, "utf8").trim();
    const fingerprint = fingerprintOfPublicKey(publicKey);
    if (!fingerprint) {
      throw new RotationError("INVALID", "The generated public key produced no fingerprint; refusing to install it.");
    }
    const algorithm = publicKey.split(/\s+/)[0] ?? openSshAlgorithmForPolicyKeyType(opts.keyType);
    return { publicKey, privateKeyPem, fingerprint, algorithm };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
}

// ── schedule helpers ────────────────────────────────────────────────────────

/** Next run time for a policy schedule, or null when the expression is unusable. */
export function computeNextRunAt(scheduleCron: string, timezone: string, from: Date = new Date()): Date | null {
  const runs = nextCronRuns(scheduleCron, { timezone, count: 1, from });
  return runs.length > 0 ? (runs[0] as Date) : null;
}

/** After a failure: retry in 15 minutes rather than waiting for the next cron hit. */
function retryAt(scheduleCron: string, timezone: string, from: Date): Date {
  const scheduled = computeNextRunAt(scheduleCron, timezone, from);
  const soon = new Date(from.getTime() + 15 * 60_000);
  return scheduled && scheduled < soon ? scheduled : soon;
}

/** Does the policy need a run right now? */
export function isDue(policy: { enabled: boolean; nextRunAt: Date | null }, now: Date = new Date()): boolean {
  if (!policy.enabled) return false;
  return !policy.nextRunAt || policy.nextRunAt <= now;
}

// ── views (never contain secret material) ───────────────────────────────────

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/** Strip a policy row + its live history rows down to the API shape. */
export async function toPolicyView(policyId: number): Promise<RotationPolicyView | null> {
  const base = await loadPolicy(policyId);
  const keys = await prisma.rotationKey.findMany({
    where: { policyId },
    orderBy: { revision: "desc" },
    select: { id: true, revision: true, status: true, fingerprint: true, keyType: true, graceExpiresAt: true },
  });
  const now = new Date();
  const isPassword = base.policyType === "vault_password";

  const currentKey = keys.find((k) => k.status === "current") ?? null;
  const keyInGrace = keys.find((k) => k.status === "previous" && k.graceExpiresAt !== null && k.graceExpiresAt > now);

  let activePasswordFingerprint: string | null = null;
  let activePasswordRevision: number | null = null;
  let passwordGraceExpiresAt: Date | null = null;
  if (isPassword) {
    const rows = await prisma.serverRotatedPassword.findMany({
      where: { serverId: base.serverId, status: { in: ["current", "previous"] } },
      orderBy: { revision: "desc" },
      select: { revision: true, status: true, fingerprint: true, supersededAt: true },
      take: 5,
    });
    const cur = rows.find((r) => r.status === "current");
    const prev = rows.find((r) => r.status === "previous");
    activePasswordFingerprint = cur?.fingerprint ?? null;
    activePasswordRevision = cur?.revision ?? null;
    passwordGraceExpiresAt = prev?.supersededAt ?? null;
  }

  return {
    id: base.id,
    serverId: base.serverId,
    serverHostname: base.server.hostname,
    serverAddress: base.server.ip,
    serverOs: base.server.osType ?? "linux",
    serverTags: base.server.tags.map((t) => t.tag.name),
    serverSshPort: base.server.sshPort,

    policyType: base.policyType as RotationPolicyView["policyType"],
    enabled: base.enabled,
    scheduleCron: base.scheduleCron,
    timezone: base.timezone,
    graceMinutes: base.graceMinutes,
    retention: base.retention as RotationPolicyView["retention"],
    retentionCount: base.retentionCount,
    retentionDays: base.retentionDays,
    authorizedKeysPath: base.authorizedKeysPath,
    sshPort: base.sshPort,

    lastRotatedAt: iso(base.lastRotatedAt),
    nextRunAt: iso(base.nextRunAt),
    lastStatus: (base.lastStatus as RotationPolicyView["lastStatus"] | null) ?? null,
    lastError: base.lastError,
    version: base.version,
    createdAt: base.createdAt.toISOString(),
    updatedAt: base.updatedAt.toISOString(),

    activeFingerprint: isPassword ? activePasswordFingerprint : (currentKey?.fingerprint ?? null),
    activeRevision: isPassword ? activePasswordRevision : (currentKey?.revision ?? null),
    activeKeyType: isPassword ? null : (currentKey?.keyType ?? null),
    gracePending: isPassword ? passwordGraceExpiresAt !== null : keyInGrace !== undefined,
    graceExpiresAt: iso(isPassword ? passwordGraceExpiresAt : (keyInGrace?.graceExpiresAt ?? null)),
    historyCount: keys.length,
    nextRuns: nextCronRuns(base.scheduleCron, { timezone: base.timezone, count: 3 }).map((d) => d.toISOString()),
  };
}

/** History rows (keys and/or passwords) in the API shape, newest first. */
export async function listHistory(
  policyId: number,
  query: { kind?: "key" | "password"; status?: string; page: number; pageSize: number },
): Promise<{ items: RotationHistoryEntry[]; total: number; page: number; pageSize: number }> {
  const policy = await loadPolicy(policyId);
  const wantKeys = !query.kind || query.kind === "key";
  const wantPasswords = !query.kind || query.kind === "password";
  const skip = (query.page - 1) * query.pageSize;
  const keyWhere = { policyId, ...(query.status ? { status: query.status } : {}) };
  const pwWhere = { serverId: policy.serverId, ...(query.status ? { status: query.status } : {}) };

  const [keys, keyTotal, passwords, pwTotal] = await Promise.all([
    wantKeys
      ? prisma.rotationKey.findMany({ where: keyWhere, orderBy: { revision: "desc" }, skip, take: query.pageSize })
      : Promise.resolve([]),
    wantKeys ? prisma.rotationKey.count({ where: keyWhere }) : Promise.resolve(0),
    wantPasswords
      ? prisma.serverRotatedPassword.findMany({
          where: pwWhere,
          orderBy: { revision: "desc" },
          skip,
          take: query.pageSize,
        })
      : Promise.resolve([]),
    wantPasswords ? prisma.serverRotatedPassword.count({ where: pwWhere }) : Promise.resolve(0),
  ]);

  const items: RotationHistoryEntry[] = [
    ...keys.map((k) => ({
      id: k.id,
      kind: "key" as const,
      revision: k.revision,
      status: k.status as RotationHistoryEntry["status"],
      fingerprint: k.fingerprint,
      keyType: k.keyType,
      authorizedKeysPath: k.authorizedKeysPath,
      newSshPort: k.newSshPort,
      supersededById: k.supersededBy,
      supersededAt: iso(k.supersededAt),
      graceExpiresAt: iso(k.graceExpiresAt),
      installedAt: k.installedAt.toISOString(),
      removedAt: iso(k.removedAt),
    })),
    ...passwords.map((p) => ({
      id: p.id,
      kind: "password" as const,
      revision: p.revision,
      status: p.status as RotationHistoryEntry["status"],
      fingerprint: p.fingerprint,
      keyType: null,
      authorizedKeysPath: null,
      newSshPort: null,
      supersededById: p.supersededBy,
      supersededAt: iso(p.supersededAt),
      graceExpiresAt: null,
      installedAt: p.rotatedAt.toISOString(),
      removedAt: iso(p.removedAt),
    })),
  ].sort((a, b) => Date.parse(b.installedAt) - Date.parse(a.installedAt));

  return { items, total: keyTotal + pwTotal, page: query.page, pageSize: query.pageSize };
}

// ── loading ────────────────────────────────────────────────────────────────

async function loadPolicy(policyId: number) {
  const row = await prisma.rotationPolicy.findUnique({
    where: { id: policyId },
    include: {
      server: {
        select: {
          id: true,
          hostname: true,
          ip: true,
          sshPort: true,
          username: true,
          osType: true,
          passwordEnc: true,
          deletedAt: true,
          tags: { include: { tag: true } },
        },
      },
    },
  });
  if (!row) throw new RotationError("NOT_FOUND", `Rotation policy ${policyId} does not exist.`);
  if (row.server.deletedAt) throw new RotationError("INVALID", `${row.server.hostname} is in the recycle bin.`);
  return row;
}

/** Password for the host, or null when the host has none / the vault is locked. */
export async function hostPassword(serverId: number): Promise<string | null> {
  const server = await prisma.server.findUnique({ where: { id: serverId }, select: { passwordEnc: true } });
  if (!server?.passwordEnc) return null;
  return decryptPasswordWithVault(server.passwordEnc).catch(() => null);
}

/**
 * Keyed digest recorded instead of a password. A plain hash of a 20-character
 * password is trivially brute-forced from a database dump; an HMAC under the
 * application key is not, and it stays deterministic, so "is this the password we
 * already have?" needs no decryption.
 */
function fingerprintKey(): Buffer {
  return getAppEncryptionKey();
}

// ── the engine ─────────────────────────────────────────────────────────────

export interface RunRotationInput {
  policyId: number;
  source: "manual" | "scheduled" | "sweeper";
  /** Rotate even when the schedule is not due. */
  force: boolean;
  reason?: string;
  expectedVersion?: number;
  keyType?: string;
  targetUser?: string;
  passwordLength?: number;
  passwordRequireSymbols?: boolean;
  updateStoredPassword?: boolean;
}

/**
 * One rotation run. Returns a result object for BOTH outcomes: a failed rotation
 * is a normal, expected event (unreachable host, refused sudo, …) and callers —
 * the scheduler in particular — must be able to record it without catching.
 */
export async function runRotation(input: RunRotationInput): Promise<RotateNowResult> {
  const policy = await loadPolicy(input.policyId);
  const started = new Date();

  const fail = async (message: string, extra: Partial<RotateNowResult> = {}): Promise<RotateNowResult> => {
    const trimmed = message.slice(0, MAX_ERROR_CHARS);
    // `version` still increments on failure: an operator's UI must re-read the
    // row to see `lastError`, and a tick must not clobber a policy edit made
    // while this run was in flight.
    const updated = await prisma.rotationPolicy.update({
      where: { id: policy.id },
      data: {
        lastStatus: "failed",
        lastError: trimmed,
        version: { increment: 1 },
        // A failed scheduled run retries soon instead of waiting a whole cycle.
        nextRunAt: retryAt(policy.scheduleCron, policy.timezone, started),
      },
    });
    return {
      ok: false,
      serverId: policy.serverId,
      policyId: policy.id,
      policyType: policy.policyType as RotateNowResult["policyType"],
      source: input.source,
      error: trimmed,
      nextRunAt: iso(updated.nextRunAt) ?? undefined,
      version: updated.version,
      ...extra,
    };
  };

  // Compare-and-set on the policy version. Only a manual caller sends one; the
  // scheduler does not, because it holds the job lock and is the only writer.
  if (input.expectedVersion !== undefined && input.expectedVersion !== policy.version) {
    throw new RotationError(
      "PRECONDITION_FAILED",
      `This policy changed while you were looking at it (expected version ${input.expectedVersion}, now ${policy.version}). Reload and try again.`,
    );
  }

  if (!input.force && policy.nextRunAt && policy.nextRunAt > started) {
    return {
      ok: true,
      serverId: policy.serverId,
      policyId: policy.id,
      policyType: policy.policyType as RotateNowResult["policyType"],
      source: input.source,
      nextRunAt: iso(policy.nextRunAt) ?? undefined,
      version: policy.version,
    };
  }

  // A `pending` row means a previous run died between install and verification.
  // Rotating on top of that is exactly how a host ends up with two competing
  // keys, so refuse and say how to resolve it.
  const pending = await prisma.rotationKey.count({ where: { policyId: policy.id, status: "pending" } });
  if (pending > 0) {
    return fail(
      `A previous run left an unverified key in "pending" state. Void that revision with the key-remove endpoint before rotating again.`,
    );
  }

  try {
    return policy.policyType === "vault_password"
      ? await runPasswordRotation(policy, input, fail)
      : await runKeyRotation(policy, input, fail);
  } catch (err) {
    if (err instanceof RotationError) return fail(err.message);
    return fail(sshErrorToHttp(err).message);
  }
}

// ── keypair rotation ───────────────────────────────────────────────────────

async function runKeyRotation(
  policy: PolicyRow,
  input: RunRotationInput,
  fail: (message: string, extra?: Partial<RotateNowResult>) => Promise<RotateNowResult>,
): Promise<RotateNowResult> {
  const targetUser = policy.server.username;
  void input.targetUser;
  const keyType = input.keyType ?? ROTATION_DEFAULT_KEY_TYPE;
  const password = await hostPassword(policy.serverId);

  const previous = await prisma.rotationKey.findFirst({
    where: { policyId: policy.id, status: "current" },
    orderBy: { revision: "desc" },
  });

  const revision = (previous?.revision ?? 0) + 1;
  const comment = rotationKeyComment({ policyId: policy.id, revision, hostname: policy.server.hostname });
  const generated = generateRotationKeyPair({ keyType, comment });
  const line = authorizedKeysLine(generated.publicKey, comment);

  let client: Client;
  try {
    const conn = await connectToServer(policy.serverId, { overridePassword: password ?? undefined });
    client = conn.client;
  } catch (err) {
    return fail(`Could not connect with the existing credential: ${sshErrorToHttp(err).message}`);
  }

  try {
    // 1. Probe. The first pass always uses the RAW template: when it uses %h or ~
    //    the file lookups simply miss, which is fine, because that pass exists to
    //    learn the home directory sshd itself would expand to.
    const first = await execPreferRoot(
      client,
      buildRotationProbeScript({ user: targetUser, path: policy.authorizedKeysPath }),
      password ?? undefined,
    );
    const probe1 = parseProbeOutput(first.stdout);
    if (!probe1) {
      return fail(`Could not read the host state on ${policy.server.hostname}: ${describeRemoteFailure(first)}`);
    }
    if (!probe1.home) {
      return fail(
        `No such user "${targetUser}" on ${policy.server.hostname}, or its home directory does not exist. Fix the inventory user or the policy's authorizedKeysPath.`,
      );
    }
    let resolvedPath: string;
    try {
      resolvedPath = resolveAuthorizedKeysPath(policy.authorizedKeysPath, { user: targetUser, home: probe1.home });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }

    let fileSha: string | null;
    if (templateNeedsHome(policy.authorizedKeysPath)) {
      const second = await execPreferRoot(
        client,
        buildRotationProbeScript({ user: targetUser, path: resolvedPath }),
        password ?? undefined,
      );
      const probe2 = parseProbeOutput(second.stdout);
      if (!probe2) {
        return fail(`Could not read ${resolvedPath} on ${policy.server.hostname}: ${describeRemoteFailure(second)}`);
      }
      // null is legitimate here: no file yet is the normal first-deploy case.
      fileSha = probe2.fileSha256;
    } else {
      fileSha = probe1.fileSha256;
    }

    // 2. Install. Only RackMap-tagged lines are added; nothing is removed here.
    const install = await execPreferRoot(
      client,
      buildRotationInstallScript({ user: targetUser, path: resolvedPath, line }),
      password ?? undefined,
    );
    if (install.exitCode !== 0) {
      return fail(
        `Could not install the new public key into ${resolvedPath} on ${policy.server.hostname}: ${describeRemoteFailure(install)}`,
      );
    }
    const installedSha = parseFileSha(install.stdout);

    // Persist the key NOW, before verification: if this process dies mid-run, the
    // row records that a key made it onto the host and must be dealt with.
    const row = await prisma.rotationKey.create({
      data: {
        policyId: policy.id,
        revision,
        status: "pending",
        publicKey: generated.publicKey,
        authorizedKeysPath: resolvedPath,
        fingerprint: generated.fingerprint,
        keyType,
        privateKeyEnc: encryptPasswordWithVault(generated.privateKeyPem),
        newSshPort: policy.sshPort,
      },
    });

    // 3. Verify the NEW key authenticates. The port is NOT moved yet: the key has
    //    to work on the port RackMap can already reach.
    const verified = await verifyWithPrivateKey(policy.serverId, targetUser, generated.privateKeyPem);
    if (!verified.ok) {
      // Undo our own line, then leave the policy untouched. Nothing else was
      // removed, so the previous key is still the only key.
      const undo = await removeKeyLine(client, {
        user: targetUser,
        path: resolvedPath,
        publicKey: generated.publicKey,
        expectedSha256: installedSha,
        password,
      }).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      await prisma.rotationKey.update({ where: { id: row.id }, data: { status: "void", removedAt: new Date() } });
      return fail(
        `The new key was installed but did NOT authenticate as ${targetUser} on ${policy.server.hostname}: ${verified.error}. ` +
          (undo.ok
            ? "The new line was removed again; the previous key is untouched."
            : `WARNING: the new line could not be removed (${undo.error ?? "unknown error"}). It does not authenticate; the previous key still works.`),
        { revision, fingerprint: generated.fingerprint },
      );
    }

    // 4. Only now is the new key current; the old one enters its grace window.
    const now = new Date();
    const graceExpiresAt = new Date(now.getTime() + policy.graceMinutes * 60_000);
    await prisma.$transaction(async (tx) => {
      if (previous) {
        await tx.rotationKey.update({
          where: { id: previous.id },
          data: { status: "previous", supersededBy: row.id, supersededAt: now, graceExpiresAt },
        });
      }
      await tx.rotationKey.update({ where: { id: row.id }, data: { status: "current", installedAt: now } });
    });

    // 5. Optional port move, after the key is proven. Rolls back on failure.
    let port: { ok: boolean; applied?: number; error?: string } = { ok: true };
    if (policy.sshPort && policy.sshPort !== policy.server.sshPort) {
      port = await applySshdPort(client, {
        serverId: policy.serverId,
        user: targetUser,
        privateKeyPem: generated.privateKeyPem,
        newPort: policy.sshPort,
        previousPort: policy.server.sshPort,
        password,
      });
    }

    // 6. Sweep keys whose grace has elapsed. Guarded; never fatal. `graceMinutes:
    //    0` therefore means "remove the old key during this same run", which is
    //    precisely what an operator choosing 0 asks for.
    const sweep = await pruneExpiredKeys(client, {
      policyId: policy.id,
      user: targetUser,
      defaultPath: resolvedPath,
      fileSha: installedSha,
      password,
    });

    const history = await pruneHistory(policy);

    if (!port.ok) {
      // The key rotation itself succeeded and sshd's ports were restored, so the
      // history keeps the new key while the run reports the port step's failure.
      const message =
        `Key rotated to revision ${revision}, but the ssh port change to ${policy.sshPort} failed and the previous port was restored: ${port.error}`.slice(
          0,
          MAX_ERROR_CHARS,
        );
      const updated = await prisma.rotationPolicy.update({
        where: { id: policy.id },
        data: {
          lastRotatedAt: now,
          lastStatus: "failed",
          lastError: message,
          nextRunAt: retryAt(policy.scheduleCron, policy.timezone, now),
          version: { increment: 1 },
        },
      });
      return {
        ok: false,
        serverId: policy.serverId,
        policyId: policy.id,
        policyType: "deploy_keypair",
        source: input.source,
        revision,
        fingerprint: generated.fingerprint,
        supersededFingerprint: previous?.fingerprint,
        removedFingerprint: sweep.removedFingerprints[0],
        previousSshPort: policy.server.sshPort,
        graceExpiresAt: previous ? graceExpiresAt.toISOString() : undefined,
        error: updated.lastError ?? undefined,
        nextRunAt: iso(updated.nextRunAt) ?? undefined,
        version: updated.version,
      };
    }

    const updated = await prisma.rotationPolicy.update({
      where: { id: policy.id },
      data: {
        lastRotatedAt: now,
        nextRunAt: policy.enabled ? computeNextRunAt(policy.scheduleCron, policy.timezone, now) : null,
        lastStatus: "ok",
        // A failed sweep is worth surfacing, but does not make the rotation failed.
        lastError: sweep.note ?? history.note,
        version: { increment: 1 },
      },
    });
    if (port.applied && port.applied !== policy.server.sshPort) {
      await prisma.server.update({ where: { id: policy.serverId }, data: { sshPort: port.applied } });
    }

    return {
      ok: true,
      serverId: policy.serverId,
      policyId: policy.id,
      policyType: "deploy_keypair",
      source: input.source,
      revision,
      fingerprint: generated.fingerprint,
      supersededFingerprint: previous?.fingerprint,
      removedFingerprint: sweep.removedFingerprints[0],
      sshPort: port.applied,
      previousSshPort: port.applied ? policy.server.sshPort : undefined,
      graceExpiresAt: previous ? graceExpiresAt.toISOString() : undefined,
      nextRunAt: iso(updated.nextRunAt) ?? undefined,
      version: updated.version,
    };
  } finally {
    client.end();
  }
}

/** Key-only login attempt with an in-memory private key. Never throws. */
async function verifyWithPrivateKey(
  serverId: number,
  username: string,
  privateKeyPem: string,
  port?: number,
): Promise<{ ok: boolean; error?: string }> {
  try {
    // `useUsername` + `usePrivateKey` is key-only by construction in ssh.service:
    // the stored password is never tried, which is exactly what a verification
    // needs — a key that cannot authenticate must not pass by accident.
    const conn = await connectToServer(serverId, {
      useUsername: username,
      usePrivateKey: privateKeyPem,
      overrideSshPort: port,
    });
    conn.client.end();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Remove one key line, tolerating "already absent". Returns the file's new hash
 * so a caller removing several keys keeps a valid guard for the next removal.
 */
async function removeKeyLine(
  client: Client,
  input: {
    user: string;
    path: string;
    publicKey: string;
    expectedSha256: string | null;
    password: string | null;
  },
): Promise<{
  ok: boolean;
  concurrent: boolean;
  refusedNotEmpty: boolean;
  sha256: string | null;
  error?: string;
}> {
  const result: RemoteScriptResult = await execPreferRoot(
    client,
    buildRotationRemoveScript({
      user: input.user,
      path: input.path,
      publicKey: input.publicKey,
      expectedSha256: input.expectedSha256,
    }),
    input.password ?? undefined,
  );
  if (isConcurrentModification(result.exitCode)) {
    return {
      ok: false,
      concurrent: true,
      refusedNotEmpty: false,
      sha256: null,
      error: "authorized_keys changed during the run, so nothing was removed",
    };
  }
  if (isOnlyKeyRefusal(result.exitCode)) {
    return {
      ok: false,
      concurrent: false,
      refusedNotEmpty: true,
      sha256: null,
      error: `removing it would leave ${input.path} with no key at all`,
    };
  }
  if (result.exitCode !== 0) {
    return { ok: false, concurrent: false, refusedNotEmpty: false, sha256: null, error: describeRemoteFailure(result) };
  }
  return { ok: true, concurrent: false, refusedNotEmpty: false, sha256: parseFileSha(result.stdout) };
}

/**
 * Delete every key whose grace has elapsed.
 *
 * Runs on the SAME connection as the install so the sha256 guard captured earlier
 * is still meaningful; each removal refreshes the guard from the script's own
 * output. Any refusal stops the sweep for this host and leaves a note on the
 * policy rather than retrying blindly — the next run picks it up.
 */
async function pruneExpiredKeys(
  client: Client,
  input: {
    policyId: number;
    user: string;
    defaultPath: string;
    fileSha: string | null;
    password: string | null;
  },
): Promise<{ removedFingerprints: string[]; removedCount: number; note: string | null }> {
  const now = new Date();
  const expired = await prisma.rotationKey.findMany({
    where: {
      policyId: input.policyId,
      status: { in: ["previous", "expired"] },
      graceExpiresAt: { not: null, lte: now },
    },
    orderBy: { revision: "asc" },
    take: MAX_REMOVALS_PER_RUN,
  });
  const removedFingerprints: string[] = [];
  let sha = input.fileSha;
  let watchedPath = input.defaultPath;
  let note: string | null = null;

  for (const key of expired) {
    // Keys installed under a different path need their own fresh guard hash.
    if (key.authorizedKeysPath !== watchedPath || sha === null) {
      watchedPath = key.authorizedKeysPath;
      const probe = await execPreferRoot(
        client,
        buildRotationProbeScript({ user: input.user, path: watchedPath }),
        input.password ?? undefined,
      );
      const parsed = parseProbeOutput(probe.stdout);
      if (!parsed) {
        note = `could not sweep expired keys: ${describeRemoteFailure(probe)}`.slice(0, MAX_ERROR_CHARS);
        break;
      }
      sha = parsed.fileSha256;
    }
    const outcome = await removeKeyLine(client, {
      user: input.user,
      path: key.authorizedKeysPath,
      publicKey: key.publicKey,
      expectedSha256: sha,
      password: input.password,
    }).catch((err: unknown) => ({
      ok: false,
      concurrent: false,
      refusedNotEmpty: false,
      sha256: null,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (!outcome.ok) {
      note = `could not remove expired key ${key.fingerprint}: ${outcome.error}`.slice(0, MAX_ERROR_CHARS);
      break;
    }
    sha = outcome.sha256;
    removedFingerprints.push(key.fingerprint);
    await prisma.rotationKey.update({
      where: { id: key.id },
      data: { status: "expired", removedAt: new Date(), graceExpiresAt: null },
    });
  }
  return { removedFingerprints, removedCount: removedFingerprints.length, note };
}

/** Drop history rows past the policy's retention window. */
async function pruneHistory(policy: PolicyRow): Promise<{ deleted: number; note: string | null }> {
  try {
    if (policy.retention === "days") {
      const cutoff = new Date(Date.now() - policy.retentionDays * 86_400_000);
      const keys = await prisma.rotationKey.deleteMany({
        where: { policyId: policy.id, status: { in: ["expired", "void"] }, createdAt: { lt: cutoff } },
      });
      const passwords = await prisma.serverRotatedPassword.deleteMany({
        where: { serverId: policy.serverId, status: { in: ["expired", "void"] }, createdAt: { lt: cutoff } },
      });
      return { deleted: keys.count + passwords.count, note: null };
    }
    // Count mode: keep the newest N CLOSED rows. `current` and `previous` rows are
    // never deleted here — that would throw away a credential an operator may
    // still need in order to log in.
    const keep = Math.max(1, policy.retentionCount);
    const oldKeys = await prisma.rotationKey.findMany({
      where: { policyId: policy.id, status: { in: ["expired", "void"] } },
      orderBy: { revision: "desc" },
      skip: keep,
      take: 1000,
      select: { id: true },
    });
    const oldPasswords = await prisma.serverRotatedPassword.findMany({
      where: { serverId: policy.serverId, status: { in: ["expired", "void"] } },
      orderBy: { revision: "desc" },
      skip: keep,
      take: 1000,
      select: { id: true },
    });
    let deleted = 0;
    if (oldKeys.length > 0) {
      deleted += (await prisma.rotationKey.deleteMany({ where: { id: { in: oldKeys.map((r) => r.id) } } })).count;
    }
    if (oldPasswords.length > 0) {
      deleted += (await prisma.serverRotatedPassword.deleteMany({
        where: { id: { in: oldPasswords.map((r) => r.id) } },
      })).count;
    }
    return { deleted, note: null };
  } catch (err) {
    return {
      deleted: 0,
      note: `history pruning failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, MAX_ERROR_CHARS),
    };
  }
}

// ── password rotation ──────────────────────────────────────────────────────

async function runPasswordRotation(
  policy: PolicyRow,
  input: RunRotationInput,
  fail: (message: string, extra?: Partial<RotateNowResult>) => Promise<RotateNowResult>,
): Promise<RotateNowResult> {
  // ssh.service authenticates as the inventory user, and RackMap cannot verify a
  // login for some OTHER account's password. Refuse instead of pretending.
  if (input.targetUser && input.targetUser !== policy.server.username) {
    return fail(
      `Password rotation can only change ${policy.server.username}, the account RackMap logs in as. Use a deploy_keypair policy for other accounts.`,
    );
  }
  const length = input.passwordLength ?? ROTATION_DEFAULT_PASSWORD_LENGTH;
  const requireSymbols = input.passwordRequireSymbols ?? true;
  const updateStored = input.updateStoredPassword ?? true;
  const oldPassword = await hostPassword(policy.serverId);

  let client: Client;
  try {
    const conn = await connectToServer(policy.serverId, { overridePassword: oldPassword ?? undefined });
    client = conn.client;
  } catch (err) {
    return fail(
      `Could not connect to ${policy.server.hostname} with the stored credential, so the password cannot be rotated: ${sshErrorToHttp(err).message}`,
    );
  }

  try {
    const previous = await prisma.serverRotatedPassword.findFirst({
      where: { serverId: policy.serverId, status: "current" },
      orderBy: { revision: "desc" },
    });
    const revision = (previous?.revision ?? 0) + 1;
    const secret = generateRotationPassword({ length, requireSymbols });

    const apply = await execPreferRoot(client, buildChpasswdStep(policy.server.username, secret), oldPassword ?? undefined);
    if (apply.exitCode !== 0 || !isChpasswdSuccess(apply.stdout)) {
      return fail(
        `Could not set the password for ${policy.server.username} on ${policy.server.hostname}: ${describeRemoteFailure(apply)}`,
      );
    }

    // Verify a real login with the NEW secret before anything is recorded.
    const verified = await verifyWithPassword(policy.serverId, secret);
    if (!verified.ok) {
      if (oldPassword) {
        await execPreferRoot(client, buildChpasswdStep(policy.server.username, oldPassword), oldPassword).catch(() => {});
      }
      return fail(
        `The new password for ${policy.server.username} did NOT authenticate on ${policy.server.hostname}: ${verified.error}. ` +
          (oldPassword ? "The previous password was restored." : "No stored password was available to restore — set one manually."),
      );
    }

    const now = new Date();
    const fingerprint = passwordFingerprint(secret, fingerprintKey());
    await prisma.$transaction(async (tx) => {
      if (previous) {
        // `previous` IS the grace record for passwords: it stays decryptable (so
        // an operator can recover a lost secret) until retention removes the row.
        await tx.serverRotatedPassword.update({
          where: { id: previous.id },
          data: { status: "previous", supersededBy: null, supersededAt: now },
        });
      }
      await tx.serverRotatedPassword.create({
        data: {
          serverId: policy.serverId,
          revision,
          status: "current",
          passwordEnc: encryptPasswordWithVault(secret),
          fingerprint,
        },
      });
      // `expired` marks a previous password that has aged out of the grace window;
      // it stays decryptable until retention deletes the row.
      const graceCutoff = new Date(now.getTime() - policy.graceMinutes * 60_000);
      await tx.serverRotatedPassword.updateMany({
        where: { serverId: policy.serverId, status: "previous", supersededAt: { lte: graceCutoff } },
        data: { status: "expired" },
      });
      if (updateStored) {
        await tx.server.update({
          where: { id: policy.serverId },
          data: { passwordEnc: encryptPasswordWithVault(secret) },
        });
      }
    });

    const history = await pruneHistory(policy);

    const updated = await prisma.rotationPolicy.update({
      where: { id: policy.id },
      data: {
        lastRotatedAt: now,
        lastStatus: "ok",
        lastError: history.note,
        nextRunAt: policy.enabled ? computeNextRunAt(policy.scheduleCron, policy.timezone, now) : null,
        version: { increment: 1 },
      },
    });

    return {
      ok: true,
      serverId: policy.serverId,
      policyId: policy.id,
      policyType: "vault_password",
      source: input.source,
      revision,
      fingerprint,
      supersededFingerprint: previous?.fingerprint,
      nextRunAt: iso(updated.nextRunAt) ?? undefined,
      version: updated.version,
    };
  } finally {
    client.end();
  }
}

/** Password-only login attempt. Never throws. */
async function verifyWithPassword(serverId: number, password: string): Promise<{ ok: boolean; error?: string }> {
  try {
    // `preferredAuth: "password"` skips both the stored key and the stored
    // password: a deploy key still on the host must not make this check pass
    // while the password itself is wrong.
    const conn = await connectToServer(serverId, { preferredAuth: "password", overridePassword: password });
    conn.client.end();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ── sshd port step ─────────────────────────────────────────────────────────

/**
 * Move sshd to a new port and PROVE the host is reachable there.
 *
 * If the fresh connection on the new port fails, the previous port is restored
 * immediately: an sshd listening only on a port nobody can reach is the one
 * outage this feature could otherwise cause, and the operator is left exactly one
 * error message away from the state they started in.
 */
async function applySshdPort(
  adminClient: Client,
  input: {
    serverId: number;
    user: string;
    privateKeyPem: string;
    newPort: number;
    previousPort: number;
    password: string | null;
  },
): Promise<{ ok: boolean; applied?: number; error?: string }> {
  const res = await execPreferRoot(adminClient, buildRotationPortScript(input.newPort), input.password ?? undefined);
  if (res.exitCode !== 0 || !isPortApplied(res.stdout)) {
    return { ok: false, error: describeRemoteFailure(res) };
  }

  const reached = await verifyWithPrivateKey(input.serverId, input.user, input.privateKeyPem, input.newPort);
  if (reached.ok) return { ok: true, applied: input.newPort };

  const rollback = await execPreferRoot(
    adminClient,
    buildRotationPortScript(input.previousPort),
    input.password ?? undefined,
  ).catch((err: unknown) => ({
    exitCode: -1,
    stdout: "",
    stderr: err instanceof Error ? err.message : String(err),
  }));
  const restored = rollback.exitCode === 0 && isPortApplied(rollback.stdout);
  return {
    ok: false,
    error:
      `${input.newPort} was configured but the host could not be reached on it (${reached.error}). ` +
      (restored ? `Port ${input.previousPort} was restored.` : `ROLLBACK FAILED: ${describeRemoteFailure(rollback as RemoteScriptResult)}`),
  };
}

// ── out-of-band maintenance ────────────────────────────────────────────────

/**
 * Sweep expired keys for a policy that is due for a prune but NOT due for a
 * rotation. Without this, a monthly policy with a 24-hour grace would leave an
 * expired key in authorized_keys for a month.
 *
 * Only lines this engine wrote are touched, and only with the guard, so an
 * unreachable host is skipped rather than failed.
 */
export async function sweepExpiredKeys(policyId: number): Promise<RotateNowResult> {
  const policy = await loadPolicy(policyId);
  const now = new Date();
  const due = await prisma.rotationKey.findMany({
    where: { policyId, status: { in: ["previous", "expired"] }, graceExpiresAt: { not: null, lte: now } },
    orderBy: { revision: "asc" },
    select: { id: true },
  });
  if (due.length === 0) {
    return {
      ok: true,
      serverId: policy.serverId,
      policyId,
      policyType: policy.policyType as RotateNowResult["policyType"],
      source: "sweeper",
    };
  }
  const password = await hostPassword(policy.serverId);
  let client: Client;
  try {
    const conn = await connectToServer(policy.serverId, { overridePassword: password ?? undefined });
    client = conn.client;
  } catch (err) {
    return {
      ok: false,
      serverId: policy.serverId,
      policyId,
      policyType: "deploy_keypair",
      source: "sweeper",
      error: `Sweep skipped, host unreachable: ${sshErrorToHttp(err).message}`.slice(0, MAX_ERROR_CHARS),
    };
  }
  try {
    const sweep = await pruneExpiredKeys(client, {
      policyId,
      user: policy.server.username,
      defaultPath: policy.authorizedKeysPath,
      fileSha: null,
      password,
    });
    return {
      ok: sweep.note === null,
      serverId: policy.serverId,
      policyId,
      policyType: "deploy_keypair",
      source: "sweeper",
      removedFingerprint: sweep.removedFingerprints[0],
      error: sweep.note ?? undefined,
    };
  } catch (err) {
    return {
      ok: false,
      serverId: policy.serverId,
      policyId,
      policyType: "deploy_keypair",
      source: "sweeper",
      error: (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS),
    };
  } finally {
    client.end();
  }
}

/**
 * Operator-initiated "remove this key now".
 *
 * The ONE path that removes a key without waiting for its grace window. There is
 * no successful run to have captured a hash, so the file is re-read immediately
 * and that hash becomes the guard: safe against a partial write, and captured
 * within the same second.
 *
 * A `current` key may be removed — that is how an operator revokes a compromised
 * rotation key — in which case the policy is left with no current key and says so
 * in the UI.
 */
export async function removeRotationKeyNow(input: {
  policyId: number;
  keyId: number;
  removeAuthorizedKeyLine: boolean;
}): Promise<{ removedFromHost: boolean; fingerprint: string; statusBefore: string }> {
  const policy = await loadPolicy(input.policyId);
  const key = await prisma.rotationKey.findFirst({ where: { id: input.keyId, policyId: input.policyId } });
  if (!key) throw new RotationError("NOT_FOUND", `Rotation key ${input.keyId} does not belong to policy ${input.policyId}.`);
  if (key.status === "void" && key.removedAt) {
    return { removedFromHost: false, fingerprint: key.fingerprint, statusBefore: key.status };
  }

  let removedFromHost = false;
  if (input.removeAuthorizedKeyLine) {
    const password = await hostPassword(policy.serverId);
    let client: Client;
    try {
      const conn = await connectToServer(policy.serverId, { overridePassword: password ?? undefined });
      client = conn.client;
    } catch (err) {
      throw new RotationError(
        "HOST_UNREACHABLE",
        `Cannot reach ${policy.server.hostname} to remove the key: ${sshErrorToHttp(err).message}. Retry with removeAuthorizedKeyLine=false to void the record only.`,
      );
    }
    try {
      const user = policy.server.username;
      const probe = await execPreferRoot(
        client,
        buildRotationProbeScript({ user, path: key.authorizedKeysPath }),
        password ?? undefined,
      );
      const parsed = parseProbeOutput(probe.stdout);
      if (!parsed) {
        throw new RotationError(
          "CONFLICT",
          `Could not read ${key.authorizedKeysPath} on ${policy.server.hostname}, so the key was NOT removed: ${describeRemoteFailure(probe)}`,
        );
      }
      const outcome = await removeKeyLine(client, {
        user,
        path: key.authorizedKeysPath,
        publicKey: key.publicKey,
        expectedSha256: parsed.fileSha256,
        password,
      });
      if (!outcome.ok) {
        throw new RotationError(
          "CONFLICT",
          `The key was NOT removed from ${policy.server.hostname}: ${outcome.error}. Nothing was changed; retry with removeAuthorizedKeyLine=false to void the record only.`,
        );
      }
      removedFromHost = true;
    } finally {
      client.end();
    }
  }

  await prisma.rotationKey.update({
    where: { id: key.id },
    data: { status: "void", removedAt: new Date(), graceExpiresAt: null },
  });
  return { removedFromHost, fingerprint: key.fingerprint, statusBefore: key.status };
}

/**
 * Change a host password outside any policy (rotate-now from the server page).
 * History rows are written even when no policy exists, so the audit trail and the
 * "previous password" recovery path always exist.
 */
export async function changeServerPasswordNow(input: {
  serverId: number;
  passwordLength?: number;
  requireSymbols?: boolean;
  updateStoredPassword?: boolean;
}): Promise<RotateNowResult> {
  const server = await prisma.server.findUnique({
    where: { id: input.serverId },
    select: { id: true, hostname: true, username: true, deletedAt: true },
  });
  if (!server || server.deletedAt) {
    throw new RotationError("NOT_FOUND", `Server ${input.serverId} does not exist.`);
  }
  const oldPassword = await hostPassword(input.serverId);
  let client: Client;
  try {
    const conn = await connectToServer(input.serverId, { overridePassword: oldPassword ?? undefined });
    client = conn.client;
  } catch (err) {
    throw new RotationError("HOST_UNREACHABLE", `Cannot authenticate to ${server.hostname}: ${sshErrorToHttp(err).message}`);
  }

  try {
    const policy = await prisma.rotationPolicy.findUnique({ where: { serverId: input.serverId } });
    const previous = await prisma.serverRotatedPassword.findFirst({
      where: { serverId: input.serverId, status: "current" },
      orderBy: { revision: "desc" },
    });
    const revision = (previous?.revision ?? 0) + 1;
    const secret = generateRotationPassword({
      length: input.passwordLength ?? ROTATION_DEFAULT_PASSWORD_LENGTH,
      requireSymbols: input.requireSymbols ?? true,
    });

    const apply = await execPreferRoot(client, buildChpasswdStep(server.username, secret), oldPassword ?? undefined);
    if (apply.exitCode !== 0 || !isChpasswdSuccess(apply.stdout)) {
      throw new RotationError("CONFLICT", `Could not set the password: ${describeRemoteFailure(apply)}`);
    }
    const verified = await verifyWithPassword(input.serverId, secret);
    if (!verified.ok) {
      if (oldPassword) {
        await execPreferRoot(client, buildChpasswdStep(server.username, oldPassword), oldPassword).catch(() => {});
      }
      throw new RotationError("CONFLICT", `The new password did not authenticate and was rolled back: ${verified.error}`);
    }

    const now = new Date();
    const fingerprint = passwordFingerprint(secret, fingerprintKey());
    await prisma.$transaction(async (tx) => {
      if (previous) {
        await tx.serverRotatedPassword.update({ where: { id: previous.id }, data: { status: "previous", supersededAt: now } });
      }
      await tx.serverRotatedPassword.create({
        data: {
          serverId: input.serverId,
          revision,
          status: "current",
          passwordEnc: encryptPasswordWithVault(secret),
          fingerprint,
        },
      });
      if (input.updateStoredPassword ?? true) {
        await tx.server.update({ where: { id: input.serverId }, data: { passwordEnc: encryptPasswordWithVault(secret) } });
      }
    });
    if (policy) {
      await prisma.rotationPolicy.update({
        where: { id: policy.id },
        data: { lastRotatedAt: now, lastStatus: "ok", lastError: null, version: { increment: 1 } },
      });
    }
    return {
      ok: true,
      serverId: input.serverId,
      policyId: policy?.id,
      policyType: "vault_password",
      source: "manual",
      revision,
      fingerprint,
      supersededFingerprint: previous?.fingerprint,
      version: policy?.version,
    };
  } finally {
    client.end();
  }
}

/**
 * Decrypt a rotation key's private half, for the ONE supported purpose: an
 * operator fetching it to un-stick a deploy job. Returns null when neither the
 * vault session key nor the app key can open it. Callers MUST audit the fetch and
 * must never store the value.
 */
export async function revealRotationPrivateKey(keyId: number): Promise<string | null> {
  const key = await prisma.rotationKey.findUnique({ where: { id: keyId }, select: { privateKeyEnc: true } });
  if (!key) throw new RotationError("NOT_FOUND", `Rotation key ${keyId} does not exist.`);
  const viaVault = await decryptPasswordWithVault(key.privateKeyEnc).catch(() => null);
  if (viaVault) return viaVault;
  return decryptSecret(key.privateKeyEnc);
}
