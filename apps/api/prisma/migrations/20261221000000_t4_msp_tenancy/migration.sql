-- T4-MSP tenancy: Tenant + per-tenant role assignments + narrowly-scoped
-- tenantId columns on client-owned rows (servers, services, locations, racks,
-- alert channels/events, BMC credentials, maintenance windows, runbooks+runs,
-- heartbeats, discovery scans/results, cloud-sync configs, compliance policies,
-- status pages) + a nullable tenant stamp on AuditLog.
--
-- Backfill: every existing row lands in the reserved `default` tenant (id 1),
-- created explicitly below so it exists BEFORE the foreign keys are added.
-- Users stay GLOBAL; per-tenant roles live in user_tenant_role.
-- While the `msp` licence flag is off nothing in the API reads tenantId.

-- DropIndex
DROP INDEX "Location_name_key";

-- DropIndex
DROP INDEX "cloud_sync_config_name_key";

-- DropIndex
DROP INDEX "compliance_policy_name_key";

-- DropIndex
DROP INDEX "runbook_name_key";

-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN     "tenantId" INTEGER;

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "Rack" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "Server" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "alert_channel" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "alert_event" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "bmc_credential" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "cloud_sync_config" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "compliance_policy" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "discovery_result" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "discovery_scan" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "heartbeat" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "maintenance_window" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "runbook" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "runbook_run" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "services" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "status_page" ADD COLUMN     "tenantId" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "tenant" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "brandingJson" TEXT NOT NULL DEFAULT '{}',
    "logoBytes" BYTEA,
    "logoContentType" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_tenant_role" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "tenantId" INTEGER NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_tenant_role_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tenant_slug_key" ON "tenant"("slug");

-- CreateIndex
CREATE INDEX "user_tenant_role_tenantId_idx" ON "user_tenant_role"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "user_tenant_role_userId_tenantId_key" ON "user_tenant_role"("userId", "tenantId");

-- CreateIndex
CREATE INDEX "AuditLog_tenantId_createdAt_idx" ON "AuditLog"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "Location_tenantId_idx" ON "Location"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "Location_tenantId_name_key" ON "Location"("tenantId", "name");

-- CreateIndex
CREATE INDEX "Rack_tenantId_idx" ON "Rack"("tenantId");

-- CreateIndex
CREATE INDEX "Server_tenantId_deletedAt_idx" ON "Server"("tenantId", "deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_sync_config_tenantId_name_key" ON "cloud_sync_config"("tenantId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "compliance_policy_tenantId_name_key" ON "compliance_policy"("tenantId", "name");

-- CreateIndex
CREATE INDEX "heartbeat_tenantId_idx" ON "heartbeat"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "runbook_tenantId_name_key" ON "runbook"("tenantId", "name");

-- CreateIndex
CREATE INDEX "services_tenantId_deleted_at_idx" ON "services"("tenantId", "deleted_at");

-- ── Backfill anchor: the reserved `default` tenant ───────────────────────────
-- Must run after CREATE TABLE "tenant" and before every tenantId foreign key,
-- because the ALTER TABLE ... ADD COLUMN statements above already stamped
-- existing rows with tenantId = 1.
INSERT INTO "tenant" ("id", "name", "slug", "brandingJson", "enabled", "createdAt", "updatedAt")
VALUES (1, 'Default', 'default', '{}', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- Reserve id 1 for the default tenant: the sequence restarts at 2.
SELECT setval(pg_get_serial_sequence('tenant', 'id'), 1, true);

-- AddForeignKey
ALTER TABLE "Location" ADD CONSTRAINT "Location_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Rack" ADD CONSTRAINT "Rack_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Server" ADD CONSTRAINT "Server_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "services" ADD CONSTRAINT "services_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_channel" ADD CONSTRAINT "alert_channel_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_event" ADD CONSTRAINT "alert_event_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "heartbeat" ADD CONSTRAINT "heartbeat_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runbook" ADD CONSTRAINT "runbook_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runbook_run" ADD CONSTRAINT "runbook_run_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_window" ADD CONSTRAINT "maintenance_window_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_page" ADD CONSTRAINT "status_page_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_policy" ADD CONSTRAINT "compliance_policy_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bmc_credential" ADD CONSTRAINT "bmc_credential_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discovery_scan" ADD CONSTRAINT "discovery_scan_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discovery_result" ADD CONSTRAINT "discovery_result_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cloud_sync_config" ADD CONSTRAINT "cloud_sync_config_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_tenant_role" ADD CONSTRAINT "user_tenant_role_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_tenant_role" ADD CONSTRAINT "user_tenant_role_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

