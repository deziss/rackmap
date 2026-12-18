-- AlterTable
ALTER TABLE "Server" ADD COLUMN     "cloud_provider_key" TEXT,
ADD COLUMN     "cloud_sync_managed" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "discovery_scan" (
    "id" SERIAL NOT NULL,
    "cidr" TEXT NOT NULL,
    "ports" JSONB NOT NULL,
    "sshBannerPorts" JSONB,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "totalAddresses" INTEGER NOT NULL DEFAULT 0,
    "totalProbes" INTEGER NOT NULL DEFAULT 0,
    "probesDone" INTEGER NOT NULL DEFAULT 0,
    "reachableCount" INTEGER NOT NULL DEFAULT 0,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discovery_scan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discovery_result" (
    "id" SERIAL NOT NULL,
    "scanId" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "reachable" BOOLEAN NOT NULL DEFAULT false,
    "errorCode" TEXT,
    "latencyMs" INTEGER,
    "sshBanner" TEXT,
    "reverseDns" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "promotionState" TEXT NOT NULL DEFAULT 'new',
    "promotedServerId" INTEGER,
    "knownServerId" INTEGER,

    CONSTRAINT "discovery_result_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discovery_ignored" (
    "id" SERIAL NOT NULL,
    "address" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "reason" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discovery_ignored_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_sync_config" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "cloudProviderId" INTEGER,
    "regions" JSONB,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "credentialEnc" TEXT,
    "endpointOverride" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "lastRunStatus" TEXT,
    "lastRunSummary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cloud_sync_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_sync_run" (
    "id" SERIAL NOT NULL,
    "configId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "trigger" TEXT NOT NULL DEFAULT 'manual',
    "createdBy" TEXT,
    "totalInstances" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "unchanged" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "absent" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "cloud_sync_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cloud_sync_result" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "instanceId" TEXT NOT NULL,
    "name" TEXT,
    "address" TEXT,
    "outcome" TEXT NOT NULL,
    "serverId" INTEGER,
    "reason" TEXT,

    CONSTRAINT "cloud_sync_result_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "discovery_scan_status_idx" ON "discovery_scan"("status");

-- CreateIndex
CREATE INDEX "discovery_scan_cidr_status_idx" ON "discovery_scan"("cidr", "status");

-- CreateIndex
CREATE INDEX "discovery_result_scanId_reachable_idx" ON "discovery_result"("scanId", "reachable");

-- CreateIndex
CREATE INDEX "discovery_result_address_idx" ON "discovery_result"("address");

-- CreateIndex
CREATE UNIQUE INDEX "discovery_result_scanId_address_port_key" ON "discovery_result"("scanId", "address", "port");

-- CreateIndex
CREATE UNIQUE INDEX "discovery_ignored_address_port_key" ON "discovery_ignored"("address", "port");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_sync_config_name_key" ON "cloud_sync_config"("name");

-- CreateIndex
CREATE INDEX "cloud_sync_config_provider_idx" ON "cloud_sync_config"("provider");

-- CreateIndex
CREATE INDEX "cloud_sync_run_configId_startedAt_idx" ON "cloud_sync_run"("configId", "startedAt");

-- CreateIndex
CREATE INDEX "cloud_sync_result_runId_outcome_idx" ON "cloud_sync_result"("runId", "outcome");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_sync_result_runId_instanceId_key" ON "cloud_sync_result"("runId", "instanceId");

-- AddForeignKey
ALTER TABLE "discovery_result" ADD CONSTRAINT "discovery_result_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "discovery_scan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_sync_config" ADD CONSTRAINT "cloud_sync_config_cloudProviderId_fkey" FOREIGN KEY ("cloudProviderId") REFERENCES "CloudProvider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_sync_run" ADD CONSTRAINT "cloud_sync_run_configId_fkey" FOREIGN KEY ("configId") REFERENCES "cloud_sync_config"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_sync_result" ADD CONSTRAINT "cloud_sync_result_runId_fkey" FOREIGN KEY ("runId") REFERENCES "cloud_sync_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;
