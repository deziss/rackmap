import {
  type BmcCredentialCreateInput,
  type BmcCredentialDto,
  type BmcCredentialUpdateInput,
  type BmcPowerAction,
  type BmcPowerResultDto,
  type BmcSelListResponse,
  type BmcStatusDto,
  type ServerBmcConfigInput,
  expectedPowerStateAfter,
  isDestructiveBmcPowerAction,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { notFound, validationError } from "../../lib/errors.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import { isMspEnabled } from "../../lib/tenant.js";
import { decryptPasswordWithVault, encryptPasswordWithVault } from "../vault.service.js";
import { bmcPowerRequestType, consumeBmcPowerApproval, isBmcPowerRequestType } from "../../lib/bmc-approval.js";
import type { BmcCallOpts, BmcProviderAdapter, BmcTarget } from "./types.js";
import { redfishProvider } from "./redfish.js";
import { ipmiProvider, IPMI_DEFAULT_PORT } from "./ipmitool.js";

/**
 * Service layer for T2-2 out-of-band management.
 *
 * Three responsibilities, and deliberately nothing else:
 *
 *  1. Turn a `serverId` into a `BmcTarget` — read the row, decrypt the BMC
 *     password through the existing vault, decide the TLS posture, and hand the
 *     provider a value with no database concerns in it.
 *  2. Enforce what a permission cannot: a destructive power action needs a valid,
 *     separate, still-in-date approval (lib/bmc-approval.ts).
 *  3. Write the audit row. Every bmc action is audited, reads included, because
 *     "who reached the iDRAC of this box" is exactly the question an incident
 *     review asks.
 *
 * The providers (`redfish.ts`, `ipmitool.ts`) do the remote work and do not throw
 * for anything that is a property of the remote machine; this file therefore does
 * not catch-and-convert what they already turned into a value, and never retries a
 * destructive call.
 */

/** Provider lookup. Adding a vendor means one entry here plus one adapter. */
const PROVIDERS: Record<string, BmcProviderAdapter> = {
  redfish: redfishProvider,
  ipmi: ipmiProvider,
};

/** Provider default port, used when the credential leaves `port` at 0. */
export function defaultPortFor(provider: string): number {
  return provider === "ipmi" ? IPMI_DEFAULT_PORT : 443;
}

/**
 * TLS posture for a Redfish call, in order of how much it should be trusted:
 *
 *   credential `tlsMode: "insecure"` → false  (explicit, per box; the only
 *                                              recommended way to accept a
 *                                              self-signed BMC certificate)
 *   everything else                 → !BMC_TLS_INSECURE_DEFAULT
 *
 * The fleet-wide env switch is the LAST resort and defaults to false, so the
 * default posture is verify-always. When this returns false the outbound guard
 * logs a loud one-time warning and every such probe writes a
 * `bmc.tls_insecure_enabled` audit row, so the deviation is a record and not just
 * a log line an operator scrolled past.
 */
export function resolveTlsVerify(tlsMode: string | null | undefined): boolean {
  if (tlsMode === "insecure") return false;
  return !env.BMC_TLS_INSECURE_DEFAULT;
}

/** A server not wired to a BMC, or wired to a credential that has gone away. */
export class BmcNotConfiguredError extends Error {
  constructor(
    message: string,
    readonly errorCode: string,
  ) {
    super(message);
    this.name = "BmcNotConfiguredError";
  }
}

const credSelect = {
  id: true,
  name: true,
  provider: true,
  port: true,
  username: true,
  passwordEnc: true,
  tlsMode: true,
  redfishSystemId: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Resolves the provider seam for a server. The plaintext password is decrypted
 * only here and only for the duration of one call, and it is carried inside
 * `BmcTarget`, which is never serialised: every DTO in this file is built field by
 * field, so a stray spread cannot leak a chassis password the way `...row` would.
 */
export async function resolveTarget(serverId: number): Promise<{ target: BmcTarget; adapter: BmcProviderAdapter; hostname: string }> {
  const server = await prisma.server.findFirst({
    where: { id: serverId, deletedAt: null },
    select: {
      id: true,
      hostname: true,
      bmcAddress: true,
      bmcCredential: { select: credSelect },
    },
  });
  if (!server) throw notFound("Server");
  const { bmcAddress, bmcCredential: cred } = server;

  if (!bmcAddress) {
    throw new BmcNotConfiguredError("This server has no BMC address configured. Set one under Out-of-band management.", "NO_BMC_ADDRESS");
  }
  if (!cred) {
    throw new BmcNotConfiguredError("This server's BMC has no credential attached. Attach one under Out-of-band management.", "NO_BMC_CREDENTIAL");
  }
  const adapter = PROVIDERS[cred.provider];
  if (!adapter) {
    throw new BmcNotConfiguredError(`Unsupported BMC provider "${cred.provider}".`, "UNSUPPORTED_PROVIDER");
  }

  // Decrypt with the caller's vault session if there is one (the request context
  // is ambient — see lib/vault-context.ts), else fall to the system session. A
  // locked vault is a real, retryable state and is reported as such rather than
  // collapsing into "wrong password".
  let password: string | null = null;
  if (cred.passwordEnc) {
    try {
      password = await decryptPasswordWithVault(cred.passwordEnc);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const locked = /locked/i.test(msg);
      throw new BmcNotConfiguredError(
        locked
          ? "The credential vault is locked, so RackMap cannot read this BMC password. Unlock the vault and retry."
          : "The stored BMC password could not be decrypted. Re-enter the credential.",
        locked ? "VAULT_LOCKED" : "CREDENTIAL_UNDECRYPTABLE",
      );
    }
  }

  return {
    hostname: server.hostname,
    adapter,
    target: {
      serverId,
      address: bmcAddress,
      provider: cred.provider === "ipmi" ? "ipmi" : "redfish",
      port: cred.port > 0 ? cred.port : defaultPortFor(cred.provider),
      username: cred.username,
      password,
      tlsVerify: resolveTlsVerify(cred.tlsMode),
      redfishSystemId: cred.redfishSystemId,
    },
  };
}

// ─── Status ──────────────────────────────────────────────────────────────────

/**
 * On-demand status probe, audited as `bmc.status_probe` because it is a live round
 * trip to a management controller — not the same class of read as loading the
 * inventory table.
 *
 * A server with no BMC configured is a 404 with a reason
 * (`BmcNotConfiguredError`). A BMC that is down, refusing the login, or answering
 * with nonsense is a **200 with `reachable: false`**: the panel has to render
 * that, and the operator who cannot reach a host is exactly the one who needs to
 * see why.
 */
export async function getBmcStatus(serverId: number, ctx: AuditCtx, opts?: BmcCallOpts): Promise<BmcStatusDto> {
  const { target, adapter, hostname } = await resolveTarget(serverId);
  const result = await adapter.status(target, opts);

  await writeAuditDirect({
    ctx,
    category: "security",
    // A policy refusal gets its own action so a guard bug is greppable rather
    // than hidden among ordinary failed probes.
    action: result.errorCode === "OUTBOUND_BLOCKED" ? "bmc.target_blocked" : "bmc.status_probe",
    entity: "server",
    entityId: String(serverId),
    after: {
      hostname,
      provider: target.provider,
      reachable: result.reachable,
      powerState: result.powerState,
      errorCode: result.errorCode,
      // The address is deliberately absent: the audit log is a broad-read
      // artefact and an out-of-band network is not something to publish in it.
      // The blocked message names the env var, which is the actionable part.
    },
  });

  // A TLS downgrade gets its own row, separate from the probe, so a query can
  // list "boxes where BMC TLS verification is off" without parsing probe results.
  if (target.provider === "redfish" && !target.tlsVerify) {
    await writeAuditDirect({
      ctx,
      category: "security",
      action: "bmc.tls_insecure_enabled",
      entity: "server",
      entityId: String(serverId),
      after: { hostname, source: env.BMC_TLS_INSECURE_DEFAULT ? "BMC_TLS_INSECURE_DEFAULT" : "credential tlsMode=insecure" },
    });
  }

  return {
    serverId,
    bmcAddress: target.address,
    provider: target.provider,
    reachable: result.reachable,
    powerState: result.powerState,
    reason: result.reason,
    powerSupplyState: result.powerSupplyState,
    health: result.health,
    sensors: result.sensors,
    errorCode: result.errorCode,
    checkedAt: new Date().toISOString(),
  };
}

// ─── Power ───────────────────────────────────────────────────────────────────

export interface BmcPowerCaller {
  user: { id: string; email: string; role: string };
  audit: AuditCtx;
}

/**
 * Send a chassis power action.
 *
 * The ORDER OF OPERATIONS is the security model, so it is spelled out:
 *
 *   1. resolve the target (a 404 happens first — never probe an unwired server),
 *   2. if the action is destructive, CONSUME an approval, BEFORE any packet is
 *      sent. An unapproved destructive action must not so much as confirm
 *      reachability: `off` is the thing an attacker wants and a probe is free,
 *   3. send exactly one action,
 *   4. read the state back once,
 *   5. audit — always, on both the accepted and the refused path, carrying the
 *      approval id when one was consumed.
 *
 * A consumed approval is NOT refunded when the BMC refuses. The alternative lets
 * anyone who can cause a BMC failure reuse one approval forever; the cost of the
 * chosen behaviour is that an operator asks again, which is what the queue is for.
 *
 * `reason` is required by the UI for the destructive three and stored forever in
 * the audit row. It is not enforced non-empty server-side: the human gate is the
 * second admin's approval, and a genuinely rushed operator must not be stopped by
 * a text field.
 */
export async function requestBmcPower(
  serverId: number,
  action: BmcPowerAction,
  reason: string | undefined,
  caller: BmcPowerCaller,
  opts?: BmcCallOpts,
): Promise<BmcPowerResultDto> {
  const { target, adapter, hostname } = await resolveTarget(serverId);
  const destructive = isDestructiveBmcPowerAction(action);

  let approvalId: number | null = null;
  if (destructive) {
    try {
      const approval = await consumeBmcPowerApproval({ action, serverId, userId: caller.user.id });
      approvalId = approval.approvalId;
    } catch (err) {
      await writeAuditDirect({
        ctx: caller.audit,
        category: "security",
        action: "bmc.power_denied",
        entity: "server",
        entityId: String(serverId),
        after: {
          hostname,
          action,
          destructive: true,
          requestedReason: reason ?? null,
          needsApprovalType: bmcPowerRequestType(action),
          why: err instanceof Error ? err.message : String(err),
        },
      });
      throw err;
    }
  }

  const before = await adapter.status(target, opts);
  const result = await adapter.power(target, action, opts);

  await writeAuditDirect({
    ctx: caller.audit,
    category: "security",
    action: "bmc.power_action",
    entity: "server",
    entityId: String(serverId),
    after: {
      hostname,
      provider: target.provider,
      action,
      destructive,
      accepted: result.accepted,
      powerStateBefore: before.powerState,
      powerStateAfter: result.powerStateAfter,
      errorCode: result.errorCode,
      reason: result.reason,
      // Set for the destructive three, null for a power-on — precisely the
      // distinction someone reviewing the log wants.
      approvalId,
      requestedReason: reason ?? null,
    },
  });

  return {
    serverId,
    action,
    verified: result.accepted && result.powerStateAfter === expectedPowerStateAfter(action),
    powerStateBefore: before.powerState,
    powerStateAfter: result.powerStateAfter,
    reason: result.reason,
    approvalId,
    audited: true,
  };
}

// ─── SEL ─────────────────────────────────────────────────────────────────────

/** Fetch the System Event Log. Audited: it is a live round trip to the BMC. */
export async function getBmcSel(serverId: number, limit: number, ctx: AuditCtx, opts?: BmcCallOpts): Promise<BmcSelListResponse> {
  const { target, adapter, hostname } = await resolveTarget(serverId);
  const result = await adapter.sel(target, Math.min(limit, env.BMC_SEL_MAX_ENTRIES), opts);

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "bmc.sel_read",
    entity: "server",
    entityId: String(serverId),
    after: {
      hostname,
      provider: target.provider,
      ok: result.ok,
      entryCount: result.entries.length,
      truncated: result.truncated,
      errorCode: result.errorCode,
    },
  });

  return {
    serverId,
    ok: result.ok,
    reason: result.reason,
    entries: result.entries,
    truncated: result.truncated,
    checkedAt: new Date().toISOString(),
  };
}

