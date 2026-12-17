import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

export type PrismaLogOption = "query" | "info" | "warn" | "error";

/**
 * The one place a PrismaClient is constructed.
 *
 * Prisma 7 removed the bundled query engine: every client needs a driver
 * adapter, so there is no way to pass a connection URL to the constructor any
 * more. This module deliberately imports nothing from the app (no env.js) so
 * the startup tools — preflight, ensure-baseline, the test harness — can build
 * a client against an explicitly supplied URL without triggering environment
 * validation.
 *
 * `connectionTimeoutMillis` is the replacement for the `connect_timeout` query
 * parameter older clients understood: `pg` reads its own option and ignores
 * that parameter, so without it a wrong host hangs indefinitely instead of
 * reporting a failure.
 */
export function createPrismaClient(connectionString: string, log: PrismaLogOption[] = ["error"]) {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: 5_000 }),
    log,
  });
}
