# 🔐 Authentication: passkeys, SSO, SCIM, MFA enforcement

RackMap's auth core is [Better Auth](https://www.better-auth.com) (email+password,
sessions, TOTP 2FA with recovery codes). Tier-4 added the enterprise surface around
it: **passkeys**, **OIDC single sign-on**, **JIT provisioning**, **group → role
mapping**, **enforced SSO**, **SCIM 2.0**, and **org-wide MFA enforcement**.

Nothing in this document changes default behaviour. Every enterprise behaviour is
off until an admin turns it on, and each is additionally gated by the licence tier
(see [Licence gates](#licence-gates)).

## Where the parts live

| Concern | Code |
|---|---|
| Policy row (single row, id 1) + gates | `apps/api/src/services/auth-policy.service.ts` |
| OIDC relying party, IdP secret sealing, group mapping engine | `apps/api/src/services/idp.service.ts` |
| WebAuthn (registration, assertion, clone detection) | `apps/api/src/lib/webauthn.ts` |
| SCIM 2.0 server | `apps/api/src/modules/enterprise-auth/scim.routes.ts` + `services/scim.service.ts` |
| Sign-in interception (enforced SSO, MFA deadline) | `apps/api/src/modules/enterprise-auth/enforcement.ts`, wired in `plugins/auth.ts` |
| One-time-token handoff | `apps/api/src/lib/session-handoff.ts` |
| Admin HTTP surface | `/api/v1/auth-admin/*` |
| Self-service passkeys | `/api/v1/passkeys/*` |
| SSO browser flow | `/api/v1/public/sso/*` |
| Tables | `AuthPolicy`, `IdpConnection`, `IdpGroupMapping`, `AuthPendingUser`, `Passkey`, `PasskeyChallenge`, `SsoFlow`, `ScimToken` (migration `20261221000000_t4_enterprise_auth`) |

## Passkeys (free, always available)

Users add passkeys on **Settings → Security**; admins can sign in with one from the
login page. Passkeys are free forever — the same reasoning as bare SSO in
[open-core.md](open-core.md): a security upgrade that is behind a paywall is a
security downgrade for the free tier.

Implementation notes (why there is no new dependency):

- The ceremony is **WebAuthn Level 3, written on `node:crypto`** (CBOR decode of the
  attestation object, ES256/RS256 verification, authenticator-data parsing). The
  `@simplewebauthn` packages are dev-only.
- `rpId` is the register/sign-in origin's hostname (`AUTH_WEBAUTHN_RP_ID` overrides),
  so a passkey created on `rackmap.example.com` cannot be used anywhere else.
- Signature counters are stored per credential. A counter that does not increase is
  the spec's signature of a **cloned authenticator**: it raises a loud
  `security.sign_count_anomaly` audit entry, but the sign-in is **not** blocked —
  some pass managers mishandle counters, and bricking someone's only key on a false
  positive is the worse failure. An admin disables the passkey from the audit trail.
- Sign-in ends with a **one-time token**, not a session cookie (`session-handoff.ts`):
  the passkey ceremony runs *before* you have a session, so the API hands the browser
  a single-use token (hashed at rest, ~60 s TTL, one shot) that the web app redeems at
  `POST /api/auth/one-time-token/verify`. The token travels in a **URL fragment**
  (`/dashboard#ott=…`) because fragments are not sent in `Referer:` headers and never
  reach a server log.
- Attestation is verified for format and self-consistency (`packed` self-attestation
  and `none`). **Trust-root/AAGUID allow-lists are deliberately not enforced** — an
  allow-list without a curated metadata service is theatre; the useful signal is the
  counter and user-verification flag.

## OIDC single sign-on

Admins add connections on **Admin → Authentication → Identity providers**. RackMap is
a plain OIDC *relying party*: it does discovery (`/.well-known/openid-configuration`
via the outbound policy below), uses **PKCE `S256`**, `state`, and `nonce`, and
verifies `id_token` signatures against the IdP's JWKS (RS256 and ES256).

Flow:

1. `GET /api/v1/public/sso/start/:providerId?returnTo=/servers` → creates a one-shot
   `SsoFlow` row (10 min TTL) holding verifier/nonce/returnTo, then `302` to the IdP.
2. IdP redirects to `GET /api/v1/public/sso/callback`. Errors leave the flow and land
   on `${WEB_ORIGIN}/login#ssoError=<code>` — the user gets a message, the API never
   renders HTML.
3. On success: subject → existing user (by `sub` link, else by verified email), or JIT
   provisioning, or the **approval queue**; then group mapping; then an OTT
   redirect to `${WEB_ORIGIN}<returnTo>#ott=…`. An unapproved JIT user gets
   `#ssoPending=1` and a "waiting for an admin" screen instead.

### The client secret is sealed, never stored

`IdpConnection.clientSecretEnc` holds the secret sealed into the same vault envelope
used by BMC passwords and NetBox tokens (`sealed` header, envelope key, AAD bound to
the connection). Consequences:

- No endpoint ever returns it. DTOs carry `hasSecret: boolean`; rotation is "set a new
  one", not "edit the existing one".
- Re-sealed-on-demand means an app-key rotation forces an admin to re-enter IdP
  secrets rather than silently decrypting with a stale key.
- An attacker who dumps Postgres still needs the vault master to run an SSO flow.

### Outbound policy for IdP traffic

SSO makes RackMap speak to a URL an admin typed. That is the SSRF shape that leaks
cloud credentials (`http://169.254.169.254/`), so IdP traffic gets its own outbound
rule in the shared SSRF guard: private/loopback/link-local and plain `http://` are
refused unless explicitly allowed (see `AUTH_IDP_OUTBOUND_*` below).

### Recipes

The redirect URI to register at the IdP is always:

```text
https://<your-rackmap-origin>/api/v1/public/sso/callback
```

| IdP | Issuer | Scopes | Notes |
|---|---|---|---|
| **Keycloak** | `https://keycloak.example.com/realms/<realm>` | `openid profile email groups` | Enable *Client authentication*; PKCE S256 must stay on; group claim `groups` (realm client role `groups` mapper) |
| **Entra ID** | `https://login.microsoftonline.com/<tenant-id>/v2.0` | `openid profile email` (+ `GroupMember.Read.All` app permission if you want groups) | Group claim: use the optional claim or a claims-mapping policy, then set group claim to `groups`; object IDs, not names |
| **Google Workspace** | `https://accounts.google.com` | `openid profile email` | No groups in the token — group mapping needs Groups via the Admin SDK, so run with JIT default role instead; allow the domain in Allowed email domains |
| **Okta** | `https://<tenant>.okta.com` | `openid profile email groups` | Add a *Groups* claim (Expression: `user.groups`) to the app's ID token, filter "Membership of groups matching regex `.*`"; use SCIM for lifecycle |

## Enforced SSO

With `ssoEnforced` on, **every** email is governed when **Allowed email domains** is
empty; set the list (e.g. `corp.example.com`) to limit enforcement to the domains your
IdP actually owns. Password sign-in for a governed address is refused in a
*before*-hook, so it never reaches password verification, and unknown and governed
addresses get one identical message — no oracle for "this address exists and is
SSO-owned". **Two doors stay open, on purpose:**

1. **Passkeys.** The hook skips any account that owns at least one passkey, so such an
   account keeps both doors (password and passkey) while everyone else in the domain
   loses the password door. Rationale: a WebAuthn assertion is a phishing-resistant
   proof — the origin check lives inside the signature — and passkey sign-in does not
   depend on the IdP being reachable. This is the shape Entra and Google document for
   enforced-SSO rollouts.
2. **Break-glass.** `AUTH_BREAK_GLASS_USER` names one email exempt from enforced SSO
   *and* from MFA enforcement, and it is read fresh from the environment on every
   sign-in.

Break-glass runbook: if the IdP is dead and you are locked out, set
`AUTH_BREAK_GLASS_USER=you@corp.example.com` in the API's environment and restart the
API (no DB access needed). Leave it set until the IdP is back. Once in, either turn
off `ssoEnforced` for a maintenance window or fix the IdP. The sign-in lands in the
audit log as an ordinary `auth.sign_in` (the policy change itself is an
`auth.policy_update` row with `ssoEnforced` in its diff), and the variable should be
unset again as soon as the IdP recovers; the account must have its own strong MFA
since it bypasses enforcement, not authentication.

## JIT provisioning and the approval queue

`ssoJitProvisioning` on ⇒ an unknown SSO subject gets a RackMap account on first
login, with `jitDefaultRole` (default `viewer`; the role is clamped to
editor/viewer unless mapping explicitly grants admin). If `jitRequireApproval` is on
(the default), the account is created *disabled* and waits in **Admin →
Authentication → Approvals** until an admin approves (optionally promoting the role)
or rejects. Pending users see a "request submitted" screen, never an error page.

## Group → role mapping

Per-connection rules (`precedence` highest wins, ties resolve to the more restrictive
role):

- Exact match on the group claim value (`rackmap-admins`), or subtree match with a
  trailing `*` (`rackmap:*`).
- `allowSuperAdmin` on a rule is the only way a mapped role can be `admin` — without
  it, an IdP that starts sending a new group name cannot escalate anyone to admin.
- **Mapping on + no rule matched ⇒ the user falls back to `jitDefaultRole`.** That is
  what makes leaving an IdP group *demote* them, including on the IdP side if it is
  authoritative for role. With mapping *off*, the role RackMap has is kept.
- The admin dialog previews a mapping against pasted claims before saving
  (`POST /api/v1/auth-admin/mappings/preview`) — you see the verdict, the matching
  rule, and whether it would be clamped.

## SCIM 2.0 server

Mounted at **`/scim/v2`** (outside `/api/v1` because IdPs are configured with a base
URL and appends the standard paths itself). It uses bearer tokens created on Admin →
Authentication → SCIM; the token is shown **once** at creation (format `scim_` + 64
hex), stored only as its SHA-256 hash like an API key, and revocation is instant (the
row is deleted).

Supported: `ServiceProviderConfig`/`ResourceTypes`/`Schemas` discovery, `Users`
list (with `userName`/`emails.value` filters, `startIndex`/`count` pagination), get,
create, `PUT` (replace), `PATCH` (add/replace/remove on `active`, `name`,
`emails`), delete (soft + `banReason`, idempotent → always `204`). `Groups` are
**read-only, derived**: `role:admin` / `role:editor` / `role:viewer`, so an IdP can
*read* RackMap roles and manage membership only if it treats those as export-only.
`POST /Groups` and role-changing `PATCH`es are refused with `403` rather than
silently accepted — accepting a group write RackMap ignores is worse than refusing.

Idempotency and safety rules worth knowing:

- Gate order is **policy → bearer token**, so with SCIM disabled you get `403` for a
  garbage token, not `401`: no oracle for "is SCIM on and is this token valid".
- `active: false` deactivates (`banned` + reason) but never deletes; `DELETE /Users`
  is a soft ban with a distinct `banReason`.
- Okta-style `PUT` with no `active` field preserves the existing SCIM ban rather than
  silently re-enabling someone.
- The break-glass email cannot be disabled or deleted over SCIM (`403`), so a
  compromised IdP cannot remove the last door.
- Every SCIM write audits with the *token's* name (`scim:okta-prod`) as the actor, not
  a phantom user, so the audit log reads per-connection.

curl smoke test:

```bash
curl -s -H "Authorization: Bearer scim_…" -H "Content-Type: application/scim+json" \
  https://rackmap.example.com/scim/v2/Users?count=2
curl -s -X PATCH \
  -H "Authorization: Bearer scim_…" -H "Content-Type: application/scim+json" \
  -d '{"schemas":["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
       "Operations":[{"op":"replace","value":{"active":false}}]}' \
  https://rackmap.example.com/scim/v2/Users/42
```

## MFA enforcement with grace

`ssoMfaEnforced` (+ a licence) ⇒ users who have no second factor get a **deadline**
stamped at sign-in (`mfaDeadlineAt` = now + `mfaGraceDays`, default 14) and see a
countdown banner on the Security page. After the deadline, sign-in is refused *without
establishing a session* — the user gets a page telling them to contact an admin, and
the admin clears that user's `mfaDeadlineAt` (there is no per-user override control in
the UI yet — the field is cleared on the user row, or the policy is turned down).
Users who **already have** 2FA enabled are untouched, and the break-glass email is
exempt. RackMap's 2FA is Better Auth's TOTP plus single-use recovery codes —
enforcement adds the date, not a new factor.

Licence-gated enforcement changes are audited (`auth.policy_update`, before/after
diff) and refused with an upgrade sentence when the tier does not include the
capability.

## Licence gates

| Capability (`AuthFeature`) | Free | Pro | Enterprise |
|---|---|---|---|
| `passkeys` | ✓ | ✓ | ✓ |
| `sso_oidc` | — | ✓ | ✓ |
| `jit_provisioning` | — | ✓ | ✓ |
| `sso_enforced` | — | — | ✓ |
| `group_mapping` | — | — | ✓ |
| `scim` | — | — | ✓ |
| `mfa_enforced` | — | — | ✓ |

Reads (viewing policy/connections) always work for `authConfig.read` holders; **only
writes that change gated behaviour are refused**, with `403` and an upgrade hint, so a
downgraded instance is still debuggable. Entitlement reads fail *open* (a broken
licence row must not disable auth) while the write gate re-reads strictly and fails
*closed*. `passkeys` never reaches a gate.

## Environment variables

Set in `apps/api/.env` (or the Compose environment). Full table in
[CONFIGURATION.md](CONFIGURATION.md); this is the auth-specific cut.

| Variable | Default | Meaning |
|---|---|---|
| `AUTH_OIDC_ENABLED` | `false` | Master switch for the SSO feature surface (policy default seed) |
| `AUTH_SSO_ENFORCED` | `false` | Policy default for refusing passwords on IdP-owned domains |
| `AUTH_JIT_PROVISIONING` | `false` | Policy default for create-on-first-SSO-login |
| `AUTH_JIT_REQUIRE_APPROVAL` | `true` | JIT accounts start disabled and wait in Approvals |
| `AUTH_DEFAULT_JIT_ROLE` | `viewer` | Role for JIT accounts (also the demotion target of group mapping) |
| `AUTH_GROUP_MAPPING_ENABLED` | `false` | Policy default for the group→role engine |
| `AUTH_SCIM_ENABLED` | `false` | Policy default for the SCIM server |
| `AUTH_MFA_REQUIRED` | `false` | Policy default for MFA enforcement |
| `AUTH_MFA_GRACE_DAYS` | `14` | Days before a factorless user is locked out (0–90) |
| `AUTH_ALLOWED_EMAIL_DOMAINS` | *(unset)* | Comma list. Empty = any domain may use passwords (pre-T4 behaviour) |
| `AUTH_BREAK_GLASS_USER` | *(unset)* | One email exempt from SSO + MFA enforcement; read fresh per sign-in |
| `AUTH_WEBAUTHN_RP_ID` | *(request origin)* | `rpId` for passkeys; set it when behind a CDN/multi-hostname |
| `AUTH_WEBAUTHN_RP_NAME` | `RackMap` | Display name in the browser's passkey prompt |
| `AUTH_IDP_OUTBOUND_ALLOW_PRIVATE` | `false` | Allow IdP discovery/token calls to RFC1918 (private IdP = explicit opt-in) |
| `AUTH_IDP_OUTBOUND_ALLOW_HTTP` | `false` | Allow `http://` issuers (loopback tests / isolated labs) |
| `AUTH_IDP_OUTBOUND_ALLOWLIST` | *(unset)* | Comma list of exact hosts that bypass the private/http blocks |
| `AUTH_IDP_TIMEOUT_MS` | `5000` | Timeout for every outbound IdP call (250–30000) |

The policy row *seeds* from these and then wins; the admin page edits the row, and the
`locked` markers on the page show which fields an env-imposed floor keeps pinned.

## What is deliberately not here

- **SAML.** better-auth ships no SAML plugin and hand-rolling SAML 2.0 (XML
  signatures, `XXE`/`XSLT` surface, canonicalisation pitfalls — the historical CVE
  factory) is not responsible on a shared schedule. OIDC covers the same admin jobs
  for Keycloak/Entra/Google/Okta; if SAML is required, put an OIDC↔SAML broker in
  front and register *it* as the connection.
- **Attestation trust roots / FIDO MDS.** Documented under passkeys above.
- `fido-u2f` attestation format and `EdDSA` are recognised on the wire but refused
  rather than "verified" by a path that does not actually verify them.
- Multi-tenant IdP assignment (per-client SSO) — the table has tenant hooks but no
  tenancy exists yet.
