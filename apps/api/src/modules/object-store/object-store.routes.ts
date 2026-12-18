import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { ObjectStoreConfigInput } from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { AppError } from "../../lib/errors.js";
import { currentVaultSessionToken } from "../../lib/vault-context.js";
import { can } from "../../lib/permissions.js";
import {
  ObjectNotFoundError,
  ObjectStoreBlockedError,
  ObjectStoreDeniedError,
  ObjectStorePrefixError,
  ObjectStoreUnavailableError,
} from "../../lib/object-store.js";
import {
  ObjectStoreNotConfiguredError,
  loadObjectStoreConfig,
  saveObjectStoreConfig,
  testObjectStoreConnection,
  toObjectStoreDto,
} from "../../services/object-store/config.service.js";
import {
  downloadRemoteBackup,
  isRackmapDumpName,
  listCopyRecords,
  listRemoteBackups,
  runRetentionPass,
  runShippingPass,
  shippingSummary,
} from "../../services/object-store/shipping.service.js";
import { env } from "../../env.js";

/**
 * T3-B object-storage routes.
 *
 * Mounted at /api/v1/object-store:
 *
 *   GET    /config              objectStore:read    the DTO (hasSecret, never the secret)
 *   PUT    /config              objectStore:manage  save the singleton (audited, admin only)
 *   POST   /test                objectStore:test    reachability + write probe (audited)
 *   GET    /summary             objectStore:read    counts for the panel
 *   GET    /backups             objectStore:read    what is actually in the bucket
 *   GET    /backups/:file       objectStore:read    download ONE dump (audited, rate-limited)
 *   GET    /copies              objectStore:read    our shipping history
 *   POST   /ship                objectStore:test    ship now, without waiting for night
 *   POST   /retention           objectStore:read|prune  dry run by default
 *
 * ── Why there is no reveal endpoint ─────────────────────────────────────────
 * The secret access key is accepted by `PUT /config` and never returned by
 * anything, ever. That is stricter than the BMC credential book, which also has
 * no reveal route but at least has precedents elsewhere in the codebase for
 * password disclosure. Nothing in the product needs to DISPLAY an S3 secret: it
 * only ever signs a request server-side. Removing reveal removes the whole
 * "credential reveal abuse" class — the rate-limiting, the approval, the audit
 * forensics — instead of implementing it and hoping it is guarded well.
 *
 * ── Why the download route is the sensitive one ─────────────────────────────
 * `GET /backups/:file` returns a full database dump: every server, every
 * encrypted credential, every user row. It is therefore
 *  - `objectStore:read`-gated but ADMIN-ish in practice, because `read` is only
 *    editor-and-above and the bucket itself is not world-addressable;
 *  - audited on every fetch (`object_store.backup_download`), so "who took a dump"
 *    is answerable for the whole retention window;
 *  - rate-limited, because a dump is the single most valuable object in the
 *    product and a stolen session should not exfiltrate the bucket silently;
 *  - restricted to RackMap's own dump filenames — not a general bucket file
 *    reader — so a route cannot become an open proxy to whatever else a shared
 *    bucket holds;
 *  - bounded by OBJECTSTORE_MAX_DOWNLOAD_MB, refusing rather than truncating.
 *
 * ── Retention defaults to dry ───────────────────────────────────────────────
 * `POST /retention` DELETES NOTHING unless `dryRun: false` is sent explicitly, and
 * deleting additionally needs `objectStore:prune` (admin only). A viewer/editor can
 * run the dry run because "what WOULD this delete" is the question an on-call
 * person needs answered, and answering it costs nothing.
 */

const testLimit = rateLimit({
  windowMs: 60_000,
  max: 6,
  key: (c) => `objstore-test|${c.get("user")?.id ?? "anon"}`,
  message: "Too many object-store connection tests. Wait a minute.",
});

/** Shipping scans the whole bucket; three user-triggered passes a minute is generous. */
const shipLimit = rateLimit({
  windowMs: 60_000,
  max: 3,
  key: (c) => `objstore-ship|${c.get("user")?.id ?? "anon"}`,
  message: "Too many shipping passes. Wait a minute.",
});

