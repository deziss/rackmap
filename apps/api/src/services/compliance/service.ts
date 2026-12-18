import type { Prisma } from "@prisma/client";
import {
  CompliancePolicyCheck,
  COMPLIANCE_SCOPES,
  type ComplianceEvidence,
  type ComplianceCheckKind,
  type CompliancePolicyDto,
  type ComplianceResultDto,
  type ComplianceScanResponse,
  type ComplianceSeverity,
  type ComplianceStatus,
  type ComplianceViolationDto,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { notFound } from "../../lib/errors.js";
import { connectToServer, SshError, sshErrorToHttp } from "../ssh.service.js";
import {
  describeRemoteFailure,
  execPreferRoot,
  RemoteFailureError,
  remoteFailureToHttp,
  type RemoteScriptResult,
} from "../remote-exec.service.js";
import { evaluateCheck, type CheckOutcome } from "./check-engine.js";
import { ComplianceProbeError, parseComplianceTranscript } from "./transcript.js";
import { COMPLIANCE_MAX_OUTPUT_BYTES, COMPLIANCE_PROBE_SCRIPT } from "./probe-script.js";
import { appliesToHost, loadHostAttributes, resolveApplicableServerIds, type HostAttributes } from "./applicability.js";
import { isMspEnabled } from "../../lib/tenant.js";

/**
 * Compliance scanning: run the FIXED probe on a host, evaluate every enabled
 * policy that applies to it, store one verdict row per (policy, host) and open
 * or close violations on the transitions.
 *
 * The same reasoning as drift applies to the DB half: it runs under a per-host
 * advisory lock so a manual "Scan now" racing the scheduled sweep cannot open
 * the same violation twice or interleave verdict rows.
 *
 * LICENSE GATE: none, following the Tier-1 precedent recorded in
 * modules/gpu/gpu.routes.ts and modules/drift/drift.routes.ts — the roadmap
 * gates on scale and governance, not on monitoring depth, and compliance
 * policies read data the install already collects. drift_detection is a
 * separate licence feature for drift SNAPSHOTS; this feature is not drift and
 * adds no 13th LicenseFeature.
 */

const SCAN_TIMEOUT_MS = 120_000;

/** Per-host scan concurrency for fleet sweeps. */
const FLEET_CONCURRENCY = 5;

/** First key of pg_advisory_xact_lock(int, int); the second is the server id. */
const COMPLIANCE_LOCK_NAMESPACE = 0x0c02b1e;

/**
 * Policy parsing (stored JSON → typed check; malformed reads as unusable)
 * ---------------------------------------------------------------------------*/

/** Stored checkArgs back to a typed check. Returns null when corrupt (never guesses). */
export function asPolicyCheck(checkKind: unknown, checkArgs: unknown): CompliancePolicyCheck | null {
  if (typeof checkKind !== "string") return null;
  const parsed = CompliancePolicyCheck.safeParse({ kind: checkKind, ...((checkArgs && typeof checkArgs === "object" && !Array.isArray(checkArgs) ? checkArgs : {}) as object) });
  return parsed.success ? parsed.data : null;
}

export function jsonScopeValues(v: Prisma.JsonValue): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

// ---------------------------------------------------------------------------
// DTO mapping
// ---------------------------------------------------------------------------

type PolicyRow = Prisma.CompliancePolicyGetPayload<object>;
type ResultRow = Prisma.ComplianceCheckResultGetPayload<{
  include: { policy: true; server: { select: { id: true; hostname: true } } };
}>;

export function asEvidence(v: unknown): ComplianceEvidence {
  const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const e: ComplianceEvidence = {
    command: typeof o.command === "string" ? o.command : "(no command recorded)",
    rawTruncated: o.rawTruncated === true,
    interpretation: typeof o.interpretation === "string" ? o.interpretation : "no interpretation recorded",
  };
  if (typeof o.reason === "string") e.reason = o.reason;
  return e;
}

function isStatus(v: string): v is ComplianceStatus {
  return v === "pass" || v === "fail" || v === "unsupported" || v === "unknown";
}
function isSeverity(v: string): v is ComplianceSeverity {
  return v === "info" || v === "warning" || v === "critical";
}
function isKind(v: string): v is ComplianceCheckKind {
  return v === "sshd_option" || v === "ntp_synchronized" || v === "timezone";
}

export function toComplianceResultDto(row: ResultRow): ComplianceResultDto {
  return {
    id: Number(row.id),
    policyId: row.policyId,
    policyName: row.policy.name,
    checkKind: isKind(row.policy.checkKind) ? row.policy.checkKind : "sshd_option",
    severity: isSeverity(row.policy.severity) ? row.policy.severity : "warning",
    serverId: row.serverId,
    hostname: row.server.hostname,
    status: isStatus(row.status) ? row.status : "unknown",
    evidence: asEvidence(row.evidence),
    checkedAt: row.checkedAt.toISOString(),
  };
}

export function toViolationDto(row: {
  id: bigint;
  policyId: number;
  policy: { name: string; severity: string };
  serverId: number;
  server: { hostname: string };
  fromStatus: string;
  evidence: unknown;
  detectedAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
}): ComplianceViolationDto {
  return {
    id: Number(row.id),
    policyId: row.policyId,
    policyName: row.policy.name,
    severity: isSeverity(row.policy.severity) ? row.policy.severity : "warning",
    serverId: row.serverId,
    hostname: row.server.hostname,
    fromStatus: row.fromStatus,
    evidence: asEvidence(row.evidence),
    detectedAt: row.detectedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
  };
}

export async function toPolicyDto(row: PolicyRow, hostCache?: HostAttributes[]): Promise<CompliancePolicyDto> {
  const mspOn = await isMspEnabled();
  const sc = policyScope(row, mspOn);
  const applicable = hostCache
    ? hostCache.filter((h) => appliesToHost(sc, h)).length
    : (await resolveApplicableServerIds(sc)).length;
  const [counts, open] = await Promise.all([
    prisma.complianceCheckResult.groupBy({ by: ["status"], where: { policyId: row.id }, _count: { _all: true } }),
    prisma.complianceViolation.count({ where: { policyId: row.id, resolvedAt: null } }),
  ]);
  const c = { pass: 0, fail: 0, unsupported: 0, unknown: 0 };
  for (const g of counts) if (isStatus(g.status)) c[g.status] = g._count._all;
  const last = await prisma.complianceCheckResult.findFirst({ where: { policyId: row.id }, orderBy: { checkedAt: "desc" }, select: { checkedAt: true } });
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    check: asPolicyCheck(row.checkKind, row.checkArgs) ?? { kind: "ntp_synchronized" },
    scope: COMPLIANCE_SCOPES.includes(policyScope(row).scope) ? policyScope(row).scope : "all",
    scopeValues: policyScope(row).scopeValues,
    severity: policyScopeSeverity(row),
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdByEmail: null, // filled lazily below only where needed
    updatedByEmail: null,
    counts: { ...c, applicable, openViolations: open, lastCheckedAt: last?.checkedAt.toISOString() ?? null },
  };
}

