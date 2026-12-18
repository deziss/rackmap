import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
  Workflow,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  authAdminKeys,
  createIdp,
  createMapping,
  createScimToken,
  deleteIdp,
  deleteMapping,
  fetchApprovals,
  fetchAuthCapabilities,
  fetchAuthPolicy,
  fetchIdps,
  fetchMappings,
  fetchScimTokens,
  previewMapping,
  resolveApproval,
  revokeScimToken,
  testIdp,
  updateIdp,
  updateAuthPolicy,
} from "@/lib/auth-admin-api";
import type { AuthPolicyView, CreateIdpConnectionInput, IdpConnection } from "@inv/shared";

export const Route = createFileRoute("/_auth/authentication")({
  component: AuthenticationPage,
  validateSearch: (search: Record<string, unknown>): { tab?: string } => ({
    tab: typeof search.tab === "string" ? search.tab : undefined,
  }),
});

/**
 * Admin Authentication page (T4-AUTH): licence capabilities, the governance
 * policy row (env-locked fields visibly disabled), OIDC connections with a
 * real discovery probe, group mapping + dry-run preview, the JIT approval
 * queue, and SCIM tokens (reveal-once). Reads always work; writes that would
 * switch a governance feature ON ride the licence gate server-side and the
 * upgrade line surfaces verbatim — the page never re-implements that logic.
 */
function AuthenticationPage() {
  const { tab } = Route.useSearch();
  const caps = useQuery({ queryKey: authAdminKeys.capabilities, queryFn: fetchAuthCapabilities });

  return (
    <div className="space-y-6 max-w-6xl w-full">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2">
            <ShieldCheck className="h-7 w-7 text-primary" /> Authentication
          </h1>
          <p className="text-muted-foreground text-sm mt-0.5">
            Single sign-on, passkeys, MFA enforcement and SCIM provisioning
          </p>
        </div>
        <div className="flex gap-1.5 flex-wrap justify-end">
          {caps.data &&
            (["passkeys", "sso_oidc", "sso_enforced", "jit_provisioning", "group_mapping", "scim", "mfa_enforced"] as const).map(
              (f) => (
                <Badge key={f} variant={caps.data!.licensed[f] ? "default" : "outline"} className="text-[10px]">
                  {f.replace(/_/g, " ")}
                </Badge>
              ),
            )}
        </div>
      </div>

      <Tabs defaultValue={tab ?? "policy"}>
        <TabsList>
          <TabsTrigger value="policy">Policy</TabsTrigger>
          <TabsTrigger value="idps">SSO Connections</TabsTrigger>
          <TabsTrigger value="approvals">Approvals</TabsTrigger>
          <TabsTrigger value="scim">SCIM</TabsTrigger>
        </TabsList>
        <TabsContent value="policy" className="mt-4"><PolicySection capabilities={caps.data} /></TabsContent>
        <TabsContent value="idps" className="mt-4"><IdpSection /></TabsContent>
        <TabsContent value="approvals" className="mt-4"><ApprovalsSection /></TabsContent>
        <TabsContent value="scim" className="mt-4"><ScimSection /></TabsContent>
      </Tabs>
    </div>
  );
}

// ── policy ───────────────────────────────────────────────────────────────────