/** Ten dumps a minute per user: a stolen session cannot vacuum the bucket quietly. */
const downloadLimit = rateLimit({
  windowMs: 60_000,
  max: 10,
  key: (c) => `objstore-download|${c.get("user")?.id ?? "anon"}`,
  message: "Too many backup downloads. Wait a minute.",
});

/** Listing is a live round trip, but a panel polls it; it needs its own budget. */
const listLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  key: (c) => `objstore-list|${c.get("user")?.id ?? "anon"}`,
  message: "Too many bucket listings. Wait a minute.",
});

const pruneLimit = rateLimit({
  windowMs: 60_000,
  max: 6,
  key: (c) => `objstore-prune|${c.get("user")?.id ?? "anon"}`,
  message: "Too many retention passes. Wait a minute.",
});

const fileNameParam = z.object({ file: z.string().min(1).max(200) });
const RetentionInput = z.object({
  /** Absent means DRY RUN. Deleting requires the explicit `false`. */
  dryRun: z.boolean().optional().default(true),
  olderThanDays: z.number().int().min(0).max(3650).optional(),
  maxDeletes: z.number().int().min(1).max(1000).optional(),
});

function fail(c: Context, err: unknown, where: string) {
  if (err instanceof AppError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status as 400 | 403 | 404 | 409 | 429 | 500);
  }
  if (err instanceof ObjectStoreNotConfiguredError) {
    return c.json({ error: { code: err.code, message: err.message } }, 409);
  }
  // The seam's error classes carry operator-facing messages that never contain the
  // secret or an endpoint response body, so they go back verbatim with a status
  // that matches their kind, instead of being flattened into "something broke".
  const kind = seamFailure(err);
  if (kind) return c.json({ error: { code: kind.code, message: messageOf(err) } }, kind.status);
  console.error(`[object-store] unhandled error in ${where}:`, err);
  return c.json({ error: { code: "INTERNAL", message: "Object storage request failed." } }, 500);
}

function messageOf(err: unknown): string {
  const m = err instanceof Error ? err.message.trim() : String(err).trim();
  return (m || "Object storage request failed.").slice(0, 500);
}

/** Map a seam error to an HTTP status. Kept in the transport layer so the service stays HTTP-free. */
function seamFailure(err: unknown): { code: string; status: 400 | 403 | 404 | 503 } | null {
  if (err instanceof ObjectNotFoundError) return { code: err.code, status: 404 };
  if (err instanceof ObjectStoreDeniedError) return { code: err.code, status: 403 };
  if (err instanceof ObjectStoreBlockedError) return { code: err.code, status: 403 };
  if (err instanceof ObjectStorePrefixError) return { code: err.code, status: 400 };
  if (err instanceof ObjectStoreUnavailableError) return { code: err.code, status: 503 };
  return null;
}

