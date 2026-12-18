import { prisma } from "../../db.js";
import { conflict, notFound, validationError } from "../../lib/errors.js";
import { currentVaultSessionToken } from "../../lib/vault-context.js";
import { OutboundBlockedError, checkOutboundUrl } from "../../lib/outbound-http.js";
import { decryptPasswordWithVault, encryptPasswordWithVault } from "../vault.service.js";
import type { NetBoxTarget } from "@prisma/client";
import type { AuditCtx } from "../../lib/audit.js";
import { writeAuditDirect } from "../../lib/audit.js";
import type { NetBoxTargetDto, NetBoxTargetCreateInput, NetBoxTestResultDto } from "@inv/shared";
import { createNetBoxClient, normalizeNetBoxBaseUrl, type NetBoxClientConfig } from "./netbox.client.js";

/**
 * NetBox target CRUD (T3-A).
 *
 * ── The token ────────────────────────────────────────────────────────────────
 * A NetBox API token is a WRITE credential for a production CMDB. It is sealed
 * with the same vault envelope as BMC passwords (encryptPasswordWithVault), is
 * never returned by any endpoint (DTO carries `hasToken`), cannot be revealed
 * (there is no reveal route — replace it or clear it), and the plaintext exists
 * only in memory for the duration of one operation.
 *
 * ── The URL ──────────────────────────────────────────────────────────────────
 * A target URL is untrusted operator input pointing at an internal system, so
 * it is guard-checked at SAVE time (a blocked URL never enters the DB, and the
 * operator learns why immediately) and again, independently, on every single
 * request by the outbound layer itself. Saving cannot weaken the guard.
 */

/** Guard-check a base URL for saving. Throws validationError with the reason. */
export function assertBaseUrlAllowed(baseUrl: string): string {
  let normalized: string;
  try {
    normalized = normalizeNetBoxBaseUrl(baseUrl);
  } catch {
    throw validationError("Enter a valid NetBox base URL, e.g. https://netbox.example.com");
  }
  try {
    // Check the API root specifically: that is what will be requested.
    checkOutboundUrl(`${normalized}/api/status/`, "netbox");
  } catch (err) {
    if (err instanceof OutboundBlockedError) {
      throw validationError(`NetBox refused by the outbound policy: ${err.message}. Add the instance to NETBOX_ALLOWED_CIDRS and restart.`);
    }
    throw err;
  }
  return normalized;
}

/** DTO projection. NEVER include tokenEnc anywhere. */
export function toTargetDto(t: NetBoxTarget): NetBoxTargetDto {
  return {
    id: t.id,
    name: t.name,
    baseUrl: t.baseUrl,
    hasToken: t.tokenEnc !== null,
    siteMapping: (t.siteMappingJson as Record<string, string> | null) ?? null,
    deviceRoleName: t.deviceRoleName,
    enabled: t.enabled,
    netboxVersion: t.netboxVersion,
    lastCheckAt: t.lastCheckAt?.toISOString() ?? null,
    lastCheckOk: t.lastCheckOk,
    lastCheckNote: t.lastCheckNote,
    lastSyncRunId: t.lastSyncRunId,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

function auditTargetFields(t: Partial<NetBoxTarget> & { hasToken?: boolean }) {
  // Built by hand: `redact()` only knows password-shaped keys; a tokenEnc blob
  // must never reach audit, so it is not copied at all.
  const out: Record<string, unknown> = {};
  if (t.name !== undefined) out.name = t.name;
  if (t.baseUrl !== undefined) out.baseUrl = t.baseUrl;
  if (t.deviceRoleName !== undefined) out.deviceRoleName = t.deviceRoleName;
  if (t.enabled !== undefined) out.enabled = t.enabled;
  if (t.siteMappingJson !== undefined) out.siteMapping = t.siteMappingJson;
  if (t.hasToken !== undefined) out.hasToken = t.hasToken;
  return out;
}

export async function listTargets(): Promise<NetBoxTargetDto[]> {
  const rows = await prisma.netBoxTarget.findMany({ orderBy: { id: "asc" } });
  return rows.map(toTargetDto);
}

export async function getTarget(id: number): Promise<NetBoxTarget> {
  const t = await prisma.netBoxTarget.findUnique({ where: { id } });
  if (!t) throw notFound("NetBox target");
  return t;
}

export async function createTarget(input: NetBoxTargetCreateInput, ctx: AuditCtx): Promise<NetBoxTargetDto> {
  const baseUrl = assertBaseUrlAllowed(input.baseUrl);
  const name = input.name.trim();
  const tokenEnc = input.token ? encryptPasswordWithVault(input.token, currentVaultSessionToken()) : null;
  try {
    const row = await prisma.netBoxTarget.create({
      data: {
        name,
        baseUrl,
        tokenEnc,
        siteMappingJson: input.siteMapping ?? undefined,
        deviceRoleName: input.deviceRoleName ?? null,
        enabled: input.enabled ?? true,
      },
    });
    await writeAuditDirect({
      ctx,
      category: "data",
      action: "netbox.target_create",
      entity: "netbox_target",
      entityId: String(row.id),
      before: null,
      after: auditTargetFields({ ...row, tokenEnc: undefined, hasToken: row.tokenEnc !== null }),
    });
    return toTargetDto(row);
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") throw conflict(`A NetBox target named "${name}" already exists.`);
    throw err;
  }
}

export async function updateTarget(
  id: number,
  input: Partial<NetBoxTargetCreateInput> & { token?: string | null; siteMapping?: Record<string, string> | null },
  ctx: AuditCtx,
): Promise<NetBoxTargetDto> {
  const existing = await getTarget(id);
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) data.name = input.name.trim();
  if (input.baseUrl !== undefined) data.baseUrl = assertBaseUrlAllowed(input.baseUrl);
  if (input.deviceRoleName !== undefined) data.deviceRoleName = input.deviceRoleName;
  if (input.enabled !== undefined) data.enabled = input.enabled;
  if (input.siteMapping !== undefined) data.siteMappingJson = input.siteMapping ?? undefined;
  if (input.token !== undefined) {
    // null/"" clears the token; a string replaces it. There is deliberately no
    // way to read the old one back, so a replace sends the new one.
    data.tokenEnc = input.token ? encryptPasswordWithVault(input.token, currentVaultSessionToken()) : null;
  }
  let row: NetBoxTarget;
  try {
    row = await prisma.netBoxTarget.update({ where: { id }, data });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") throw conflict(`A NetBox target named "${String(data.name)}" already exists.`);
    if ((err as { code?: string }).code === "P2025") throw notFound("NetBox target");
    throw err;
  }
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "netbox.target_update",
    entity: "netbox_target",
    entityId: String(row.id),
    before: auditTargetFields({ ...existing, tokenEnc: undefined, hasToken: existing.tokenEnc !== null }),
    after: auditTargetFields({ ...row, tokenEnc: undefined, hasToken: row.tokenEnc !== null }),
  });
  return toTargetDto(row);
}

