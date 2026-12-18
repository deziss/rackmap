/**
 * T5-FM-JOBS: run/job status vocabulary, in one pure place.
 *
 * The API stores status as a string (pruned schema, deliberate — the values
 * are an application enum, not a DB enum). The UI must render EVERY value it
 * can receive, including ones a future release adds, so the map below answers
 * with a fallback rather than crashing on an unknown string. Two rules:
 *
 *  - a status is rendered as a dot AND a text label (the brief; colour-blind
 *    operators, and the audit table printed in greyscale);
 *  - `skipped-overlap` is NOT an error: the run refused to start because the
 *    previous one is still going. Neutral tone, exact wording.
 */
import type { Translate } from "@/i18n/t";

export type Tone = "ok" | "warn" | "error" | "neutral";

export interface StatusInfo {
  tone: Tone;
  /** i18n key under files.jobs_* for the label. */
  labelKey: string;
}

const STATUS: Record<string, StatusInfo> = {
  ok: { tone: "ok", labelKey: "files.jobs_status_ok" },
  partial: { tone: "warn", labelKey: "files.jobs_status_partial" },
  failed: { tone: "error", labelKey: "files.jobs_status_failed" },
  "skipped-overlap": { tone: "neutral", labelKey: "files.jobs_status_overlap" },
  // A run row created but not yet finished (impossible today — runs are
  // finalized in-process — but the schema allows finishedAt=null).
  running: { tone: "neutral", labelKey: "files.jobs_status_running" },
};

const UNKNOWN: StatusInfo = { tone: "neutral", labelKey: "files.jobs_status_unknown" };

export function statusInfo(status: string | null | undefined): StatusInfo {
  if (!status) return UNKNOWN;
  return STATUS[status] ?? UNKNOWN;
}

export function statusLabel(t: Translate, status: string | null | undefined): string {
  const info = statusInfo(status);
  // An unrecognised status shows its literal value — hiding a new server-side
  // verdict behind "unknown" would be a lie with extra steps.
  if (info.labelKey === UNKNOWN.labelKey && status) return status;
  return t(info.labelKey);
}

/** Tailwind classes for the coloured dot (text colour doubles as aria title). */
export const DOT_CLASS: Record<Tone, string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  error: "bg-red-500",
  neutral: "bg-slate-400",
};

/**
 * A run's stopReason — why the engine stopped early. The keys are the engine's
 * literal strings (backup-core.ts: "deadline", "scan-budget", "maxFiles",
 * "maxBytes", "no-matches", "per-file-errors", "per-file-skips") plus the
 * service's "skipped-overlap". Unknown reasons echo the literal (a new
 * server-side reason must never be silently blanked).
 */
const STOP: Record<string, string> = {
  "no-matches": "files.jobs_stop_no_matches",
  maxFiles: "files.jobs_stop_max_files",
  maxBytes: "files.jobs_stop_max_bytes",
  "scan-budget": "files.jobs_stop_scan_budget",
  deadline: "files.jobs_stop_deadline",
  "per-file-errors": "files.jobs_stop_per_file_errors",
  "per-file-skips": "files.jobs_stop_per_file_skips",
  "skipped-overlap": "files.jobs_status_overlap",
};

export function stopReasonLabel(t: Translate, reason: string | null | undefined): string {
  if (!reason) return "";
  const key = STOP[reason];
  return key ? t(key) : reason;
}
