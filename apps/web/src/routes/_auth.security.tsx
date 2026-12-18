import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { registerPasskey, deleteMyPasskey, fetchMyPasskeys, authAdminKeys } from "@/lib/auth-admin-api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { ShieldCheck, Key, Trash2, Plus, User, KeyRound, Lock, Unlock, ShieldAlert, RotateCcw, Fingerprint, Loader2 } from "lucide-react";
import { fetchVaultStatus, lockVault, vaultKeys, fetchMe } from "@/lib/queries";
import { VaultUnlockDialog } from "@/components/vault-unlock-dialog";

export const Route = createFileRoute("/_auth/security")({
  component: SecurityPage,
});

interface ApiKey {
  id: string;
  name: string;
  start: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

function SecurityPage() {
  const { data: session } = authClient.useSession();
  const twoFactorEnabled = !!(session?.user as { twoFactorEnabled?: boolean })?.twoFactorEnabled;

  return (
    <div className="space-y-6 max-w-6xl w-full">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Security & Access</h1>
        <p className="text-muted-foreground text-sm mt-0.5">Manage your profile identity, access credentials, and master server encryption vault</p>
      </div>

      <MfaReminder />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Identity & Access Controls (5 cols) */}
        <div className="lg:col-span-5 space-y-6">
          <ProfileSection user={session?.user ?? null} />
          <ChangePasswordSection />
          <TwoFactorSection enabled={twoFactorEnabled} />
          <PasskeysSection twoFactorEnabled={twoFactorEnabled} />
        </div>

        {/* Right Column: Server Vault & Developer API Keys (7 cols) */}
        <div className="lg:col-span-7 space-y-6">
          <VaultManagementSection />
          <ApiKeysSection />
        </div>
      </div>
    </div>
  );
}

function ProfileSection({ user }: { user: { name?: string; email?: string } | null }) {
  const [name, setName] = useState(user?.name ?? "");
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const { error } = await authClient.updateUser({ name });
      if (error) throw new Error(error.message);
      toast.success("Profile updated");
    } catch (err: unknown) {
      toast.error((err as Error).message ?? "Failed to update profile");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 backdrop-blur-md shadow-xs p-5 space-y-4">
      <div className="flex items-center gap-2 pb-3 border-b border-border/40">
        <User className="h-4 w-4 text-primary" />
        <span className="font-semibold text-sm">Profile Details</span>
      </div>
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Email (contact admin to change)</Label>
          <Input value={user?.email ?? ""} disabled className="h-9 text-sm bg-muted/40" />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Display Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} className="h-9 text-sm" required />
        </div>
        <Button size="sm" type="submit" disabled={loading}>{loading ? "Saving…" : "Update Profile"}</Button>
      </form>
    </div>
  );
}

function ChangePasswordSection() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const { error } = await authClient.changePassword({ currentPassword, newPassword });
      if (error) throw new Error(error.message);
      toast.success("Password changed");
      setCurrentPassword("");
      setNewPassword("");
    } catch (err: unknown) {
      toast.error((err as Error).message ?? "Failed to change password");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 backdrop-blur-md shadow-xs p-5 space-y-4">
      <div className="flex items-center gap-2 pb-3 border-b border-border/40">
        <Key className="h-4 w-4 text-primary" />
        <span className="font-semibold text-sm">Change Password</span>
      </div>
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Current Password</Label>
          <Input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="h-9 text-sm"
            autoComplete="current-password"
            required
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">New Password (min. 8 chars)</Label>
          <Input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="h-9 text-sm"
            autoComplete="new-password"
            minLength={8}
            required
          />
        </div>
        <Button size="sm" type="submit" disabled={loading}>{loading ? "Saving…" : "Change Password"}</Button>
      </form>
    </div>
  );
}

