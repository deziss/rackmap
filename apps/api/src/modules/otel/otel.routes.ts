import { Hono } from "hono";
import { env } from "../../env.js";
import { notFound } from "../../lib/errors.js";
import { otelStats, otelTail, TAIL_RING_SIZE } from "../../lib/otel.js";
import { requirePermission } from "../../middleware/require-permission.js";
import { requireSession } from "../../middleware/session.js";

/**
 * Dev/diagnostic access to the trace exporter (T3-OTEL).
 *
 * This is NOT a trace UI and never will be — the collector (Tempo, Jaeger, …)
 * is the trace UI. These two endpoints answer one narrow operational question:
 * "is RackMap producing and shipping spans at all, and what do they look like?"
 * That question otherwise costs an operator a packet capture.
 *
 *   GET /api/v1/otel/stats  — exporter counters + config verdict, no spans
 *   GET /api/v1/otel/tail   — the last ≤200 serialized spans THIS instance
 *                             enqueued, ONLY while OTEL_TAIL_RING_ENABLED is on
 *
 * `stats` requires a session with `runbook:read` — the same permission that
 * already shows run history, hostnames and run status, i.e. the same class of
 * information the counters summarize. API keys qualify, so
 * `curl -H "Authorization: Bearer …"` works.
 * `tail` additionally requires the **admin** role: the ring holds live span
 * content, which deserves one notch more than run-history's contract.
 *
 * `tail` is per-process and disappears on restart by design: a bounded ring in
 * memory cannot be an audit log, and pretending otherwise would be a way to
 * leak trace content at scale. The ring is off unless explicitly enabled,
 * because holding serialized spans costs memory on every replica forever.
 *
 * There is intentionally no content beyond what lib/otel-attrs.ts puts on a
 * span: no script text, no parameter values, no output. Turning this route on
 * does not create a new way to see secrets; the redaction tests enforce that.
 */
export const otelRoutes = new Hono()
  .use(requireSession)

  // GET /otel/stats — counters only; safe with the ring disabled.
  .get("/stats", requirePermission({ runbook: ["read"] }), (c) =>
    c.json({
      ok: true,
      ...otelStats(),
      tailRingEnabled: env.OTEL_TAIL_RING_ENABLED,
      tailRingSize: TAIL_RING_SIZE,
    }),
  )

  // GET /otel/tail?limit=N — dev-only span inspector (see module docstring).
  // Admin-only on purpose (and documented dev-only): the ring holds live span
  // content, which is more than runbook:read's normal contract.
  .get("/tail", requirePermission({ runbook: ["read"] }), (c, next) => {
    if (c.get("user")?.role !== "admin") return c.json({ error: { code: "FORBIDDEN", message: "Admin only" } }, 403);
    return next();
  }, (c) => {
    if (!env.OTEL_TAIL_RING_ENABLED) {
      // 404, not 403: with the ring off there is nothing here, which is the
      // truth and leaks no configuration detail.
      throw notFound("Otel tail ring (set OTEL_TAIL_RING_ENABLED=true to enable it)");
    }
    const raw = Number(c.req.query("limit"));
    const spans = otelTail(Number.isFinite(raw) ? raw : 50);
    return c.json({ ok: true, enabled: env.OTEL_ENABLED, count: spans.length, spans });
  });
