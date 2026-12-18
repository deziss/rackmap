import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BmcCredentialDto } from "@inv/shared";
import { KeyRound, Loader2, Pencil, Plus, RefreshCw, ServerCog, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { bmcKeys, deleteBmcCredential, fetchBmcCredentials } from "@/lib/bmc-api";
import { BmcCredentialDialog } from "./bmc-credential-dialog";

/**
 * Settings → BMC credentials. Admin only (the route is `bmc:manage`).
 *
 * The list deliberately has no reveal, copy or "show" affordance of any kind. The
 * API cannot return a stored BMC password, so a control implying one would be a
 * lie; a lost password is replaced, not recovered, and the row says so. The
 * `used by` count is what makes deletion safe to reason about — deleting a
 * credential in use is refused with 400, and the number tells you which servers to
 * detach first.
 */
export function BmcCredentialsSection() {
  const qc = useQueryClient();
  const { data, isLoading, isFetching, refetch, error } = useQuery({
    queryKey: bmcKeys.credentials,
    queryFn: () => fetchBmcCredentials(),
  });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<BmcCredentialDto | null>(null);
  const [deleting, setDeleting] = useState<BmcCredentialDto | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: bmcKeys.credentials });

  const remove = useMutation({
    mutationFn: (id: number) => deleteBmcCredential(id),
    onSuccess: () => {
      toast.success("Credential deleted");
      setDeleting(null);
      invalidate();
    },
    // The 400 message names how many servers still point at it; surfacing it
    // verbatim is better than a generic "failed", because the operator's next
    // action is to go detach those servers.
    onError: (e: Error) => toast.error(e.message || "Could not delete the credential", { duration: 9_000 }),
  });

  const items = data?.items ?? [];

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-lg flex items-center gap-2">
            <ServerCog className="h-5 w-5 text-orange-400" /> BMC credentials
          </CardTitle>
          <CardDescription>
            Logins for baseboard management controllers, used for out-of-band power and health. Encrypted at rest, never
            displayed after saving. On the server page, open the Out-of-band tab to attach one.
          </CardDescription>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button size="sm" variant="outline" onClick={() => refetch()} disabled={isFetching} title="Refresh">
            <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setEditing(null);
              setDialogOpen(true);
            }}
          >
            <Plus className="h-4 w-4" /> Add credential
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-start gap-2 rounded-lg border border-white/10 bg-white/3 px-3.5 py-2.5 text-[11px] text-muted-foreground">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            There is no way to read a stored BMC password back out of RackMap — by design. If one is lost, generate a new
            one on the BMC and replace it here. Every use of these logins is in the audit log.
          </span>
        </div>

        <div className="rounded-lg border border-white/10 overflow-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/8 bg-white/3 text-left text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                <th className="px-3 py-2.5">Name</th>
                <th className="px-3 py-2.5">Interface</th>
                <th className="px-3 py-2.5">Username</th>
                <th className="px-3 py-2.5">Password</th>
                <th className="px-3 py-2.5">TLS</th>
                <th className="px-3 py-2.5">Used by</th>
                <th className="px-3 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-muted-foreground">
                    <Loader2 className="inline h-4 w-4 animate-spin" />
                  </td>
                </tr>
              )}
              {error && (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-destructive text-xs">
                    {(error as Error).message}
                  </td>
                </tr>
              )}
              {!isLoading && !error && items.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-muted-foreground text-xs">
                    No BMC credentials yet. Add one, then attach it to a server in that server&apos;s Out-of-band tab.
                  </td>
                </tr>
              )}
              {items.map((c) => (
                <tr key={c.id} className="border-b border-white/5 last:border-0">
                  <td className="px-3 py-2.5 text-xs font-medium">{c.name}</td>
                  <td className="px-3 py-2.5 text-xs">
                    {c.provider}
                    {c.port ? <span className="text-muted-foreground"> :{c.port}</span> : null}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">{c.username}</td>
                  <td className="px-3 py-2.5">
                    <Badge variant={c.hasPassword ? "success" : "secondary"} className="text-[10px]">
                      {c.hasPassword ? "stored" : "not set"}
                    </Badge>
                  </td>
                  <td className="px-3 py-2.5 text-xs">
                    {c.provider !== "redfish" ? (
                      <span className="text-muted-foreground">n/a</span>
                    ) : c.tlsMode === "insecure" ? (
                      <span className="flex items-center gap-1 text-red-400">
                        <ShieldAlert className="h-3 w-3" /> disabled
                      </span>
                    ) : (
                      <span className="text-emerald-400">verified</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">
                    {c.serverCount} server{c.serverCount === 1 ? "" : "s"}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex justify-end gap-1">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        title="Edit"
                        onClick={() => {
                          setEditing(c);
                          setDialogOpen(true);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7 text-red-400"
                        title={c.serverCount > 0 ? "Detach the servers using it first" : "Delete"}
                        onClick={() => setDeleting(c)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>

      <BmcCredentialDialog open={dialogOpen} onOpenChange={setDialogOpen} credential={editing} onSaved={invalidate} />

      <AlertDialog open={deleting !== null} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">Delete &ldquo;{deleting?.name}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              {deleting && deleting.serverCount > 0 ? (
                <>
                  {deleting.serverCount} server(s) still use this credential, so the server will refuse the delete.
                  Detach them in their Out-of-band tabs first.
                </>
              ) : (
                "No server uses this credential. This cannot be undone, and the stored password is not recoverable."
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600/80 text-xs text-white hover:bg-red-600"
              onClick={(e) => {
                e.preventDefault();
                if (deleting) remove.mutate(deleting.id);
              }}
            >
              {remove.isPending ? "Deleting…" : "Delete credential"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
