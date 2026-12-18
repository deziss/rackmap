-- AlterTable
ALTER TABLE "runbook_run" ADD COLUMN     "traceId" TEXT,
ADD COLUMN     "traceParent" TEXT,
ADD COLUMN     "traceParentUpstream" TEXT;

-- CreateIndex
CREATE INDEX "runbook_run_traceId_idx" ON "runbook_run"("traceId");
