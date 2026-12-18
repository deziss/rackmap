-- CreateTable
CREATE TABLE "compliance_policy" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "checkKind" TEXT NOT NULL,
    "checkArgs" JSONB NOT NULL DEFAULT '{}',
    "scope" TEXT NOT NULL DEFAULT 'all',
    "scopeValues" JSONB NOT NULL DEFAULT '[]',
    "severity" TEXT NOT NULL DEFAULT 'warning',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "compliance_policy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_check_result" (
    "id" BIGSERIAL NOT NULL,
    "policyId" INTEGER NOT NULL,
    "serverId" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '{}',
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "compliance_check_result_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_violation" (
    "id" BIGSERIAL NOT NULL,
    "policyId" INTEGER NOT NULL,
    "serverId" INTEGER NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '{}',
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,

    CONSTRAINT "compliance_violation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "compliance_policy_name_key" ON "compliance_policy"("name");

-- CreateIndex
CREATE INDEX "compliance_policy_enabled_deletedAt_idx" ON "compliance_policy"("enabled", "deletedAt");

-- CreateIndex
CREATE INDEX "compliance_policy_checkKind_idx" ON "compliance_policy"("checkKind");

-- CreateIndex
CREATE INDEX "compliance_check_result_serverId_checkedAt_idx" ON "compliance_check_result"("serverId", "checkedAt");

-- CreateIndex
CREATE INDEX "compliance_check_result_policyId_status_idx" ON "compliance_check_result"("policyId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "compliance_check_result_policyId_serverId_key" ON "compliance_check_result"("policyId", "serverId");

-- CreateIndex
CREATE INDEX "compliance_violation_policyId_resolvedAt_idx" ON "compliance_violation"("policyId", "resolvedAt");

-- CreateIndex
CREATE INDEX "compliance_violation_serverId_resolvedAt_idx" ON "compliance_violation"("serverId", "resolvedAt");

-- CreateIndex
CREATE INDEX "compliance_violation_detectedAt_idx" ON "compliance_violation"("detectedAt");

-- AddForeignKey
ALTER TABLE "compliance_policy" ADD CONSTRAINT "compliance_policy_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_policy" ADD CONSTRAINT "compliance_policy_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_check_result" ADD CONSTRAINT "compliance_check_result_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "compliance_policy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_check_result" ADD CONSTRAINT "compliance_check_result_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_violation" ADD CONSTRAINT "compliance_violation_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "compliance_policy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_violation" ADD CONSTRAINT "compliance_violation_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
