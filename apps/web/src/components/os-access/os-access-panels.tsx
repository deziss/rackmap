import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Loader2, Pencil, Plus, RefreshCw, ScanSearch, ShieldCheck, Trash2, X } from "lucide-react";
import type { OsGroupInfo, PermissionFindingKind } from "@inv/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fetchMe, systemKeys } from "@/lib/queries";
import {
  auditPermissions,
  checkHostAccess,
  createOsGroup,
  deleteOsGroup,
  fetchLoginPolicy,
  fetchOsGroups,
  osAccessKeys,
  updateOsGroup,
} from "@/lib/os-access-api";
import { useReturnFocus } from "@/lib/use-return-focus";

/** The Groups, Login policy and Permission checks views of a server's OS Users tab. */

export type OsAccessView = "accounts" | "groups" | "policy" | "checks";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useCanSudo(): boolean {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  return !!(me?.can as Record<string, boolean> | undefined)?.["server.sudo"];
}

export function OsAccessNav({ view, onChange }: { view: OsAccessView; onChange: (v: OsAccessView) => void }) {
  const canSudo = useCanSudo();
  const items: Array<[OsAccessView, string]> = [["accounts", "Accounts"], ["groups", "Groups"], ["policy", "Login policy"]];
  if (canSudo) items.push(["checks", "Permission checks"]);
  return (
    <div className="flex flex-wrap gap-1" role="group" aria-label="OS access views">
      {items.map(([key, label]) => (
        <Button key={key} size="sm" variant={view === key ? "secondary" : "ghost"} className="h-8 text-xs" aria-pressed={view === key} onClick={() => onChange(key)}>
          {label}
        </Button>
      ))}
    </div>
  );
}

export function OsAccessPanel({ view, serverId, currentSshUser }: { view: Exclude<OsAccessView, "accounts">; serverId: number; currentSshUser?: string }) {
  if (view === "groups") return <GroupsPanel serverId={serverId} currentSshUser={currentSshUser} />;
  if (view === "policy") return <PolicyPanel serverId={serverId} />;
  return (
    <div className="space-y-4">
      <AccessCheckCard serverId={serverId} />
      <AuditCard serverId={serverId} />
    </div>
  );
}

function Status({ loading, error, children }: { loading: boolean; error: unknown; children: ReactNode }) {
  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Reading from the server…
      </div>
    );
  }
  if (error) {
    return (
      <p className="flex items-center gap-2 p-4 text-xs text-destructive" role="alert">
        <AlertTriangle className="h-4 w-4 shrink-0" /> {errorText(error)}
      </p>
    );
  }
  return <>{children}</>;
}

/* --------------------------------------------------------------- groups */

