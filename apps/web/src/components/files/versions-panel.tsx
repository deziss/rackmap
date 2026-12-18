import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileClock, History, Pin, PinOff, RotateCcw, AlertTriangle, GitCompare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/LangProvider";
import { fmtBytes, fmtDateTime } from "@/i18n/format";
import { getActiveLocale } from "@/i18n/t";
import { cn } from "@/lib/utils";
import { ApiError } from "@/lib/api";
import {
  fetchVersions,
  fetchDiff,
  restoreVersion,
  pinVersion,
  versionHistoryKey,
  versionRawUrl,
  type VersionRow,
  type DiffHunk,
} from "@/lib/files-api";

/**
 * T5-FM-EDIT §6: version history for one path.
 *
 * Rows are the S3-object-version analogue: a delete shows as a `(deleted)`
 * row rather than erasing the log, a restore is a NEW row naming its cause,
 * and a pruned version still lists (the server says `blobPresent:false` via
 * the metadata route) — history must never silently shrink.
 *
 * The diff renders the SERVER's structuredPatch JSON (add/remove lines only,
 * no external viewer, no client-side diffing of untrusted content).
 */

interface Props {
  ident: string;
  path: string;
  rootReadOnly: boolean;
  canWrite: boolean;
  /** Current pointer version id (to mark `current`; the server says it too — this just highlights). */
  onOpenVersion?: (verId: number) => void;
  onRestored?: () => void;
}

