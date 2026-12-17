import { createPrismaClient } from "./db-client.js";
import { env } from "./env.js";

export const prisma = createPrismaClient(
  env.DATABASE_URL,
  env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
);
