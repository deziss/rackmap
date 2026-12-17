-- AlterTable
ALTER TABLE "AccessRequest" ADD COLUMN     "maxTtlMinutes" INTEGER,
ADD COLUMN     "principals" TEXT,
ADD COLUMN     "source" TEXT,
ADD COLUMN     "sourceId" TEXT;

-- CreateTable
CREATE TABLE "ssh_ca_key" (
    "id" SERIAL NOT NULL,
    "keyType" TEXT NOT NULL,
    "bitSize" INTEGER,
    "fingerprint" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "privateKeyEnc" TEXT NOT NULL,
    "caId" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "retiredAt" TIMESTAMP(3),
    "requireSourceIp" BOOLEAN NOT NULL DEFAULT false,
    "requireKeyVerification" BOOLEAN NOT NULL DEFAULT true,
    "nextSerial" BIGINT NOT NULL DEFAULT 1,
    "ttlMinutes" INTEGER NOT NULL DEFAULT 480,
    "extensionsJson" TEXT NOT NULL DEFAULT '["permit-pty","permit-agent-forwarding","permit-port-forwarding","permit-X11-forwarding"]',
    "rotatedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "retiredById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ssh_ca_key_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ssh_user_certificate" (
    "id" SERIAL NOT NULL,
    "caId" INTEGER NOT NULL,
    "userId" TEXT,
    "serverId" INTEGER,
    "requestId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'active',
    "certificate" TEXT NOT NULL,
    "keyFingerprint" TEXT NOT NULL,
    "principals" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "serial" BIGINT NOT NULL,
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validTo" TIMESTAMP(3) NOT NULL,
    "ttlMinutes" INTEGER NOT NULL,
    "extensionsJson" TEXT NOT NULL DEFAULT '[]',
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ssh_user_certificate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_ssh_public_key" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "label" TEXT,
    "keyType" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'unverified',
    "verifiedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_ssh_public_key_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ssh_session_record" (
    "id" SERIAL NOT NULL,
    "slug" TEXT NOT NULL,
    "serverId" INTEGER,
    "hostname" TEXT,
    "targetHost" TEXT,
    "targetUser" TEXT,
    "actorId" TEXT,
    "actorEmail" TEXT,
    "serverUsername" TEXT,
    "actorRole" TEXT,
    "authBasis" TEXT NOT NULL,
    "accessRequestId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'recording',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,
    "cols" INTEGER NOT NULL DEFAULT 80,
    "rows" INTEGER NOT NULL DEFAULT 24,
    "width" INTEGER NOT NULL DEFAULT 80,
    "height" INTEGER NOT NULL DEFAULT 24,
    "idleTimeoutMs" INTEGER,
    "maxSessionMs" INTEGER,
    "ip" TEXT,
    "headerJson" TEXT NOT NULL DEFAULT '{}',
    "fileName" TEXT,
    "fileSizeBytes" INTEGER,
    "commandCount" INTEGER NOT NULL DEFAULT 0,
    "blockedCount" INTEGER NOT NULL DEFAULT 0,
    "inputBytes" INTEGER NOT NULL DEFAULT 0,
    "outputBytes" INTEGER NOT NULL DEFAULT 0,
    "closedAt" TIMESTAMP(3),
    "purgedAt" TIMESTAMP(3),

    CONSTRAINT "ssh_session_record_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ssh_session_command" (
    "id" BIGSERIAL NOT NULL,
    "sessionId" INTEGER NOT NULL,
    "offsetSec" DOUBLE PRECISION NOT NULL,
    "line" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "matchedRuleIds" TEXT NOT NULL DEFAULT '',
    "ruleAction" TEXT,
    "actorId" TEXT,
    "serverId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ssh_session_command_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ssh_command_rule" (
    "id" SERIAL NOT NULL,
    "pattern" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'fixed',
    "action" TEXT NOT NULL DEFAULT 'block',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "adminOnly" BOOLEAN NOT NULL DEFAULT true,
    "description" TEXT,
    "builtinKey" TEXT,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ssh_command_rule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ssh_ca_key_fingerprint_key" ON "ssh_ca_key"("fingerprint");

-- CreateIndex
CREATE INDEX "ssh_ca_key_status_idx" ON "ssh_ca_key"("status");

-- CreateIndex
CREATE INDEX "ssh_user_certificate_userId_validTo_idx" ON "ssh_user_certificate"("userId", "validTo");

-- CreateIndex
CREATE INDEX "ssh_user_certificate_serverId_idx" ON "ssh_user_certificate"("serverId");

-- CreateIndex
CREATE INDEX "ssh_user_certificate_keyFingerprint_idx" ON "ssh_user_certificate"("keyFingerprint");

-- CreateIndex
CREATE INDEX "ssh_user_certificate_status_validTo_idx" ON "ssh_user_certificate"("status", "validTo");

-- CreateIndex
CREATE INDEX "user_ssh_public_key_userId_idx" ON "user_ssh_public_key"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_ssh_public_key_userId_fingerprint_key" ON "user_ssh_public_key"("userId", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "ssh_session_record_slug_key" ON "ssh_session_record"("slug");

-- CreateIndex
CREATE INDEX "ssh_session_record_serverId_startedAt_idx" ON "ssh_session_record"("serverId", "startedAt");

-- CreateIndex
CREATE INDEX "ssh_session_record_actorId_startedAt_idx" ON "ssh_session_record"("actorId", "startedAt");

-- CreateIndex
CREATE INDEX "ssh_session_record_status_startedAt_idx" ON "ssh_session_record"("status", "startedAt");

-- CreateIndex
CREATE INDEX "ssh_session_record_startedAt_idx" ON "ssh_session_record"("startedAt");

-- CreateIndex
CREATE INDEX "ssh_session_command_sessionId_offsetSec_idx" ON "ssh_session_command"("sessionId", "offsetSec");

-- CreateIndex
CREATE INDEX "ssh_session_command_createdAt_idx" ON "ssh_session_command"("createdAt");

-- CreateIndex
CREATE INDEX "ssh_session_command_action_createdAt_idx" ON "ssh_session_command"("action", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ssh_command_rule_builtinKey_key" ON "ssh_command_rule"("builtinKey");

-- CreateIndex
CREATE INDEX "ssh_command_rule_enabled_action_idx" ON "ssh_command_rule"("enabled", "action");

-- CreateIndex
CREATE INDEX "AccessRequest_source_sourceId_idx" ON "AccessRequest"("source", "sourceId");

-- AddForeignKey
ALTER TABLE "ssh_ca_key" ADD CONSTRAINT "ssh_ca_key_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_ca_key" ADD CONSTRAINT "ssh_ca_key_retiredById_fkey" FOREIGN KEY ("retiredById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_user_certificate" ADD CONSTRAINT "ssh_user_certificate_caId_fkey" FOREIGN KEY ("caId") REFERENCES "ssh_ca_key"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_user_certificate" ADD CONSTRAINT "ssh_user_certificate_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_user_certificate" ADD CONSTRAINT "ssh_user_certificate_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_user_certificate" ADD CONSTRAINT "ssh_user_certificate_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "AccessRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_ssh_public_key" ADD CONSTRAINT "user_ssh_public_key_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_session_record" ADD CONSTRAINT "ssh_session_record_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_session_record" ADD CONSTRAINT "ssh_session_record_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_session_record" ADD CONSTRAINT "ssh_session_record_accessRequestId_fkey" FOREIGN KEY ("accessRequestId") REFERENCES "AccessRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssh_session_command" ADD CONSTRAINT "ssh_session_command_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ssh_session_record"("id") ON DELETE CASCADE ON UPDATE CASCADE;
