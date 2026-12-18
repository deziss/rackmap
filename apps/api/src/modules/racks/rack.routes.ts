import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { requireSession } from "../../middleware/session.js";
import { activeTenantId } from "../../lib/tenant.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { IdParam, RackCreateInput, RackUpdateInput, RackListQuery } from "@inv/shared";
import {
  listRacks,
  getRack,
  createRack,
  updateRack,
  deleteRack,
  getElevation,
} from "./rack.service.js";

/**
 * Rack CRUD + read-only elevation (T2-12, DCIM-lite).
 *
 * NOT license-gated, deliberately: Tier 1 established that the roadmap's §6
 * gating philosophy scales *volume and governance* (host counts, alert
 * channels, retention, SCIM, SSH governance), not inventory depth. Racks are
 * plain inventory — the same class of data as servers, lookups and tags, all
 * free — and the answer this feature gives ("which U is it in") is the one the
 * product name promises. Adding a 13th LicenseFeature here would gate the
 * thing the product is literally called after. See roadmap §6 "gate on scale
 * and governance, not on features".
 *
 * Every mutation audits; reads do not (the elevation page is pollable, and a
 * rack carries no secret — it is inventory, not credentials).
 */
export const rackRoutes = new Hono()
  .use(requireSession)

  // GET /racks — all authenticated users can list (same rule as /servers)
  .get("/", zValidator("query", RackListQuery), async (c) => {
    return c.json(await listRacks(c.req.valid("query"), await activeTenantId(c)));
  })

  // GET /racks/:id — one rack with capacity numbers
  .get("/:id", zValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await getRack(id));
  })

  // GET /racks/:id/elevation — read-only U map, top-down, per face
  .get("/:id/elevation", zValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await getElevation(id));
  })

  // POST /racks
  .post("/", requirePermission({ rack: ["create"] }), zValidator("json", RackCreateInput), async (c) => {
    const input = c.req.valid("json");
    const rack = await createRack(input, await activeTenantId(c));
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "rack.create",
      entity: "rack",
      entityId: String(rack.id),
      after: { name: rack.name, code: rack.code, locationId: rack.locationId, heightU: rack.heightU },
    });
    return c.json(rack, 201);
  })

  // PATCH /racks/:id
  .patch("/:id", requirePermission({ rack: ["update"] }), zValidator("param", IdParam), zValidator("json", RackUpdateInput), async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const before = await getRack(id);
    const rack = await updateRack(id, input);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "rack.update",
      entity: "rack",
      entityId: String(id),
      before: { name: before.name, code: before.code, locationId: before.locationId, heightU: before.heightU },
      after: { name: rack.name, code: rack.code, locationId: rack.locationId, heightU: rack.heightU },
    });
    return c.json(rack);
  })

  // DELETE /racks/:id — refused while servers are mounted (service enforces)
  .delete("/:id", requirePermission({ rack: ["delete"] }), zValidator("param", IdParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await getRack(id);
    const deleted = await deleteRack(id);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "rack.delete",
      entity: "rack",
      entityId: String(id),
      before: { name: before.name, code: before.code, locationId: before.locationId },
    });
    return c.json({ ok: true, deleted: deleted.id });
  });
