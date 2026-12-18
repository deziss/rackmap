-- CreateTable
CREATE TABLE "disk_metric_sample" (
    "id" BIGSERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "mount" TEXT NOT NULL,
    "usedBytes" BIGINT NOT NULL,
    "totalBytes" BIGINT NOT NULL,
    "pct" INTEGER NOT NULL,
    "collectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "disk_metric_sample_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "load_metric_sample" (
    "id" BIGSERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "loadAvg1" DOUBLE PRECISION NOT NULL,
    "loadAvg5" DOUBLE PRECISION NOT NULL,
    "loadAvg15" DOUBLE PRECISION NOT NULL,
    "cores" INTEGER NOT NULL DEFAULT 1,
    "collectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "load_metric_sample_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "server_forecast" (
    "id" SERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "targetKey" TEXT NOT NULL DEFAULT '',
    "outcome" TEXT NOT NULL,
    "daysRemaining" DOUBLE PRECISION,
    "daysLo" DOUBLE PRECISION,
    "daysHi" DOUBLE PRECISION,
    "ratePerDay" DOUBLE PRECISION,
    "currentPct" DOUBLE PRECISION,
    "samplesUsed" INTEGER NOT NULL DEFAULT 0,
    "coveredDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "horizonSupported" BOOLEAN NOT NULL DEFAULT false,
    "limitation" TEXT,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "server_forecast_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "disk_metric_sample_serverId_mount_collectedAt_idx" ON "disk_metric_sample"("serverId", "mount", "collectedAt");

-- CreateIndex
CREATE INDEX "disk_metric_sample_serverId_collectedAt_idx" ON "disk_metric_sample"("serverId", "collectedAt");

-- CreateIndex
CREATE INDEX "disk_metric_sample_collectedAt_idx" ON "disk_metric_sample"("collectedAt");

-- CreateIndex
CREATE INDEX "load_metric_sample_serverId_collectedAt_idx" ON "load_metric_sample"("serverId", "collectedAt");

-- CreateIndex
CREATE INDEX "load_metric_sample_collectedAt_idx" ON "load_metric_sample"("collectedAt");

-- CreateIndex
CREATE INDEX "server_forecast_kind_outcome_daysRemaining_idx" ON "server_forecast"("kind", "outcome", "daysRemaining");

-- CreateIndex
CREATE INDEX "server_forecast_computedAt_idx" ON "server_forecast"("computedAt");

-- CreateIndex
CREATE UNIQUE INDEX "server_forecast_serverId_kind_targetKey_key" ON "server_forecast"("serverId", "kind", "targetKey");

-- AddForeignKey
ALTER TABLE "disk_metric_sample" ADD CONSTRAINT "disk_metric_sample_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "load_metric_sample" ADD CONSTRAINT "load_metric_sample_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "server_forecast" ADD CONSTRAINT "server_forecast_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