/** mspOn: tenant coherence is only enforced when MSP is on (flag-off invariant). */
function policyScope(row: PolicyRow, mspOn = false): { scope: (typeof COMPLIANCE_SCOPES)[number]; scopeValues: string[]; tenantId?: number } {
  const scope = (COMPLIANCE_SCOPES as readonly string[]).includes(row.scope) ? (row.scope as (typeof COMPLIANCE_SCOPES)[number]) : "all";
  return { scope, scopeValues: jsonScopeValues(row.scopeValues), ...(mspOn ? { tenantId: row.tenantId } : {}) };
}
function policyScopeSeverity(row: PolicyRow): ComplianceSeverity {
  return isSeverity(row.severity) ? row.severity : "warning";
}

// ---------------------------------------------------------------------------
// Verdict + violation transitions
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;

async function lockHost(tx: Tx, serverId: number): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPLIANCE_LOCK_NAMESPACE}::int, ${serverId}::int)`;
}

interface VerdictInput {
  policyId: number;
  status: ComplianceStatus;
  evidence: ComplianceEvidence;
}

/**
 * Stores this scan's verdicts for one host and moves the violation bookkeeping:
 *
 *  - pass      closes any open violation (resolvedBy="pass")
 *  - fail      opens a violation ONLY on a transition INTO fail (from
 *              pass/unsupported/unknown/absent). A fail that the last scan
 *              already recorded keeps its original open violation — no nightly
 *              duplicate, exactly like drift's dedup rule.
 *  - unsupported / unknown NEVER close an open violation: the host not
 *              answering, or the check being unevaluable, is absence of
 *              evidence of the fix, not evidence of the fix.
 */
async function storeVerdicts(serverId: number, verdicts: VerdictInput[], checkedAt: Date): Promise<{ opened: number; resolved: number }> {
  if (verdicts.length === 0) return { opened: 0, resolved: 0 };
  return prisma.$transaction(async (tx) => {
    await lockHost(tx, serverId);
    let opened = 0;
    let resolved = 0;
    const prev = await tx.complianceCheckResult.findMany({
      where: { serverId, policyId: { in: verdicts.map((v) => v.policyId) } },
      select: { policyId: true, status: true },
    });
    const prevByPolicy = new Map(prev.map((p) => [p.policyId, p.status]));

    for (const v of verdicts) {
      await tx.complianceCheckResult.upsert({
        where: { policyId_serverId: { policyId: v.policyId, serverId } },
        create: { policyId: v.policyId, serverId, status: v.status, evidence: v.evidence as unknown as Prisma.InputJsonValue, checkedAt },
        update: { status: v.status, evidence: v.evidence as unknown as Prisma.InputJsonValue, checkedAt },
      });

      const before = prevByPolicy.get(v.policyId);
      const open = await tx.complianceViolation.findFirst({
        where: { policyId: v.policyId, serverId, resolvedAt: null },
        select: { id: true },
      });

      if (v.status === "fail" && !open) {
        await tx.complianceViolation.create({
          data: {
            policyId: v.policyId,
            serverId,
            fromStatus: before ?? "new",
            evidence: v.evidence as unknown as Prisma.InputJsonValue,
            detectedAt: checkedAt,
          },
        });
        opened++;
      } else if (v.status === "pass" && open) {
        await tx.complianceViolation.update({
          where: { id: open.id },
          data: { resolvedAt: checkedAt, resolvedBy: "pass" },
        });
        resolved++;
      }
    }
    return { opened, resolved };
  });
}

/** Closes open violations for a policy that stopped applying (disabled/deleted/retagged). */
export async function closeViolationsForPolicy(policyId: number, reason: "disabled" | "deleted" | "scope"): Promise<number> {
  const r = await prisma.complianceViolation.updateMany({
    where: { policyId, resolvedAt: null },
    data: { resolvedAt: new Date(), resolvedBy: reason },
  });
  return r.count;
}

// ---------------------------------------------------------------------------
// Scan one host
// ---------------------------------------------------------------------------

/** Enabled, non-deleted policies whose scope contains this host, typed. */
export async function applicablePoliciesForHost(host: HostAttributes): Promise<{ row: PolicyRow; check: CompliancePolicyCheck }[]> {
  const mspOn = await isMspEnabled();
  const rows = await prisma.compliancePolicy.findMany({
    where: { enabled: true, deletedAt: null, ...(mspOn ? { tenantId: host.tenantId } : {}) },
    orderBy: { id: "asc" },
  });
  const out: { row: PolicyRow; check: CompliancePolicyCheck }[] = [];
  for (const row of rows) {
    const check = asPolicyCheck(row.checkKind, row.checkArgs);
    if (!check) continue; // a corrupt policy is skipped, never guessed at; the route 422s it on edits
    if (appliesToHost(policyScope(row, mspOn), host)) out.push({ row, check });
  }
  return out;
}

export class ComplianceHostError extends Error {}

interface CollectedProbe {
  /** null when the host did not answer at all (SSH/exec failure, incomplete output). */
  transcript: ReturnType<typeof parseComplianceTranscript> | null;
  unknownReason: string | null;
  ranAsRoot: boolean;
}

/**
 * Runs the fixed probe on one host. Never throws for a host-side reason — an
 * unreachable host yields `transcript: null` + a reason so the executor can
 * store honest `unknown` verdicts; a transport error the OPERATOR must see
 * (vault locked, unknown server) throws.
 */
async function collectProbe(serverId: number, hostname: string, overridePassword?: string): Promise<CollectedProbe> {
  let conn: Awaited<ReturnType<typeof connectToServer>>;
  try {
    conn = overridePassword ? await connectToServer(serverId, overridePassword) : await connectToServer(serverId);
  } catch (err) {
    // Operator-visible, actionable failures throw (the route 409/404s and the
    // audit explains who tried); everything that merely means "the host did
    // not answer" becomes an honest `unknown` verdict instead.
    if (err instanceof SshError && (err.kind === "not_found" || err.kind === "no_credentials" || err.kind === "vault_locked" || err.kind === "host_key_changed")) throw err;
    return { transcript: null, unknownReason: `host did not answer: ${err instanceof SshError ? sshErrorToHttp(err).message : (err as Error).message}`, ranAsRoot: false };
  }
  try {
    let res: RemoteScriptResult & { ranAsRoot: boolean };
    try {
      res = await execPreferRoot(conn.client, COMPLIANCE_PROBE_SCRIPT, conn.password, {
        timeoutMs: SCAN_TIMEOUT_MS,
        maxOutputBytes: COMPLIANCE_MAX_OUTPUT_BYTES,
      });
    } catch (err) {
      if (err instanceof RemoteFailureError) throw err;
      return { transcript: null, unknownReason: `probe failed: ${(err as Error).message}`, ranAsRoot: false };
    }
    // A vault/sudo problem is operator-actionable and throws (same verdict the
    // other SSH features give); unreachable/timeout are "no answer" → unknown.
    const failure = remoteFailureToHttp(res, { passwordUnavailable: conn.passwordUnavailable });
    if (failure && (failure.code === "VAULT_LOCKED" || failure.code === "SUDO_ERROR")) {
      throw new RemoteFailureError(failure, `Compliance scan failed: ${failure.message}`);
    }
    if (failure || res.errorCode) {
      const why = failure?.message ?? describeRemoteFailure(res);
      return { transcript: null, unknownReason: `host did not answer: ${why}`, ranAsRoot: res.ranAsRoot };
    }
    try {
      const t = parseComplianceTranscript(res.stdout, { execTruncated: res.stdoutTruncated });
      return { transcript: t, unknownReason: null, ranAsRoot: t.ranAsRoot };
    } catch (err) {
      if (err instanceof ComplianceProbeError) return { transcript: null, unknownReason: err.message, ranAsRoot: res.ranAsRoot };
      throw err;
    }
  } finally {
    conn.client.end();
  }
}

/**
 * Compliance scan for one server: one SSH exec for ALL applicable policies.
 * Returns every stored verdict, so the UI shows what each check actually read.
 */
export async function scanServer(
  serverId: number,
  opts: { overridePassword?: string; policies?: number[] } = {},
): Promise<ComplianceScanResponse> {
  const server = await prisma.server.findFirst({
    where: { id: serverId, deletedAt: null },
    select: { id: true, hostname: true, environment: true, tenantId: true, location: { select: { name: true } }, tags: { select: { tag: { select: { name: true } } } } },
  });
  if (!server) throw notFound("Server");
  const host: HostAttributes = {
    id: server.id,
    hostname: server.hostname,
    environment: server.environment,
    tenantId: server.tenantId,
    locationName: server.location?.name ?? null,
    tagNames: server.tags.map((t) => t.tag.name),
  };

  let policies = await applicablePoliciesForHost(host);
  if (opts.policies) {
    const keep = new Set(opts.policies);
    policies = policies.filter((p) => keep.has(p.row.id));
  }

  const checkedAt = new Date();
  const verdicts: VerdictInput[] = [];
  let answered = true;
  let opened = 0;
  let closed = 0;

  if (policies.length > 0) {
    const probe = await collectProbe(serverId, host.hostname, opts.overridePassword);
    if (!probe.transcript) {
      answered = false;
      for (const p of policies) {
        verdicts.push({
          policyId: p.row.id,
          status: "unknown",
          evidence: {
            command: "(probe did not complete on this host)",
            rawTruncated: false,
            interpretation: `No verdict: the host did not produce complete probe output (${(probe.unknownReason ?? "unknown reason").slice(0, 200)})`,
            reason: probe.unknownReason ?? undefined,
          },
        });
      }
    } else {
      for (const p of policies) {
        let outcome: CheckOutcome;
        try {
          outcome = evaluateCheck(p.check, probe.transcript);
        } catch (err) {
          // Belt and braces: an interpreter bug must degrade to unknown, not
          // crash the scan and not fake a verdict.
          outcome = {
            status: "unknown",
            evidence: { command: "(engine error)", rawTruncated: false, interpretation: `The check could not be evaluated: ${(err as Error).message}`.slice(0, 500) },
          };
        }
        verdicts.push({ policyId: p.row.id, status: outcome.status, evidence: outcome.evidence });
      }
    }
    const stored = await storeVerdicts(serverId, verdicts, checkedAt).catch((err) => {
      console.error(`[compliance] storing verdicts for ${host.hostname} failed:`, (err as Error).message);
      throw err;
    });
    opened = stored.opened;
    closed = stored.resolved;
  }

  const stored = await prisma.complianceCheckResult.findMany({
    where: { serverId, policyId: { in: policies.map((p) => p.row.id) } },
    include: { policy: true, server: { select: { id: true, hostname: true } } },
    orderBy: { policyId: "asc" },
  });
  return {
    serverId,
    hostname: host.hostname,
    results: stored.map(toComplianceResultDto),
    newViolations: opened,
    resolvedViolations: closed,
    answered,
  };
}

// ---------------------------------------------------------------------------
// Fleet sweep
// ---------------------------------------------------------------------------

export interface FleetScanResult {
  scanned: number;
  failed: number;
  skipped: number;
  newViolations: number;
  resolvedViolations: number;
}

/**
 * Scans every (or chosen) live server. One probe per host; a host that is
 * reported down is skipped rather than waited on, and one failed host never
 * stops the sweep. Verdict counters for each host come from the store step.
 */
export async function scanFleet(serverIds?: number[], opts: { skipDown?: boolean; tenantId?: number | null } = {}): Promise<FleetScanResult> {
  const out: FleetScanResult = { scanned: 0, failed: 0, skipped: 0, newViolations: 0, resolvedViolations: 0 };
  const hosts = await loadHostAttributes(serverIds, opts.tenantId ?? null);
  const queue = [...hosts];
  const workers = Array.from({ length: Math.min(FLEET_CONCURRENCY, queue.length || 1) }, async () => {
    for (;;) {
      const host = queue.shift();
      if (!host) return;
      const policies = await applicablePoliciesForHost(host);
      if (policies.length === 0) {
        out.skipped++;
        continue;
      }
      try {
        const r = await scanServerOne(host.id, policies);
        out.scanned++;
        out.newViolations += r.opened;
        out.resolvedViolations += r.resolved;
      } catch (err) {
        out.failed++;
        console.warn(`[compliance] ${host.hostname} (#${host.id}): ${complianceErrorToHttp(err).message}`);
      }
    }
  });
  await Promise.all(workers);
  console.log(
    `[compliance] fleet scan: ${out.scanned} scanned, ${out.failed} failed, ${out.skipped} skipped (no applicable policy), ${out.newViolations} violation(s) opened, ${out.resolvedViolations} closed`,
  );
  return out;
}

