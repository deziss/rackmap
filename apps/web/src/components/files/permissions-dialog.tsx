import { useEffect, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Plus, ShieldCheck, Trash2 } from "lucide-react";
import type { AccessCheckResult, AclEntry, FilePermissions, FilePermissionsResult } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n/LangProvider";
import { ApiError } from "@/lib/api";
import { useReturnFocus } from "@/lib/use-return-focus";
import { cn } from "@/lib/utils";
import { checkFileAccess, fetchPermissions, filesKeys, updatePermissions, type FileRootDto, type VfsEntry } from "@/lib/files-api";
import { canMutate } from "./mutate-dialogs";
import {
  PERM_BITS,
  SPECIAL_BITS,
  aclKey,
  buildUpdate,
  draftFrom,
  effectivePerms,
  hasBit,
  isOctal,
  needsRoot,
  rebaseDraft,
  setsSpecialFileBits,
  symbolicMode,
  toggleAclPerm,
  toggleBit,
  type PermissionsDraft,
} from "./permissions-core";

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/**
 * Linux permissions of one or more entries: mode, ownership, POSIX ACLs and —
 * for administrators — attributes, SELinux label and capabilities.
 *
 * One item is inspected and edited as a diff. For a multi-selection there is
 * nothing meaningful to prefill, so empty fields mean "leave unchanged".
 */
