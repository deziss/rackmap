import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompliancePolicyDto, ComplianceStatus } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AlertTriangle, Download, Loader2, Pencil, Plus, RefreshCw, Scale, Server, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  complianceEvidenceCsvUrl,
  complianceKeys,
  deleteCompliancePolicy,
  fetchCompliancePolicies,
  updateCompliancePolicy,
  fetchComplianceResults,
  fetchComplianceScore,
  fetchComplianceViolations,
  scanComplianceFleet,
} from "@/lib/compliance-api";
import {
  ComplianceSeverityBadge,
  ComplianceStatusBadge,
  checkSummary,
  fmtScore,
  relativeTime,
  scoreTone,
  useCompliancePermissions,
} from "@/components/compliance/compliance-bits";
import { CompliancePolicyFormDialog } from "@/components/compliance/compliance-policy-form-dialog";
import { MoreActionsMenu } from "@/components/more-actions-menu";
import {
  DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { useLang } from "@/i18n/LangProvider";

/**
 * Compliance (T2-4): the desired state of the fleet, not just what changed.
 * Policies are the law; results are the latest verdict per (policy, server);
 * the score is honest — `unsupported`/`unknown` never enter the pass fraction,
 * they only reduce coverage.
 */

export const Route = createFileRoute("/_auth/compliance")({
  component: CompliancePage,
});

const PAGE_SIZE = 100;

function CompliancePage() {
  const { t } = useLang();
  const qc = useQueryClient();
  const perms = useCompliancePermissions();
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<CompliancePolicyDto | null>(null);
  const [deleting, setDeleting] = useState<CompliancePolicyDto | null>(null);
  const [selectedPolicy, setSelectedPolicy] = useState<number | "all">("all");
  const [statusFilter, setStatusFilter] = useState<ComplianceStatus | "all">("fail");

  const policies = useQuery({ queryKey: complianceKeys.policies, queryFn: fetchCompliancePolicies });
  const score = useQuery({ queryKey: complianceKeys.score, queryFn: fetchComplianceScore, refetchInterval: 60_000 });

  const params = {
    ...(selectedPolicy === "all" ? {} : { policyId: selectedPolicy }),
    ...(statusFilter === "all" ? {} : { status: statusFilter }),
    limit: PAGE_SIZE,
  };
  const results = useInfiniteQuery({
    queryKey: complianceKeys.results(params),
    queryFn: ({ pageParam }) => fetchComplianceResults({ ...params, cursor: pageParam ?? undefined }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: perms.canRead,
  });

  // Only open violations: they are the actionable list. A violation closes only
  // when a scan actually reads the host and passes, so "open" here never means
  // "nobody has looked" — that state is `unknown`, shown separately above.
  const violations = useInfiniteQuery({
    queryKey: complianceKeys.violations({ open: true, ...(selectedPolicy === "all" ? {} : { policyId: selectedPolicy }) }),
    queryFn: ({ pageParam }) =>
      fetchComplianceViolations({
        open: true,
        limit: PAGE_SIZE,
        cursor: pageParam ?? undefined,
        ...(selectedPolicy === "all" ? {} : { policyId: selectedPolicy }),
      }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: perms.canRead,
  });
  const violationItems = useMemo(() => violations.data?.pages.flatMap((p) => p.items) ?? [], [violations.data]);

  const fleetScan = useMutation({
    mutationFn: () => scanComplianceFleet(),
    onSuccess: (r) => {
      toast.success(
        `Fleet scanned: ${r.scanned} host${r.scanned === 1 ? "" : "s"}, ${r.newViolations} new violation${r.newViolations === 1 ? "" : "s"}` +
          (r.failed ? `, ${r.failed} unreachable` : ""),
      );
      qc.invalidateQueries({ queryKey: complianceKeys.all });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleEnabled = useMutation({
    mutationFn: (p: CompliancePolicyDto) =>
      updateCompliancePolicy(p.id, {
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        check: p.check,
        scope: p.scope,
        scopeValues: p.scopeValues,
        severity: p.severity,
        enabled: !p.enabled,
      }),
    onSuccess: (p) => {
      toast.success(p.enabled ? "Policy enabled" : "Policy disabled");
      qc.invalidateQueries({ queryKey: complianceKeys.all });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: number) => deleteCompliancePolicy(id),
    onSuccess: (r) => {
      toast.success(`Policy deleted (${r.openViolationsClosed} open violation${r.openViolationsClosed === 1 ? "" : "s"} closed as deleted)`);
      setDeleting(null);
      qc.invalidateQueries({ queryKey: complianceKeys.all });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const overall = score.data?.overall;
  // Fleet coverage: share of the applicable (policy, host) pairs the checks
  // could actually read. The API reports it per policy only, so the fleet
  // number is derived here from the same ingredients the per-policy numbers use.
  const applicablePairs = useMemo(
    () => (score.data?.policies ?? []).reduce((n, p) => n + p.applicable, 0),
    [score.data?.policies],
  );
  const coverage = useMemo(() => {
    if (!overall || applicablePairs === 0) return null;
    return (overall.pass + overall.fail) / applicablePairs;
  }, [overall, applicablePairs]);
  const items = useMemo(() => results.data?.pages.flatMap((p) => p.items) ?? [], [results.data]);

  if (!perms.canRead) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        You do not have compliance access. Compliance policies are managed by admins; editors can view results and run scans.
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Scale className="h-5 w-5 text-primary" /> Compliance
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Desired state enforced by fixed read-only checks. Unsupported checks are never counted as passing — watch coverage.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <MoreActionsMenu>
            <DropdownMenuLabel>{t("common.more_actions")}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => window.open(complianceEvidenceCsvUrl(), "_blank", "noopener")}>
              <Download className="mr-2 h-4 w-4" /> Evidence CSV
            </DropdownMenuItem>
            {perms.canScan && (
              <DropdownMenuItem disabled={fleetScan.isPending} onClick={() => fleetScan.mutate()}>
                {fleetScan.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                {fleetScan.isPending ? "Scanning…" : "Scan fleet"}
              </DropdownMenuItem>
            )}
          </MoreActionsMenu>
          {perms.canManage && (
            <Button size="sm" className="gap-1.5 text-xs" onClick={() => { setEditing(null); setFormOpen(true); }}>
              <Plus className="h-4 w-4" /> New policy
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-5">
        {/* Fleet score */}
        {score.isLoading ? (
          <Skeleton className="h-20 rounded-xl" />
        ) : overall ? (
          <div className="rounded-xl border border-white/10 bg-card/60 px-5 py-4 flex flex-wrap items-center gap-x-8 gap-y-2">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Fleet score</div>
              <div className={`text-2xl font-bold ${scoreTone(overall.score)}`}>{fmtScore(overall.score)}</div>
            </div>
            <div className="text-xs text-muted-foreground space-y-0.5">
              <div>
                {overall.pass} pass · <span className="text-destructive">{overall.fail} fail</span> · {overall.unsupported} unsupported · {overall.unknown} unknown
                {coverage === null ? null : <span className="text-foreground"> · {Math.round(coverage * 100)}% coverage</span>}
              </div>
              <div>
                Score is pass/(pass+fail) over the {applicablePairs} host-rule pairs that apply today. Unsupported and unknown are excluded from it and only
                lower coverage — a grey number means nobody knows yet, not that the fleet is fine.
              </div>
              {overall.openViolations > 0 && <div className="text-destructive font-medium">{overall.openViolations} open violation{overall.openViolations === 1 ? "" : "s"}</div>}
            </div>
          </div>
        ) : null}

        {/* Per-policy score rows + policy CRUD */}
        {policies.isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 2 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full rounded-xl" />
            ))}
          </div>
        ) : (policies.data?.items.length ?? 0) === 0 ? (
          <div className="rounded-xl border border-white/10 bg-card/60 px-6 py-12 text-center text-sm text-muted-foreground">
            No policies yet. {perms.canManage ? "Create one — start with “SSHD: no root login”." : "Ask an admin to create the first policy."}
          </div>
        ) : (
          <section className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl">
            <header className="border-b border-white/8 px-4 py-2.5 text-sm font-semibold">Policies</header>
            <div className="divide-y divide-white/5">
              {policies.data!.items.map((p) => {
                const ps = score.data?.policies.find((x) => x.policyId === p.id);
                return (
                  <div key={p.id} className="px-4 py-3 flex flex-wrap items-center gap-3">
                    <button
                      className={`text-left flex-1 min-w-48 ${selectedPolicy === p.id ? "text-primary" : "hover:underline"}`}
                      onClick={() => setSelectedPolicy(selectedPolicy === p.id ? "all" : p.id)}
                      title={selectedPolicy === p.id ? "Showing this policy's results below — click to clear" : "Show this policy's results below"}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`text-sm font-medium ${p.enabled ? "" : "line-through text-muted-foreground"}`}>{p.name}</span>
                        <ComplianceSeverityBadge severity={p.severity} />
                        <Badge variant="outline" className="text-[10px] font-mono">{checkSummary(p.check)}</Badge>
                        {p.scope !== "all" && (
                          <Badge variant="secondary" className="text-[10px]">
                            {p.scope}: {p.scopeValues.join(", ")}
                          </Badge>
                        )}
                      </div>
                      <div className="text-[11px] text-muted-foreground mt-1">
                        {p.counts.applicable} applicable · {p.counts.pass} pass · <span className={p.counts.fail ? "text-destructive" : ""}>{p.counts.fail} fail</span> ·{" "}
                        {p.counts.unsupported} unsupported · {p.counts.unknown} unknown · last checked {relativeTime(p.counts.lastCheckedAt)}
                        {p.counts.openViolations > 0 && <span className="text-destructive"> · {p.counts.openViolations} open</span>}
                      </div>
                    </button>
                    <div className={`text-lg font-bold w-14 text-right ${scoreTone(ps?.score ?? null)}`}>{fmtScore(ps?.score ?? null)}</div>
                    <div className="w-24 text-right text-[11px] text-muted-foreground" title="Share of applicable hosts the checks could actually read">
                      coverage {ps?.coverage == null ? "—" : `${Math.round(ps.coverage * 100)}%`}
                    </div>
                    <div className="flex items-center gap-1">
                      {perms.canManage && (
                        <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" disabled={toggleEnabled.isPending} onClick={() => toggleEnabled.mutate(p)}>
                          {p.enabled ? "Disable" : "Enable"}
                        </Button>
                      )}
                      {perms.canManage && (
                        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => { setEditing(p); setFormOpen(true); }} title="Edit policy">
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {perms.canDelete && (
                        <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => setDeleting(p)} title="Delete policy">
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Open violations: the actionable list. Only a real passing verdict
            closes one, so an entry here is a host that answered and disagreed. */}
        <section className="rounded-xl border border-destructive/25 bg-card/60 backdrop-blur-md shadow-xl">
          <header className="border-b border-white/8 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-destructive" /> Open violations
              {violationItems.length > 0 && <Badge variant="destructive" className="text-[10px]">{violationItems.length}</Badge>}
            </span>
            <span className="text-[11px] text-muted-foreground">
              Closed only by a scan that read the host and passed — never by a host that stopped answering
            </span>
          </header>
          {violations.isLoading ? (
            <div className="p-4 space-y-2">
              {Array.from({ length: 2 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full rounded-md" />
              ))}
            </div>
          ) : violationItems.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              No open violations{selectedPolicy !== "all" ? " for this policy" : ""}. Verdicts of “unsupported” or “unknown” are
              not violations — they are missing evidence, listed in the results below.
            </p>
          ) : (
            <ul className="divide-y divide-white/5">
              {violationItems.map((v) => (
                <li key={v.id} className="px-4 py-2.5 flex flex-wrap items-start gap-x-3 gap-y-1 text-xs">
                  <ComplianceSeverityBadge severity={v.severity} />
                  <Link to="/servers/$serverId" params={{ serverId: String(v.serverId) }} className="flex items-center gap-1 font-medium hover:underline">
                    <Server className="h-3.5 w-3.5 text-muted-foreground" />
                    {v.hostname}
                  </Link>
                  <span className="text-muted-foreground">{v.policyName}</span>
                  <Badge variant="outline" className="text-[10px]">
                    was {v.fromStatus === "new" ? "never checked" : v.fromStatus}
                  </Badge>
                  <div className="w-full sm:w-auto sm:flex-1 sm:text-right text-[11px] text-muted-foreground font-mono break-all" title={v.evidence.command}>
                    {v.evidence.interpretation}
                    {v.evidence.rawTruncated && <span className="text-amber-500"> · raw truncated</span>}
                  </div>
                  <span className="text-[10px] text-muted-foreground whitespace-nowrap">since {relativeTime(v.detectedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          {violations.hasNextPage && (
            <div className="flex justify-center border-t border-white/5 py-2">
              <Button variant="outline" size="sm" disabled={violations.isFetchingNextPage} onClick={() => violations.fetchNextPage()}>
                {violations.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}
                Load more
              </Button>
            </div>
          )}
        </section>

        {/* Results with evidence */}
        <section className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl">
          <header className="border-b border-white/8 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-muted-foreground" /> Latest results
            </span>
            <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as ComplianceStatus | "all")}>
              <SelectTrigger className="h-8 w-40 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="fail">Failing</SelectItem>
                <SelectItem value="pass">Passing</SelectItem>
                <SelectItem value="unsupported">Unsupported</SelectItem>
                <SelectItem value="unknown">Unknown</SelectItem>
              </SelectContent>
            </Select>
          </header>
          {results.isLoading ? (
            <div className="p-4 space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full rounded-md" />
              ))}
            </div>
          ) : results.error ? (
            <p className="p-4 text-sm text-destructive">{(results.error as Error).message}</p>
          ) : items.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              No stored verdicts{statusFilter !== "all" ? ` with status "${statusFilter}"` : ""} yet. Run a scan.
            </p>
          ) : (
            <ul className="divide-y divide-white/5">
              {items.map((r) => (
                <li key={r.id} className="px-4 py-2.5 flex flex-wrap items-start gap-x-3 gap-y-1 text-xs">
                  <ComplianceStatusBadge status={r.status} />
                  <Link to="/servers/$serverId" params={{ serverId: String(r.serverId) }} className="flex items-center gap-1 font-medium hover:underline">
                    <Server className="h-3.5 w-3.5 text-muted-foreground" />
                    {r.hostname}
                  </Link>
                  <span className="text-muted-foreground">{r.policyName}</span>
                  {/* Evidence: what was run, whether the capture was cut, and what
                      the engine read from it. The raw capture itself is not stored
                      (it can carry whole config files) — the command + verdict +
                      truncation flag are the audit line. */}
                  <div className="w-full sm:w-auto sm:flex-1 sm:text-right text-[11px] break-all">
                    <div className="font-mono text-muted-foreground">{r.evidence.command}</div>
                    <div className="mt-0.5">
                      {r.evidence.interpretation}
                      {r.evidence.reason ? <span className="text-muted-foreground"> — {r.evidence.reason}</span> : null}
                      {r.evidence.rawTruncated && (
                        <Badge variant="warning" className="ml-1 text-[9px]">capture truncated</Badge>
                      )}
                    </div>
                  </div>
                  <span className="text-[10px] text-muted-foreground whitespace-nowrap">{relativeTime(r.checkedAt)}</span>
                </li>
              ))}
            </ul>
          )}
          {results.hasNextPage && (
            <div className="flex justify-center border-t border-white/5 py-2">
              <Button variant="outline" size="sm" disabled={results.isFetchingNextPage} onClick={() => results.fetchNextPage()}>
                {results.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}
                Load more
              </Button>
            </div>
          )}
        </section>
      </div>

      <CompliancePolicyFormDialog open={formOpen} onOpenChange={setFormOpen} policy={editing} />

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete policy “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Soft delete: stored results and violation history stay as evidence. Open violations close as “deleted”. Every scan stops checking this rule.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={() => deleting && remove.mutate(deleting.id)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
