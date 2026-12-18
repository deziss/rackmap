import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  OkResponse,
  WebhookDeliveryListQuery,
  WebhookEndpointCreateInput,
  WebhookEndpointUpdateInput,
  WebhookInboundListQuery,
  WebhookQuietHoursInput,
  WebhookSourceCreateInput,
  WebhookSourceUpdateInput,
  type WebhookEndpointDto,
  type WebhookSourceDto,
} from "@inv/shared";
import { prisma } from "../../db.js";
import { requireSession } from "../../middleware/session.js";
import { callerIdentity, rateLimit } from "../../middleware/rate-limit.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import { conflict, notFound } from "../../lib/errors.js";
import {
  auditViewEndpoint,
  createEndpoint,
  endpointNameTaken,
  listDeliveries,
  rotateEndpointSecret,
  setQuietHours,
  testEndpoint,
  toEndpointDto,
  updateEndpoint,
  WEBHOOK_ENDPOINT_SELECT,
} from "../../services/webhooks/endpoint.service.js";
import {
  auditViewSource,
  createSource,
  ingestPathFor,
  listInbound,
  revealToken,
  rotateToken,
  sourceNameTaken,
  toSourceDto,
  updateSource,
  WEBHOOK_SOURCE_SELECT,
  withSourceNames,
} from "../../services/webhooks/inbound.js";

/**
 * Webhook administration — /api/v1/webhooks, authenticated.
 *
 * The anonymous ingest route lives in ingest.routes.ts and shares nothing with
 * this file but the services; no code path here can run for an anonymous caller.
 *
 * Guards are per route (not per router), like every other module here, and each
 * one names the specific half of the `webhook` family it needs:
 *  - `read` — the lists and both delivery logs. Masked: an endpoint's URL hint can
 *    name an internal host, so this is already an insider permission; it is the
 *    one an editor holds.
 *  - `manage` — everything that changes what an integration DOES, which for an
 *    inbound source means choosing which runbook an anonymous caller may schedule.
 *    Admin-only on purpose: `manage` + `runbook:execute`-free authorship is a
 *    privilege-escalation path otherwise (editor → source → root runbook).
 *  - `rotateToken` — token and signing-secret rotation/reveal. Bearer secrets, so
 *    they are writes and they are audited, unlike a read.
 *  - `delete` — removal.
 *
 * No response ever contains a URL, a signing secret, a token hash, or custom
 * headers. Token/secret material appears in exactly one response each: the create
 * that minted it, the rotation that replaced it, or the explicit reveal (which is
 * audited as a security event, and is not an escalation of privilege because
 * whoever may rotate can always remake the credential anyway).
 */

const idParam = z.object({ id: z.coerce.number().int().positive() });
const sourceIdParam = z.object({ sourceId: z.coerce.number().int().positive() });

/**
 * Test deliveries POST to an admin-chosen URL synchronously, on a click. 10 per
 * 5 minutes per user — the same budget the alert-channel test uses — so the
 * button cannot be used to hammer a third-party receiver (or RackMap's own
 * outbound pool) and cannot become an SSRF amplifier.
 */
const testRateLimit = rateLimit({
  windowMs: 5 * 60_000,
  max: 10,
  key: (c) => `${callerIdentity(c)}|webhook-test`,
  message: "Too many webhook test deliveries. Try again in a few minutes.",
});