// ─── Credentials ─────────────────────────────────────────────────────────────

/**
 * Row → DTO, built field by field rather than by spreading the row, for the same
 * reason `toDto` in server.service.ts deletes `passwordEnc`: a spread is one
 * schema change away from returning a chassis password. `hasPassword` is the only
 * thing a client ever learns about the secret.
 */
function credentialDto(row: {
  id: number;
  name: string;
  provider: string;
  port: number;
  username: string;
  passwordEnc: string | null;
  tlsMode: string | null;
  redfishSystemId: string | null;
  createdAt: Date;
  updatedAt: Date;
  serverCount?: number;
}): BmcCredentialDto {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider === "ipmi" ? "ipmi" : "redfish",
    port: row.port > 0 ? row.port : defaultPortFor(row.provider),
    username: row.username,
    hasPassword: row.passwordEnc !== null,
    tlsMode: row.tlsMode === "insecure" ? "insecure" : null,
    redfishSystemId: row.redfishSystemId,
    serverCount: row.serverCount ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Non-secret projection of a credential row, for the audit log. */
function credentialAuditView(row: {
  id: number;
  name: string;
  provider: string;
  port: number;
  username: string;
  passwordEnc: string | null;
  tlsMode: string | null;
  redfishSystemId: string | null;
}): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    port: row.port,
    username: row.username,
    tlsMode: row.tlsMode,
    redfishSystemId: row.redfishSystemId,
    hasPassword: row.passwordEnc !== null,
  };
}

