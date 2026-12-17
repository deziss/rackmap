import path from "node:path";
import { configDotenv } from "dotenv";
import { defineConfig } from "prisma/config";

// Prisma 7 no longer accepts `url = env("DATABASE_URL")` inside the schema's
// datasource block; the connection URL used by the CLI (migrate, db push,
// studio) lives here instead.
//
// .env is loaded with the same precedence as src/env.js — override enabled,
// except under NODE_ENV=test — so `prisma migrate deploy` and the app cannot
// end up pointed at different databases because of an exported shell variable.
//
// There is deliberately no fallback URL: env.js already supplies the development
// default, and a second hard-coded one here could silently disagree with it. An
// empty value makes the CLI complain about the missing variable rather than
// connect somewhere surprising.
configDotenv({ override: process.env["NODE_ENV"] !== "test" });

export default defineConfig({
  schema: path.join("prisma", "schema.prisma"),
  migrations: { path: path.join("prisma", "migrations") },
  datasource: {
    url: process.env["DATABASE_URL"] ?? "",
    ...(process.env["SHADOW_DATABASE_URL"]
      ? { shadowDatabaseUrl: process.env["SHADOW_DATABASE_URL"] }
      : {}),
  },
});