export const webhookRoutes = new Hono()
  .use(requireSession)

  // ── Outbound endpoints ─────────────────────────────────────────────────────

  // GET /webhooks/endpoints — masked list (URL is a hint, secret is a boolean)
  .get("/endpoints", requirePermission({ webhook: ["read"] }), async (c) => {
    const rows = await prisma.webhookEndpoint.findMany({ orderBy: { name: "asc" }, select: WEBHOOK_ENDPOINT_SELECT });
    return c.json({ items: rows.map(toEndpointDto) });
  })

  .get("/endpoints/:id", requirePermission({ webhook: ["read"] }), zValidator("param", idParam), async (c) => {
    const row = await prisma.webhookEndpoint.findUnique({ where: { id: c.req.valid("param").id }, select: WEBHOOK_ENDPOINT_SELECT });
    if (!row) throw notFound("Webhook endpoint");
    return c.json(toEndpointDto(row));
  })

  .post("/endpoints", requirePermission({ webhook: ["manage"] }), zValidator("json", WebhookEndpointCreateInput), async (c) => {
    const input = c.req.valid("json");
    if (await endpointNameTaken(input.name)) throw conflict(`A webhook endpoint named "${input.name}" already exists`);
    const dto = await createEndpoint(input, c.get("user")?.id ?? null);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "webhook_endpoint.create",
      entity: "WebhookEndpoint",
      entityId: String(dto.id),
      // urlHint + hasSecret only. The URL and the HMAC secret are not audited even
      // as hints of themselves: audit rows outlive endpoints and are readable by
      // anyone with audit.read.
      after: auditViewEndpoint(dto),
    });
    return c.json(dto, 201);
  })

  .patch(
    "/endpoints/:id",
    requirePermission({ webhook: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", WebhookEndpointUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      if (input.name && (await endpointNameTaken(input.name, id))) throw conflict(`A webhook endpoint named "${input.name}" already exists`);
      const before = await loadEndpoint(id);
      const { dto } = await updateEndpoint(id, input);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "data",
        action: "webhook_endpoint.update",
        entity: "WebhookEndpoint",
        entityId: String(id),
        before: auditViewEndpoint(before),
        after: auditViewEndpoint(dto),
      });
      return c.json(dto);
    },
  )

  .delete("/endpoints/:id", requirePermission({ webhook: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadEndpoint(id);
    // Deliveries cascade with the endpoint. That is the right call for storage, and
    // it is why the audit row keeps the name and hint: after deletion, this is the
    // only surviving answer to "what was pointing at that URL?".
    await prisma.webhookEndpoint.delete({ where: { id } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "webhook_endpoint.delete",
      entity: "WebhookEndpoint",
      entityId: String(id),
      before: auditViewEndpoint(before),
    });
    return c.json({ ok: true } satisfies z.infer<typeof OkResponse>);
  })

  /**
   * PUT /webhooks/endpoints/:id/quiet-hours — per-endpoint silence. DEFERS
   * deliveries rather than dropping them, so a nightly-silent endpoint still
   * receives yesterday's events when the window closes (bounded by
   * WEBHOOK_MAX_EVENT_AGE_MS). Distinct from maintenance windows, which SUPPRESS.
   */
  .put(
    "/endpoints/:id/quiet-hours",
    requirePermission({ webhook: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", WebhookQuietHoursInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const before = await loadEndpoint(id);
      const dto = await setQuietHours(id, c.req.valid("json"));
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "data",
        action: "webhook_endpoint.update",
        entity: "WebhookEndpoint",
        entityId: String(id),
        before: { quietHours: before.quietHours, quietTimezone: before.quietTimezone },
        after: { quietHours: dto.quietHours, quietTimezone: dto.quietTimezone },
      });
      return c.json(dto);
    },
  )

  /**
   * POST /webhooks/endpoints/:id/rotate-secret — a new HMAC signing secret.
   *
   * The only way to get a signing secret after creation, and the recovery path
   * when the old one leaked. Returned once. Rotating invalidates the sender's
   * copy immediately, so it breaks delivery on purpose: a stale secret must fail
   * loudly rather than keep working after a leak.
   */
  .post("/endpoints/:id/rotate-secret", requirePermission({ webhook: ["rotateToken"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadEndpoint(id);
    const { dto, secret } = await rotateEndpointSecret(id);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "webhook_endpoint.rotate_secret",
      entity: "WebhookEndpoint",
      entityId: String(id),
      after: { rotated: true, hadSecret: before.hasSecret, hasSecret: dto.hasSecret },
    });
    return c.json({ ...dto, secret });
  })

  /** GET /webhooks/endpoints/:id/deliveries — the outbound attempt log. */
  .get(
    "/endpoints/:id/deliveries",
    requirePermission({ webhook: ["read"] }),
    zValidator("param", idParam),
    zValidator("query", WebhookDeliveryListQuery),
    async (c) => {
      const { id } = c.req.valid("param");
      const exists = await prisma.webhookEndpoint.count({ where: { id } });
      if (!exists) throw notFound("Webhook endpoint");
      return c.json(await listDeliveries({ endpointId: id, ...c.req.valid("query") }));
    },
  )

  /** GET /webhooks/deliveries — recent deliveries across every endpoint. */
  .get("/deliveries", requirePermission({ webhook: ["read"] }), zValidator("query", WebhookDeliveryListQuery), async (c) => {
    return c.json(await listDeliveries(c.req.valid("query")));
  })

  /**
   * POST /webhooks/endpoints/:id/test — one synchronous delivery of a STABLE
   * synthetic payload. Never a real incident: clicking Test against a
   * third-party receiver must not be able to inject a fake outage into their
   * system, and the operator needs a payload they can diff against the docs.
   */
  .post(
    "/endpoints/:id/test",
    requirePermission({ webhook: ["manage"] }),
    testRateLimit,
    zValidator("param", idParam),
    async (c) => {
      const { id } = c.req.valid("param");
      const result = await testEndpoint(id);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        category: "notification",
        action: "webhook_endpoint.test",
        entity: "WebhookEndpoint",
        entityId: String(id),
        after: { ok: result.ok, statusCode: result.statusCode, latencyMs: result.latencyMs, deliveryId: result.deliveryId },
      });
      return c.json(result);
    },
  )

  // ── Inbound sources ────────────────────────────────────────────────────────

  .get("/sources", requirePermission({ webhook: ["read"] }), async (c) => {
    const rows = await prisma.webhookSource.findMany({ orderBy: { name: "asc" }, select: WEBHOOK_SOURCE_SELECT });
    return c.json({ items: await withSourceNames(rows) });
  })

  .get("/sources/:id", requirePermission({ webhook: ["read"] }), zValidator("param", idParam), async (c) => {
    const row = await prisma.webhookSource.findUnique({ where: { id: c.req.valid("param").id }, select: WEBHOOK_SOURCE_SELECT });
    if (!row) throw notFound("Webhook source");
    const [dto] = await withSourceNames([row]);
    return c.json(dto);
  })

  /**
   * POST /webhooks/sources — create, and see the ingest token exactly once.
   *
   * The response also carries the plaintext signing secret when the caller
   * supplied one, because the sender needs both to wire itself up and neither is
   * retrievable in the same shape later (a secret's read view is a hint). It also
   * returns the runbook's current wiring truth (`runbookDispatchable`,
   * `runbookRequiresApproval`) so the UI can say up front that a runbook still
   * needs marking dispatchable rather than letting it fail silently.
   */
  .post("/sources", requirePermission({ webhook: ["manage"] }), zValidator("json", WebhookSourceCreateInput), async (c) => {
    const input = c.req.valid("json");
    if (await sourceNameTaken(input.name)) throw conflict(`A webhook source named "${input.name}" already exists`);
    const { dto, token, signingSecret } = await createSource(input, c.get("user")?.id ?? null);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "webhook_source.create",
      entity: "WebhookSource",
      entityId: String(dto.id),
      after: { ...auditViewSource(dto), hasToken: true },
    });
    return c.json({ ...dto, token, signingSecret }, 201);
  })

  .patch(
    "/sources/:id",
    requirePermission({ webhook: ["manage"] }),
    zValidator("param", idParam),
    zValidator("json", WebhookSourceUpdateInput),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      if (input.name && (await sourceNameTaken(input.name, id))) throw conflict(`A webhook source named "${input.name}" already exists`);
      const before = await loadSource(id);
      const dto = await updateSource(id, input);
      await writeAuditDirect({
        ctx: getAuditCtx(c),
        // Wiring a source to a runbook is a security-relevant change, not routine
        // inventory data. Category by what the edit can cause, not by which table.
        category: input.runbookId !== undefined || input.runbookParams !== undefined ? "security" : "data",
        action: "webhook_source.update",
        entity: "WebhookSource",
        entityId: String(id),
        before: auditViewSource(before),
        after: auditViewSource(dto),
      });
      return c.json(dto);
    },
  )

  .delete("/sources/:id", requirePermission({ webhook: ["delete"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadSource(id);
    // Deleting the source is what revokes the token: the ingest lookup reads the
    // source row, so a deleted source's token 404s on the next POST. The inbound
    // log cascades with it, and the audit row keeps the name and prefix.
    await prisma.webhookSource.delete({ where: { id } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "data",
      action: "webhook_source.delete",
      entity: "WebhookSource",
      entityId: String(id),
      before: auditViewSource(before),
    });
    return c.json({ ok: true } satisfies z.infer<typeof OkResponse>);
  })

  /**
   * POST /webhooks/sources/:id/rotate-token — cuts off a leaked ingest token at
   * once. The new token is in this one response and nowhere else in plaintext.
   */
  .post("/sources/:id/rotate-token", requirePermission({ webhook: ["rotateToken"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const before = await loadSource(id);
    const { dto, token } = await rotateToken(id);
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      action: "webhook_source.rotate_token",
      entity: "WebhookSource",
      entityId: String(id),
      // Prefix before, prefix after: enough to tell the two links apart, neither
      // of them a token.
      before: { tokenPrefix: before.tokenPrefix },
      after: { tokenPrefix: dto.tokenPrefix },
    });
    return c.json(dto);
  })

  /** POST /webhooks/sources/:id/reveal-token — shows the existing token again. */
  .post("/sources/:id/reveal-token", requirePermission({ webhook: ["rotateToken"] }), zValidator("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const token = await revealToken(id);
    const row = await prisma.webhookSource.findUnique({ where: { id }, select: { tokenPrefix: true } });
    await writeAuditDirect({
      ctx: getAuditCtx(c),
      category: "security",
      // Audited under the rotate action like a status page's reveal: the audit
      // trail should not gain a second vocabulary for "this credential surfaced".
      action: "webhook_source.reveal_token",
      entity: "WebhookSource",
      entityId: String(id),
      after: { revealed: true, tokenPrefix: row?.tokenPrefix ?? null },
    });
    return c.json({ token, ingestPath: ingestPathFor(token) });
  })

  /** GET /webhooks/sources/:id/inbound — what the outside world actually posted. */
  .get(
    "/sources/:sourceId/inbound",
    requirePermission({ webhook: ["read"] }),
    zValidator("param", sourceIdParam),
    zValidator("query", WebhookInboundListQuery),
    async (c) => {
      const { sourceId } = c.req.valid("param");
      const exists = await prisma.webhookSource.count({ where: { id: sourceId } });
      if (!exists) throw notFound("Webhook source");
      return c.json(await listInbound({ sourceId, ...c.req.valid("query") }));
    },
  )

  /** GET /webhooks/inbound — recent inbound POSTs across every source. */
  .get("/inbound", requirePermission({ webhook: ["read"] }), zValidator("query", WebhookInboundListQuery), async (c) => {
    return c.json(await listInbound(c.req.valid("query")));
  });

/** Loads for the audit `before` view. Throws 404 rather than auditing a null. */
async function loadEndpoint(id: number): Promise<WebhookEndpointDto> {
  const row = await prisma.webhookEndpoint.findUnique({ where: { id }, select: WEBHOOK_ENDPOINT_SELECT });
  if (!row) throw notFound("Webhook endpoint");
  return toEndpointDto(row);
}

async function loadSource(id: number): Promise<WebhookSourceDto> {
  const row = await prisma.webhookSource.findUnique({ where: { id }, select: WEBHOOK_SOURCE_SELECT });
  if (!row) throw notFound("Webhook source");
  return toSourceDto(row);
}
