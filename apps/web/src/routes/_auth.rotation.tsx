import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import type {
  RotationHistoryEntry,
  RotationPolicyView,
  RotationServerStatus,
  UpsertRotationPolicy,
} from "@inv/shared";
import {
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Eraser,
  ServerOff,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { CronExpressionInput } from "@/components/cron/cron-expression-input";
import { toast } from "sonner";
import { fetchMe, systemKeys } from "@/lib/queries";
import {
  createRotationPolicy,
  deleteRotationPolicy,
  fetchRotationHistory,
  fetchRotationPolicies,
  fetchRotationServers,
  rotateNow,
  rotateServerPassword,
  sweepRotationPolicy,
  updateRotationPolicy,
} from "@/lib/rotation-api";

export const Route = createFileRoute("/_auth/rotation")({
  component: RotationPage,
});

const PAGE_SIZE = 100;

const TYPE_LABEL: Record<string, string> = {
  deploy_keypair: "Deploy keypair",
  vault_password: "Vault password",
};

function useRotationPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return {
    canRead: !!can["rotation.read"],
    /** Run a rotation / sweep against a host. */
    canRotate: !!can["rotation.rotate"],
    /** Create, edit and delete policies. */
    canManage: !!can["rotation.manage"],
  };
}

function ago(iso: string | null | undefined) {
  if (!iso) return "never";
  try {
    return formatDistanceToNow(new Date(iso), { addSuffix: true });
  } catch {
    return iso;
  }
}

function StatusBadge({ status, error }: { status: string | null; error?: string | null }) {
  if (!status) return <span className="text-[11px] text-muted-foreground">not run yet</span>;
  const tone =
    status === "success" ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
    : status === "partial" ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
    : "bg-red-500/15 text-red-600 dark:text-red-400";
  return (
    <Badge variant="outline" className={`${tone} capitalize`} title={error ?? undefined}>
      {status}
    </Badge>
  );
}

interface FormState {
  serverId: string;
  policyType: "deploy_keypair" | "vault_password";
  enabled: boolean;
  scheduleCron: string;
  timezone: string;
  graceMinutes: string;
  retention: "count" | "days";
  retentionCount: string;
  retentionDays: string;
  authorizedKeysPath: string;
  sshPort: string;
}

const EMPTY_FORM: FormState = {
  serverId: "",
  policyType: "deploy_keypair",
  enabled: true,
  scheduleCron: "0 3 * * 1",
  timezone: "UTC",
  graceMinutes: "1440",
  retention: "count",
  retentionCount: "5",
  retentionDays: "30",
  authorizedKeysPath: "%h/.ssh/authorized_keys",
  sshPort: "",
};

function formFromPolicy(p: RotationPolicyView): FormState {
  return {
    serverId: String(p.serverId),
    policyType: p.policyType,
    enabled: p.enabled,
    scheduleCron: p.scheduleCron,
    timezone: p.timezone,
    graceMinutes: String(p.graceMinutes),
    retention: p.retention,
    retentionCount: String(p.retentionCount),
    retentionDays: String(p.retentionDays),
    authorizedKeysPath: p.authorizedKeysPath,
    sshPort: p.sshPort == null ? "" : String(p.sshPort),
  };
}

