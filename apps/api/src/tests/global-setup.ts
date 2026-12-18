import { execSync } from "node:child_process";
import { createPrismaClient } from "../db-client.js";

/**
 * Runs once per `vitest run`, before any spec file: bring the test database's
 * schema up to date, then empty every table so results never depend on rows a
 * previous run left behind. Spec files run one at a time in their own forks
 * (see vitest.config.ts) and only seed the fixture accounts (setup.ts).
 */
export default async function globalSetup() {
  const url =
    process.env["TEST_DATABASE_URL"] || "postgresql://postgres:postgres@localhost:5432/server_inventory_test?schema=public";
  // The reset below is destructive. Refuse anything that is not obviously a
  // throwaway test database, so a stray TEST_DATABASE_URL can never wipe real data.
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!/_test$/.test(dbName)) {
    throw new Error(
      `Refusing to run tests against database "${dbName}": the test suite resets its database, ` +
        `so TEST_DATABASE_URL must name a database ending in "_test".`,
    );
  }

  const apiDir = new URL("../..", import.meta.url).pathname;
  try {
    // --url, not just the DATABASE_URL environment variable: prisma.config.ts
    // loads .env with override enabled, and in the child process NODE_ENV is
    // still unset, so the env var alone would be replaced by the real database
    // from .env and this command would push the test schema onto it. --url wins
    // over the config file. (--skip-generate, needed on Prisma 6, no longer
    // exists: generate is a separate step and db push never runs it.)
    execSync(`pnpm exec prisma db push --url=${JSON.stringify(url)}`, {
      cwd: apiDir,
      env: { ...process.env, DATABASE_URL: url, NODE_ENV: "test" },
      stdio: "pipe",
    });
  } catch (err: any) {
    console.error("Test database schema sync failed:", err.stdout?.toString(), err.stderr?.toString());
    throw err;
  }

  const prisma = createPrismaClient(url);
  try {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables
      WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
    if (tables.length > 0) {
      const list = tables.map((t) => `"${t.tablename.replace(/"/g, '""')}"`).join(", ");
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
    }
    // `db push` skips migrations, so the default-tenant row that
    // 20261221000000_t4_msp_tenancy inserts does not exist here. Every
    // tenantId column has an FK to it, so re-create it exactly like the
    // migration does (id 1, slug "default") after each reset.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "tenant" ("id", "slug", "name", "createdAt", "updatedAt")
       VALUES (1, 'default', 'Default', now(), now())
       ON CONFLICT ("id") DO NOTHING`,
    );
    await prisma.$executeRawUnsafe(
      `SELECT setval(pg_get_serial_sequence('"tenant"', 'id'), GREATEST(1, (SELECT MAX("id") FROM "tenant")))`,
    );
  } finally {
    await prisma.$disconnect();
  }
}
