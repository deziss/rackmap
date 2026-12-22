-- T1-2: scheduled password/key rotation for legacy SSH hosts (policy, key history, password history).
-- CreateTable
CREATE TABLE "rotation_policy" (
    "id" SERIAL NOT NULL,
    "tenantId" INTEGER NOT NULL DEFAULT 1,
    "serverId" INTEGER NOT NULL,
    "policy_type" TEXT NOT NULL DEFAULT 'deploy_keypair',
    "schedule_cron" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "grace_minutes" INTEGER NOT NULL DEFAULT 1440,
    "retention" TEXT NOT NULL DEFAULT 'count',
    "retention_count" INTEGER NOT NULL DEFAULT 5,
    "retention_days" INTEGER NOT NULL DEFAULT 30,
    "authorized_keys_path" TEXT NOT NULL DEFAULT '%h/.ssh/authorized_keys',
    "sshPort" INTEGER,
    "last_rotated_at" TIMESTAMP(3),
    "next_run_at" TIMESTAMP(3),
    "last_status" TEXT,
    "last_error" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rotation_policy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rotation_key" (
    "id" SERIAL NOT NULL,
    "policy_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'current',
    "public_key" TEXT NOT NULL,
    "authorized_keys_path" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "key_type" TEXT NOT NULL DEFAULT 'ssh-ed25519',
    "private_key_enc" TEXT NOT NULL,
    "key_file_id" TEXT,
    "public_key_file_name" TEXT,
    "superseded_by" INTEGER,
    "superseded_at" TIMESTAMP(3),
    "grace_expires_at" TIMESTAMP(3),
    "new_ssh_port" INTEGER,
    "installed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rotation_key_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "server_rotated_password" (
    "id" SERIAL NOT NULL,
    "tenantId" INTEGER NOT NULL DEFAULT 1,
    "server_id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'current',
    "password_enc" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "superseded_by" INTEGER,
    "superseded_at" TIMESTAMP(3),
    "rotated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "server_rotated_password_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rotation_policy_serverId_key" ON "rotation_policy"("serverId");

-- CreateIndex
CREATE INDEX "rotation_policy_enabled_next_run_at_idx" ON "rotation_policy"("enabled", "next_run_at");

-- CreateIndex
CREATE INDEX "rotation_policy_tenantId_idx" ON "rotation_policy"("tenantId");

-- CreateIndex
CREATE INDEX "rotation_key_policy_id_status_idx" ON "rotation_key"("policy_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "rotation_key_policy_id_revision_key" ON "rotation_key"("policy_id", "revision");

-- CreateIndex
CREATE INDEX "server_rotated_password_server_id_status_idx" ON "server_rotated_password"("server_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "server_rotated_password_server_id_revision_key" ON "server_rotated_password"("server_id", "revision");

-- AddForeignKey
ALTER TABLE "rotation_policy" ADD CONSTRAINT "rotation_policy_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rotation_policy" ADD CONSTRAINT "rotation_policy_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rotation_key" ADD CONSTRAINT "rotation_key_policy_id_fkey" FOREIGN KEY ("policy_id") REFERENCES "rotation_policy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "server_rotated_password" ADD CONSTRAINT "server_rotated_password_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

