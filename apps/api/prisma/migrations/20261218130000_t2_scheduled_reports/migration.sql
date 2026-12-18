-- CreateTable
CREATE TABLE "report_definition" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "recipients" TEXT[],
    "formats" TEXT[] DEFAULT ARRAY['csv']::TEXT[],
    "schedule" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "scope" JSONB NOT NULL DEFAULT '{}',
    "lastRunAt" TIMESTAMP(3),
    "lastRunStatus" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "report_definition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_run" (
    "id" SERIAL NOT NULL,
    "definitionId" INTEGER,
    "definitionName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "trigger_kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "rowCount" INTEGER,
    "error" TEXT,
    "deliveryStatus" TEXT,
    "deliveryError" TEXT,
    "recipientsSnapshot" TEXT[],

    CONSTRAINT "report_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_artifact" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "format" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "report_artifact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "report_definition_name_key" ON "report_definition"("name");

-- CreateIndex
CREATE INDEX "report_definition_active_kind_idx" ON "report_definition"("active", "kind");

-- CreateIndex
CREATE INDEX "report_run_definitionId_startedAt_idx" ON "report_run"("definitionId", "startedAt");

-- CreateIndex
CREATE INDEX "report_run_startedAt_idx" ON "report_run"("startedAt");

-- CreateIndex
CREATE INDEX "report_artifact_runId_idx" ON "report_artifact"("runId");

-- CreateIndex
CREATE INDEX "report_artifact_createdAt_idx" ON "report_artifact"("createdAt");

-- AddForeignKey
ALTER TABLE "report_definition" ADD CONSTRAINT "report_definition_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_run" ADD CONSTRAINT "report_run_definitionId_fkey" FOREIGN KEY ("definitionId") REFERENCES "report_definition"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_artifact" ADD CONSTRAINT "report_artifact_runId_fkey" FOREIGN KEY ("runId") REFERENCES "report_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;
