import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, Loader2, RefreshCw, Scale } from "lucide-react";
import { toast } from "sonner";
import { complianceKeys, fetchServerCompliance, scanServerCompliance } from "@/lib/compliance-api";
import { ComplianceStatusBadge, fmtScore, relativeTime, scoreTone, useCompliancePermissions } from "./compliance-bits";

/**
 * Compliance posture of one server, for the server detail page — same shape
 * as the patch card: a badge in the title, a Scan button, a compact table of
 * the latest verdicts with their evidence.
 */

const COLLAPSED_ROWS = 8;

export function ServerComplianceCard({ serverId }: { serverId: number }) {
  const qc = useQueryClient();
  const perms = useCompliancePermissions();
  const [expanded, setExpanded] = useState(false);
  const { data: comp, isLoading, error } = useQuery({
    queryKey: complianceKeys.server(serverId),
    queryFn: () => fetchServerCompliance(serverId),
    enabled: perms.canRead,
  });

  const scan = useMutation({
    mutationFn: () => scanServerCompliance(serverId),
    onSuccess: (res) => {
      if (!res.answered) toast.error("Host did not answer — verdicts stored as unknown");
      else if (res.newViolations > 0) toast.error(`Scan finished: ${res.newViolations} new violation${res.newViolations === 1 ? "" : "s"}`);
      else toast.success("Scan finished");
    },
    onError: (err: Error) => toast.error(`Scan failed: ${err.message}`),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: complianceKeys.server(serverId) });
      qc.invalidateQueries({ queryKey: complianceKeys.all });
    },
  });

  if (!perms.canRead) return null;

  const results = comp?.results ?? [];
  const shown = expanded ? results : results.slice(0, COLLAPSED_ROWS);
  const open = comp?.violations.filter((v) => !v.resolvedAt).length ?? 0;

  return (
    <Card>
      <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0 gap-2">
        <CardTitle className="text-sm font-semibold flex items-center gap-2">
          <Scale className="h-4 w-4 text-primary" />
          Compliance
          {comp && (
            <Badge variant={comp.score === null ? "outline" : comp.score >= 1 ? "success" : "destructive"} className="text-[10px]">
              {comp.score === null ? "No answers yet" : `${fmtScore(comp.score)} compliant`}
            </Badge>
          )}
          {open > 0 && <Badge variant="destructive" className="text-[10px]">{open} open violation{open === 1 ? "" : "s"}</Badge>}
        </CardTitle>
        <div className="flex items-center gap-1.5">
          <Button variant="ghost" size="sm" className="h-7 text-xs" asChild>
            <Link to="/compliance">Policies</Link>
          </Button>
          {perms.canScan && (
            <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" disabled={scan.isPending} onClick={() => scan.mutate()}>
              {scan.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {scan.isPending ? "Scanning…" : "Scan"}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-2 space-y-3">
        {isLoading ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading compliance status…
          </div>
        ) : error ? (
          <p className="text-xs text-destructive">{(error as Error).message}</p>
        ) : !comp ? (
          <p className="text-xs text-muted-foreground">
            No stored verdicts. {perms.canScan ? "Press Scan to run the applicable policies against this host." : "The nightly scan will pick it up."}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
              <Stat label="Score" value={fmtScore(comp.score)} toneClass={scoreTone(comp.score)} />
              <Stat label="Pass" value={comp.counts.pass} />
              <Stat label="Fail" value={comp.counts.fail} toneClass={comp.counts.fail ? "text-destructive" : undefined} />
              <Stat label="Unsupported" value={comp.counts.unsupported} />
              <Stat label="Last check" value={relativeTime(comp.lastCheckedAt)} />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Score is pass/(pass+fail) over the {comp.counts.applicable} applicable policies; unsupported and unknown are excluded from it, never counted as passing.
            </p>
            {comp.counts.unknown > 0 && (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/15 p-2 text-[11px] font-medium text-amber-900 dark:text-amber-200">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
                <span>{comp.counts.unknown} verdict(s) are “unknown” — the last scan could not read this host. That is missing evidence, not compliance.</span>
              </div>
            )}
            {shown.length > 0 && (
              <div className="rounded-md border border-white/10 overflow-hidden">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="bg-white/3 text-muted-foreground">
                      <th className="px-2 py-1.5 text-left font-semibold">Policy</th>
                      <th className="px-2 py-1.5 text-left font-semibold">Verdict</th>
                      <th className="px-2 py-1.5 text-left font-semibold">Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => (
                      <tr key={r.id} className="border-t border-white/5 align-top">
                        <td className="px-2 py-1.5">{r.policyName}</td>
                        <td className="px-2 py-1.5">
                          <ComplianceStatusBadge status={r.status} />
                        </td>
                        <td className="px-2 py-1.5">
                          <div className="text-muted-foreground">{r.evidence.interpretation}</div>
                          {r.evidence.reason && <div className="text-muted-foreground/80">{r.evidence.reason}</div>}
                          <div className="text-[10px] text-muted-foreground/70 font-mono mt-0.5">
                            {r.evidence.command}
                            {r.evidence.rawTruncated && <span className="text-amber-500"> · capture truncated</span>}
                            {' · '}
                            {relativeTime(r.checkedAt)}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {results.length > COLLAPSED_ROWS && (
                  <div className="flex items-center justify-between border-t border-white/5 px-2 py-1.5 text-[11px] text-muted-foreground">
                    <span>{results.length} policies</span>
                    <button className="underline hover:text-foreground" onClick={() => setExpanded((e) => !e)}>
                      {expanded ? "Show fewer" : "Show all"}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Stat({ label, value, toneClass }: { label: string; value: string | number; toneClass?: string }) {
  return (
    <div className="rounded-md border border-white/10 bg-white/3 px-2.5 py-1.5">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={`text-sm font-semibold truncate ${toneClass ?? ""}`}>{value}</div>
    </div>
  );
}
