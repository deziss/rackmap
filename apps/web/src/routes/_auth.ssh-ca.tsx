import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { z } from "zod";
import {
  AlertTriangle,
  Copy,
  FlaskConical,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  UserKey,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import {
  addMySshKey,
  createKeyChallenge,
  fetchCaStatus,
  fetchCertificates,
  fetchMySshKeys,
  initCa,
  revokeMySshKey,
  retireCa,
  rotateCa,
  selfTestCa,
  sshCaKeys,
  submitKeyProof,
  updateCaPolicy,
  useSshGovernancePermissions,
  type CaPolicyBody,
  type CertificateDto,
  type ChallengeDto,
  type SshCaDto,
  type UserPublicKeyDto,
} from "@/lib/ssh-governance-api";
import { fetchServers, serverKeys } from "@/lib/queries";
import { CopyButton, CaStatusBadge, Field, Panel, formatDateTime } from "@/components/ssh-governance/governance-bits";
import { MoreActionsMenu } from "@/components/more-actions-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";

export const Route = createFileRoute("/_auth/ssh-ca")({
  validateSearch: z.object({ serverId: z.coerce.number().int().positive().optional() }),
  component: SshCaPage,
});

/** What the CA can be asked to sign with; mirrors the API's `keyType` enum. */
const KEY_TYPES = ["ed25519", "rsa", "ecdsa"] as const;

function SshCaPage() {
  const perms = useSshGovernancePermissions();
  const qc = useQueryClient();
  const { serverId: preselectedServerId } = Route.useSearch();

  const status = useQuery({
    queryKey: sshCaKeys.status,
    queryFn: fetchCaStatus,
    enabled: perms.caRead,
    retry: false,
  });

  const reload = () => qc.invalidateQueries({ queryKey: sshCaKeys.all });

  if (perms.loaded && !perms.caRead) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        You do not have permission to view the SSH certificate authority.
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-6xl w-full">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-primary" /> SSH certificate authority
          </h1>
          <p className="text-muted-foreground text-sm mt-0.5 max-w-3xl">
            Short-lived SSH certificates signed by RackMap. Nothing is installed on the target hosts: each host only
            trusts the CA public key in <span className="font-mono">TrustedUserCAKeys</span>, and RackMap signs a
            certificate for a key you own, bounded by the approval that authorises the access.
          </p>
        </div>
        <Button size="sm" variant="outline" className="gap-2" onClick={() => status.refetch()} disabled={status.isFetching}>
          <RefreshCw className={`h-4 w-4 ${status.isFetching ? "animate-spin" : ""}`} /> Refresh
        </Button>
      </div>

      {status.isLoading && <Skeleton className="h-32 w-full" />}
      {status.error && (
        <div className="px-3.5 py-2.5 rounded-lg bg-red-500/15 border border-red-500/35 text-xs text-red-900 dark:text-red-200 font-medium">
          {(status.error as Error).message}
        </div>
      )}

      {status.data && (
        <>
          <CaStatusCard
            status={status.data}
            canManage={perms.caManage}
            onChanged={reload}
            onSelfTested={reload}
          />
          <TrustedCaKeysCard snippet={status.data.trustedUserCaKeys} publicKey={status.data.active?.publicKey ?? null} />
        </>
      )}

      <MySshKeysSection enabled={perms.myKeys} />

      <CertificateLog enabled={perms.caRead} canSeeAll={perms.caManage} serverIdFilter={preselectedServerId} />
    </div>
  );
}

// ── CA status + lifecycle ───────────────────────────────────────────────────

interface CaStatusLike {
  configured: boolean;
  active: SshCaDto | null;
  retired: SshCaDto[];
  signingEnabledByEnv: boolean;
  sshKeygenAvailable: boolean;
  openSshVersion: string | null;
  signingReady: boolean;
  signingBlockedReason: string | null;
}

