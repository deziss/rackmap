-- T5-FM-JOBS: scheduled file/directory backup jobs (docs/files.md §15), additive only.
--
--   file_backup_job  a cron-scheduled "copy this path, through these filters, into
--                    that directory" row: source/dest are FileRoot ids + root-relative
--                    paths (never absolute paths, never credentials), the filter is a
--                    parseFilterSpec()-normalised FilterSpec compiled at run time by the
--                    SAME compileFilter() the transfer UI previews with, and `stem`
--                    fixes the output-name prefix so renaming a job can never orphan
--                    or endanger the archives it already wrote.
--   file_backup_run  append-only execution history, incl. the overlap refusals
--                    ("skipped-overlap" lands on the job row, history stays honest on
--                    the run rows) and a SNAPSHOT of the filter spec each run actually
--                    used, so editing a job later cannot rewrite yesterday's record.
--
-- bytesIn/bytesOut are BIGINT: a backup set passes 2^31 easily and a wrapped Int is a
-- lie in a status column. Root FKs are RESTRICT (a job must not outlive its root and
-- the operator removes the job first); runs CASCADE (history belongs to the job).
-- No enum types: repo style for kind/mode/status-shaped columns.

-- CreateTable
CREATE TABLE "file_backup_job" (
    "id" SERIAL NOT NULL,
    "tenantId" INTEGER NOT NULL DEFAULT 1,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sourceRootId" INTEGER NOT NULL,
    "sourcePath" TEXT NOT NULL,
    "destRootId" INTEGER NOT NULL,
    "destPath" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'compressed',
    "format" TEXT NOT NULL DEFAULT 'tar.gz',
    "keep" INTEGER NOT NULL DEFAULT 14,
    "filtersJson" JSONB NOT NULL,
    "schedule" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT '',
    "optionsJson" JSONB,
    "stem" TEXT NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastError" TEXT,
    "lastOutput" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_backup_job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_backup_run" (
    "id" SERIAL NOT NULL,
    "jobId" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL,
    "matched" INTEGER,
    "copied" INTEGER,
    "skipped" INTEGER,
    "bytesIn" BIGINT,
    "bytesOut" BIGINT,
    "archiveKey" TEXT,
    "error" TEXT,
    "stopReason" TEXT,
    "filtersSnapshot" JSONB,
    "detailJson" JSONB,
    "detailTruncated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "file_backup_run_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "file_backup_job_tenantId_idx" ON "file_backup_job"("tenantId");

-- CreateIndex
CREATE INDEX "file_backup_job_enabled_nextRunAt_idx" ON "file_backup_job"("enabled", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "file_backup_job_tenantId_name_key" ON "file_backup_job"("tenantId", "name");

-- CreateIndex
CREATE INDEX "file_backup_run_jobId_startedAt_idx" ON "file_backup_run"("jobId", "startedAt");

-- AddForeignKey
ALTER TABLE "file_backup_job" ADD CONSTRAINT "file_backup_job_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_backup_job" ADD CONSTRAINT "file_backup_job_sourceRootId_fkey" FOREIGN KEY ("sourceRootId") REFERENCES "file_root"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_backup_job" ADD CONSTRAINT "file_backup_job_destRootId_fkey" FOREIGN KEY ("destRootId") REFERENCES "file_root"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_backup_run" ADD CONSTRAINT "file_backup_run_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "file_backup_job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

