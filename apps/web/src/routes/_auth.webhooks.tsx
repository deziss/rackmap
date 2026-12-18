import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WebhookEndpointDto, WebhookSourceDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Copy, Eye, History, KeyRound, Pencil, Plus, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { fetchMe, systemKeys } from "@/lib/queries";
import { relTime } from "@/components/maintenance/maintenance-shared";
import {
  deleteEndpoint,
  deleteSource,
  fetchEndpoints,
  fetchSources,
  ingestUrl,
  revealSourceToken,
  rotateEndpointSecret,
  rotateSourceToken,
  testEndpoint,
  updateEndpoint,
  updateSource,
  webhookKeys,
} from "@/lib/webhooks-api";

import { EndpointFormDialog } from "@/components/webhooks/endpoint-form-dialog";
import { SourceFormDialog } from "@/components/webhooks/source-form-dialog";
import { WebhookQuietHoursDialog } from "@/components/webhooks/webhook-quiet-hours-dialog";
import { DeliveryLog, InboundLog } from "@/components/webhooks/webhook-logs";

/**
 * Webhook administration (T2-6), one screen for both directions.
 *
 * Two kinds of credential live here and both are treated the same way the rest
 * of the product treats a bearer secret: never shown in a list, reveal and
 * rotate are explicit audited actions, and a newly created one is displayed
 * exactly once.
 *
 *  - Outbound endpoints: the destination URL and HMAC secret are stored
 *    encrypted and cannot be read back at all, so editors see a masked hint only.
 *    The URL is treated as untrusted input server-side (SSRF guard on save and on
 *    every delivery).
 *  - Inbound sources: the ingest URL contains a bearer token. Holding it means
 *    being able to post as that source, so the full URL exists in exactly three
 *    API responses (create, rotate, reveal) and in no list or audit row.
 */

export const Route = createFileRoute("/_auth/webhooks")({
  component: WebhooksPage,
});

/** A secret shown once. Deliberately has no way to show it again later. */
type Shown = { title: string; lines: { label: string; value: string }[]; warning: string };