function CaStatusCard({
  status,
  canManage,
  onChanged,
  onSelfTested,
}: {
  status: CaStatusLike;
  canManage: boolean;
  onChanged: () => void;
  onSelfTested: () => void;
}) {
  const [initialising, setInitialising] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [retiring, setRetiring] = useState<SshCaDto | null>(null);
  const [policyFor, setPolicyFor] = useState<SshCaDto | null>(null);
  const [selfTest, setSelfTest] = useState<{ ok: boolean; detail: string } | null>(null);

  const runSelfTest = useMutation({
    mutationFn: (id: number) => selfTestCa(id),
    onSuccess: (res) => {
      setSelfTest(res);
      if (res.ok) toast.success("Self-test passed");
      else toast.error("Self-test failed");
      onSelfTested();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const retire = useMutation({
    mutationFn: (id: number) => retireCa(id),
    onSuccess: () => {
      toast.success("CA retired. Certificates already issued stay valid until they expire.");
      setRetiring(null);
      onChanged();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const active = status.active;

  return (
    <Panel
      title="Certificate authority"
      icon={<ShieldCheck className="h-4 w-4 text-primary" />}
      right={
        canManage ? (
          <div className="flex flex-wrap items-center gap-2">
            {!active && (
              <Button size="sm" className="h-7 text-xs gap-1.5" onClick={() => setInitialising(true)}>
                <Plus className="h-3.5 w-3.5" /> Initialise CA
              </Button>
            )}
            {active && (
              <>
                <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => setRotating(true)}>
                  <RotateCcw className="h-3.5 w-3.5" /> Rotate
                </Button>
                <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => setPolicyFor(active)}>
                  <ShieldCheck className="h-3.5 w-3.5" /> Edit policy
                </Button>
                <MoreActionsMenu triggerClassName="h-7 w-7">
                  <DropdownMenuItem
                    disabled={runSelfTest.isPending}
                    onClick={() => runSelfTest.mutate(active.id)}
                  >
                    {runSelfTest.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FlaskConical className="mr-2 h-4 w-4" />}
                    Self-test
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onClick={() => setRetiring(active)}
                  >
                    <Trash2 className="mr-2 h-4 w-4" /> Retire
                  </DropdownMenuItem>
                </MoreActionsMenu>
              </>
            )}
          </div>
        ) : null
      }
      subtitle={
        active
          ? "One active signing key. Rotating creates a new key and keeps the old one so certificates already issued stay explainable."
          : "No active CA key exists yet."
      }
    >
      {selfTest && (
        <div
          className={`rounded-lg border px-3 py-2 text-xs ${
            selfTest.ok
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          <span className="font-semibold">Self-test {selfTest.ok ? "passed" : "failed"}:</span> {selfTest.detail}
        </div>
      )}

      {!status.configured && !active && (
        <p className="text-xs text-muted-foreground">
          Nothing has been created yet. Initialising generates a signing key on this server, encrypts it with the vault
          key, and stores only the ciphertext. It never leaves the container.
        </p>
      )}

      {active && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Field label="Status">
              <span className="flex items-center gap-2">
                <CaStatusBadge status={active.status} />
                {status.signingReady ? (
                  <Badge variant="success" className="text-[10px]">
                    signing ready
                  </Badge>
                ) : (
                  <Badge variant="destructive" className="text-[10px]">
                    cannot sign
                  </Badge>
                )}
              </span>
            </Field>
            <Field label="caId" mono>
              {active.caId}
            </Field>
            <Field label="Key type">
              {active.keyType}
              {active.bitSize ? ` · ${active.bitSize} bit` : ""}
            </Field>
            <Field label="Certificates issued">{active.certificateCount}</Field>
            <Field label="Fingerprint" mono>
              {active.fingerprint}
            </Field>
            <Field label="Default TTL">{active.ttlMinutes} minutes</Field>
            <Field label="Extensions" mono>
              {active.extensions.length ? active.extensions.join(", ") : "—"}
            </Field>
            <Field label="Created">{formatDateTime(active.createdAt)}</Field>
            <Field label="Bind certificate to source IP">{active.requireSourceIp ? "yes" : "no"}</Field>
            <Field label="Require verified key">{active.requireKeyVerification ? "yes" : "no"}</Field>
            <Field label="OpenSSH on this host" mono>
              {status.openSshVersion ?? "unknown"}
            </Field>
            <Field label="Comment">{active.comment || "—"}</Field>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                CA public key (this is what hosts trust)
              </div>
              <CopyButton text={active.publicKey} label="Copy public key" />
            </div>
            <pre className="max-h-24 overflow-auto rounded-lg border border-white/10 bg-black/30 p-2.5 font-mono text-[11px] break-all whitespace-pre-wrap text-foreground">
              {active.publicKey}
            </pre>
          </div>

          {status.retired.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">
                {status.retired.length} retired CA key{status.retired.length === 1 ? "" : "s"} (still trusted by hosts
                that have not been updated)
              </summary>
              <div className="mt-2 space-y-2">
                {status.retired.map((r) => (
                  <div key={r.id} className="rounded-lg border border-white/10 bg-black/20 p-2.5 space-y-1">
                    <div className="flex items-center gap-2">
                      <CaStatusBadge status={r.status} />
                      <span className="font-mono text-[11px]">{r.caId}</span>
                      <span className="text-muted-foreground">retired {formatDateTime(r.retiredAt)}</span>
                    </div>
                    <div className="font-mono text-[11px] break-all text-muted-foreground">{r.fingerprint}</div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10px] break-all text-muted-foreground line-clamp-2">{r.publicKey}</span>
                      <CopyButton text={r.publicKey} label="Copy" />
                    </div>
                    {canManage && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 text-[11px] gap-1 text-muted-foreground"
                        disabled={retire.isPending}
                        onClick={() => runSelfTest.mutate(r.id)}
                      >
                        <FlaskConical className="h-3 w-3" /> Self-test this retired key
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}

      {(status.signingBlockedReason || !status.signingEnabledByEnv || !status.sshKeygenAvailable) && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
          <span>
            <span className="font-semibold">Signing is not possible right now.</span>{" "}
            {status.signingBlockedReason ??
              (status.sshKeygenAvailable
                ? "SSH_CA_ENABLED is false."
                : "ssh-keygen is not installed in this container.")}
          </span>
        </div>
      )}

      <InitCaDialog open={initialising} onOpenChange={setInitialising} onDone={onChanged} />
      <RotateCaDialog open={rotating} onOpenChange={setRotating} current={active} onDone={onChanged} />
      <PolicyDialog ca={policyFor} onOpenChange={(o) => !o && setPolicyFor(null)} onDone={onChanged} />

      <AlertDialog open={!!retiring} onOpenChange={(o) => !retire.isPending && !o && setRetiring(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Retire this CA key?</AlertDialogTitle>
            <AlertDialogDescription>
              RackMap stops signing with {retiring?.caId}. Certificates already issued stay valid on every host that
              still lists this key in TrustedUserCAKeys until they expire, so retire only after updating the hosts — and
              note that no new certificate can be minted until a new CA is created or one is rotated in.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={retire.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                if (retiring) retire.mutate(retiring.id);
              }}
              disabled={retire.isPending}
            >
              {retire.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />} Retire CA key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Panel>
  );
}

function InitCaDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [keyType, setKeyType] = useState<(typeof KEY_TYPES)[number]>("ed25519");
  const [comment, setComment] = useState("rackmap-ca");
  const [ttl, setTtl] = useState("480");

  const mutation = useMutation({
    mutationFn: () =>
      initCa({
        keyType,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(ttl.trim() ? { ttlMinutes: Number(ttl) } : {}),
      }),
    onSuccess: (res) => {
      toast.success(`CA created: ${res.ca.fingerprint}`);
      onOpenChange(false);
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const ttlNum = Number(ttl);
  const invalid = ttl.trim() !== "" && (!Number.isInteger(ttlNum) || ttlNum < 1 || ttlNum > 10_080);

  return (
    <Dialog open={open} onOpenChange={(o) => !mutation.isPending && onOpenChange(o)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Initialise the certificate authority</DialogTitle>
          <DialogDescription>
            Generates a{keyType === "rsa" ? " 3072-bit RSA" : keyType === "ecdsa" ? " NIST P-256 ECDSA" : " Ed25519"}{" "}
            CA key on this server. The private half is encrypted with the vault key before anything is written; the
            vault must be unlocked.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">Key type</Label>
            <Select value={keyType} onValueChange={(v) => setKeyType(v as (typeof KEY_TYPES)[number])}>
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KEY_TYPES.map((k) => (
                  <SelectItem key={k} value={k}>
                    {k}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Comment</Label>
            <Input value={comment} onChange={(e) => setComment(e.target.value)} className="h-8 text-xs font-mono" maxLength={120} />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Default certificate TTL (minutes, 1–10080)</Label>
            <Input value={ttl} onChange={(e) => setTtl(e.target.value)} className="h-8 text-xs font-mono" inputMode="numeric" />
            <p className="text-[11px] text-muted-foreground">
              Each certificate still gets the smaller of this and the expiry of the approval that authorised it.
            </p>
          </div>
          {invalid && <p className="text-[11px] text-destructive">TTL must be a whole number of minutes between 1 and 10080.</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={invalid || mutation.isPending}>
            {mutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            Create CA
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RotateCaDialog({
  open,
  onOpenChange,
  current,
  onDone,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  current: SshCaDto | null;
  onDone: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (open) setConfirming(false);
  }, [open]);

  const mutation = useMutation({
    mutationFn: () => rotateCa({}),
    onSuccess: (res) => {
      toast.success(`Rotated: new key ${res.active.fingerprint}`);
      onOpenChange(false);
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !mutation.isPending && onOpenChange(o)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Rotate the CA signing key</DialogTitle>
          <DialogDescription>
            A new key becomes active and {current?.caId ?? "the current key"} is retired but kept. Hosts must be updated
            to trust the new public key, otherwise new certificates will be refused by those hosts while old ones keep
            working until they expire.
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-start gap-2 text-xs cursor-pointer select-none">
          <input type="checkbox" className="accent-primary mt-0.5" checked={confirming} onChange={(e) => setConfirming(e.target.checked)} />
          <span>
            I will copy the new public key into <span className="font-mono">TrustedUserCAKeys</span> on the hosts. Until
            I do, freshly issued certificates will not authenticate there.
          </span>
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={!confirming || mutation.isPending}>
            {mutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            Rotate now
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PolicyDialog({ ca, onOpenChange, onDone }: { ca: SshCaDto | null; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [ttl, setTtl] = useState("480");
  const [extensions, setExtensions] = useState("permit-pty");
  const [requireSourceIp, setRequireSourceIp] = useState(false);
  const [requireKeyVerification, setRequireKeyVerification] = useState(true);

  useEffect(() => {
    if (!ca) return;
    setTtl(String(ca.ttlMinutes));
    setExtensions(ca.extensions.join(", "));
    setRequireSourceIp(ca.requireSourceIp);
    setRequireKeyVerification(ca.requireKeyVerification);
  }, [ca]);

  const mutation = useMutation({
    mutationFn: () => {
      const body: CaPolicyBody = {
        ttlMinutes: Number(ttl),
        extensions: extensions
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        requireSourceIp,
        requireKeyVerification,
      };
      return updateCaPolicy(ca!.id, body);
    },
    onSuccess: () => {
      toast.success("Signing policy updated");
      onOpenChange(false);
      onDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const ttlNum = Number(ttl);
  const invalid = !Number.isInteger(ttlNum) || ttlNum < 1 || ttlNum > 10_080;

  return (
    <Dialog open={!!ca} onOpenChange={(o) => !mutation.isPending && onOpenChange(o)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Edit signing policy</DialogTitle>
          <DialogDescription>
            Changes what RackMap puts in every new certificate. It does not touch the key, and already-issued
            certificates are unchanged.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">Default TTL (minutes)</Label>
            <Input value={ttl} onChange={(e) => setTtl(e.target.value)} className="h-8 text-xs font-mono" inputMode="numeric" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">Certificate extensions (comma-separated)</Label>
            <Input value={extensions} onChange={(e) => setExtensions(e.target.value)} className="h-8 text-xs font-mono" />
            <p className="text-[11px] text-muted-foreground">
              <span className="font-mono">permit-user-rc</span> is refused by the API: it would let a target host run
              code on the operator's machine.
            </p>
          </div>
          <label className="flex items-center justify-between gap-3 text-xs">
            <span>
              Bind each certificate to the caller&apos;s source IP
              <span className="block text-[11px] text-muted-foreground">
                Adds <span className="font-mono">source-address</span>. Breaks a laptop that roams or sits behind a NAT pool.
              </span>
            </span>
            <Switch checked={requireSourceIp} onCheckedChange={setRequireSourceIp} />
          </label>
          <label className="flex items-center justify-between gap-3 text-xs">
            <span>
              Refuse to sign unverified keys
              <span className="block text-[11px] text-muted-foreground">
                Off means a registered-but-unproven key can be certified. Keep it on unless you know why you are not.
              </span>
            </span>
            <Switch checked={requireKeyVerification} onCheckedChange={setRequireKeyVerification} />
          </label>
          {invalid && <p className="text-[11px] text-destructive">TTL must be a whole number of minutes between 1 and 10080.</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={invalid || mutation.isPending}>
            {mutation.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            Save policy
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Host-side opt-in snippet ────────────────────────────────────────────────

function TrustedCaKeysCard({ snippet, publicKey }: { snippet: string | null; publicKey: string | null }) {
  return (
    <Panel
      title="Host-side opt-in"
      icon={<Copy className="h-4 w-4 text-primary" />}
      right={snippet ? <CopyButton text={snippet} label="Copy snippet" /> : null}
      subtitle="An agentless opt-in: this is the only change a target host makes. It writes one text file and reloads sshd — no software is installed by RackMap on the host."
    >
      {!snippet ? (
        <p className="text-xs text-muted-foreground">
          {publicKey
            ? "Create or restore an active CA to get the snippet."
            : "No CA public key yet. Create one above and the exact sshd_config drop-in appears here."}
        </p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            Put the CA public key at <span className="font-mono">/etc/ssh/rackmap/ca.pub</span> and point{" "}
            <span className="font-mono">TrustedUserCAKeys</span> at it (you can paste the public key inline too). Every
            host that trusts this key accepts certificates RackMap signed, for the principals named in them, until they
            expire.
          </p>
          <pre className="max-h-56 overflow-auto rounded-lg border border-white/10 bg-black/30 p-3 font-mono text-[11px] whitespace-pre text-foreground">
            {snippet}
          </pre>
        </>
      )}
    </Panel>
  );
}

// ── My SSH keys (self-service) ──────────────────────────────────────────────

function MySshKeysSection({ enabled }: { enabled: boolean }) {
  const qc = useQueryClient();
  const [publicKey, setPublicKey] = useState("");
  const [label, setLabel] = useState("");
  const [challenge, setChallenge] = useState<(ChallengeDto & { publicKey: string }) | null>(null);
  const [signature, setSignature] = useState("");
  const [identity, setIdentity] = useState("");
  const [revoking, setRevoking] = useState<UserPublicKeyDto | null>(null);

  const keys = useQuery({
    queryKey: sshCaKeys.myKeys,
    queryFn: fetchMySshKeys,
    enabled,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: sshCaKeys.myKeys });

  const add = useMutation({
    mutationFn: () => addMySshKey({ publicKey: publicKey.trim(), ...(label.trim() ? { label: label.trim() } : {}) }),
    onSuccess: (res) => {
      toast.success(res.key ? `Registered ${res.key.fingerprint}` : "Key registered");
      setPublicKey("");
      setLabel("");
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const askChallenge = useMutation({
    mutationFn: (pk: string) => createKeyChallenge({ publicKey: pk }).then((c) => ({ ...c, publicKey: pk })),
    onSuccess: (res) => {
      setChallenge(res);
      setSignature("");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const prove = useMutation({
    mutationFn: () =>
      submitKeyProof({
        publicKey: challenge!.publicKey,
        signature,
        ...(identity.trim() ? { identity: identity.trim() } : {}),
      }),
    onSuccess: (res) => {
      toast.success(`Key verified: ${res.key.fingerprint}`);
      setChallenge(null);
      setSignature("");
      invalidate();
    },
    onError: (e: Error) => {
      toast.error(e.message);
      invalidate();
    },
  });

  const revoke = useMutation({
    mutationFn: (id: number) => revokeMySshKey(id),
    onSuccess: () => {
      toast.success("Key revoked. Certificates already issued stay valid until they expire.");
      setRevoking(null);
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!enabled) {
    return (
      <Panel title="My SSH keys" icon={<UserKey className="h-4 w-4 text-primary" />}>
        <p className="text-xs text-muted-foreground">
          Registering your own public key needs the <span className="font-mono">sshCredential.manage</span> permission,
          which every role normally has.
        </p>
      </Panel>
    );
  }

  const items = keys.data?.items ?? [];

  return (
    <Panel
      title="My SSH keys"
      icon={<UserKey className="h-4 w-4 text-primary" />}
      subtitle="Your own public keys — RackMap never asks for a private key. A key must be proven before it can be certified: register it, sign a challenge on your own machine, and only then will the CA sign anything."
    >
      {keys.isLoading && <Skeleton className="h-16 w-full" />}
      {keys.error && <p className="text-xs text-destructive">{(keys.error as Error).message}</p>}

      {!keys.isLoading && items.length === 0 && (
        <p className="text-xs text-muted-foreground">
          No keys registered yet. Paste one line from your own <span className="font-mono">~/.ssh/id_ed25519.pub</span>.
        </p>
      )}

      {items.map((k) => (
        <div key={k.id} className="rounded-lg border border-white/10 bg-black/20 p-3 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={k.status === "verified" ? "success" : k.status === "revoked" ? "secondary" : "warning"} className="text-[10px]">
              {k.status === "verified" ? "verified" : k.status === "unverified" ? "awaiting verification" : k.status}
            </Badge>
            <span className="font-mono text-xs">{k.fingerprint}</span>
            {k.label && <span className="text-xs text-muted-foreground">{k.label}</span>}
            <span className="text-[11px] text-muted-foreground">
              {k.certificatesIssued} certificate{k.certificatesIssued === 1 ? "" : "s"}
            </span>
            <span className="text-[11px] text-muted-foreground">added {formatDateTime(k.createdAt)}</span>
            {k.verifiedAt && <span className="text-[11px] text-muted-foreground">verified {formatDateTime(k.verifiedAt)}</span>}
          </div>
          <div className="flex items-start gap-2">
            <pre className="flex-1 min-w-0 max-h-16 overflow-auto rounded border border-white/10 bg-black/30 p-2 font-mono text-[10px] break-all whitespace-pre-wrap text-muted-foreground">
              {k.publicKey}
            </pre>
            <CopyButton text={k.publicKey} label="Copy" />
          </div>
          {k.status !== "verified" && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs gap-1.5"
                disabled={askChallenge.isPending}
                onClick={() => askChallenge.mutate(k.publicKey)}
              >
                {askChallenge.isPending && askChallenge.variables === k.publicKey ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <KeyRound className="h-3.5 w-3.5" />
                )}
                Prove I own this key
              </Button>
              <span className="text-[11px] text-muted-foreground">
                {k.status === "unverified"
                  ? "Until it is verified the CA will refuse to certify it (unless the policy above allows unverified keys)."
                  : k.status}
              </span>
            </div>
          )}
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px] gap-1 text-muted-foreground hover:text-destructive"
              onClick={() => setRevoking(k)}
            >
              <Trash2 className="h-3 w-3" /> Revoke
            </Button>
          </div>

          {challenge?.publicKey === k.publicKey && (
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2">
              <p className="text-xs text-muted-foreground">
                1. Run this on the machine that holds the private key (it signs the challenge; the key material never
                leaves your machine):
              </p>
              <div className="flex items-start gap-2">
                <pre className="flex-1 min-w-0 max-h-28 overflow-auto rounded border border-white/10 bg-black/40 p-2 font-mono text-[10px] break-all whitespace-pre-wrap text-foreground">
                  {challenge.command}
                </pre>
                <CopyButton text={challenge.command} label="Copy command" />
              </div>
              <p className="text-xs text-muted-foreground">
                The message being signed is <span className="font-mono break-all">{challenge.challenge}</span>. It
                expires in {Math.round(challenge.expiresInSeconds / 60)} minutes and is bound to this fingerprint, so a
                signature cannot be reused for another key.
              </p>
              <p className="text-xs text-muted-foreground">2. Paste the whole{" "}
                <span className="font-mono">-----BEGIN SSH SIGNATURE-----</span> block below and submit.</p>
              <Textarea
                value={signature}
                onChange={(e) => setSignature(e.target.value)}
                placeholder="-----BEGIN SSH SIGNATURE-----&#10;…&#10;-----END SSH SIGNATURE-----"
                className="min-h-[92px] font-mono text-[11px]"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={identity}
                  onChange={(e) => setIdentity(e.target.value)}
                  placeholder="identity (defaults to your account email)"
                  className="h-7 w-72 text-xs"
                  maxLength={128}
                />
                <Button size="sm" className="h-7 text-xs gap-1.5" disabled={signature.trim().length < 32 || prove.isPending} onClick={() => prove.mutate()}>
                  {prove.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Submit proof
                </Button>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setChallenge(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      ))}

      <div className="border-t border-white/10 pt-3 space-y-2">
        <Label className="text-xs">Add a public key</Label>
        <Textarea
          value={publicKey}
          onChange={(e) => setPublicKey(e.target.value)}
          placeholder="ssh-ed25519 AAAAC3Nza… you@laptop  (one authorized_keys-format line)"
          className="min-h-[64px] font-mono text-[11px]"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label (optional)" className="h-8 w-56 text-xs" maxLength={80} />
          <Button
            size="sm"
            className="h-8 text-xs gap-1.5"
            disabled={publicKey.trim().length < 10 || add.isPending}
            onClick={() => add.mutate()}
          >
            {add.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Register key
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          The API validates the line with <span className="font-mono">ssh-keygen -lf</span> and refuses anything that is
          not a single authorized_keys-format line — so a pasted private key fails here rather than being stored.
        </p>
      </div>

      <AlertDialog open={!!revoking} onOpenChange={(o) => !revoke.isPending && !o && setRevoking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke {revoking?.fingerprint}?</AlertDialogTitle>
            <AlertDialogDescription>
              The key can no longer be certified. Certificates already minted from it stay valid until they expire —
              revoking a key is not the same as revoking a session, so end any live connection from the SSH terminal.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoke.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                if (revoking) revoke.mutate(revoking.id);
              }}
              disabled={revoke.isPending}
            >
              {revoke.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />} Revoke key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Panel>
  );
}

// ── Issuance log ────────────────────────────────────────────────────────────

function CertificateLog({ enabled, canSeeAll, serverIdFilter }: { enabled: boolean; canSeeAll: boolean; serverIdFilter?: number }) {
  const [serverId, setServerId] = useState<string>(serverIdFilter ? String(serverIdFilter) : "all");
  const [mine, setMine] = useState(!canSeeAll);
  const [includeExpired, setIncludeExpired] = useState(true);
  const [take, setTake] = useState(50);
  const [cursor, setCursor] = useState<number | undefined>(undefined);

  const servers = useQuery({
    queryKey: serverKeys.list({ limit: 100 }),
    queryFn: () => fetchServers({ limit: 100 }),
    enabled,
  });

  const params = useMemo(
    () => ({
      ...(serverId !== "all" ? { serverId: Number(serverId) } : {}),
      mine,
      includeExpired,
      take,
      ...(cursor ? { cursor } : {}),
    }),
    [serverId, mine, includeExpired, take, cursor],
  );

  const certs = useQuery({
    queryKey: sshCaKeys.certificates(params),
    queryFn: () => fetchCertificates(params),
    enabled,
  });

  // A new filter invalidates the page we were on.
  useEffect(() => {
    setCursor(undefined);
  }, [serverId, mine, includeExpired, take]);

  if (!enabled) return null;

  const items: CertificateDto[] = certs.data?.items ?? [];

  return (
    <Panel
      title="Certificate issuance log"
      icon={<KeyRound className="h-4 w-4 text-primary" />}
      subtitle={
        canSeeAll
          ? "Every certificate signed by this CA. As a CA administrator you see the whole fleet."
          : "You see only your own rows: the API scopes this list by your user id unless you hold sshCa.manage, so a filtered view here cannot widen it."
      }
    >
      <div className="flex flex-wrap items-center gap-3">
        <Select value={serverId} onValueChange={setServerId}>
          <SelectTrigger className="h-8 w-56 text-xs">
            <SelectValue placeholder="All servers" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All servers</SelectItem>
            {(servers.data?.items ?? []).map((s) => (
              <SelectItem key={s.id} value={String(s.id)}>
                {s.hostname}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
          <input type="checkbox" className="accent-primary" checked={mine} onChange={(e) => setMine(e.target.checked)} disabled={!canSeeAll} />
          Mine only{canSeeAll ? "" : " (forced)"}
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
          <input type="checkbox" className="accent-primary" checked={includeExpired} onChange={(e) => setIncludeExpired(e.target.checked)} />
          Include expired
        </label>
        <Select value={String(take)} onValueChange={(v) => setTake(Number(v))}>
          <SelectTrigger className="h-8 w-24 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[25, 50, 100, 200].map((n) => (
              <SelectItem key={n} value={String(n)}>
                {n} rows
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => certs.refetch()} disabled={certs.isFetching}>
          <RefreshCw className={`h-3.5 w-3.5 ${certs.isFetching ? "animate-spin" : ""}`} /> Refresh
        </Button>
      </div>

      <div className="rounded-xl border border-white/10 bg-card/60 overflow-hidden -mx-5 -mb-5 border-0 border-t rounded-none">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/8 bg-white/3">
              {["Issued", "Who", "Host", "Principals", "Valid until", "Status", "Authority", "IP"].map((h) => (
                <th key={h} className="px-3 py-2.5 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {certs.isLoading &&
              Array.from({ length: 3 }).map((_, i) => (
                <tr key={i} className="border-b border-white/5">
                  {Array.from({ length: 8 }).map((__, j) => (
                    <td key={j} className="px-3 py-3">
                      <Skeleton className="h-4 w-full" />
                    </td>
                  ))}
                </tr>
              ))}
            {!certs.isLoading && items.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-12 text-center text-muted-foreground text-sm">
                  {certs.isError
                    ? (certs.error as Error).message
                    : "No certificates issued yet. Certificates are minted from the SSH terminal or from a verified key with an approval that covers the host."}
                </td>
              </tr>
            )}
            {items.map((c) => (
              <tr key={c.id} className="border-b border-white/5 last:border-0 hover:bg-white/4 align-top">
                <td className="px-3 py-2.5 text-xs whitespace-nowrap" title={c.createdAt}>
                  {formatDateTime(c.createdAt)}
                </td>
                <td className="px-3 py-2.5 text-xs">
                  {c.userEmail ?? <span className="text-muted-foreground">{c.userId ?? "deleted user"}</span>}
                  <div className="font-mono text-[10px] text-muted-foreground" title={c.keyFingerprint}>
                    {c.keyFingerprint}
                  </div>
                </td>
                <td className="px-3 py-2.5 text-xs">
                  {c.serverId ? (
                    <Link to="/servers/$serverId" params={{ serverId: String(c.serverId) }} className="hover:underline">
                      {c.serverName ?? `server ${c.serverId}`}
                    </Link>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                <td className="px-3 py-2.5 text-xs font-mono">{c.principals.join(", ") || "—"}</td>
                <td className="px-3 py-2.5 text-xs whitespace-nowrap">
                  {formatDateTime(c.validTo)}
                  <div className="text-[10px] text-muted-foreground">
                    {c.ttlMinutes}m · key id <span className="font-mono">{c.keyId}</span>
                  </div>
                </td>
                <td className="px-3 py-2.5">
                  <Badge variant={c.expired ? "secondary" : "success"} className="text-[10px]">
                    {c.status}
                  </Badge>
                </td>
                <td className="px-3 py-2.5 text-xs font-mono" title="Which approval the signature is bound to">
                  {c.authBasis ?? <span className="text-muted-foreground">—</span>}
                </td>
                <td className="px-3 py-2.5 text-xs font-mono text-muted-foreground">{c.ip ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-t border-white/10">
          <div className="text-[11px] text-muted-foreground">
            {certs.data?.nextCursor ? "Older rows are available." : items.length ? "End of this page." : ""}
          </div>
          <div className="flex items-center gap-2">
            {cursor && (
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setCursor(undefined)}>
                Newest page
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              disabled={!certs.data?.nextCursor}
              onClick={() => setCursor(certs.data?.nextCursor ?? undefined)}
            >
              Older
            </Button>
          </div>
        </div>
      </div>
    </Panel>
  );
}
