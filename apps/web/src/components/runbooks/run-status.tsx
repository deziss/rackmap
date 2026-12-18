import type { RunbookHostStatus, RunbookRunStatus } from "@inv/shared";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { useT } from "@/i18n/LangProvider";
import type { Translate } from "@/i18n/t";

const RUN_KEY: Record<RunbookRunStatus, string> = {
  pending_approval: "run.status_pending_approval",
  queued: "run.status_queued",
  running: "run.status_running",
  succeeded: "run.status_succeeded",
  failed: "run.status_failed",
  partially_failed: "run.status_partially_failed",
  cancelled: "run.status_cancelled",
  rejected: "run.status_rejected",
  expired: "run.status_expired",
};

const RUN_VARIANT: Record<RunbookRunStatus, BadgeProps["variant"]> = {
  pending_approval: "warning",
  queued: "secondary",
  running: "default",
  succeeded: "success",
  failed: "destructive",
  partially_failed: "warning",
  cancelled: "outline",
  rejected: "outline",
  expired: "outline",
};

export function RunStatusBadge({ status, className }: { status: RunbookRunStatus; className?: string }) {
  const t = useT();
  const key = RUN_KEY[status];
  return (
    <Badge variant={RUN_VARIANT[status] ?? "outline"} className={className}>
      {key ? t(key) : status}
    </Badge>
  );
}

const HOST_KEY: Record<RunbookHostStatus, string> = {
  pending: "run.host_pending",
  running: "run.host_running",
  succeeded: "run.host_succeeded",
  failed: "run.host_failed",
  timed_out: "run.host_timed_out",
  cancelled: "run.host_cancelled",
  skipped: "run.host_skipped",
};

const HOST_VARIANT: Record<RunbookHostStatus, BadgeProps["variant"]> = {
  pending: "outline",
  running: "default",
  succeeded: "success",
  failed: "destructive",
  timed_out: "destructive",
  cancelled: "outline",
  skipped: "outline",
};

export function HostStatusBadge({ status }: { status: RunbookHostStatus }) {
  const t = useT();
  return <Badge variant={HOST_VARIANT[status] ?? "outline"}>{t(HOST_KEY[status] ?? status)}</Badge>;
}

/**
 * Operator-facing explanation for a host error code, localised through `t`.
 * Keys are the code lower-cased (`run.host_hint_vault_locked`). Unknown codes
 * return undefined, exactly like the old record lookup did.
 */
export function hostErrorHint(code: string | null | undefined, t: Translate): string | undefined {
  if (!code) return undefined;
  const key = `run.host_hint_${code.toLowerCase()}`;
  const s = t(key);
  return s === key ? undefined : s;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

/** Localise via the caller's `t` where one exists (render code); the fallback
 *  keeps the historical English wording for non-render call sites. */
export function timeAgo(iso: string | null | undefined, t?: Translate): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (!t) {
    if (m < 1) return "just now";
    if (m < 60) return `${m}m ago`;
    const h0 = Math.floor(m / 60);
    if (h0 < 24) return `${h0}h ago`;
    return `${Math.floor(h0 / 24)}d ago`;
  }
  if (m < 1) return t("run.time_just_now");
  if (m < 60) return t("run.time_m", { vars: { n: m } });
  const h = Math.floor(m / 60);
  if (h < 24) return t("run.time_h", { vars: { n: h } });
  return t("run.time_d", { vars: { n: Math.floor(h / 24) } });
}
