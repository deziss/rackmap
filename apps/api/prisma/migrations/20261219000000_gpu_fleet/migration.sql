-- CreateTable
CREATE TABLE "gpu_metric_sample" (
    "id" BIGSERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "gpuIndex" INTEGER NOT NULL,
    "gpuUuid" TEXT,
    "uuidSource" TEXT NOT NULL DEFAULT 'index',
    "gpuName" TEXT NOT NULL,
    "vendor" TEXT NOT NULL DEFAULT 'unknown',
    "source" TEXT NOT NULL,
    "utilPct" DOUBLE PRECISION,
    "memUsedMb" DOUBLE PRECISION,
    "memTotalMb" DOUBLE PRECISION,
    "tempC" DOUBLE PRECISION,
    "powerWatts" DOUBLE PRECISION,
    "powerLimitWatts" DOUBLE PRECISION,
    "eccUncorrectable" INTEGER,
    "eccCorrectable" INTEGER,
    "xidCodes" JSONB,
    "xidCount" INTEGER,
    "nvlinkDown" INTEGER,
    "nvlinkTotal" INTEGER,
    "performanceState" TEXT,
    "procCount" INTEGER NOT NULL DEFAULT 0,
    "collectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gpu_metric_sample_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inference_endpoint" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "metricsPath" TEXT NOT NULL DEFAULT '/metrics',
    "models_path" TEXT,
    "backend" TEXT NOT NULL DEFAULT 'unknown',
    "serverId" INTEGER,
    "gpuTypeId" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "auth_token" TEXT,
    "lastStatus" TEXT NOT NULL DEFAULT 'unknown',
    "lastErrorCode" TEXT,
    "lastProbeAt" TIMESTAMP(3),
    "lastLatencyMs" INTEGER,
    "lastMetrics" JSONB,
    "lastCounters" JSONB,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inference_endpoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inference_sample" (
    "id" SERIAL NOT NULL,
    "endpointId" INTEGER NOT NULL,
    "backend" TEXT NOT NULL,
    "probedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "queueDepth" DOUBLE PRECISION,
    "kvCacheUtilPct" DOUBLE PRECISION,
    "tokensPerSec" DOUBLE PRECISION,
    "timeToFirstTokenMs" DOUBLE PRECISION,
    "runningRequests" DOUBLE PRECISION,
    "waitingRequests" DOUBLE PRECISION,
    "promptTokens" DOUBLE PRECISION,
    "generatedTokens" DOUBLE PRECISION,
    "modelCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "inference_sample_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gpu_price" (
    "id" SERIAL NOT NULL,
    "gpuTypeName" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "pricePerGpuHour" DOUBLE PRECISION NOT NULL,
    "source" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gpu_price_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "gpu_metric_sample_serverId_collectedAt_idx" ON "gpu_metric_sample"("serverId", "collectedAt");

-- CreateIndex
CREATE INDEX "gpu_metric_sample_serverId_gpuIndex_collectedAt_idx" ON "gpu_metric_sample"("serverId", "gpuIndex", "collectedAt");

-- CreateIndex
CREATE INDEX "gpu_metric_sample_collectedAt_idx" ON "gpu_metric_sample"("collectedAt");

-- CreateIndex
CREATE INDEX "inference_endpoint_serverId_idx" ON "inference_endpoint"("serverId");

-- CreateIndex
CREATE INDEX "inference_endpoint_gpuTypeId_idx" ON "inference_endpoint"("gpuTypeId");

-- CreateIndex
CREATE INDEX "inference_endpoint_deletedAt_idx" ON "inference_endpoint"("deletedAt");

-- CreateIndex
CREATE INDEX "inference_sample_endpointId_probedAt_idx" ON "inference_sample"("endpointId", "probedAt");

-- CreateIndex
CREATE UNIQUE INDEX "gpu_price_gpuTypeName_key" ON "gpu_price"("gpuTypeName");

-- AddForeignKey
ALTER TABLE "gpu_metric_sample" ADD CONSTRAINT "gpu_metric_sample_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inference_endpoint" ADD CONSTRAINT "inference_endpoint_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inference_endpoint" ADD CONSTRAINT "inference_endpoint_gpuTypeId_fkey" FOREIGN KEY ("gpuTypeId") REFERENCES "GpuType"("id") ON DELETE SET NULL ON UPDATE CASCADE;
