/**
 * T5 `files` — shared route plumbing: the feature-off gate, the tenant scope
 * helper and the one error translator every files endpoint funnels through.
 *
 * The translator lives here (transport layer) so the service stays HTTP-free:
 * Vfs errors carry semantics but no opinion about status codes; AppError is
 * already the repo-wide shape; anything else becomes a logged 500 with a fixed
 * message so internal detail never rides the wire.
 */
import type { Context } from "hono";
import { env } from "../../env.js";
import { AppError } from "../../lib/errors.js";
import { tenantWhere } from "../../lib/tenant.js";
import { safeErrorDetail, VfsQuotaError, VfsConflictError, VfsDeniedError, VfsNotFoundError, VfsNotSupportedError, VfsUnavailableError } from "../../lib/files/types.js";

/** Active tenant as the number the files service expects (0 = no scoping). */
export async function scopedTenantId(c: Context): Promise<number> {
  const tw = await tenantWhere(c);
  return "tenantId" in tw ? tw.tenantId : 0;
}

/** FILES_ENABLED=false must be indistinguishable from "this router doesn't exist". */
export function filesOff(c: Context) {
  return c.json({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404);
}

export function isFilesEnabled(): boolean {
  return env.FILES_ENABLED;
}

/**
 * Map anything thrown by a files handler to a response. Returns true when it
 * wrote one. `where` labels the console line — never the client body.
 */
export function failFiles(c: Context, err: unknown, where: string): Response {
  if (err instanceof AppError) {
    // fm-ops: ARCHIVE_LIMIT carries the cap name + running counts in details —
    // the UI must show WHICH knob to raise. Only archives.ts populates details
    // in this module today, so there is nothing else to leak.
    const details = (err as { details?: unknown }).details;
    return c.json(
      { error: { code: err.code, message: err.message, ...(details ? { details } : {}) } },
      err.status as 400,
    );
  }
  if (err instanceof VfsNotFoundError) return c.json({ error: { code: err.code, message: err.message } }, 404);
  if (err instanceof VfsDeniedError) return c.json({ error: { code: err.code, message: err.message } }, 403);
  if (err instanceof VfsNotSupportedError) return c.json({ error: { code: err.code, message: err.message } }, 400);
  if (err instanceof VfsConflictError) return c.json({ error: { code: err.code, message: err.message } }, 409);
  if (err instanceof VfsQuotaError) return c.json({ error: { code: err.code, message: err.message } }, 413);
  if (err instanceof VfsUnavailableError) {
    // Backend detail here is useful (vault locked, host refused) and scrubbed
    // by safeErrorDetail — operators triage SSH roots from exactly this string.
    return c.json({ error: { code: err.code, message: safeErrorDetail(err) } }, 503);
  }
  console.error(`[files] unhandled error in ${where}:`, err);
  return c.json({ error: { code: "INTERNAL", message: "Files request failed." } }, 500);
}