export async function deleteTarget(id: number, ctx: AuditCtx): Promise<void> {
  const existing = await getTarget(id);
  // Map rows and runs cascade with the target: the remote ids become meaningless
  // without the token to act on them. Nothing is deleted IN NetBox.
  await prisma.netBoxTarget.delete({ where: { id } });
  await writeAuditDirect({
    ctx,
    category: "data",
    action: "netbox.target_delete",
    entity: "netbox_target",
    entityId: String(id),
    before: auditTargetFields({ ...existing, tokenEnc: undefined, hasToken: existing.tokenEnc !== null }),
    after: null,
  });
}

/**
 * Decrypt the target's token for ONE operation. Throws validationError when the
 * vault is locked — a background sync then fails loudly instead of writing with
 * no credential.
 */
export async function openTargetToken(target: NetBoxTarget): Promise<string> {
  if (!target.tokenEnc) throw validationError("This target has no API token. Set one before syncing.");
  const pt = await decryptPasswordWithVault(target.tokenEnc, currentVaultSessionToken());
  if (pt === null) throw validationError("Vault is locked. Unlock it to use this target's NetBox token.");
  return pt;
}

/** Build a client for one target (decrypts the token for this call only). */
export async function clientForTarget(target: NetBoxTarget, policy?: NetBoxClientConfig["policy"]): Promise<ReturnType<typeof createNetBoxClient>> {
  const token = await openTargetToken(target);
  return createNetBoxClient({ baseUrl: target.baseUrl, token, policy });
}

/**
 * "Test connection": probe /api/status/, persist the verdict on the target, and
 * audit both outcomes (a refused connection is a security-relevant event:
 * netbox.target_blocked when the outbound guard made the call never happen).
 */
export async function testTarget(id: number, ctx: AuditCtx, policy?: NetBoxClientConfig["policy"]): Promise<NetBoxTestResultDto> {
  const target = await getTarget(id);
  let result: NetBoxTestResultDto;
  let blocked = false;
  try {
    const client = await clientForTarget(target, policy);
    result = await client.probe();
    blocked = result.errorCode === "OUTBOUND_BLOCKED";
  } catch (err) {
    // A locked vault or missing token is an operator-fixable local state, not a
    // remote event; it still gets reported truthfully.
    const msg = err instanceof Error ? err.message : "Could not build a client for this target.";
    result = { ok: false, version: null, errorCode: "LOCAL_UNAVAILABLE", reason: msg, warnings: [], checkedAt: new Date().toISOString() };
  }
  const note = result.ok ? result.version ? `Reachable, NetBox ${result.version}` : "Reachable" : `${result.errorCode ?? "ERROR"}: ${result.reason ?? "unreachable"}`.slice(0, 300);
  const row = await prisma.netBoxTarget.update({
    where: { id },
    data: {
      netboxVersion: result.version,
      lastCheckAt: new Date(result.checkedAt),
      lastCheckOk: result.ok,
      lastCheckNote: note,
    },
  });
  await writeAuditDirect({
    ctx,
    category: "data",
    action: blocked ? "netbox.target_blocked" : "netbox.target_test",
    entity: "netbox_target",
    entityId: String(id),
    before: null,
    // Only the verdict — never the base URL's host detail beyond what is already
    // stored on the target, never anything derived from the token.
    after: { ok: result.ok, errorCode: result.errorCode, version: result.version, blockedByPolicy: blocked },
  });
  void row;
  return result;
}