function WebhooksPage() {
  const qc = useQueryClient();
  const can = useWebhookPermissions();

  const [editEndpoint, setEditEndpoint] = useState<WebhookEndpointDto | null>(null);
  const [creatingEndpoint, setCreatingEndpoint] = useState(false);
  const [deleteEp, setDeleteEp] = useState<WebhookEndpointDto | null>(null);
  const [quietFor, setQuietFor] = useState<WebhookEndpointDto | null>(null);
  const [logFor, setLogFor] = useState<WebhookEndpointDto | null>(null);

  const [editSource, setEditSource] = useState<WebhookSourceDto | null>(null);
  const [creatingSource, setCreatingSource] = useState(false);
  const [deleteSrc, setDeleteSrc] = useState<WebhookSourceDto | null>(null);
  const [inboundFor, setInboundFor] = useState<WebhookSourceDto | null>(null);

  const [shown, setShown] = useState<Shown | null>(null);

  const endpoints = useQuery({ queryKey: webhookKeys.endpoints(), queryFn: fetchEndpoints, enabled: can.read });
  const sources = useQuery({ queryKey: webhookKeys.sources(), queryFn: fetchSources, enabled: can.read });

  const invalidate = () => qc.invalidateQueries({ queryKey: webhookKeys.all });

  const toggleEndpoint = useMutation({
    mutationFn: (p: WebhookEndpointDto) => updateEndpoint(p.id, { enabled: !p.enabled }),
    onSuccess: (p) => {
      toast.success(p.enabled ? "Endpoint enabled" : "Endpoint paused");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleSource = useMutation({
    mutationFn: (p: WebhookSourceDto) => updateSource(p.id, { enabled: !p.enabled }),
    onSuccess: (p) => {
      toast.success(p.enabled ? "Source enabled" : "Source disabled - its ingest URL now answers 404");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const runTest = useMutation({
    mutationFn: (id: number) => testEndpoint(id),
    onSuccess: (r) => {
      if (r.ok) toast.success(`Delivered, ${r.statusCode} in ${r.latencyMs}ms`);
      else toast.error(r.error ?? `Failed (status ${r.statusCode ?? "no response"})`);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rotateSecret = useMutation({
    mutationFn: (p: WebhookEndpointDto) => rotateEndpointSecret(p.id),
    onSuccess: (dto) => {
      setShown({
        title: `New HMAC secret - ${dto.name}`,
        lines: dto.secret ? [{ label: "HMAC secret", value: dto.secret }] : [],
        warning: "The previous secret stopped verifying immediately. Update the receiving side before the next real alert.",
      });
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rotateToken = useMutation({
    mutationFn: (p: WebhookSourceDto) => rotateSourceToken(p.id),
    onSuccess: (dto) => {
      setShown({
        title: `New ingest URL - ${dto.name}`,
        lines: dto.ingestPath ? [{ label: "Ingest URL", value: ingestUrl(dto.ingestPath) }] : [],
        warning: "The old token stopped working immediately. Any sender still using it now gets a 404.",
      });
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const revealToken = useMutation({
    mutationFn: async (id: number) => ({ src: (sources.data?.items ?? []).find((s) => s.id === id)!, res: await revealSourceToken(id) }),
    onSuccess: ({ src, res }) =>
      setShown({
        title: `Ingest URL - ${src.name}`,
        lines: [{ label: "Ingest URL", value: ingestUrl(res.ingestPath) }],
        warning: "This reveal was written to the audit log. Rotate instead if you suspect the URL has leaked.",
      }),
    onError: (e: Error) => toast.error(e.message),
  });

  const removeEndpoint = useMutation({
    mutationFn: (id: number) => deleteEndpoint(id),
    onSuccess: () => {
      toast.success("Endpoint deleted");
      setDeleteEp(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const removeSource = useMutation({
    mutationFn: (id: number) => deleteSource(id),
    onSuccess: () => {
      toast.success("Source deleted");
      setDeleteSrc(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Could not copy - select it manually");
    }
  }

  if (!can.read) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold">Webhooks</h1>
        <p className="text-sm text-muted-foreground mt-2">You do not have permission to configure webhooks.</p>
      </div>
    );
  }

  const eps = endpoints.data?.items ?? [];
  const srcs = sources.data?.items ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <WebhookIcon className="h-5 w-5 text-primary" /> Webhooks
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Out: RackMap POSTs alerts to your systems. In: your systems POST events to RackMap. Both are credentials - treat the URLs
            like passwords.
          </p>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-6">
        <Tabs defaultValue="outbound">
          <TabsList>
            <TabsTrigger value="outbound">Outbound endpoints ({eps.length})</TabsTrigger>
            <TabsTrigger value="inbound">Inbound sources ({srcs.length})</TabsTrigger>
            <TabsTrigger value="activity">Recent activity</TabsTrigger>
          </TabsList>

          {/* ── Outbound ─────────────────────────────────────────────────── */}
          <TabsContent value="outbound" className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-[11px] text-muted-foreground max-w-2xl">
                A delivery is attempted on a schedule with retries and backoff, and is skipped entirely while a maintenance window
                covers the target. Resolve deliveries are never suppressed, so an incident still closes on the receiving side.
              </p>
              {can.manage && (
                <Button size="sm" onClick={() => setCreatingEndpoint(true)}>
                  <Plus className="h-4 w-4 mr-1" /> New endpoint
                </Button>
              )}
            </div>

            <TableShell loading={endpoints.isLoading} error={endpoints.isError ? (endpoints.error as Error).message : null} empty={eps.length === 0} colSpan={6} emptyText="No endpoints yet. An endpoint is just a URL that wants JSON about your fleet.">
              <thead>
                <tr className="border-b border-white/8 bg-white/3">
                  {["", "Endpoint", "Subscribed", "Last result", "Recent", ""].map((h, i) => (
                    <th key={i} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {eps.map((p) => (
                  <tr key={p.id} className="border-b border-white/5 last:border-0 hover:bg-white/4">
                    <td className="px-3 py-2.5">
                      <Switch
                        checked={p.enabled}
                        disabled={toggleEndpoint.isPending || !can.manage}
                        onCheckedChange={() => toggleEndpoint.mutate(p)}
                        aria-label={`Enable ${p.name}`}
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium">{p.name}</div>
                      <code className="text-[11px] text-muted-foreground">{p.urlHint ?? "no URL"}</code>
                      <div className="flex gap-1 mt-1">
                        {p.hasSecret ? (
                          <Badge variant="secondary" className="text-[10px] gap-1">
                            <KeyRound className="h-2.5 w-2.5" /> signed
                          </Badge>
                        ) : (
                          <Badge variant="warning" className="text-[10px]">
                            unsigned
                          </Badge>
                        )}
                        {p.consecutiveFailures > 0 && (
                          <Badge variant="destructive" className="text-[10px]">
                            {p.consecutiveFailures} failing
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground">
                      {p.events.length === 0 ? "All events" : `${p.events.length} selected`}
                      <div className="text-[10px]">{describeFilters(p)}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      {p.lastFailureAt ? (
                        <span className="text-destructive" title={p.lastError ?? undefined}>
                          failed {relTime(p.lastFailureAt)}
                        </span>
                      ) : p.lastSuccessAt ? (
                        <span className="text-emerald-400">sent {relTime(p.lastSuccessAt)}</span>
                      ) : (
                        <span className="text-muted-foreground">never sent</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground">{relTime(p.updatedAt)}</td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center justify-end gap-1">
                        <Button size="icon" variant="ghost" className="h-7 w-7" title="Delivery log" onClick={() => setLogFor(p)}>
                          <History className="h-4 w-4" />
                        </Button>
                        {can.manage && (
                          <>
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Send a test event now" disabled={runTest.isPending} onClick={() => runTest.mutate(p.id)}>
                              <RefreshCw className={`h-3.5 w-3.5 ${runTest.isPending && runTest.variables === p.id ? "animate-spin" : ""}`} />
                            </Button>
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Quiet hours" onClick={() => setQuietFor(p)}>
                              <ClockOff className="h-3.5 w-3.5" />
                            </Button>
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => setEditEndpoint(p)}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                          </>
                        )}
                        {can.rotateToken && (
                          <Button size="icon" variant="ghost" className="h-7 w-7" title="Rotate HMAC secret (old one stops working)" disabled={rotateSecret.isPending} onClick={() => rotateSecret.mutate(p)}>
                            <KeyRound className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {can.del && (
                          <Button size="icon" variant="ghost" className="h-7 w-7" title="Delete" onClick={() => setDeleteEp(p)}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </TabsContent>

          {/* ── Inbound ──────────────────────────────────────────────────── */}
          <TabsContent value="inbound" className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-[11px] text-muted-foreground max-w-2xl">
                An inbound POST can only do what its source is wired to do here: record the payload, annotate a server it matches by a
                path you named, and - only if the runbook is separately marked webhook-dispatchable - queue a run under that runbook's
                own approval rules.
              </p>
              {can.manage && (
                <Button size="sm" onClick={() => setCreatingSource(true)}>
                  <Plus className="h-4 w-4 mr-1" /> New source
                </Button>
              )}
            </div>

            <TableShell loading={sources.isLoading} error={sources.isError ? (sources.error as Error).message : null} empty={srcs.length === 0} colSpan={6} emptyText="No inbound sources yet. Create one to give a monitoring system or partner a URL to POST to.">
              <thead>
                <tr className="border-b border-white/8 bg-white/3">
                  {["", "Source", "Wiring", "Runbook", "Last seen", ""].map((h, i) => (
                    <th key={i} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {srcs.map((s) => (
                  <tr key={s.id} className="border-b border-white/5 last:border-0 hover:bg-white/4">
                    <td className="px-3 py-2.5">
                      <Switch
                        checked={s.enabled}
                        disabled={toggleSource.isPending || !can.manage}
                        onCheckedChange={() => toggleSource.mutate(s)}
                        aria-label={`Enable ${s.name}`}
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium">{s.name}</div>
                      <code className="text-[11px] text-muted-foreground">token {s.tokenPrefix ?? "none"}</code>
                      <div className="flex gap-1 mt-1">
                        {s.requireSignature ? (
                          s.hasSecret ? (
                            <Badge variant="secondary" className="text-[10px] gap-1">
                              <KeyRound className="h-2.5 w-2.5" /> signature required
                            </Badge>
                          ) : (
                            <Badge variant="destructive" className="text-[10px]">
                              signatures required but no secret
                            </Badge>
                          )
                        ) : (
                          <Badge variant="warning" className="text-[10px]">
                            token only
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground">
                      {s.matchField === "none" ? "No matching" : `Match ${s.matchField} via ${s.matchPath}`}
                      <div className="text-[10px]">
                        {[s.noteTemplate ? "note" : null, s.tagNames.length ? `${s.tagNames.length} tag(s)` : null, s.dedupePath ? `dedupe ${s.dedupePath}` : null]
                          .filter(Boolean)
                          .join(" · ") || "record only"}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      {s.runbookId == null ? (
                        <span className="text-muted-foreground">none</span>
                      ) : (
                        <div className="space-y-1">
                          {/* Its own page is where requireApproval and runAs are set,
                              which are exactly the two things that decide whether a
                              webhook run queues or waits. */}
                          <Link to="/runbooks/$runbookId" params={{ runbookId: String(s.runbookId) }} className="hover:underline">
                            {s.runbookName}
                          </Link>
                          {s.runbookDispatchable ? (
                            <Badge variant={s.runbookRequiresApproval ? "warning" : "success"} className="text-[10px]">
                              {s.runbookRequiresApproval ? "approval queue" : "queues directly"}
                            </Badge>
                          ) : (
                            <Badge variant="destructive" className="text-[10px]">
                              refused: not dispatchable
                            </Badge>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground">{relTime(s.updatedAt)}</td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center justify-end gap-1">
                        <Button size="icon" variant="ghost" className="h-7 w-7" title="Inbound log" onClick={() => setInboundFor(s)}>
                          <History className="h-4 w-4" />
                        </Button>
                        {can.rotateToken && (
                          <>
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Reveal ingest URL (audited)" disabled={revealToken.isPending} onClick={() => revealToken.mutate(s.id)}>
                              <Eye className="h-3.5 w-3.5" />
                            </Button>
                            <Button size="icon" variant="ghost" className="h-7 w-7" title="Rotate ingest token (old one stops working)" disabled={rotateToken.isPending} onClick={() => rotateToken.mutate(s)}>
                              <RefreshCw className="h-3.5 w-3.5" />
                            </Button>
                          </>
                        )}
                        {can.manage && (
                          <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => setEditSource(s)}>
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {can.del && (
                          <Button size="icon" variant="ghost" className="h-7 w-7" title="Delete" onClick={() => setDeleteSrc(s)}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </TabsContent>

          {/* ── Activity ─────────────────────────────────────────────────── */}
          <TabsContent value="activity" className="space-y-4">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-xl border border-white/10 bg-card/60 p-3">
                <div className="text-sm font-medium mb-2">Recent deliveries (out)</div>
                <DeliveryLog open embedded onOpenChange={() => undefined} />
              </div>
              <div className="rounded-xl border border-white/10 bg-card/60 p-3">
                <div className="text-sm font-medium mb-2">Recent inbound POSTs</div>
                <InboundLog open embedded onOpenChange={() => undefined} />
              </div>
            </div>
          </TabsContent>
        </Tabs>

        <p className="text-[11px] text-muted-foreground mt-4">
          Every create, edit, enable, delete, rotate and reveal here is written to the audit log. Payload bodies and response bodies are
          stored sanitized and truncated; secret material is never stored in a readable form or repeated in a list.
        </p>
      </div>

      <EndpointFormDialog
        open={creatingEndpoint || !!editEndpoint}
        onOpenChange={(o) => {
          if (!o) {
            setCreatingEndpoint(false);
            setEditEndpoint(null);
          }
        }}
        endpoint={editEndpoint}
        onSecret={(secret, ep) =>
          setShown({
            title: `HMAC secret - ${ep.name}`,
            lines: [{ label: "HMAC secret", value: secret }],
            warning: "Shown once; RackMap cannot read it back. The receiver verifies X-RackMap-Signature with this value.",
          })
        }
      />

      <SourceFormDialog
        open={creatingSource || !!editSource}
        onOpenChange={(o) => {
          if (!o) {
            setCreatingSource(false);
            setEditSource(null);
          }
        }}
        source={editSource}
        onCreated={(token, signingSecret, s) =>
          setShown({
            title: `Ingest URL - ${s.name}`,
            lines: [
              { label: "Ingest URL (bearer token inside)", value: ingestUrl(s.ingestPath) },
              ...(signingSecret ? [{ label: "HMAC signing secret", value: signingSecret }] : []),
            ],
            warning: token ? "Nothing here is recoverable except by Reveal, and Reveal is audited. Copy both now, then turn on signature verification on the sender." : "Copy this now; the token is only recoverable through the audited Reveal.",
          })
        }
      />

      <WebhookQuietHoursDialog open={!!quietFor} onOpenChange={(o) => !o && setQuietFor(null)} endpoint={quietFor} />
      {/* key: remount per endpoint so a stale filter/first page from another
          endpoint's log cannot be shown under this one's title. */}
      <DeliveryLog key={`dl-${logFor?.id ?? "all"}-${!!logFor}`} open={!!logFor} onOpenChange={(o) => !o && setLogFor(null)} endpoint={logFor ?? undefined} />
      <InboundLog key={`il-${inboundFor?.id ?? "all"}-${!!inboundFor}`} open={!!inboundFor} onOpenChange={(o) => !o && setInboundFor(null)} source={inboundFor ?? undefined} />

      <SecretDialog shown={shown} onClose={() => setShown(null)} onCopy={copy} />

      <AlertDialog open={!!deleteEp} onOpenChange={(o) => !o && setDeleteEp(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete endpoint "{deleteEp?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Pending deliveries to it are cancelled. The delivery history is kept until the normal retention window passes, so an audit
              of what was sent survives the endpoint.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleteEp && removeEndpoint.mutate(deleteEp.id)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteSrc} onOpenChange={(o) => !o && setDeleteSrc(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete source "{deleteSrc?.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              Its ingest URL stops answering immediately. The inbound log is kept until normal retention so what a sender posted remains
              investigable.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleteSrc && removeSource.mutate(deleteSrc.id)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ─── small local bits ────────────────────────────────────────────────────────

/**
 * Same gate the API enforces. `read` opens the screen; `manage`, `delete` and
 * `rotateToken` are each their own button, so an editor can see the wiring
 * without being able to change it.
 */
function useWebhookPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  // Same keys the API's requirePermission checks, flattened the way /me
  // flattens them, so a nav entry and a button can never disagree with a route.
  return {
    read: !!can["webhook.read"],
    manage: !!can["webhook.manage"],
    del: !!can["webhook.delete"],
    rotateToken: !!can["webhook.rotateToken"],
  };
}

function describeFilters(p: WebhookEndpointDto): string {
  const f = p.filters;
  if (!f) return "";
  const bits: string[] = [];
  if (f.environments?.length) bits.push(f.environments.join("/"));
  if (f.minSeverity) bits.push(`>= ${f.minSeverity}`);
  if (f.includeUnscoped === false) bits.push("server-scoped only");
  return bits.join(" · ");
}

function TableShell({
  loading,
  error,
  empty,
  colSpan,
  emptyText,
  children,
}: {
  loading: boolean;
  error: string | null;
  empty: boolean;
  colSpan: number;
  emptyText: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl overflow-hidden">
      <table className="w-full text-sm">
        {children}
        {loading && (
          <tbody>
            <tr>
              <td colSpan={colSpan} className="px-3 py-8">
                <Skeleton className="h-6 w-full" />
              </td>
            </tr>
          </tbody>
        )}
        {error && (
          <tbody>
            <tr>
              <td colSpan={colSpan} className="px-3 py-6 text-center text-destructive text-xs">
                {error}
              </td>
            </tr>
          </tbody>
        )}
        {!loading && !error && empty && (
          <tbody>
            <tr>
              <td colSpan={colSpan} className="px-3 py-8 text-center text-muted-foreground text-xs">
                {emptyText}
              </td>
            </tr>
          </tbody>
        )}
      </table>
    </div>
  );
}

/** Shows a credential once, with no way to see it again from this dialog. */
function SecretDialog({ shown, onClose, onCopy }: { shown: Shown | null; onClose: () => void; onCopy: (t: string) => void }) {
  if (!shown) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{shown.title}</DialogTitle>
          <DialogDescription>Copy everything below now. This dialog is the only place it appears.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {shown.lines.map((l) => (
            <div key={l.label} className="space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-muted-foreground">{l.label}</div>
              <div className="rounded-md border border-border/60 bg-muted/40 p-3 text-xs font-mono break-all select-all">{l.value}</div>
              <Button size="sm" variant="outline" onClick={() => onCopy(l.value)}>
                <Copy className="h-3.5 w-3.5 mr-1" /> Copy
              </Button>
            </div>
          ))}
          <div className="flex items-start gap-2 text-[11px] text-amber-400">
            <ShieldAlert className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            {shown.warning}
          </div>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ClockOff({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2M3 3l18 18" />
    </svg>
  );
}

function WebhookIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M18 16.98h-5.99c-1.1 0-1.95.65-2.42 1.5-1.17 2.17-.6 4.87 1.94 5.5A3.33 3.33 0 0 0 18 20.7V17Z" />
      <path d="M6 17V7a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v10" />
      <path d="M6 17a2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1 5 0Z" />
      <path d="M14 7a2.5 2.5 0 1 1 5 0 2.5 2.5 0 0 1-5 0Z" />
    </svg>
  );
}
