-- AlterTable
ALTER TABLE "StatusCheck" ADD COLUMN     "serviceId" INTEGER,
ADD COLUMN     "suppressedBy" TEXT,
ADD COLUMN     "windowId" INTEGER,
ALTER COLUMN "serverId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "alert_channel" ADD COLUMN     "quietHours" JSONB,
ADD COLUMN     "quietTimezone" TEXT NOT NULL DEFAULT 'UTC';

-- CreateTable
CREATE TABLE "maintenance_window" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'one_off',
    "recurrence" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "durationMinutes" INTEGER NOT NULL DEFAULT 60,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "scope" TEXT NOT NULL DEFAULT 'server',
    "suppressAlerts" BOOLEAN NOT NULL DEFAULT true,
    "suppressDependents" BOOLEAN NOT NULL DEFAULT true,
    "showOnStatusPages" BOOLEAN NOT NULL DEFAULT true,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "renotifiedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "maintenance_window_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_window_target" (
    "id" SERIAL NOT NULL,
    "windowId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" INTEGER NOT NULL,

    CONSTRAINT "maintenance_window_target_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_occurrence_target" (
    "id" SERIAL NOT NULL,
    "occurrenceId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" INTEGER NOT NULL,

    CONSTRAINT "maintenance_occurrence_target_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_occurrence" (
    "id" SERIAL NOT NULL,
    "windowId" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'server',
    "state" TEXT NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "maintenance_occurrence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_ack" (
    "id" SERIAL NOT NULL,
    "windowId" INTEGER,
    "occurrenceId" INTEGER,
    "dedupKey" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'window',
    "note" TEXT,
    "acknowledgedBy" TEXT NOT NULL,
    "acknowledgedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'active',

    CONSTRAINT "maintenance_ack_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "escalation_policy" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "initialDelayMinutes" INTEGER NOT NULL DEFAULT 0,
    "stepTimeoutMinutes" INTEGER NOT NULL DEFAULT 15,
    "maxCycles" INTEGER NOT NULL DEFAULT 1,
    "respectMaintenance" BOOLEAN NOT NULL DEFAULT true,
    "eventTypes" TEXT[] DEFAULT ARRAY['server_down', 'service_down', 'heartbeat_fail']::TEXT[],
    "filters" JSONB,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "escalation_policy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "escalation_step" (
    "id" SERIAL NOT NULL,
    "policyId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "targetKind" TEXT NOT NULL,
    "userId" TEXT,
    "channelId" INTEGER,
    "afterMinutes" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "escalation_step_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "escalation_run" (
    "id" SERIAL NOT NULL,
    "policyId" INTEGER NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "stepIndex" INTEGER NOT NULL DEFAULT 0,
    "cycle" INTEGER NOT NULL DEFAULT 1,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextAt" TIMESTAMP(3),
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "lastEventId" INTEGER,
    "suppressedCount" INTEGER NOT NULL DEFAULT 0,
    "serverId" INTEGER,
    "serviceId" INTEGER,
    "heartbeatId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "escalation_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "escalation_step_delivery" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "stepId" INTEGER,
    "position" INTEGER NOT NULL,
    "cycle" INTEGER NOT NULL DEFAULT 1,
    "targetKind" TEXT NOT NULL,
    "userId" TEXT,
    "channelId" INTEGER,
    "eventId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "escalation_step_delivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_page" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "headline" TEXT,
    "description" TEXT,
    "accentColor" TEXT,
    "logoUrl" TEXT,
    "visibility" TEXT NOT NULL DEFAULT 'public',
    "tokenHash" TEXT,
    "tokenEnc" TEXT,
    "tokenPrefix" TEXT,
    "showUptime" BOOLEAN NOT NULL DEFAULT true,
    "showHistory" BOOLEAN NOT NULL DEFAULT true,
    "showSsl" BOOLEAN NOT NULL DEFAULT true,
    "showHeartbeats" BOOLEAN NOT NULL DEFAULT true,
    "historyDays" INTEGER NOT NULL DEFAULT 90,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "status_page_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_page_component" (
    "id" SERIAL NOT NULL,
    "pageId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "serverId" INTEGER,
    "serviceId" INTEGER,
    "heartbeatId" INTEGER,
    "displayName" TEXT NOT NULL,
    "description" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "hidden" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "status_page_component_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "maintenance_window_enabled_startsAt_idx" ON "maintenance_window"("enabled", "startsAt");

-- CreateIndex
CREATE INDEX "maintenance_window_target_kind_targetId_idx" ON "maintenance_window_target"("kind", "targetId");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_window_target_windowId_kind_targetId_key" ON "maintenance_window_target"("windowId", "kind", "targetId");

-- CreateIndex
CREATE INDEX "maintenance_occurrence_target_kind_targetId_idx" ON "maintenance_occurrence_target"("kind", "targetId");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_occurrence_target_occurrenceId_kind_targetId_key" ON "maintenance_occurrence_target"("occurrenceId", "kind", "targetId");

-- CreateIndex
CREATE INDEX "maintenance_occurrence_windowId_startsAt_idx" ON "maintenance_occurrence"("windowId", "startsAt");

-- CreateIndex
CREATE INDEX "maintenance_occurrence_startsAt_endsAt_idx" ON "maintenance_occurrence"("startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "maintenance_ack_dedupKey_status_idx" ON "maintenance_ack"("dedupKey", "status");

-- CreateIndex
CREATE INDEX "maintenance_ack_windowId_idx" ON "maintenance_ack"("windowId");

-- CreateIndex
CREATE INDEX "maintenance_ack_occurrenceId_idx" ON "maintenance_ack"("occurrenceId");

-- CreateIndex
CREATE UNIQUE INDEX "escalation_policy_name_key" ON "escalation_policy"("name");

-- CreateIndex
CREATE INDEX "escalation_step_policyId_afterMinutes_idx" ON "escalation_step"("policyId", "afterMinutes");

-- CreateIndex
CREATE UNIQUE INDEX "escalation_step_policyId_position_key" ON "escalation_step"("policyId", "position");

-- CreateIndex
CREATE INDEX "escalation_run_status_nextAt_idx" ON "escalation_run"("status", "nextAt");

-- CreateIndex
CREATE INDEX "escalation_run_dedupKey_status_idx" ON "escalation_run"("dedupKey", "status");

-- CreateIndex
CREATE INDEX "escalation_step_delivery_runId_position_idx" ON "escalation_step_delivery"("runId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "status_page_slug_key" ON "status_page"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "status_page_tokenHash_key" ON "status_page"("tokenHash");

-- CreateIndex
CREATE INDEX "status_page_component_pageId_position_idx" ON "status_page_component"("pageId", "position");

-- CreateIndex
CREATE INDEX "status_page_component_serverId_idx" ON "status_page_component"("serverId");

-- CreateIndex
CREATE INDEX "status_page_component_serviceId_idx" ON "status_page_component"("serviceId");

-- CreateIndex
CREATE INDEX "status_page_component_heartbeatId_idx" ON "status_page_component"("heartbeatId");

-- CreateIndex
CREATE INDEX "StatusCheck_serviceId_checkedAt_idx" ON "StatusCheck"("serviceId", "checkedAt");

-- CreateIndex
CREATE INDEX "StatusCheck_windowId_idx" ON "StatusCheck"("windowId");

-- AddForeignKey
ALTER TABLE "StatusCheck" ADD CONSTRAINT "StatusCheck_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_window" ADD CONSTRAINT "maintenance_window_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_window_target" ADD CONSTRAINT "maintenance_window_target_windowId_fkey" FOREIGN KEY ("windowId") REFERENCES "maintenance_window"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_occurrence_target" ADD CONSTRAINT "maintenance_occurrence_target_occurrenceId_fkey" FOREIGN KEY ("occurrenceId") REFERENCES "maintenance_occurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_occurrence" ADD CONSTRAINT "maintenance_occurrence_windowId_fkey" FOREIGN KEY ("windowId") REFERENCES "maintenance_window"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_ack" ADD CONSTRAINT "maintenance_ack_windowId_fkey" FOREIGN KEY ("windowId") REFERENCES "maintenance_window"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_ack" ADD CONSTRAINT "maintenance_ack_occurrenceId_fkey" FOREIGN KEY ("occurrenceId") REFERENCES "maintenance_occurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_policy" ADD CONSTRAINT "escalation_policy_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_step" ADD CONSTRAINT "escalation_step_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "escalation_policy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_step" ADD CONSTRAINT "escalation_step_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_step" ADD CONSTRAINT "escalation_step_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "alert_channel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_run" ADD CONSTRAINT "escalation_run_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "escalation_policy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_step_delivery" ADD CONSTRAINT "escalation_step_delivery_runId_fkey" FOREIGN KEY ("runId") REFERENCES "escalation_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escalation_step_delivery" ADD CONSTRAINT "escalation_step_delivery_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "escalation_step"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_page" ADD CONSTRAINT "status_page_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_page_component" ADD CONSTRAINT "status_page_component_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "status_page"("id") ON DELETE CASCADE ON UPDATE CASCADE;
