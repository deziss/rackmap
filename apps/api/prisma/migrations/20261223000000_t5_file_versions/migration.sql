-- T5-FM-EDIT: the local version store (RESEARCH §3), the S3-versioning analogue
-- for RackMap-editable files. Two new tables, additive only:
--
--   file_entry   the mutable CURRENT pointer, keyed (rootId, pathHash) — literally
--                "versions keyed by root + path". contentHash/bytes/remoteMtime
--                are denormalised copies so the editor's If-Match check joins nothing.
--   file_version append-only log (put | delete-marker | restore); a DELETE of the
--                file is a ROW, not a removal, exactly like an S3 delete marker.
--
-- `currentVerId` is a plain Int, not an FK: FileVersion already FKs to FileEntry's
-- composite key, and FileEntry -> FileVersion would close a reference cycle Postgres
-- can only satisfy with deferred constraints. The service updates the pointer in the
-- same transaction as the version insert (see services/files/versions.ts).
--
-- Blobs live on disk under $FILES_PRIVATE_DIR/versions/blobs/<h[0:2]>/<h[2:4]>/<h>
-- (0400, O_EXCL, never rewritten) — content-addressed, dedup'd, and re-verified on
-- read. Nothing large ever enters Postgres.

-- CreateTable
CREATE TABLE "file_entry" (
    "rootId" INTEGER NOT NULL,
    "tenantId" INTEGER NOT NULL DEFAULT 1,
    "pathHash" TEXT NOT NULL,
    "displayPath" TEXT NOT NULL,
    "currentVerId" INTEGER,
    "contentHash" TEXT,
    "bytes" INTEGER,
    "remoteMtime" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_entry_pkey" PRIMARY KEY ("rootId","pathHash")
);

-- CreateTable
CREATE TABLE "file_version" (
    "id" SERIAL NOT NULL,
    "rootId" INTEGER NOT NULL,
    "pathHash" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "blobHash" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "op" TEXT NOT NULL,
    "blobRef" TEXT,
    "authorId" TEXT NOT NULL,
    "authorKind" TEXT NOT NULL,
    "causeVerId" INTEGER,
    "keepForever" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_version_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "file_entry_rootId_currentVerId_idx" ON "file_entry"("rootId", "currentVerId");

-- CreateIndex
CREATE INDEX "file_entry_tenantId_idx" ON "file_entry"("tenantId");

-- CreateIndex
CREATE INDEX "file_version_blobHash_idx" ON "file_version"("blobHash");

-- CreateIndex
CREATE INDEX "file_version_rootId_pathHash_createdAt_idx" ON "file_version"("rootId", "pathHash", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "file_version_rootId_pathHash_seq_key" ON "file_version"("rootId", "pathHash", "seq");

-- AddForeignKey
ALTER TABLE "file_entry" ADD CONSTRAINT "file_entry_rootId_fkey" FOREIGN KEY ("rootId") REFERENCES "file_root"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_entry" ADD CONSTRAINT "file_entry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_version" ADD CONSTRAINT "file_version_rootId_pathHash_fkey" FOREIGN KEY ("rootId", "pathHash") REFERENCES "file_entry"("rootId", "pathHash") ON DELETE CASCADE ON UPDATE CASCADE;