function PolicySection({ capabilities }: { capabilities?: { licensed: Record<string, boolean> } }) {
  const qc = useQueryClient();
  const policy = useQuery({ queryKey: authAdminKeys.policy, queryFn: fetchAuthPolicy });
  const [draft, setDraft] = useState<Partial<AuthPolicyView> | null>(null);
  const view = draft ?? policy.data;

  const save = useMutation({
    mutationFn: () =>
      updateAuthPolicy({
        ssoEnforced: view!.ssoEnforced,
        ssoDomains: view!.ssoDomains,
        jitEnabled: view!.jitEnabled,
        jitRequireApproval: view!.jitRequireApproval,
        jitAllowedDomains: view!.jitAllowedDomains,
        groupMappingEnabled: view!.groupMappingEnabled,
        scimEnabled: view!.scimEnabled,
        mfaRequired: view!.mfaRequired,
        mfaGraceDays: view!.mfaGraceDays,
      }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: authAdminKeys.policy });
      toast.success("Authentication policy saved");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (policy.isLoading || !view) return <div className="text-sm text-muted-foreground">Loading policy…</div>;
  const locked = new Set(policy.data?.locked ?? []);
  const set = (patch: Partial<AuthPolicyView>) => setDraft({ ...view, ...patch });
  const dirty = draft !== null;

  function Toggle({ field, title, hint, licensedKey }: { field: keyof AuthPolicyView; title: string; hint: string; licensedKey?: string }) {
    return (
      <div className="flex items-start justify-between gap-6 py-3 border-b border-border/40">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-sm">{title}</span>
            {locked.has(field as string) && <Badge variant="outline" className="text-[10px]">pinned by env</Badge>}
            {licensedKey && capabilities && !capabilities.licensed[licensedKey] && (
              <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-500/40">requires higher plan</Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">{hint}</p>
        </div>
        <Switch
          checked={Boolean(view![field])}
          disabled={locked.has(field as string)}
          onCheckedChange={(v) => set({ [field]: v } as Partial<AuthPolicyView>)}
        />
      </div>
    );
  }

  const domainInput = (field: "ssoDomains" | "jitAllowedDomains", label: string) => (
    <div className="py-3 border-b border-border/40">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <Input
        className="mt-1.5 h-9 text-sm"
        value={(view[field] ?? []).join(", ")}
        disabled={locked.has(field)}
        onChange={(e) =>
          set({ [field]: e.target.value.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean).slice(0, 20) } as Partial<AuthPolicyView>)
        }
      />
    </div>
  );

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 p-5 space-y-1">
      <Toggle field="ssoEnforced" title="Enforce SSO (refuse password sign-in)" hint="Password sign-in is refused for the domains listed below. Accounts with a passkey stay exempt; the break-glass account always signs in with its password. Enterprise plans only." licensedKey="sso_enforced" />
      {domainInput("ssoDomains", "SSO-enforced email domains (comma-separated; empty = every domain)")}
      <Toggle field="jitEnabled" title="Just-in-time provisioning" hint="Create a least-privilege account on first SSO login for an unknown identity. Pro plans and above." licensedKey="jit_provisioning" />
      <Toggle field="jitRequireApproval" title="Queue new SSO accounts for approval" hint="JIT-created accounts stay disabled until an admin approves them on the Approvals tab." />
      {domainInput("jitAllowedDomains", "JIT-allowed email domains (empty = any domain the IdP releases)")}
      <Toggle field="groupMappingEnabled" title="IdP group to role mapping" hint="Apply the mapping table (SSO Connections tab) at every SSO sign-in, including demotions when a group is left. Enterprise plans only." licensedKey="group_mapping" />
      <Toggle field="mfaRequired" title="Enforce two-factor authentication" hint="Accounts without 2FA get a grace period, after which password sign-in is refused until they register an authenticator or a passkey. Enterprise plans only." licensedKey="mfa_enforced" />
      <div className="py-3 border-b border-border/40 flex items-center gap-3">
        <Label className="text-xs text-muted-foreground">MFA grace period (days)</Label>
        <Input
          type="number"
          min={0}
          max={90}
          className="w-24 h-9 text-sm"
          value={view.mfaGraceDays}
          disabled={locked.has("mfaGraceDays")}
          onChange={(e) => set({ mfaGraceDays: Math.max(0, Math.min(90, Number(e.target.value) || 0)) })}
        />
        {view.mfaEnabledAt && (
          <span className="text-xs text-muted-foreground">policy active since {new Date(view.mfaEnabledAt).toLocaleDateString()}</span>
        )}
      </div>
      <Toggle field="scimEnabled" title="SCIM 2.0 provisioning server" hint="Expose /scim/v2 for Okta/Entra-style directory sync (tokens on the SCIM tab). Enterprise plans only." licensedKey="scim" />
      {view.breakGlassEmail && (
        <p className="text-xs text-muted-foreground pt-2">
          Break-glass account: <span className="font-mono">{view.breakGlassEmail}</span> (pinned via AUTH_BREAK_GLASS_USER; always exempt from SSO/MFA refusals)
        </p>
      )}
      <div className="flex items-center gap-3 pt-3">
        <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
          {save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
          Save policy
        </Button>
        {dirty && <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>Discard</Button>}
        {policy.data?.updatedBy && (
          <span className="text-xs text-muted-foreground">
            last change by {policy.data.updatedBy}
            {policy.data.updatedAt ? ` · ${new Date(policy.data.updatedAt).toLocaleString()}` : ""}
          </span>
        )}
      </div>
    </div>
  );
}

// ── IdP connections ──────────────────────────────────────────────────────────

function IdpSection() {
  const qc = useQueryClient();
  const idps = useQuery({ queryKey: authAdminKeys.idps, queryFn: fetchIdps });
  const [addOpen, setAddOpen] = useState(false);
  const [mappingFor, setMappingFor] = useState<IdpConnection | null>(null);

  const test = useMutation({
    mutationFn: testIdp,
    onSuccess: (dto) => {
      void qc.invalidateQueries({ queryKey: authAdminKeys.idps });
      if (dto.lastCheckOk) toast.success(`${dto.displayName}: discovery OK`);
      else toast.error(`${dto.displayName}: ${dto.lastCheckNote ?? "discovery failed"}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: deleteIdp,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: authAdminKeys.idps });
      toast.success("Connection removed");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const toggleEnabled = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) => updateIdp(id, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: authAdminKeys.idps }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center gap-4">
        <p className="text-sm text-muted-foreground">OIDC connections shown on the sign-in page. Secrets are write-only (sealed in the vault, never displayed).</p>
        <Button size="sm" onClick={() => setAddOpen(true)}><Plus className="h-4 w-4 mr-1" /> Add connection</Button>
      </div>

      {idps.isLoading && <div className="text-sm text-muted-foreground">Loading…</div>}
      {idps.data?.length === 0 && <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">No SSO connections yet.</div>}

      {idps.data?.map((idp) => (
        <div key={idp.id} className="rounded-xl border border-border/80 bg-card/80 p-4 flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold">{idp.displayName}</span>
              <Badge variant="outline" className="text-[10px]">{idp.providerId}</Badge>
              {!idp.enabled && <Badge variant="outline" className="text-[10px]">disabled</Badge>}
              {idp.hasSecret && <Badge variant="outline" className="text-[10px]">secret sealed</Badge>}
              {idp.lastCheckOk === true && <Badge className="text-[10px]">reachable</Badge>}
              {idp.lastCheckOk === false && <Badge variant="destructive" className="text-[10px]">probe failed</Badge>}
            </div>
            <p className="text-xs font-mono text-muted-foreground truncate">{idp.issuer}</p>
            <p className="text-xs text-muted-foreground">
              client {idp.clientId} · subject claim <span className="font-mono">{idp.subjectClaim}</span> · group claim <span className="font-mono">{idp.groupClaim}</span>
              {idp.lastCheckAt ? ` · checked ${new Date(idp.lastCheckAt).toLocaleString()}` : ""}
            </p>
            {idp.lastCheckNote && idp.lastCheckOk !== true && <p className="text-xs text-destructive">{idp.lastCheckNote}</p>}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <Button size="sm" variant="ghost" onClick={() => setMappingFor(idp)} title="Group mappings">
              <Workflow className="h-4 w-4" />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => test.mutate(idp.id)} disabled={test.isPending} title="Test discovery">
              <RefreshCw className={`h-4 w-4 ${test.isPending && test.variables === idp.id ? "animate-spin" : ""}`} />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => toggleEnabled.mutate({ id: idp.id, enabled: !idp.enabled })}>
              {idp.enabled ? "Disable" : "Enable"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              onClick={() => {
                if (window.confirm(`Remove SSO connection "${idp.displayName}"? Accounts already provisioned keep working with passwords.`)) remove.mutate(idp.id);
              }}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>
      ))}

      <AddIdpDialog open={addOpen} onOpenChange={setAddOpen} onCreated={() => void qc.invalidateQueries({ queryKey: authAdminKeys.idps })} />
      <MappingsDialog idp={mappingFor} onClose={() => setMappingFor(null)} />
    </div>
  );
}

function AddIdpDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (v: boolean) => void; onCreated: () => void }) {
  const empty = { providerId: "keycloak", displayName: "", issuer: "", clientId: "", clientSecret: "" };
  const [form, setForm] = useState(empty);
  const create = useMutation({
    mutationFn: () => {
      const input: CreateIdpConnectionInput = {
        providerId: form.providerId,
        displayName: form.displayName,
        issuer: form.issuer,
        clientId: form.clientId,
        ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
      } as CreateIdpConnectionInput;
      return createIdp(input);
    },
    onSuccess: () => {
      onOpenChange(false);
      setForm(empty);
      onCreated();
      toast.success("SSO connection added — press its refresh icon to verify discovery");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Add OIDC connection</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs">Provider id</Label>
              <Select value={form.providerId} onValueChange={(v) => setForm({ ...form, providerId: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {["keycloak", "entra", "google", "okta", "authelia", "zitadel", "custom"].map((p) => (
                    <SelectItem key={p} value={p}>{p}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Display name</Label>
              <Input className="h-9 text-sm" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="Company SSO" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Issuer URL (https; the discovery document must live under it)</Label>
            <Input className="h-9 text-sm font-mono" value={form.issuer} onChange={(e) => setForm({ ...form, issuer: e.target.value })} placeholder="https://sso.example.com/realms/main" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs">Client id</Label>
              <Input className="h-9 text-sm" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Client secret (write-only)</Label>
              <Input type="password" className="h-9 text-sm" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Redirect URI to register at the IdP:{" "}
            <span className="font-mono">
              {typeof window !== "undefined" ? `${window.location.origin}/api/v1/public/sso/callback` : "/api/v1/public/sso/callback"}
            </span>
          </p>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => create.mutate()} disabled={create.isPending || !form.displayName || !form.issuer || !form.clientId}>
            {create.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}Add
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── group mappings ───────────────────────────────────────────────────────────

function MappingsDialog({ idp, onClose }: { idp: IdpConnection | null; onClose: () => void }) {
  const qc = useQueryClient();
  const mappings = useQuery({
    queryKey: idp ? authAdminKeys.mappings(idp.id) : ["auth-admin", "mappings", "none"],
    queryFn: () => fetchMappings(idp!.id),
    enabled: !!idp,
  });
  const [form, setForm] = useState({ groupValue: "", role: "editor", precedence: "100" });
  const [claims, setClaims] = useState('{ "groups": ["rack-admins"] }');
  const [preview, setPreview] = useState<{ resolvedRole: string; matched: { groupValue: string }[]; note: string | null } | null>(null);

  const create = useMutation({
    mutationFn: () =>
      createMapping({
        idpId: idp!.id,
        groupValue: form.groupValue,
        role: form.role as "viewer" | "editor" | "admin",
        precedence: Number(form.precedence) || 100,
        allowSuperAdmin: form.role === "admin",
        enabled: true,
      }),
    onSuccess: () => {
      setForm({ ...form, groupValue: "" });
      void qc.invalidateQueries({ queryKey: authAdminKeys.mappings(idp!.id) });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: deleteMapping,
    onSuccess: () => void qc.invalidateQueries({ queryKey: authAdminKeys.mappings(idp!.id) }),
    onError: (e: Error) => toast.error(e.message),
  });
  const runPreview = useMutation({
    mutationFn: () => previewMapping({ idpId: idp!.id, claimsJson: claims }),
    onSuccess: setPreview,
    onError: (e: Error) => {
      setPreview(null);
      toast.error(e.message);
    },
  });

  return (
    <Dialog open={!!idp} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Workflow className="h-4 w-4" /> Group mappings — {idp?.displayName}</DialogTitle>
        </DialogHeader>
        <p className="text-xs text-muted-foreground">
          Highest precedence wins; ties pick the more restrictive role; a trailing “:*” matches a subtree. Admin mappings apply only when the row allows super-admin. Takes effect at sign-in while the mapping policy switch is ON.
        </p>
        <div className="space-y-2 max-h-48 overflow-auto">
          {mappings.data?.length === 0 && <p className="text-xs text-muted-foreground py-2">No mappings — mapped users keep the JIT default role.</p>}
          {mappings.data?.map((m) => (
            <div key={m.id} className="flex items-center justify-between gap-2 rounded-md border border-border/50 px-3 py-1.5">
              <span className="text-sm font-mono truncate">{m.groupValue}</span>
              <span className="flex items-center gap-2 text-xs shrink-0">
                <Badge variant="outline">{m.role}</Badge>
                <span className="text-muted-foreground">p{m.precedence}</span>
                {m.allowSuperAdmin && <Badge className="text-[10px]">super</Badge>}
                <Button size="sm" variant="ghost" className="h-6 w-6 p-0 text-destructive" onClick={() => remove.mutate(m.id)}><X className="h-3.5 w-3.5" /></Button>
              </span>
            </div>
          ))}
        </div>
        <div className="flex items-end gap-2">
          <div className="flex-1 space-y-1">
            <Label className="text-xs">IdP group value</Label>
            <Input className="h-8 text-sm font-mono" value={form.groupValue} onChange={(e) => setForm({ ...form, groupValue: e.target.value })} placeholder="ops:infra or rack-admins" />
          </div>
          <div className="space-y-1 w-28">
            <Label className="text-xs">Role</Label>
            <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v })}>
              <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="viewer">viewer</SelectItem>
                <SelectItem value="editor">editor</SelectItem>
                <SelectItem value="admin">admin</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1 w-20">
            <Label className="text-xs">Precedence</Label>
            <Input className="h-8 text-sm" value={form.precedence} onChange={(e) => setForm({ ...form, precedence: e.target.value })} />
          </div>
          <Button size="sm" onClick={() => create.mutate()} disabled={!form.groupValue || create.isPending}>
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        <div className="rounded-lg bg-muted/40 p-3 space-y-2">
          <Label className="text-xs">Preview a claims payload (dry run, no writes)</Label>
          <textarea
            className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs min-h-[64px]"
            value={claims}
            onChange={(e) => setClaims(e.target.value)}
          />
          <div className="flex items-center gap-3">
            <Button size="sm" variant="outline" onClick={() => runPreview.mutate()} disabled={runPreview.isPending}>
              {runPreview.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />}Run preview
            </Button>
            {preview && (
              <span className="text-xs">
                resolves to <Badge>{preview.resolvedRole}</Badge>
                {preview.note ? ` — ${preview.note}` : ` — matched: ${preview.matched.map((m) => m.groupValue).join(", ") || "none"}`}
              </span>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── approvals ────────────────────────────────────────────────────────────────

function ApprovalsSection() {
  const qc = useQueryClient();
  const approvals = useQuery({ queryKey: authAdminKeys.approvals, queryFn: fetchApprovals, refetchInterval: 30_000 });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: "approve" | "reject" }) => resolveApproval(id, decision),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: authAdminKeys.approvals });
      toast.success(`${r.decision === "approve" ? "Approved" : "Rejected"} ${r.email}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        JIT accounts waiting for approval. Until decided, the account exists but is disabled; a rejection blocks later SSO logins for that identity.
      </p>
      {approvals.data?.length === 0 && (
        <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground flex items-center gap-2">
          <UserCheck className="h-4 w-4" /> Nothing waiting.
        </div>
      )}
      {approvals.data?.map((a) => (
        <div key={a.id} className="rounded-xl border border-border/80 bg-card/80 p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="font-medium text-sm flex items-center gap-2"><KeyRound className="h-4 w-4 text-primary" /> {a.email}</div>
            <p className="text-xs text-muted-foreground mt-0.5">{a.name} · via {a.idpName} · requested {new Date(a.createdAt).toLocaleString()}</p>
          </div>
          <div className="flex gap-2 shrink-0">
            <Button size="sm" onClick={() => decide.mutate({ id: a.id, decision: "approve" })}>Approve</Button>
            <Button size="sm" variant="outline" className="text-destructive" onClick={() => decide.mutate({ id: a.id, decision: "reject" })}>Reject</Button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── SCIM ─────────────────────────────────────────────────────────────────────

function ScimSection() {
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: authAdminKeys.scimTokens, queryFn: fetchScimTokens });
  const [name, setName] = useState("");
  const [reveal, setReveal] = useState<{ name: string; token: string } | null>(null);

  const create = useMutation({
    mutationFn: () => createScimToken({ name }),
    onSuccess: (t) => {
      setName("");
      setReveal({ name: t.name, token: t.token });
      void qc.invalidateQueries({ queryKey: authAdminKeys.scimTokens });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const revoke = useMutation({
    mutationFn: revokeScimToken,
    onSuccess: () => void qc.invalidateQueries({ queryKey: authAdminKeys.scimTokens }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Bearer tokens for the SCIM 2.0 endpoint <span className="font-mono">/scim/v2</span> (Users + derived role Groups). Shown exactly once; only a hash is stored. Deprovisioning via SCIM is soft — nothing is deleted.
      </p>
      <div className="flex gap-2">
        <Input className="h-9 text-sm max-w-xs" placeholder="Token name (e.g. Okta sync)" value={name} onChange={(e) => setName(e.target.value)} />
        <Button size="sm" onClick={() => create.mutate()} disabled={!name.trim() || create.isPending}>
          {create.isPending && <Loader2 className="h-4 w-4 animate-spin mr-1" />}Mint token
        </Button>
      </div>

      {reveal && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 space-y-2">
          <p className="text-sm font-medium">Copy “{reveal.name}” now — it will never be shown again.</p>
          <code className="block break-all rounded bg-background/60 border border-border p-2 text-xs font-mono">{reveal.token}</code>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(reveal.token).then(() => toast.success("Copied"))}>Copy</Button>
            <Button size="sm" variant="ghost" onClick={() => setReveal(null)}>Done</Button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        {tokens.data?.length === 0 && <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">No SCIM tokens.</div>}
        {tokens.data?.map((t) => (
          <div key={t.id} className="rounded-xl border border-border/80 bg-card/80 p-3 flex items-center justify-between">
            <div className="text-sm">
              <span className="font-medium">{t.name}</span>
              <span className="ml-2 font-mono text-xs text-muted-foreground">{t.display}…</span>
              {t.revokedAt && <Badge variant="destructive" className="ml-2 text-[10px]">revoked</Badge>}
              {!t.revokedAt && t.expiresAt && new Date(t.expiresAt) < new Date() && <Badge variant="outline" className="ml-2 text-[10px]">expired</Badge>}
            </div>
            <div className="flex items-center gap-3">
              <span className="text-xs text-muted-foreground">
                {t.lastUsedAt ? `used ${new Date(t.lastUsedAt).toLocaleString()}` : "never used"}
              </span>
              {!t.revokedAt && (
                <Button size="sm" variant="ghost" className="text-destructive" onClick={() => revoke.mutate(t.id)}>Revoke</Button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
