import { useRef, useState, useSyncExternalStore } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TenantDto, TenantRole } from "@inv/shared";
import {
  createTenant,
  fetchTenantList,
  fetchTenantMembers,
  fetchTenantUsage,
  revokeTenantMember,
  tenantKeys,
  updateTenant,
  updateTenantBranding,
  uploadTenantLogo,
  upsertTenantMember,
} from "@/lib/tenants-api";
import { getStoredTenant, setStoredTenant, subscribeTenant } from "@/lib/tenant-store";
import { fetchMe, systemKeys } from "@/lib/queries";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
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
import { toast } from "sonner";
import { Building2, Check, Pencil, Plus, Power, PowerOff, Upload, Users, X } from "lucide-react";

/**
 * MSP tenant console (T4-MSP), admin-only. Hidden from the sidebar unless
 * /me reports mspEnabled; the page itself double-gates (the API 404s every
 * tenant route when the licence flag is off, and that 404 lands here as
 * "not available"). One selected tenant on the left drives the right-hand
 * panels: branding, members, usage.
 */
export const Route = createFileRoute("/_auth/tenants")({
  component: TenantsPage,
});

const selectCls = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

function TenantsPage() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 5 * 60 * 1000 });
  const list = useQuery({ queryKey: tenantKeys.list(), queryFn: fetchTenantList, retry: false });

  if (list.error) {
    return (
      <div className="rounded-xl border border-white/10 bg-card/60 p-6 text-sm text-muted-foreground">
        The tenant console is not available on this installation.
      </div>
    );
  }
  if (list.isLoading) return <Skeleton className="h-64 rounded-xl" />;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2.5">
        <Building2 className="h-5 w-5 text-primary" />
        <h1 className="text-lg font-semibold">Tenants</h1>
        <p className="ml-auto text-xs text-muted-foreground">
          MSP mode · licence accounting is per-tenant display only
        </p>
      </div>
      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <TenantList tenants={list.data ?? []} canManage={!!me?.can?.["tenant.manage"]} />
        <SelectedTenant canManage={!!me?.can?.["tenant.manage"]} />
      </div>
    </div>
  );
}

/** Re-renders the page when the switcher (or a stale-tenant reset) changes
 * the stored slug, so both panels follow the tenant you are looking at. */
function useStoredSlug(): string | null {
  return useSyncExternalStore(subscribeTenant, getStoredTenant, () => null);
}