export async function listBmcCredentials(tenantId: number | null = null): Promise<{ items: BmcCredentialDto[] }> {
  const rows = await prisma.bmcCredential.findMany({
    where: tenantId !== null ? { tenantId } : {},
    orderBy: { name: "asc" },
    select: { ...credSelect, _count: { select: { servers: true } } },
  });
  return { items: rows.map((r) => credentialDto({ ...r, serverCount: r._count.servers })) };
}

export async function createBmcCredential(input: BmcCredentialCreateInput, ctx: AuditCtx, sessionToken?: string, tenantId: number | null = null): Promise<BmcCredentialDto> {
  const created = await prisma.bmcCredential.create({
    data: {
      name: input.name,
      provider: input.provider,
      port: input.port ?? 0,
      username: input.username,
      // Envelope-encrypted exactly like a server SSH password: the caller's vault
      // DEK when unlocked, else the system session, else APP_ENCRYPTION_KEY. So a
      // BMC password uses the same AES-256-GCM vault the SSH vault does.
      passwordEnc: input.password ? encryptPasswordWithVault(input.password, sessionToken) : null,
      // TLS settings have no meaning for IPMI; storing them would suggest they do.
      tlsMode: input.provider === "redfish" ? (input.tlsMode ?? null) : null,
      redfishSystemId: input.provider === "redfish" ? (input.redfishSystemId ?? null) : null,
      ...(tenantId !== null ? { tenantId } : {}),
    },
    select: credSelect,
  });

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "bmc.credential_create",
    entity: "bmc_credential",
    entityId: String(created.id),
    after: credentialAuditView(created),
  });

  return credentialDto(created);
}