function RotationPage() {
  const queryClient = useQueryClient();
  const { canRead, canRotate, canManage } = useRotationPermissions();

  const [policyType, setPolicyType] = useState<"all" | "deploy_keypair" | "vault_password">("all");
  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<RotationPolicyView | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [deleting, setDeleting] = useState<RotationPolicyView | null>(null);
  const [historyFor, setHistoryFor] = useState<RotationPolicyView | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);

  const policiesQuery = useQuery({
    queryKey: ["rotation", "policies", policyType, search],
    queryFn: () =>
      fetchRotationPolicies({
        page: 1,
        pageSize: PAGE_SIZE,
        ...(policyType === "all" ? {} : { policyType }),
        ...(search.trim() ? { search: search.trim() } : {}),
      }),
    enabled: canRead,
  });
  const serversQuery = useQuery({
    queryKey: ["rotation", "servers", search],
    queryFn: () => fetchRotationServers({ page: 1, pageSize: PAGE_SIZE, ...(search.trim() ? { search: search.trim() } : {}) }),
    enabled: canRead,
  });
  const historyQuery = useQuery({
    queryKey: ["rotation", "history", historyFor?.id],
    queryFn: () => fetchRotationHistory(historyFor!.id, { page: 1, pageSize: 25 }),
    enabled: !!historyFor,
  });

  const items = policiesQuery.data?.items ?? [];
  const unmanaged = useMemo(
    () => (serversQuery.data?.items ?? []).filter((s) => !s.hasPolicy),
    [serversQuery.data],
  );

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["rotation"] });
  };

  const showError = (err: unknown) => {
    toast.error(err instanceof Error ? err.message : String(err));
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const reason = "Edited from the rotation page";
      if (editing) {
        return updateRotationPolicy(editing.id, {
          policyType: form.policyType,
          enabled: form.enabled,
          scheduleCron: form.scheduleCron,
          timezone: form.timezone,
          graceMinutes: Number(form.graceMinutes),
          retention: form.retention,
          retentionCount: Number(form.retentionCount),
          retentionDays: Number(form.retentionDays),
          authorizedKeysPath: form.authorizedKeysPath,
          sshPort: form.sshPort.trim() ? Number(form.sshPort) : null,
          expectedVersion: editing.version,
          reason,
        });
      }
      const input: UpsertRotationPolicy = {
        serverId: Number(form.serverId),
        policyType: form.policyType,
        enabled: form.enabled,
        scheduleCron: form.scheduleCron,
        timezone: form.timezone,
        graceMinutes: Number(form.graceMinutes),
        retention: form.retention,
        retentionCount: Number(form.retentionCount),
        retentionDays: Number(form.retentionDays),
        authorizedKeysPath: form.authorizedKeysPath,
        reason,
      };
      if (form.sshPort.trim()) input.sshPort = Number(form.sshPort);
      return createRotationPolicy(input);
    },
    onSuccess: () => {
      setFormOpen(false);
      setEditing(null);
      invalidate();
      toast.success(editing ? "Policy updated." : "Policy created.");
    },
    onError: showError,
  });

  const deleteMutation = useMutation({
    mutationFn: (p: RotationPolicyView) => deleteRotationPolicy(p.id, "Deleted from the rotation page"),
    onSuccess: () => {
      setDeleting(null);
      invalidate();
      toast.success("Policy deleted. Keys already on the host were left in place.");
    },
    onError: showError,
  });

  const runMutation = useMutation({
    mutationFn: async (vars: { kind: "run" | "sweep"; p: RotationPolicyView }) => {
      setBusyMessage(`${vars.kind === "sweep" ? "Sweeping" : "Rotating"} ${vars.p.serverHostname}…`);
      try {
        return vars.kind === "sweep"
          ? await sweepRotationPolicy(vars.p.id)
          : await rotateNow(vars.p.id, { force: true, reason: "Manual run from the rotation page" });
      } finally {
        setBusyMessage(null);
      }
    },
    onSuccess: (result, vars) => {
      invalidate();
      if (result.ok) {
        toast.success(`${vars.p.serverHostname}: ${result.fingerprint ?? "credential replaced"}`);
      } else {
        toast.error(`${vars.p.serverHostname}: ${result.error ?? "unknown error"}`);
      }
    },
    onError: showError,
  });

  const passwordMutation = useMutation({
    mutationFn: async (s: RotationServerStatus) => {
      setBusyMessage(`Changing the password on ${s.hostname}…`);
      try {
        return await rotateServerPassword(s.serverId, { reason: "Manual password change from the rotation page" });
      } finally {
        setBusyMessage(null);
      }
    },
    onSuccess: (result, s) => {
      invalidate();
      if (result.ok) {
        toast.success(`${s.hostname}: password revision ${result.revision ?? "?"} stored in the vault.`);
      } else {
        toast.error(`${s.hostname}: ${result.error ?? "unknown error"}`);
      }
    },
    onError: showError,
  });

  if (!canRead) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <div className="text-center space-y-2">
          <ServerOff className="h-6 w-6 mx-auto text-muted-foreground" />
          <p className="text-sm font-medium">You do not have permission to view credential rotation.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <KeyRound className="h-5 w-5" /> Credential rotation
          </h1>
          <p className="text-xs text-muted-foreground max-w-2xl">
            Rackspace-era hygiene for hosts that still trust a static credential: a fresh ed25519 deploy keypair
            installed into <code className="font-mono">authorized_keys</code> with a grace window, or a new vault-backed
            password. The scheduler runs every minute and only rotates what is due; superseded credentials are removed
            automatically once their grace period expires.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Select value={policyType} onValueChange={(v) => setPolicyType(v as typeof policyType)}>
            <SelectTrigger className="h-8 w-40 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All types</SelectItem>
              <SelectItem value="deploy_keypair">Deploy keypair</SelectItem>
              <SelectItem value="vault_password">Vault password</SelectItem>
            </SelectContent>
          </Select>
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Host or tag…"
            className="h-8 w-48 text-xs"
          />
          <Button size="sm" className="h-8" onClick={() => invalidate()}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {canManage && (
            <Button
              size="sm"
              className="h-8"
              onClick={() => {
                setEditing(null);
                setForm(EMPTY_FORM);
                setFormOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" /> Policy
            </Button>
          )}
        </div>
      </div>

      {busyMessage && (
        <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> {busyMessage}
        </div>
      )}

      <div className="rounded-md border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div className="text-sm font-semibold">Policies</div>
          <div className="text-[11px] text-muted-foreground">{policiesQuery.data?.total ?? 0} total</div>
        </div>
        {policiesQuery.isLoading ? (
          <div className="space-y-1.5 p-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="h-12 bg-muted rounded-md animate-pulse" />
            ))}
          </div>
        ) : policiesQuery.isError ? (
          <p className="p-4 text-sm text-red-500">
            Could not load policies: {(policiesQuery.error as Error).message}
          </p>
        ) : items.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">No rotation policies yet.</p>
        ) : (
          <div className="divide-y divide-border">
            {items.map((p) => (
              <div
                key={p.id}
                className="grid gap-2 px-4 py-2.5 hover:bg-muted/30 md:grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_minmax(0,1.5fr)_auto] md:items-center"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-sm truncate" title={`${p.serverHostname} (${p.serverAddress})`}>
                      {p.serverHostname}
                    </span>
                    <Badge variant="secondary" className="shrink-0 text-[10px]">
                      {TYPE_LABEL[p.policyType] ?? p.policyType}
                    </Badge>
                    {!p.enabled && (
                      <Badge variant="outline" className="shrink-0 text-[10px]">
                        paused
                      </Badge>
                    )}
                    {p.gracePending && (
                      <Badge
                        variant="outline"
                        className="shrink-0 border-amber-500/40 text-[10px] text-amber-600 dark:text-amber-400"
                        title={p.graceExpiresAt ? `Old credential revoked ${ago(p.graceExpiresAt)}` : undefined}
                      >
                        grace
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="font-mono">
                      {p.serverAddress}:{p.serverSshPort}
                    </span>
                    {p.sshPort != null && <Badge variant="outline" className="text-[10px]">port → {p.sshPort}</Badge>}
                    {p.activeFingerprint ? (
                      <code className="font-mono text-[10px]" title={p.activeFingerprint}>
                        {p.activeFingerprint.slice(0, 24)}…
                      </code>
                    ) : (
                      <span className="italic">never installed</span>
                    )}
                  </div>
                </div>

                <div className="text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <code className="font-mono text-foreground/80">{p.scheduleCron}</code>
                    <span>· {p.timezone}</span>
                  </div>
                  {p.nextRunAt ? (
                    <div className={p.enabled ? "" : "line-through opacity-60"}>next {ago(p.nextRunAt)}</div>
                  ) : (
                    <div className="italic">no next run</div>
                  )}
                  <div>
                    grace {p.graceMinutes >= 60 ? `${Math.round(p.graceMinutes / 60)}h` : `${p.graceMinutes}m`} · keep{" "}
                    {p.retention === "count" ? `${p.retentionCount} keys` : `${p.retentionDays} days`}
                  </div>
                </div>

                <div className="text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <StatusBadge status={p.lastStatus} error={p.lastError} />
                    <span title={p.lastRotatedAt ?? undefined}>{ago(p.lastRotatedAt)}</span>
                  </div>
                  {p.lastError && (
                    <div className="mt-0.5 truncate text-red-500" title={p.lastError}>
                      {p.lastError}
                    </div>
                  )}
                  <div className="mt-0.5 text-[10px] opacity-70">v{p.version} · {p.historyCount} history rows</div>
                </div>

                <div className="flex shrink-0 items-center justify-end gap-1">
                  {canRotate && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs"
                      disabled={runMutation.isPending}
                      title="Rotate now"
                      onClick={() => runMutation.mutate({ kind: "run", p })}
                    >
                      <RotateCw className="h-3.5 w-3.5" /> Rotate
                    </Button>
                  )}
                  {canRotate && p.policyType === "deploy_keypair" && p.gracePending && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 px-2"
                      disabled={runMutation.isPending}
                      title="Remove the superseded key now, without rotating"
                      onClick={() => runMutation.mutate({ kind: "sweep", p })}
                    >
                      <Eraser className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    title="History"
                    onClick={() => setHistoryFor(p)}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                  </Button>
                  {canManage && (
                    <>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        title="Edit policy"
                        onClick={() => {
                          setEditing(p);
                          setForm(formFromPolicy(p));
                          setFormOpen(true);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        title="Delete policy"
                        onClick={() => setDeleting(p)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {canManage && (
        <div className="rounded-md border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
            <div className="text-sm font-semibold">Hosts without a policy</div>
            <div className="text-[11px] text-muted-foreground">{unmanaged.length} shown</div>
          </div>
          {serversQuery.isLoading ? (
            <p className="p-4 text-sm text-muted-foreground">Loading hosts…</p>
          ) : unmanaged.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              Every live host either has a policy or has been excluded by the search.
            </p>
          ) : (
            <div className="divide-y divide-border">
              {unmanaged.slice(0, 25).map((s) => (
                <div key={s.serverId} className="flex items-center justify-between gap-3 px-4 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="truncate font-medium">{s.hostname}</span>
                      <span className="text-[11px] text-muted-foreground">
                        {s.user}@{s.address}:{s.sshPort}
                      </span>
                      {!s.hasStoredPassword && (
                        <Badge variant="outline" className="text-[10px]">
                          no stored password
                        </Badge>
                      )}
                    </div>
                    {s.tags.length > 0 && (
                      <div className="text-[11px] text-muted-foreground">{s.tags.join(", ")}</div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {canRotate && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={!s.hasStoredPassword || passwordMutation.isPending}
                        title={
                          s.hasStoredPassword
                            ? "Change the stored password now"
                            : "Store a password on this host first"
                        }
                        onClick={() => passwordMutation.mutate(s)}
                      >
                        Change password
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => {
                        setEditing(null);
                        setForm({ ...EMPTY_FORM, serverId: String(s.serverId) });
                        setFormOpen(true);
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" /> Policy
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <PolicyFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        editing={editing}
        form={form}
        setForm={setForm}
        servers={(serversQuery.data?.items ?? []).map((s) => ({
          id: s.serverId,
          label: `${s.hostname} (${s.address}:${s.sshPort})`,
        }))}
        saving={saveMutation.isPending}
        onSave={() => saveMutation.mutate()}
      />

      <Dialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete rotation policy?</DialogTitle>
            <DialogDescription>
              {deleting?.serverHostname}: the schedule stops. Keys already installed on the host are deliberately left
              in place — remove them from the history panel first if you mean to cut access.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting)}
            >
              {deleteMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Delete policy
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!historyFor} onOpenChange={(o) => !o && setHistoryFor(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Rotation history — {historyFor?.serverHostname}</DialogTitle>
            <DialogDescription>
              Keys and passwords RackMap installed on this host. Secret material is never returned by the API; only
              fingerprints and revision numbers.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-80 space-y-1.5 overflow-auto">
            {historyQuery.isLoading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : (
              (historyQuery.data?.items ?? []).map((h: RotationHistoryEntry) => (
                <div key={`${h.kind}-${h.id}`} className="rounded border border-border px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium capitalize">
                      {h.kind === "key" ? `keypair r${h.revision} · ${h.keyType ?? "ed25519"}` : `password r${h.revision}`}
                      {h.newSshPort != null && ` · port ${h.newSshPort}`}
                    </span>
                    <Badge
                      variant="outline"
                      className={
                        h.status === "current"
                          ? "border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
                          : h.status === "expired"
                            ? "text-muted-foreground"
                            : h.status === "void"
                              ? "border-red-500/40 text-red-600 dark:text-red-400"
                              : "border-amber-500/40 text-amber-600 dark:text-amber-400"
                      }
                      title={h.graceExpiresAt ? `Grace until ${new Date(h.graceExpiresAt).toLocaleString()}` : undefined}
                    >
                      {h.status.replace(/_/g, " ")}
                    </Badge>
                  </div>
                  {h.fingerprint && <code className="block truncate font-mono text-[10px]">{h.fingerprint}</code>}
                  <div className="text-[11px] text-muted-foreground">
                    installed {ago(h.installedAt)}
                    {h.removedAt ? ` · removed ${ago(h.removedAt)}` : ""}
                    {h.graceExpiresAt ? ` · grace ends ${ago(h.graceExpiresAt)}` : ""}
                    {h.authorizedKeysPath ? ` · ${h.authorizedKeysPath}` : ""}
                  </div>
                </div>
              ))
            )}
            {historyQuery.data && historyQuery.data.items.length === 0 && (
              <p className="text-sm text-muted-foreground">Nothing has been installed yet.</p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function PolicyFormDialog(props: {
  open: boolean;
  onOpenChange(open: boolean): void;
  editing: RotationPolicyView | null;
  form: FormState;
  setForm(form: FormState): void;
  servers: { id: number; label: string }[];
  saving: boolean;
  onSave(): void;
}) {
  const { open, onOpenChange, editing, form, setForm, servers, saving, onSave } = props;
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm({ ...form, [key]: value });
  const hostChoices = editing
    ? [{ id: editing.serverId, label: `${editing.serverHostname} (${editing.serverAddress})` }, ...servers.filter((s) => s.id !== editing.serverId)]
    : servers;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit rotation policy — ${editing.serverHostname}` : "New rotation policy"}</DialogTitle>
          <DialogDescription>
            One policy per host. {editing ? `Saves are compare-and-set against revision v${editing.version}.` : "The first run happens on the next scheduler tick once the schedule is due."}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label className="text-xs">Host</Label>
            <Select
              value={form.serverId}
              onValueChange={(v) => set("serverId", v)}
              disabled={!!editing}
            >
              <SelectTrigger className="h-8 text-xs">
                <SelectValue placeholder="Choose a host" />
              </SelectTrigger>
              <SelectContent>
                {hostChoices.map((s) => (
                  <SelectItem key={s.id} value={String(s.id)}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Credential type</Label>
            <Select
              value={form.policyType}
              onValueChange={(v) => set("policyType", v as FormState["policyType"])}
            >
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="deploy_keypair">Deploy keypair (authorized_keys)</SelectItem>
                <SelectItem value="vault_password">Vault password</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-2 pt-5">
            <Switch checked={form.enabled} onCheckedChange={(v) => set("enabled", v)} id="rotation-enabled" />
            <Label htmlFor="rotation-enabled" className="text-xs font-normal">
              Enabled (scheduler may rotate this host)
            </Label>
          </div>

          <div className="space-y-1.5 sm:col-span-2">
            <Label className="text-xs">Schedule</Label>
            <CronExpressionInput
              value={form.scheduleCron}
              onChange={(v) => set("scheduleCron", v)}
              timezone={form.timezone || "UTC"}
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Timezone</Label>
            <Input
              value={form.timezone}
              onChange={(e) => set("timezone", e.target.value)}
              className="h-8 text-xs font-mono"
              placeholder="UTC"
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Grace window (minutes)</Label>
            <Input
              value={form.graceMinutes}
              onChange={(e) => set("graceMinutes", e.target.value)}
              className="h-8 text-xs font-mono"
              inputMode="numeric"
            />
            <p className="text-[11px] text-muted-foreground">
              How long the previous credential stays valid after the new one is verified.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Retention</Label>
            <Select value={form.retention} onValueChange={(v) => set("retention", v as FormState["retention"])}>
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="count">By count</SelectItem>
                <SelectItem value="days">By age</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">{form.retention === "count" ? "Keep how many" : "Keep how many days"}</Label>
            <Input
              value={form.retention === "count" ? form.retentionCount : form.retentionDays}
              onChange={(e) =>
                form.retention === "count" ? set("retentionCount", e.target.value) : set("retentionDays", e.target.value)
              }
              className="h-8 text-xs font-mono"
              inputMode="numeric"
            />
          </div>

          {form.policyType === "deploy_keypair" && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label className="text-xs">authorized_keys path</Label>
              <Input
                value={form.authorizedKeysPath}
                onChange={(e) => set("authorizedKeysPath", e.target.value)}
                className="h-8 text-xs font-mono"
              />
              <p className="text-[11px] text-muted-foreground">
                OpenSSH escapes are supported (<code className="font-mono">%h</code> home, <code className="font-mono">%u</code> user).
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label className="text-xs">Rotate SSH port (optional)</Label>
            <Input
              value={form.sshPort}
              onChange={(e) => set("sshPort", e.target.value)}
              className="h-8 text-xs font-mono"
              inputMode="numeric"
              placeholder="e.g. 2222"
            />
            <p className="text-[11px] text-muted-foreground">
              Leave empty to keep the current port.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/5 p-2 text-[11px] text-amber-700 dark:text-amber-400">
          <Checkbox checked disabled className="mt-0.5 size-3.5" />
          <span>
            Rotation authenticates as the account RackMap already has and only ever edits credentials RackMap itself
            installed. Every run — including failures — is written to the audit trail.
          </span>
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!form.serverId || !form.scheduleCron.trim() || saving}
            onClick={onSave}
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editing ? "Save changes" : "Create policy"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
