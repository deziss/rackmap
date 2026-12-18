-- CreateTable
CREATE TABLE "iac_run" (
    "id" SERIAL NOT NULL,
    "planId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'plan',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "documentHash" TEXT NOT NULL,
    "planDocument" JSONB,
    "pruneEnabled" BOOLEAN NOT NULL DEFAULT false,
    "plannedCounts" JSONB NOT NULL DEFAULT '{}',
    "appliedCounts" JSONB NOT NULL DEFAULT '{}',
    "requestedByEmail" TEXT,
    "error" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "iac_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iac_run_item" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "planned" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "iac_run_item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "iac_managed" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "rowId" INTEGER NOT NULL,
    "objKey" TEXT NOT NULL,
    "appliedByEmail" TEXT,
    "runId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "iac_managed_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "iac_run_planId_key" ON "iac_run"("planId");

-- CreateIndex
CREATE INDEX "iac_run_startedAt_idx" ON "iac_run"("startedAt");

-- CreateIndex
CREATE INDEX "iac_run_item_runId_order_idx" ON "iac_run_item"("runId", "order");

-- CreateIndex
CREATE INDEX "iac_managed_kind_objKey_idx" ON "iac_managed"("kind", "objKey");

-- CreateIndex
CREATE UNIQUE INDEX "iac_managed_kind_rowId_key" ON "iac_managed"("kind", "rowId");

-- AddForeignKey
ALTER TABLE "iac_run_item" ADD CONSTRAINT "iac_run_item_runId_fkey" FOREIGN KEY ("runId") REFERENCES "iac_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;
