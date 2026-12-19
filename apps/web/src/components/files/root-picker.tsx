import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { HardDrive, Cloud, Server as ServerIcon, Plus, ShieldAlert, Pencil, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n/LangProvider";
import { ApiError } from "@/lib/api";
import { filesKeys, fetchFileRoots, fetchRootsDefaults, updateFileRoot, type FileRootDto } from "@/lib/files-api";
import { RootFormDialog } from "./root-form-dialog";
import { SftpSetupDialog } from "./sftp-setup-dialog";

/**
 * The left rail of /files: pick a root, (admins) create or edit one.
 *
 * Two truths this component refuses to hide, because they are the two failure
 * modes an operator actually hits:
 *  - an ADMIN sees a local root whose `baseAllowed` went false — the env
 *    allow-list changed under the saved row; it is listed as blocked instead
 *    of vanishing, so the fix (update the env or the path) is discoverable;
 *  - non-managers never reach the create/edit affordances at all (can["file.manage"]).
 */
export function RootPicker({
  selectedSlug,
  onSelect,
  canManage,
  onSftpReady,
}: {
  selectedSlug: string | null;
  onSelect: (slug: string) => void;
  /** From /me's permission map, read ONCE by the page — this component never re-derives roles. */
  canManage: boolean;
  /** Called with a freshly provisioned SFTP root's id; the page resolves id→slug. */
  onSftpReady?: (rootId: number) => void;
}) {
  const t = useT();
  const roots = useQuery({ queryKey: filesKeys.roots(), queryFn: fetchFileRoots, staleTime: 15_000 });
  const [formOpen, setFormOpen] = useState(false);
  const [sftpOpen, setSftpOpen] = useState(false);
  // Only fetched while the SFTP dialog is open — it's manage-gated and rare.
  const defaults = useQuery({
    queryKey: filesKeys.defaults(),
    queryFn: fetchRootsDefaults,
    enabled: sftpOpen,
    staleTime: 30_000,
  });

  const list = roots.data?.roots ?? [];

  return (
    <div className="flex h-full w-64 shrink-0 flex-col border-r border-white/10">
      <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("files.roots.title")}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {roots.isPending && (
          <div className="space-y-2 p-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        )}
        {roots.data && list.length === 0 && (
          <p className="px-3 py-6 text-xs text-muted-foreground">{t("files.roots.empty")}</p>
        )}
        {list.map((r) => (
          <RootRow key={r.id} root={r} active={r.slug === selectedSlug} canManage={canManage} onSelect={onSelect} onChanged={() => roots.refetch()} />
        ))}
      </div>
      {canManage && (
        <div className="space-y-1.5 border-t border-white/10 p-2">
          <Button size="sm" variant="outline" className="w-full" onClick={() => setFormOpen(true)}>
            <Plus className="mr-1 h-4 w-4" /> {t("files.root.new")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="w-full border-emerald-500/30 text-emerald-400 hover:text-emerald-300"
            onClick={() => setSftpOpen(true)}
          >
            <ShieldCheck className="mr-1 h-4 w-4" /> {t("files.sftp.setup_btn")}
          </Button>
        </div>
      )}
      <RootFormDialog open={formOpen} onOpenChange={setFormOpen} />
      <SftpSetupDialog
        open={sftpOpen}
        onOpenChange={setSftpOpen}
        servers={(defaults.data?.sshServers ?? []).map((s) => ({ id: s.id, hostname: s.hostname, ip: s.ip }))}
        onReady={(rootId) => {
          defaults.refetch();
          onSftpReady?.(rootId);
        }}
      />
    </div>
  );
}

function RootRow({
  root,
  active,
  canManage,
  onSelect,
  onChanged,
}: {
  root: FileRootDto;
  active: boolean;
  canManage: boolean;
  onSelect: (slug: string) => void;
  onChanged: () => void;
}) {
  const t = useT();
  const Icon = root.kind === "local" ? HardDrive : root.kind === "s3" ? Cloud : ServerIcon;
  const blocked = root.kind === "local" && !root.baseAllowed;
  return (
    <div className={`group flex items-center gap-1 px-2 py-1 ${active ? "bg-white/10" : "hover:bg-white/5"}`}>
      <button className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm" onClick={() => onSelect(root.slug)}>
        <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate" dir="auto">
          {root.name}
        </span>
      </button>
      {!root.enabled && <Badge variant="outline" className="text-[10px]">{t("common.label_disabled")}</Badge>}
      {root.readOnly && root.enabled && <Badge variant="outline" className="text-[10px]">{t("files.root.read_only")}</Badge>}
      {blocked && (
        <span title={t("files.root.base_blocked")} role="img" aria-label={t("files.root.base_blocked")}>
          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
        </span>
      )}
      {canManage && <AdminInline root={root} onChanged={onChanged} />}
    </div>
  );
}

function AdminInline({ root, onChanged }: { root: FileRootDto; onChanged: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      await updateFileRoot(root.slug, { enabled: !root.enabled });
      onChanged();
    } catch (err) {
      console.error(err instanceof ApiError ? err.message : err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button variant="ghost" size="sm" className="h-6 px-1 opacity-0 group-hover:opacity-100" onClick={toggle} disabled={busy} title={t("files.root.toggle_enabled")}>
      <Pencil className="h-3.5 w-3.5" />
    </Button>
  );
}

/** Small helper the page uses for the SELECT fallback on small screens. */
export function RootSelect({ roots, value, onChange }: { roots: FileRootDto[]; value: string | null; onChange: (slug: string) => void }) {
  const t = useT();
  return (
    <Select value={value ?? undefined} onValueChange={onChange}>
      <SelectTrigger className="w-56 md:hidden">
        <SelectValue placeholder={t("files.roots.title")} />
      </SelectTrigger>
      <SelectContent>
        {roots.map((r) => (
          <SelectItem key={r.id} value={r.slug}>
            {r.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