/** Per-host part of the fleet sweep (no re-resolve of policies). */
async function scanServerOne(serverId: number, policies: { row: PolicyRow; check: CompliancePolicyCheck }[]): Promise<{ opened: number; resolved: number }> {
  const checkedAt = new Date();
  const probe = await collectProbe(serverId, `#${serverId}`);
  const verdicts: VerdictInput[] = [];
  if (!probe.transcript) {
    for (const p of policies) {
      verdicts.push({
        policyId: p.row.id,
        status: "unknown",
        evidence: {
          command: "(probe did not complete on this host)",
          rawTruncated: false,
          interpretation: `No verdict: the host did not produce complete probe output (${(probe.unknownReason ?? "unknown reason").slice(0, 200)})`,
          reason: probe.unknownReason ?? undefined,
        },
      });
    }
  } else {
    for (const p of policies) {
      let outcome: CheckOutcome;
      try {
        outcome = evaluateCheck(p.check, probe.transcript);
      } catch (err) {
        outcome = {
          status: "unknown",
          evidence: { command: "(engine error)", rawTruncated: false, interpretation: `The check could not be evaluated: ${(err as Error).message}`.slice(0, 500) },
        };
      }
      verdicts.push({ policyId: p.row.id, status: outcome.status, evidence: outcome.evidence });
    }
  }
  return storeVerdicts(serverId, verdicts, checkedAt);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export function complianceErrorToHttp(err: unknown): { status: 404 | 409 | 502 | 503 | 504; code: string; message: string } {
  if (err instanceof RemoteFailureError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof SshError) {
    const mapped = sshErrorToHttp(err);
    return { status: mapped.status, code: mapped.code ?? "SSH_ERROR", message: mapped.message };
  }
  if (err instanceof ComplianceProbeError) return { status: 502, code: "COMPLIANCE_SCAN_FAILED", message: err.message };
  if (err instanceof ComplianceHostError) return { status: 502, code: "COMPLIANCE_SCAN_FAILED", message: err.message };
  const message = (err as { message?: string } | null)?.message || "Compliance scan failed";
  return { status: 502, code: "COMPLIANCE_SCAN_FAILED", message };
}

export { COMPLIANCE_PROBE_SCRIPT };
