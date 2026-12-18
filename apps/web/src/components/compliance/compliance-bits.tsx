import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import type { ComplianceCheckKind, CompliancePolicyCheck, ComplianceSeverity, ComplianceStatus } from "@inv/shared";
import { Badge } from "@/components/ui/badge";
import { fetchMe, systemKeys } from "@/lib/queries";

/**
 * Shared pieces for the compliance pages (T2-4): permissions, the status
 * badge, and the human wording of each fixed check kind.
 */

export function useCompliancePermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return {
    canRead: !!can["compliance.read"],
    /** Create / edit policies — admin only ("who writes the law"). */
    canManage: !!can["compliance.manage"],
    canDelete: !!can["compliance.delete"],
    canScan: !!can["compliance.scan"],
  };
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  try {
    return formatDistanceToNow(new Date(iso), { addSuffix: true });
  } catch {
    return "—";
  }
}

export function fmtScore(score: number | null | undefined): string {
  return score === null || score === undefined ? "—" : `${Math.round(score * 100)}%`;
}

/** One badge for "how did this verdict land". `unsupported` is deliberately grey, never green. */
export function ComplianceStatusBadge({ status }: { status: ComplianceStatus }) {
  if (status === "pass") return <Badge variant="success" className="text-[10px]">Pass</Badge>;
  if (status === "fail") return <Badge variant="destructive" className="text-[10px]">Fail</Badge>;
  if (status === "unsupported")
    return (
      <Badge
        variant="secondary"
        className="text-[10px] text-muted-foreground"
        title="Host answered, but this check cannot be evaluated on it — never counted as a pass"
      >
        Unsupported
      </Badge>
    );
  return (
    <Badge
      variant="outline"
      className="text-[10px] text-muted-foreground"
      title="The host did not answer (SSH failure or truncated probe) — absence of information, not a verdict"
    >
      Unknown
    </Badge>
  );
}

export function ComplianceSeverityBadge({ severity }: { severity: ComplianceSeverity }) {
  if (severity === "critical") return <Badge variant="destructive" className="text-[10px]">critical</Badge>;
  if (severity === "warning") return <Badge variant="warning" className="text-[10px]">warning</Badge>;
  return <Badge variant="secondary" className="text-[10px]">info</Badge>;
}

/** Human sentence for a check, e.g. `sshd PermitRootLogin = "no"`. */
export function checkSummary(check: CompliancePolicyCheck): string {
  if (check.kind === "sshd_option") return `sshd ${check.option} = "${check.expected}"`;
  if (check.kind === "ntp_synchronized") return "NTP time synchronized";
  return `timezone = "${check.timezone}"`;
}

/** The fixed read-only commands behind a check kind — shown so evidence is auditable. */
export const CHECK_KIND_COMMANDS: Record<ComplianceCheckKind, string> = {
  sshd_option: "sshd -T (fallback: read /etc/ssh/sshd_config)",
  ntp_synchronized: "timedatectl / chronyc / ntpq, read only",
  timezone: 'timedatectl / readlink -f /etc/localtime',
};

/** Colour for a score number. No number at all (null) is grey — never red or green. */
export function scoreTone(score: number | null): string {
  if (score === null) return "text-muted-foreground";
  if (score >= 1) return "text-emerald-500";
  return "text-destructive";
}
