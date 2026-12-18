-- CreateTable
CREATE TABLE "object_store_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "endpoint" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "pathStyle" BOOLEAN NOT NULL DEFAULT true,
    "prefix" TEXT NOT NULL DEFAULT 'backups',
    "accessKeyId" TEXT NOT NULL,
    "secretAccessKeyEnc" TEXT NOT NULL,
    "storageClass" TEXT NOT NULL DEFAULT '',
    "serverSideEncryption" TEXT NOT NULL DEFAULT '',
    "ssekmsKeyId" TEXT NOT NULL DEFAULT '',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "retentionDays" INTEGER NOT NULL DEFAULT 0,
    "lastVerifiedAt" TIMESTAMP(3),
    "lastVerifyStatus" TEXT,
    "lastVerifyMessage" TEXT,
    "lastVerifyWritable" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "object_store_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "backup_object_copy" (
    "id" SERIAL NOT NULL,
    "configId" INTEGER,
    "fileName" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "storeKind" TEXT NOT NULL,
    "storeLabel" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "etag" TEXT,
    "status" TEXT NOT NULL,
    "verifyNote" TEXT,
    "error" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "remoteDeletedAt" TIMESTAMP(3),

    CONSTRAINT "backup_object_copy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "backup_object_copy_fileName_key" ON "backup_object_copy"("fileName");

-- CreateIndex
CREATE INDEX "backup_object_copy_status_createdAt_idx" ON "backup_object_copy"("status", "createdAt");

-- CreateIndex
CREATE INDEX "backup_object_copy_storeKind_createdAt_idx" ON "backup_object_copy"("storeKind", "createdAt");

-- AddForeignKey
ALTER TABLE "backup_object_copy" ADD CONSTRAINT "backup_object_copy_configId_fkey" FOREIGN KEY ("configId") REFERENCES "object_store_config"("id") ON DELETE SET NULL ON UPDATE CASCADE;