function GroupsPanel({ serverId, currentSshUser }: { serverId: number; currentSshUser?: string }) {
  const canSudo = useCanSudo();
  const [filter, setFilter] = useState("");
  const [showSystem, setShowSystem] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<OsGroupInfo | null>(null);
  const [deleting, setDeleting] = useState<OsGroupInfo | null>(null);
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: osAccessKeys.groups(serverId),
    queryFn: () => fetchOsGroups(serverId),
    retry: false,
  });
  const f = filter.trim().toLowerCase();
  const groups = (data?.groups ?? []).filter(
    (g) =>
      // Privileged groups are system groups, but they are the ones worth reviewing.
      (showSystem || !g.isSystemGroup || g.privileged || f !== "") &&
      (!f || g.name.toLowerCase().includes(f) || [...g.members, ...g.primaryMembers].some((m) => m.toLowerCase().includes(f))),
  );

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 p-4 pb-2">
        <CardTitle className="text-sm font-semibold">Groups</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Input className="h-8 w-56 text-xs" placeholder="Filter by group or member…" aria-label="Filter groups" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <label className="flex items-center gap-1.5 text-xs">
            <Checkbox checked={showSystem} onCheckedChange={(v) => setShowSystem(v === true)} /> System groups
          </label>
          <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => void refetch()} disabled={isFetching}>
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </Button>
          <Button size="sm" className="h-8 text-xs" onClick={() => setCreating(true)}>
            <Plus className="h-3.5 w-3.5" /> Add group
          </Button>
        </div>
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        <Status loading={isLoading} error={error}>
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b bg-muted/40 text-left text-[10px] text-muted-foreground">
                <th className="px-3 py-2.5 font-medium">Group</th>
                <th className="px-3 py-2.5 font-medium">GID</th>
                <th className="px-3 py-2.5 font-medium">Members</th>
                <th className="px-3 py-2.5 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/30 font-mono text-[11px]">
              {groups.length === 0 && (
                <tr><td colSpan={4} className="py-8 text-center font-sans text-muted-foreground">No groups match.</td></tr>
              )}
              {groups.map((g) => {
                const locked = g.privileged && !canSudo;
                return (
                  <tr key={`${g.name}:${g.gid}`} className="hover:bg-muted/30">
                    <td className="px-3 py-2.5">
                      <span className="font-semibold">{g.name}</span>
                      {g.privileged && <Badge variant="outline" className="ml-2 border-amber-500/30 text-[9px] text-amber-500">Root-equivalent</Badge>}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground">{g.gid}</td>
                    <td className="px-3 py-2.5 text-muted-foreground">
                      {[...g.primaryMembers.map((m) => `${m} (primary)`), ...g.members].join(", ") || "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <Button size="sm" variant="outline" className="mr-1.5 h-7 px-2 text-[11px]" disabled={locked} title={locked ? "Needs an administrator" : "Edit group"} onClick={() => setEditing(g)}>
                        <Pencil className="h-3 w-3" /> Edit
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 px-2 text-destructive hover:text-destructive" disabled={locked} aria-label={`Delete group ${g.name}`} onClick={() => setDeleting(g)}>
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Status>
      </CardContent>
      {creating && <CreateGroupDialog serverId={serverId} onClose={() => setCreating(false)} />}
      {editing && <EditGroupDialog serverId={serverId} group={editing} currentSshUser={currentSshUser} onClose={() => setEditing(null)} />}
      {deleting && <DeleteGroupDialog serverId={serverId} group={deleting} onClose={() => setDeleting(null)} />}
    </Card>
  );
}

/** Run a group change, report it, refresh groups and accounts, close. */
function useGroupMutation(serverId: number, run: () => Promise<{ message: string }>, onClose: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (r) => {
      toast.success(r.message);
      void qc.invalidateQueries({ queryKey: osAccessKeys.groups(serverId) });
      void qc.invalidateQueries({ queryKey: ["servers", serverId, "os-users"] });
      onClose();
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

function CreateGroupDialog({ serverId, onClose }: { serverId: number; onClose: () => void }) {
  const returnFocus = useReturnFocus();
  const [name, setName] = useState("");
  const [gid, setGid] = useState("");
  const [system, setSystem] = useState(false);
  const m = useGroupMutation(serverId, () => createOsGroup(serverId, { name: name.trim(), isSystemGroup: system, ...(gid ? { gid: Number(gid) } : {}) }), onClose);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>Add group</DialogTitle>
          <DialogDescription>Creates a local group on the server.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="grp-name">Name</Label>
            <Input id="grp-name" className="font-mono" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </div>
          <div className="space-y-1">
            <Label htmlFor="grp-gid">GID (optional)</Label>
            <Input id="grp-gid" className="font-mono" inputMode="numeric" value={gid} onChange={(e) => setGid(e.target.value.replace(/\D/g, ""))} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={system} onCheckedChange={(v) => setSystem(v === true)} /> System group
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!name.trim() || m.isPending} onClick={() => m.mutate()}>Add group</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditGroupDialog({ serverId, group, currentSshUser, onClose }: { serverId: number; group: OsGroupInfo; currentSshUser?: string; onClose: () => void }) {
  const returnFocus = useReturnFocus();
  const [name, setName] = useState(group.name);
  const [members, setMembers] = useState(group.members);
  const [adding, setAdding] = useState("");
  const addMembers = members.filter((m) => !group.members.includes(m));
  const removeMembers = group.members.filter((m) => !members.includes(m));
  const renamed = name.trim() !== "" && name.trim() !== group.name;
  const m = useGroupMutation(
    serverId,
    () => updateOsGroup(serverId, group.name, { addMembers, removeMembers, ...(renamed ? { newName: name.trim() } : {}) }),
    onClose,
  );
  function add() {
    const names = adding.split(/[\s,]+/).filter(Boolean);
    setMembers((cur) => [...new Set([...cur, ...names])]);
    setAdding("");
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>Edit group {group.name}</DialogTitle>
          <DialogDescription>
            {group.privileged ? "Members of this group are root-equivalent on this server." : "Members get the group's access at their next login."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="grp-rename">Name</Label>
            <Input id="grp-rename" className="font-mono" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="grp-add">Members</Label>
            <div className="flex flex-wrap gap-1.5">
              {members.length === 0 && <span className="text-xs text-muted-foreground">No supplementary members.</span>}
              {members.map((u) => (
                <Badge key={u} variant="secondary" className="gap-1 font-mono">
                  {u}
                  {u !== currentSshUser && (
                    <button type="button" aria-label={`Remove ${u}`} onClick={() => setMembers(members.filter((x) => x !== u))}>
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </Badge>
              ))}
            </div>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <Input id="grp-add" className="h-8 font-mono text-xs" placeholder="username" value={adding} onChange={(e) => setAdding(e.target.value)} />
              <Button type="submit" size="sm" variant="outline" disabled={!adding.trim()}>Add</Button>
            </form>
            {group.primaryMembers.length > 0 && (
              <p className="text-xs text-muted-foreground">Primary group of {group.primaryMembers.join(", ")}; those accounts always belong to it.</p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={m.isPending || !(renamed || addMembers.length || removeMembers.length)} onClick={() => m.mutate()}>Save changes</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteGroupDialog({ serverId, group, onClose }: { serverId: number; group: OsGroupInfo; onClose: () => void }) {
  const returnFocus = useReturnFocus();
  const m = useGroupMutation(serverId, () => deleteOsGroup(serverId, group.name), onClose);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>Delete group {group.name}?</DialogTitle>
          <DialogDescription>
            {group.members.length > 0 ? `${group.members.length} member(s) lose its access. ` : ""}Files that belong to it keep the number {group.gid} without a name.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button variant="destructive" disabled={m.isPending} onClick={() => m.mutate()}>Delete group</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* --------------------------------------------------------------- policy */

const RISKY: Record<string, (v: string) => string | null> = {
  permitrootlogin: (v) => (v === "yes" ? "root can log in with a password" : null),
  passwordauthentication: (v) => (v === "yes" ? "password logins are open to guessing; prefer keys" : null),
  permitemptypasswords: (v) => (v === "yes" ? "accounts without a password can log in" : null),
  strictmodes: (v) => (v === "no" ? "sshd ignores unsafe permissions on key files" : null),
};

function PolicyPanel({ serverId }: { serverId: number }) {
  const { data, isLoading, error } = useQuery({ queryKey: osAccessKeys.policy(serverId), queryFn: () => fetchLoginPolicy(serverId), retry: false });
  const table = (title: string, source: string, rows: Record<string, string>) => (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm font-semibold">{title}</CardTitle>
        <p className="text-xs text-muted-foreground">{source}</p>
      </CardHeader>
      <CardContent className="p-4 pt-0">
        {Object.keys(rows).length === 0 ? (
          <p className="text-xs text-muted-foreground">Could not be read on this server.</p>
        ) : (
          <dl className="divide-y divide-border/30 text-xs">
            {Object.entries(rows).map(([k, v]) => {
              const warning = RISKY[k]?.(v);
              return (
                <div key={k} className="flex flex-wrap gap-x-4 py-1.5">
                  <dt className="w-56 font-mono text-muted-foreground">{k}</dt>
                  <dd className="font-mono">{v}</dd>
                  {warning && <dd className="text-amber-500">{warning}</dd>}
                </div>
              );
            })}
          </dl>
        )}
      </CardContent>
    </Card>
  );
  return (
    <Status loading={isLoading} error={error}>
      {data && (
        <div className="space-y-4">
          {table("SSH login rules", "Effective sshd settings (sshd -T), read-only.", data.policy.sshd)}
          {table("Account defaults", "From /etc/login.defs, read-only. They apply to new accounts.", data.policy.loginDefs)}
        </div>
      )}
    </Status>
  );
}

/* --------------------------------------------------------------- checks */

function AccessCheckCard({ serverId }: { serverId: number }) {
  const [username, setUsername] = useState("");
  const [path, setPath] = useState("");
  const m = useMutation({ mutationFn: () => checkHostAccess(serverId, username.trim(), path.trim()), onError: (e) => toast.error(errorText(e)) });
  const r = m.data?.result;
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm font-semibold">Can this user reach this path?</CardTitle>
        <p className="text-xs text-muted-foreground">Tested on the server as that user, so groups, ACLs and parent folders all count.</p>
      </CardHeader>
      <CardContent className="space-y-3 p-4 pt-0">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            m.mutate();
          }}
        >
          <Input className="h-8 w-44 font-mono text-xs" placeholder="username" aria-label="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
          <Input className="h-8 min-w-60 flex-1 font-mono text-xs" placeholder="/var/www/app/config.php" aria-label="Path" value={path} onChange={(e) => setPath(e.target.value)} />
          <Button type="submit" size="sm" variant="outline" disabled={!username.trim() || !path.trim() || m.isPending}>
            {m.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />} Check
          </Button>
        </form>
        {r && !m.isPending && (
          <div className="flex flex-wrap items-center gap-3 text-xs" role="status">
            <span className="font-mono">{r.username} → {r.path}</span>
            {!r.exists && <span className="text-amber-500">This path does not exist.</span>}
            {r.exists && (["read", "write", "execute"] as const).map((k) => (
              <span key={k} className={r[k] ? "text-emerald-500" : "text-muted-foreground"}>{r[k] ? "✓" : "✕"} {k}</span>
            ))}
            {r.blockedAt && <span className="text-amber-500">Cannot get past {r.blockedAt}</span>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const FINDING_LABELS: Record<PermissionFindingKind, string> = {
  setuid: "Setuid programs (run as their owner)",
  setgid: "Setgid programs (run as their group)",
  world_writable_file: "Files anyone can change",
  world_writable_dir: "Folders anyone can write to, without the sticky bit",
  unowned: "Files whose owner or group no longer exists",
  capability: "Programs with extra kernel capabilities",
};

function AuditCard({ serverId }: { serverId: number }) {
  const [path, setPath] = useState("/");
  const m = useMutation({ mutationFn: () => auditPermissions(serverId, path.trim() || "/"), onError: (e) => toast.error(errorText(e)) });
  const audit = m.data?.audit;
  return (
    <Card>
      <CardHeader className="p-4 pb-2">
        <CardTitle className="text-sm font-semibold">Permission audit</CardTitle>
        <p className="text-xs text-muted-foreground">
          Scans one filesystem as root for setuid programs, world-writable and unowned files. It changes nothing, but reads the whole tree and can take minutes on a large disk.
        </p>
      </CardHeader>
      <CardContent className="space-y-4 p-4 pt-0">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            m.mutate();
          }}
        >
          <Input className="h-8 w-72 font-mono text-xs" aria-label="Folder to scan" value={path} onChange={(e) => setPath(e.target.value)} />
          <Button type="submit" size="sm" variant="outline" disabled={m.isPending}>
            {m.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />} {m.isPending ? "Scanning…" : "Scan"}
          </Button>
        </form>
        {audit && !m.isPending && (
          <>
            <section className="space-y-1">
              <h4 className="text-xs font-semibold">Sensitive system files</h4>
              <ul className="space-y-0.5 text-xs">
                {audit.sensitive.map((s) => (
                  <li key={s.path} className="flex flex-wrap items-center gap-2">
                    {s.ok ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" aria-label="OK" /> : <AlertTriangle className="h-3.5 w-3.5 text-amber-500" aria-label="Too open" />}
                    <span className="w-56 font-mono">{s.path}</span>
                    <span className="font-mono text-muted-foreground">{s.mode} {s.owner}:{s.group}</span>
                    {!s.ok && <span className="text-amber-500">expected {s.expected}</span>}
                  </li>
                ))}
              </ul>
            </section>
            {(Object.keys(FINDING_LABELS) as PermissionFindingKind[]).map((kind) => {
              const rows = audit.findings.filter((f) => f.kind === kind);
              return (
                <details key={kind} className="rounded border border-border/50 p-2 text-xs">
                  <summary className="cursor-pointer">{FINDING_LABELS[kind]}: <span className="font-semibold">{audit.counts[kind]}</span></summary>
                  {rows.length > 0 && (
                    <ul className="mt-2 max-h-72 space-y-0.5 overflow-auto font-mono text-[11px]">
                      {rows.map((f) => (
                        <li key={f.path} className="break-all">
                          <span className="text-muted-foreground">{f.detail ?? `${f.mode} ${f.owner}:${f.group}`}</span> {f.path}
                        </li>
                      ))}
                    </ul>
                  )}
                  {audit.counts[kind] > rows.length && <p className="mt-1 text-muted-foreground">Showing the first {rows.length}. Scan a smaller folder to see the rest.</p>}
                </details>
              );
            })}
            {audit.excluded.length > 0 && <p className="text-xs text-muted-foreground">Not scanned: other mounted filesystems and {audit.excluded.join(", ")}.</p>}
          </>
        )}
      </CardContent>
    </Card>
  );
}
