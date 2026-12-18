// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "../env.js";
import { type OtelAttributeValue, type OtelSpan, type ParsedTraceparent, SpanKind, startSpan } from "./otel.js";

/**
 * The ONE place runbook span attributes are built, so the security rule has a
 * single home: **this module only accepts ids, names, counts, durations, exit
 * codes and bounded error classes.** It has no parameter for a command, a
 * parameter value, or output — the types make it impossible to pass one by
 * accident from the call sites in runbook-executor.service.ts.
 *
 * What a span contains: run/runbook ids and name, host id + hostname, step
 * timing, exit codes, the runbook's `errorCode` enum (a bounded string union
 * the product already displays), trigger type, counts, durations.
 *
 * What a span categorically never contains: script text, command text,
 * parameter NAMES OR VALUES (they are sealed in the DB precisely because they
 * may be secrets), stdout/stderr, credentials, connection strings, headers.
 * `RUNBOOK_OTEL_ATTRIBUTE_PARAMS` defaults to false and even when TRUE it adds
 * names only — values never, in any configuration. (The flag exists to mirror
 * the brief; the default and the recommendation are both off.)
 */

/** Exact scope attribute names (semconv-stable subset). Kept literal here so a
 * rename is visible in review rather than buried in a call site. */
export const ATTR = {
  runId: "rackmap.runbook.run_id",
  runbookId: "rackmap.runbook.id",
  runbookName: "rackmap.runbook.name",
  runbookVersion: "rackmap.runbook.version",
  trigger: "rackmap.runbook.trigger",
  actorSubject: "rackmap.runbook.actor",
  hostCount: "rackmap.runbook.host_count",
  dryRun: "rackmap.runbook.dry_run",
  approvalId: "rackmap.approval.actor",
  approvalWaitMs: "rackmap.runbook.approval_wait_ms",
  runStatus: "rackmap.runbook.status",
  runError: "rackmap.runbook.error_class",
  serverId: "rackmap.server.id",
  hostname: "rackmap.server.hostname",
  stepIndex: "rackmap.runbook.step_index",
  exitCode: "rackmap.runbook.exit_code",
  durationMs: "rackmap.runbook.duration_ms",
  concurrencyLimit: "rackmap.runbook.concurrency_limit",
  concurrencyWaitMs: "rackmap.runbook.concurrency_wait_ms",
  globalWaitMs: "rackmap.runbook.global_wait_ms",
  errorCode: "rackmap.runbook.error_code",
  timeoutSec: "rackmap.runbook.timeout_sec",
  attempts: "rackmap.runbook.attempt",
  continuedTrace: "rackmap.trace.continued",
} as const;

/** Names of the runbook parameters, when — and only when — explicitly opted in. */
export function setParamNameAttr(span: OtelSpan, paramNames: string[]): void {
  if (!env.RUNBOOK_OTEL_ATTRIBUTE_PARAMS || paramNames.length === 0) return;
  // Names can come from a webhook-wired source, so they are treated as
  // untrusted display text: clamped and count-capped like every other value.
  const capped = paramNames.slice(0, 32).map((n) => String(n).slice(0, 64));
  span.setAttribute("rackmap.runbook.param_names", capped);
}

/** Attributes of a run's root span. Everything here is a row the run-detail
 * page already displays; nothing here is user input other than the runbook
 * name (admin-authored, like an alert title). */
export function setRunSpanAttributes(
  span: OtelSpan,
  run: {
    id: number;
    runbookId: number;
    runbookName: string;
    runbookVersion: number;
    triggeredBy: string;
    dryRun: boolean;
    hostCount: number;
    timeoutSec: number;
    concurrency: number;
    actor: string | null;
    paramNames?: string[];
  },
): void {
  span.setAttribute(ATTR.runId, run.id);
  span.setAttribute(ATTR.runbookId, run.runbookId);
  span.setAttribute(ATTR.runbookName, run.runbookName.slice(0, 200));
  span.setAttribute(ATTR.runbookVersion, run.runbookVersion);
  span.setAttribute(ATTR.trigger, run.triggeredBy);
  span.setAttribute(ATTR.dryRun, run.dryRun);
  span.setAttribute(ATTR.hostCount, run.hostCount);
  span.setAttribute(ATTR.timeoutSec, run.timeoutSec);
  // The actor is the requester's email-or-null / a "schedule"|"api"|"webhook"
  // label — the same subject the audit log records.
  if (run.actor) span.setAttribute(ATTR.actorSubject, run.actor.slice(0, 200));
  if (run.paramNames) setParamNameAttr(span, run.paramNames);
}

/** Per-host span: one per attempted host (steps, if the executor grows them,
 * get stepIndex). No output, no script, no command. */
export function hostSpan(
  root: OtelSpan | null,
  host: { rowId: number; serverId: number | null; hostname: string; stepIndex: number },
  opts: { startMs?: number; remoteParent?: ParsedTraceparent | null } = {},
): OtelSpan {
  const span = startSpan({
    name: `runbook.host.${host.hostname.slice(0, 200)}`,
    kind: SpanKind.CLIENT,
    parent: root,
    remoteParent: opts.remoteParent ?? null,
    startMs: opts.startMs,
  });
  span.setAttribute(ATTR.serverId, host.serverId ?? -1);
  span.setAttribute(ATTR.hostname, host.hostname.slice(0, 200));
  span.setAttribute(ATTR.stepIndex, host.stepIndex);
  return span;
}

export function setHostSpanOutcome(
  span: OtelSpan,
  outcome: { status: string; errorCode?: string | null; exitCode?: number | null; durationMs?: number | null },
): void {
  span.setAttribute(ATTR.runStatus, outcome.status);
  if (outcome.errorCode) span.setAttribute(ATTR.errorCode, String(outcome.errorCode).slice(0, 64));
  if (typeof outcome.exitCode === "number") span.setAttribute(ATTR.exitCode, outcome.exitCode);
  if (typeof outcome.durationMs === "number") span.setAttribute(ATTR.durationMs, outcome.durationMs);
}

/** The events the brief calls "the diagnostic gold": waiting on the p-limit
 * semaphores, approvals, retries, host timeouts. Names are stable so a
 * dashboard/Tempo traceQL can match them. */
export const RunbookEvents = {
  approvalWait: "rackmap.runbook.approval_wait",
  concurrencyWait: "rackmap.runbook.concurrency_wait",
  globalSshWait: "rackmap.runbook.global_ssh_wait",
  retry: "rackmap.runbook.retry",
  hostTimeout: "rackmap.runbook.host_timeout",
  cancelled: "rackmap.runbook.cancelled",
  maxFailuresStopped: "rackmap.runbook.max_failures_stopped",
  executorLost: "rackmap.runbook.executor_lost",
  shutdown: "rackmap.runbook.shutdown",
} as const;

/** Small helper: duration between two Date.now() marks, as an attribute value. */
export function elapsedMs(markMs: number, atMs: number = Date.now()): number {
  return Math.max(0, atMs - markMs);
}

export type { OtelAttributeValue, OtelSpan };
