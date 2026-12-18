import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { StatusPageDto } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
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
import { Copy, ExternalLink, Eye, KeyRound, Pencil, Plus, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  deleteStatusPage,
  fetchStatusPages,
  revealStatusPageToken,
  rotateStatusPageToken,
  statusPageKeys,
  statusPageUrl,
  updateStatusPage,
} from "@/lib/status-pages-api";
import { StatusPageFormDialog } from "@/components/status-pages/status-page-form-dialog";
import { relTime, useMaintenancePermissions } from "@/components/maintenance/maintenance-shared";
import { useT } from "@/i18n/LangProvider";

/**
 * Status-page administration (T1-4).
 *
 * The share link is the only credential a token page has, so it is never shown
 * in the list: revealing it is an explicit, audited action, and rotating is the
 * only way to invalidate a link that got out.
 */

export const Route = createFileRoute("/_auth/status-pages")({
  component: StatusPagesPage,
});

function StatusPagesPage() {
  const t = useT();
  const qc = useQueryClient();
  const perms = useMaintenancePermissions();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<StatusPageDto | null>(null);
  const [deleting, setDeleting] = useState<StatusPageDto | null>(null);
  const [secret, setSecret] = useState<{ page: StatusPageDto; token: string; rotated: boolean } | null>(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: statusPageKeys.list(),
    queryFn: fetchStatusPages,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: statusPageKeys.all });

  const toggleEnabled = useMutation({
    mutationFn: (p: StatusPageDto) => updateStatusPage(p.id, { enabled: !p.enabled }),
    onSuccess: (p) => {
      toast.success(p.enabled ? t("status.msg_published") : t("status.msg_unpublished"));
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const reveal = useMutation({
    mutationFn: async (id: number) => ({ page: (data?.items ?? []).find((p) => p.id === id)!, res: await revealStatusPageToken(id) }),
    onSuccess: ({ page, res }) => setSecret({ page, token: res.token, rotated: false }),
    onError: (e: Error) => toast.error(e.message),
  });

  const rotate = useMutation({
    mutationFn: (id: number) => rotateStatusPageToken(id),
    onSuccess: (page) => {
      if (page.accessToken) setSecret({ page, token: page.accessToken, rotated: true });
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: number) => deleteStatusPage(id),
    onSuccess: () => {
      toast.success(t("status.msg_deleted"));
      setDeleting(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("status.msg_copied"));
    } catch {
      toast.error(t("status.msg_copy_failed"));
    }
  }

  const items = data?.items ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <MonitorDot className="h-5 w-5 text-primary" /> {t("status.heading")}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            {t("status.sub")}
          </p>
        </div>
        {perms.canCreateStatusPage && (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4 mr-1" /> {t("status.new")}
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-md shadow-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/8 bg-white/3">
                {["", t("status.col_page"), t("status.col_components"), t("status.col_visibility"), t("status.col_updated"), ""].map((h, i) => (
                  <th key={i} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr>
                  <td colSpan={6} className="px-3 py-8">
                    <Skeleton className="h-6 w-full" />
                  </td>
                </tr>
              )}
              {isError && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-destructive text-xs">
                    {(error as Error).message}
                  </td>
                </tr>
              )}
              {!isLoading && !isError && items.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground text-xs">
                    {t("status.empty")}
                  </td>
                </tr>
              )}
              {items.map((p) => (
                <tr key={p.id} className="border-b border-white/5 last:border-0 hover:bg-white/4">
                  <td className="px-3 py-2.5">
                    <Switch
                      checked={p.enabled}
                      disabled={toggleEnabled.isPending || !perms.canUpdateStatusPage}
                      onCheckedChange={() => toggleEnabled.mutate(p)}
                      aria-label={t("status.enable_toggle", { vars: { name: p.name } })}
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="font-medium">{p.name}</div>
                    <code className="text-[11px] text-muted-foreground">/status/{p.slug}</code>
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">
                    {t("status.components_summary", { vars: { shown: p.components.filter((c) => !c.hidden).length, total: p.components.length, days: p.historyDays } })}
                  </td>
                  <td className="px-3 py-2.5">
                    {p.visibility === "token" ? (
                      <Badge variant="warning" className="gap-1">
                        <KeyRound className="h-3 w-3" /> {t("status.vis_token")}
                      </Badge>
                    ) : (
                      <Badge variant="secondary">{t("status.vis_public")}</Badge>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">{relTime(p.updatedAt)}</td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center justify-end gap-1">
                      {/* A token page has no visitor-previewable URL: opening it
                          without the token answers "not found", exactly as it
                          would for anyone else. Reveal is the way in. */}
                      {p.visibility === "public" && (
                        <Link
                          to="/status/$slug"
                          params={{ slug: p.slug }}
                          target="_blank"
                          className="text-muted-foreground hover:text-foreground"
                          title={t("status.tt_open")}
                        >
                          <Eye className="h-4 w-4" />
                        </Link>
                      )}
                      {/* Only a public page has a copyable link. A token page's
                          link is reveal-only, so an untokened URL would 404. */}
                      {p.visibility === "public" && (
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          title={t("status.tt_copy_link")}
                          onClick={() => copy(window.location.origin + statusPageUrl(p.slug))}
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {p.visibility === "token" && perms.canUpdateStatusPage && (
                        <>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7"
                            title={t("status.tt_reveal")}
                            disabled={reveal.isPending}
                            onClick={() => reveal.mutate(p.id)}
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7"
                            title={t("status.tt_rotate")}
                            disabled={rotate.isPending}
                            onClick={() => rotate.mutate(p.id)}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                          </Button>
                        </>
                      )}
                      {perms.canUpdateStatusPage && (
                        <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => setEditing(p)}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      {perms.canDeleteStatusPage && (
                        <Button size="icon" variant="ghost" className="h-7 w-7" title={t("status.tt_delete")} onClick={() => setDeleting(p)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p className="text-[11px] text-muted-foreground">
          {t("status.audit_note")}
        </p>
      </div>

      <StatusPageFormDialog
        open={creating || !!editing}
        onOpenChange={(o) => {
          if (!o) {
            setCreating(false);
            setEditing(null);
          }
        }}
        page={editing}
        onToken={(token, page) => setSecret({ page, token, rotated: false })}
      />

      <TokenDialog secret={secret} onClose={() => setSecret(null)} onCopy={copy} />

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("status.delete_title", { vars: { name: deleting?.name ?? "" } })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("status.delete_body")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.btn_cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleting && remove.mutate(deleting.id)}>{t("common.btn_delete")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function MonitorDot({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
      <circle cx="12" cy="10" r="2.5" />
    </svg>
  );
}

/**
 * Shows a token once. Deliberately has no "show it again later" — that is what
 * Reveal is for, and it is audited.
 */
function TokenDialog({
  secret,
  onClose,
  onCopy,
}: {
  secret: { page: StatusPageDto; token: string; rotated: boolean } | null;
  onClose: () => void;
  onCopy: (t: string) => void;
}) {
  const t = useT();
  if (!secret) return null;
  const url = `${window.location.origin}/status/${secret.page.slug}?token=${secret.token}`;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{secret.rotated ? t("status.token_new_title") : t("status.token_title")}</DialogTitle>
          <DialogDescription>
            {t("status.token_desc")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md border border-border/60 bg-muted/40 p-3 text-xs font-mono break-all">{url}</div>
          <div className="flex items-start gap-2 text-[11px] text-amber-400">
            <ShieldAlert className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            {t("status.token_warning")}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onCopy(url)}>
            <Copy className="h-4 w-4 mr-1" /> {t("status.tt_copy_link")}
          </Button>
          <Button onClick={onClose}>{t("status.btn_done")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