function TenantList({ tenants, canManage }: { tenants: TenantDto[]; canManage: boolean }) {
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [deactivate, setDeactivate] = useState<TenantDto | null>(null);
  const stored = useStoredSlug(); // null is fine: falls back to default
  const current = tenants.find((t) => t.slug === stored) ?? tenants.find((t) => t.slug === "default");
  const currentId = current?.id ?? null;

  const create = useMutation({
    mutationFn: createTenant,
    onSuccess: (t) => {
      qc.invalidateQueries({ queryKey: tenantKeys.all });
      setCreating(false);
      setName("");
      setSlug("");
      toast.success(`Tenant ${t.name} created`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => updateTenant(id, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: tenantKeys.all }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl overflow-hidden self-start">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-white/8">
        <h2 className="text-sm font-semibold">Tenants</h2>
        <span className="ml-auto text-xs text-muted-foreground">{tenants.length}</span>
        {canManage && (
          <Button size="sm" variant="ghost" className="h-7 gap-1" onClick={() => setCreating((v) => !v)}>
            <Plus className="h-3.5 w-3.5" /> Add
          </Button>
        )}
      </div>
      {creating && (
        <form
          className="flex flex-col gap-2 p-3 border-b border-white/8"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate({ name, slug });
          }}
        >
          <Input placeholder="Display name (e.g. Acme Hosting)" value={name} onChange={(e) => setName(e.target.value)} required />
          <Input placeholder="slug (acme-hosting)" value={slug} onChange={(e) => setSlug(e.target.value)} required pattern="^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$" />
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={create.isPending}>Create</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setCreating(false)}>Cancel</Button>
          </div>
        </form>
      )}
      <ul>
        {tenants.map((t) => (
          <li key={t.id} className="flex items-center gap-2 border-b border-white/5 px-4 py-2.5 last:border-b-0">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
              onClick={() => setStoredTenant(t.slug)}
            >
              {t.branding.logoUrl ? (
                <img src={t.branding.logoUrl} alt="" className="h-5 w-5 rounded object-contain" />
              ) : (
                <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate text-sm">{t.name}</span>
              {typeof t.hostCount === "number" && (
                <span className="text-xs text-muted-foreground">{t.hostCount} hosts</span>
              )}
              {!t.enabled && <Badge variant="secondary">disabled</Badge>}
              {t.id === currentId && <Check className="h-3.5 w-3.5 text-primary" />}
            </button>
            {canManage && t.slug !== "default" && (
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 text-muted-foreground"
                title={t.enabled ? "Deactivate" : "Reactivate"}
                onClick={() => (t.enabled ? setDeactivate(t) : toggle.mutate({ id: t.id, enabled: true }))}
              >
                {t.enabled ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5 text-emerald-500" />}
              </Button>
            )}
          </li>
        ))}
      </ul>

      <AlertDialog open={!!deactivate} onOpenChange={(o) => !o && setDeactivate(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Deactivate {deactivate?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              The tenant disappears from lists, the switcher, status pages and email branding. Its data is
              never deleted; reactivating restores everything.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deactivate) toggle.mutate({ id: deactivate.id, enabled: false });
                setDeactivate(null);
              }}
            >
              Deactivate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SelectedTenant({ canManage }: { canManage: boolean }) {
  const list = useQuery({ queryKey: tenantKeys.list(), queryFn: fetchTenantList, retry: false });
  const stored = useStoredSlug();
  const tenants = list.data ?? [];
  const tenant = (stored ? tenants.find((t) => t.slug === stored) : undefined) ?? tenants.find((t) => t.slug === "default");
  if (!tenant) return <Skeleton className="h-64 rounded-xl" />;
  return (
    <div className="space-y-4">
      <BrandingPanel tenant={tenant} canManage={canManage} />
      <MembersPanel tenant={tenant} visible={canManage} />
      <UsagePanel tenantId={tenant.id} />
    </div>
  );
}

function BrandingPanel({ tenant, canManage }: { tenant: TenantDto; canManage: boolean }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({
    displayName: tenant.branding.displayName ?? "",
    accentColor: tenant.branding.accentColor ?? "",
    emailFromName: tenant.branding.emailFromName ?? "",
    emailFooter: tenant.branding.emailFooter ?? "",
    statusPageBrand: tenant.branding.statusPageBrand ?? "",
  });
  const fileRef = useRef<HTMLInputElement>(null);
  const prevId = useRef(tenant.id);
  // Editing tenant A then clicking tenant B must show B's brand pack, not stale A fields.
  if (prevId.current !== tenant.id) {
    prevId.current = tenant.id;
    setForm({
      displayName: tenant.branding.displayName ?? "",
      accentColor: tenant.branding.accentColor ?? "",
      emailFromName: tenant.branding.emailFromName ?? "",
      emailFooter: tenant.branding.emailFooter ?? "",
      statusPageBrand: tenant.branding.statusPageBrand ?? "",
    });
  }

  const save = useMutation({
    mutationFn: () => updateTenantBranding(tenant.id, form),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: tenantKeys.all });
      toast.success("Branding saved");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const logo = useMutation({
    mutationFn: (f: File) => uploadTenantLogo(tenant.id, f),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: tenantKeys.all });
      toast.success("Logo uploaded");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const field = (key: keyof typeof form, label: string, placeholder: string) => (
    <div className="space-y-1">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <Input
        className="h-8 text-sm"
        placeholder={placeholder}
        value={form[key]}
        disabled={!canManage}
        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
      />
    </div>
  );

  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Pencil className="h-4 w-4 text-primary" />
        <h2 className="text-sm font-semibold">Branding — {tenant.name}</h2>
        <span className="ml-auto text-xs text-muted-foreground">empty field + save removes it</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {field("displayName", "Display name", "Shown in place of the tenant name")}
        {field("accentColor", "Accent colour", "#3b82f6")}
        {field("emailFromName", "Email From name", "AcmeOps Monitoring")}
        {field("emailFooter", "Email footer", "Acme Ops · help.acme.example")}
        {field("statusPageBrand", "Status page brand line", "Monitoring by Acme Ops")}
      </div>
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) logo.mutate(f);
              e.target.value = "";
            }}
          />
          <Button size="sm" variant="outline" className="gap-1.5" disabled={!canManage || logo.isPending} onClick={() => fileRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" /> Logo
          </Button>
          {tenant.branding.logoUrl && <img src={tenant.branding.logoUrl} alt="tenant logo" className="h-6 w-6 rounded object-contain border border-white/10" />}
        </div>
        {canManage && (
          <Button size="sm" className="ml-auto gap-1.5" disabled={save.isPending} onClick={() => save.mutate()}>
            <Check className="h-3.5 w-3.5" /> {save.isPending ? "Saving…" : "Save branding"}
          </Button>
        )}
      </div>
    </div>
  );
}

const TENANT_ROLES: TenantRole[] = ["admin", "member", "viewer"];

function MembersPanel({ tenant, visible }: { tenant: TenantDto; visible: boolean }) {
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<TenantRole>("member");

  const members = useQuery({
    queryKey: tenantKeys.members(tenant.id),
    queryFn: () => fetchTenantMembers(tenant.id),
    enabled: visible,
    retry: false,
  });
  const upsert = useMutation({
    mutationFn: () => upsertTenantMember(tenant.id, { email, role }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: tenantKeys.members(tenant.id) });
      setEmail("");
      toast.success("Membership saved");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const revoke = useMutation({
    mutationFn: (userId: string) => revokeTenantMember(tenant.id, userId),
    onSuccess: () => qc.invalidateQueries({ queryKey: tenantKeys.members(tenant.id) }),
    onError: (e: Error) => toast.error(e.message),
  });

  if (!visible) return null;
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Users className="h-4 w-4 text-primary" />
        <h2 className="text-sm font-semibold">Members — {tenant.name}</h2>
        <span className="ml-auto text-xs text-muted-foreground">
          global accounts; membership grants access to this tenant only
        </span>
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          upsert.mutate();
        }}
      >
        <Input className="h-8 max-w-64 text-sm" type="email" placeholder="existing-user@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <select className={`${selectCls} h-8 max-w-32 text-sm`} value={role} onChange={(e) => setRole(e.target.value as TenantRole)}>
          {TENANT_ROLES.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
        <Button size="sm" type="submit" disabled={upsert.isPending}>Grant</Button>
      </form>
      <ul className="divide-y divide-white/5">
        {(members.data ?? []).map((m) => (
          <li key={m.userId} className="flex items-center gap-2 py-1.5 text-sm">
            <span className="min-w-0 flex-1 truncate">{m.email}</span>
            <Badge variant="secondary">{m.role}</Badge>
            <Button size="icon" variant="ghost" className="h-7 w-7 text-muted-foreground hover:text-destructive" title="Revoke" onClick={() => revoke.mutate(m.userId)}>
              <X className="h-3.5 w-3.5" />
            </Button>
          </li>
        ))}
        {members.data?.length === 0 && <li className="py-2 text-sm text-muted-foreground">No members yet — this tenant is only reachable by instance admins.</li>}
      </ul>
    </div>
  );
}

function UsagePanel({ tenantId }: { tenantId: string }) {
  const usage = useQuery({
    queryKey: tenantKeys.usage(tenantId),
    queryFn: () => fetchTenantUsage(tenantId),
    retry: false,
  });
  const u = usage.data;
  return (
    <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-4 space-y-3">
      <h2 className="text-sm font-semibold">Usage</h2>
      {usage.isLoading && <Skeleton className="h-10" />}
      {u && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ["Hosts", u.hostCount],
            ["Services", u.serviceCount],
            ["Heartbeats", u.heartbeatCount],
            ["Status pages", u.statusPageCount],
          ].map(([label, count]) => (
            <div key={label as string} className="rounded-lg border border-white/8 bg-white/3 px-3 py-2">
              <p className="text-lg font-semibold tabular-nums">{count}</p>
              <p className="text-xs text-muted-foreground">{label}</p>
            </div>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        The host licence itself stays instance-global: one flat multi-client licence is counted across
        every tenant (see docs/msp.md). These numbers are per-tenant visibility, not enforcement.
      </p>
    </div>
  );
}