function TwoFactorSection({ enabled }: { enabled: boolean }) {
  const [step, setStep] = useState<"idle" | "setup" | "verify" | "disable">("idle");
  const [qrUri, setQrUri] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [loading, setLoading] = useState(false);

  async function startEnroll() {
    setLoading(true);
    try {
      // Get TOTP URI first (requires password — empty string works if password auth doesn't require re-entry)
      const uriRes = await authClient.twoFactor.getTotpUri({ password: "" });
      if (uriRes.data?.totpURI) {
        setQrUri(uriRes.data.totpURI);
        setStep("setup");
      } else {
        toast.error("Could not get TOTP URI");
      }
    } catch (e: unknown) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function verifyEnroll() {
    setLoading(true);
    try {
      await authClient.twoFactor.verifyTotp({ code: totpCode });
      toast.success("2FA enabled");
      setStep("idle");
      setTotpCode("");
    } catch (e: unknown) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function disable() {
    setLoading(true);
    try {
      await authClient.twoFactor.disable({ password: "" });
      toast.success("2FA disabled");
      setStep("idle");
      setTotpCode("");
    } catch (e: unknown) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 backdrop-blur-md shadow-xs p-5 space-y-4">
      <div className="flex items-center gap-2 pb-3 border-b border-border/40">
        <ShieldCheck className="h-4 w-4 text-primary" />
        <span className="font-semibold text-sm">Two-Factor Authentication</span>
        <Badge variant={enabled ? "default" : "secondary"} className="text-xs ml-auto">
          {enabled ? "Enabled" : "Disabled"}
        </Badge>
      </div>

      {step === "idle" && !enabled && (
        <Button size="sm" onClick={startEnroll} disabled={loading}>
          {loading ? "Loading…" : "Enable 2FA"}
        </Button>
      )}

      {step === "idle" && enabled && (
        <Button size="sm" variant="destructive" onClick={() => setStep("disable")}>
          Disable 2FA
        </Button>
      )}

      {step === "setup" && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Scan this QR code in your authenticator app:</p>
          {qrUri && (
            <img
              src={`https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(qrUri)}`}
              alt="TOTP QR Code"
              className="rounded border"
              width={180}
              height={180}
            />
          )}
          <p className="text-xs text-muted-foreground break-all font-mono">{qrUri}</p>
          <div className="flex gap-2">
            <Input
              placeholder="Enter 6-digit code"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              className="h-8 w-36 text-sm"
              maxLength={6}
            />
            <Button size="sm" onClick={verifyEnroll} disabled={loading || totpCode.length < 6}>
              {loading ? "Enabling…" : "Enable 2FA"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setStep("idle")}>Cancel</Button>
          </div>
        </div>
      )}

      {step === "disable" && (
        <div className="flex gap-2 items-center">
          <Input
            placeholder="Enter 6-digit code to confirm"
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
            className="h-8 w-52 text-sm"
            maxLength={6}
          />
          <Button size="sm" variant="destructive" onClick={disable} disabled={loading || totpCode.length < 6}>
            {loading ? "…" : "Confirm"}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setStep("idle")}>Cancel</Button>
        </div>
      )}
    </div>
  );
}

