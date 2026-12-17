import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { Check, Copy } from "lucide-react";
import type { SessionDetail, SessionDto } from "@/lib/ssh-governance-api";
import { cn } from "@/lib/utils";

/** Shared presentational bits for the SSH CA page and the session recordings page. */

export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      className={cn("h-7 gap-1.5 text-xs shrink-0", className)}
      onClick={() => {
        navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            toast.success("Copied to the clipboard");
            setTimeout(() => setCopied(false), 2000);
          })
          .catch(() => toast.error("Could not copy to the clipboard"));
      }}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

/** Small `label: value` row used inside the cards on both pages. */
export function Field({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={cn("text-xs break-all text-foreground", mono && "font-mono")}>{children}</div>
    </div>
  );
}

/** A titled panel, matching the card style used on the Security page. */
export function Panel({
  title,
  icon,
  right,
  children,
  subtitle,
}: {
  title: string;
  icon?: React.ReactNode;
  right?: React.ReactNode;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
        <div className="flex items-center gap-2 min-w-0">
          {icon}
          <span className="font-semibold text-sm">{title}</span>
        </div>
        {right}
      </div>
      {subtitle && <p className="text-xs text-muted-foreground -mt-1">{subtitle}</p>}
      {children}
    </div>
  );
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

export function formatDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = Math.floor(s % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

export function formatBytes(b: number | null | undefined): string {
  if (b === null || b === undefined) return "—";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatSec(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  return `+${sec.toFixed(1)}s`;
}

export function CaStatusBadge({ status }: { status: string }) {
  return (
    <Badge variant={status === "active" ? "success" : "secondary"} className="text-[10px]">
      {status}
    </Badge>
  );
}

export function SessionStatusBadge({ status }: { status: string }) {
  const variant = status === "recording" ? "warning" : status === "closed" ? "success" : status === "deleted" ? "secondary" : "destructive";
  return (
    <Badge variant={variant} className="text-[10px]">
      {status}
    </Badge>
  );
}

/**
 * Plain-language explanation of one command line's `ruleAction`.
 *
 * The point is honesty about coverage: `alternate-screen`, `filter-disabled` and
 * `history-recall` all mean the deny-list did NOT read that line, so the row says
 * so instead of showing a reassuring green label.
 */
export function describeRuleAction(
  action: string,
  ruleAction: string | null,
): { label: string; detail: string; tone: "ok" | "warn" | "bad" } {
  if (action === "block") {
    return {
      label: "Blocked",
      detail: "The command filter refused this line before it reached the host.",
      tone: "bad",
    };
  }
  if (action === "bypass") {
    return {
      label: "Bypassed",
      detail:
        ruleAction === "break-glass"
          ? "Allowed because the operator holds the break-glass permission; the deny-list was skipped for this line."
          : `Allowed by a bypass rule${ruleAction ? ` (${ruleAction})` : ""}; the deny-list was skipped for this line.`,
      tone: "warn",
    };
  }
  switch (ruleAction) {
    case "alternate-screen":
      return {
        label: "Filter not in effect: full-screen program",
        detail: "A full-screen program owned the terminal, so there was no shell command line for the filter to read.",
        tone: "warn",
      };
    case "filter-disabled":
      return {
        label: "Filter not in effect: filtering off",
        detail: "Command filtering was switched off (or had no rules) for this session, so this line was never checked.",
        tone: "warn",
      };
    case "history-recall":
      return {
        label: "Recalled from shell history",
        detail: "This line came from shell history; the filter can only read typed text, so its content was not checked.",
        tone: "warn",
      };
    case "bypass-rule":
    case "break-glass":
      return {
        label: "Allowed by bypass",
        detail: "A bypass rule covered this line, so the deny-list did not apply to it.",
        tone: "warn",
      };
    case "no-rules":
      return {
        label: "Allowed (no rules matched)",
        detail: ruleAction ? "Checked by the filter; no deny rule matched." : "Checked by the filter and allowed.",
        tone: "ok",
      };
    default:
      return {
        label: "Allowed",
        detail: ruleAction ? `Checked by the filter (${ruleAction}).` : "Checked by the filter and allowed.",
        tone: "ok",
      };
  }
}

/** Colour for a command row's verdict. */
export function verdictClass(tone: "ok" | "warn" | "bad"): string {
  return tone === "bad" ? "text-destructive" : tone === "warn" ? "text-amber-400" : "text-emerald-400";
}

/**
 * Honest caveats about one session's capture. A recording is only as complete as
 * the writer that made it and the filter is only as effective as the shell it can
 * read, so every line here comes from the row's own data.
 */
export function captureCaveats(session: SessionDto | SessionDetail): string[] {
  const out: string[] = [];
  if (session.status === "recording") {
    out.push("This session is still open, so the recording is still being written.");
  }
  if (session.endReason) {
    out.push(`Recorded end reason: “${session.endReason}”. A non-obvious value here means the capture may be partial.`);
  }
  if (!session.hasRecording) {
    out.push("No recording file is available for this row — the captured command list is all that remains.");
  }
  if (session.status === "failed") {
    out.push("The row is marked failed, so treat the capture as incomplete.");
  }
  return out;
}

/** Commands the filter never actually inspected. */
export function unfilteredCommandCount(detail: SessionDetail): number {
  return detail.commands.filter((c) => c.ruleAction === "alternate-screen" || c.ruleAction === "filter-disabled").length;
}
