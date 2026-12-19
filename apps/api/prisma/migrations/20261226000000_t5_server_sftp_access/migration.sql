-- T5-FILES: hardened SFTP-only access account provisioned on a managed host.
CREATE TABLE "server_sftp_access" (
    "id" SERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "tenantId" INTEGER NOT NULL DEFAULT 1,
    "username" TEXT NOT NULL,
    "chrootDir" TEXT,
    "startDir" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "privateKeyEnc" TEXT NOT NULL,
    "fileRootId" INTEGER,
    "provisionedJson" TEXT,
    "status" TEXT NOT NULL DEFAULT 'provisioned',
    "provisionedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "server_sftp_access_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "server_sftp_access_serverId_key" ON "server_sftp_access"("serverId");

-- CreateIndex
CREATE INDEX "server_sftp_access_tenantId_idx" ON "server_sftp_access"("tenantId");

-- AddForeignKey
ALTER TABLE "server_sftp_access" ADD CONSTRAINT "server_sftp_access_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "server_sftp_access" ADD CONSTRAINT "server_sftp_access_fileRootId_fkey" FOREIGN KEY ("fileRootId") REFERENCES "file_root"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "server_sftp_access" ADD CONSTRAINT "server_sftp_access_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
