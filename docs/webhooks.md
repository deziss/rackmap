# 🔗 Webhooks (both directions)

This page is the trust model — the parts people get wrong. Every `WEBHOOK_*` setting
is listed in [CONFIGURATION.md](./CONFIGURATION.md#webhooks-inbound-and-outbound-t2-6).

Outbound, RackMap POSTs its alert events to URLs you register. Inbound, systems you
do not control POST events to RackMap. They share a UI (sidebar → Webhooks), a
secret-handling convention, and nothing else. The full trust model is in
[docs/CONFIGURATION.md](./CONFIGURATION.md#webhooks-inbound-and-outbound-t2-6);
the parts people get wrong are these:

**Outbound endpoints.** The destination URL is admin configuration that the server
POSTs to unattended, which is a request-forgery primitive unless guarded, so an
endpoint URL never goes anywhere except through the same outbound guard as alert
webhooks: every resolved address checked, socket pinned to it, link-local and
cloud-metadata ranges always refused, redirects never followed, response body capped.
They reuse the `ALERT_OUTBOUND_*` policy, deliberately — not the probe policy. The
URL and the HMAC secret are sealed at rest and cannot be read back by anyone; the UI
shows a masked hint (`hooks.example.com/…/c123`). Read the hint, rotate on doubt.

**Inbound sources.** The caller is anonymous on the open internet, so say exactly
what is and is not true of it:

- The ingest URL contains a **bearer token**. Whoever holds it can post as that
  source. It is not an identity. Losing it means Rotate, not a password reset.
- An HMAC signature (`X-RackMap-Signature: sha256=HMAC(secret, timestamp + "." + rawBody)`,
  verified over the raw body) proves the sender **knows the secret**. It does not
  prove who they are. It is replay protection and tamper-evidence, not authentication
  in the identity sense.
- **Replay protection is a clock window, exactly `WEBHOOK_INBOUND_MAX_SKEW_SECONDS`
  (default 300 s), enforced in both directions when a signature timestamp is present.
  There is no nonce cache.** A captured request can be replayed inside that window.
  Per-source dedupe (admin-named path, else `X-RackMap-Event-Id`) keeps the damage
  from a duplicate at one recorded row and zero repeated actions, which is
  best-effort — it is not replay protection and is not sold as such.
- A payload can never name a server, an action, or a runbook. An admin chose each
  when wiring the source; the payload supplies *values* for payload paths the admin
  already named. So the most a hostile (or compromised) sender can do is exactly what
  you wired — repeatedly, up to the rate limits.
- The runbook mark is the invariant: `PUT /runbooks/:id/webhook-dispatchable` is the
  only way a source gets runbook power; the mark is admin-only, re-read on every
  request (unmarking is an immediate kill switch), and grants nothing by itself —
  the runbook's `requireApproval`/`runAs` still apply, and a webhook run has
  `requestedById: null`, making self-approval structurally impossible.
- The ingest route is mounted **before** API-key auth, deliberately: webhooks carry
  secrets in headers (`Authorization` is where many senders put their HMAC key);
  it never answers 401 — unknown or revoked tokens 404 and are not even recorded, so
  token guessing cannot fill your log or burn your rate limit per token.
- One header is read for observability, not trust: a W3C `traceparent` on a POST
  that dispatches a runbook is parsed strictly, canonicalized, and stored on the
  run (`traceParentUpstream`) so the executor continues the sender's trace
  (T3-OTEL). Malformed or oversized values are discarded, nothing is stored
  verbatim, and the header is intentionally NOT kept in the inbound log. It
  carries random ids only; a hostile sender can influence which trace a run
  appears in, nothing else.

**Maintenance windows.** Outbound webhook delivery is a delivery, so it obeys the
alert rules: suppression decided once at emission time, resolves never suppressed,
`escalation` events exempt. **Inbound ingest is never suppressed by a maintenance
window** — recording what someone told you is not the same as notifying them, and a
silent drop during your own maintenance would lose their evidence. Per-endpoint quiet
hours defer deliveries instead of dropping them.