function ApiKeysSection() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyValue, setNewKeyValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function loadKeys() {
    if (loaded) return;
    setLoading(true);
    try {
      const res = await fetch("/api/v1/api-keys");
      if (!res.ok) throw new Error(await res.text());
      setKeys(await res.json() as ApiKey[]);
      setLoaded(true);
    } catch (e: unknown) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function createKey() {
    if (!newKeyName.trim()) return;
    setLoading(true);
    try {
      const res = await fetch("/api/v1/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newKeyName.trim() }),
      });
      if (!res.ok) throw new Error(await res.text());
      const created = await res.json() as { key: string } & ApiKey;
      setNewKeyValue(created.key);
      setNewKeyName("");
      const listRes = await fetch("/api/v1/api-keys");
      setKeys(await listRes.json() as ApiKey[]);
    } catch (e: unknown) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function deleteKey(id: string) {
    setLoading(true);
    try {
      const res = await fetch(`/api/v1/api-keys/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await res.text());
      setKeys((k) => k.filter((x) => x.id !== id));
      toast.success("API key deleted");
    } catch (e: unknown) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 backdrop-blur-md shadow-xs p-5 space-y-4">
      <div className="flex items-center gap-2 pb-3 border-b border-border/40">
        <Key className="h-4 w-4 text-primary" />
        <span className="font-semibold text-sm">API Keys</span>
        {!loaded && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={loadKeys} disabled={loading}>
            {loading ? "Loading…" : "Load Keys"}
          </Button>
        )}
      </div>

      {newKeyValue && (
        <div className="rounded border bg-muted p-3 text-xs">
          <p className="font-medium mb-1 text-green-700 dark:text-green-400">Copy this key — shown only once:</p>
          <code className="break-all">{newKeyValue}</code>
          <Button size="sm" variant="outline" className="mt-2 h-6 text-xs" onClick={() => { navigator.clipboard.writeText(newKeyValue); toast.success("Copied"); }}>Copy</Button>
        </div>
      )}

      {loaded && (
        <>
          <div className="flex gap-2">
            <Input
              placeholder="Key name…"
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              className="h-8 text-sm"
            />
            <Button size="sm" onClick={createKey} disabled={loading || !newKeyName.trim()}>
              <Plus className="h-3.5 w-3.5 mr-1" /> Create
            </Button>
          </div>

          {keys.length === 0 && <p className="text-xs text-muted-foreground">No API keys</p>}
          <div className="space-y-1">
            {keys.map((k) => (
              <div key={k.id} className="flex items-center gap-2 text-sm">
                <span className="flex-1 font-medium">{k.name}</span>
                <span className="text-xs text-muted-foreground font-mono">{k.start}…</span>
                <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive" onClick={() => deleteKey(k.id)}>
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function VaultManagementSection() {
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const isAdmin = session?.user?.role === "admin";
  const [dialogOpen, setDialogOpen] = useState(false);

  const { data: status, isLoading } = useQuery({
    queryKey: vaultKeys.status,
    queryFn: fetchVaultStatus,
  });

  const isInitialized = status?.isInitialized ?? false;
  const isUnlocked = status?.isUnlocked ?? false;
  const isEnvUnlocked = status?.isEnvUnlocked ?? false;

  async function handleLock() {
    try {
      await lockVault();
      toast.info("Security Vault locked");
      queryClient.invalidateQueries({ queryKey: vaultKeys.status });
    } catch (e: unknown) {
      toast.error((e as Error).message);
    }
  }

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 backdrop-blur-md shadow-xs p-5 space-y-4">
      <div className="flex items-center gap-2 pb-3 border-b border-border/40">
        <KeyRound className="h-4 w-4 text-primary" />
        <span className="font-semibold text-sm">Master Credential Vault</span>
        <div className="ml-auto flex items-center gap-2">
          {isLoading ? (
            <Badge variant="outline" className="text-xs">Checking…</Badge>
          ) : !isInitialized ? (
            <Badge variant="outline" className="text-xs text-blue-500 border-blue-500/20 bg-blue-500/10">
              Not Initialized
            </Badge>
          ) : isUnlocked ? (
            <Badge variant="outline" className="text-xs text-emerald-500 border-emerald-500/20 bg-emerald-500/10 gap-1">
              <ShieldCheck className="h-3 w-3" /> Unlocked
            </Badge>
          ) : (
            <Badge variant="outline" className="text-xs text-amber-500 border-amber-500/20 bg-amber-500/10 gap-1">
              <ShieldAlert className="h-3 w-3" /> Locked
            </Badge>
          )}
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        Envelope encryption for target server SSH credentials. The master passphrase derives an AES-256 KEK in server memory and is never stored in the database — only a salt and a verifier are persisted.
      </p>

      {isUnlocked && (
        <div className="p-3 rounded-lg bg-muted/40 border text-xs space-y-1 text-muted-foreground">
          <div className="flex justify-between">
            <span>Session:</span>
            <span className="font-medium text-emerald-500">
              {isEnvUnlocked ? "Automated Server Unlock (.env)" : "Active In-Memory Session"}
            </span>
          </div>
          {status?.expiresAt && (
            <div className="flex justify-between">
              <span>Auto-locks at:</span>
              <span className="font-mono">{new Date(status.expiresAt).toLocaleTimeString()}</span>
            </div>
          )}
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        {!isUnlocked ? (
          <Button size="sm" className="gap-1.5" onClick={() => setDialogOpen(true)}>
            <Unlock className="h-3.5 w-3.5" />
            {!isInitialized ? "Set Master Passphrase" : "Unlock Vault"}
          </Button>
        ) : (
          <>
            <Button size="sm" variant="destructive" className="gap-1.5" onClick={handleLock}>
              <Lock className="h-3.5 w-3.5" />
              Lock Vault
            </Button>
            {isAdmin && (
              <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setDialogOpen(true)}>
                <RotateCcw className="h-3.5 w-3.5" />
                Manage / Reset Passphrase
              </Button>
            )}
          </>
        )}
      </div>

      <VaultUnlockDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onSuccess={() => queryClient.invalidateQueries({ queryKey: vaultKeys.status })}
      />
    </div>
  );
}

// ── T4-AUTH: enforced-MFA reminder ───────────────────────────────────────────

/**
 * The server stamps `mfaDeadlineAt` at sign-in whenever an org MFA policy
 * applies. Until that deadline the user can still sign in with a password —
 * this banner is the nudge that keeps them from discovering the wall by
 * hitting it. Past the deadline, sign-in itself refuses, so the banner doubles
 * as a countdown while there is still time to comply.
 */
function MfaReminder() {
  const { data: session } = authClient.useSession();
  const twoFactorEnabled = !!(session?.user as { twoFactorEnabled?: boolean })?.twoFactorEnabled;
  const me = useQuery({ queryKey: ["me"], queryFn: fetchMe, staleTime: 60_000 });
  // A passkey satisfies an enforced-MFA deadline too (server-side), so a
  // passkey holding silences the banner.
  const passkeys = useQuery({
    queryKey: authAdminKeys.passkeys,
    queryFn: fetchMyPasskeys,
    enabled: Boolean(me.data?.mfaDeadlineAt) && !twoFactorEnabled,
  });
  const deadline = me.data?.mfaDeadlineAt;
  if (!deadline || twoFactorEnabled || (passkeys.data?.length ?? 0) > 0) return null;

  const daysLeft = Math.ceil((new Date(deadline).getTime() - Date.now()) / 86_400_000);
  return (
    <div className={`rounded-xl border p-4 flex items-start gap-3 ${daysLeft <= 0 ? "border-destructive/40 bg-destructive/10" : "border-amber-500/40 bg-amber-500/10"}`}>
      <ShieldAlert className={`h-5 w-5 mt-0.5 shrink-0 ${daysLeft <= 0 ? "text-destructive" : "text-amber-600"}`} />
      <div className="text-sm">
        <p className="font-medium">
          {daysLeft <= 0
            ? "Your organization requires two-factor authentication and your grace period has ended."
            : `Your organization requires two-factor authentication — ${daysLeft} day${daysLeft === 1 ? "" : "s"} of grace left.`}
        </p>
        <p className="text-muted-foreground text-xs mt-1">
          Add an authenticator app below, or register a passkey — either makes the notice go away. Password-only sign-in stops working once the
          grace period is over.
        </p>
      </div>
    </div>
  );
}

// ── T4-AUTH: passkeys ────────────────────────────────────────────────────────

function PasskeysSection({ twoFactorEnabled }: { twoFactorEnabled: boolean }) {
  const qc = useQueryClient();
  const passkeys = useQuery({ queryKey: authAdminKeys.passkeys, queryFn: fetchMyPasskeys });
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await registerPasskey(name.trim() || "My passkey");
      setName("");
      await qc.invalidateQueries({ queryKey: authAdminKeys.passkeys });
      await qc.invalidateQueries({ queryKey: ["me"] });
      toast.success("Passkey added — you can now sign in without a password");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Passkey registration failed";
      if (!/cancel/i.test(msg)) toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string, label: string) {
    try {
      await deleteMyPasskey(id);
      await qc.invalidateQueries({ queryKey: authAdminKeys.passkeys });
      toast.success(`Removed ${label}`);
    } catch (err) {
      toast.error((err as Error).message ?? "Failed to remove passkey");
    }
  }

  return (
    <div className="rounded-xl border border-border/80 bg-card/80 backdrop-blur-md shadow-xs p-5 space-y-4">
      <div className="flex items-center gap-2 pb-3 border-b border-border/40">
        <Fingerprint className="h-4 w-4 text-primary" />
        <span className="font-semibold text-sm">Passkeys</span>
        <Badge variant="outline" className="ml-auto text-[10px]">free on every plan</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        Hardware keys, phone or laptop biometrics. Phishing-resistant: the signature is bound to this site's address, so a spoofed page cannot reuse
        it{twoFactorEnabled ? " — and it counts as a second factor for org MFA policies" : ""}.
      </p>
      {(passkeys.data?.length ?? 0) > 0 && (
        <ul className="space-y-2">
          {passkeys.data!.map((k) => (
            <li key={k.id} className="flex items-center justify-between gap-2 rounded-lg border border-border/50 px-3 py-2">
              <div className="min-w-0 text-xs">
                <span className="font-medium text-sm">{k.name}</span>
                <p className="text-muted-foreground">
                  added {new Date(k.createdAt).toLocaleDateString()}
                  {k.lastUsedAt ? ` · used ${new Date(k.lastUsedAt).toLocaleDateString()}` : " · never used"}
                </p>
              </div>
              <Button size="sm" variant="ghost" className="text-destructive h-8" onClick={() => void remove(k.id, k.name)} aria-label={`Remove ${k.name}`}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className="flex items-center gap-2">
        <Input className="h-9 text-sm" placeholder="Name this key (e.g. YubiKey 5)" value={name} onChange={(e) => setName(e.target.value)} />
        <Button size="sm" type="submit" disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
          <span className="ml-1">Add</span>
        </Button>
      </form>
      <p className="text-[11px] text-muted-foreground">Keep at least two keys — losing the only one means asking an admin for a password reset.</p>
    </div>
  );
}
