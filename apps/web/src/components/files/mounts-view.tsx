/**
 * fm-view — read-only mounts / block-devices panel for an ssh root.
 *
 * The UI half of T5-FM-VIEW §4; the probe (df -P -B1 + lsblk, framing, cache,
 * refusal rules) lives in services/server-mounts.service.ts. Non-negotiables
 * carried by this file:
 *  - Raw devices appear under "metadata only" and get NO browse/download/edit
 *    affordance — with the reason in text, never implied by a grey icon alone.
 *  - "Browse this mount" only ever activates a root an admin ALREADY
 *    registered for that exact mount point (it switches the active root). For
 *    an unregistered mount the button is deliberately not offered: registering
 *    goes through the normal file:manage root form, which re-validates the path
 *    (including the /proc /sys /dev /run /boot refusal) server-side.
 *    NOTE(fm-core): a pre-filled "register this mount as a root" flow needs an
 *    optional initial value on RootFormDialog — out of scope for fm-view by the
 *    slice boundary; the blocked copy says what to do instead.
 *  - transport "error" keeps the last snapshot visible under a warning banner;
 *    "partial" explains which half of the probe failed and what it costs.
 *  - refresh hits the refresh=true escape hatch (the API still floors probes
 *    5 s apart server-side, so double-clicking cannot DoS an sshd).
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { AlertTriangle, HardDrive, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/LangProvider";
import { fetchFileRoots, fetchServerMounts, findBrowsableRoot, type FileRootDto } from "@/lib/files-api";
import { cn } from "@/lib/utils";

const fmt = (n: number | null) => {
  if (n == null) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
};

const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.round(s / 60)}m`;
};

export function MountsView({
  root,
  onOpenRoot,
  className,
}: {
  root: FileRootDto & { serverId?: number | null };
  /** Switch the page to a registered root browsing this exact mountpoint. */
  onOpenRoot?: (slug: string) => void;
  className?: string;
}) {
  const t = useT();
  const serverId = root.serverId ?? null;
  const q = useQuery({
    queryKey: ["files", "mounts", serverId],
    queryFn: () => fetchServerMounts(serverId as number),
    enabled: serverId != null,
    staleTime: 30_000,
  });
  const roots = useQuery({ queryKey: ["files", "roots"], queryFn: fetchFileRoots, staleTime: 15_000 });

  const browsable = useMemo(
    () => (q.data ? findBrowsableRoot(q.data, roots.data?.roots ?? []) : new Map<string, FileRootDto>()),
    [q.data, roots.data],
  );

  if (serverId == null) {
    return <p className={cn("p-4 text-sm text-muted-foreground", className)}>{t("files.mounts_meta")}: —</p>;
  }
  if (q.isPending) {
    return (
      <div className={cn("space-y-2 p-4", className)} role="status" aria-busy="true">
        <p className="text-xs text-muted-foreground">{t("files.mounts_probing")}</p>
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  }
  if (q.error) {
    return (
      <div className={cn("p-4", className)}>
        <p className="flex items-center gap-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {t("files.mounts_error", { vars: { message: q.error instanceof Error ? q.error.message : String(q.error) } })}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{t("files.mounts_error_hint")}</p>
      </div>
    );
  }

  const d = q.data!;
  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      <div className="flex flex-wrap items-center gap-2 border-y border-white/10 bg-card/40 px-4 py-2 text-xs text-muted-foreground">
        <HardDrive className="h-3.5 w-3.5" />
        <span className="font-medium text-foreground">{t("files.mounts_meta")}</span>
        <span>· {d.target.hostname}</span>
        {d.cached ? <span>· {t("files.mounts_cache_note", { vars: { ago: ago(d.probedAt) } })}</span> : null}
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => void fetchServerMounts(serverId, true).then(() => q.refetch())} title={t("files.mounts_refresh")}>
          <RefreshCw className={cn("h-3.5 w-3.5", q.isFetching && "animate-spin")} />
        </Button>
      </div>

      {d.transport === "error" && (
        <p className="mx-4 mt-2 flex items-start gap-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {d.note ?? t("files.mounts_error", { vars: { message: "SSH" } })}
        </p>
      )}
      {d.transport === "partial" && d.note && (
        <p className="mx-4 mt-2 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs">{d.note}</p>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-4 py-2">
        {d.entries.length === 0 && d.devices.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">{t("files.mounts_empty")}</p>
        ) : null}

        {d.entries.length > 0 && (
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-card/90 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="py-1.5 pr-3 font-medium">{t("files.mounts_col_mountpoint")}</th>
                <th className="py-1.5 pr-3 font-medium">{t("files.mounts_col_device")}</th>
                <th className="py-1.5 pr-3 font-medium">{t("files.mounts_col_fstype")}</th>
                <th className="py-1.5 pr-3 text-right font-medium">{t("files.list.size")}</th>
                <th className="py-1.5 pr-3 text-right font-medium">{t("files.mounts_col_used")}</th>
                <th className="py-1.5 pr-3 text-right font-medium">{t("files.mounts_col_avail")}</th>
                <th className="py-1.5" />
              </tr>
            </thead>
            <tbody>
              {d.entries.map((m) => {
                const match = m.mountpoint ? browsable.get(m.mountpoint) : undefined;
                return (
                  <tr key={`${m.device}:${m.mountpoint}`} className="border-t border-white/5">
                    <td className="py-1.5 pr-3 font-medium" dir="ltr" title={m.mountpoint ?? ""}>
                      {m.mountpoint ?? t("files.mounts_not_mounted")}
                    </td>
                    <td className="py-1.5 pr-3 text-muted-foreground" dir="ltr">
                      {m.device}
                    </td>
                    <td className="py-1.5 pr-3 text-muted-foreground">{m.fstype || "—"}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(m.sizeBytes)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">
                      {fmt(m.usedBytes)}
                      {m.usePct != null ? <span className="ml-1 text-xs text-muted-foreground">({m.usePct}%)</span> : null}
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{fmt(m.availBytes)}</td>
                    <td className="py-1.5 text-right">
                      {match ? (
                        <Button size="sm" variant="outline" onClick={() => onOpenRoot?.(match.slug)}>
                          {t("files.mounts_browse")}
                        </Button>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" title={t("files.mounts_browse_blocked")}>
                          <ShieldAlert className="h-3.5 w-3.5" /> {t("files.mounts_browse")}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {d.devices.length > 0 && (
          <details className="mt-3">
            <summary className="cursor-pointer text-xs text-muted-foreground">{t("files.mounts_meta")}</summary>
            <ul className="mt-2 space-y-1">
              {d.devices.map((dv) => (
                <li key={dv.device} className="flex flex-wrap items-baseline gap-x-3 text-xs" dir="ltr">
                  <span className="font-medium">{dv.device}</span>
                  <span className="text-muted-foreground">
                    {dv.deviceType}
                    {dv.fstype ? ` · ${dv.fstype}` : ""} · {fmt(dv.sizeBytes)}
                    {dv.mountpoint ? ` · ${dv.mountpoint}` : ""}
                  </span>
                  <span className="text-muted-foreground italic">{t("files.mounts_device_metadata")}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <p className="border-t border-white/10 px-4 py-2 text-[11px] text-muted-foreground">{t("files.mounts_agentless_note")}</p>
    </div>
  );
}
