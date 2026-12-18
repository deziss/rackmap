import type { ComplianceResultDto } from "@inv/shared";

/**
 * The compliance evidence pack (T2-4). The row the auditor receives from
 * `GET /compliance/evidence.csv` — policy, host, verdict, the exact fixed
 * command, whether the capture was truncated, and the engine's one-line
 * reading. `unsupported` and `unknown` are their own statuses in this file,
 * never folded into blank-or-pass rows: an evidence pack that quietly omits
 * "we could not check this" is not evidence, it is marketing.
 *
 * Quoting follows the csv convention already used by gpuUtilizationCsv
 * (escape when the value contains a comma, quote, CR or LF; null becomes an
 * empty cell) — there is no shared reports helper in the repo to reuse.
 */

export interface EvidenceCsvRow {
  server: string;
  serverId: number;
  policy: string;
  checkKind: string;
  severity: string;
  status: string;
  command: string;
  rawTruncated: string;
  interpretation: string;
  reason: string;
  checkedAt: string;
}

export function evidenceCsvRows(items: ComplianceResultDto[]): EvidenceCsvRow[] {
  return items.map((r) => ({
    server: r.hostname,
    serverId: r.serverId,
    policy: r.policyName,
    checkKind: r.checkKind,
    severity: r.severity,
    status: r.status,
    command: r.evidence.command,
    rawTruncated: r.evidence.rawTruncated ? "true" : "false",
    interpretation: r.evidence.interpretation,
    reason: r.evidence.reason ?? "",
    checkedAt: r.checkedAt,
  }));
}

export function complianceEvidenceCsv(rows: EvidenceCsvRow[]): string {
  const header = "server,server_id,policy,check_kind,severity,status,command,raw_truncated,interpretation,reason,checked_at";
  const esc = (v: string | number | null): string => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = rows.map((r) =>
    [r.server, r.serverId, r.policy, r.checkKind, r.severity, r.status, r.command, r.rawTruncated, r.interpretation, r.reason, r.checkedAt]
      .map(esc)
      .join(","),
  );
  return [header, ...lines].join("\n") + "\n";
}
