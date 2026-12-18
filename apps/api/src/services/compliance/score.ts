import { prisma } from "../../db.js";
import {
  type ComplianceFleetScoreResponse,
  type ComplianceHostScore,
  type CompliancePolicyScore,
  type ComplianceSeverity,
  type ComplianceStatus,
} from "@inv/shared";
import { appliesToHost, loadHostAttributes } from "./applicability.js";
import { jsonScopeValues } from "./service.js";

/**
 * Fleet compliance score — and the denominator honesty it is built on.
 *
 *   score = pass / (pass + fail)
 *
 * `unsupported` and `unknown` verdicts are in NEITHER side of that fraction:
 * counting them as pass would call an unreadable host compliant (the classic
 * compliance lie), counting them as fail would punish hosts the probe cannot
 * read. The number alone would then be meaningless — so every score ships with
 * `coverage = (pass + fail) / applicable`, which says exactly how much of the
 * fleet the score is about. 92 % at 40 % coverage should not be reported as a
 * win, and the UI is required to show both.
 *
 * `applicable` is the policy's scope resolved against LIVE inventory right now,
 * which is also why a host can have a stored `pass` and still not be counted:
 * if the host was retagged out of the scope yesterday, yesterday's verdict is
 * stale, and it drops out of the number instead of propping it up.
 */

const SEVERITY_RANK: Record<ComplianceSeverity, number> = { info: 0, warning: 1, critical: 2 };

function isStatus(v: string): v is ComplianceStatus {
  return v === "pass" || v === "fail" || v === "unsupported" || v === "unknown";
}

interface Bucket {
  pass: number;
  fail: number;
  unsupported: number;
  unknown: number;
}
function empty(): Bucket {
  return { pass: 0, fail: 0, unsupported: 0, unknown: 0 };
}
function rate(b: Bucket): number | null {
  const denom = b.pass + b.fail;
  return denom === 0 ? null : b.pass / denom;
}

export async function fleetScore(tenantId: number | null = null): Promise<ComplianceFleetScoreResponse> {
  // MSP: with a tenant set, policies, hosts and stored verdicts all resolve
  // within it; with null the queries are the pre-tenancy ones, character for
  // character.
  const tf = tenantId !== null ? { tenantId } : {};
  const [policies, hosts, results, openViolations] = await Promise.all([
    prisma.compliancePolicy.findMany({ where: { deletedAt: null, ...tf }, orderBy: { id: "asc" } }),
    loadHostAttributes(undefined, tenantId),
    prisma.complianceCheckResult.findMany({
      where: tenantId !== null ? { server: { tenantId } } : {},
      select: { policyId: true, serverId: true, status: true, checkedAt: true, policy: { select: { enabled: true, deletedAt: true } } },
    }),
    prisma.complianceViolation.findMany({ where: { resolvedAt: null, ...(tenantId !== null ? { server: { tenantId } } : {}) }, select: { policyId: true, serverId: true } }),
  ]);

  const openBy = {
    policy: new Map<number, number>(),
    host: new Map<number, number>(),
    pair: new Set<string>(),
  };
  for (const v of openViolations) {
    openBy.policy.set(v.policyId, (openBy.policy.get(v.policyId) ?? 0) + 1);
    openBy.host.set(v.serverId, (openBy.host.get(v.serverId) ?? 0) + 1);
    openBy.pair.add(`${v.policyId}:${v.serverId}`);
  }

  const enabled = policies.filter((p) => p.enabled);
  const policyById = new Map(policies.map((p) => [p.id, p]));

  // Which (policy, host) pairs the policy currently applies to.
  const applicable = new Map<number, Set<number>>();
  for (const p of enabled) {
    const scope = { scope: p.scope as never, scopeValues: jsonScopeValues(p.scopeValues), ...(tenantId !== null ? { tenantId } : {}) };
    applicable.set(p.id, new Set(hosts.filter((h) => appliesToHost(scope, h)).map((h) => h.id)));
  }
  const applicableCount = new Map<number, number>();
  for (const [pid, set] of applicable) applicableCount.set(pid, set.size);

  const perPolicy = new Map<number, Bucket>();
  const perHost = new Map<number, Bucket>();
  const worstFail = new Map<number, ComplianceSeverity>();
  const lastChecked = new Map<number, Date>();
  const lastCheckedPolicy = new Map<number, Date>();
  const overall = empty();
  const counted = new Set<string>();

  for (const r of results) {
    if (r.policy.deletedAt !== null || !r.policy.enabled) continue;
    const pset = applicable.get(r.policyId);
    if (!pset || !pset.has(r.serverId)) continue; // stale scope — see header comment
    if (!isStatus(r.status)) continue;
    const key = `${r.policyId}:${r.serverId}`;
    if (counted.has(key)) continue; // results are unique per pair; belt and braces
    counted.add(key);

    const pb = perPolicy.get(r.policyId) ?? empty();
    pb[r.status]++;
    perPolicy.set(r.policyId, pb);
    const hb = perHost.get(r.serverId) ?? empty();
    hb[r.status]++;
    perHost.set(r.serverId, hb);
    overall[r.status]++;

    if (r.status === "fail") {
      const sev = ((policyById.get(r.policyId)?.severity ?? "warning") as ComplianceSeverity) in SEVERITY_RANK
        ? (policyById.get(r.policyId)!.severity as ComplianceSeverity)
        : "warning";
      const cur = worstFail.get(r.serverId);
      if (!cur || SEVERITY_RANK[sev] > SEVERITY_RANK[cur]) worstFail.set(r.serverId, sev);
    }
    const prev = lastChecked.get(r.serverId);
    if (!prev || r.checkedAt > prev) lastChecked.set(r.serverId, r.checkedAt);
    const prevP = lastCheckedPolicy.get(r.policyId);
    if (!prevP || r.checkedAt > prevP) lastCheckedPolicy.set(r.policyId, r.checkedAt);
  }

  const policyScores: CompliancePolicyScore[] = enabled.map((p) => {
    const b = perPolicy.get(p.id) ?? empty();
    const applicableN = applicableCount.get(p.id) ?? 0;
    const answered = b.pass + b.fail;
    return {
      policyId: p.id,
      name: p.name,
      checkKind: (["sshd_option", "ntp_synchronized", "timezone"] as readonly string[]).includes(p.checkKind)
        ? (p.checkKind as CompliancePolicyScore["checkKind"])
        : "sshd_option",
      severity: (p.severity as CompliancePolicyScore["severity"]) ?? "warning",
      enabled: p.enabled,
      ...b,
      applicable: applicableN,
      openViolations: openBy.policy.get(p.id) ?? 0,
      score: rate(b),
      coverage: applicableN === 0 ? null : answered / applicableN,
      lastCheckedAt: lastCheckedPolicy.get(p.id)?.toISOString() ?? null,
    };
  });

  const hostScores: ComplianceHostScore[] = hosts.map((h) => {
    let applicableN = 0;
    for (const p of enabled) if ((applicable.get(p.id)?.has(h.id) ?? false)) applicableN++;
    const b = perHost.get(h.id) ?? empty();
    return {
      serverId: h.id,
      hostname: h.hostname,
      applicable: applicableN,
      ...b,
      openViolations: openBy.host.get(h.id) ?? 0,
      score: rate(b),
      worstFailSeverity: worstFail.get(h.id) ?? null,
      lastCheckedAt: lastChecked.get(h.id)?.toISOString() ?? null,
    };
  });

  return {
    policies: policyScores,
    hosts: hostScores,
    overall: {
      ...overall,
      score: rate(overall),
      openViolations: openViolations.length,
    },
  };
}