export function VersionsPanel({ ident, path, rootReadOnly, canWrite, onOpenVersion, onRestored }: Props) {
  const t = useT();
  const locale = getActiveLocale();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<number | null>(null);
  const [vsA, setVsA] = useState<number | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<VersionRow | null>(null);

  const q = useQuery({
    queryKey: versionHistoryKey(ident, path),
    queryFn: () => fetchVersions(ident, path),
    refetchInterval: 60_000,
  });
  const diffOn = vsA != null && selected != null && vsA !== selected;
  const diff = useQuery({
    queryKey: [...versionHistoryKey(ident, path), "diff", vsA, selected],
    queryFn: () => fetchDiff(ident, path, vsA!, selected!),
    enabled: diffOn,
  });

  const restore = useMutation({
    mutationFn: (v: VersionRow) => restoreVersion(ident, v.id, path),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: versionHistoryKey(ident, path) });
      void qc.invalidateQueries({ queryKey: ["files", "list", ident] });
      setConfirmRestore(null);
      onRestored?.();
    },
  });
  const pin = useMutation({
    mutationFn: (v: VersionRow) => pinVersion(ident, path, v.id, !v.keepForever),
    onSuccess: () => void qc.invalidateQueries({ queryKey: versionHistoryKey(ident, path) }),
  });

  const versions = q.data?.versions ?? [];
  const current = useMemo(() => versions.find((v) => v.current), [versions]);

  if (q.isPending) {
    return (
      <div className="space-y-2 p-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  }
  if (q.error) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-destructive">
        <AlertTriangle className="h-4 w-4" />
        {q.error instanceof Error ? q.error.message : String(q.error)}
      </div>
    );
  }
  if (!q.data || versions.length === 0) {
    return <div className="p-4 text-sm text-muted-foreground">{t("files.versions.none")}</div>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-xs text-muted-foreground">
        <FileClock className="h-4 w-4" />
        {t("files.versions.title")}
        <span className="ml-auto tabular-nums">{versions.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full text-xs">
          <tbody>
            {versions.map((v) => (
              <tr
                key={v.id}
                className={cn(
                  "border-t border-white/5 cursor-pointer hover:bg-white/5",
                  selected === v.id && "bg-white/5",
                  v.current && "border-l-2 border-l-primary",
                )}
                onClick={() => setSelected((s) => (s === v.id ? null : v.id))}
              >
                <td className="px-3 py-1.5 align-top">
                  <div className="flex items-center gap-1.5">
                    <span className="tabular-nums font-semibold">v{v.seq}</span>
                    {v.current && <Badge variant="outline" className="text-[10px]">{t("files.versions.current")}</Badge>}
                    {v.deleted && <Badge variant="outline" className="text-[10px] text-amber-400">{t("files.versions.deleted_row")}</Badge>}
                    {v.keepForever && <Pin className="h-3 w-3 text-amber-400" />}
                    {v.op === "restore" && <RotateCcw className="h-3 w-3 text-sky-400" />}
                  </div>
                  <div className="text-muted-foreground">
                    {fmtDateTime(locale, v.createdAt)} · {fmtBytes(locale, v.bytes)}
                  </div>
                  <div className="text-muted-foreground">
                    {v.authorKind === "user" ? v.authorId : t(`files.versions.kind.${v.authorKind.replaceAll("-", "_")}`)}
                    {v.causeVerId != null && <span> · {t("files.versions.from")} v{versions.find((x) => x.id === v.causeVerId)?.seq ?? "?"}</span>}
                  </div>
                </td>
                <td className="px-2 py-1.5 align-top text-right whitespace-nowrap">
                  <div className="flex flex-col items-end gap-1">
                    <div className="flex gap-0.5">
                      <button
                        className="p-1 text-muted-foreground hover:text-foreground"
                        title={t(vsA === v.id ? "files.versions.diff_base_off" : "files.versions.diff_base")}
                        onClick={(e) => {
                          e.stopPropagation();
                          setVsA((a) => (a === v.id ? null : v.id));
                        }}
                      >
                        <GitCompare className={cn("h-3.5 w-3.5", vsA === v.id && "text-primary")} />
                      </button>
                      {canWrite && !rootReadOnly && (
                        <button
                          className="p-1 text-muted-foreground hover:text-foreground"
                          title={t(v.keepForever ? "files.versions.unpin" : "files.versions.pin")}
                          onClick={(e) => {
                            e.stopPropagation();
                            pin.mutate(v);
                          }}
                        >
                          {v.keepForever ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                        </button>
                      )}
                      {canWrite && !rootReadOnly && !v.deleted && v.op !== "delete-marker" && (
                        <button
                          className="p-1 text-muted-foreground hover:text-foreground"
                          title={t("files.versions.restore")}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmRestore(v);
                          }}
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    {onOpenVersion && (
                      <button
                        className="text-[11px] text-primary hover:underline"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenVersion(v.id);
                        }}
                      >
                        {t("files.versions.open")}
                      </button>
                    )}
                    <a
                      className="text-[11px] text-muted-foreground hover:underline"
                      href={versionRawUrl(ident, v.id, path)}
                      download={`v${v.seq}`}
                      onClick={(e) => e.stopPropagation()}
                      title={t("files.versions.download")}
                    >
                      {fmtBytes(locale, v.bytes)}
                    </a>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {diffOn && (
        <div className="max-h-[40%] overflow-auto border-t border-white/10 bg-black/20">
          <div className="sticky top-0 flex items-center gap-2 bg-card/95 px-3 py-1.5 text-xs backdrop-blur">
            <History className="h-3.5 w-3.5" />
            {t("files.versions.diff_against")}
            <span className="text-muted-foreground">
              {diff.data ? `${diff.data.oldFileName} → ${diff.data.newFileName}` : "…"}
            </span>
            <span className="ml-auto text-muted-foreground">
              {diff.isFetching ? t("common.btn_saving") : diff.data ? `+${diff.data.added} −${diff.data.removed}${diff.data.truncated ? ` · ${t("files.versions.truncated")}` : ""}` : ""}
            </span>
          </div>
          {diff.error ? (
            <div className="p-3 text-xs text-amber-400">{diff.error instanceof Error ? diff.error.message : String(diff.error)}</div>
          ) : diff.data ? (
            diff.data.identical ? (
              <div className="p-3 text-xs text-muted-foreground">{t("files.versions.identical")}</div>
            ) : (
              diff.data.hunks.map((h, i) => <Hunk key={i} hunk={h} />)
            )
          ) : null}
        </div>
      )}

      {confirmRestore && (
        <div className="border-t border-white/10 bg-card p-3 text-xs">
          <div className="mb-2">{t("files.versions.restore_confirm", { vars: { seq: String(confirmRestore.seq), when: fmtDateTime(locale, confirmRestore.createdAt) } })}</div>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={restore.isPending} onClick={() => restore.mutate(confirmRestore)}>
              {t("files.versions.restore")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmRestore(null)}>
              {t("common.btn_cancel")}
            </Button>
            {restore.error && <span className="self-center text-destructive">{restore.error instanceof ApiError ? restore.error.message : String(restore.error)}</span>}
          </div>
        </div>
      )}
      {current == null && <div className="px-3 py-2 text-[10px] text-muted-foreground">{t("files.versions.detached_hint")}</div>}
    </div>
  );
}

/** Unified hunk: prefixes come from the server; this only colours them. */
function Hunk({ hunk }: { hunk: DiffHunk }) {
  return (
    <div className="font-mono text-[11px] leading-4">
      <div className="px-3 py-0.5 text-sky-400/80">
        @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
      </div>
      {hunk.lines.map((line, i) => (
        <div
          key={i}
          className={cn(
            "whitespace-pre-wrap px-3",
            line.startsWith("+") && "bg-emerald-500/10 text-emerald-300",
            line.startsWith("-") && "bg-red-500/10 text-red-300",
            !line.startsWith("+") && !line.startsWith("-") && "text-muted-foreground",
          )}
        >
          {line === "" ? " " : line}
        </div>
      ))}
    </div>
  );
}
