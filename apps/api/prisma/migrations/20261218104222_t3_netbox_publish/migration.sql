-- CreateTable
CREATE TABLE "netbox_target" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "baseUrl" TEXT NOT NULL,
    "tokenEnc" TEXT,
    "siteMappingJson" JSONB,
    "deviceRoleName" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "netboxVersion" TEXT,
    "lastCheckAt" TIMESTAMP(3),
    "lastCheckOk" BOOLEAN,
    "lastCheckNote" TEXT,
    "lastSyncRunId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "netbox_target_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "netbox_object_map" (
    "id" SERIAL NOT NULL,
    "targetId" INTEGER NOT NULL,
    "objectType" TEXT NOT NULL,
    "localKey" TEXT NOT NULL,
    "remoteId" INTEGER NOT NULL,
    "remoteUrl" TEXT,
    "remoteLabel" TEXT,
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "netbox_object_map_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "netbox_sync_run" (
    "id" SERIAL NOT NULL,
    "targetId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "total" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "noops" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "deleteCandidates" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "requestedByEmail" TEXT,

    CONSTRAINT "netbox_sync_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "netbox_sync_item" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "objectType" TEXT NOT NULL,
    "localKey" TEXT NOT NULL,
    "localLabel" TEXT NOT NULL,
    "planned" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "remoteId" INTEGER,
    "reason" TEXT,
    "payload" JSONB,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "netbox_sync_item_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "netbox_target_name_key" ON "netbox_target"("name");

-- CreateIndex
CREATE INDEX "netbox_object_map_targetId_objectType_idx" ON "netbox_object_map"("targetId", "objectType");

-- CreateIndex
CREATE UNIQUE INDEX "netbox_object_map_targetId_objectType_localKey_key" ON "netbox_object_map"("targetId", "objectType", "localKey");

-- CreateIndex
CREATE INDEX "netbox_sync_run_targetId_startedAt_idx" ON "netbox_sync_run"("targetId", "startedAt");

-- CreateIndex
CREATE INDEX "netbox_sync_item_runId_order_idx" ON "netbox_sync_item"("runId", "order");

-- AddForeignKey
ALTER TABLE "netbox_object_map" ADD CONSTRAINT "netbox_object_map_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "netbox_target"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "netbox_sync_run" ADD CONSTRAINT "netbox_sync_run_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "netbox_target"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "netbox_sync_item" ADD CONSTRAINT "netbox_sync_item_runId_fkey" FOREIGN KEY ("runId") REFERENCES "netbox_sync_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;
