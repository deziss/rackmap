-- T5-FILES: FileRoot — the three kinds of registered storage root the Files page
-- may browse (local | s3 | ssh). Additive only: one new table, three back-relations
-- in Prisma that need no SQL on the other side (the FKs live here).
--
-- Uniqueness is (tenantId, name), deliberately NOT (name): two tenants may both
-- register "Backups" (T4-MSP form; do not "simplify" it back to name-only).
-- `slug` is globally unique because it appears in URLs, locks and audit rows.

-- CreateTable
CREATE TABLE "file_root" (
    "id" SERIAL NOT NULL,
    "tenantId" INTEGER NOT NULL DEFAULT 1,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "readOnly" BOOLEAN NOT NULL DEFAULT false,
    "localBasePath" TEXT,
    "s3ConfigId" INTEGER,
    "s3Prefix" TEXT,
    "serverId" INTEGER,
    "sshBasePath" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "lastProbeAt" TIMESTAMP(3),
    "lastProbeStatus" TEXT,
    "lastProbeMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_root_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "file_root_slug_key" ON "file_root"("slug");

-- CreateIndex
CREATE INDEX "file_root_tenantId_idx" ON "file_root"("tenantId");

-- CreateIndex
CREATE INDEX "file_root_kind_enabled_idx" ON "file_root"("kind", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "file_root_tenantId_name_key" ON "file_root"("tenantId", "name");

-- AddForeignKey
ALTER TABLE "file_root" ADD CONSTRAINT "file_root_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- Restrict: deleting the object-storage destination under a live root would
-- silently un-browsable it. The operator removes the root first.
ALTER TABLE "file_root" ADD CONSTRAINT "file_root_s3ConfigId_fkey" FOREIGN KEY ("s3ConfigId") REFERENCES "object_store_config"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- Cascade: when the managed server is hard-deleted the ssh root is meaningless.
ALTER TABLE "file_root" ADD CONSTRAINT "file_root_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
