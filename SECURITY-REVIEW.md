# Security, compliance and code review - 2025-12-25

Full review of this repository across code quality, security, and compliance /
governance. Every confirmed finding was fixed in the same pass. All findings below
were independently verified against the source before being acted on; a sizable
number of reviewed claims turned out to be **false** and are listed in
"Retracted" below so that nobody re-implements them as "fixes" later.

Status: **all listed findings are fixed** and covered by tests. Changes were left
uncommitted for review - `git diff` is the record.

Verification at time of writing: API 198 files / 4753 tests passing, and 4768/4769
on a later full run (the single failure was a load-induced 5s timeout in
`webhooks-inbound.test.ts`, green in isolation); web 126 tests; `tsc --noEmit`
clean in both workspaces; `vite build` clean; `docker compose config` valid.

---

## Findings

| # | Severity | File | Vulnerability |
|---|----------|------|---------------|
| 1 | CRITICAL | `apps/api/src/lib/client-ip.ts` | Attacker-controlled `X-Forwarded-For` taken as the client identity |
| 2 | CRITICAL | `apps/api/src/lib/vault-session.ts` | Constant `"anonymous"` vault-key bucket shared by all unattributable requests |
| 3 | HIGH | `apps/web/nginx.conf`, `apps/web/nginx-headers.conf` | No CSP and no `frame-ancestors` on an app that reveals root credentials; `server_tokens` on |
| 4 | HIGH | `server.service.ts`, `import.service.ts`, `cloud/sync.service.ts` | Licence `maxServers` cap not enforced on create / import / cloud-sync |
| 5 | HIGH | `apps/api/src/modules/servers/server.service.ts` | Unvalidated `sortBy` passed into Prisma `orderBy` |
| 6 | MEDIUM | `apps/api/src/lib/errors.ts` | Prisma errors surfaced as 500, leaking internal detail |
| 7 | MEDIUM | `status-page.service.ts`, `iaac/iaac.export.ts`, `maintenance/windows.service.ts` | Soft-deleted servers/services still published to the public status page |
| 8 | MEDIUM | `apps/api/src/modules/compliance/compliance.routes.ts` | Soft-deleted policy retained its unique name, enabling name squatting |
| 9 | MEDIUM | `apps/api/src/modules/mcp/mcp.routes.ts` | Unbounded JSON-RPC batch (amplification / DoS) |
| 10 | MEDIUM | `apps/api/src/services/rotation.service.ts` | Dead-but-reachable private-key decrypt primitive |
| 11 | MEDIUM | `docker-compose.yml`, `.github/workflows/ci.yml` | Bare `KEY:` env override silently defeating proxy trust; default-write workflow token |
| 12 | LOW | `apps/web/src/components/import-wizard.tsx` | Import reported success on 403/413/500 ("Imported undefined servers") |
| 13 | LOW | `apps/web/src/routes/_auth.servers.$serverId.tsx` | Over-escaped CPU-core regex never matched |
| 14 | LOW | `apps/web/src/lib/files-api.ts`, `apps/web/src/main.tsx` | Cache key missing `hidden`; unguarded `localStorage` at module scope |

### 1 - Forwarded-header trust (`client-ip.ts`)

This value keys rate limiters, is recorded as audit provenance, and pins SSH CA
certificates when `requireSourceIp` is set, so an error here is not cosmetic.
Three separate defects, all fixed:

1. **Leftmost entry taken.** nginx appends the real peer
   (`$proxy_add_x_forwarded_for`), so `[0]` is the attacker's invention. The
   **rightmost** entry is the one the proxy wrote from the socket.
2. **Non-canonical answers.** The return value is a cache key, so returning the
   caller's own spelling let one client mint unbounded buckets by re-spelling its
   address (`FE80::1` / `fe80::1`, `2001:0db8::1` / `2001:db8::1`,
   `::ffff:1.2.3.4` / `1.2.3.4`) and put a `%zone` suffix into keys and logs.
   Answers are now canonical: lowercase, zero-compressed, IPv4-mapped folded,
   zone id dropped.
3. **Chain believed when there is no socket peer.** Every hop "passes"
   verification against a peer that does not exist, so the first header line
   became the client. Now: no peer address gives `unknown`, which fails closed -
   the SSH CA path refuses to sign an IP-pinned certificate for `unknown`.

Tested adversarially (malformed IPv4/IPv6, zone ids, ports, brackets, leading
zeros, octets over 255, repeated headers, 300-byte values) across both
`TRUST_PROXY` modes and four `TRUSTED_PROXY_CIDRS` configurations in
`client-ip-adversarial.test.ts`.

### 2 - Vault session bucket (`vault-session.ts`)

Two duplicated `getSessionToken` helpers returned the literal `"anonymous"` for
unauthenticated requests. That hashes to a fixed, publicly derivable vault-key
bucket shared by every unattributable request, so any DEK stored under it is
usable by all of them. Replaced by one `getVaultSessionToken()` returning
`string | undefined`, with the invariant documented at the definition and
`vault.service.ts`'s existing fall-through used by background paths.

### 3 - Web headers

`script-src` has **no** `'unsafe-inline'`: the shipped `index.html` loads only
hashed module scripts and the SPA has no inline handlers, so the policy is
enforceable today and turns any future DOM-injection bug into a blocked resource
instead of session theft. `frame-ancestors 'self'` matters here more than on a
typical site - the normal affordances of this console are "show me this host's
root password" and "run this script as root". `style-src` does keep
`'unsafe-inline'` because Radix attaches inline styles to animated content.

