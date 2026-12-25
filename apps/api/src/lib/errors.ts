import type { Context } from "hono";
import type { ErrorCode } from "@inv/shared";

export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public status: number,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function notFound(entity: string) {
  return new AppError("NOT_FOUND", `${entity} not found`, 404);
}

export function conflict(message: string) {
  return new AppError("CONFLICT", message, 409);
}

export function forbidden(message = "Forbidden") {
  return new AppError("FORBIDDEN", message, 403);
}

/**
 * Input rejected by a rule the Zod schema cannot express (a target that no
 * longer exists, a cron that never fires inside the dates, a duplicate
 * component). These run after `zValidator`, so without this the response is a
 * bare 500 and the operator sees "Internal server error" for what is really
 * "your form is wrong" — with every detail swallowed by onError.
 */
export function validationError(message: string) {
  return new AppError("VALIDATION_ERROR", message, 400);
}

/**
 * Prisma surfaces a violated database constraint as a `PrismaClientKnownRequestError`
 * whose only useful field is `code`. Left alone it reaches the tail of onError as
 * an unhandled error: the operator gets a bare 500 "Internal server error" for
 * what is actually "that hostname already exists", and the error log fills with
 * stack traces for ordinary double-clicks.
 *
 * Matched structurally rather than with `instanceof Prisma...`: the Prisma client
 * is generated, optional to install in tests, and importing it here would make an
 * error-formatting helper depend on the database layer.
 */
function translatePrismaError(err: Error): AppError | null {
  const code = (err as { code?: unknown }).code;
  if (typeof code !== "string" || !/^P\d{4}$/.test(code)) return null;
  const meta = (err as { meta?: Record<string, unknown> }).meta ?? {};

  if (code === "P2002") {
    const target = meta.target;
    const fields = (Array.isArray(target) ? target : typeof target === "string" ? [target] : [])
      .filter((f): f is string => typeof f === "string");
    return conflict(
      fields.length
        ? `A record with this ${fields.join(", ")} already exists.`
        : "A record with these values already exists.",
    );
  }

  if (code === "P2003") {
    // Raised both when a create/update points at a row that does not exist and
    // when a delete is blocked by something still referencing the row; the
    // request does not tell us which, so the message covers both readings.
    // `meta.field` carries `<table>_<column>_fkey` — a table name we would
    // rather not hand to a caller, and the column alone is the actionable part.
    const raw = typeof meta.field === "string" ? meta.field : "";
    const column = raw.includes("_") ? raw.split("_").slice(1, -1).join("_") : raw;
    return validationError(
      column
        ? `The selected ${column} does not exist, or this record is still referenced elsewhere.`
        : "The selected related record does not exist, or this record is still referenced elsewhere.",
    );
  }

  if (code === "P2025") {
    return new AppError("NOT_FOUND", "The record was modified or deleted by someone else. Reload and retry.", 404);
  }

  if (code === "P2000") {
    return validationError("One of the values is longer than the database allows for that field.");
  }

  return null;
}

export function onError(err: Error, c: Context) {
  if (err instanceof AppError) {
    return c.json(
      { error: { code: err.code, message: err.message, details: err.details } },
      // 412: T1-2 rotation compare-and-set (PRECONDITION_FAILED).
      err.status as 400 | 401 | 403 | 404 | 409 | 412 | 429 | 500,
    );
  }

  const translated = translatePrismaError(err);
  if (translated) {
    // A constraint hit is expected traffic (double submits, stale forms), not a
    // fault, so it is not logged as `[unhandled]`.
    return c.json(
      { error: { code: translated.code, message: translated.message } },
      translated.status as 400 | 409 | 404,
    );
  }

  console.error("[unhandled]", err);
  return c.json({ error: { code: "INTERNAL", message: "Internal server error" } }, 500);
}
