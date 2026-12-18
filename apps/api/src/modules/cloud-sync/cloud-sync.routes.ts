/**
 * T3-C cloud inventory sync routes.
 *
 *   GET    /api/v1/cloud-sync/providers          cloudSync:read     dialects + required keys
 *   GET    /api/v1/cloud-sync/configs            cloudSync:read
 *   POST   /api/v1/cloud-sync/configs            cloudSync:manage   create (credential travels once)
 *   GET    /api/v1/cloud-sync/configs/:id        cloudSync:read
 *   PUT    /api/v1/cloud-sync/configs/:id        cloudSync:manage   update / rotate / clear credential
 *   DELETE /api/v1/cloud-sync/configs/:id        cloudSync:manage   delete (servers stay)
 *   POST   /api/v1/cloud-sync/configs/:id/test   cloudSync:run      one authenticated list call
 *   POST   /api/v1/cloud-sync/configs/:id/sync   cloudSync:run      sync now (rate limited)
 *   GET    /api/v1/cloud-sync/runs               cloudSync:read     history (?configId=)
 *   GET    /api/v1/cloud-sync/runs/:id           cloudSync:read
 *   GET    /api/v1/cloud-sync/runs/:id/results   cloudSync:read     per-instance outcomes (?outcome=)
 *
 * ── Why `run` is separate from `manage` ─────────────────────────────────────
 * Managing a config means holding a provider token: create/edit/delete is the
 * half that can exfiltrate a credential or retarget the sync at someone else's
 * account. Running a sync only READS the provider's instance list and writes
 * inventory rows for instances it was told about. Splitting them lets an install
 * give a duty engineer "sync the fleet" without giving them the token to edit,
 * and it is why `test` needs `run`: a test is the same read, made now.
 *
 * ── The credential's path ───────────────────────────────────────────────────
 * It travels in a request body exactly once and is written to `credentialEnc`
 * sealed. Nothing below reads it back into a response: `toConfigDto` maps
 * `credentialEnc` to a boolean, and there is no endpoint that returns a
 * credential. Audits record `hasCredential` + `keyCount`. The route therefore has
 * no redaction step to forget — the DTO has nowhere to put a secret.
 */
import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { CloudSyncConfigCreateInput, CloudSyncConfigUpdateInput, CloudSyncResultListQuery, CloudSyncRunListQuery } from "@inv/shared";
import { requireSession } from "../../middleware/session.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx } from "../../lib/audit.js";
import { activeTenantId } from "../../lib/tenant.js";
import { rateLimit } from "../../middleware/rate-limit.js";
import {
  createConfig,
  deleteConfig,
  getConfig,
  getRun,
  listConfigs,
  listProviders,
  listRunResults,
  listRuns,
  runSync,
  testConnection,
  updateConfig,
} from "../../services/cloud/sync.service.js";

const idParam = z.object({ id: z.coerce.number().int().positive() });

/**
 * 8 manual syncs per user per minute. A sync is one provider list call plus one
 * DB row per instance; the config-level lock already stops two syncs of the SAME
 * config overlapping, so this limit is about an operator pointing many configs at
 * a provider at once and tripping ITS rate limit (which then shows up as
 * RATE_LIMITED in the operator's own run history and looks like RackMap's fault).
 */
const syncLimit = rateLimit({
  windowMs: 60_000,
  max: 8,
  key: (c) => `cloud-sync|${c.get("user")?.id ?? "anon"}`,
  message: "Too many cloud syncs started. Wait a minute.",
});

export const cloudSyncRoutes = new Hono()
  .get("/providers", requireSession, requirePermission({ cloudSync: ["read"] }), (c) =>
    c.json({ items: listProviders() }),
  )

  .get("/configs", requireSession, requirePermission({ cloudSync: ["read"] }), async (c) => c.json({ items: await listConfigs(await activeTenantId(c)) }))

  .post(
    "/configs",
    requireSession,
    requirePermission({ cloudSync: ["manage"] }),
    zValidator("json", CloudSyncConfigCreateInput),
    async (c) => c.json(await createConfig(c.req.valid("json"), getAuditCtx(c), await activeTenantId(c)), 201),
  )

  .get("/configs/:id", requireSession, requirePermission({ cloudSync: ["read"] }), zValidator("param", idParam), async (c) =>
    c.json(await getConfig(c.req.valid("param").id)),
  )

  .put(
    "/configs/:id",
    requireSession,
    requirePermission({ cloudSync: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", CloudSyncConfigUpdateInput),
    async (c) => c.json(await updateConfig(c.req.valid("param").id, c.req.valid("json"), getAuditCtx(c))),
  )

  .delete(
    "/configs/:id",
    requireSession,
    requirePermission({ cloudSync: ["manage"] }),
    zValidator("param", idParam),
    async (c) => c.json(await deleteConfig(c.req.valid("param").id, getAuditCtx(c))),
  )

  // A test is the same read as a sync, so it needs `run`, not `manage`: the
  // person who can press "test" is not necessarily the person who can rotate the
  // token. The response names the call and never the headers.
  .post(
    "/configs/:id/test",
    requireSession,
    requirePermission({ cloudSync: ["run"] }),
    zValidator("param", idParam),
    async (c) => c.json(await testConnection(c.req.valid("param").id, getAuditCtx(c))),
  )

  .post(
    "/configs/:id/sync",
    requireSession,
    requirePermission({ cloudSync: ["run"] }),
    syncLimit,
    zValidator("param", idParam),
    async (c) => {
      const result = await runSync(c.req.valid("param").id, getAuditCtx(c), {}, "manual");
      // A failed sync is still a completed request: the operator asked "sync
      // now", and "it ran and the provider said no" is the answer, with the
      // CloudSyncRun row as the record. 500 would lose the summary.
      return c.json(result, 201);
    },
  )

  .get(
    "/runs",
    requireSession,
    requirePermission({ cloudSync: ["read"] }),
    zValidator("query", CloudSyncRunListQuery),
    async (c) => {
      const q = c.req.valid("query");
      return c.json(await listRuns(q.limit, q.cursor, q.configId, await activeTenantId(c)));
    },
  )

  .get("/runs/:id", requireSession, requirePermission({ cloudSync: ["read"] }), zValidator("param", idParam), async (c) =>
    c.json(await getRun(c.req.valid("param").id, await activeTenantId(c))),
  )

  .get(
    "/runs/:id/results",
    requireSession,
    requirePermission({ cloudSync: ["read"] }),
    zValidator("param", idParam),
    zValidator("query", CloudSyncResultListQuery),
    async (c) => {
      const { id } = c.req.valid("param");
      const q = c.req.valid("query");
      return c.json(
        await listRunResults(id, { limit: q.limit, cursor: q.cursor, tenantId: await activeTenantId(c), ...(q.outcome ? { outcome: q.outcome } : {}) }),
      );
    },
  );
