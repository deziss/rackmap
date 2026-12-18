import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_INBOUND_OUTCOMES,
  type WebhookDeliveryStatus,
  type WebhookEndpointDto,
  type WebhookInboundDto,
  type WebhookInboundOutcome,
  type WebhookSourceDto,
} from "@inv/shared";
import { Loader2, RefreshCw } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fetchDeliveries, fetchEndpointDeliveries, fetchInbound, fetchSourceInbound, webhookKeys } from "@/lib/webhooks-api";
import { relTime } from "@/components/maintenance/maintenance-shared";

/**
 * What RackMap sent out, and what arrived.
 *
 * Both logs are stored sanitized: errors have URLs and tokens replaced with
 * `[url]`/`[token]`, control characters collapsed and length bounded, and bodies
 * are truncated to the configured retention size. So showing them verbatim is
 * deliberate — the raw receiver output is what an operator needs to debug a
 * broken receiver, and nothing secret survives the sanitizer anyway.
 */

const DELIVERY_VARIANT: Record<WebhookDeliveryStatus, "secondary" | "default" | "success" | "destructive" | "warning" | "outline"> = {
  pending: "secondary",
  sending: "default",
  retrying: "warning",
  succeeded: "success",
  failed: "destructive",
  expired: "destructive",
  suppressed: "outline",
};

export function DeliveryStatusBadge({ status }: { status: WebhookDeliveryStatus }) {
  return <Badge variant={DELIVERY_VARIANT[status] ?? "secondary"} className="text-[10px] capitalize">{status}</Badge>;
}

