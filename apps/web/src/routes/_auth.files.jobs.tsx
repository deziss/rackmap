/**
 * T5-FM-JOBS page: /files/jobs. It renders INSIDE the Files shell (which owns
 * the root picker and the feature gate); this route owns the jobs panel only.
 *
 * The shell decides filesEnabled; this page additionally gates on
 * me.features.backupEnabled — an install with files but no backup jobs shows
 * the honest "not enabled" card instead of hammering 404s (the same off-gate
 * the API routes answer with 404).
 */
import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { fetchMe, systemKeys } from "@/lib/queries";
import { filesKeys, fetchBackupJobs, fetchFileRoots, type BackupJobDto } from "@/lib/files-api";
import { useT } from "@/i18n/LangProvider";
import { JobsTable } from "@/components/files/jobs-table";
import { JobFormDialog } from "@/components/files/job-form";

export const Route = createFileRoute("/_auth/files/jobs")({
  component: JobsPanel,
});

function JobsPanel() {
  const t = useT();
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const backupEnabled = me?.features?.backupEnabled === true;
  // file.backup is the WRITE verb; reads ride file.read which this page already
  // required to be here at all. Hiding manage affordances for viewers is UI
  // sugar — the server enforces both verbs independently.
  const canManage = !!me?.can?.["file.backup"];

  const jobs = useQuery({
    queryKey: filesKeys.all.concat("jobs", "list"),
    queryFn: fetchBackupJobs,
    enabled: backupEnabled,
    refetchInterval: 30_000, // lastRun/nextRun age on their own; a light poll beats a websocket here
  });
  const roots = useQuery({ queryKey: filesKeys.roots(), queryFn: fetchFileRoots, staleTime: 15_000 });
  const [editing, setEditing] = useState<BackupJobDto | null | undefined>(undefined); // undefined = closed, null = new

  if (!backupEnabled) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="max-w-md space-y-3 text-center">
          <ShieldAlert className="mx-auto h-8 w-8 text-amber-400" />
          <h2 className="text-lg font-semibold">{t("files.jobs_off_title")}</h2>
          <p className="text-sm text-muted-foreground">{t("files.jobs_off_body")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-white/10 px-6 py-2">
        <span className="flex-1" />
        {canManage && (
          <button type="button" className="rounded-md border border-primary/50 bg-primary/10 px-3 py-1 text-xs font-semibold text-primary hover:bg-primary/20" onClick={() => setEditing(null)}>
            {t("files.jobs_new")}
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <JobsTable
          jobs={jobs.data?.jobs ?? []}
          loading={jobs.isPending}
          fetching={jobs.isFetching}
          canManage={canManage}
          onEdit={(j) => setEditing(j)}
          onRefresh={() => void jobs.refetch()}
        />
      </div>
      {editing !== undefined && (
        <JobFormDialog job={editing} roots={roots.data?.roots ?? []} onClose={() => setEditing(undefined)} />
      )}
    </div>
  );
}
