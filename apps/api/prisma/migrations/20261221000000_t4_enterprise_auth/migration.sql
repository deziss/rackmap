-- AlterTable
ALTER TABLE "user" ADD COLUMN     "mfaDeadlineAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "idp_connection" (
    "id" SERIAL NOT NULL,
    "providerId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "issuer" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "secretEnc" TEXT,
    "scopes" TEXT NOT NULL DEFAULT 'openid email profile',
    "subjectClaim" TEXT NOT NULL DEFAULT 'sub',
    "groupClaim" TEXT NOT NULL DEFAULT 'groups',
    "jitUpdateProfile" BOOLEAN NOT NULL DEFAULT true,
    "lastCheckAt" TIMESTAMP(3),
    "lastCheckOk" BOOLEAN,
    "lastCheckNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "idp_connection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "external_identity" (
    "id" SERIAL NOT NULL,
    "idpId" INTEGER NOT NULL,
    "externalId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastLoginAt" TIMESTAMP(3),
    "lastGroupsJson" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_identity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idp_group_mapping" (
    "id" SERIAL NOT NULL,
    "idpId" INTEGER NOT NULL,
    "groupValue" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "precedence" INTEGER NOT NULL DEFAULT 0,
    "allowSuperAdmin" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "idp_group_mapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scim_token" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "display" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scim_token_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_policy" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "ssoEnforced" BOOLEAN NOT NULL DEFAULT false,
    "ssoDomains" TEXT NOT NULL DEFAULT '',
    "jitEnabled" BOOLEAN NOT NULL DEFAULT false,
    "jitRequireApproval" BOOLEAN NOT NULL DEFAULT false,
    "jitDefaultRole" TEXT NOT NULL DEFAULT 'viewer',
    "jitAllowedDomains" TEXT NOT NULL DEFAULT '',
    "groupMappingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "scimEnabled" BOOLEAN NOT NULL DEFAULT false,
    "mfaRequired" BOOLEAN NOT NULL DEFAULT false,
    "mfaGraceDays" INTEGER NOT NULL DEFAULT 7,
    "mfaEnabledAt" TIMESTAMP(3),
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auth_policy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "passkey" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKeyCbor" TEXT NOT NULL,
    "signCount" BIGINT NOT NULL DEFAULT 0,
    "transportsJson" TEXT,
    "aaguid" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "passkey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "idp_connection_providerId_key" ON "idp_connection"("providerId");

-- CreateIndex
CREATE INDEX "external_identity_userId_idx" ON "external_identity"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "external_identity_idpId_externalId_key" ON "external_identity"("idpId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "idp_group_mapping_idpId_groupValue_role_key" ON "idp_group_mapping"("idpId", "groupValue", "role");

-- CreateIndex
CREATE UNIQUE INDEX "scim_token_name_key" ON "scim_token"("name");

-- CreateIndex
CREATE UNIQUE INDEX "scim_token_tokenHash_key" ON "scim_token"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "passkey_credentialId_key" ON "passkey"("credentialId");

-- CreateIndex
CREATE INDEX "passkey_userId_idx" ON "passkey"("userId");

-- AddForeignKey
ALTER TABLE "external_identity" ADD CONSTRAINT "external_identity_idpId_fkey" FOREIGN KEY ("idpId") REFERENCES "idp_connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_identity" ADD CONSTRAINT "external_identity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idp_group_mapping" ADD CONSTRAINT "idp_group_mapping_idpId_fkey" FOREIGN KEY ("idpId") REFERENCES "idp_connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