export function DeliveryLog({
  endpoint,
  open,
  onOpenChange,
  embedded = false,
}: {
  /** Omit to show every endpoint's deliveries. */
  endpoint?: WebhookEndpointDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Render as a plain block for embedding in a page instead of as a modal. */
  embedded?: boolean;
}) {
  const [status, setStatus] = useState<WebhookDeliveryStatus | "all">("all");
  const id = endpoint?.id ?? 0;
  // Key on the endpoint identity, not just the id: this component is mounted for
  // the whole page (one instance) and switching which endpoint's log is open must
  // not reuse the previous endpoint's rows.
  const q = useInfiniteQuery({
    queryKey: webhookKeys.deliveries({ endpointId: endpoint?.id ?? null, status }),
    queryFn: ({ pageParam }) => {
      const params = { status: status === "all" ? undefined : status, cursor: pageParam ?? undefined, limit: 50 };
      return endpoint ? fetchEndpointDeliveries(id, params) : fetchDeliveries(params);
    },
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: open,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];

  const body = (
    <>
        <div className="flex items-center gap-2">
          <Select value={status} onValueChange={(v) => setStatus(v as WebhookDeliveryStatus | "all")}>
            <SelectTrigger className="w-40 h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              {WEBHOOK_DELIVERY_STATUSES.map((s) => (
                <SelectItem key={s} value={s} className="capitalize">
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" className="h-8" onClick={() => q.refetch()} disabled={q.isFetching} aria-label="Refresh">
            <RefreshCw className={`h-3.5 w-3.5 ${q.isFetching ? "animate-spin" : ""}`} />
          </Button>
        </div>

        <div className="rounded-lg border border-white/10 overflow-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-white/8 bg-white/3 text-left text-muted-foreground uppercase tracking-wider">
                <th className="px-3 py-2 font-semibold">When</th>
                <th className="px-3 py-2 font-semibold">Event</th>
                <th className="px-3 py-2 font-semibold">Status</th>
                <th className="px-3 py-2 font-semibold">Tries</th>
                <th className="px-3 py-2 font-semibold">Result</th>
              </tr>
            </thead>
            <tbody>
              {q.isLoading && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                    <Loader2 className="inline h-4 w-4 animate-spin" />
                  </td>
                </tr>
              )}
              {!q.isLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                    Nothing yet.
                  </td>
                </tr>
              )}
              {rows.map((d) => (
                <tr key={d.id} className="border-b border-white/5 last:border-0">
                  <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{relTime(d.sentAt ?? d.createdAt)}</td>
                  <td className="px-3 py-2">
                    {d.kind === "test" ? <span className="text-muted-foreground">test POST</span> : d.event ? `${d.event.title}` : <span className="text-muted-foreground">event {d.alertEventId}</span>}
                    {d.event && <div className="text-[10px] text-muted-foreground">{d.event.severity}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <DeliveryStatusBadge status={d.status} />
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {d.attempts}/{d.maxAttempts}
                    {d.status === "retrying" && <div className="text-[10px]">next {relTime(d.nextAttemptAt)}</div>}
                  </td>
                  <td className="px-3 py-2">
                    {d.lastError ? (
                      <span className="text-destructive break-all" title={d.lastError ?? undefined}>
                        {d.lastError}
                      </span>
                    ) : d.lastStatusCode != null ? (
                      <span className="text-muted-foreground">
                        HTTP {d.lastStatusCode}
                        {d.lastLatencyMs != null && ` in ${d.lastLatencyMs}ms`}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                    {d.responseBody && (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-[10px] text-muted-foreground">response</summary>
                        <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-black/30 p-2 text-[10px]">{d.responseBody}</pre>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {q.hasNextPage && (
          <Button size="sm" variant="outline" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {q.isFetchingNextPage ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
            Load more
          </Button>
        )}
    </>
  );

  if (embedded) return <div className="space-y-3">{body}</div>;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Delivery log{endpoint ? ` - ${endpoint.name}` : ""}</DialogTitle>
          <DialogDescription>Every attempt RackMap made, including the ones a maintenance window suppressed.</DialogDescription>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}

const OUTCOME_VARIANT: Record<WebhookInboundOutcome, "success" | "warning" | "destructive"> = {
  accepted: "success",
  duplicate: "warning",
  rejected: "destructive",
};

/** One inbound POST: outcome, what it was allowed to do, and the stored body. */
export function InboundRow({ row, showSource }: { row: WebhookInboundDto; showSource?: boolean }) {
  return (
    <tr className="border-b border-white/5 last:border-0">
      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{relTime(row.createdAt)}</td>
      {showSource && <td className="px-3 py-2 text-muted-foreground">#{row.sourceId}</td>}
      <td className="px-3 py-2">
        <Badge variant={OUTCOME_VARIANT[row.outcome] ?? "secondary"} className="text-[10px]">
          {row.outcome}
          {row.reason ? `: ${row.reason}` : ""}
        </Badge>
        <div className="text-[10px] text-muted-foreground mt-0.5">HTTP {row.statusCode}</div>
      </td>
      <td className="px-3 py-2 text-xs">
        {row.actions.length === 0 ? (
          <span className="text-muted-foreground">recorded only</span>
        ) : (
          <span className="flex flex-wrap gap-1">
            {row.actions.map((a) => (
              <Badge key={a} variant="secondary" className="text-[10px]">
                {a}
              </Badge>
            ))}
          </span>
        )}
        {row.matchedServerId != null && <div className="text-[10px] text-muted-foreground">server #{row.matchedServerId}</div>}
        {row.runbookRunId != null && <div className="text-[10px] text-muted-foreground">run #{row.runbookRunId}</div>}
      </td>
      <td className="px-3 py-2 text-[11px] text-muted-foreground">
        {row.remoteIp ?? "unknown"}
        {row.latencyMs != null && <div>{row.latencyMs}ms</div>}
        {row.contentLength != null && <div>{row.contentLength} bytes declared</div>}
      </td>
      <td className="px-3 py-2">
        {row.rawBody && (
          <details className="max-w-xs">
            <summary className="cursor-pointer text-[10px] text-muted-foreground">
              body{row.bodyTruncated ? " (truncated)" : ""}
            </summary>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-black/30 p-2 text-[10px]">{row.rawBody}</pre>
            {row.attempts && row.attempts.length > 0 && (
              <ul className="mt-2 space-y-0.5 text-[10px] text-muted-foreground">
                {row.attempts.map((a) => (
                  <li key={a.id}>
                    {a.ok ? "ok" : "FAILED"} {a.kind}
                    {a.detail ? ` - ${a.detail}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </details>
        )}
      </td>
    </tr>
  );
}

export function InboundLog({
  source,
  open,
  onOpenChange,
  embedded = false,
}: {
  /** Omit to show every source's POSTs. */
  source?: WebhookSourceDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Render as a plain block for embedding in a page instead of as a modal. */
  embedded?: boolean;
}) {
  const [outcome, setOutcome] = useState<WebhookInboundOutcome | "all">("all");
  const q = useInfiniteQuery({
    queryKey: webhookKeys.inbound({ sourceId: source?.id ?? null, outcome }),
    queryFn: ({ pageParam }) => {
      const params = { outcome: outcome === "all" ? undefined : outcome, cursor: pageParam ?? undefined, limit: 50 };
      return source ? fetchSourceInbound(source.id, params) : fetchInbound(params);
    },
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: open,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];

  const body = (
    <>
        <div className="flex items-center gap-2">
          <Select value={outcome} onValueChange={(v) => setOutcome(v as WebhookInboundOutcome | "all")}>
            <SelectTrigger className="w-40 h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All outcomes</SelectItem>
              {WEBHOOK_INBOUND_OUTCOMES.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" className="h-8" onClick={() => q.refetch()} disabled={q.isFetching} aria-label="Refresh">
            <RefreshCw className={`h-3.5 w-3.5 ${q.isFetching ? "animate-spin" : ""}`} />
          </Button>
        </div>

        <div className="rounded-lg border border-white/10 overflow-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-white/8 bg-white/3 text-left text-muted-foreground uppercase tracking-wider">
                <th className="px-3 py-2 font-semibold">When</th>
                {!source && <th className="px-3 py-2 font-semibold">Src</th>}
                <th className="px-3 py-2 font-semibold">Outcome</th>
                <th className="px-3 py-2 font-semibold">Did</th>
                <th className="px-3 py-2 font-semibold">From</th>
                <th className="px-3 py-2 font-semibold">Payload</th>
              </tr>
            </thead>
            <tbody>
              {q.isLoading && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                    <Loader2 className="inline h-4 w-4 animate-spin" />
                  </td>
                </tr>
              )}
              {!q.isLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                    Nothing has POSTed here yet.
                  </td>
                </tr>
              )}
              {rows.map((r) => (
                <InboundRow key={r.id} row={r} showSource={!source} />
              ))}
            </tbody>
          </table>
        </div>

        {q.hasNextPage && (
          <Button size="sm" variant="outline" onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {q.isFetchingNextPage ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
            Load more
          </Button>
        )}
    </>
  );

  if (embedded) return <div className="space-y-3">{body}</div>;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Inbound log{source ? ` - ${source.name}` : ""}</DialogTitle>
          <DialogDescription>
            Every POST that reached a known source, including refusals. Unknown or revoked tokens are answered 404 and deliberately not
            recorded, so a token guesser cannot fill the log.
          </DialogDescription>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
