import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { HardDrive, Cloud, Server as ServerIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n/LangProvider";
import { ApiError } from "@/lib/api";
import { filesKeys, fetchRootsDefaults, createFileRoot, updateFileRoot, type FileRootDto, type FileRootInput, type RootKind } from "@/lib/files-api";

/**
 * Create AND edit file-root form (one surface — a second near-identical edit
 * dialog would drift). Inputs come from GET /roots/defaults (manage-gated):
 * the operator picks the allow-dir, the bucket and the server instead of
 * typing paths the server would only reject.
 *
 * `root` prop set = EDIT mode: fields seed from the stored row and submit as
 * PATCH; the `kind` selector locks, because the API treats kind as immutable
 * (changing what a root points AT mid-life would silently re-point every
 * permission and version history the slug carries). The note under the
 * selector states the rule instead of encoding it twice.
 */
export function RootFormDialog({ open, onOpenChange, root }: { open: boolean; onOpenChange: (v: boolean) => void; root?: FileRootDto | null }) {
  const t = useT();
  const qc = useQueryClient();
  const editing = root ?? null;
  const defaults = useQuery({
    queryKey: filesKeys.defaults(),
    queryFn: fetchRootsDefaults,
    enabled: open,
    staleTime: 30_000,
  });

  const [kind, setKind] = useState<RootKind>("local");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [readOnly, setReadOnly] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [localBasePath, setLocalBasePath] = useState("");
  const [s3ConfigId, setS3ConfigId] = useState<string>("");
  const [s3Prefix, setS3Prefix] = useState("");
  const [serverId, setServerId] = useState<string>("");
  const [sshBasePath, setSshBasePath] = useState("");

  // (Re)seed on every open — the dialog is reused for create and for edits of
  // different rows, so state must never leak between two openings.
  useEffect(() => {
    if (!open) return;
    if (editing) {
      setKind(editing.kind);
      setName(editing.name);
      setNote(editing.note ?? "");
      setReadOnly(editing.readOnly);
      setEnabled(editing.enabled);
      setLocalBasePath(editing.localBasePath ?? "");
      setS3ConfigId(editing.s3ConfigId != null ? String(editing.s3ConfigId) : "");
      setS3Prefix(editing.s3Prefix ?? "");
      setServerId(editing.serverId != null ? String(editing.serverId) : "");
      setSshBasePath(editing.sshBasePath ?? "");
    } else {
      setKind("local");
      setName("");
      setNote("");
      setReadOnly(true);
      setEnabled(true);
      setLocalBasePath("");
      setS3ConfigId("");
      setS3Prefix("");
      setServerId("");
      setSshBasePath("");
    }
  }, [open, editing]);

  const create = useMutation({
    mutationFn: () => {
      const base: FileRootInput = {
        name: name.trim(),
        readOnly,
        enabled,
        note: note.trim() ? note.trim() : null,
        kind,
      };
      if (kind === "local") return createFileRoot({ ...base, localBasePath: localBasePath.trim() });
      if (kind === "s3")
        return createFileRoot({ ...base, s3ConfigId: Number(s3ConfigId), ...(s3Prefix.trim() ? { s3Prefix: s3Prefix.trim() } : {}) });
      return createFileRoot({ ...base, serverId: Number(serverId), sshBasePath: sshBasePath.trim() });
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: filesKeys.roots() });
      toast.success(t("files.root.created", { vars: { name: r.name } }));
      onOpenChange(false);
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : t("common.err_save_failed")),
  });

  const update = useMutation({
    mutationFn: () => {
      const base = {
        name: name.trim(),
        readOnly,
        enabled,
        note: note.trim() ? note.trim() : null,
      };
      if (kind === "local") return updateFileRoot(editing!.slug, { ...base, localBasePath: localBasePath.trim() });
      if (kind === "s3")
        // "" is the API's clear-prefix sentinel — the patch schema refuses null.
        return updateFileRoot(editing!.slug, { ...base, s3ConfigId: Number(s3ConfigId), s3Prefix: s3Prefix.trim() });
      return updateFileRoot(editing!.slug, { ...base, serverId: Number(serverId), sshBasePath: sshBasePath.trim() });
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: filesKeys.roots() });
      toast.success(t("files.root.updated", { vars: { name: r.name } }));
      onOpenChange(false);
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : t("common.err_save_failed")),
  });

  const kindReady =
    name.trim().length > 0 &&
    (kind === "local" ? !!localBasePath : kind === "s3" ? !!s3ConfigId : !!serverId && /^\/[^\0]*$/.test(sshBasePath) && !sshBasePath.includes(".."));
  const busy = create.isPending || update.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? t("files.root.edit_title") : t("files.root.new_title")}</DialogTitle>
          <DialogDescription>{editing ? `${editing.slug} · ${editing.kind}` : t("files.root.new_hint")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ["local", HardDrive],
                ["s3", Cloud],
                ["ssh", ServerIcon],
              ] as const
            ).map(([k, Icon]) => (
              <Button
                key={k}
                type="button"
                variant={kind === k ? "default" : "outline"}
                size="sm"
                className="flex-col gap-1 h-auto py-3"
                disabled={!!editing}
                onClick={() => setKind(k)}
              >
                <Icon className="h-4 w-4" />
                {t(`files.kind.${k}`)}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground -mt-2">{t("files.root.kind_immutable")}</p>

          <div className="space-y-1.5">
            <Label htmlFor="root-name">{t("files.root.name")}</Label>
            <Input id="root-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          </div>

          {kind === "local" && (
            <div className="space-y-1.5">
              <Label htmlFor="root-base">{t("files.root.local_base")}</Label>
              {defaults.data && defaults.data.allowDirs.length === 0 && (
                <p className="text-xs text-amber-500">{t("files.root.no_allow_dirs")}</p>
              )}
              <Input
                id="root-base"
                list="root-allow-dirs"
                value={localBasePath}
                onChange={(e) => setLocalBasePath(e.target.value)}
                placeholder="/srv/data"
              />
              <datalist id="root-allow-dirs">
                {(defaults.data?.allowDirs ?? []).map((d) => (
                  <option key={d.path} value={d.path}>
                    {d.exists ? "" : t("files.root.allow_dir_missing")}
                  </option>
                ))}
              </datalist>
            </div>
          )}

          {kind === "s3" && (
            <div className="space-y-1.5">
              <Label>{t("files.root.s3_store")}</Label>
              {defaults.data && defaults.data.s3Configs.length === 0 ? (
                <p className="text-xs text-amber-500">{t("files.root.no_s3_configs")}</p>
              ) : (
                <Select value={s3ConfigId} onValueChange={setS3ConfigId}>
                  <SelectTrigger>
                    <SelectValue placeholder={t("files.root.s3_pick")} />
                  </SelectTrigger>
                  <SelectContent>
                    {(defaults.data?.s3Configs ?? []).map((s) => (
                      <SelectItem key={s.id} value={String(s.id)}>
                        {s.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Label htmlFor="root-prefix" className="pt-1">
                {t("files.root.s3_prefix")}
              </Label>
              <Input id="root-prefix" value={s3Prefix} onChange={(e) => setS3Prefix(e.target.value)} placeholder="reports/2026" />
            </div>
          )}

          {kind === "ssh" && (
            <div className="space-y-1.5">
              <Label>{t("files.root.ssh_server")}</Label>
              <Select value={serverId} onValueChange={setServerId}>
                <SelectTrigger>
                  <SelectValue placeholder={t("files.root.ssh_pick")} />
                </SelectTrigger>
                <SelectContent>
                  {(defaults.data?.sshServers ?? []).map((s) => (
                    <SelectItem key={s.id} value={String(s.id)}>
                      {s.hostname} · {s.ip} {s.hasStoredPassword ? "" : "· key-only"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Label htmlFor="root-ssh-base" className="pt-1">
                {t("files.root.ssh_base")}
              </Label>
              <Input id="root-ssh-base" value={sshBasePath} onChange={(e) => setSshBasePath(e.target.value)} placeholder="/var/log/app" />
              <p className="text-xs text-muted-foreground">{t("files.root.ssh_base_hint")}</p>
            </div>
          )}

          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="root-readonly">{t("files.root.read_only")}</Label>
              <p className="text-xs text-muted-foreground">{t("files.root.read_only_hint")}</p>
            </div>
            <Switch id="root-readonly" checked={readOnly} onCheckedChange={setReadOnly} />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="root-enabled">{t("files.root.enabled")}</Label>
              <p className="text-xs text-muted-foreground">{t("files.root.enabled_hint")}</p>
            </div>
            <Switch id="root-enabled" checked={enabled} onCheckedChange={setEnabled} />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="root-note">{t("files.root.note")}</Label>
            <Input id="root-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </div>

          {defaults.data && kind === "ssh" && (defaults.data.sshServers ?? []).length === 0 && (
            <Badge variant="outline">{t("files.root.no_servers")}</Badge>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.btn_cancel")}
          </Button>
          <Button onClick={() => (editing ? update : create).mutate()} disabled={!kindReady || busy}>
            {busy ? t("common.btn_saving") : editing ? t("common.btn_save") : t("common.btn_create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
