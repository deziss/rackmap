import { PaginationBar } from "@/components/pagination-bar";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, useCallback } from "react";
import { ServerDetailModal } from "@/components/server-detail-modal";
import { fetchServers, checkServer, checkAllServers, revealPassword, serverKeys, fetchVaultStatus, vaultKeys } from "@/lib/queries";
import { VaultUnlockDialog } from "@/components/vault-unlock-dialog";
import { UpgradeDialog } from "@/components/upgrade-dialog";
import { fetchLicenseStatus, licenseKeys } from "@/lib/queries";
import { apiFetch } from "@/lib/api";
import { StatusDot } from "@/components/status-dot";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel,
  AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "sonner";
import {
  ExternalLink, RefreshCw, Sparkles, Eye, EyeOff, Trash2, RotateCcw, Zap,
  Download, AlertTriangle, Terminal, Copy, ShieldCheck, ShieldAlert, Upload,
} from "lucide-react";
import { MoreActionsMenu } from "@/components/more-actions-menu";
import {
  DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type { ServerDto } from "@inv/shared";
import { useDebounce } from "@/hooks/use-debounce";
import { ServerFormDialog } from "@/components/server-form-dialog";
import { SavedViews } from "@/components/saved-views";
import { ImportWizard } from "@/components/import-wizard";
import { BulkActionBar } from "@/components/bulk/bulk-action-bar";
import { authClient } from "@/lib/auth-client";
import { useT, useLang } from "@/i18n/LangProvider";
import { fmtDateTime } from "@/i18n/format";

export const Route = createFileRoute("/_auth/servers/")({
  component: ServersPage,
});

import { RequestAccessButton } from "@/components/request-access-button";

function DeleteConfirm({ server, onConfirm, isPending }: { server: ServerDto; onConfirm: () => void; isPending: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-muted-foreground hover:text-rose-400 hover:bg-rose-500/20 transition-colors"
            onClick={() => setOpen(true)}
            disabled={isPending}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("servers.tt_delete")}</TooltipContent>
      </Tooltip>
      <AlertDialogContent>
        <AlertDialogHeader>
          <div className="flex items-center gap-3 mb-1">
            <div className="flex items-center justify-center h-10 w-10 rounded-full bg-destructive/15 shrink-0">
              <AlertTriangle className="h-5 w-5 text-destructive" />
            </div>
            <AlertDialogTitle>{t("servers.delete_title")}</AlertDialogTitle>
          </div>
          <AlertDialogDescription>
            <span className="font-mono text-foreground">{server.hostname}</span> {t("servers.delete_body")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.btn_cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {t("common.btn_delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ServersPage() {
  const { t, locale } = useLang();
  const qc = useQueryClient();
  const { data: session } = authClient.useSession();
  const role = (session?.user as { role?: string })?.role ?? "viewer";

  // me unused
  // sshEnabled unused

  const [q, setQ] = useState("");
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(25);
  const [sortBy, setSortBy] = useState<string>("id");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [detailServerId, setDetailServerId] = useState<number | null>(null);
  const [revealedPasswords, setRevealedPasswords] = useState<Record<number, string | null>>({});
  // Bulk selection (T2-3): id → hostname, kept as a map so the action bar can
  // name hosts after the page/filters change underneath.
  const [selected, setSelected] = useState<Map<number, string>>(new Map());
  const toggleSelected = (id: number, hostname: string) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, hostname);
      return next;
    });
  const [vaultModalOpen, setVaultModalOpen] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);

  const { data: license } = useQuery({
    queryKey: licenseKeys.status(),
    queryFn: fetchLicenseStatus,
  });
  const [pendingRevealServer, setPendingRevealServer] = useState<ServerDto | null>(null);

  const { data: vaultStatus } = useQuery({
    queryKey: vaultKeys.status,
    queryFn: () => fetchVaultStatus(),
  });
  const debouncedQ = useDebounce(q, 300);

  const params = {
    q: debouncedQ || undefined,
    page,
    limit: pageSize,
    sortBy,
    sortDir,
    includeDeleted: includeDeleted || undefined,
  };

  const { data, isLoading, refetch } = useQuery({
    queryKey: serverKeys.list(params),
    queryFn: () => fetchServers(params as Record<string, string | number | boolean | undefined>),
    refetchInterval: 30_000,
  });

  const checkMutation = useMutation({
    mutationFn: checkServer,
    onSuccess: () => { qc.invalidateQueries({ queryKey: serverKeys.all }); toast.success(t("servers.msg_check_done")); },
    onError: (e: Error) => toast.error(e.message),
  });

  const checkAllMutation = useMutation({
    mutationFn: checkAllServers,
    onSuccess: (res) => { qc.invalidateQueries({ queryKey: serverKeys.all }); toast.success(`Checked ${res.checked} servers`); },
    onError: (e: Error) => toast.error(`Check all failed: ${e.message}`),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) =>
      fetch(`/api/v1/servers/${id}`, { method: "DELETE", credentials: "include" }).then((r) => r.json()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: serverKeys.all }); toast.success(t("servers.msg_deleted")); },
    onError: (e: Error) => toast.error(e.message),
  });

  const restoreMutation = useMutation({
    mutationFn: (id: number) =>
      fetch(`/api/v1/servers/${id}/restore`, { method: "POST", credentials: "include" }).then((r) => r.json()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: serverKeys.all }); toast.success(t("servers.msg_restored")); },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleReveal = useCallback(
    async (server: ServerDto) => {
      if (revealedPasswords[server.id] !== undefined) {
        setRevealedPasswords((prev) => { const n = { ...prev }; delete n[server.id]; return n; });
        return;
      }
      try {
        const { password } = await revealPassword(server.id);
        setRevealedPasswords((prev) => ({ ...prev, [server.id]: password }));
        setTimeout(
          () => setRevealedPasswords((prev) => { const n = { ...prev }; delete n[server.id]; return n; }),
          30_000,
        );
      } catch (e: any) {
        if (e.code === "VAULT_LOCKED" || e.message?.includes("Vault is locked") || e.message?.includes("different vault key")) {
          setPendingRevealServer(server);
          setVaultModalOpen(true);
          toast.error(t("servers.msg_vault_locked"));
        } else {
          toast.error(e.message || t("servers.msg_reveal_failed"));
        }
      }
    },
    [revealedPasswords],
  );

  const canEdit = role === "admin" || role === "editor";
  const isViewer = role === "viewer";

  async function triggerDownload(format: "xlsx" | "json", searchQ: string) {
    const url = `/api/v1/servers/export.${format}?q=${encodeURIComponent(searchQ)}`;
    try {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) { toast.error(t("servers.msg_export_failed")); return; }
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `servers-${Date.now()}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(a.href);
    } catch {
      toast.error(t("servers.msg_export_failed"));
    }
  }

  // Viewer: fetch own access requests to derive per-server approval without N+1 calls
  const { data: myRequests } = useQuery({
    queryKey: ["access-requests", "mine"],
    queryFn: () => apiFetch<{ serverId: number; type: string; status: string; expiresAt: string | null }[]>("/api/v1/access-requests"),
    enabled: isViewer,
    refetchInterval: 15_000,
  });

  function viewerApproved(serverId: number, type: "ssh" | "password_reveal"): boolean {
    if (!isViewer || !myRequests) return false;
    const now = Date.now();
    return myRequests.some(
      (r) =>
        r.serverId === serverId &&
        r.type === type &&
        r.status === "approved" &&
        (r.expiresAt === null || new Date(r.expiresAt).getTime() > now),
    );
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="sticky top-[-24px] z-30 -mx-6 px-6 pt-[24px] pb-4 bg-background/95 backdrop-blur-md border-b border-white/10 flex items-center gap-2.5 flex-wrap">
        <h1 className="text-xl font-semibold mr-auto tracking-tight">{t("servers.heading")}</h1>
        <Input
          placeholder={t("servers.search_placeholder")}
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(1); }}
          className="w-52 h-8 text-sm"
        />
        {role === "admin" && (
          <label className="flex items-center gap-1.5 text-sm text-muted-foreground cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeDeleted}
              onChange={(e) => setIncludeDeleted(e.target.checked)}
              className="accent-primary"
            />
            {t("servers.show_deleted")}
          </label>
        )}
        <SavedViews
          currentParams={{ q: debouncedQ, includeDeleted: String(includeDeleted) }}
          onLoad={(p) => { setQ(p.q ?? ""); setIncludeDeleted(p.includeDeleted === "true"); setPage(1); }}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="outline" onClick={() => refetch()} disabled={isLoading}>
              <RefreshCw className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("servers.btn_refresh")}</TooltipContent>
        </Tooltip>

        <Button
          size="sm"
          variant="outline"
          className="gap-1.5 h-8 text-xs font-mono"
          onClick={() => setVaultModalOpen(true)}
          title={vaultStatus?.isUnlocked ? t("servers.vault_unlocked_title") : t("servers.vault_locked_title")}
        >
          {vaultStatus?.isUnlocked ? (
            <>
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
              <span className="text-emerald-500 hidden sm:inline">{t("servers.vault_unlocked")}</span>
            </>
          ) : (
            <>
              <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
              <span className="text-amber-500 hidden sm:inline">{t("servers.vault_locked")}</span>
            </>
          )}
        </Button>
        <MoreActionsMenu>
          <DropdownMenuLabel>{t("common.more_actions")}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {canEdit && (
            <DropdownMenuItem
              onClick={() => checkAllMutation.mutate()}
              disabled={checkAllMutation.isPending}
            >
              <Zap className="mr-2 h-4 w-4" />
              {t("servers.check_all")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => triggerDownload("xlsx", debouncedQ)}>
            <Download className="mr-2 h-4 w-4" /> XLSX
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => triggerDownload("json", debouncedQ)}>
            <Download className="mr-2 h-4 w-4" /> JSON
          </DropdownMenuItem>
          {canEdit && (
            <ImportWizard
              onImported={() => qc.invalidateQueries({ queryKey: serverKeys.all })}
              trigger={
                <DropdownMenuItem onSelect={(e) => e.preventDefault()}>
                  <Upload className="mr-2 h-4 w-4" /> Import
                </DropdownMenuItem>
              }
            />
          )}
        </MoreActionsMenu>
        {canEdit && (
          license && !license.canAddServer ? (
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5 border-amber-500/40 text-amber-400 hover:bg-amber-500/10 text-xs"
              onClick={() => setUpgradeOpen(true)}
            >
              <Sparkles className="h-3.5 w-3.5" />
              {t("servers.limit_reached", { vars: { used: license.serverCount, max: license.maxServers } })}
            </Button>
          ) : (
            <ServerFormDialog onSaved={() => qc.invalidateQueries({ queryKey: serverKeys.all })} />
          )
        )}
      </div>

      {/* Bulk action bar (T2-3) — only while hosts are checked */}
      {selected.size > 0 && (
        <BulkActionBar
          serverIds={[...selected.keys()]}
          hostnames={[...selected.values()]}
          onClear={() => setSelected(new Map())}
        />
      )}

      {/* Table */}
      <div className="rounded-xl border border-border bg-card shadow-xl overflow-x-auto">
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="border-b border-border/80 bg-muted/30">
              {/* Select-all checkbox (bulk actions, T2-3) */}
              {canEdit && (
                <th className="sticky left-0 z-20 bg-card w-12 min-w-[48px] max-w-[48px] px-3 py-2.5 text-center">
                  <input
                    type="checkbox"
                    aria-label={t("servers.select_all")}
                    className="accent-primary cursor-pointer"
                    checked={!isLoading && !!data?.items.some((s) => !s.deletedAt) && data.items.every((s) => selected.has(s.id))}
                    onChange={(e) => {
                      const pageIds = (data?.items ?? []).filter((s) => !s.deletedAt).map((s) => s.id);
                      setSelected((prev) => {
                        const next = new Map(prev);
                        if (e.target.checked) {
                          for (const s of data?.items ?? []) if (!s.deletedAt) next.set(s.id, s.hostname);
                        } else {
                          for (const id of pageIds) next.delete(id);
                        }
                        return next;
                      });
                    }}
                  />
                </th>
              )}

              {/* Sticky # column */}
              <th
                className={`sticky ${canEdit ? "left-12" : "left-0"} z-20 bg-card w-12 min-w-[48px] max-w-[48px] px-3 py-2.5 text-center text-xs font-semibold text-muted-foreground uppercase tracking-wider cursor-pointer hover:bg-muted transition-colors select-none`}
                onClick={() => {
                  if (sortBy === "id") {
                    setSortDir(sortDir === "asc" ? "desc" : "asc");
                  } else {
                    setSortBy("id");
                    setSortDir("asc");
                  }
                  setPage(1);
                }}
              >
                <div className="flex items-center justify-center gap-1">
                  #
                  {sortBy === "id" && (
                    <span className="text-[10px]">{sortDir === "asc" ? "▲" : "▼"}</span>
                  )}
                </div>
              </th>

              {/* Sticky Hostname (Name) column */}
              <th
                className={`sticky ${canEdit ? "left-24" : "left-12"} z-20 bg-card min-w-[200px] px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider cursor-pointer hover:bg-muted transition-colors border-r border-border/60 shadow-[2px_0_5px_-2px_rgba(0,0,0,0.3)] select-none`}
                onClick={() => {
                  if (sortBy === "hostname") {
                    setSortDir(sortDir === "asc" ? "desc" : "asc");
                  } else {
                    setSortBy("hostname");
                    setSortDir("asc");
                  }
                  setPage(1);
                }}
              >
                <div className="flex items-center gap-1">
                  {t("servers.col_hostname")}
                  {sortBy === "hostname" && (
                    <span className="text-[10px]">{sortDir === "asc" ? "▲" : "▼"}</span>
                  )}
                </div>
              </th>

              {/* Regular columns (OS, Port, Storage removed) */}
              {[
                { key: "ip", label: t("servers.col_ip") },
                { key: "lastStatus", label: t("servers.col_status") },
                { key: "username", label: t("servers.col_user") },
                { key: "password", label: t("servers.col_password") },
                { key: "cpu", label: t("servers.col_cpu") },
                { key: "ram", label: t("servers.col_ram") },
                { key: "gpu", label: t("servers.col_gpu") },
                { key: "project", label: t("servers.col_project") },
                { key: "network", label: t("servers.col_network") },
                { key: "location", label: t("servers.col_location") },
                { key: "tags", label: t("servers.col_tags") },
                { key: "updatedByEmail", label: t("servers.col_updated_by") },
              ].map(col => (
                <th
                  key={col.key}
                  className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider cursor-pointer hover:bg-muted/50 transition-colors whitespace-nowrap select-none"
                  onClick={() => {
                    if (sortBy === col.key) {
                      setSortDir(sortDir === "asc" ? "desc" : "asc");
                    } else {
                      setSortBy(col.key);
                      setSortDir("asc");
                    }
                    setPage(1);
                  }}
                >
                  <div className="flex items-center gap-1">
                    {col.label}
                    {sortBy === col.key && (
                      <span className="text-[10px]">{sortDir === "asc" ? "▲" : "▼"}</span>
                    )}
                  </div>
                </th>
              ))}

              {/* Sticky Actions column */}
              <th className="sticky right-0 z-20 bg-card min-w-[220px] px-3 py-2.5 text-right text-xs font-semibold text-muted-foreground uppercase tracking-wider border-l border-border/60 shadow-[-2px_0_5px_-2px_rgba(0,0,0,0.3)]">
                {t("servers.col_actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {isLoading && (
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={i} className="border-b border-border/40">
                  {canEdit && (
                    <td className="sticky left-0 z-10 bg-card w-12 min-w-[48px] px-3 py-3">
                      <Skeleton className="h-4 w-4 mx-auto" />
                    </td>
                  )}
                  <td className={`sticky ${canEdit ? "left-12" : "left-0"} z-10 bg-card w-12 min-w-[48px] px-3 py-3`}>
                    <Skeleton className="h-4 w-full" />
                  </td>
                  <td className={`sticky ${canEdit ? "left-24" : "left-12"} z-10 bg-card min-w-[200px] px-3 py-3 border-r border-border/60`}>
                    <Skeleton className="h-4 w-full" />
                  </td>
                  {Array.from({ length: 12 }).map((__, j) => (
                    <td key={j} className="px-3 py-3">
                      <Skeleton className="h-4 w-full" />
                    </td>
                  ))}
                  <td className="sticky right-0 z-10 bg-card min-w-[220px] px-3 py-3 border-l border-border/60">
                    <Skeleton className="h-4 w-full" />
                  </td>
                </tr>
              ))
            )}
            {!isLoading && data?.items.length === 0 && (
              <tr>
                <td colSpan={canEdit ? 16 : 15} className="px-3 py-12 text-center text-muted-foreground text-sm">
                  {t("servers.empty")}
                </td>
              </tr>
            )}
            {data?.items.map((server, idx) => {
              const revealed = revealedPasswords[server.id];
              const isDeleted = !!server.deletedAt;
              return (
                <tr
                  key={server.id}
                  className={`group row-animate border-b border-border/40 last:border-0 transition-colors hover:bg-muted/30 ${isDeleted ? "opacity-50" : ""}`}
                  style={{ animationDelay: `${idx * 30}ms` }}
                >
                  {/* Bulk select (T2-3) */}
                  {canEdit && (
                    <td className="sticky left-0 z-10 bg-card group-hover:bg-muted transition-colors w-12 min-w-[48px] max-w-[48px] px-3 py-2.5 text-center">
                      <input
                        type="checkbox"
                        aria-label={t("servers.select_host", { vars: { hostname: server.hostname } })}
                        className="accent-primary cursor-pointer"
                        disabled={isDeleted}
                        checked={selected.has(server.id)}
                        onChange={() => toggleSelected(server.id, server.hostname)}
                      />
                    </td>
                  )}

                  {/* Sticky # column */}
                  <td className={`sticky ${canEdit ? "left-12" : "left-0"} z-10 bg-card group-hover:bg-muted transition-colors w-12 min-w-[48px] max-w-[48px] px-3 py-2.5 text-muted-foreground text-xs text-center font-mono`}>
                    {server.id}
                  </td>

                  {/* Sticky Hostname (Name) column */}
                  <td className={`sticky ${canEdit ? "left-24" : "left-12"} z-10 bg-card group-hover:bg-muted transition-colors min-w-[200px] px-3 py-2.5 font-mono font-medium border-r border-border/60 shadow-[2px_0_5px_-2px_rgba(0,0,0,0.3)]`}>
                    {!isDeleted ? (
                      <Link
                        to="/servers/$serverId"
                        params={{ serverId: String(server.id) }}
                        className="text-primary hover:underline cursor-pointer font-semibold"
                      >
                        {server.hostname}
                      </Link>
                    ) : (
                      <span>{server.hostname}</span>
                    )}
                    {server.domain && (
                      <span className="ml-1.5 text-xs text-muted-foreground font-sans">({server.domain})</span>
                    )}
                    {server.cloudProvider && (
                      <span className="ml-1 text-xs text-muted-foreground opacity-70 font-sans">
                        [{server.cloudProvider.name}]
                      </span>
                    )}
                  </td>

                  {/* IP */}
                  <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">{server.ip}</td>

                  {/* Status */}
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <StatusDot
                        status={server.lastStatus as "up" | "down" | "unknown"}
                        latencyMs={server.lastLatencyMs}
                        ip={server.ip}
                        port={server.sshPort}
                        size="sm"
                      />
                      <span className="text-xs capitalize text-muted-foreground">{server.lastStatus}</span>
                    </div>
                  </td>

                  {/* User */}
                  <td className="px-3 py-2.5 text-xs whitespace-nowrap font-mono">{server.username}</td>

                  {/* Password */}
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    {server.hasPassword ? (
                      role === "viewer" && !viewerApproved(server.id, "password_reveal") ? (
                        <RequestAccessButton entityId={server.id} entityType="server" type="password_reveal" label="Password" />
                      ) : (
                        <div className="flex items-center gap-1">
                          <span className="font-mono text-xs">
                            {revealed !== undefined ? (revealed ?? "—") : "••••••"}
                          </span>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-6 w-6 text-muted-foreground hover:text-foreground hover:bg-muted"
                            onClick={() => handleReveal(server)}
                            title={revealed !== undefined ? t("servers.tt_hide") : t("servers.tt_reveal")}
                          >
                            {revealed !== undefined ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                          </Button>
                        </div>
                      )
                    ) : (
                      <Badge variant="outline" className="text-[10px] font-mono text-cyan-400 border-cyan-500/30 bg-cyan-500/10 py-0 px-1.5">
                        SSH Key
                      </Badge>
                    )}
                  </td>

                  {/* CPU */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap font-mono">
                    {server.cpu || "—"}
                  </td>

                  {/* RAM */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap font-mono">
                    {server.ram || "—"}
                  </td>

                  {/* GPU */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                    {(!server.gpuCount || server.gpuCount === 0) && !server.gpuType ? "—" :
                      (server.gpuCount && server.gpuCount > 0 && server.gpuType
                        ? `${server.gpuCount}× ${server.gpuType.name}`
                        : (server.gpuType?.name ?? "—"))}
                  </td>

                  {/* Project */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                    {server.allocatedTo?.name ?? "—"}
                  </td>

                  {/* Network */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                    {server.networkType?.name ?? "—"}
                  </td>

                  {/* Location */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                    {server.location?.name ?? "—"}
                  </td>

                  {/* Tags */}
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <div className="flex gap-1 flex-wrap max-w-xs">
                      {server.tags.map((t) => (
                        <Badge
                          key={t.id}
                          variant="outline"
                          className="text-xs px-1.5 py-0 font-normal"
                          style={t.color ? { backgroundColor: t.color + "22", borderColor: t.color + "55", color: t.color } : {}}
                        >
                          {t.name}
                        </Badge>
                      ))}
                    </div>
                  </td>

                  {/* Last Updated By */}
                  <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap max-w-36">
                    {server.updatedByEmail ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="truncate block cursor-default" title={server.updatedByEmail}>
                            {server.updatedByEmail.split("@")[0]}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>{server.updatedByEmail}</p>
                          <p className="text-muted-foreground text-xs">{fmtDateTime(locale, server.updatedAt)}</p>
                        </TooltipContent>
                      </Tooltip>
                    ) : (
                      <span className="text-muted-foreground/50">—</span>
                    )}
                  </td>

                  {/* Sticky Actions */}
                  <td className="sticky right-0 z-10 bg-card group-hover:bg-muted transition-colors min-w-[220px] px-3 py-2.5 text-right whitespace-nowrap border-l border-border/60 shadow-[-2px_0_5px_-2px_rgba(0,0,0,0.3)]">
                    <div className="flex items-center justify-end gap-1">
                      {/* Inline check-now — always visible */}
                      {!isDeleted && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-muted-foreground hover:text-amber-400 hover:bg-amber-500/20 transition-colors"
                              onClick={() => checkMutation.mutate(server.id)}
                              disabled={checkMutation.isPending}
                            >
                              <Zap className="h-3.5 w-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("servers.tt_check_now")}</TooltipContent>
                        </Tooltip>
                      )}

                      {/* Restore for admin on deleted */}
                      {role === "admin" && isDeleted && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-emerald-500 hover:text-emerald-400 hover:bg-emerald-500/20 transition-colors"
                              onClick={() => restoreMutation.mutate(server.id)}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("servers.tt_restore")}</TooltipContent>
                        </Tooltip>
                      )}

                      {/* Copy SSH command (all roles) */}
                      {!isDeleted && (
                        <>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground hover:text-cyan-400 hover:bg-cyan-500/20 transition-colors"
                                onClick={() => {
                                  void navigator.clipboard.writeText(
                                    `ssh -p ${server.sshPort} ${server.username}@${server.ip}`
                                  ).then(() => toast.success("SSH command copied"));
                                }}
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>{t("servers.tt_copy_ssh")}</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground hover:text-violet-400 hover:bg-violet-500/20 transition-colors"
                                onClick={() => {
                                  void navigator.clipboard.writeText(
                                    `ssh -p ${server.sshPort} ${server.username}@${server.ip} -t sudo su -`
                                  ).then(() => toast.success("SSH sudo command copied"));
                                }}
                              >
                                <ShieldCheck className="h-3.5 w-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>{t("servers.tt_copy_ssh_sudo")}</TooltipContent>
                          </Tooltip>
                        </>
                      )}

                      {/* Dedicated Server Page */}
                      {!isDeleted && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Link to="/servers/$serverId" params={{ serverId: String(server.id) }}>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground hover:text-blue-400 hover:bg-blue-500/20 transition-colors"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </Button>
                            </Link>
                          </TooltipTrigger>
                          <TooltipContent>{t("servers.tt_open_detail")}</TooltipContent>
                        </Tooltip>
                      )}

                      {/* SSH Terminal */}
                      {!isDeleted && role === "admin" && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Link to="/ssh" search={{ serverId: server.id }}>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground hover:text-emerald-400 hover:bg-emerald-500/20 transition-colors"
                              >
                                <Terminal className="h-3.5 w-3.5" />
                              </Button>
                            </Link>
                          </TooltipTrigger>
                          <TooltipContent>{t("servers.tt_open_terminal")}</TooltipContent>
                        </Tooltip>
                      )}
                      {!isDeleted && role !== "admin" && viewerApproved(server.id, "ssh") && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Link to="/ssh" search={{ serverId: server.id }}>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-emerald-500 hover:text-emerald-400 hover:bg-emerald-500/20 transition-colors"
                              >
                                <Terminal className="h-3.5 w-3.5" />
                              </Button>
                            </Link>
                          </TooltipTrigger>
                          <TooltipContent>{t("servers.tt_open_terminal_approved")}</TooltipContent>
                        </Tooltip>
                      )}
                      {!isDeleted && role !== "admin" && !viewerApproved(server.id, "ssh") && (
                        <RequestAccessButton entityId={server.id} entityType="server" type="ssh" label="SSH Terminal" />
                      )}

                      {/* Edit + Delete for editor/admin on active servers */}
                      {canEdit && !isDeleted && (
                        <>
                          <ServerFormDialog
                            server={server}
                            onSaved={() => qc.invalidateQueries({ queryKey: serverKeys.all })}
                            triggerClassName="h-7 w-7 text-muted-foreground hover:text-sky-400 hover:bg-sky-500/20 transition-colors"
                          />
                          <DeleteConfirm
                            server={server}
                            onConfirm={() => deleteMutation.mutate(server.id)}
                            isPending={deleteMutation.isPending}
                          />
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      <PaginationBar
        page={data?.page ?? page}
        totalPages={data?.totalPages ?? 1}
        totalItems={data?.total ?? 0}
        pageSize={pageSize}
        onPageChange={(p) => setPage(p)}
        onPageSizeChange={(s) => {
          setPageSize(s);
          setPage(1);
        }}
        disabled={isLoading}
      />

      <ServerDetailModal serverId={detailServerId} onClose={() => setDetailServerId(null)} />

      <UpgradeDialog
        open={upgradeOpen}
        onOpenChange={setUpgradeOpen}
        featureName={t("servers.upgrade_name")}
        featureDescription={t("servers.upgrade_desc")}
      />

      <VaultUnlockDialog
        open={vaultModalOpen}
        onOpenChange={(open) => {
          setVaultModalOpen(open);
          if (!open) setPendingRevealServer(null);
        }}
        onSuccess={() => {
          qc.invalidateQueries({ queryKey: vaultKeys.status });
          if (pendingRevealServer) {
            handleReveal(pendingRevealServer);
            setPendingRevealServer(null);
          }
        }}
      />
    </div>
  );
}
