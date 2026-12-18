-- AlterTable
ALTER TABLE "Server" ADD COLUMN     "rackFace" TEXT NOT NULL DEFAULT 'front',
ADD COLUMN     "rackId" INTEGER,
ADD COLUMN     "rackSize" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "rackUnitStart" INTEGER;

-- CreateTable
CREATE TABLE "Rack" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "locationId" INTEGER NOT NULL,
    "heightU" INTEGER NOT NULL DEFAULT 42,
    "depthMm" INTEGER,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Rack_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Rack_locationId_idx" ON "Rack"("locationId");

-- CreateIndex
CREATE UNIQUE INDEX "Rack_locationId_name_key" ON "Rack"("locationId", "name");

-- CreateIndex
CREATE INDEX "Server_rackId_idx" ON "Server"("rackId");

-- AddForeignKey
ALTER TABLE "Rack" ADD CONSTRAINT "Rack_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Server" ADD CONSTRAINT "Server_rackId_fkey" FOREIGN KEY ("rackId") REFERENCES "Rack"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