The headers live in `nginx-headers.conf` and are `include`d **twice**: nginx does
not inherit `add_header` into a location that declares its own, and the
static-asset location sets `Cache-Control`, so without the second include every
`.js`/`.css`/`.svg` response would carry no security headers at all.

**Validated in a real browser, not by inspection.** Headless Chrome against the
actual production bundle initially reported one genuine violation - `script-src`
blocked `eval` - from zod v4's JIT-support probe (`Function("")` inside a
try/catch). Parsing is unaffected (it falls back to its non-JIT parser, confirmed
by rendering under V8 `--jitless` with no JS errors), but the caught throw is
still reported on every page load. Fixed with zod's own documented `jitless`
switch applied as a build **banner** in `vite.config.ts`: ES imports are hoisted,
so a route module's module-scope `z.object({...})` parses before any statement in
`main.tsx` can run, and a chunk banner is always emitted first. Result:
`{"csp":[],"errs":[]}` with the app rendering normally.

### 4 - Licence cap

`assertCanAddServer()` was enforced on one path only. Added at the top of
`createServer()`, per-row inside `importServers()`, and per-instance in
`upsertInstance()` for cloud sync (which owns its own tenant bookkeeping and so
does not call `createServer`). Cloud sync reports the existing `outcome: "error"`
per instance rather than aborting the run, keeping the shared result enum,
OpenAPI snapshot and UI badge map untouched. Unlimited (`maxServers: -1`) is
honoured through `canAddServer`.

### 5-14 - Notes

- `SORTABLE_SERVER_FIELDS` allowlists `sortBy`; anything else is ignored rather
  than reaching Prisma.
- `translatePrismaError` maps P2002 to 409, P2003 to 400 (naming the column, not
  the table), P2025 to 404, P2000 to 400; anything else stays a 500, and a
  non-Prisma error that happens to carry a `code` is ignored.
- Policy soft delete releases the name with a `~deleted-${id}` suffix, the
  convention already used by `deleteRunbook()` - no schema change, no migration.
- `MCP_MAX_BATCH_SIZE` (default 10, max 100) rejects oversized batches with
  JSON-RPC `-32600` / HTTP 413.
- `revealRotationPrivateKey()` was deleted outright and the write-only invariant
  documented where the engine reads it.

### Side effect worth knowing

`ssh-ca.service.ts` `cidrOf()` carried its own looser address regexes plus an
`isIpv6()` helper. That helper rejected `::1` while accepting fragments such as
`2001:db8`, which produced a `/128` pin for something that was never a complete
address, and its IPv4 branch pinned `010.1.1.1` (octal to some resolvers). On a
dual-stack listener the peer arrives as `::ffff:1.2.3.4`, whose dots made
`cidrOf` return nothing, so IP-pinned certificate issuance failed closed and an
operator saw a spurious "could not determine client IP". Both now share the one
strict parser in `client-ip.ts` through `canonicalAddress()`.

---

## Retracted - do NOT "fix" these

Checked against source and found to be non-issues. Recorded because each looks
plausible and would otherwise be re-reported:

- `EscalationStep` / `MaintenanceAck` missing cascade deletes - already
  `onDelete: Cascade`.
- Missing `authorKind.user` i18n key - both values resolve.
- `toApiError` "does not match `err.body`" - it matches correctly.
- `SavedView` insert returning 400 - there is no unique constraint to violate.
- MCP usage counter "losing writes" - deliberate fire-and-forget.
- **Read routes not calling `assertFeatureEnabled`** - intentional and
  documented: `docs/open-core.md:100` states "read/list stays free", with the
  rationale.
- `docker-publish.yml` excessive permissions - already correct per-job.
- `tenantFilter()` treating `0` as truthy - `scopedTenantId()` returns `0` as the
  MSP-off sentinel, so the conditional is right.
- `service-import-wizard` ignoring `res.ok` - it already checks.
- "2 of 5 server-creation paths cap-checked" - MCP and the remaining route were
  already covered.

Judged not worth changing, with reasons: RustFS presigned `:?` query in the CSP
(would break the documented quickstart), `BackupObjectCopy.bytes` to `BigInt`
(needs a migration in a released project), ESLint wiring
(`apps/web/eslint.config.js` exists but eslint is not installed and there is no
`lint` script - wiring it is a project decision, not a fix), a11y names on
icon-only buttons, route-level code splitting, the `__default` audit (28 hits,
all generated or CJS-interop), Playwright in CI.

---

## Outstanding - needs a human

1. **Secrets hygiene.** This review was run against a working environment in
   which credentials belonging to *other* repositories were visible in attached
   material. None of them were RackMap's, none were copied into this repository,
   and none are reproduced here. Anyone reviewing a project this way should
   treat any credential they glimpse as burned and rotate it at the source.
2. **Licensing / governance wording** - legal-position decisions, not defects,
   listed for whoever owns that call rather than decided here: AGPLv3 UI
   attribution and a Corresponding-Source link, `THIRD-PARTY-NOTICES` for
   bundled runtime dependencies, consistency of the `ee/` split with the tags
   already published, the feature tier that `docs/open-core.md` lists for
   SSO/SCIM, DCO / `CODEOWNERS` / `GOVERNANCE.md`, and support tables still
   listing end-of-life versions.
3. **`LICENSE-image.txt`** was added and shipped in both images with a
   Corresponding-Source note; the wording should be read by whoever owns
   licensing.