export function PermissionsDialog({
  root,
  entries,
  canWrite,
  canSudo,
  onClose,
}: {
  root: FileRootDto;
  /** Frozen at open: a refetch must not change what is being edited. */
  entries: Pick<VfsEntry, "path" | "name" | "type">[];
  canWrite: boolean;
  /** Holds server:sudo: may run as root, change owners and set special flags. */
  canSudo: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const returnFocus = useReturnFocus();
  const single = entries.length === 1 ? entries[0]! : null;
  const isSsh = root.kind === "ssh";
  const [asRoot, setAsRoot] = useState(false);
  const info = useQuery({
    queryKey: filesKeys.permissions(root.slug, single?.path ?? "", asRoot),
    queryFn: () => fetchPermissions(root, single!.path, asRoot),
    enabled: single !== null,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    // Keeps the form (and its edits) on screen while the root view loads.
    placeholderData: keepPreviousData,
  });
  const original = single ? (info.data?.permissions ?? null) : null;
  const [draft, setDraft] = useState<PermissionsDraft>(() => draftFrom(null, false));
  const baseline = useRef<FilePermissions | null>(null);
  useEffect(() => {
    if (!single || !original) return;
    const from = baseline.current;
    baseline.current = original;
    setDraft((d) => rebaseDraft(d, from, original, asRoot));
    // Refill on new data only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [original]);
  const set = (patch: Partial<PermissionsDraft>) => setDraft((d) => ({ ...d, ...patch }));

  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<FilePermissionsResult[]>([]);

  const editable = canWrite && canMutate(root);
  const hasDir = entries.some((e) => e.type === "dir");
  const hasFile = entries.some((e) => e.type === "file");
  const wide = draft.recursive || !single;
  const update = !single || original ? buildUpdate(entries.map((e) => e.path), original, { ...draft, asRoot }) : null;
  const modesValid = [draft.fileMode, draft.dirMode].every((m) => m === "" || isOctal(m));
  const rootHint = !!update && needsRoot(update) && !asRoot && original?.ranAs !== "root";

  const adminOnly = !!update && !canSudo && setsSpecialFileBits(update);

  async function save() {
    if (!update) return;
    setBusy(true);
    setFailures([]);
    try {
      const { results } = await updatePermissions(root, update);
      const failed = results.filter((r) => !r.ok);
      void qc.invalidateQueries({ queryKey: filesKeys.all });
      if (failed.length === 0) {
        toast.success(t("files.perm.saved"));
        onClose();
      } else setFailures(failed);
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>{t("files.perm.title")}</DialogTitle>
          <DialogDescription dir="auto" className="break-all">
            {single ? `${root.name}/${single.path}` : t("files.gallery_selected_n", { vars: { count: entries.length } })}
          </DialogDescription>
        </DialogHeader>

        {isSsh && canSudo && (
          <Check checked={asRoot} onChange={setAsRoot} label={t("files.perm.as_root")} hint={t("files.perm.as_root_hint")} />
        )}

        {single && info.isPending ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> {t("files.perm.loading")}
          </div>
        ) : single && info.error ? (
          <p className="flex items-start gap-2 py-4 text-sm text-destructive" role="alert">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {message(info.error)}
          </p>
        ) : (
          <fieldset disabled={!editable || busy} className="min-w-0 space-y-5">
            {hasDir && isSsh && (
              <Check checked={draft.recursive} onChange={(v) => set({ recursive: v })} label={t("files.perm.recursive")} hint={t("files.perm.recursive_hint")} />
            )}
            {!single && <p className="text-xs text-muted-foreground">{t("files.perm.multi_hint")}</p>}

            <Section title={t("files.perm.mode")}>
              {(hasDir || draft.dirMode !== "") && (
                <ModeEditor label={t("files.perm.dirs")} showLabel={wide} lockSpecial={false} value={draft.dirMode} onChange={(dirMode) => set({ dirMode })} />
              )}
              {(hasFile || draft.recursive) && (
                <ModeEditor label={t("files.perm.files")} showLabel={wide} lockSpecial={!canSudo} value={draft.fileMode} onChange={(fileMode) => set({ fileMode })} />
              )}
              {single && draft.recursive && (
                <Check checked={draft.applyAll.mode} onChange={(mode) => set({ applyAll: { ...draft.applyAll, mode } })} label={t("files.perm.apply_shown")} />
              )}
            </Section>

            {isSsh && (
              <Section title={t("files.perm.ownership")} hint={canSudo ? undefined : t("files.perm.admin_only")}>
                <div className="grid grid-cols-2 gap-3">
                  <TextField id="perm-owner" label={t("files.perm.owner")} value={draft.owner} disabled={!canSudo} onChange={(owner) => set({ owner })} />
                  <TextField id="perm-group" label={t("files.perm.group")} value={draft.group} disabled={!canSudo} onChange={(group) => set({ group })} />
                </div>
                {single && draft.recursive && canSudo && (
                  <Check checked={draft.applyAll.owner} onChange={(owner) => set({ applyAll: { ...draft.applyAll, owner } })} label={t("files.perm.apply_shown")} />
                )}
              </Section>
            )}

            {isSsh && (
              <Section title={t("files.perm.acl")} hint={t("files.perm.acl_hint")}>
                {original && !original.acl.supported ? (
                  <p className="text-xs text-amber-400">{t("files.perm.acl_unsupported")}</p>
                ) : (
                  <>
                    <AclEditor draft={draft} newMode={original?.kind === "dir" ? update?.dirMode : update?.fileMode} before={original?.acl.entries ?? []} set={set} allowDefault={hasDir} />
                    {single && draft.recursive && (
                      <Check checked={draft.applyAll.acl} onChange={(acl) => set({ applyAll: { ...draft.applyAll, acl } })} label={t("files.perm.apply_shown")} />
                    )}
                  </>
                )}
              </Section>
            )}

            {isSsh && canSudo && <Advanced original={original} draft={draft} set={set} capabilities={single?.type === "file"} />}
          </fieldset>
        )}

        {original && original.chain.length > 0 && <Chain info={original} rootName={root.name} />}
        {single && isSsh && canSudo && <AccessCheck root={root} path={single.path} />}

        {rootHint && <p className="text-xs text-amber-400">{t("files.perm.needs_root")}</p>}
        {adminOnly && <p className="text-xs text-amber-400">{t("files.perm.special_admin_only")}</p>}
        {root.kind === "local" && <p className="text-xs text-muted-foreground">{t("files.perm.local_hint")}</p>}
        {failures.length > 0 && (
          <ul className="max-h-40 space-y-1 overflow-auto rounded border border-destructive/40 p-2 text-xs text-destructive" role="alert">
            {failures.map((f) => (
              <li key={f.path} className="break-all" dir="auto">
                <span className="font-mono">{f.path || "/"}</span>: {f.error}
                {f.applied.length > 0 && <span className="text-amber-400"> {t("files.perm.partly_applied", { vars: { steps: f.applied.join(", ") } })}</span>}
              </li>
            ))}
          </ul>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.btn_cancel")}</Button>
          {editable && (
            <Button disabled={!update || !modesValid || adminOnly || busy || info.isPlaceholderData} onClick={() => void save()}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t("files.perm.apply")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------------------------------------------------------- pieces */

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {children}
    </section>
  );
}

function Check({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <Checkbox className="mt-0.5" checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      <span>
        {label}
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </label>
  );
}

function TextField({ id, label, value, onChange, disabled, placeholder }: { id: string; label: string; value: string; onChange: (v: string) => void; disabled?: boolean; placeholder?: string }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} className="h-8 font-mono text-sm" value={value} disabled={disabled} placeholder={placeholder} autoComplete="off" spellCheck={false} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function ModeEditor({ label, showLabel, value, onChange, lockSpecial }: { label: string; showLabel: boolean; value: string; onChange: (v: string) => void; lockSpecial: boolean }) {
  const t = useT();
  const invalid = value !== "" && !isOctal(value);
  return (
    <div className="rounded border border-white/10 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        {showLabel && <span className="text-xs font-medium text-muted-foreground">{label}</span>}
        <Input
          aria-label={`${t("files.perm.octal")} (${label})`}
          aria-invalid={invalid}
          className={cn("h-8 w-20 font-mono", invalid && "border-destructive")}
          value={value}
          maxLength={4}
          placeholder="—"
          onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, ""))}
        />
        <span className="font-mono text-xs text-muted-foreground">{symbolicMode(value)}</span>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {PERM_BITS.map(({ who, bits }) => (
          <div key={who} className="flex items-center gap-2 text-xs" role="group" aria-label={`${label}: ${t(`files.perm.who_${who}`)}`}>
            <span className="w-14 text-muted-foreground">{t(`files.perm.who_${who}`)}</span>
            {bits.map((bit, i) => (
              <label key={bit} className="flex items-center gap-1 font-mono">
                <Checkbox aria-label={t(`files.perm.${(["read", "write", "execute"] as const)[i]!}`)} checked={hasBit(value, bit)} onCheckedChange={() => onChange(toggleBit(value, bit))} />
                {"rwx"[i]}
              </label>
            ))}
          </div>
        ))}
        <div className="flex items-center gap-3 text-xs">
          {SPECIAL_BITS.map(({ key, bit }) => (
            <label key={key} className="flex items-center gap-1 font-mono">
              <Checkbox checked={hasBit(value, bit)} disabled={lockSpecial && !hasBit(value, bit)} onCheckedChange={() => onChange(toggleBit(value, bit))} />
              {key}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

function AclEditor({ draft, newMode, before, set, allowDefault }: { draft: PermissionsDraft; newMode: string | undefined; before: AclEntry[]; set: (p: Partial<PermissionsDraft>) => void; allowDefault: boolean }) {
  const t = useT();
  const [scope, setScope] = useState<AclEntry["scope"]>("access");
  const [tag, setTag] = useState<"user" | "group">("user");
  const [name, setName] = useState("");
  const [perms, setPerms] = useState("r-x");

  function add() {
    const entry: AclEntry = { scope, tag, qualifier: name.trim(), perms };
    set({ acl: [...draft.acl.filter((e) => aclKey(e) !== aclKey(entry)), entry] });
    setName("");
  }
  const bits = (value: string, onChange: (v: string) => void) => (
    <span className="flex shrink-0 items-center gap-3">
      {([0, 1, 2] as const).map((i) => (
        <label key={i} className="flex items-center gap-1 font-mono text-xs">
          <Checkbox aria-label={t(`files.perm.${(["read", "write", "execute"] as const)[i]}`)} checked={value[i] !== "-"} onCheckedChange={() => onChange(toggleAclPerm(value, i))} />
          {"rwx"[i]}
        </label>
      ))}
    </span>
  );

  return (
    <div className="space-y-2">
      {draft.aclCleared && <p className="text-xs text-amber-400">{t("files.perm.acl_will_clear")}</p>}
      {draft.acl.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("files.perm.acl_none")}</p>
      ) : (
        <ul className="divide-y divide-white/5 rounded border border-white/10">
          {draft.acl.map((e) => {
            const eff = effectivePerms(e, draft.acl, before, newMode);
            return (
              <li key={aclKey(e)} className="flex flex-wrap items-center gap-3 px-3 py-1.5 text-xs">
                <span className="min-w-0 flex-1 truncate font-mono" title={aclKey(e)}>
                  {e.scope === "default" && <span className="text-sky-400">default:</span>}
                  {e.tag}:{e.qualifier ?? ""}
                </span>
                {eff !== e.perms && <span className="text-amber-400">{t("files.perm.effective", { vars: { perms: eff } })}</span>}
                {bits(e.perms, (v) => set({ acl: draft.acl.map((x) => (x === e ? { ...x, perms: v } : x)) }))}
                {e.qualifier !== null ? (
                  <button type="button" className="p-1 text-muted-foreground hover:text-destructive" aria-label={t("files.perm.acl_remove", { vars: { name: e.qualifier } })} onClick={() => set({ acl: draft.acl.filter((x) => x !== e) })}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <span className="w-[22px]" />
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {allowDefault && (
          <Select value={scope} onValueChange={(v) => setScope(v as AclEntry["scope"])}>
            <SelectTrigger className="h-8 w-32 text-xs" aria-label={t("files.perm.acl_scope")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="access">{t("files.perm.acl_access")}</SelectItem>
              <SelectItem value="default">{t("files.perm.acl_default")}</SelectItem>
            </SelectContent>
          </Select>
        )}
        <Select value={tag} onValueChange={(v) => setTag(v as "user" | "group")}>
          <SelectTrigger className="h-8 w-28 text-xs" aria-label={t("files.perm.acl_type")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="user">{t("files.perm.user")}</SelectItem>
            <SelectItem value="group">{t("files.perm.group")}</SelectItem>
          </SelectContent>
        </Select>
        <Input
          className="h-8 w-48 font-mono text-xs"
          value={name}
          placeholder={t("files.perm.acl_name")}
          aria-label={t("files.perm.acl_name")}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && name.trim()) add();
          }}
        />
        {bits(perms, setPerms)}
        <Button type="button" size="sm" variant="outline" disabled={!name.trim()} onClick={add}>
          <Plus className="h-3.5 w-3.5" /> {t("files.perm.acl_add")}
        </Button>
        {!draft.aclCleared && (
          <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => set({ aclCleared: true, acl: [] })}>
            {t("files.perm.acl_clear")}
          </Button>
        )}
      </div>
    </div>
  );
}

function Advanced({ original, draft, set, capabilities }: { original: FilePermissions | null; draft: PermissionsDraft; set: (p: Partial<PermissionsDraft>) => void; capabilities: boolean }) {
  const t = useT();
  const flag = (f: string, on: boolean) => set({ attributes: on ? [...draft.attributes, f] : draft.attributes.filter((x) => x !== f) });
  return (
    <details className="rounded border border-white/10 p-3">
      <summary className="cursor-pointer text-sm font-semibold">{t("files.perm.advanced")}</summary>
      <div className="mt-3 space-y-4">
        <div className="space-y-2">
          <Check checked={draft.attributes.includes("i")} onChange={(v) => flag("i", v)} label={t("files.perm.immutable")} hint={t("files.perm.immutable_hint")} />
          <Check checked={draft.attributes.includes("a")} onChange={(v) => flag("a", v)} label={t("files.perm.append_only")} hint={t("files.perm.append_only_hint")} />
        </div>
        {(original === null || original.selinux) && (
          <div className="space-y-2">
            <p className="text-xs font-medium">SELinux{original?.selinux && <span className="ml-2 font-mono text-muted-foreground">{original.selinux.context} ({original.selinux.enforcing})</span>}</p>
            <Check checked={draft.selinuxRestore} onChange={(v) => set({ selinuxRestore: v, selinuxType: "" })} label={t("files.perm.selinux_restore")} />
            <TextField id="perm-setype" label={t("files.perm.selinux_type")} value={draft.selinuxType} disabled={draft.selinuxRestore} placeholder="httpd_sys_content_t" onChange={(selinuxType) => set({ selinuxType })} />
          </div>
        )}
        {capabilities && (
          <TextField id="perm-caps" label={t("files.perm.capabilities")} value={draft.capabilities} placeholder="cap_net_bind_service=ep" onChange={(v) => set({ capabilities: v })} />
        )}
      </div>
    </details>
  );
}

function Chain({ info, rootName }: { info: FilePermissions; rootName: string }) {
  const t = useT();
  return (
    <details className="rounded border border-white/10 p-3">
      <summary className="cursor-pointer text-sm font-semibold">{t("files.perm.chain")}</summary>
      <p className="mt-2 text-xs text-muted-foreground">{t("files.perm.chain_hint")}</p>
      <ul className="mt-2 space-y-1 font-mono text-xs">
        {info.chain.map((c) => (
          <li key={c.path} className="flex gap-3">
            <span>{symbolicMode(c.mode)}</span>
            <span className="text-muted-foreground">{c.owner ?? "?"}:{c.group ?? "?"}</span>
            <span className="truncate" dir="auto" title={c.path}>{c.path || rootName}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function AccessCheck({ root, path }: { root: FileRootDto; path: string }) {
  const t = useT();
  const [username, setUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AccessCheckResult | null>(null);
  async function run() {
    setBusy(true);
    setResult(null);
    try {
      setResult((await checkFileAccess(root, path, username.trim())).result);
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title={t("files.perm.check")} hint={t("files.perm.check_hint")}>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (username.trim()) void run();
        }}
      >
        <Input className="h-8 w-48 font-mono text-xs" value={username} placeholder={t("files.perm.check_user")} aria-label={t("files.perm.check_user")} autoComplete="off" onChange={(e) => setUsername(e.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={!username.trim() || busy}>
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />} {t("files.perm.check_run")}
        </Button>
      </form>
      {result && (
        <div className="flex flex-wrap gap-3 text-xs" role="status">
          {(["read", "write", "execute"] as const).map((k) => (
            <span key={k} className={result[k] ? "text-emerald-400" : "text-muted-foreground"}>{result[k] ? "✓" : "✕"} {t(`files.perm.${k}`)}</span>
          ))}
          {result.blockedAt && <span className="text-amber-400">{t("files.perm.blocked_at", { vars: { path: result.blockedAt } })}</span>}
        </div>
      )}
    </Section>
  );
}
