import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import {
  BULK_DESTRUCTIVE_OPERATIONS,
  BULK_OPERATIONS,
  BULK_OPERATION_LABELS,
  BulkExecuteInput,
  BulkPreviewInput,
  type BulkOperation,
} from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { can } from "../../lib/permissions.js";
import { forbidden } from "../../lib/errors.js";
import { env } from "../../env.js";
import { activeTenantId } from "../../lib/tenant.js";
import { assertBulkOperationLicensed, bulkOperationAvailability, executeBulk, previewBulkTargets } from "../../services/bulk.service.js";

/**
 * Bulk / fleet actions (T2-3) — mounted at /api/v1/bulk.
 *
 * The permission model is the important part: a bulk endpoint must not be a way
 * around RBAC. Two rules decide it.
 *
 * **One operation gets exactly the permissions its single-host equivalent
 * needs — all of them.** `tag_add` is what `PATCH /servers/:id {tagIds}` does,
 * so it requires `server:update`. `patch_scan` is `POST /servers/:id/patches/
 * scan`, which requires `server:patch` AND the `patch_management` licence —
 * those compose as a conjunction (the permission here, the licence in the
 * service, both before any work starts), and neither is relaxed because the
 * request arrived over a bulk route. Where an operation maps to a route that
 * checks several permissions, the map lists every one and all are required.
 *
 * **The gate runs once, before a single host is touched.** Checking inside the
 * fan-out would let a request that is denied on host 40 still mutate hosts 1-39.
 * Roles in RackMap are global (per-host gating exists only in the access-grant
 * flows for `revealPassword`/`ssh`, which no bulk operation uses), so one
 * decision legitimately covers the whole batch — but it has to be taken first.
 *
 * Two mutating endpoints exist and no more: `/preview` resolves a selection to
 * hostnames, `/execute` runs one operation. There is deliberately no "run this
 * command on N hosts" endpoint — that is what runbooks with target selectors do,
 * with their own approval flow.
 */

/** Every permission the operation's single-host route requires, for any role. */
export const BULK_PERMISSIONS: Record<BulkOperation, Record<string, string[]>> = {
  // Tag add and remove both rewrite the server's tag rows through the same
  // updateServer() call PATCH /api/v1/servers/:id uses, so `server:update` is
  // the permission that already governs that exact write. `tag:create` does NOT
  // gate this: it means "make new tag rows", and a bulk tag assignment never
  // creates a tag — it only links existing ones, which is a server edit.
  tag_add: { server: ["update"] },
  tag_remove: { server: ["update"] },
  // POST /servers/:id/check. Probing is read-only against the host and already
  // an editor-level verb; it writes status rows the same way the scheduler does.
  check: { server: ["check"] },
  // Muting/unmuting monitoring IS pausing the host's heartbeats — the same rows
  // and audit actions as POST /heartbeats/:id/pause|resume (heartbeat:update).
  // It does not touch `server:update`: a role that may pause a monitor must not
  // thereby gain the right to edit host inventory.
  monitoring_mute: { heartbeat: ["update"] },
  monitoring_unmute: { heartbeat: ["update"] },
  // One window covering the selection: the create permission of the single-window
  // API, nothing lesser. Editors can ACKNOWLEDGE windows but not create them, so
  // they cannot schedule fleet-wide alert suppression through this route any more
  // than they can one host's.
  maintenance_window: { maintenanceWindow: ["create"] },
  // POST /servers/:id/patches/scan. The licence gate (patch_management) runs
  // beside this in the service; scanning is read-only on the host, so — unlike
  // patch APPLY, which needs server:sudo and is not offered in bulk — `patch`
  // alone is the single-host equivalent's requirement.
  patch_scan: { server: ["patch"] },
};

/** True when `role` holds every permission the operation requires. Exported for tests. */
export function bulkOperationAllowed(role: string, operation: BulkOperation): boolean {
  return Object.entries(BULK_PERMISSIONS[operation]).every(([resource, actions]) => actions.every((action) => can(role, resource, action)));
}

/** 403 naming the missing permission, so a denied operator knows what to ask for. */
function assertBulkPermission(c: { get: (k: string) => unknown }, operation: BulkOperation): void {
  const role = (c.get("user") as { role?: string } | undefined)?.role ?? "viewer";
  for (const [resource, actions] of Object.entries(BULK_PERMISSIONS[operation])) {
    for (const action of actions) {
      if (!can(role, resource, action)) {
        throw forbidden(`Bulk "${operation}" requires ${resource}:${action}, which your role does not have`);
      }
    }
  }
}

export const bulkRoutes = new Hono()
  .use(requireSession)

  // GET /bulk/actions — the action menu for the UI: labels, whether a
  // confirmation is expected, and whether THIS caller+licence may run it.
  // `server:read` is the guard because the response is metadata only, and every
  // user who can see the servers table may see the menu; the `allowed` flags then
  // grey out what they cannot actually execute.
  .get("/actions", requirePermission({ server: ["read"] }), async (c) => {
    const role = (c.get("user") as { role?: string } | undefined)?.role ?? "viewer";
    const licensed = await bulkOperationAvailability();
    const items = BULK_OPERATIONS.map((operation) => ({
      operation,
      label: BULK_OPERATION_LABELS[operation],
      destructive: (BULK_DESTRUCTIVE_OPERATIONS as readonly string[]).includes(operation),
      allowed: bulkOperationAllowed(role, operation),
      licensed: licensed[operation] !== false,
    }));
    return c.json({ items, maxTargets: env.BULK_MAX_TARGETS });
  })

  // POST /bulk/preview — "these are the 12 hosts your filter matched", before
  // anything runs. Guarded by `server:read`, so it cannot enumerate a host the
  // caller could not already list.
  .post("/preview", requirePermission({ server: ["read"] }), zValidator("json", BulkPreviewInput), async (c) => {
    const { selection } = c.req.valid("json");
    return c.json(await previewBulkTargets(selection, env.BULK_MAX_TARGETS, await activeTenantId(c)));
  })

  // POST /bulk/execute — the only mutating bulk endpoint.
  .post("/execute", zValidator("json", BulkExecuteInput), async (c) => {
    const body = c.req.valid("json");
    // Order is deliberate: permission first (a denial must not cost a licence
    // lookup, let alone one line of work), licence second, fan-out last.
    assertBulkPermission(c, body.operation);
    await assertBulkOperationLicensed(body.operation);
    return c.json(
      await executeBulk(body, getAuditCtx(c), {
        // Overlap opt-out for `maintenance_window`; same meaning and same
        // permission as POST /maintenance-windows?force=true.
        force: c.req.query("force") === "true",
        tenantId: await activeTenantId(c),
      }),
    );
  });
