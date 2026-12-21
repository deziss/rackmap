import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, Play, PlugZap, Trash2, Plus, CircleDashed } from "lucide-react";
import {
  CLOUD_SYNC_MATURITY_LABELS,
  type CloudSyncConfigDto,
  type CloudSyncMaturity,
  type CloudSyncProvider,
  type CloudSyncRunDto,
} from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ApiError } from "@/lib/api";
import { CustomCredentialFields, compactCustomBag } from "@/components/cloud/custom-credential-fields";
import { fetchMe, systemKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import {
  cloudSyncKeys,
  createCloudConfig,
  deleteCloudConfig,
  fetchCloudConfigs,
  fetchCloudProviders,
  fetchCloudRunResults,
  fetchCloudRuns,
  syncCloudConfig,
  testCloudConfig,
  updateCloudConfig,
} from "@/lib/cloud-sync-api";

export const Route = createFileRoute("/_auth/cloud-sync")({
  component: CloudSyncPage,
});

/**
 * Cloud inventory sync: provider configs, a connection test, and run history.
 *
 * Two things govern this page's design:
 *
 * ── The credential is write-only ────────────────────────────────────────────
 * A token field is rendered only when the operator is CREATING a config or
 * deliberately replacing the token, and it is held in local component state. The
 * API never returns a credential, so there is no "show saved token" affordance to
 * be tempted by — and the form says why rather than silently omitting it.
 *
 * ── Maturity is stated per provider, in the picker ───────────────────────────
 * Hetzner/DigitalOcean/OVH are exercised end-to-end in CI against a fake that
 * speaks their wire format; AWS and GCP have verified request signing but no
 * live-account round-trip. Showing "beta" in the picker is what stops an operator
 * concluding RackMap is broken when a typo'd IAM policy answers 403 — the label
 * tells them where to look first.
 *
 * And the outcome vocabulary is honest by construction: `absent` here means "the
 * provider stopped listing it", never "it was deleted", because nothing here ever
 * deletes; the copy says so where an operator would otherwise panic.
 */
function CloudSyncPage() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  const canRead = !!can["cloudSync.read"];
  const canManage = !!can["cloudSync.manage"];
  const canRun = !!can["cloudSync.run"];

  const providers = useQuery({ queryKey: cloudSyncKeys.providers, queryFn: fetchCloudProviders, enabled: canRead });
  const configs = useQuery({ queryKey: cloudSyncKeys.configs, queryFn: fetchCloudConfigs, enabled: canRead });
  const [creating, setCreating] = useState(false);
  const [runFilter, setRunFilter] = useState<number | "all">("all");
  const [openRun, setOpenRun] = useState<number | null>(null);

  if (!canRead) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold flex items-center gap-2">
          <Cloud className="h-5 w-5 text-primary" /> Cloud Sync
        </h1>
        <p className="text-sm text-muted-foreground mt-2">You do not have permission to read cloud sync configs (cloudSync:read).</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-6 py-4 bg-card/40 backdrop-blur-sm">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Cloud className="h-5 w-5 text-primary" /> Cloud Sync
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Read-only provider inventory, merged into Servers by the provider&apos;s own instance id.
          </p>
        </div>
        {canManage && (
          <Button size="sm" onClick={() => setCreating((v) => !v)} variant={creating ? "ghost" : "default"}>
            <Plus className="h-4 w-4 mr-1" /> {creating ? "Close" : "New config"}
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-auto p-6 space-y-4">
        <div className="rounded-xl border border-white/10 bg-card/60 px-4 py-3 text-xs text-muted-foreground space-y-1">
          <p>
            <strong className="text-foreground">What a sync does and does not do.</strong> It creates and updates rows
            it created, keyed on the provider&apos;s instance id. It never deletes: an instance that stops being listed
            is counted as <span className="font-mono">absent</span>, and its server row stays exactly where it is — an
            outage, a revoked read scope and a terminated instance look identical from here.
          </p>
          <p>
            The moment you edit a synced server by hand, sync stops touching it and reports it as{" "}
            <span className="font-mono">skipped_manually_edited</span> on every later run. That is the intended
            outcome, not a warning to fix.
          </p>
        </div>

        {creating && <ConfigForm providers={providers.data?.items ?? []} onDone={() => setCreating(false)} />}

        {configs.isLoading ? (
          <Skeleton className="h-32 w-full rounded-lg" />
        ) : (configs.data?.items.length ?? 0) === 0 ? (
          <p className="rounded-xl border border-white/10 bg-card/60 px-6 py-12 text-center text-sm text-muted-foreground">
            No sync configs yet. Add one to import a cloud fleet; the credential is stored sealed and is never shown
            again.
          </p>
        ) : (
          <div className="space-y-3">
            {(configs.data?.items ?? []).map((cfg) => (
              <ConfigCard key={cfg.id} cfg={cfg} providers={providers.data?.items ?? []} canManage={canManage} canRun={canRun} />
            ))}
          </div>
        )}

        <RunsPanel
          configs={configs.data?.items ?? []}
          filter={runFilter}
          onFilter={setRunFilter}
          openRun={openRun}
          onOpenRun={setOpenRun}
        />
      </div>
    </div>
  );
}

function ConfigForm({
  providers,
  onDone,
}: {
  providers: { provider: CloudSyncProvider; maturity: CloudSyncMaturity; requiredCredentialKeys: string[] }[];
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<CloudSyncProvider>("hetzner");
  const [regions, setRegions] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});

  const chosen = providers.find((p) => p.provider === provider);

  const create = useMutation({
    mutationFn: () =>
      createCloudConfig({
        name: name.trim(),
        provider,
        ...(regions.trim() ? { regions: regions.split(",").map((r) => r.trim()).filter(Boolean) } : {}),
        enabled,
        // Keys come from the API's own `requiredCredentialKeys`, so the form asks
        // for exactly what the dialect needs and never invents a field name.
        // `custom` replaces that picker with the full mapping form instead.
        credential:
          provider === "custom"
            ? (compactCustomBag(secretValues) ?? {})
            : Object.fromEntries(Object.entries(secretValues).filter(([, v]) => v.trim() !== "")),
      }),
    onSuccess: () => {
      onDone();
      void qc.invalidateQueries({ queryKey: cloudSyncKeys.configs });
    },
  });

  // Built-in dialects: every required key filled. `custom`: URL + token are
  // the minimum (the rest falls back to defaults); the API still re-checks.
  const credentialOk =
    provider === "custom"
      ? Boolean((secretValues.url ?? "").trim() !== "" && (secretValues.token ?? "").trim() !== "")
      : (chosen?.requiredCredentialKeys ?? []).every((k) => (secretValues[k] ?? "").trim() !== "");
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 p-4 space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="cfg-name">Name</Label>
          <Input id="cfg-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="prod-hetzner" />
        </div>
        <div className="space-y-1">
          <Label>Provider</Label>
          <Select value={provider} onValueChange={(v) => setProvider(v as CloudSyncProvider)}>
            <SelectTrigger className="h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {providers.map((p) => (
                <SelectItem key={p.provider} value={p.provider}>
                  <span title={CLOUD_SYNC_MATURITY_LABELS[p.maturity as CloudSyncMaturity]}>
                    {p.provider} · {p.maturity}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cfg-regions">Regions (comma separated, optional)</Label>
          <Input id="cfg-regions" value={regions} onChange={(e) => setRegions(e.target.value)} placeholder="empty = provider default" className="font-mono" />
        </div>
        <div className="flex items-center gap-2 pt-6">
          <Switch id="cfg-enabled" checked={enabled} onCheckedChange={setEnabled} />
          <Label htmlFor="cfg-enabled">Enabled</Label>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">
          {provider === "custom" ? (
            <>
              Endpoint, token and field mapping — all stored sealed in the same credential bag, never returned by the
              API. Empty mapping fields keep the documented Hetzner-shaped defaults.
            </>
          ) : (
            <>
              Credential — stored sealed, never returned by the API. {chosen?.requiredCredentialKeys.length ?? 0} field
              {chosen?.requiredCredentialKeys.length === 1 ? "" : "s"} required by{" "}
              <span className="font-mono">{provider}</span>.
            </>
          )}
        </p>
        {provider === "custom" ? (
          <CustomCredentialFields
            idPrefix="cfg"
            values={secretValues}
            onChange={(key, value) => setSecretValues((s) => ({ ...s, [key]: value }))}
          />
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {(chosen?.requiredCredentialKeys ?? []).map((key) => (
              <div key={key} className="space-y-1">
                <Label htmlFor={`cred-${key}`}>{key}</Label>
                <Input
                  id={`cred-${key}`}
                  type="password"
                  autoComplete="off"
                  value={secretValues[key] ?? ""}
                  onChange={(e) => setSecretValues((s) => ({ ...s, [key]: e.target.value }))}
                />
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center gap-2">
        <Button onClick={() => create.mutate()} disabled={!name.trim() || !credentialOk || create.isPending}>
          {create.isPending ? "Saving…" : "Create config"}
        </Button>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        {create.error ? <span className="text-xs text-red-400">{(create.error as ApiError).message}</span> : null}
      </div>
    </div>
  );
}

function ConfigCard({
  cfg,
  providers,
  canManage,
  canRun,
}: {
  cfg: CloudSyncConfigDto;
  providers: { provider: CloudSyncProvider; requiredCredentialKeys: string[] }[];
  canManage: boolean;
  canRun: boolean;
}) {
  const qc = useQueryClient();
  // `replacing` is the only way a credential field appears on an existing config:
  // there is no value to pre-fill, because none exists to read.
  const [replacing, setReplacing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});

  const test = useMutation({
    mutationFn: () => testCloudConfig(cfg.id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: cloudSyncKeys.configs }),
  });
  const sync = useMutation({
    mutationFn: () => syncCloudConfig(cfg.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: cloudSyncKeys.configs });
      void qc.invalidateQueries({ queryKey: cloudSyncKeys.runsAll });
      void qc.invalidateQueries({ queryKey: ["servers"] });
    },
  });
  const toggle = useMutation({
    mutationFn: (next: boolean) => updateCloudConfig(cfg.id, { enabled: next }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: cloudSyncKeys.configs }),
  });
  const rotate = useMutation({
    mutationFn: () =>
      updateCloudConfig(cfg.id, {
        credential: Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== "")),
      }),
    onSuccess: () => {
      setReplacing(false);
      setValues({});
      void qc.invalidateQueries({ queryKey: cloudSyncKeys.configs });
    },
  });
  const del = useMutation({
    mutationFn: () => deleteCloudConfig(cfg.id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: cloudSyncKeys.configs }),
  });

  const required = providers.find((p) => p.provider === cfg.provider)?.requiredCredentialKeys ?? [];
  const t = test.data;
  const summary = cfg.lastRunSummary;

  return (
    <div className="rounded-xl border border-white/10 bg-card/60 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-foreground">{cfg.name}</span>
            <Badge className={cfg.maturity === "full" ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"}>
              {cfg.maturity === "full" ? "full" : "beta"}
            </Badge>
            {!cfg.hasCredential && <Badge className="bg-white/10 text-muted-foreground">no credential</Badge>}
            {!cfg.enabled && <Badge className="bg-white/10 text-muted-foreground">disabled</Badge>}
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            <span className="font-mono">{cfg.provider}</span>
            {cfg.cloudProviderName ? ` → ${cfg.cloudProviderName}` : ""}
            {cfg.regions?.length ? ` · regions ${cfg.regions.join(", ")}` : " · provider default regions"}
            {cfg.endpointOverride ? ` · custom endpoint` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            enabled
            <Switch checked={cfg.enabled} onCheckedChange={(v) => toggle.mutate(v)} disabled={!canManage} />
          </label>
          {canRun && (
            <>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => test.mutate()} disabled={test.isPending}>
                <PlugZap className="h-3.5 w-3.5 mr-1" /> {test.isPending ? "Testing…" : "Test"}
              </Button>
              <Button size="sm" className="h-7 text-xs" onClick={() => sync.mutate()} disabled={sync.isPending}>
                <Play className="h-3.5 w-3.5 mr-1" /> {sync.isPending ? "Syncing…" : "Sync now"}
              </Button>
            </>
          )}
          {canManage && (
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setReplacing((v) => !v)}>
              {cfg.hasCredential ? "Replace credential" : "Add credential"}
            </Button>
          )}
          {canManage && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs text-red-300"
              onClick={() => {
                if (window.confirm(`Delete sync config "${cfg.name}"? Servers it created stay in inventory.`)) del.mutate();
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {t && (
        <p className={cn("text-xs", t.ok ? "text-emerald-300" : "text-amber-300")} title={t.call}>
          {t.ok ? `Visible instances: ${t.instancesVisible}` : `${t.errorCode}: ${t.reason}`}
          <span className="text-muted-foreground"> — {t.call}</span>
        </p>
      )}
      {test.error ? <p className="text-xs text-red-400">{(test.error as ApiError).message}</p> : null}
      {sync.error ? <p className="text-xs text-red-400">{(sync.error as ApiError).message}</p> : null}
      {sync.data && sync.data.status === "failed" ? <p className="text-xs text-amber-300">Sync failed: {sync.data.error}</p> : null}

      {replacing && (
        <div className="space-y-2 rounded-lg border border-white/10 p-3">
          <p className="text-xs text-muted-foreground">
            Paste a new {cfg.provider} credential. The stored one is not readable, so leave a field empty to keep the
            config&apos;s value — saving replaces the whole credential.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {required.map((key) => (
              <div key={key} className="space-y-1">
                <Label htmlFor={`rot-${cfg.id}-${key}`}>{key}</Label>
                <Input
                  id={`rot-${cfg.id}-${key}`}
                  type="password"
                  autoComplete="off"
                  value={values[key] ?? ""}
                  onChange={(e) => setValues((s) => ({ ...s, [key]: e.target.value }))}
                />
              </div>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => rotate.mutate()} disabled={rotate.isPending || !Object.values(values).some((v) => v.trim() !== "")}>
              Save credential
            </Button>
            <Button size="sm" variant="ghost" onClick={() => cfg.hasCredential && updateCloudConfig(cfg.id, { credential: null }).then(() => qc.invalidateQueries({ queryKey: cloudSyncKeys.configs }))}>
              Remove credential
            </Button>
            {rotate.error ? <span className="text-xs text-red-400">{(rotate.error as ApiError).message}</span> : null}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {cfg.lastRunAt ? (
          <>
            <span>
              last run {new Date(cfg.lastRunAt).toLocaleString()} —{" "}
              <span className={cfg.lastRunStatus === "failed" ? "text-amber-300" : "text-emerald-300"}>{cfg.lastRunStatus}</span>
            </span>
            {summary && (
              <span className="font-mono">
                {summary.totalInstances} seen · +{summary.created} ~{summary.updated} ={summary.unchanged} skipped {summary.skipped} absent {summary.absent}
              </span>
            )}
          </>
        ) : (
          <span>Never synced.</span>
        )}
      </div>
    </div>
  );
}

function RunsPanel({
  configs,
  filter,
  onFilter,
  openRun,
  onOpenRun,
}: {
  configs: CloudSyncConfigDto[];
  filter: number | "all";
  onFilter: (v: number | "all") => void;
  openRun: number | null;
  onOpenRun: (id: number | null) => void;
}) {
  const runs = useQuery({
    queryKey: cloudSyncKeys.runs(filter === "all" ? undefined : filter),
    queryFn: () => fetchCloudRuns(filter === "all" ? undefined : filter),
  });
  const nameOf = (id: number) => configs.find((c) => c.id === id)?.name ?? `#${id}`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-foreground">Run history</h2>
        <Select value={String(filter)} onValueChange={(v) => onFilter(v === "all" ? "all" : Number(v))}>
          <SelectTrigger className="h-7 w-48 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All configs</SelectItem>
            {configs.map((c) => (
              <SelectItem key={c.id} value={String(c.id)}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {runs.isLoading ? (
        <Skeleton className="h-24 w-full rounded-lg" />
      ) : (runs.data?.items.length ?? 0) === 0 ? (
        <p className="text-xs text-muted-foreground">No runs recorded yet.</p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-white/10">
          <table className="w-full text-xs">
            <thead className="bg-white/5 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">When</th>
                <th className="px-2 py-2 text-left font-medium">Config</th>
                <th className="px-2 py-2 text-left font-medium">Status</th>
                <th className="px-2 py-2 text-right font-medium">Seen</th>
                <th className="px-2 py-2 text-right font-medium">New</th>
                <th className="px-2 py-2 text-right font-medium">Updated</th>
                <th className="px-2 py-2 text-right font-medium">Skipped</th>
                <th className="px-2 py-2 text-right font-medium">Absent</th>
              </tr>
            </thead>
            <tbody>
              {runs.data!.items.map((r) => (
                <RunRow key={r.id} run={r} configName={nameOf(r.configId)} open={openRun === r.id} onToggle={() => onOpenRun(openRun === r.id ? null : r.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        <span className="font-mono">absent</span> is a report, never an action — nothing in this feature deletes a server.
      </p>
    </div>
  );
}

function RunRow({ run, configName, open, onToggle }: { run: CloudSyncRunDto; configName: string; open: boolean; onToggle: () => void }) {
  const results = useQuery({
    queryKey: cloudSyncKeys.results(run.id),
    queryFn: () => fetchCloudRunResults(run.id),
    enabled: open,
  });
  return (
    <>
      <tr className="cursor-pointer border-t border-white/5 hover:bg-white/5" onClick={onToggle}>
        <td className="px-3 py-1.5 text-muted-foreground">{new Date(run.startedAt).toLocaleString()}</td>
        <td className="px-2 py-1.5">{configName}</td>
        <td className="px-2 py-1.5">
          <span className={run.status === "failed" ? "text-amber-300" : run.status === "running" ? "text-sky-300" : "text-emerald-300"}>
            {run.status === "running" ? <CircleDashed className="mr-1 inline h-3 w-3" /> : null}
            {run.status}
          </span>
          {run.error ? <span className="ml-1 text-muted-foreground" title={run.error}>·</span> : null}
        </td>
        <td className="px-2 py-1.5 text-right font-mono">{run.totalInstances}</td>
        <td className="px-2 py-1.5 text-right font-mono text-emerald-300">{run.created}</td>
        <td className="px-2 py-1.5 text-right font-mono">{run.updated}</td>
        <td className="px-2 py-1.5 text-right font-mono text-amber-300">{run.skipped}</td>
        <td className="px-2 py-1.5 text-right font-mono">{run.absent}</td>
      </tr>
      {open && (
        <tr className="border-t border-white/5 bg-white/[0.02]">
          <td colSpan={8} className="px-3 py-2">
            {run.error ? <p className="mb-2 text-xs text-amber-300">{run.error}</p> : null}
            {results.isLoading ? (
              <p className="text-xs text-muted-foreground">Loading…</p>
            ) : results.data?.items.length === 0 ? (
              <p className="text-xs text-muted-foreground">No per-instance detail for this run.</p>
            ) : (
              <ul className="space-y-1">
                {(results.data?.items ?? []).map((res) => (
                  <li key={res.id} className="flex flex-wrap items-baseline gap-2 text-xs">
                    <span className="font-mono text-muted-foreground">{res.instanceId}</span>
                    <span className="text-foreground">{res.name ?? "—"}</span>
                    {res.address ? <span className="font-mono text-muted-foreground">{res.address}</span> : null}
                    <OutcomeBadge outcome={res.outcome} />
                    {res.reason ? <span className="text-muted-foreground">{res.reason}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function OutcomeBadge({ outcome }: { outcome: string }) {
  const styles: Record<string, string> = {
    created: "bg-emerald-500/15 text-emerald-300",
    updated: "bg-sky-500/15 text-sky-300",
    unchanged: "bg-white/10 text-muted-foreground",
    skipped_manually_edited: "bg-amber-500/15 text-amber-300",
    absent: "bg-amber-500/15 text-amber-300",
    error: "bg-red-500/15 text-red-300",
  };
  return <span className={cn("rounded px-1.5 py-0.5 text-[11px]", styles[outcome] ?? "bg-white/10 text-muted-foreground")}>{outcome}</span>;
}