export async function updateBmcCredential(
  id: number,
  input: BmcCredentialUpdateInput,
  ctx: AuditCtx,
  sessionToken?: string,
): Promise<BmcCredentialDto> {
  const existing = await prisma.bmcCredential.findUnique({ where: { id } });
  if (!existing) throw notFound("BMC credential");

  const provider = input.provider ?? existing.provider;

  // A provider switch would silently change which interface every wired server
  // drives, so it is refused while any server points at the row.
  if (input.provider !== undefined && input.provider !== existing.provider) {
    const used = await prisma.server.count({ where: { bmcCredentialId: id } });
    if (used > 0) {
      throw validationError(
        `This credential is used by ${used} server(s). Detach them before changing its provider — a credential that silently changes protocol would make those servers drive the wrong interface.`,
      );
    }
  }

  const data: Record<string, unknown> = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.provider !== undefined) data.provider = input.provider;
  if (input.port !== undefined) data.port = input.port;
  if (input.username !== undefined) data.username = input.username;
  // undefined = unchanged, null = clear, string = re-encrypt — the identical
  // convention server.service.ts uses, so PATCH semantics do not differ per
  // credential type.
  if (input.password !== undefined) {
    data.passwordEnc = input.password === null ? null : encryptPasswordWithVault(input.password, sessionToken);
  }
  if (input.tlsMode !== undefined) data.tlsMode = provider === "redfish" ? input.tlsMode : null;
  if (input.redfishSystemId !== undefined) data.redfishSystemId = provider === "redfish" ? input.redfishSystemId : null;

  const updated = await prisma.bmcCredential.update({ where: { id }, data, select: credSelect });
  const usedBy = await prisma.server.count({ where: { bmcCredentialId: id } });

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "bmc.credential_update",
    entity: "bmc_credential",
    entityId: String(id),
    before: credentialAuditView(existing),
    after: {
      ...credentialAuditView(updated),
      // The thing an auditor actually wants: an explicit, attributable record that
      // certificate verification was switched off (or back on).
      tlsModeChanged: input.tlsMode !== undefined ? input.tlsMode : undefined,
      passwordChanged: input.password !== undefined,
      usedBy,
    },
  });

  return credentialDto({ ...updated, serverCount: usedBy });
}

