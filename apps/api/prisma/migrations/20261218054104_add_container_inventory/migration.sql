-- CreateTable
CREATE TABLE "server_container_status" (
    "id" SERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "runtimes" JSONB NOT NULL DEFAULT '[]',
    "containerCount" INTEGER NOT NULL DEFAULT 0,
    "runningCount" INTEGER NOT NULL DEFAULT 0,
    "storedTruncated" BOOLEAN NOT NULL DEFAULT false,
    "outputTruncated" BOOLEAN NOT NULL DEFAULT false,
    "ranAsRoot" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "reasonDetail" TEXT,
    "notes" JSONB NOT NULL DEFAULT '[]',
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "server_container_status_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "container_record" (
    "id" SERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "runtime" TEXT NOT NULL,
    "containerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "imageBase" TEXT,
    "imageTag" TEXT,
    "state" TEXT NOT NULL,
    "statusLine" TEXT,
    "health" TEXT,
    "restarts" INTEGER,
    "startedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3),
    "ports" JSONB NOT NULL DEFAULT '[]',
    "mounts" JSONB NOT NULL DEFAULT '[]',
    "composeProject" TEXT,
    "composeDir" TEXT,
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "container_record_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "container_change" (
    "id" SERIAL NOT NULL,
    "serverId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "runtime" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "containerId" TEXT,
    "restartDelta" INTEGER,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "container_change_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "server_container_status_serverId_key" ON "server_container_status"("serverId");

-- CreateIndex
CREATE INDEX "container_record_serverId_idx" ON "container_record"("serverId");

-- CreateIndex
CREATE INDEX "container_record_image_idx" ON "container_record"("image");

-- CreateIndex
CREATE INDEX "container_record_name_idx" ON "container_record"("name");

-- CreateIndex
CREATE INDEX "container_record_state_idx" ON "container_record"("state");

-- CreateIndex
CREATE INDEX "container_record_restarts_idx" ON "container_record"("restarts");

-- CreateIndex
CREATE INDEX "container_record_composeProject_idx" ON "container_record"("composeProject");

-- CreateIndex
CREATE UNIQUE INDEX "container_record_serverId_runtime_containerId_key" ON "container_record"("serverId", "runtime", "containerId");

-- CreateIndex
CREATE INDEX "container_change_serverId_detectedAt_idx" ON "container_change"("serverId", "detectedAt");

-- CreateIndex
CREATE INDEX "container_change_detectedAt_idx" ON "container_change"("detectedAt");

-- CreateIndex
CREATE INDEX "container_change_kind_idx" ON "container_change"("kind");

-- AddForeignKey
ALTER TABLE "server_container_status" ADD CONSTRAINT "server_container_status_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "container_record" ADD CONSTRAINT "container_record_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "container_change" ADD CONSTRAINT "container_change_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "Server"("id") ON DELETE CASCADE ON UPDATE CASCADE;
