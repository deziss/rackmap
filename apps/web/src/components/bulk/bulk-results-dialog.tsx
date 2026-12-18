import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { BulkExecuteResponse, BulkHostResult, BulkHostStatus } from "@inv/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, XCircle, MinusCircle, Wrench } from "lucide-react";

/**
 * What a fleet action actually did, host by host (T2-3).
 *
 * The API guarantees one row per resolved host with a machine status; this
 * presents exactly that, sorted failed-first. Nothing is summarised away: a
 * batch that "mostly worked" is only useful if you can see WHICH hosts didn't.
 */

const STATUS_META: Record<BulkHostStatus, { label: string; icon: typeof CheckCircle2; className: string }> = {
  succeeded: { label: "Succeeded", icon: CheckCircle2, className: "text-emerald-400" },
  failed: { label: "Failed", icon: XCircle, className: "text-rose-400" },
  skipped: { label: "Skipped", icon: MinusCircle, className: "text-amber-400" },
};

const STATUS_ORDER: Record<BulkHostStatus, number> = { failed: 0, skipped: 1, succeeded: 2 };

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  response: BulkExecuteResponse | null;
  label: string;
}

export function BulkResultsDialog({ open, onOpenChange, response, label }: Props) {
  const [filter, setFilter] = useState<"all" | BulkHostStatus>("all");

  const rows = useMemo(() => {
    if (!response) return [];
    return [...response.results]
      .filter((r) => filter === "all" || r.status === filter)
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.hostname.localeCompare(b.hostname));
  }, [response, filter]);

  if (!response) return null;
  const { summary } = response;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {summary.total} host{summary.total === 1 ? "" : "s"}: {summary.succeeded} succeeded, {summary.failed} failed,{" "}
            {summary.skipped} skipped.
          </DialogDescription>
        </DialogHeader>

        {response.window && (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
            <Wrench className="h-4 w-4 text-primary shrink-0" />
            <span>
              Booked window{" "}
              <Link to="/maintenance" className="text-primary hover:underline font-medium">
                #{response.window.id} {response.window.name}
              </Link>
            </span>
          </div>
        )}

        <div className="flex gap-1.5 flex-wrap">
          {(["all", "failed", "skipped", "succeeded"] as const).map((f) => (
            <Button
              key={f}
              size="sm"
              variant={filter === f ? "secondary" : "ghost"}
              className="h-7 text-xs capitalize gap-1"
              onClick={() => setFilter(f)}
            >
              {f}
              <span className="text-muted-foreground">{f === "all" ? summary.total : summary[f]}</span>
            </Button>
          ))}
        </div>

        <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-border divide-y divide-border/60">
          {rows.length === 0 && <p className="px-3 py-6 text-center text-sm text-muted-foreground">No hosts in this view.</p>}
          {rows.map((r) => (
            <ResultRow key={r.serverId} row={r} />
          ))}
        </div>

        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ResultRow({ row }: { row: BulkHostResult }) {
  const meta = STATUS_META[row.status];
  const Icon = meta.icon;
  return (
    <div className="flex items-start gap-2.5 px-3 py-2 text-sm">
      <Icon className={`h-4 w-4 mt-0.5 shrink-0 ${meta.className}`} />
      <div className="min-w-0 flex-1">
        <div className="font-mono text-xs font-medium truncate">{row.hostname}</div>
        {row.status === "failed" && (
          <div className="text-xs text-muted-foreground mt-0.5">
            {row.message}
            {row.errorCode && (
              <Badge variant="outline" className="ml-1.5 text-[10px] font-mono">
                {row.errorCode}
              </Badge>
            )}
          </div>
        )}
        {row.status === "skipped" && <div className="text-xs text-muted-foreground mt-0.5 font-mono">{row.skippedReason}</div>}
        {row.detail && <div className="text-xs text-muted-foreground mt-0.5">{row.detail}</div>}
      </div>
    </div>
  );
}
