-- AlterTable
ALTER TABLE "runbook" ADD COLUMN     "webhookDispatchable" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "webhook_endpoint" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "secretEnc" TEXT,
    "urlHint" TEXT,
    "hasSecret" BOOLEAN NOT NULL DEFAULT false,
    "events" TEXT[],
    "filters" JSONB,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "quietHours" JSONB,
    "quietTimezone" TEXT NOT NULL DEFAULT 'UTC',
    "maxAttempts" INTEGER NOT NULL DEFAULT 4,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "lastSuccessAt" TIMESTAMP(3),
    "lastFailureAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_endpoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_delivery" (
    "id" SERIAL NOT NULL,
    "endpointId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'event',
    "alertEventId" INTEGER,
    "testPayload" JSONB,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 4,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedBy" TEXT,
    "lockedUntil" TIMESTAMP(3),
    "lastStatusCode" INTEGER,
    "lastLatencyMs" INTEGER,
    "responseBody" TEXT,
    "lastError" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_delivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_source" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "tokenPrefix" TEXT,
    "secretEnc" TEXT,
    "secretHint" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "matchField" TEXT NOT NULL DEFAULT 'none',
    "matchPath" TEXT,
    "noteTemplate" TEXT,
    "tagIds" INTEGER[],
    "runbookId" INTEGER,
    "runbookParams" JSONB,
    "dedupePath" TEXT,
    "maxBodyBytes" INTEGER,
    "requireSignature" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_source_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_inbound" (
    "id" SERIAL NOT NULL,
    "sourceId" INTEGER NOT NULL,
    "dedupeHash" TEXT,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "statusCode" INTEGER NOT NULL DEFAULT 200,
    "contentType" TEXT,
    "contentLength" INTEGER,
    "bodyTruncated" BOOLEAN NOT NULL DEFAULT false,
    "rawBody" TEXT,
    "payload" JSONB,
    "headers" JSONB,
    "remoteIp" TEXT,
    "userAgent" TEXT,
    "deliveryId" TEXT,
    "matchedServerId" INTEGER,
    "actions" JSONB,
    "runbookRunId" INTEGER,
    "latencyMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_inbound_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_inbound_attempt" (
    "id" SERIAL NOT NULL,
    "inboundId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "detail" TEXT,
    "serverId" INTEGER,
    "runbookRunId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_inbound_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_endpoint_name_key" ON "webhook_endpoint"("name");

-- CreateIndex
CREATE INDEX "webhook_endpoint_enabled_idx" ON "webhook_endpoint"("enabled");

-- CreateIndex
CREATE INDEX "webhook_delivery_status_nextAttemptAt_idx" ON "webhook_delivery"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "webhook_delivery_endpointId_createdAt_idx" ON "webhook_delivery"("endpointId", "createdAt");

-- CreateIndex
CREATE INDEX "webhook_delivery_alertEventId_idx" ON "webhook_delivery"("alertEventId");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_source_name_key" ON "webhook_source"("name");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_source_tokenHash_key" ON "webhook_source"("tokenHash");

-- CreateIndex
CREATE INDEX "webhook_source_enabled_idx" ON "webhook_source"("enabled");

-- CreateIndex
CREATE INDEX "webhook_inbound_sourceId_createdAt_idx" ON "webhook_inbound"("sourceId", "createdAt");

-- CreateIndex
CREATE INDEX "webhook_inbound_createdAt_idx" ON "webhook_inbound"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_inbound_sourceId_dedupeHash_key" ON "webhook_inbound"("sourceId", "dedupeHash");

-- CreateIndex
CREATE INDEX "webhook_inbound_attempt_inboundId_idx" ON "webhook_inbound_attempt"("inboundId");

-- AddForeignKey
ALTER TABLE "webhook_endpoint" ADD CONSTRAINT "webhook_endpoint_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "webhook_endpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_source" ADD CONSTRAINT "webhook_source_runbookId_fkey" FOREIGN KEY ("runbookId") REFERENCES "runbook"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_source" ADD CONSTRAINT "webhook_source_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_inbound" ADD CONSTRAINT "webhook_inbound_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "webhook_source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_inbound_attempt" ADD CONSTRAINT "webhook_inbound_attempt_inboundId_fkey" FOREIGN KEY ("inboundId") REFERENCES "webhook_inbound"("id") ON DELETE CASCADE ON UPDATE CASCADE;