export const objectStoreRoutes = new Hono()
  .use(requireSession)

  // GET /config — never the secret. `hasSecret` is the only signal about it.
  .get("/config", requirePermission({ objectStore: ["read"] }), async (c) => {
    return c.json(toObjectStoreDto(await loadObjectStoreConfig()));
  })

  // PUT /config — the only route that accepts a secret, and the only one that can
  // decide where RackMap's dumps go. Admin only (see the objectStore block in
  // packages/shared/src/permissions.ts for the exfiltration argument).
  .put("/config", requirePermission({ objectStore: ["manage"] }), zValidator("json", ObjectStoreConfigInput), async (c) => {
    try {
      return c.json(await saveObjectStoreConfig(c.req.valid("json"), getAuditCtx(c), currentVaultSessionToken()));
    } catch (err) {
      return fail(c, err, "config update");
    }
  })

  // POST /test — reachability, signature acceptance, WRITABILITY and the prefix
  // guard, in one audited round trip.
  .post("/test", requirePermission({ objectStore: ["test"] }), testLimit, async (c) => {
    try {
      return c.json(await testObjectStoreConnection(getAuditCtx(c)));
    } catch (err) {
      return fail(c, err, "connection test");
    }
  })

  .get("/summary", requirePermission({ objectStore: ["read"] }), async (c) => {
    try {
      return c.json(await shippingSummary());
    } catch (err) {
      return fail(c, err, "summary");
    }
  })

  .get("/copies", requirePermission({ objectStore: ["read"] }), async (c) => {
    try {
      return c.json(await listCopyRecords());
    } catch (err) {
      return fail(c, err, "copies");
    }
  })

  // GET /backups — the bucket listing. Audited like a probe: it is a live round
  // trip to an external system, not a table read.
  .get("/backups", requirePermission({ objectStore: ["read"] }), listLimit, async (c) => {
    try {
      return c.json(await listRemoteBackups());
    } catch (err) {
      return fail(c, err, "remote listing");
    }
  })

  // POST /ship — ship now, rather than waiting for the nightly pass. Needs
  // `test` (the outbound-connection permission), not `manage`.
  .post("/ship", requirePermission({ objectStore: ["test"] }), shipLimit, async (c) => {
    try {
      return c.json(await runShippingPass(getAuditCtx(c)));
    } catch (err) {
      return fail(c, err, "shipping pass");
    }
  })

  /**
   * POST /retention — dry run unless `dryRun: false`, and the permission is
   * chosen PER REQUEST: a dry run needs `read`, a real delete needs `prune`. Both
   * checks live here because zod cannot consult a permission, and because a
   * caller who can only dry-run must be refused BEFORE anything is listed.
   */
  .post("/retention", pruneLimit, zValidator("json", RetentionInput), async (c) => {
    const input = c.req.valid("json");
    const user = c.get("user") as { role?: string } | undefined;
    const role = user?.role ?? "";
    const needed: "read" | "prune" = input.dryRun ? "read" : "prune";
    if (!can(role, "objectStore", needed)) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: input.dryRun
              ? "A retention dry run needs objectStore:read."
              : "Deleting remote objects needs objectStore:prune (admin). A dry run needs only objectStore:read.",
          },
        },
        403,
      );
    }
    try {
      return c.json(await runRetentionPass(input, getAuditCtx(c)));
    } catch (err) {
      return fail(c, err, "retention");
    }
  });

/**
 * The download route is separate because it returns BYTES, not JSON, and because
 * its audit row is written by hand: the seam may fail, and a 404 also needs a row
 * (an operator probing for dumps is worth seeing, whoever they are).
 */
export const objectStoreBackupRoutes = new Hono()
  .use(requireSession)
  .get(
    "/:file",
    requirePermission({ objectStore: ["read"] }),
    downloadLimit,
    zValidator("param", fileNameParam),
    async (c) => {
      const { file } = c.req.valid("param");
      const ctx = getAuditCtx(c);
      if (!isRackmapDumpName(file)) {
        await writeAuditDirect({
          ctx,
          category: "security",
          action: "object_store.backup_download",
          entity: "object_store",
          after: { requested: file.slice(0, 200), ok: false, reason: "not a RackMap dump filename" },
        });
        return c.json(
          { error: { code: "NOT_A_DUMP", message: "Only a RackMap database dump (rackmap-<timestamp>.dump) can be downloaded here." } },
          400,
        );
      }
      try {
        const { buffer, bytes } = await downloadRemoteBackup(file);
        await writeAuditDirect({
          ctx,
          category: "security",
          action: "object_store.backup_download",
          entity: "object_store",
          entityId: file,
          after: { file, bytes, maxMb: env.OBJECTSTORE_MAX_DOWNLOAD_MB, ok: true },
        });
        return new Response(new Uint8Array(buffer), {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="${file}"`,
            "content-length": String(bytes),
            "cache-control": "no-store",
          },
        });
      } catch (err) {
        await writeAuditDirect({
          ctx,
          category: "security",
          action: "object_store.backup_download",
          entity: "object_store",
          entityId: file,
          after: { file, ok: false, reason: messageOf(err).slice(0, 300) },
        });
        return fail(c, err, "download");
      }
    },
  );
