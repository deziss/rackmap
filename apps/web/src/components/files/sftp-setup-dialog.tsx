import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, Circle, Loader2, ShieldCheck, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n/LangProvider";
import { ApiError } from "@/lib/api";
import {
  filesKeys,
  filesSftpKey,
  getSftpAccess,
  provisionSftpAccess,
  type SftpAccessDto,
} from "@/lib/files-api";

/**
 * "Set up secure SFTP for RackMap" — one button that installs a hardened,
 * SFTP-only access account on a host RackMap already manages, then opens the
 * files. What the server actually gets (all idempotent, all owned by one
 * labelled drop-in file):
 *
 *   - a dedicated user (nologin shell, locked password, key-only auth)
 *   - ChrootDirectory + ForceCommand internal-sftp, no tty/x11/tunnels
 *   - our generated ed25519 key in its authorized_keys (the private half
 *     never leaves the envelope-encrypted row on this side)
 *   - `sshd -t` BEFORE reload; anything the test dislikes is rolled back
 *
 * RackMap then logs in with that key (not the host's admin credential) to
 * prove the jail is real, registers the FileRoot, and this dialog hands the
 * new root back to the caller, which auto-selects it. Failure stories stay
 * honest: the step list shows how far the script got, and a failed
 * verification says plainly that the host was reverted.
 */
export function SftpSetupDialog({
  open,
  onOpenChange,
  servers,
  onReady,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** From GET /roots/defaults (manage-gated): which hosts may be set up. */
  servers: { id: number; hostname: string; ip: string }[];
  /** Called with the new root's id after a successful run (or via Open). */
  onReady: (rootId: number) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [serverId, setServerId] = useState<string>("");
  const [username, setUsername] = useState("rackmap-sftp");
  const [chrootDir, setChrootDir] = useState("/srv/rackmap");
  const [startDir, setStartDir] = useState("/data");
  const [sourceIp, setSourceIp] = useState("");
  const [result, setResult] = useState<SftpAccessDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Existing state for the picked host, if any (badge + "open files" button).
  const existing = useQuery({
    queryKey: filesSftpKey(Number(serverId)),
    queryFn: () => getSftpAccess(Number(serverId)),
    enabled: open && /^\d+$/.test(serverId),
    retry: false,
  });

  useEffect(() => {
    if (!open) {
      setResult(null);
      setError(null);
    }
  }, [open]);

  const provision = useMutation({
    mutationFn: () =>
      provisionSftpAccess(Number(serverId), {
        username: username.trim() || undefined,
        chrootDir: chrootDir.trim() || undefined,
        startDir: startDir.trim() || undefined,
        ...(sourceIp.trim() ? { sourceIp: sourceIp.trim() } : {}),
      }),
    onSuccess: (dto) => {
      setResult(dto);
      setError(null);
      qc.invalidateQueries({ queryKey: filesKeys.roots() });
      qc.invalidateQueries({ queryKey: filesSftpKey(Number(serverId)) });
      toast.success(t("files.sftp.done"));
      if (dto.fileRootId != null) {
        onReady(dto.fileRootId);
        onOpenChange(false);
      }
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : t("common.err_save_failed"));
      qc.invalidateQueries({ queryKey: filesSftpKey(Number(serverId)) });
    },
  });

  // Mirrors the server-side zod (username regex, absolute-safe paths, the
  // jail-root refusals) only to disable the button early; the API still wins.
  const ready =
    /^\d+$/.test(serverId) &&
    /^[a-z_][a-z0-9_-]{0,30}$/.test(username.trim()) &&
    /^\/[A-Za-z0-9._@-]*(?:\/[A-Za-z0-9._@-]+)*$/.test(chrootDir.trim()) &&
    /^\/[A-Za-z0-9._@-]*(?:\/[A-Za-z0-9._@-]+)*$/.test(startDir.trim()) &&
    startDir.trim() !== "/" &&
    chrootDir.trim() !== startDir.trim();

  const shown = result ?? (existing.isError ? null : existing.data);
  const steps = shown?.steps ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" /> {t("files.sftp.setup_title")}
          </DialogTitle>
          <DialogDescription>{t("files.sftp.setup_hint")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>{t("files.sftp.server")}</Label>
            <Select value={serverId} onValueChange={setServerId} disabled={provision.isPending}>
              <SelectTrigger>
                <SelectValue placeholder="—" />
              </SelectTrigger>
              <SelectContent>
                {servers.map((s) => (
                  <SelectItem key={s.id} value={String(s.id)}>
                    {s.hostname} ({s.ip})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>{t("files.sftp.username")}</Label>
              <Input value={username} onChange={(e: any) => setUsername(e.target.value)} disabled={provision.isPending} />
            </div>
            <div className="space-y-1.5">
              <Label>{t("files.sftp.start")}</Label>
              <Input value={startDir} onChange={(e: any) => setStartDir(e.target.value)} disabled={provision.isPending} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>{t("files.sftp.chroot")}</Label>
              <Input value={chrootDir} onChange={(e: any) => setChrootDir(e.target.value)} disabled={provision.isPending} />
            </div>
            <div className="space-y-1.5">
              <Label>{t("files.sftp.source_ip")}</Label>
              <Input
                value={sourceIp}
                onChange={(e: any) => setSourceIp(e.target.value)}
                placeholder="203.0.113.7/32"
                disabled={provision.isPending}
              />
            </div>
          </div>

          {shown && shown.status === "provisioned" && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2 text-xs space-y-1">
              <div className="flex items-center gap-1.5 font-medium text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t("files.sftp.existing", { vars: { user: shown.username, chroot: shown.chrootDir ?? "—" } })}
              </div>
              <div className="break-all font-mono text-[10px] text-muted-foreground">{shown.fingerprint}</div>
            </div>
          )}
          {shown && shown.status !== "provisioned" && (
            <Badge variant="outline" className="border-red-500/40 text-red-400">
              {t("files.sftp.failed_badge")}
            </Badge>
          )}

          {(steps.length > 0 || provision.isPending) && (
            <ul className="space-y-1 rounded-md border border-white/10 p-2 text-xs" aria-label={t("files.sftp.step")}>
              {["preflight", "user", "jail", "keys", "sshd", "test", "reload", "done"].map((name) => {
                const hit = steps.find((s) => s.step === name);
                const isRunning = provision.isPending && !hit;
                return (
                  <li key={name} className="flex items-center gap-2">
                    {hit?.state === "failed" ? (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
                    ) : hit ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : isRunning ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
                    ) : (
                      <Circle className="h-3.5 w-3.5 shrink-0 text-muted-foreground/40" />
                    )}
                    <span className="font-mono">{name}</span>
                    {hit?.state && hit.state !== "ok" && <span className="text-muted-foreground">{hit.state}</span>}
                  </li>
                );
              })}
            </ul>
          )}

          {error && <p className="text-xs text-red-400 break-words">{error}</p>}
        </div>

        <DialogFooter>
          {shown?.status === "provisioned" && shown.fileRootId != null && (
            <Button
              variant="outline"
              onClick={() => {
                onReady(shown.fileRootId as number);
                onOpenChange(false);
              }}
            >
              {t("files.sftp.open")}
            </Button>
          )}
          <Button onClick={() => provision.mutate()} disabled={!ready || provision.isPending}>
            {provision.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <ShieldCheck className="mr-1 h-4 w-4" />}
            {provision.isPending ? t("files.sftp.running") : t("files.sftp.begin")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