export async function deleteBmcCredential(id: number, ctx: AuditCtx): Promise<{ ok: true }> {
  const existing = await prisma.bmcCredential.findUnique({
    where: { id },
    select: { id: true, name: true, provider: true, username: true, tlsMode: true },
  });
  if (!existing) throw notFound("BMC credential");

  const attached = await prisma.server.count({ where: { bmcCredentialId: id, deletedAt: null } });
  if (attached > 0) {
    throw validationError(
      `${attached} server(s) still use "${existing.name}". Detach them first — deleting it would silently take those boxes out-of-band dark.`,
    );
  }

  await prisma.bmcCredential.delete({ where: { id } });
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "bmc.credential_delete",
    entity: "bmc_credential",
    entityId: String(id),
    before: { name: existing.name, provider: existing.provider, username: existing.username, tlsMode: existing.tlsMode },
  });
  return { ok: true };
}

// ─── Wiring a server to a BMC ────────────────────────────────────────────────

/**
 * Attach/detach a server's out-of-band interface.
 *
 * Deliberately NOT part of `PATCH /servers/:id`. `server.update` is held by
 * editors and reached by automation; letting it set `bmcAddress` would mean
 * "can edit inventory" could aim a server at an attacker-chosen chassis address
 * with an attacker-chosen credential — i.e. escalate into power control. So the
 * wiring is its own route behind `bmc.manage` (admin only) and is audited as a BMC
 * change, not an inventory edit.
 *
 * An address not on `BMC_OUTBOUND_ALLOWLIST` may be *stored* — operators
 * pre-stage inventory — but every use refuses it, naming the allowlist. That is
 * the same two-key property as the https lane: the permission AND an entry an
 * operator wrote.
 */
export async function setServerBmc(
  serverId: number,
  input: ServerBmcConfigInput,
  ctx: AuditCtx,
): Promise<{ bmcAddress: string | null; bmcCredentialId: number | null }> {
  const server = await prisma.server.findFirst({
    where: { id: serverId, deletedAt: null },
    select: { id: true, hostname: true, tenantId: true, bmcAddress: true, bmcCredentialId: true },
  });
  if (!server) throw notFound("Server");

  const mspOn = await isMspEnabled();
  const credentialId = input.bmcCredentialId ?? null;
  if (credentialId !== null) {
    const cred = await prisma.bmcCredential.findUnique({ where: { id: credentialId }, select: { id: true, provider: true, tenantId: true } });
    // MSP: another client's credential does not exist as far as this server is
    // concerned (same wording as a missing row).
    if (!cred || (mspOn && cred.tenantId !== server.tenantId)) {
      throw validationError("That BMC credential does not exist.");
    }
  }
  if (input.bmcAddress !== null && credentialId === null && server.bmcCredentialId === null) {
    throw validationError("An address and a credential are both needed to enable out-of-band management. Choose a credential.");
  }

  const address = input.bmcAddress ?? null;
  await prisma.server.update({ where: { id: serverId }, data: { bmcAddress: address, bmcCredentialId: credentialId } });

  await writeAuditDirect({
    ctx,
    category: "security",
    action: "bmc.config_update",
    entity: "server",
    entityId: String(serverId),
    before: { bmcAddress: server.bmcAddress, bmcCredentialId: server.bmcCredentialId },
    after: { bmcAddress: address, bmcCredentialId: credentialId, hostname: server.hostname },
  });

  return { bmcAddress: address, bmcCredentialId: credentialId };
}

/**
 * Used by the access-request route: an approval request for out-of-band power is
 * only meaningful for a server that actually has a BMC, so the queue cannot fill
 * up with approvals that could never be honoured.
 */
export async function assertServerHasBmc(serverId: number): Promise<void> {
  const server = await prisma.server.findFirst({ where: { id: serverId, deletedAt: null }, select: { bmcAddress: true } });
  if (!server) throw notFound("Server");
  if (!server.bmcAddress) {
    throw validationError("This server has no BMC address, so there is nothing to approve an out-of-band action for.");
  }
}

/** True when an access-request type belongs to the BMC power family. */
export function isBmcApprovalType(type: string): boolean {
  return isBmcPowerRequestType(type);
}

/** Routes use this so "not wired up" is a 404/409 with a reason, never a 500. */
export function bmcNotConfiguredToHttp(err: unknown): { status: 404 | 409; code: string; message: string } | null {
  if (err instanceof BmcNotConfiguredError) {
    return { status: err.errorCode === "VAULT_LOCKED" ? 409 : 404, code: err.errorCode, message: err.message };
  }
  return null;
}
