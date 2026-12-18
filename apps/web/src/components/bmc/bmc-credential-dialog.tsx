import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { BMC_PROVIDERS, type BmcCredentialCreateInput, type BmcCredentialDto, type BmcProvider } from "@inv/shared";
import { Loader2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { createBmcCredential, updateBmcCredential } from "@/lib/bmc-api";

/**
 * Create / edit a BMC credential.
 *
 * The password is write-only, and not only by convention: the API has no endpoint
 * that returns a stored BMC secret, so this dialog cannot prefill one and there is
 * nothing for it to reveal later. When editing, the field starts empty and blank
 * means "unchanged" (the PATCH convention is undefined = unchanged, null = clear),
 * with an explicit button for clearing so the operator never has to guess which an
 * empty box means.
 *
 * `tlsMode` and `redfishSystemId` are Redfish-only; the server nulls them for an
 * IPMI credential, so they are hidden there rather than silently ignored.
 */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Present when editing. */
  credential?: BmcCredentialDto | null;
  onSaved?: () => void;
}

export function BmcCredentialDialog({ open, onOpenChange, credential, onSaved }: Props) {
  const editing = !!credential;
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<BmcProvider>("redfish");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [port, setPort] = useState("0");
  const [tlsMode, setTlsMode] = useState<"secure" | "insecure">("secure");
  const [systemId, setSystemId] = useState("");
  const [clearPassword, setClearPassword] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(credential?.name ?? "");
    setProvider(credential?.provider ?? "redfish");
    setUsername(credential?.username ?? "");
    setPort(String(credential?.port ?? 0));
    setTlsMode(credential?.tlsMode === "insecure" ? "insecure" : "secure");
    setSystemId(credential?.redfishSystemId ?? "");
    // Never seeded from the stored credential, because there is nothing to seed from.
    setPassword("");
    setClearPassword(false);
  }, [open, credential]);

  const save = useMutation({
    mutationFn: () => {
      const body: BmcCredentialCreateInput = {
        name: name.trim(),
        provider,
        username: username.trim(),
        port: Number(port) || 0,
        // undefined (unchanged) vs null (cleared) vs string (re-encrypt): three
        // different intents, so they are built explicitly rather than passed through.
        ...(password ? { password } : clearPassword ? { password: null } : {}),
        ...(provider === "redfish" ? { tlsMode, redfishSystemId: systemId.trim() || null } : {}),
      };
      return editing ? updateBmcCredential(credential!.id, body) : createBmcCredential(body);
    },
    onSuccess: () => {
      toast.success(editing ? "Credential updated" : "Credential created");
      setPassword("");
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => toast.error(e.message, { duration: 9_000 }),
  });

  const ipmiTooLong = provider === "ipmi" && new TextEncoder().encode(password).length > 20;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-base">{editing ? "Edit BMC credential" : "New BMC credential"}</DialogTitle>
          <DialogDescription className="text-xs">
            A login for a baseboard management controller. Anything using it can power-cycle every server it is attached
            to, so it is stored encrypted and is never displayed again after you save it.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bmc-cred-name" className="text-xs">
                Name
              </Label>
              <Input id="bmc-cred-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="dc1-ipmi-operator" className="h-8 text-xs" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Interface</Label>
              <Select value={provider} onValueChange={(v) => setProvider(v as BmcProvider)} disabled={editing && (credential?.serverCount ?? 0) > 0}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BMC_PROVIDERS.map((p) => (
                    <SelectItem key={p} value={p} className="text-xs">
                      {p === "redfish" ? "Redfish (HTTPS)" : "IPMI (lanplus / udp 623)"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {editing && (credential?.serverCount ?? 0) > 0 && (
                <p className="text-[10px] text-muted-foreground">
                  Detach the {credential?.serverCount} server(s) using it before switching interface.
                </p>
              )}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bmc-cred-user" className="text-xs">
                Username
              </Label>
              <Input id="bmc-cred-user" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Administrator" className="h-8 text-xs" autoComplete="off" />
              {provider === "ipmi" && (
                <p className="text-[10px] text-muted-foreground">
                  Passed to ipmitool as a single argument, so it may not begin with a dash and may only use letters,
                  digits, . _ - @.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bmc-cred-port" className="text-xs">
                Port (0 = default)
              </Label>
              <Input id="bmc-cred-port" type="number" value={port} onChange={(e) => setPort(e.target.value)} className="h-8 text-xs" min={0} max={65535} />
              <p className="text-[10px] text-muted-foreground">443 for Redfish, 623 for IPMI.</p>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bmc-cred-pass" className="text-xs">
              Password
            </Label>
            <Input
              id="bmc-cred-pass"
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setClearPassword(false);
              }}
              placeholder={editing ? (credential?.hasPassword ? "Set — leave blank to keep" : "Not set") : "BMC login password"}
              className="h-8 text-xs"
              autoComplete="new-password"
            />
            {editing ? (
              <div className="flex items-center gap-3">
                <p className="text-[10px] text-muted-foreground">
                  {clearPassword
                    ? "Saving will DELETE the stored password."
                    : password
                      ? "Saving will replace the stored password."
                      : "Blank keeps the stored password. It cannot be shown again — only replaced."}
                </p>
                {credential?.hasPassword && !clearPassword && (
                  <button type="button" className="text-[10px] text-red-400 underline" onClick={() => setClearPassword(true)}>
                    clear it
                  </button>
                )}
                {clearPassword && (
                  <button type="button" className="text-[10px] text-muted-foreground underline" onClick={() => setClearPassword(false)}>
                    keep it
                  </button>
                )}
              </div>
            ) : (
              <p className="text-[10px] text-muted-foreground">Encrypted at rest. There is no reveal; replace it if lost.</p>
            )}
            {ipmiTooLong && (
              <p className="flex items-start gap-1 text-[10px] text-red-400">
                <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" /> IPMI v2 passwords are capped at 20 bytes; a longer one
                is refused when the command is built. Shorten it here rather than discover it during an incident.
              </p>
            )}
          </div>

          {provider === "redfish" && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label className="text-xs">TLS verification</Label>
                  <Select value={tlsMode} onValueChange={(v) => setTlsMode(v as "secure" | "insecure")}>
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="secure" className="text-xs">
                        Verify certificate (default)
                      </SelectItem>
                      <SelectItem value="insecure" className="text-xs">
                        Do not verify (insecure)
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="bmc-cred-sys" className="text-xs">
                    Redfish system id (optional)
                  </Label>
                  <Input id="bmc-cred-sys" value={systemId} onChange={(e) => setSystemId(e.target.value)} placeholder="System.Embedded.1" className="h-8 text-xs" />
                </div>
              </div>
              {tlsMode === "insecure" && (
                <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    Turning verification off means trusting whatever answers that address, including a machine that
                    hijacked the route — and this connection carries the BMC login, i.e. chassis control. Import the
                    BMC&apos;s CA into the API container instead where you can. This choice is audited.
                  </span>
                </div>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" className="text-xs" onClick={() => onOpenChange(false)} disabled={save.isPending}>
            Cancel
          </Button>
          <Button size="sm" className="text-xs gap-1.5" onClick={() => save.mutate()} disabled={save.isPending || !name.trim() || !username.trim()}>
            {save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editing ? "Save changes" : "Create credential"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
