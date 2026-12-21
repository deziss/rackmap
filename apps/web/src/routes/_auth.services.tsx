import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { fetchServices, checkService, checkAllServices, revealServicePassword, deleteService, serviceKeys } from "@/lib/queries";
import { StatusDot } from "@/components/status-dot";
import { PaginationBar } from "@/components/pagination-bar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel,
  AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useMaintenanceFor } from "@/components/maintenance/maintenance-shared";
import { toast } from "sonner";
import {
  RefreshCw,
  Eye,
  EyeOff,
  Copy,
  Download,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import type { ServiceDto } from "@inv/shared";
import { useDebounce } from "@/hooks/use-debounce";
import { ServiceDetailModal } from "@/components/service-detail-modal";
import { ServiceFormDialog } from "@/components/service-form-dialog";
import { ServiceImportWizard } from "@/components/service-import-wizard";
import { RequestAccessButton } from "@/components/request-access-button";
import { VaultUnlockDialog } from "@/components/vault-unlock-dialog";
import { MoreActionsMenu } from "@/components/more-actions-menu";
import {
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/_auth/services")({
  component: ServicesPage,
});

function DeleteConfirm({ service, onConfirm, isPending }: { service: ServiceDto; onConfirm: () => void; isPending: boolean }) {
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
        <TooltipContent>Delete service</TooltipContent>
      </Tooltip>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
          <AlertDialogDescription>
            This will soft-delete the service <span className="font-mono text-foreground">{service.serviceName}</span>. It can be restored by an administrator.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={(e) => { e.preventDefault(); onConfirm(); setOpen(false); }} disabled={isPending} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
            {isPending ? "Deleting…" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function PasswordCell({ serviceId, hasPassword, canReveal, isViewer, isApproved }: { serviceId: number; hasPassword: boolean; canReveal: boolean; isViewer: boolean; isApproved: boolean }) {
  const [revealed, setRevealed] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [vaultModalOpen, setVaultModalOpen] = useState(false);

  if (!hasPassword) return <span className="text-muted-foreground/50 text-xs italic">—</span>;

  const toggle = async () => {
    if (revealed) {
      setRevealed(null);
      return;
    }
    setLoading(true);
    try {
      const res = await revealServicePassword(serviceId);
      setRevealed(res.password);
    } catch (err: any) {
      if (err.code === "VAULT_LOCKED" || err.message?.includes("Vault is locked") || err.message?.includes("different vault key")) {
        setVaultModalOpen(true);
        toast.error("Unlock the Credential Vault to decrypt this service password.");
      } else {
        toast.error(err.message ?? "Failed to reveal password");
      }
    } finally {
      setLoading(false);
    }
  };

  const copy = async () => {
    if (!revealed) return;
    await navigator.clipboard.writeText(revealed);
    toast.success("Password copied to clipboard");
  };

  const canShowReveal = canReveal || (isViewer && isApproved);

  return (
    <div className="flex items-center gap-1 min-w-[80px]">
      <span className="font-mono text-xs min-w-[60px] max-w-[150px] truncate block tracking-wider" title={revealed ?? "Hidden password"}>
        {revealed ? revealed : "••••••••"}
      </span>
      {canShowReveal ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="icon" variant="ghost" className="h-5 w-5 shrink-0" onClick={toggle} disabled={loading}>
              {loading ? <RefreshCw className="h-3 w-3 animate-spin" /> : revealed ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{revealed ? "Hide" : "Reveal"} password</TooltipContent>
        </Tooltip>
      ) : isViewer ? (
        <RequestAccessButton entityId={serviceId} entityType="service" type="service_password_reveal" label="Password" />
      ) : null}
      {revealed && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="icon" variant="ghost" className="h-5 w-5 shrink-0" onClick={copy}>
              <Copy className="h-3 w-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Copy password</TooltipContent>
        </Tooltip>
      )}
      <VaultUnlockDialog
        open={vaultModalOpen}
        onOpenChange={setVaultModalOpen}
        onSuccess={() => {
          toggle();
        }}
      />
    </div>
  );
}

function ServicesPage() {
  const { data: sessionData } = authClient.useSession();
  const userRole = sessionData?.user?.role;
  const isAdmin = userRole === "admin";
  const isEditor = userRole === "editor";
  const isViewer = userRole === "viewer";
  const canModify = isAdmin || isEditor;
  const canReveal = isAdmin || isEditor;

  const [detailServiceId, setDetailServiceId] = useState<number | null>(null);

  const queryClient = useQueryClient();

  // Viewer: fetch own access requests to derive per-service approval without N+1 calls
  const { data: myRequests } = useQuery({
    queryKey: ["access-requests", "mine"],
    queryFn: () => apiFetch<{ serviceId: number; type: string; status: string; expiresAt: string | null }[]>("/api/v1/access-requests"),
    enabled: isViewer,
    refetchInterval: 15_000,
  });

  function viewerApproved(serviceId: number, type: "service_password_reveal"): boolean {
    if (!isViewer || !myRequests) return false;
    const now = Date.now();
    return myRequests.some(
      (r: { serviceId?: number; type: string; status: string; expiresAt: string | null }) =>
        r.serviceId === serviceId &&
        r.type === type &&
        r.status === "approved" &&
        (r.expiresAt === null || new Date(r.expiresAt).getTime() > now),
    );
  }

  // Search & Pagination State
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search, 300);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);
  const [sortBy, setSortBy] = useState<string>("id");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const { data, isLoading, isError, error, isFetching } = useQuery({
    queryKey: serviceKeys.list({ q: debouncedSearch, page, limit, sortBy, sortDir }),
    queryFn: () => fetchServices({ q: debouncedSearch, page, limit, sortBy, sortDir }),
    placeholderData: (prev) => prev,
  });

  const handleSort = (key: string) => {
    if (sortBy === key) {
      setSortDir(sortDir === "asc" ? "desc" : "asc");
    } else {
      setSortBy(key);
      setSortDir("asc");
    }
    setPage(1);
  };

  async function triggerDownload(format: "xlsx" | "json", searchQ: string) {
    const url = `/api/v1/services/export.${format}?q=${encodeURIComponent(searchQ)}`;
    try {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) { toast.error("Export failed"); return; }
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `services-${Date.now()}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(a.href);
    } catch {
      toast.error("Export failed");
    }
  }

  const deleteMut = useMutation({
    mutationFn: deleteService,
    onSuccess: () => {
      toast.success("Service deleted");
      queryClient.invalidateQueries({ queryKey: serviceKeys.all });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const checkMut = useMutation({
    mutationFn: checkService,
    onSuccess: (res: any) => {
      toast.success(res.status === "up" ? `Service is UP (${res.latencyMs}ms)` : `Service is DOWN: ${res.errorCode}`);
      queryClient.invalidateQueries({ queryKey: serviceKeys.all });
    },
    onError: (err: Error) => toast.error(`Health check failed: ${err.message}`),
  });

  const checkAllMut = useMutation({
    mutationFn: checkAllServices,
    onSuccess: (res) => {
      toast.success(`Checked ${res.checked} services`);
      queryClient.invalidateQueries({ queryKey: serviceKeys.all });
    },
    onError: (err: Error) => toast.error(`Bulk health check failed: ${err.message}`),
  });

  return (
    <div className="space-y-4">
      {/* Sticky Header & Toolbar */}
      <div className="sticky top-[-24px] z-30 -mx-6 px-6 pt-[24px] pb-4 bg-background/95 backdrop-blur-md border-b border-white/10 flex flex-col gap-4">
        {/* Header Bar */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 p-1">
          <h1 className="text-2xl font-semibold tracking-tight">Services Inventory</h1>
          <div className="flex items-center gap-2">
            <MoreActionsMenu>
              {canModify && (
                <DropdownMenuItem
                  onClick={() => checkAllMut.mutate()}
                  disabled={checkAllMut.isPending}
                >
                  <RefreshCw className={`mr-2 h-4 w-4 ${checkAllMut.isPending ? "animate-spin" : ""}`} />
                  Check All Health
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => triggerDownload("xlsx", debouncedSearch)}>
                <Download className="mr-2 h-4 w-4" /> XLSX
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => triggerDownload("json", debouncedSearch)}>
                <Download className="mr-2 h-4 w-4" /> JSON
              </DropdownMenuItem>
              {canModify && (
                <ServiceImportWizard
                  onImported={() => queryClient.invalidateQueries({ queryKey: serviceKeys.all })}
                  trigger={
                    <DropdownMenuItem onSelect={(e) => e.preventDefault()}>
                      <Upload className="mr-2 h-4 w-4" /> Import
                    </DropdownMenuItem>
                  }
                />
              )}
            </MoreActionsMenu>
            {canModify && <ServiceFormDialog onSaved={() => queryClient.invalidateQueries({ queryKey: serviceKeys.all })} />}
          </div>
        </div>

        {/* Toolbar */}
        <div className="flex items-center gap-2 p-1">
          <div className="relative max-w-sm w-full flex-1">
            <Input
              placeholder="Search services, IPs, domains..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-8 text-sm"
            />
            <svg className="absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>
        </div>
      </div>

      {/* Main Table */}
      <div className="border rounded-lg bg-card text-card-foreground shadow-sm overflow-x-auto relative">
        <div className="min-w-[1600px]">
          <table className="w-full text-sm text-left">
            <thead className="bg-muted/50 border-b">
              <tr className="whitespace-nowrap">
                {[
                  { key: "lastStatus", label: "Status" },
                  { key: "serviceName", label: "Service Name" },
                  { key: "project", label: "Project" },
                  { key: "serviceType", label: "Type" },
                  { key: "domain", label: "Endpoint" },
                  { key: "username", label: "Auth" },
                  { key: "environment", label: "Environment" },
                  { key: "dbName", label: "DB Name" },
                  { key: "managedBy", label: "Managed By" },
                  { key: "documentLink", label: "Docs / Health" },
                  { key: "remark", label: "Remark" },
                ].map(col => (
                  <th
                    key={col.key}
                    className="px-3 py-2.5 font-medium cursor-pointer hover:bg-muted transition-colors"
                    onClick={() => handleSort(col.key)}
                  >
                    <div className="flex items-center gap-1">
                      {col.label}
                      {sortBy === col.key && (
                        <span className="text-[10px]">{sortDir === "asc" ? "▲" : "▼"}</span>
                      )}
                    </div>
                  </th>
                ))}
                <th className="sticky right-0 z-20 bg-card px-3 py-2.5 font-medium text-right text-xs uppercase tracking-wider text-muted-foreground border-l border-border/60 shadow-[-2px_0_5px_-2px_rgba(0,0,0,0.3)] select-none">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i}>
                    <td className="px-3 py-3"><Skeleton className="h-3 w-3 rounded-full" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-32" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-20" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-24" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-40" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-24" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-24" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-24" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-24" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-20" /></td>
                    <td className="px-3 py-3"><Skeleton className="h-4 w-32" /></td>
                    <td className="sticky right-0 z-10 bg-card px-3 py-3 text-right border-l border-border/60 shadow-[-2px_0_5px_-2px_rgba(0,0,0,0.3)]"><Skeleton className="h-6 w-20 ml-auto" /></td>
                  </tr>
                ))
              ) : isError ? (
                <tr>
                  <td colSpan={12} className="px-4 py-8 text-center text-destructive">
                    Error: {(error as Error).message}
                  </td>
                </tr>
              ) : data?.items.length === 0 ? (
                <tr>
                  <td colSpan={12} className="px-4 py-8 text-center text-muted-foreground">
                    No services found matching the criteria.
                  </td>
                </tr>
              ) : (
                data?.items.map((svc: ServiceDto) => (
                  <tr key={svc.id} className="hover:bg-muted/30 transition-colors group">
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div className="flex items-center justify-center w-6 cursor-help">
                            <StatusDot status={svc.lastStatus} />
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>
                          {svc.lastStatus.toUpperCase()} 
                          {svc.lastLatencyMs !== null && ` (${svc.lastLatencyMs}ms)`}
                          {svc.lastCheckedAt && `\nChecked: ${new Date(svc.lastCheckedAt).toLocaleString()}`}
                        </TooltipContent>
                      </Tooltip>
                    </td>
                    <td className="px-3 py-2 font-medium whitespace-nowrap">
                      <button
                        type="button"
                        className="text-primary hover:underline cursor-pointer text-left"
                        onClick={() => setDetailServiceId(svc.id)}
                      >
                        {svc.serviceName}
                      </button>
                      {svc.version && <span className="ml-2 text-xs text-muted-foreground bg-secondary px-1.5 py-0.5 rounded">v{svc.version}</span>}
                      <ServiceMaintenanceTag serviceId={svc.id} />
                    </td>
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                      {svc.project || "—"}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                      {svc.serviceType || "—"}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <div className="flex flex-col">
                        <span className="font-mono text-xs">{svc.serverIp || "—"}{svc.port ? `:${svc.port}` : ""}</span>
                        {svc.domain && <span className="text-xs text-muted-foreground">{svc.domain}</span>}
                      </div>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <div className="flex flex-col text-xs gap-1">
                        <span className="font-mono text-muted-foreground">{svc.username || "—"}</span>
                        <PasswordCell
                          serviceId={svc.id}
                          hasPassword={svc.hasPassword}
                          canReveal={canReveal}
                          isViewer={isViewer}
                          isApproved={viewerApproved(svc.id, "service_password_reveal")}
                        />
                      </div>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {svc.environment ? (
                        <span className="text-xs px-1.5 py-0.5 bg-secondary text-secondary-foreground rounded border">
                          {svc.environment}
                        </span>
                      ) : "—"}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                      {svc.dbName || "—"}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                      {svc.managedBy || "—"}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <div className="flex gap-2 text-xs">
                        {svc.documentLink ? <a href={svc.documentLink} target="_blank" rel="noreferrer" className="text-primary hover:underline">Docs</a> : <span className="text-muted-foreground/50">—</span>}
                        {svc.healthUrl ? <a href={svc.healthUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">Health</a> : ""}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground max-w-[200px] truncate" title={svc.remark || ""}>
                      {svc.remark || "—"}
                    </td>
                    <td className="sticky right-0 z-10 bg-card group-hover:bg-muted transition-colors min-w-[120px] px-3 py-2 text-right whitespace-nowrap border-l border-border/60 shadow-[-2px_0_5px_-2px_rgba(0,0,0,0.3)]">
                      <div className="flex items-center justify-end gap-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-muted-foreground hover:text-amber-400 hover:bg-amber-500/20 transition-colors"
                              onClick={() => checkMut.mutate(svc.id)}
                              disabled={checkMut.isPending}
                            >
                              <Zap className="h-3.5 w-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Run health check</TooltipContent>
                        </Tooltip>

                        {canModify && (
                          <>
                            <ServiceFormDialog
                              service={svc}
                              onSaved={() => queryClient.invalidateQueries({ queryKey: serviceKeys.all })}
                              triggerClassName="h-7 w-7 text-muted-foreground hover:text-sky-400 hover:bg-sky-500/20 transition-colors"
                            />
                            <DeleteConfirm
                              service={svc}
                              onConfirm={() => deleteMut.mutate(svc.id)}
                              isPending={deleteMut.isPending}
                            />
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {/* Loading overlay for pagination/search while data exists */}
        {isFetching && !isLoading && (
          <div className="absolute inset-0 bg-background/50 flex items-center justify-center z-10">
            <RefreshCw className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>

      {/* Pagination Controls */}
      {data && (
        <PaginationBar
          page={page}
          totalPages={data.totalPages ?? Math.ceil(data.total / limit) ?? 1}
          totalItems={data.total}
          pageSize={limit}
          onPageChange={(p) => setPage(p)}
          onPageSizeChange={(s) => {
            setLimit(s);
            setPage(1);
          }}
          pageSizeOptions={[10, 25, 50, 100]}
          disabled={isFetching}
          className="p-1 border-t"
        />
      )}

      <ServiceDetailModal serviceId={detailServiceId} onClose={() => setDetailServiceId(null)} />
    </div>
  );
}

/**
 * One shared query backs every row (see useMaintenanceFor), so this is a map
 * lookup per row rather than a request per row.
 */
function ServiceMaintenanceTag({ serviceId }: { serviceId: number }) {
  const m = useMaintenanceFor("service", serviceId);
  if (!m.underMaintenance) return null;
  return (
    <span
      className="ml-2 text-[10px] text-amber-300 bg-amber-500/15 border border-amber-500/30 rounded px-1 py-0.5 whitespace-nowrap"
      title={m.windowName ? `${m.windowName} — alerts suppressed` : "Alerts suppressed"}
    >
      maintenance
    </span>
  );
}
