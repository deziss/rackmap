import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BulkExecuteResponse, BulkOperation, BulkSelection } from "@inv/shared";
import { ChevronDown, Layers, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { bulkKeys, fetchBulkActions, previewBulk } from "@/lib/bulk-api";
import { ApiError } from "@/lib/api";
import { serverKeys } from "@/lib/queries";
import { BulkActionDialog } from "./bulk-action-dialog";
import { BulkResultsDialog } from "./bulk-results-dialog";

/**
 * The bulk action bar (T2-3): appears over the servers table when hosts are
 * selected, lists the operations THIS user may run (the API computes `allowed`
 * from role permissions and `licensed` from the licence), and can preview the
 * selection before anything runs.
 */

interface Props {
  /** Current explicit selection (checked rows). Never empty when the bar shows. */
  serverIds: number[];
  hostnames: string[];
  onClear: () => void;
}

export function BulkActionBar({ serverIds, hostnames, onClear }: Props) {
  const qc = useQueryClient();
  const actionsQ = useQuery({ queryKey: bulkKeys.actions(), queryFn: fetchBulkActions, staleTime: 60_000 });

  const [pendingOp, setPendingOp] = useState<BulkOperation | null>(null);
  const [pendingLabel, setPendingLabel] = useState("");
  const [pendingDestructive, setPendingDestructive] = useState(false);
  const [results, setResults] = useState<BulkExecuteResponse | null>(null);
  const [resultsLabel, setResultsLabel] = useState("");
  const [previewCount, setPreviewCount] = useState<number | null>(null);

  const selection: BulkSelection = {
    serverIds,
    tagIds: [],
    environments: [],
    locationIds: [],
    rackIds: [],
    excludeServerIds: [],
  };

  const previewMutation = useMutation({
    mutationFn: () => previewBulk(selection),
    onSuccess: (p) => setPreviewCount(p.selection.count),
    onError: (e: Error) => {
      setPreviewCount(null);
      toast.error(`Preview failed: ${e.message}`);
    },
  });

  function openOperation(op: BulkOperation, destructive: boolean, label: string) {
    setPendingLabel(label);
    setPendingDestructive(destructive);
    setPendingOp(op);
  }

  return (
    <>
      <div className="rounded-lg border border-primary/25 bg-primary/10 px-3 py-2 flex items-center gap-2.5 flex-wrap">
        <Layers className="h-4 w-4 text-primary" />
        <span className="text-sm font-medium">
          {serverIds.length} host{serverIds.length === 1 ? "" : "s"} selected
        </span>
        {previewCount !== null && (
          <span className="text-xs text-muted-foreground">
            preview: {previewCount} live host{previewCount === 1 ? "" : "s"} match{previewCount === 1 ? "es" : ""} this selection
          </span>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" className="gap-1.5 h-8 text-xs" disabled={!actionsQ.data}>
              Bulk actions
              <ChevronDown className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <DropdownMenuLabel>Run on {serverIds.length} host{serverIds.length === 1 ? "" : "s"}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {actionsQ.data?.items.map((item) => {
              const blocked = !item.allowed || !item.licensed;
              return (
                <DropdownMenuItem
                  key={item.operation}
                  disabled={blocked}
                  title={
                    !item.allowed
                      ? "Your role cannot perform the single-host version of this action"
                      : !item.licensed
                        ? "Not available under this installation's licence"
                        : undefined
                  }
                  className={blocked ? "opacity-50" : undefined}
                  onClick={() => openOperation(item.operation as BulkOperation, item.destructive, item.label)}
                >
                  {item.label}
                  {item.allowed && !item.licensed && <span className="ml-auto text-[10px] text-amber-400">licence</span>}
                  {!item.allowed && <span className="ml-auto text-[10px] text-muted-foreground">no permission</span>}
                </DropdownMenuItem>
              );
            })}
            {actionsQ.isError && (
              <div className="px-2 py-1.5 text-xs text-muted-foreground">
                Could not load actions: {(actionsQ.error as ApiError)?.message ?? "error"}
              </div>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          size="sm"
          variant="ghost"
          className="h-8 text-xs"
          onClick={() => previewMutation.mutate()}
          disabled={previewMutation.isPending}
          title="Ask the API which hosts this selection resolves to (deleted hosts are never included)"
        >
          Preview hosts
        </Button>

        <Button size="sm" variant="ghost" className="h-8 text-xs gap-1.5 ml-auto" onClick={onClear}>
          <X className="h-3.5 w-3.5" /> Clear
        </Button>
      </div>

      <BulkActionDialog
        open={pendingOp !== null}
        onOpenChange={(o) => !o && setPendingOp(null)}
        operation={pendingOp}
        selection={selection}
        hostnames={hostnames}
        destructive={pendingDestructive}
        onDone={(res) => {
          setResults(res);
          setResultsLabel(pendingLabel || res.operation);
          qc.invalidateQueries({ queryKey: serverKeys.all });
          setPendingOp(null);
          onClear();
        }}
      />
      <BulkResultsDialog
        open={results !== null}
        onOpenChange={(o) => !o && setResults(null)}
        response={results}
        label={resultsLabel}
      />
    </>
  );
}
