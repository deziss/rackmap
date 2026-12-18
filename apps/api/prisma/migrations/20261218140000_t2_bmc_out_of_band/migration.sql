-- AlterTable
ALTER TABLE "Server" ADD COLUMN     "bmcAddress" TEXT,
ADD COLUMN     "bmcCredentialId" INTEGER;

-- CreateTable
CREATE TABLE "bmc_credential" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 0,
    "username" TEXT NOT NULL,
    "passwordEnc" TEXT,
    "tlsMode" TEXT,
    "redfishSystemId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bmc_credential_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bmc_credential_provider_idx" ON "bmc_credential"("provider");

-- CreateIndex
CREATE INDEX "Server_bmcCredentialId_idx" ON "Server"("bmcCredentialId");

-- AddForeignKey
ALTER TABLE "Server" ADD CONSTRAINT "Server_bmcCredentialId_fkey" FOREIGN KEY ("bmcCredentialId") REFERENCES "bmc_credential"("id") ON DELETE SET NULL ON UPDATE CASCADE;
