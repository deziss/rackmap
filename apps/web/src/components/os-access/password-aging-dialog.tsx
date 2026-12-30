import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { ACCESS_GRANT_PRIVILEGED_GROUPS, type OsUserInfo, type PasswordAging, type PasswordAgingInput } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useReturnFocus } from "@/lib/use-return-focus";
import { fetchPasswordAging, osAccessKeys, updatePasswordAging } from "@/lib/os-access-api";
import { useCanSudo } from "./os-access-panels";

const FIELDS = [
  ["maxDays", "Password must be changed every (days)"],
  ["minDays", "Minimum days between changes"],
  ["warnDays", "Warn this many days before"],
  ["inactiveDays", "Disable the account this many days after expiry"],
] as const;
type Form = Record<(typeof FIELDS)[number][0], string> & { expiresOn: string };

const formOf = (a: PasswordAging): Form => ({
  maxDays: a.maxDays?.toString() ?? "",
  minDays: a.minDays?.toString() ?? "",
  warnDays: a.warnDays?.toString() ?? "",
  inactiveDays: a.inactiveDays?.toString() ?? "",
  expiresOn: a.expiresOn ?? "",
});

/** Password expiry and account expiry of one Linux account (chage). */
export function PasswordAgingDialog({ serverId, user, isSshUser, onClose }: { serverId: number; user: OsUserInfo; isSshUser: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const returnFocus = useReturnFocus();
  const username = user.username;
  const canSudo = useCanSudo();
  // A hint only: the API decides on the host which accounts are root-equivalent.
  const readOnly = !canSudo && (user.uid === 0 || user.hasSudo || !!user.groups?.some((g) => (ACCESS_GRANT_PRIVILEGED_GROUPS as readonly string[]).includes(g)));
  const { data, isLoading, error } = useQuery({
    queryKey: osAccessKeys.aging(serverId, username),
    queryFn: () => fetchPasswordAging(serverId, username),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const aging = data?.aging;
  const [form, setForm] = useState<Form | null>(null);
  const [force, setForce] = useState(false);
  useEffect(() => {
    if (aging) setForm(formOf(aging));
  }, [aging]);

  const change: PasswordAgingInput = {};
  if (aging && form) {
    const before = formOf(aging);
    // An emptied limit is switched off, which chage spells -1.
    for (const [key] of FIELDS) if (form[key] !== before[key]) change[key] = form[key] === "" ? -1 : Number(form[key]);
    if (form.expiresOn !== before.expiresOn) change.expiresOn = form.expiresOn;
    if (force) change.forceChange = true;
  }
  const m = useMutation({
    mutationFn: () => updatePasswordAging(serverId, username, change),
    onSuccess: (r) => {
      toast.success(r.message);
      void qc.invalidateQueries({ queryKey: osAccessKeys.aging(serverId, username) });
      onClose();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>Password and account expiry: {username}</DialogTitle>
          <DialogDescription>
            {aging
              ? `Password ${aging.password === "set" ? "is set" : aging.password === "locked" ? "login is locked" : "is empty"}${aging.lastChanged ? `, last changed ${aging.lastChanged}` : ""}${aging.mustChange ? "; must be changed at next login" : ""}.`
              : "Leave a field empty for no limit."}
          </DialogDescription>
        </DialogHeader>
        {isLoading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading" />}
        {error && <p className="text-sm text-destructive" role="alert">{error instanceof Error ? error.message : String(error)}</p>}
        {form && (
          <fieldset disabled={readOnly} className="min-w-0 space-y-3">
            {FIELDS.map(([key, label]) => (
              <div key={key} className="flex items-center justify-between gap-3">
                <Label htmlFor={`aging-${key}`} className="text-xs">{label}</Label>
                <Input id={`aging-${key}`} className="h-8 w-28 font-mono text-xs" inputMode="numeric" maxLength={5} placeholder="no limit" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value.replace(/\D/g, "") })} />
              </div>
            ))}
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="aging-expires" className="text-xs">Account expires on</Label>
              <Input id="aging-expires" type="date" className="h-8 w-40 text-xs" disabled={isSshUser} value={form.expiresOn} onChange={(e) => setForm({ ...form, expiresOn: e.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={force} disabled={isSshUser} onCheckedChange={(v) => setForce(v === true)} /> Require a new password at next login
            </label>
            {isSshUser && <p className="text-xs text-muted-foreground">RackMap logs in with this account, so it cannot be expired from here.</p>}
            {readOnly && <p className="text-xs text-amber-500">This account is root-equivalent. Only administrators can change its expiry.</p>}
          </fieldset>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          {!readOnly && <Button disabled={Object.keys(change).length === 0 || m.isPending} onClick={() => m.mutate()}>Save changes</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
