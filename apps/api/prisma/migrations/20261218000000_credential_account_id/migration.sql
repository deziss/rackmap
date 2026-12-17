-- Normalize credential accounts to Better Auth's convention: accountId === userId.
--
-- Earlier versions of this project seeded password accounts with accountId set
-- to the user's email (see prisma/seed.ts). Better Auth 1.7 identifies a
-- credential account as `providerId = 'credential' AND accountId = userId`, so
-- those legacy rows are never matched and sign-in fails with
-- INVALID_EMAIL_OR_PASSWORD even when the password is correct.
--
-- Better Auth's own sign-up path has always written accountId = userId, so this
-- only rewrites rows this project seeded directly. It is idempotent: a second
-- run finds no rows where accountId differs from userId.
UPDATE "account"
SET "accountId" = "userId", "updatedAt" = NOW()
WHERE "providerId" = 'credential' AND "accountId" IS DISTINCT FROM "userId";
