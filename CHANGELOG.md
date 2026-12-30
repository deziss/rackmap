# Changelog

All notable changes to RackMap are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.11.1] — 2026-12-30

### Fixed
- **The Files browser recovers after a server drops its SSH connection.** It kept
  failing with "Not connected" after a reboot, an sshd restart or a network drop.
  Closed connections are now replaced on the next request, and keepalives detect
  a host that vanished within about a minute.
- **Downloads over SSH work with `FILES_SSH_POOL_ENABLED=false`**, and with
  pooling on, a long download is no longer cut off by the idle timeout.
- **Many commands at once on one SSH connection.** Commands that a server refused
  because it was at its session limit (`MaxSessions`, 10 by default) failed. They
  now wait up to 15 seconds for a free session. Cancelling ends the wait, and the
  staged script is still removed from the host's `/tmp` when no session is free.
- **SFTP downloads were limited to about 1.5 MB/s** by delayed TCP acknowledgements.

## [1.11.0] — 2026-12-30

### Changed
- **Dependency updates**: Radix UI, TanStack Query, Router and Table,
  `@hookform/resolvers`, `lucide-react`, `@codemirror/view`, `@hono/node-server`,
  `cronstrue`, `hono`, `@hono/zod-validator`, `better-auth`, `croner`,
  `react-hook-form`, `tsx`, TypeScript 7.1, Vite 8.4.6 and Playwright 1.66.1.
  Prisma stays on 7: version 8 removes `prisma generate` and needs a migration
  of its own, so Dependabot no longer proposes Prisma majors.
- **`ssh2` 2, `nodemailer` 11 and `diff` 10.** SSH connections to servers that
  support it now use a post-quantum key exchange (`mlkem768x25519-sha256`).
  Email is stricter about addresses: a send fails, instead of going out without
  a sender, when `SMTP_FROM` is not a valid address. Check yours before upgrading.

### Fixed
- A tenant email name containing a backslash produced a broken `From` header.

## [1.10.0] — 2026-12-30

### Added
- **Permissions in the Files browser.** Every file and folder on an SSH root now
  has a **Permissions** dialog: mode (matrix and octal, including setuid, setgid
  and sticky), owner and group, POSIX ACLs with inherited defaults, immutable and
  append-only attributes, SELinux labels, and file capabilities. Changes can be
  applied recursively, with separate modes for files and folders, and to a
  multi-selection. The list shows mode and ownership. Local roots support the
  mode of single items; S3 has no Linux permissions.
- **"Can this user get in?"** An access check that asks the host as that user and
  names the first folder that blocks the way. In the Permissions dialog and on
  the server page.
- **OS Users tab: Groups, Login policy, Permission checks, Expiry.** Create,
  rename and delete groups and manage members; set password and account expiry;
  view effective sshd login rules and account defaults; scan for setuid,
  world-writable and unowned files and for loosened system files.
- Running as root, changing owners, setuid/setgid on files, attributes, SELinux
  and capabilities need `server:sudo` (admins) in addition to `file:write`.
  Every change is audited.

### Fixed
- **Dates on SSH roots.** The Modified column showed January 1970 for every file
  and folder. Date filters and sorting in search, dates inside created archives,
  and the `Last-Modified` header were wrong for the same reason.

## [1.9.0] — 2026-12-25

**Security release. Upgrading is recommended for all deployments.** A full review
of the codebase — code quality, security, and compliance/governance — found two
critical and three high-severity issues, all now fixed and covered by tests.
Nothing here required a database migration.

**Action required on upgrade — see "Breaking defaults" below.** One shipped default
changed and two response-header behaviours are new; both can affect a working
deployment that was not configured for them.

### Security
- **Client IP was forgeable (`X-Forwarded-For`).** The left-most entry of the
  header chain was taken as the caller's address. `nginx` appends the real peer
  (`$proxy_add_x_forwarded_for`), so the left-most entry is whatever the client
  typed. That value keys the sign-in and vault-reveal rate limiters, is recorded
  as the actor address in every audit row, and pins issued SSH CA certificates
  when `requireSourceIp` is set — so anyone could attribute an action to an
  innocent host, rotate the header to mint unlimited throttling buckets, and
  shift the source-IP boundary of a credential. The **right-most** entry is now
  used, `TRUSTED_PROXY_CIDRS` is honoured properly (IPv4, IPv6, CIDR,
  IPv4-mapped), and hops are peeled right-to-left so a CDN-then-nginx chain
  resolves to the actual client instead of the CDN's egress.
- **Constant vault-key bucket for unattributable requests.** Two duplicated
  helpers fell back to the literal `"anonymous"` as the vault session token when
  no session cookie was present. That hashes to a fixed, publicly derivable
  bucket shared by every unattributable request, so a DEK stored under it is
  usable by all of them. Replaced by a single `getVaultSessionToken()` that
  returns `undefined`, with no placeholder available to hash.
- **No Content-Security-Policy and no frame protection.** The console — whose
  ordinary affordances are "show this host's root password" and "run this as
  root" — sent no CSP and no `frame-ancestors`, so any site a signed-in operator
  visited could iframe it and drive a clickjacked reveal or command. The bundled
  Nginx now sends CSP (`script-src` has **no** `'unsafe-inline'`),
  `frame-ancestors 'self'`, `X-Content-Type-Options`, `Referrer-Policy`, and
  `Permissions-Policy`, and stops advertising its version. Verified in headless
  Chrome against the production bundle, not merely inspected.
- **Licence server cap was not enforced** on three of the paths that create a
  server: direct create, spreadsheet import, and cloud sync. `assertCanAddServer`
  now runs on all of them, per row on import and per instance on sync (reported
  in the sync result rather than aborting the run). Unlimited (`-1`) is honoured.
- **`sortBy` reached Prisma `orderBy` unvalidated** on the server list, so an
  unknown key produced a 500. A field allowlist now ignores anything else.
- **Unbounded JSON-RPC batches** on the MCP endpoint. `MCP_MAX_BATCH_SIZE`
  (default 10) caps members per request, rejected before any member dispatches —
  the body-size cap alone still permitted dozens of small calls per request.
- **Prisma failures surfaced as 500** and echoed database internals. Mapped to
  409 / 400 / 404 as appropriate, naming a column rather than a table, with
  anything genuinely unexpected still a 500.
- **Public status pages kept publishing soft-deleted servers and services**, and
  the IaC export and maintenance-window target checks read deleted rows. All
  filtered on `deletedAt`.
- **Compliance policy names could be squatted.** A soft-deleted policy kept its
  unique name, so anyone who learned it could claim it; deletion now releases the
  name, matching the existing `deleteRunbook()` convention. No schema change.
- **`revealRotationPrivateKey()` removed.** A live decrypt primitive for a key the
  rotation engine only ever writes; unreachable, but it should not have existed.
- **SSH host-key pinning got its own hardening** as a side effect of the IP work:
  `cidrOf()` accepted the fragment `2001:db8` as a complete `/128` pin, pinned
  `010.1.1.1` (octal to some resolvers), and rejected the canonical `::1`. On a
  dual-stack listener the peer arrives as `::ffff:1.2.3.4`, whose dots produced no
  pin at all, so IP-pinned certificate issuance failed closed with a misleading
  "could not determine client IP". Both `getClientIp` and `cidrOf` now share one
  strict parser.

### Breaking defaults
1. **`SSH_HOST_POLICY` now defaults to `tofu` instead of `accept-any`.** The old
   default was a MITM-by-default posture on the wire to your fleet until an
   operator happened to read the hardening checklist — and this product answers
   `keyboard-interactive` with the decrypted root password, so accepting a changed
   key hands credentials to whoever is intercepting. Behaviour is unchanged if you
   already set the value explicitly. **If you upgraded previously and never pinned
   your hosts, set `SSH_HOST_POLICY=accept-any` for one full contact cycle, review
   the pins, then return to `tofu`** — flipping straight to `tofu` with an empty
   pin store pins whatever answers first, impostor included. The full procedure is
   in [docs/CONFIGURATION.md](docs/CONFIGURATION.md). `SSH_HOST_KEY_ALLOW_REPIN`
   (default `false`) is the escape hatch inside `accept-any`.
2. **Client-IP answers are canonicalised.** Rate-limit buckets, audit rows and
   cert pins now see one spelling per host (`fe80::1`, `2001:db8::1`,
   `1.2.3.4`) rather than the caller's own. Two visible consequences: existing
   throttle buckets keyed on an old spelling start fresh (a window of looser
   limiting, not tighter), and **a request that arrives with no socket peer address
   is reported as `unknown` instead of trusting its forwarded header**. The latter
   fails closed: an SSH CA that pins to the requesting IP refuses to sign rather
   than pinning a header nobody vouched for. If a legitimate path of yours relies
   on forwarded headers with no peer (a unix-socket upstream), configure
   `TRUSTED_PROXY_CIDRS` for the real hop.
3. **Static assets and every document now carry security headers.** If you serve
   the web image behind your own proxy and add headers there, keep the CSP
   identical rather than adding a second, stricter one.

### Added
- `MCP_MAX_BATCH_SIZE`, `SHUTDOWN_DRAIN_MS` (graceful-shutdown drain so in-flight
  audit rows and the SSH session row land before the pool closes), and
  `SSH_HOST_KEY_ALLOW_REPIN`. All three documented.
- `SECURITY-REVIEW.md` — this review, its findings, and the list of reported
  issues that turned out to be false on inspection, so they are not "fixed" again.
- `LICENSE-image.txt` shipped in both images with the Corresponding-Source offer
  the AGPL requires of a distributed binary.
- Tests: `client-ip` (intended behaviour) and `client-ip-adversarial` (30 hostile
  inputs across both `TRUST_PROXY` modes and several CIDR configurations),
  `error-translation`, `server-list-sort`, and `server-cap`.

### Fixed
- The import wizard reported **"Imported undefined servers"** and advanced to its
  success screen on 403, 413 and 500 responses; it now reads `res.ok`.
- The server detail page never displayed CPU cores — the extraction regex was
  double-escaped and could not match.
- The file browser's cache key ignored the "show hidden" flag, so toggling it
  re-used the previous listing.
- A theme read from `localStorage` at module scope could blank the entire app in
  Safari private mode or any storage-disabled context; it now fails quietly.
- `docker-compose.yml` now spells `TRUSTED_PROXY_CIDRS` as `${TRUSTED_PROXY_CIDRS:-}`
  and explains when to set it. Behaviour is unchanged — a `KEY:`-only entry already
  passes the value through from `.env` or the shell (verified, not assumed) — but the
  bare form reads like a hard-coded empty value, and this is the one variable whose
  omission decides whether the client IP can be forged, so it should read unambiguously.
- `ci.yml` ran with the workflow token's default write permissions; the top-level
  default is now `contents: read`.
- `docs/CONFIGURATION.md` documented `TRUSTED_PROXY_CIDRS` as defaulting to
  loopback plus RFC1918. It defaults to empty — and the documented default would
  have been the unsafe choice, since those are the ranges a local attacker is in.
- `docs/SECURITY.md` still listed "No OpenAPI spec" as an open item; the document
  shipped in 1.8.0.

## [1.8.0] — 2026-12-22

### Added
- **README demo reel:** a scripted 60-second tour of the live app captured as
  `docs/screenshots/README-demo.gif` (with a smaller VP9 `.webm` beside it)
  and an honest inline comparison table at the top of the README.
- **Enterprise Edition package (`ee/`, `@inv/ee`).** Licence-tier-gated
  surfaces — SSO (OIDC/SAML engine + public flows), the SCIM 2.0 server, the
  admin Authentication configuration API, sign-in enforcement hooks
  (enforced-SSO, MFA deadline), and the MSP tenant console/branding/logo
  routes — moved verbatim from the API into a new workspace package under its
  own commercial licence (`ee/LICENSE`, per-file headers). The AGPL core
  reaches it only through a guarded dynamic import
  (`apps/api/src/lib/ee.ts`, `ENTERPRISE_ENABLED` / `ENTERPRISE_REQUIRE`
  flags) that `createApp()` awaits as its last step; it never imports `ee/`
  statically and lists it nowhere in its dependencies, so a free install
  physically contains zero enterprise code. Gates themselves (licence + auth
  policy services) stay core. `docs/open-core.md` was promoted from proposal
  to policy with Appendix A, the gate inventory that pins every gate site and
  the packaging contract. No free-tier behaviour change.

- **Credential rotation for legacy hosts.** A policy per host (a unique index
  enforces one) either deploys a freshly generated ed25519 keypair into the
  host's `authorized_keys` (`%h`/`%u` escapes, configurable path, lines RackMap
  did not write preserved byte for byte) or changes a vault-backed password.
  The new credential is verified with a real login before the host is told
  anything; the credential RackMap previously installed is then kept alive for
  `graceMinutes` and removed automatically, never by comment or line number but
  by algorithm + key material. Cron + IANA timezone per policy, retention by
  count or age, an enable switch, and optional SSH-port rotation that is rolled
  back (with a loud failure) if sshd does not accept a login on the new port.
  A `rotation:tick` Postgres job lock means N API replicas never rotate twice,
  and a tick passes `force: false` so a late or duplicated tick is a no-op;
  policy writes are compare-and-set on `version` and answer `412` instead of
  silently overwriting a schedule tightened elsewhere; an unreachable host comes
  back as `ok:false` plus `lastStatus` / `lastError` rather than a 500; deleting
  a policy deliberately leaves the host untouched. `rotation.read` /
  `rotation.rotate` / `rotation.manage` under the `credential_rotation` plan
  flag. Policy CRUD, manual runs, sweeps and admin key removals are audited with
  the fingerprint or revision involved and never the secret itself, and
  `GET /rotation/policies/:id/history` returns fingerprints only. New
  **Credential rotation** page (`/rotation`) lists policies and policy-less
  hosts with a create/edit dialog, enable toggle, rotate-now, sweep and key or
  password history.

- **OpenAPI 3.1 spec and self-hosted API docs:** `GET /api/openapi.json`
  serves a generated OpenAPI 3.1 document covering every route the API
  actually mounts (490 operations, tags, security schemes, per-status
  response shapes), and `GET /api/docs` serves a browsable HTML reference
  for it with zero third-party assets — no CDN, no external fonts, inline
  CSS/JS only. The spec is generated from the live router plus the zod
  validators attached to each route (`pnpm --filter @inv/api
  openapi:generate`); the generator refuses to ship a document that drops a
  mounted route, and both endpoints are unauthenticated but tested to
  contain no secret-shaped strings.

### Fixed
- Two long-standing order-dependent test failures that only misfired in a
  full-suite run: the rotation policy-list assertion now scopes its query to
  the host it creates (`GET /rotation/policies` is host-centric by design),
  and the MCP usage-counter check polls for the deliberate fire-and-forget
  bump inside `resolveIdentity` instead of racing it.
- The OpenAPI generator runs against the async enterprise-aware `createApp()`
  and walks `ee/src/index.ts` mounts, so enterprise routes carry their real
  status codes in the spec instead of placeholders.

## [1.7.0] — 2026-12-21

### Added
- **Custom (generic) cloud sync provider.** Cloud Inventory Sync can now
  ingest fleets from any private or self-hosted control plane that answers
  with JSON, not just the four vendor APIs: pick **Custom**, give it an
  endpoint URL and token, and describe the response with plain field paths —
  where the array of servers lives (`itemsPath`), and which dot-separated
  path holds the id, name, public/private IP, state, region and instance
  type (`result.servers` / `uuid` / `label` / `ips.0` …). Auth is fully
  configurable (`Authorization: Bearer …` by default, any header name, any
  value template with `{{token}}` interpolation), plus custom headers and
  extra query parameters. Pagination is opt-in (`pageParam` /
  `pageSizeParam`, configurable page size and start) and stops safely on a
  short page, a repeated id, or 50 pages. The endpoint is sealed with the
  credentials and an endpoint override (for proxies/gateways) wins over the
  stored URL; URL validation rejects non-HTTPS endpoints and embedded
  credentials, and every request goes through the same SSRF policy as the
  vendor adapters, so a malicious "provider" cannot be pointed at internal
  metadata services. Configs are validated up-front and Test
  Connection reports exactly what would be requested. The provider ships as
  **beta**.
- **Overflow (⋯) menus on dense toolbars.** Pages whose headers carried
  several buttons now keep the primary actions visible (search, saved views,
  add/create) and tuck the low-frequency ones behind a single kebab menu:
  Servers (Check All Health, XLSX/JSON export, CSV Import), Services (Check
  All Health, XLSX/JSON export, Import), Compliance (Evidence CSV, Scan
  fleet), Reports (Export JSON, Save as PDF), GPU Fleet (Download CSV), SSH
  CA (Self-test, Retire), NetBox targets (Test connection, Preview changes)
  and the Heartbeat detail page (Rotate token, Delete). Permission gates
  travel with each item — an action a role cannot take is absent from the
  menu, not merely disabled — and the trigger is keyboard-navigable like the
  rest of the Radix-based menu system. The new `MoreActionsMenu` component is
  the shared primitive.

### Fixed
- **Backup Jobs page rendered the file browser.** `/files/jobs` is a child
  route of `/files`, but the parent stopped rendering an `<Outlet/>`, so the
  nav item highlighted while the browser stayed on screen. `/files` is a
  layout again: the root picker is shared chrome, and the right pane shows
  either the browser or the jobs panel depending on the active route.

## [1.6.0] — 2026-12-19

### Added
- **A backup job backs up a SELECTION, not one path.** `sourcePaths` is now a
  list (create + PATCH, PATCH replaces the whole list, max 200; `sourcePath` is
  still accepted and returned as a mirror of `sourcePaths[0]` for one release),
  because "`/etc/nginx`, `/etc/hosts`, `/var/log/nginx`" is one thing to back
  up — as three jobs it would be three schedules, three retention windows and
  three archives to unpack together on the restore. The archive's top level is
  the paths' **common parent** compared segment-wise (`["etc/nginx"]` archives
  exactly what it always did; `["etc/nginx","var/log"]` stores both trees
  root-relative), and copy mode uses the same base, so two selected `logs/`
  folders cannot land on each other. A selection where one path is inside
  another (`etc` + `etc/nginx`) is refused: that archives `etc/nginx` twice.
  **A path that has gone missing is never hidden** — all of them gone fails the
  run before a byte is written, one gone archives the rest and marks the run
  `partial` with `stopReason: "source-missing"` plus a `notes` line now stored
  on the run row and shown in the runs drawer; the new-job form shows the
  preview's `missing[]` before you save. New **Backup these…** button in the
  Files selection bar opens the Backups page's own form prefilled with the
  current root and the ticked paths, with a writable local-S3 root preselected
  as the destination. Nothing about the destination changed, which is the
  point: local S3, a path on this server, or another server over SFTP all take
  the same job (`files.md` §15.6).
- **Recursive search with filters in the Files browser.** A search box in the
  toolbar sweeps a whole root (or just the current folder — "Where" filter)
  server-side: new `GET /api/v1/files/r/:ident/search` walks the tree with
  budgets (`FILES_SEARCH_*` env), returns pages through an opaque cursor and
  reports honestly when a budget stopped the walk early. Filters for type
  (files/folders), extension list, modified-within (24 h/7 d/30 d) and size
  (under 1 MB / over 100 MB), plus sorting by path/name/size/modified. Counts
  of folders and files scanned are shown per search.
- **The file browser's location lives in the URL**
  (`/files?root=…&dir=…&file=…` + the search params). Browser/mouse/keyboard
  back and forward now walk real *directory* history instead of leaving the
  page, back/forward buttons in the toolbar move the same history stack, the
  open file is part of the URL (reload reopens the editor), and a
  listing-plus-filters link is shareable. Junk query values are rejected by a
  strict allowlist in the route.
- **The version store can live in a self-hosted S3 bucket (optional, off by
  default).** `FILES_VERSION_STORE=local|s3` chooses the medium behind the
  editor's version history: `local` remains the default and is unchanged
  behaviour, `s3` puts the same content-addressed objects
  (`<prefix=versions>/<hash[0:2]>/<hash>`, raw bytes) in any S3-compatible
  endpoint using RackMap's own SigV4 client and the `objectstore` SSRF rule —
  no AWS SDK, and no new DB config row (this is env-only infra config).
  Integrity semantics are identical, not configurable: `readBlob` re-hashes
  what the endpoint returned (`BlobIntegrityError` on a mismatch), a HEAD miss
  answers exactly like a stat miss, and a refusal or unreachable endpoint is
  never reported as a missing blob. New `lib/version-store.ts` is the seam the
  version services import; `lib/file-blobs.ts` is untouched as the local
  implementation. `docker-compose.yml` gained an optional profile-gated
  `rustfs` service (`rustfs/rustfs:1.1.0`, named volume, readiness on
  `/health/ready`, `depends_on` + `service_healthy` with `required: false` so
  the default stack is unchanged). **Switching is not a migration** — local
  blobs stay on disk and unreachable while `s3` is active (`files.md` §12.1
  says how to move them). Env contract in `docs/CONFIGURATION.md`.
- **The Files list view now selects directories too.** Rows for dirs gained the
  same checkbox files always had — so `Copy / Cut / Compress / Delete / Transfer`
  can operate on a mixed file+dir selection from the toolbar at the bottom. S3
  virtual prefixes stay unselectable (they are synthetic and cannot be
  renamed/moved); shift-click and select-all skip them too. The gallery gained
  the same rule.
- **Pencil in the Files root picker opens a real Edit root dialog.** The old
  pencil shared a click with the enabled-toggle: one click silently disabled
  the row and the page looked broken. Pencil now opens the same form used to
  create (fields seeded, kind locked, Save issues PATCH); a separate Power
  icon toggles enabled.
- **Endpoints presets in Settings → Object storage for MinIO, Wasabi,
  Cloudflare R2, Backblaze B2, DigitalOcean Spaces, Vultr Object Storage,
  Hetzner Object Storage, Ceph / SeaweedFS, AWS S3 or Custom.** Selecting a
  preset fills Endpoint, Region and Path-style with the values that provider
  actually needs; every field stays editable so any other S3-compatible endpoint
  works. A new hint next to the outbound rule states how to reach a private
  self-hosted MinIO (`OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE` /
  `OBJECTSTORE_OUTBOUND_ALLOWLIST`).
- **One-click hardened SFTP access (`POST /api/v1/files/servers/:id/sftp-setup`).**
  Files could already browse a host with its admin SSH credential; now a button
  builds the *opposite* — a dedicated, key-only, `nologin`, chrooted,
  SFTP-only account — and uses only that credential thereafter. The whole host
  change is one owned drop-in (`/etc/ssh/sshd_config.d/99-rackmap-sftp.conf`:
  `Match User` + `ChrootDirectory` + `ForceCommand internal-sftp` + every
  interactive channel off). Safety rails: `sshd -t` must pass *before* reload
  (a config the test dislikes is rolled back in-script), reload never restart,
  existing-privileged-account guard (uid 0 / sudo groups / sudoers refused),
  and setup is stored only after RackMap logs in over SFTP **with the new key**
  and `realpath` proves the chroot is real. The private key half is envelope-
  encrypted at rest and returned by no route. While provisioned, the Files SSH
  pool uses this credential instead of the host's admin one (falls back
  silently if decryption fails). Gated by `file.manage` **and** `server:update`.
  `GET` reports status/steps/fingerprint (never key material); `DELETE` rolls
  the host back and removes the row. Docs: [files.md §16](docs/files.md).

### Fixed
- **The GPU panel could be completely empty on modern NVIDIA drivers** — every
  card listed as `PCI GPU (…)  —util  —/—  ⚡ —`, a `no vendor tool` badge, a
  note claiming "nvidia-smi output was unparseable", and `NULL` utilisation,
  memory, temperature and power in the metric history, even though the sampler
  reported `sampled 2/2 host(s), 16 GPU(s)` and ran every five minutes.
  `nvidia-smi --query-gpu=` answers an unknown field name with
  `Field "performance_state" is not a valid field to query.` **on stdout with
  exit status 0**, and the probe's three-rung field-set ladder tested only for
  *non-empty* output — so the complaint became the "table", the ladder never
  fell through, and all 18 real columns were discarded. Two names were unknown
  to the tested driver (595.x, 8× RTX PRO 6000 Blackwell): the long
  `performance_state` alias (`pstate` reads the same NVML property and is
  everywhere supported) and `virtual_mode`, which is now not asked for at all —
  nothing in RackMap read it, and losing five stored columns to keep one
  unread vGRID flag was a bad trade. The ladder now decides with a `_csv_ok`
  check that recognises a table by its first column (the numeric GPU index) and
  rejects empty output, `not a valid field`, `Invalid property name` and
  `ERROR:`; if all three rungs are refused, the section is left empty, which
  reports as "no GPU rows" — the truth — instead of "unparseable". Hosts that
  answered correctly before are unaffected: the same columns are requested from
  the same rung.
- **A `tar.gz` could silently be written as nothing but its own 10-byte header.**
  `compressBlocks()` ended its pump on `stream.pipeline`'s callback, which fires
  when the codec's *writable* side finishes — a tick or two before the last
  compressed bytes reached its *readable* side, while they were still queued.
  Any member source that awaited after its final `yield` (a slow final `stat`,
  or a selected path turning out to be missing) lost everything after the
  header, and the destination was then "verified" against the truncated
  archive's own size, so the run reported success. Every `tar.gz` consumer was
  affected: backups, bundle downloads and exports. `zip` and uncompressed `tar`
  were never affected (their encoders push synchronously). The pump now waits
  for both the pipeline *and* the codec's own `end`/`close`.
- **Every file *write* on an SSH root hung until the request timed out.** Saving
  a file, restoring a version, deleting, touching or copying out there produced
  no response at all — nginx logged 499/504 after its read timeout, the browser
  spun forever, while the write had actually succeeded: the bytes reached the
  far host and the new version row was committed. ssh2's sftp `WriteStream`
  destroys itself inside `_final()` (its `autoClose` default) and is built with
  `emitClose: false, autoDestroy: false`, so Node never emits `"finish"`, and
  the await on that event never settled. Writes now settle on ssh2's own
  `"close"` (emitted once the server has acknowledged the handle close) verified
  against its acknowledged-byte count, with a stall guard for the case where a
  dead channel produces no event at all.
- **The image lightbox showed two close buttons.** Its header already carries
  one, and `DialogContent` added its own bordered X. Dialogs can now opt out of
  the built-in button with `hideClose`.
- **Closing the file editor no longer drops you at the root.** The listing
  pane now stays mounted behind the editor; closing it lands exactly where you
  opened the file from, with directory, loaded pages and selection intact.
- **Native dropdowns were unreadable in dark mode.** The app styled a dark UI
  but never told the browser it *is* dark, so every native `<select>` popup
  (Transfer → Commands → tool picker being the loudest case), native checkbox
  and scrollbar rendered as a light widget: near-white text on a transparent
  or white background. `color-scheme: dark` now ships with the `.dark` class
  and `<option>` rows carry explicit colours.
- **The Files code editor was hard to read: invisible caret, near-monochrome
  configs.** The custom theme set `caret-color: hsl(var(--foreground))`, but
  this app exposes Tailwind v4 oklch `--color-*` variables, so the value was
  invalid and the caret vanished; the editor also shipped only the light-mode
  `defaultHighlightStyle`, so every token sat near body colour on the dark
  card. The editor now mounts **oneDark** (with app overrides: transparent
  background, active-line/selection/search styling) plus a supplementary
  token palette, and streams real grammars for the ops formats: `nginx.conf`
  gets the nginx grammar (it was parsed as INI), `Dockerfile` gets Dockerfile
  (was shell); `.env`, `.ps1`, `.pl`, `.rb`, `.sql`, `.svg/.xml`, `.c/.h`,
  `.go`, `.lua` also map now, each still its own lazy chunk.
- **Clicking a directory in Files could crash the whole page.** The roots list
  computed one `useMemo` *below* its loading/error early returns, so the first
  render after a cold listing resolved had one more hook than the render before
  it and React threw (#310). Warm, cache-hit navigations skipped the loading
  render, which is why it looked random. The memo now sits above the returns.

### Performance
- **Persistent SSH connections for file browsing.** An `ssh` FileRoot used to
  pay a full TCP + key-exchange + auth handshake on *every* directory listing —
  1.5–2.5 s per click to a distant host. A keep-alive pool
  (`apps/api/src/lib/files/ssh-pool.ts`) now reuses the authenticated
  connection: a warm listing costs one indexed DB read. Reuse is not a
  shortcut around verification: every operation re-reads the pinned host-key
  fingerprint, the server row's `updatedAt` (any credential/host edit
  invalidates instantly, and the server routes close the entry on top) and
  soft-deletion state, destroying the connection the moment anything moved.
  Endpoints without a host-key pin are never pooled. `FILES_SSH_POOL_ENABLED`
  (default auto), `FILES_SSH_POOL_IDLE_TTL_MS` (default 120000),
  `FILES_SSH_POOL_MAX` (default 8); `false` restores the old fresh-connection
  behavior exactly.

## [1.5.0] — 2026-12-19

### Added
- **T5-FILES (1 of 6): the Files feature's storage core — one browser for local
  directories, S3 prefixes and files on managed servers.** `/files` and
  `/api/v1/files/*` list, stat, tree and download inside **FileRoots** an admin
  registers; three backends behind one interface (`local`, `s3`, `ssh`),
  **zero new dependencies** — the remote half rides the `ssh2` SFTP subsystem
  already in the tree, the object-store half rides the T3-B seam. Nothing in
  this slice writes anything yet: mutations, the editor, media previews and
  backups follow in waves 2–4. OFF by default (`FILES_ENABLED=false`), and with
  it the nav item disappears and `/api/v1/files*` returns 404, so an install that
  does not want it is byte-identical to yesterday.
  - **`FileRoot`** (migration `20261222000000_t5_file_roots`): `kind` +
    kind-conditional target (an allow-listed absolute base path / the existing
    `ObjectStoreConfig` + a pinned prefix / a server RackMap **already** manages
    + an absolute path), a stable ASCII `slug`, `readOnly`, `enabled`, and coarse
    credential-free `lastProbe*` fields copied from `ObjectStoreConfig.lastVerify*`
    because those strings are stored **and** rendered. `@@unique([tenantId, name])`
    is the T4-MSP form (two tenants may both register "Backups"); `serverId`
    cascades (a root pointing at a removed host would only rot) while `s3ConfigId`
    restricts (deleting a destination must not silently re-point a browser).
    **A `local` base may not be a symlink even when its target is allow-listed** —
    "the admin pointed at this link" is not "the admin pointed at this directory",
    and a link target can be swapped later.
  - **The jail is four layers, not one check** (`lib/files/paths.ts`). A relative
    path is *rejected* (never normalised: stripping `../` turns `../../etc/passwd`
    into `etc/passwd` inside the jail, which silently changes the file and hides
    the attack) for `..`, absolutes, NULs, control and invisible characters, over
    length/depth/segment limits; then **`lstat` every component root→target and
    refuse any symlink** (`O_NOFOLLOW` on the final open), because `isSameOrInside()`
    is *lexical* and cannot see `jail/sub -> /etc` — the string stays inside while
    the kernel opens `/etc`; then `realpath` re-check against the **real** root.
    Symlinks are still *listed* as metadata with `symlinkTarget`, because "this log
    points outside the jail" is exactly the fact an operator needs; they are never
    followed, and there is no dereference-any-links escape hatch to enable. The
    residual TOCTOU is documented in the file (Node has no `openat2(RESOLVE_BENEATH)`),
    so the review sees the limit rather than discovering it.
  - **S3 truth**: a "directory" is a `CommonPrefixes` synthesis, so it is typed
    `virtualDir` with `bytes/mtime/etag` **null** rather than a fabricated 0-byte
    entry, and the contract says it may not be renamed, emptied, deleted or
    restored onto. A multipart ETag is opaque — `capabilities` carries `cas` so a
    compare-and-set on a backend that cannot honour it throws instead of silently
    ignoring the caller's `If-Match` (and the local adapter's `sha256:` etag is the
    token the version store in wave 2 keys on).
  - **`ssh` roots install nothing, ever** — agentless is the brand, so remote
    browsing uses SFTP; a server without the subsystem gets
    `VfsNotSupportedError` and there is **no `exec` fallback anywhere**. That
    sentence is a test, not a comment (`files-vfs-ssh.test.ts`).
  - **Download cannot execute in RackMap's origin**: `Content-Disposition:
    attachment` always, `X-Content-Type-Options: nosniff`,
    `Content-Security-Policy: sandbox`, and `guessMimeType` **downgrades**
    html/xhtml/svg/xml to `application/octet-stream` — a browsed file must never
    become a script in the app's origin, and "the browser downloaded it" is the
    acceptable outcome. Single-range `Range` support for media seeking, size cap
    enforced *before* streaming (14 GB box), sanitized `filename` + RFC 5987
    `filename*`.
  - `file.read/download/write/manage/backup/command` in one family (viewer
    read+download; editor +write; `manage`/`backup` admin-only because choosing
    what the whole tenant may browse is repointing the app at filesystems), audit
    actions, `features.filesEnabled` in `/me`, 44 UI strings × all four locales,
    and a read-only `df`/`lsblk` mounts view deferred to wave 2 by design (raw
    block devices are metadata, never browsable, never writable).
  - New env: `FILES_ENABLED` (false), `FILES_ROOT_ALLOW_DIRS` (**empty = no local
    roots at all**, so exposing a host directory is always a deliberate act),
    `FILES_PRIVATE_DIR`, `FILES_MAX_LIST` (2000), `FILES_MAX_DOWNLOAD_MB` (512),
    `FILES_MAX_PREVIEW_MB` (32), `FILES_SSH_TIMEOUT_MS`, `FILES_READ_DIR_TIMEOUT_MS`.
  - 6 test files / 135 tests (hostile-path corpus incl. the symlink component,
    adapters against real temp dirs + the signature-verifying fake bucket, root
    and browse RBAC incl. cross-tenant → 404). Suite: **3785 tests / 161 files**.
    Contract, jail model and honest limits: [docs/files.md](docs/files.md).
- **T5-FILES (2 of 6): editing comes with memory — a text editor on top of a
  local, content-addressed version store, with S3 semantics and S3's absence
  of lies.** Every accepted save becomes an immutable `FileVersion` row plus a
  `sha256`-addressed blob under `FILES_PRIVATE_DIR/versions/blobs/…` —
  **the backing store keeps exactly one current copy per file; history is
  RackMap's own data, one code path for local/s3/ssh** (waves 3–4's transfers
  can never strand or clobber it). Object versions, delete markers,
  `NoncurrentDays`/`NewerNoncurrentVersions`, async-then-GC deletion and
  ObjectLock-style pins all map to their bucket analogues one-for-one, and
  where the analogy ends, the API says so.
  - **`FileEntry` + `FileVersion`** (migration `20261223000000_t5_file_versions`):
    the pointer row (`sha256` of the **NFC path** as key, current version id +
    content hash) and immutable version rows (`seq` monotonic per path, `op:
    put|delete-marker|restore`, `blobRef` null on markers, `causeVerId` for
    restores, `keepForever` pins). Blob writes are tmp + `O_EXCL` + rename
    (`0600`, dir `0700`), reads re-verify the hash — **`BlobIntegrityError`,
    not a silently-altered version** — and identical bytes dedup to one blob.
  - **`commit()` is the whole feature**: content read → dedup (`unchanged`, no
    row) → pointer CAS inside a `FOR UPDATE` transaction (conditional UPDATE;
    a lost race is `409` with yours/theirs, never a lost write) → rows before
    blobs → remote write through the VFS **last**, and a remote failure rolls
    the attempt back and answers `503` — pointer, rows and world agree again.
    Blind overwrites are structurally gone: a `PUT` without `If-Match` is
    **428** with a fresh token in the body. Backup-job writers debounce
    separately from human saves, which are never debounced.
  - **Delete is a marker** (the history stays; twice-deleted answers
    `already`), **restore is replay** — a *new* version carrying `causeVerId`,
    CAS'd against current, refused on `s3` roots because a bucket's versioning
    is the bucket's business. Server-side diff (`diff@9`, context 3, hunk-capped)
    refuses markers `409` and binary `415`; both diff and a version's raw bytes
    are `Cache-Control: private, immutable` forever, which is exactly what a
    content-addressed store deserves.
  - **Retention runs nightly** (`FILES_PRUNE_CRON`): protections first
    (current, newest-real-under-a-marker, pins, restore causality), then the
    count rule, then the age rule, then a global store budget that revokes —
    never revokes away — current versions and pins; **GC unlinks only blobs
    unreferenced longer than `FILES_GC_GRACE_MINUTES`**, so rows-before-blobs
    is crash-safe and an over-collected `GET` honestly says `blobPresent:
    false`.
  - **UI**: `/files` text rows open a lazily-loaded CodeMirror 6 pane (~133 kB
    gz separate chunk — browsing never downloads an editor) with extension-
    and-shebang grammar selection, dirty-navigation blocking, a 2 MB text cap
    that hands oversized files a download URL + `rsync` hint instead of a
    spinner, and a versions panel (history, pin, restore, side-by-side diff,
    conflict resolution on `409`). 49 strings × 4 locales.
  - New env (all documented with bounds): `FILES_EDIT_ENABLED` (auto = follow
    `FILES_ENABLED`, OFF is one env away from wave-1 behaviour),
    `FILES_TEXT_MAX_BYTES` (2 MiB), `FILES_VERSION_MAX_BYTES` (256 MiB),
    `FILES_VERSION_KEEP_DAYS` (30), `FILES_VERSION_KEEP_COUNT` (20),
    `FILES_STORE_MAX_BYTES` (5 GiB), `FILES_GC_GRACE_MINUTES` (60),
    `FILES_PRUNE_CRON`, `FILES_VERSION_MIN_INTERVAL_SEC` (0). New deps:
    `diff@9` (API) and the CodeMirror 6 family (web, lazy chunk only).
  - 5 new test files / 81 tests (CAS races incl. concurrent identical-token
    saves, marker/restore semantics, rollback on ssh-write failure, retention
    plan with an injected clock, GC grace and budget, golden `structuredPatch`
    corpus, binary sniffing, the 428/409 editor plane over HTTP). Honest
    limits: per-file versioning is key-based — a host-side rename starts a new
    history; NFC path keys; ssh CAS cannot see an out-of-band edit between read
    and write (content re-verified at commit time still dedups it); S3 roots
    keep their own versioning, restore-refused. Version store contract:
    [docs/files.md §12](docs/files.md).

- **T5-FILES (3 of 6): previews that cannot script your origin, gallery view,
  and a read-only look at what a server has mounted.** (Slices are numbered by
  delivery order, not by dependence: **2 of 6 is the editor/version slice**,
  which ships in parallel; this entry adds nothing to it and changes nothing in
  1 of 6 beyond one `files.routes.ts` mount line.) The browser so far could
  only hand you a file to download. Now it can *show* it — under rules decided
  by the bytes rather than by the file name, and with one narrow answer to
  "show me block or other types of files": metadata, honestly labelled, never
  a fake directory listing of a raw disk.
  - **`GET /api/v1/files/r/:ident/preview?path=` is the only endpoint in the
    app that answers `Content-Disposition: inline`** — which makes it the only
    place a stored file can render inside RackMap's origin. It is therefore
    allowlisted from sniffed **magic bytes**, not from the extension and not
    from `FileRoot` metadata: PNG/JPEG/GIF/WebP/BMP/TIFF/ICO, MP4/WebM/MOV, the
    common audio family, PDF, and `text/plain` / `text/csv` / `application/json`
    for names that promise text and whose bytes decode as clean UTF-8. **An
    announced `Content-Type` is always the type the signature justifies** — a
    script named `photo.png` is never announced as `image/png` (it is refused),
    and real PNG bytes named `notes.txt` are announced as `image/png`, because
    that is what the bytes are.
  - **`text/html`, `xhtml` and `xml` are not on the allowlist and never will
    be**; `.html`/`.htm`/`.xhtml`/`.xml`/`.svg` names are refused inline *even
    when the probe bytes look harmless*, because a first-8 KiB sample is not a
    document scan. The web layer mirrors the same refusal list client-side so a
    cached or proxied response cannot make it render markup either.
  - **SVG is refuse-only.** An `.svg` previews inline *only* if a static scan
    (`lib/files/sniff.ts`) finds no `<script>`, no `on*=` handler, no
    `foreignObject`, no DOCTYPE/entity, no `javascript:` URL, no remote
    `xlink:href`/`url(http…)` **and** the closing `</svg>` is inside the probe
    window — a truncated sample is never "clean". We deliberately **do not
    sanitise**: silently rewriting an operator's file makes RackMap the author
    of content nobody saved, and it breaks checksums. Anything suspicious
    downloads with a stated reason. Clean SVG additionally gets the strictest
    policy in the app (`Content-Security-Policy: default-src 'none'; sandbox`)
    and is mounted in an `<img>` only — never `innerHTML`, never `<object>`.
  - **Headers on every inline response**: `X-Content-Type-Options: nosniff`,
    CSP `sandbox` + `default-src 'none'`, `Cross-Origin-Resource-Policy:
    same-origin`, `Referrer-Policy: no-referrer`, `X-Frame-Options: SAMEORIGIN`,
    RFC 5987 `filename*`, `Cache-Control: private, max-age=300`, and
    `X-RackMap-Root: <slug>` — a slug, never a host path. Symlink and
    `virtualDir` entries refuse before any read; refusals audit as
    `file.read_denied` with `via:"preview"`.
  - **Bounded before it starts, not during**: over `FILES_MAX_PREVIEW_MB`
    answers 413 `{download, maxBytes, bytes}` without opening the file;
    `If-None-Match` short-circuits to 304 before any read; a single `Range`
    gives the 206/416 video seeking needs (an opaque ETag validator only — a
    multipart s3 ETag is never treated as a checksum); a client that abandons a
    900 MB video cancels the stream instead of leaving the pipe draining.
  - **Gallery view + media lightbox.** The list gains a thumbnail grid (images
    only — a grid of 24 video icons is decoration, not information), with a
    hard 24-in-flight preview budget so one folder cannot fan out 900 fetches,
    and a lightbox that steps with the arrow keys, seeks audio/video, shows
    text read-only in a `<pre>` (capped at 2000 lines so a 6 MB log cannot
    freeze the tab), and offers download/editor deep-links per type. Shift-ranges
    and select-all-on-page produce the same selection model the bulk-operations
    slice consumes. `kindOf()`'s return values were **not** touched — fm-view
    adds `media-kinds.ts` on top of fm-core's verdict.
  - **`GET /api/v1/files/servers/:id/mounts` answers the block-device question
    the way the rules allow**: one SSH round-trip running the two commands the
    rest of RackMap already runs (`LC_ALL=C df -P -B1` and `LC_ALL=C lsblk -b
    -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE`), framed `===DISK===…/===BLK===…`
    with every payload line base64'd so a hostile mountpoint (or a locale
    warning, or a path containing `===`) cannot forge a row. Agentless — no
    collector is installed, nothing is written, and the command contains no
    write-capable shell redirection (that sentence is a test, not a vibe).
    Pseudofilesystems (`tmpfs`/`overlay`/`cgroup2`/…), kernel-interface
    mountpoints (`/proc` `/sys` `/dev` `/run` `/boot`) and container-managed
    trees are filtered out because RackMap refuses to register a root there
    anyway and "Browse" on such a row would be a lie; **raw devices are
    metadata rows with `browsable: false`, always**. Results cache per server
    for 60 s with a 5 s anti-stampede floor, `df`-fails-`lsblk`-works answers
    `transport:"partial"` with an honest note instead of a blank table, both
    failing is an error rather than an empty 200, and every note passes
    `safeErrorDetail` so credentials cannot ride along.
  - **589 i18n keys per locale** (was 530) — the new strings ship in en, fr, de
    and hi with parity asserted, including "seeking unavailable on this
    backend" and every kind badge.
  - 4 new API test files / **78 tests** (sniffing matrix incl. GIF versions,
    AVI refusal, `ftyp` brand routing and PDF-within-1024-bytes; the full
    `decideInlineType` decision table;     df/lsblk fixtures incl. spaces, >2^32
    sizes, `===` framing attack and partial transports; preview over HTTP for
    headers, Range/416, 304, 413, traversal-audit, flag-off 404 and 401) plus
    **15 web tests**. Four defects the new tests caught and fixed: a GIF
    version check that could never match, `M4A `/`avif` brands announced as
    `video/mp4`, a `/dev`-source rule that filtered out every real disk, and a
    df↔lsblk join on device names that never matched partitions.

- **T5-FILES (4 of 6): Files grows a hand — mutations, and archives that need
  no `tar`, no `gzip`, and no second CVE history.** The browser could show and
  edit bytes; now it can *arrange* them: mkdir, rename, copy, move, delete (with
  an explicit `recursive`), batch, upload, `compress`, `extract`, and
  `download?as=dir.zip`. **RackMap's container has no `tar` and no `gzip`** —
  shelling out would mean installing both into the image or shipping a feature
  that only works on laptops, so: `node:zlib` streams for gzip/zstd, one
  pre-approved library for ZIP, and a hand-rolled USTAR reader/writer for tar.
  **One new dependency, `fflate@0.8.4`** (MIT, zero transitive deps, no known
  advisories); `adm-zip` stays banned on purpose — six published advisories,
  path traversal and zip-bomb DoS among them, which is precisely the code this
  slice had to write correctly anyway.
  - **The archive lib is one file with one job** (`lib/files/archives.ts`,
    + a `tar-ustar.ts`): `archiveCaps / CapCounter / compressArchive /
    planExtract / writeExtraction / collectStream / archiveFileName /
    formatFromName / detectCompression / jailMemberName` — no HTTP, no tenancy,
    no root knowledge, so wave 5's compressed backups call the same functions
    the routes do. Every member length counts **observed** bytes: a zip whose
    central directory lies about its inflated size stops at the first byte past
    the ceiling, and totals are pre-checked against *declared* lengths too, so
    a bomb is usually rejected before a single member is inflated.
  - **Extraction refuses; it does not sanitize.** A member name goes through the
    *same* jail as browse/download (zip-slip, CWE-22), but stricter where
    archives differ: any `.`/`..` **segment** — even `a/../b` — and any name
    that changes under percent-decoding is a refusal, not a rewrite, because an
    extraction tool that quietly renames what the archive stated is where
    differential bugs live. Symlink, hardlink, fifo and device members are
    **skipped with a reason** (`refuseLinks:true` makes the whole archive a
    422) — inside the jail too: RackMap will not create a link it cannot audit
    or keep others from following later. Modes normalise at **pack** time
    (`0644`/`0755`, dirs `0755`), so setuid never enters an archive RackMap
    made. `stripComponents`, duplicate-name detection (last-wins *within* the
    plan) and double/triple percent-decode attacks are each pinned by tests.
  - **Ten caps, one answer**: `FILES_MAX_ARCHIVE_BYTES` (2 GiB), `MAX_EXTRACTED_
    BYTES` (4 GiB), `MAX_ENTRY_RATIO` (200), `MAX_ENTRIES` (100 000), `MAX_DIRS`
    (10 000), `MAX_DEPTH` (32), `MAX_MEMBER_NAME_BYTES` (255 = `NAME_MAX`),
    `EXTRACT_DEADLINE_SEC` (300), `MAX_UPLOAD_MB` (512, matched to the download
    cap), `S3_RENAME_MAX_KEYS` (5 000). A breach is `413 ARCHIVE_LIMIT` carrying
    `details.cap` naming the knob — over-cap decompression answering `422
    ARCHIVE_CORRUPT` would send operators to repair an archive that is fine.
    Memory is bounded *before* allocation rather than after: every inflate passes
    `maxOutputLength` = the remaining byte budget, so a header that lies cannot
    make Node allocate 400 GB, and the pack side keeps a 4 MiB high-water mark
    that pauses the codec, so a 200 GB tree costs the same RAM as a 2 MB one.
    `tar.zst` refuses to pack (422, `ARCHIVE_UNSUPPORTED`) on
    runtimes without `node:zlib` zstd — a format you cannot guarantee reading
    back must not be the *default*, which is why it is opt-in and why
    `tar.gz`/`zip` are recommended for anything you must keep.
  - **Mutations ride the wave-1 capability table, so honesty is per backend,
    not per hope** (`services/files/ops.ts`). `local`: `rename(2)` is atomic,
    copies land through `.partial`+rename. `s3`: no directory objects are
    invented (a `mkdir` there is a *documented no-op success*), a `virtualDir`
    cannot be renamed/moved/deleted **at all**, and renaming a prefix is
    copy+delete per key — `atomic:false`, `partial:true` with per-key failures
    when one fails, and an outright 409 refusal *above* `S3_RENAME_MAX_KEYS`
    instead of a half-moved tree. `ssh`: SFTP per-entry; a recursive delete
    removes children first after listing them itself, because handing a blanket
    recursive hammer to a remote fs is not a capability, it's a hope. The same
    op on `local` and `s3` returns the same *shape* with different truth flags,
    and callers branch on `atomic`/`partial`/`skipped` rather than on kind.
  - **Partial is a first-class result, not a swallowed error.** Batch (1..200
    ops, executed in request order, conflict lanes keyed on path *overlap* so
    overlapping requests serialise while disjoint ones don't) and multi-path
    delete/upload answer `207 Multi-Status` with `{results:[{op,ok,path,bytes,
    error}]}`; `copy`/`move` answer `200` only when nothing was left behind —
    207 with `partial:true` + `skipped[]` otherwise. A single-path endpoint
    whose one operation failed returns that failure's **real status** (409/404/
    413), not a fake envelope. Upload accepts `multipart`, caps the *observed*
    total while pumping, refuses names the sanitizer would *rewrite* rather than
    "cleaning" them, ignores client `Content-Type` entirely (re-sniffed at
    download), and stops a file mid-stream the moment it passes the remaining
    budget instead of failing the whole request.
  - **`?as=` is one URL, not a second download route.** `GET .../download?
    path=logs&as=logs.tar.gz` answers on the existing browse route (the
    `fm-ops` helper runs *before* its file-only logic — a second registration
    would be dead code behind `next()`-less handlers), streams through the same
    caps, keeps `file:download` (not `file:write`: packing existing bytes writes
    nothing), and refuses symlink/virtual-dir-traversal sources the same way
    browse does.
  - **The browser part is the toolbar the selection bar asked for**: compress,
    extract, copy, cut, paste, rename, delete, new folder, upload — over the
    same `FileSelection` model, with a **frozen path snapshot** per dialog (a
    click that navigates mid-confirm cannot change *what* gets confirmed),
    typed-word confirm for recursive deletes of non-empty trees, a `dryRun`
    preview before any byte of an extract lands, clash checks before a paste,
    client-side upload planning (the mirror of the server's rules runs before
    the byte pump), and per-file warnings when a 207 comes back — the UI never
    renders `partial:true` as success. 64 new `files.ops.*` keys × 4 locales
    (638 → **702** each, parity asserted).
  - **108 new API tests / 6 files** (USTAR byte-level reader/writer round-trips
    incl. the `prefix`/`name` split, octal-field widths, checksum-vs-magic
    ordering, and *named* refusals for every non-POSIX typeflag (GNU `K`/`D`/`V`,
    old-GNU `ustar `) instead of a generic bad-block; zip EOCD/ZIP64/
    encrypted/method refusals, CRC and *size* lies, local-header-vs-central
    differential, zip-slip corpus; extract plans on a real VFS with the full
    cap matrix; the ops dispatcher's capability matrix against in-memory
    `local`/`s3`/`ssh` fakes; mutate routes end-to-end over HTTP incl. 207,
    201, 409-on-readOnly, RBAC, audit lines and flag-off 404) **+ 16 web tests**
    for the pure dialog logic. Four defects the tests caught: recursive delete
    that asked the adapter for a recursive wipe on `ssh`, mutation lanes that
    conflicted on request equality rather than path overlap, over-cap
    decompression answering `422 ARCHIVE_CORRUPT`, and a compressed-download
    handler missing `return await` (an early-exit stream leak).

- **File-transfer command generator + one filter engine (the library the
  transfer screen below runs on).** Two pure, `Date.now()`-free, I/O-free modules the Files
  feature's transfer and backup capabilities build on, plus any operator who wants the
  command rather than a mystery box: `lib/file-transfer-cmd.ts` renders
  **copy-pasteable rsync / scp / tar-over-ssh / rclone / aws-s3 commands** for a
  push or a pull, and `lib/file-filters.ts` is the single `compileFilter(spec,
  {nowMs})` engine whose translation both those generators and the future
  preview endpoint reuse, so a command and the job that runs it cannot drift.
  RackMap never runs any of these — the image has no rsync/scp/rclone/aws/tar —
  so every block declares `requires[]` per side and `whereToRun`, and the notes
  say so. Nothing here executes anything.
  - **Two quoters, not one.** `shellQuotePosix()` fills the `argv` form;
    `quoteForDisplay()` fills the human string, where `${USER}@${HOST}:/path`
    placeholders stay expandable (safe-charset passthrough, `${VAR}` tokens
    double-quoted, anything else POSIX-quoted). Single-quoting a display string
    is the bug that hands the operator a literal `${HOME}`.
  - **Rsync done right**: explicit `sourceMode` (`directory` keeps the trailing
    slash, `contents` drops it), `-e "ssh … BatchMode=yes ConnectTimeout=10
    StrictHostKeyChecking=yes …"` as one token, `-s/--secluded-args` on and
    `--old-args` never, `--delete` always paired with `--max-delete=200` and a
    dry-run twin that differs only by ` -n`, `-a` decomposed to the flags
    actually wanted, `--skip-compress` for already-compressed types.
  - **mtime/regex filters have no rsync option, so it does not pretend**: it
    emits a `find … -newermt "@$(( $(date +%s) - N ))" | sort -z > list` +
    `rsync --files-from=list -0` pair. Day-rounded `-mtime` would get a 36-hour
    window wrong; the run-time-reference form is second-exact, and a
    differential suite runs the *generated* pipeline against real GNU `find`
    and diffs it against `compileFilter()`. BusyBox `find` (no `-newermt`) is a
    loud, documented failure, not silent day-rounding. scp refuses filters
    outright rather than faking them.
  - Writing the 16 byte-exact golden commands caught three real data-safety
    bugs before merge: AWS `--recursive` emitted on a single-object `cp` (turns
    a key into a prefix → mass copy), the tar-over-ssh pipeline ignoring
    `direction` (a "download" silently **pushed** and overwrote the remote), and
    a single-file tar source passed as `-C <file>`. All three are fixed and
    pinned by tests.
  - 6 test files / **371 tests** incl. two empirical parity suites (generated
    commands expanded in real `bash`; filter lists diffed against GNU `find`);
    [docs/file-transfer-commands.md](docs/file-transfer-commands.md) states the
    limits honestly. The transfer UI (wave 5/6) is the thin consumer of these
    exports.

- **T5-FILES (5 of 6): transfer UI over the command engine — the Files dialog
  that hands you the command instead of pretending it copied the bytes.** RackMap generates
  the exact `rsync` / `scp` / tar-over-ssh / `rclone` / `aws s3` line for a
  selection and **never runs it**, because proxying tens of gigabytes through the
  API process would make RackMap both a bandwidth sink and a credential sink.
  **No migration is required — this slice adds no tables.**
  - **`POST /api/v1/files/roots/:ident/transfer-commands`** answers a
    `TransferPlan`: commands in **run order** (every dry-run twin immediately
    before its executable twin), `refusals[]` verbatim, `requires[]`, a copyable
    preamble, `placeholders[]`, `deleteGuard`, `httpPull`. It is a thin consumer
    of `lib/file-transfer-cmd.ts` — no command string is composed anywhere else,
    and this slice added **no cases to the generator** (a `scp` + filters request
    is refused by the engine and the refusal is rendered as-is).
  - **Command truth is RackMap rows.** The request body has no host, port, user,
    bucket, endpoint or credential field, and every object is `.strict()`; an
    `ssh` leg is a `serverId`, an `s3` leg is the tenant's own
    `ObjectStoreConfig`. A caller can steer neither a generated command nor an
    audit row toward a machine or credential it is not entitled to. `${…}`
    placeholders only — a password appears in no command, response or audit row.
  - **One sanitizer for the audit trail**: `file.command` stores the *same*
    redacted display text the operator saw. `${RACKMAP_TOKEN}` and friends are
    placeholders **by contract**, so they survive redaction while anything
    genuinely secret-shaped in a stored credential does not — an operator
    copying a command out of the UI never gets `[redacted:…]` where the token
    belongs, and never gets a real key either.
  - **`--delete` cannot be careless**: dry-run twin first (`-n` / `rclone -i`),
    `--max-delete=200` on the executable twin, an amber warning band, and the
    switch only exists with a selective filter or explicit paths.
  - **A pull credential for downloads, no new seam**: `POST …/transfer-token`
    mints a shown-once `sk_…` key through the existing API-keys machinery —
    sha256 at rest, role-capped at `viewer`, `FILES_TRANSFER_TOKEN_TTL_MIN`
    (15 min), ≤10 live per user, revoked at Profile → API tokens. Honest wording
    in UI and docs: **short-lived and revocable, NOT single-use.**
  - The dialog mounts where operators already are: selection bar, breadcrumb
    toolbar, lightbox fallback, and the editor's 413 screen (a generated command
    dodges `FILES_TEXT_MAX_BYTES`). `file.command` gates the affordances the API
    gates again. Uploads go through the existing VFS write path, caps included.
  - 21 API + 15 web tests around the wire contract and the dialog's pure
    decisions; writing the web tests caught a real bug — the DRY RUN badge's
    detector only recognised rclone's `-i` when it was the **last** argv
    element, so a real `rclone copy -i` would have shown as an executable
    command. Off by default with `FILES_ENABLED`.
    [docs/files.md §14](docs/files.md), [api.md](docs/api.md),
    [file-transfer-commands.md §10](docs/file-transfer-commands.md).

- **T5-FILES (6 of 6): scheduled backups — a job is the preview, and the
  preview is the engine.** `FileBackupJob` + `FileBackupRun` (migration
  `20261225000000_t5_file_backup_jobs`) run on **croner** with the repo's own
  scheduler idioms (`protect+catch`, no back-fill on missed fires, a per-job
  lease so a slow backup never overlaps itself) and copy a file or directory
  **through the same `compileFilter()` engine the transfer UI previewed**
  (`lib/file-filters.ts`), straight into another `FileRoot` — compressed via
  the archive engine's `compressArchive()` or as a direct per-file copy. This
  is the last of the six Files capabilities (core, editing, previews,
  mutations & archives, transfer, backups); they ship merged in one release
  rather than one per release, so the numbered labels here are the build
  order, not six versions. OFF by default (`FILES_BACKUP_ENABLED=false`),
  which off-gates its whole route subtree to
  404 and removes the nav entry — a deployment without it is absent, not
  broken.
  - **Preview = run = engine truth, by construction.** `previewMatch()` and
    `runBackup()` are two consumers of ONE `enumerateMatches()` generator over
    the compiled filter — there is no second matcher anywhere, so the file list
    a form showed at creation and the bytes a 03:00 fire copy cannot disagree.
    The `POST /jobs/preview` route (a **read**: it writes nothing) runs through
    the same call with a hard scan budget (`FILES_BACKUP_PREVIEW_SCAN_MAX`) and
    reports `truncated` + `stopReason` rather than an optimistic count.
  - **A run is verified or it is not `ok`.** Archives stage through
    `archiveCaps()` — every `FILES_MAX_ARCHIVE_*` cap binds job archives
    exactly as it binds browser compresses — and the final size must agree
    three ways (staged bytes = streamed counter = packer total; copy mode
    re-stats every write) before the output keeps its name; a mismatch removes
    the artifact and the run says `failed`/`partial` with the numbers. Run rows
    store **bytes as BigInt decimal strings** and keep the filter spec
    **snapshot taken at row creation** — editing a job never rewrites history.
  - **Rotation can only touch its own mess.** Outputs are named
    `<stem>-<yyyymmdd-HHMMSS>.<ext>` (stem unique per tenant), keep-N deletes
    only stem-prefixed entries under the job's `destPath`, never the directory
    itself, and refuses a `destPath` that is the root base (rotate-into-`/` is
    a foot-gun); deleting a JOB deliberately leaves its backups on disk.
  - **A silently-dead backup is the real failure mode**: the N-th consecutive
    failure (`FILES_BACKUP_ALERT_AFTER_FAILURES`, default 2) raises one
    alerting incident on a stable dedup key and a later success resolves it —
    through the existing alert channels, not a new seam.
  - `file.backup` (reserved in wave 1's permission family) gates every write;
    reads ride `file.read`, so an on-call viewer sees "nightly-etc, last run
    failed" and can start nothing. `file.backup_job_*` + `file.backup_run`
    audit rows; run `afterJson` carries trigger/sha256/rotation counts.
  - Two real bugs the tests caught: `compressArchive().done.bytes`
    over-reported tar.gz/zst (member padding counted outside the final-stage
    rule — the backup self-check then refused its own archives), and copy-mode
    rotation asked the local adapter for a recursive wipe where the VFS
    contract is rmdir-empty-only (now a jail-descent `removeTreeBelow`).
    Web: a Jobs panel with a create form whose live "matches N files · X"
    preview hits that engine (debounced + explicit recompute), cronstrue
    schedule echo plus the server's next-5-fires and interval-floor verdict
    (`FILES_BACKUP_MIN_INTERVAL_MIN`, default 5), and a keyset-paged runs
    drawer showing each run's own filter snapshot. **No new dependencies.**
    [docs/files.md §15](docs/files.md), [api.md](docs/api.md),
    [CONFIGURATION.md](CONFIGURATION.md). 29 engine + 38 API + 16 web tests.


## [1.4.0] — 2026-12-18

### Added
- **T4-MCP: MCP server for AI agents.** `/api/v1/mcp` speaks Model Context
  Protocol (JSON-RPC 2.0 over streamable HTTP: `initialize`, `ping`,
  `tools/list`, `tools/call`, notifications → 202) — hand-rolled, zero new
  dependencies, no SDK, no transport library. It adds **no new authority**:
  every tool call runs as the token's owner through the unchanged RBAC,
  approval and audit machinery; a tool the owner's role may not use is absent
  from that token's `tools/list` entirely (`Unknown tool` is the only answer,
  so probing discloses nothing).
  - **`McpToken`** (migration `20261221000000_t4_mcp_tokens`). Opaque
    `mcp_`+64-hex bearer tokens stored ONLY as SHA-256 hashes; plaintext is
    returned by exactly one create response and by nothing ever again.
    Per-token scope (`mcp:read` / `mcp:operate` / `mcp:runbook`) layered on
    top of the owner's role, an optional role cap, optional expiry, and
    revocation that bites on the token's very next request.
  - **18 tools**: 13 read (inventory, stored metrics + forecasts, search,
    alerts, incidents, runbooks and run history incl. `pending_approval`,
    racks, compliance score **with coverage**, services, heartbeats), 4
    operate (real SSH metrics probe, SSH-key-only server creation — no
    password parameter exists, ≤24 h maintenance window, incident ack), and
    `dispatch_runbook`, which does not exist unless
    `MCP_RUNBOOK_DISPATCH_ENABLED=true` and even then only *requests* a run:
    approval, concurrency and audit apply unchanged, a gated run is parked,
    never executed. Runbook parameter VALUES never reach the audit log, nor
    does any tool argument value — audit records tool name and argument
    names only.
  - **Hardened entry point**: `MCP_ENABLED` kill switch (false → 404, the
    endpoint does not exist), `MCP_MAX_JSON_BYTES` body cap (413, counted in
    bytes, CJK-safe), per-token `MCP_MAX_CALLS_PER_MINUTE` budget spent ONLY
    by `tools/call` (429 + JSON-RPC `-32003` + `Retry-After`, one audited
    `mcp.rate_limited` per window), protocol-version negotiation, spec-correct
    `-32700`/`-32600`/`-32601`/`-32602, and 405 for the SSE/DELETE halves it
    deliberately does not implement.
  - **New `mcp` permission family** (`mcp.read` / `mcp.manage`, admin-only):
    Settings → MCP tab (env status card, token book, reveal-once create
    dialog, revoke) and the `/api/v1/mcp-admin` REST trio ride on it; the
    machine endpoint never touches it.
  - **`/llms.txt` + `/llms-full.txt`** at the site root (public, rendered
    live from the tool registry, `MCP_LLMS_TXT_ENABLED=false` removes them).
  - Deliberate omissions, stated not hidden: no SSE streaming or server-held
    sessions (stateless request/response only), no MCP resources/prompts, no
    per-call output schema, `list_alerts` keeps the REST outbox's admin gate,
    and the rate limiter is per API process (each worker budget its own).
    100 tests cover protocol, auth, tool gating, dispatch semantics,
    admin book and limits. See [mcp.md](mcp.md).

- **T4-IaC: declarative inventory from `rackmap.yaml`.** RackMap can now be
  reconciled **from** a file kept in Git — locations, racks, servers, services,
  tags and maintenance windows — the mirror image of the NetBox publisher. Like
  that feature, the **plan is the product**: `POST /api/v1/iaac/plan` returns a
  per-object create/update/restore/delete/protected/skip diff with field-level
  `{from, to}` changes and a stated reason for every skip or protection (mirrors
  the NetBox dry-run UX on purpose), and `POST /api/v1/iaac/apply` consumes a
  planId exactly once before it expires (`IAC_PLAN_TTL_MINUTES`), or re-plans
  the identical document and refuses anything it would not have shown you.
  `confirm: true` is mandatory on every path.
  - **`IacRun` / `IacRunItem` / `IacManaged`** (migration
    `20261221000000_t4_iac_rackmap_file`). The run is the audit trail you can
    replay (`GET /iaac/runs/:planId`): counts, per-object outcomes, reasons.
    `IacManaged` is the **provenance table** carrying the one invariant the
    feature is built on: a prune may delete only rows the importer itself
    created. A hand-created row is `protected` and always will be, and a human
    edit through the normal server / service / rack / window route clears a
    managed row's provenance **at that moment** — the human took it over.
  - **No secrets, by construction, at three layers.** A key-name deny-list
    (`password`, `token`, `sshkey`, `passphrase`, … case- and
    punctuation-insensitive at any depth) runs on the raw parsed tree and
    refuses the whole document, echoing **paths only, never values**; Zod
    admits no credential field beyond `credential: vault:<name>`, which is a
    by-name **annotation** RackMap never resolves (servers store an opaque
    sealed password, not a name — stated, not faked); and export never emits
    credentials at all, so `pull` → commit → `apply` cannot move secret matter
    in either direction. The file is always safe for Git.
  - **Prune is three yeses deep**: `prune: true` on the request AND
    `IAC_ALLOW_PRUNE=true` AND `iaac.apply` (admin-only). Servers and services
    are **soft-deleted** only, deletes run in reverse dependency order, and a
    rack / location / tag still in use is skipped with a reason rather than
    force-deleted. Re-adding a pruned server to the file restores the same row
    (never a twin).
  - **A hand-rolled YAML subset, deliberately.** `rackmap-file.ts` (zero deps)
    parses block mappings/sequences, flow lists, quoted scalars, bool/null/int/
    float and comments — and refuses anchors, aliases, tags, merge keys,
    multi-document streams, tabs, duplicate keys, flow mappings, `yes/no/on/
    off` booleans and complex keys **with line numbers**. A general YAML library
    is a bigger dependency than the rest of the API's surface and brings
    alias-bombs and merge-key semantics an inventory file must not have; the
    serializer is deterministic (fixed key order) so `git diff` on an exported
    file shows only real changes, and round-trip stability is tested.
  - **Creates reuse the existing services** (licence quota, slug and hash
    paths included) — an over-quota licence skips individual servers with a
    stated reason instead of half-applying. Objects may reference things the
    same file creates (dependency order + virtual registry); unresolvable
    references skip with reasons. `GET /iaac/export` is secret-free and
    deterministic with optional `?location=`/`?tag=` filters and a
    parents-closure. `apps/api/scripts/iaac.ts` (`pnpm iaac plan|apply|pull|
    runs`) drives it all from CI. Permissions `iaac.read`/`.plan` (editor+) and
    `iaac.apply` (admin); plan/apply/export audited; whole feature off with
    `IAC_ENABLED=false`. 101 tests including format round-trip, secret-gate,
    prune-safety (hand-created survival, human handoff) and route RBAC.
    Format, semantics and honest v1 limits: [docs/iac.md](docs/iac.md).

- **T4-MSP: multi-tenancy and white-labelling (Enterprise `msp`).** One install
  can now serve several clients ("tenants") without leaking between them, and
  each client sees its own brand. Gated by the Enterprise `msp` licence flag
  with `MSP_ENABLED=false` as a belt-and-braces off switch; **flag-off
  behaviour is byte-identical to today** — no header is read, no query grows a
  filter, `/me` gains no keys — enforced by a dedicated regression suite.
  - **`Tenant` / `UserTenantRole` + narrowly-scoped `tenantId` columns**
    (single migration `20261221000000_t4_msp_tenancy`). Users stay GLOBAL —
    one login, per-tenant role assignments; a tenantId appears only on the 17
    tables whose rows are client property (inventory, alerts, heartbeats,
    windows, runbooks, status pages, compliance policies, BMC credentials,
    discovery, cloud-sync configs, audit log). Existing rows backfill to the
    default tenant created by the same migration. Subsystems that model
    instance-wide machinery (escalation policies, webhooks, reports, SSH,
    containers) deliberately stay global; `docs/msp.md` states the boundary
    and its two acknowledged leak surfaces plainly.
  - **One enforcement seam, audited.** `tenantScope()` resolves the tenant once
    per request (trusting `X-Rackmap-Tenant` header → `?tenant=` → default
    tenant), reconciles it against `UserTenantRole`, and refuses outsiders with
    an audited `tenant.forbidden` row. Every list query flows through
    `tenantWhere()`; every `/api/v1/.../:id` family rides 29 mounts of a single
    `scopedRowGuard` factory that answers the seam's 404 for foreign rows —
    indistinguishable from non-existent ids, permission errors never inferable
    from ids. A route-table coverage suite parses the mount table out of
    `app.ts` itself and probes real detail and sub-path routes in both
    directions; 142 MSP tests in total read like leak attempts.
  - **Tenant console + switcher.** Admin CRUD with slug rules and an
    `MSP_MAX_TENANTS` ceiling (counted on ENABLED tenants; a limit change
    never deletes), per-tenant membership (global users, admin/editor/viewer
    per tenant), per-tenant usage counts, and branding: name, logo (sniffed
    image ≤ 256 KiB served at a public path), accent colour, e-mail
    from-address, status-page brand. Branding reaches alert e-mail, the public
    status page, and the web footer. The switcher and the `/tenants` page
    render only when `/me` reports `features.mspEnabled` — flag-off users see
    nothing new.
  - **Licence accounting stays instance-global by design**: each tenant page
    shows its own host count against the single install licence; the feature
    is display-only, not a per-tenant paywall. `docs/msp.md` documents custom
    domains/TLS, per-tenant licence enforcement, hard delete, and cross-tenant
    aggregate views as stated omissions.
  - Fix folded in from the coverage suite: `POST /servers` and `POST /services`
    write their audit rows through a raw transaction insert that bypassed
    `writeAudit` and never stamped `tenantId`; they now stamp the resolved
    tenant (`null` when the flag is off — behaviour unchanged).

- **T4-I18N: the UI speaks four languages, in the user's own words.** A
  hand-rolled layer — no `i18next`, no `react-intl`, no new web runtime
  dependency — because the whole requirement is "static strings, one fallback
  language, plural counts", and that is ~120 lines of engine.
  - **One engine on both sides** (`packages/shared/src/i18n.ts`):
    `createTranslate(resources, { locale, fallback, debug })` resolves
    `key_<plural>` then falls back to English and finally to the key itself,
    interpolates `{vars}`, and `validateTranslations()` asserts every shipped
    locale carries every English key with the same placeholder **set** (order
    free — Hindi front-places `{total}`, which the first, sequence-based
    comparison wrongly rejected).
  - **`User.locale`** (migration `20261221000000_i18n_user_locale`), returned by
    `GET /me` and set by `PATCH /me/locale`; `null` means "follow the browser".
    The API validates against `SUPPORTED_LOCALES`, so a stale client cannot
    persist a locale the UI cannot render.
  - **Resolution order** is localStorage echo (instant on reload, no flash of
    English) -> profile preference (follows the user across devices) ->
    `navigator.language` with region folding (`de-AT` -> `de`) -> `en`. All of
    it sits behind a `Browser` seam object, which is why locale resolution is
    unit-tested under plain `node` with no jsdom anywhere in the tree.
  - **`LangProvider` + `t()` + a switcher** in the sidebar footer and, newly,
    a **Settings -> Profile tab**; switching writes the echo, patches the profile
    and updates the `me` cache so the next mount agrees without a refetch.
  - **`en`, `de`, `fr`, `hi` resources** (~490 keys each, parity-enforced).
    Every English value is the pre-extraction JSX text character for character,
    which is what makes the English UI still pixel-identical; the Playwright
    project now pins `locale: "en-US"` so a CI box with a non-English ICU
    default cannot flake the assertions.
  - **Extraction, area by area** (one commit per area, so a bad string is
    revertible without losing the rest): sidebar+footer, login/register,
    dashboard, servers list, server-detail header and tabs, runbooks and run
    detail, settings (all tabs), alert channels, public + admin status pages.
  - **`Intl` formatting** (`fmtDateTime` / `fmtDate` / `fmtTime` / `fmtNumber` /
    `fmtPercent` / `fmtBytes` / `fmtRelativeTime`). A date is a place where
    `de` differs from `en` without anyone noticing for months, so the user-facing
    `toLocaleString()` calls were replaced rather than left as a TODO.
  - **`?debugi18n=1`** renders `[missing:<locale>:<key>]` for any unresolved key
    — a translator can screenshot a page and report markers verbatim instead of
    describing "there's English text here".
  - See `docs/i18n.md` for the add-a-language recipe and the conventions
    (key shape, `_one`/`_other`, placeholder parity, exactness rule).
  - **Known limitations (deliberate, not silent):** the long tail is still
    English — server-form dialog, import wizard, saved views, bulk action bar,
    runbook editor and run dialog, server-detail deep tab bodies (metric charts,
    log viewer), vault-form prose, licensing, status-history card, BMC and
    object-storage sections, delivery log, quiet-hours dialog, users/audit/rack/
    service pages, pagination and checkout. All four locales are bundled eagerly
    into one chunk (each is ~20 kB; lazy per-locale loading is deferred until the
    resource set grows), and only English ships a `one`/`other` plural split —
    the engine exposes the hook for `de`/`fr`/`hi` plural rules but no non-English
    locale uses it yet.
  - **Tests:** 41 new API tests (engine semantics, plural resolution, placeholder
    parity, `User.locale` round-trip and validation) and 37 web tests (fake-`Browser`
    resolution matrix, `Intl` output per locale, resource parity, and a guard that
    every literal `t("…")` in the source tree exists in `en.json` — it fails the
    build on a typo, which is the failure mode a translation layer actually
    suffers).

- **T3-A: Publish to NetBox.** RackMap becomes the collection layer for a NetBox
  CMDB: it PUSHES what it already knows (locations, racks, servers, their IPs,
  tags and services) into NetBox and never reads edits back. Push-only is a
  stated design, not an omission — a human who renames a device in NetBox
  creates drift, and the next sync's diff shows it.
  - **`NetBoxTarget` / `NetBoxObjectMap` / `NetBoxSyncRun` / `NetBoxSyncItem`**
    (migration `20261218104222_t3_netbox_publish`). The target book seals its API
    token exactly like a BMC password (vault envelope, `hasToken` in every DTO,
    no reveal endpoint anywhere); the map is the idempotency book keyed on
    RackMap's NUMERIC ids (`device:42`), never on names, so a rename on either
    side updates the same remote object instead of creating a twin.
  - **One mapping module** (`services/netbox/netbox.map.ts`) holds the whole
    contract: Location→site, Rack→rack (name/facility_id/u_height),
    Server→device (device_type/device_role looked up, NEVER invented),
    Server.ip→ip-address (/32 or /128, dns_name from the FQDN), Service→service,
    Tag→tag (adoption-by-name, never a duplicate). Fields with no honest
    equivalent are LOUD skips with stated reasons — e.g. `asset_tag` is never
    sent because RackMap models no asset tag; a changed server IP is a stated
    skip because NetBox makes addresses immutable; services sync to NetBox 4.x+
    only (3.x attaches services to devices, not IPs).
  - **Always a dry run first.** `POST /netbox/:id/preview` returns the exact
    create/update/no-op/skip/delete-candidate diff; `POST /netbox/:id/sync` re-plans
    and applies in the background with per-object rows. Device tags ride on
    CREATE only — a sync never clobbers tags a human added in NetBox.
  - **RackMap never deletes in NetBox. Ever.** A local object that disappears
    yields a `delete-candidate` proposal in the preview and a `proposed` item in
    the run; no code path sends a DELETE.
  - **The `netbox` outbound rule**: `NETBOX_ALLOWED_CIDRS` is mandatory
    (empty = RackMap contacts nothing — tests prove it), checked at save time AND
    again on every request by `lib/outbound-http.ts`; https unless
    `NETBOX_ALLOW_HTTP=true` (lab opt-in); metadata/link-local addresses are
    refused even if allowlisted; redirects never followed, so the token is never
    replayed to another host.
  - **RBAC**: new `netbox` family — `read` (targets, preview, test, runs;
    audited and rate-limited) for editors too, `manage` (target CRUD, sealed
    tokens) admin-only, `sync` (start/cancel runs) admin-only and separately
    delegable. Viewers get nothing: a target list names internal CMDB hosts.

- **T3: Fleet onboarding at scale — active subnet discovery and cloud inventory sync.**
  Two ways to get hundreds of hosts into inventory, and one rule shared by both: they produce
  **metadata only**, so nothing here ever creates a server with a credential attached — an open
  TCP port and a listed instance are not evidence a login works.
  - **`DiscoveryScan` / `DiscoveryResult` / `DiscoveryIgnored` + `CloudSyncConfig` / `CloudSyncRun`
    / `CloudSyncResult`**, and two nullable columns on `Server` (`cloudProviderKey`, the
    provider's own instance id, and `cloudSyncManaged`); migration
    `20261218000000_t3_discovery_and_cloud_sync`. The key lives in its OWN column rather than the
    remark because a machine-written identity must never share a column a human edits.
  - **Discovery** (`/api/v1/discovery`, `/discovery`): a TCP connect scan with plain Node `net`
    — no nmap, no setuid helper, no new dependency. `lib/cidr.ts` parses v4/v6 prefixes,
    normalises host bits and enumerates addresses (skipping network/broadcast and the v6
    subnet-router); `probeAddress` never rejects, keeps a banner only if it starts `SSH-`, and
    stops reading on a non-SSH first byte. Three brakes before a packet leaves: an allowlist
    posture (empty ⇒ private-only; non-empty ⇒ ONLY the listed ranges), a size ceiling with an
    error naming the largest range that fits, and per-address refusals that cannot be configured
    away.
  - **What discovery cannot be talked into.** Cloud metadata and link-local space
    (`169.254.169.254`, `fd00:ec2::254`, `::ffff:169.254.169.254`, `0.0.0.0/8`, `fe80::/10`,
    multicast, 240/4) is refused **even when explicitly allowlisted**, a range that merely
    OVERLAPS refused space is refused whole, and every reachable address is re-checked at probe
    time — so a mid-scan DNS or route change cannot widen it. Defaults are the conservative end
    and are loud about it: disabled until switched on, ≤1024 addresses, 100 probes/s, one live
    scan per range, 6 starts/min/user. Reachable-only responses, reverse DNS off by default.
    The UI says in front of the button that this is an ACTIVE scan a firewall or IDS will see.
  - **Triage, not auto-import.** Results carry `knownServerId`/`knownServerHostname` so a host
    somebody added months ago is visible at decision time instead of surfacing later as a
    duplicate. Promotion creates a server (username `root`, `passwordEnc: null`, audited
    `hasPassword: false`) and links rather than duplicating; a per-result `created`/`skipped`
    answer means one stale row never fails a batch of 40. `ignored` is keyed per
    (`address`, `port`) and applied when a result row is WRITTEN, which is what makes it survive
    into future scans instead of being a filter on one page.
  - **Cloud sync** (`/api/v1/cloud-sync`, `/cloud-sync`): five adapters behind a two-method
    interface (`testConnection`, `listInstances`), each responsible for its own paging with a
    hard page cap. All HTTP goes through `lib/outbound-http.ts` under a new `cloud` rule — https
    with no env opt-out, vendor-host allowlist plus `CLOUD_SYNC_ALLOWLIST`, capped body, no
    redirects, DNS answer pinned. Provider SDKs were rejected deliberately: they would open
    their own sockets and skip the module that refuses the metadata address a stolen-then-useless
    cloud credential is after, so SigV4, OVH's `$1$` SHA1 and GCP's RS256 JWT-bearer are
    hand-rolled in `services/cloud/signing.ts` (~280 lines) against published vectors.
  - **Honest maturity labels**, because an un-exercised adapter that looks identical to a tested
    one is how an operator wastes an afternoon: `hetzner` / `digitalocean` / `ovh` are **full**
    (paging, token auth and error mapping driven end-to-end in CI over real TLS through the
    production `cloud` rule against a loopback stand-in speaking their wire format); `aws` / `gcp`
    are **beta** (canonical request and string-to-sign verified byte-for-byte against the AWS
    walkthrough, key chain re-derived independently, JWT verified against its own public key — but
    no live-account round-trip in CI).
  - **Sync never wins an argument with a human, and never deletes.** Identity is the provider's
    own instance id, never IP or hostname (a stopped instance returns with a new address, and
    operators rename hosts), so running twice is correct. Any human PATCH through `updateServer`
    clears `cloudSyncManaged` — one line — and from then on the instance is reported
    `skipped_manually_edited` on that run and every later one. An instance the provider stopped
    listing increments `absent` and its row is left completely alone: an outage, a revoked read
    scope, a wrong region list and a terminated instance are indistinguishable from here, and only
    one of those four justifies deleting inventory.
  - **Secrets.** Provider credentials seal with `encryptSecret` (the webhook/alert-channel
    convention), are returned by no endpoint — `toConfigDto` maps the blob to `hasCredential`, so
    a route cannot forget to redact — and appear in no audit row; audits record `keyCount` plus
    only key names that don't suggest a secret. A test scans the whole audit table for a submitted
    token after every route has been exercised with it live.
  - **`/api/v1/discovery` (discovery:read/scan/promote/ignore) and `/api/v1/cloud-sync`
    (cloudSync:read/manage/run)**. Both families are admin-only and deliberately not split
    further; neither is licence-gated (the `hardware_discovery` flag gates the SSH hardware probe,
    which asks a host you already hold credentials for what it is). `cloudSync.manage` (the half
    that holds a token) is separate from `cloudSync.run` so a duty role can refresh inventory
    without the power to retarget a credential.
  - **Env**: `DISCOVERY_ENABLED` (false), `DISCOVERY_ALLOWED_CIDRS`, `DISCOVERY_MAX_SCAN_ADDRESSES`
    (1024), `DISCOVERY_PROBE_TIMEOUT_MS` (2000), `DISCOVERY_MAX_CONCURRENCY` (64),
    `DISCOVERY_MAX_PROBES_PER_SECOND` (100), `DISCOVERY_SCAN_TIMEOUT_MS` (900000),
    `DISCOVERY_BANNER_MAX_BYTES` (4096), `DISCOVERY_REVERSE_DNS` (false);
    `CLOUD_SYNC_TIMEOUT_MS` (10000), `CLOUD_SYNC_MAX_RESPONSE_BYTES` (8 MiB),
    `CLOUD_SYNC_ALLOWLIST`. Documented in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).
  - **Real bugs the new tests found, each fixed with the test that caught it**: `words.map(i =>
    words[i].toString(16))` rendered EVERY normalised IPv6 address as `0::0` (a v6 scan would have
    collapsed all targets onto one address); `uriEncode`'s `encodeSlash` was inverted, so `/` was
    never encoded in SigV4 query values while the canonical URI needs per-segment encoding;
    `x-amz-content-sha256` was attached to requests but left out of `SignedHeaders`, so an
    on-path attacker could rewrite it; EC2 XML walked `<item>` non-greedily and silently dropped every field AWS puts after
    `tagSet`; a scan whose ports excluded 22 was impossible because the derived banner-port default
    failed its own validation; and a size-ceiling error advised `/32` instead of the largest range
    that fits.
  - **Deliberately not included**: no scheduler wiring for periodic cloud sync (trigger from the
    UI or from cron; `trigger: "scheduled"` exists in the service), no XML dependency for EC2 (a
    scoped element walk instead — a mis-parse there can only ever mean a bigger `absent` count,
    never an overwrite), no ARP/ICMP or service fingerprinting, and AWS SigV4 is not shared with
    object storage (`TODO(orchestrator)`: lift one copy into `lib/` if a second consumer appears).

- **T3-OTEL: OpenTelemetry traces of runbook execution.** A runbook run across 200
  hosts is already a distributed system, and until now it was observable only as
  database rows. With `OTEL_ENABLED=true` (default **false**), RackMap exports
  OTLP/HTTP-JSON traces to your collector — a root span per run, one span per host
  attempt — including the things only the executor can see: time spent waiting on
  the per-run and global SSH concurrency limits (events, not just durations),
  approval wait, host timeouts, retries, exit codes, and the `errorCode` enum.
  Tempo/Jaeger/Honeycomb become the timeline UI; RackMap builds no trace UI.
  - **Zero new dependencies**: OTLP/HTTP protobuf-JSON hand-rolled on `node:crypto`
    plus the shared outbound-HTTP guard (`lib/otel.ts`, `lib/otel-attrs.ts`).
    HTTP/JSON traces only — no gRPC, no protobuf, no metrics/logs exporters, no
    Prometheus exemplars. Sampling: parent-based plus an optional ratio
    (`OTEL_TRACES_SAMPLER_ARG`).
  - **Secrets cannot ride a span.** Attributes come from one module whose types
    refuse command text, parameter values, and output (only parameter *names*, off
    by default via `RUNBOOK_OTEL_ATTRIBUTE_PARAMS`). A status-message scrubber
    redacts secret-shaped assignments, PEM bodies and long base64 blobs as the last
    line of defense. Proven by a poison-marker test: a real executor run with a
    poisoned secret parameter, poisoned script and poisoned output, tracing against
    a fake collector — no marker appears in any request body, header or tail ring.
  - **Off means off**: with the default the executor cost is one boolean per span
    site, no allocation, no socket, and the run keeps `traceParent=null`. Export
    failures (dead/slow/refusing collector) count drops on `/api/v1/metrics`
    (`rackmap_otel_spans_total{outcome}`, `rackmap_otel_export_batches_total`,
    `rackmap_otel_spans_queued`, `rackmap_otel_enabled`) and NEVER fail or delay a
    run — bounded queue, batch + timer, single-flight, retry-once on 429/503
    honouring `Retry-After`. Fail-closed endpoint validation at boot: a bad
    endpoint disables export with a logged reason instead of crashing or leaking.
  - **Correlation both ways** (migration `20261218150000_t3_otel_trace_link`):
    `RunbookRun` gains `traceParent`, `traceId` (indexed) and
    `traceParentUpstream`. A webhook sender's W3C `traceparent` is parsed strictly,
    canonicalized, stored, and its trace CONTINUED (same trace id, upstream span as
    parent, sender's sampled flag honored); malformed/oversized headers store
    nothing. `traceParent` is exposed on the run DTO and the run detail page shows
    the short trace id, so a ticket quoting run #123 opens directly in the
    collector.
  - **Ops surface**: destination policy is its own knob set (`OTEL_OUTBOUND_*`,
    private+http default allowed like the metrics/collector precedent;
    link-local/metadata refused whatever is set — SSRF tested). New
    `GET /api/v1/otel/stats` (runbook:read) and dev-only
    `GET /api/v1/otel/tail` (admin, behind `OTEL_TAIL_RING_ENABLED=false`; it is a
    verification window over the last 200 spans, NOT a trace UI). The collector
    sees run ids, runbook names and hostnames — same trust level as the metrics
    scrape — and `OTEL_EXPORTER_OTLP_HEADERS` may hold a collector credential in
    `.env`. Full contract in `docs/CONFIGURATION.md`.
- **T2-5: Scheduled reports.** Inventory, patch-compliance, SSL-expiry and access-review
  reports rendered to PDF/CSV on a cron and emailed — from data the install already has, with
  the same queries the UI screens use, so a report and the screen cannot disagree.
  - **`ReportDefinition` / `ReportRun` / `ReportArtifact`** (migration
    `20261218130000_t2_scheduled_reports`). Definitions carry kind, recipients, formats, a
    5-field cron + IANA timezone, active flag and an optional `{tagIds, environment, locationId}`
    scope. Runs snapshot the definition's name, kind and RECIPIENTS at fire time — deleting a
    definition never rewrites the evidence of what was sent.
  - **Four kinds**: `asset_inventory` reuses the exact `serverExportWhere` filter behind the
    servers "Export" button; `patch_status` reproduces the Patches page's fleet totals
    row-level; `ssl_expiry` lists what `/ssl` lists (wildcard-covered subdomains deliberately
    NOT collapsed — the artifact says so); `access_review` is the compliance answer: every
    live grant (holder via the grant's approval row, approver, expiry, key fingerprint) plus
    pending/still-valid/recently-resolved requests, and lapsed grants within 30 days as
    evidence expiry is enforced. It deliberately excludes host account names, IPs and all
    credential material — asserted in tests against fixture data that contains them.
  - **Formats**: CSV via a shared `lib/csv.ts` (RFC 4180 + CSV-injection guard) and PDF via a
    dependency-free table writer (`lib/pdf-table.ts`) — jspdf exists only in the browser app.
  - **Delivery** rides the existing nodemailer mail service (`email.service.ts` gained
    attachments; a new email never puts rows in the BODY, only attachments). No SMTP
    configured = the run records `deliveryStatus=failed` with the reason, it never silently
    drops; no recipients = `skipped`. Stored SMTP errors are sanitised (nodemailer echoes the
    configured host/user in its messages).
  - **Scheduler**: `startReportScheduler`/`stopReportScheduler` + reconcile loop; per-definition
    croner in the definition's timezone; per-fire shared JobLock (`report:<id>`, the
    `ssl:daily` lease pattern) so N replicas send once. DST (croner 11): a fixed time inside a
    spring-forward gap fires at the first valid instant, the fall-back night fires once —
    tested. An hourly `reports:retention` pass prunes artifact bytes older than
    `REPORT_RETENTION_DAYS` (rows stay), audited when it removes anything.
  - **Artifacts land outside the checkout** (`REPORT_DIR` → `$BACKUP_DIR/rackmap-reports` →
    OS temp; refused inside cwd — the safe-storage-dir rule), 0600 files, 0700 per-run dirs.
  - **API** `/api/v1/reports`: definition CRUD, catalog, run history, `POST /run` (ad hoc,
    cannot carry recipients), and per-artifact download. New permission family **`report`**
    (`read`/`create`/`update`/`delete`/`run`): viewer `read`, editor `read`+`run` (running
    changes nothing about recipients), admin all. Every mutation, every run and every
    DOWNLOAD is audited — a report is fleet data in a file, and who pulled it is part of the
    product. **Not license-gated**: a report reads rows the install already displays; gating
    the access review would gate the compliance answer.
  - **Email = egress.** A report contains infrastructure inventory (asset/patch reports carry
    hostnames and IPs; the access review carries people, hosts and public key fingerprints).
    With recipients set, that data leaves the box over whatever SMTP relay is configured,
    unencrypted unless SMTP is. `docs/CONFIGURATION.md` spells this out; credentials and
    vault material are never in any report (asserted).
  - **Web UI**: `/scheduled-reports` — definitions with next-run times, run history with
    delivery outcome and downloads, generate-now, create/edit dialog that states the egress
    in the form itself. Sidebar entry gated on `report.read`.
- **Bulk / fleet actions (T2-3).** Multi-select hosts and run one existing
  operation over the whole selection — the ergonomics a fleet admin expects and
  the thing "manually, one host at a time" makes impossible past ~20 hosts.
  - **Seven operations, zero second implementations.** Tag add / remove go
    through `updateServer()`, health check through `runCheck()`, monitoring
    mute / unmute through the heartbeat pause/resume service, patch scan through
    `scanServerPatches()`, and maintenance windows through
    `createMaintenanceWindow()` — the same functions the single-host routes
    call, so a bulk action cannot develop behaviour its single-host equivalent
    does not have. `maintenance_window` is deliberately ONE window row (one
    audit row) covering the whole selection, not N windows.
  - **`/api/v1/bulk`: `/actions` (the menu, with `allowed` + `licensed` flags),
    `/preview` (what the selection resolves to), `/execute`.** The selection is
    the runbook-target operators already know — tag / environment / location /
    rack dimensions ANDed, values inside one dimension ORed, explicit
    `serverIds` unioned, `excludeServerIds` subtracted — and it is NEVER empty:
    "I chose nothing" must not mean "do it to everything".
  - **Permission composition, enforced once, before host #1.** Each operation
    requires exactly the permission(s) its single-host route requires
    (`BULK_PERMISSIONS` is the record): tags `server:update`; check
    `server:check`; mute/unmute `heartbeat:update` (NOT `server:update` —
    pausing a monitor must not grant inventory edits); the window
    `maintenanceWindow:create` (editors can only ACKNOWLEDGE windows, so the
    fleet gate matches the single-host gate); patch scan `server:patch` plus the
    existing `patch_management` licence. Roles are global in RackMap, and the
    per-host approval flows (`revealPassword`, `ssh`) are not offered in bulk at
    all, so a viewer gains nothing here — and one denied request never mutates
    a partial batch.
  - **Per-host results are the feature.** One row per host: `succeeded`,
    `failed` with the single-host route's own error, or `skipped` with a machine
    reason (`no_change`, `no_heartbeats`, `already_muted`,
    `already_monitoring`). One host's SSH failure costs exactly one row and
    never the batch. A `bulk.execute` audit row anchors every run on top of the
    per-mutation rows the reused services write themselves.
  - **The cap is a refusal, not a truncation.** A selection over
    `BULK_MAX_TARGETS` (default 200) is a 400 naming the count — quietly
    skipping the tail of a fleet action would leave operators believing hosts
    were tagged, muted or scanned when they never were. `/preview` reports
    `overCap` instead of throwing, so the UI can warn first.
  - **Web UI**: checkbox multi-select on the servers table (page select-all,
    viewers see no checkboxes), an action bar with the role/licence-filtered
    action menu and a hosts preview, a typed confirmation for destructive
    operations that names the hosts, an overlap-aware window booking form that
    validates with the same rules as the single-window dialog, and a results
    dialog listing every host's outcome, filterable and failed-first.
  - **New env** `BULK_MAX_TARGETS` (200) and `BULK_CONCURRENCY` (5) —
    documented in `docs/CONFIGURATION.md`. No schema change, no new permission,
    no new licence flag.
  - **Deliberately NOT included: bulk credential rotation.** Changing a login
    password on N hosts needs an origin-known-new-password, rollback and
    lockout handling; nothing reusable for any of that exists (the vault only
    encrypts), and inventing it inside a fan-out is how fleets get locked out.
    It needs its own single-host feature first. No "run arbitrary command on N
    hosts" endpoint either — that is what runbooks with their approval flow are
    for.
- **Compliance policies: desired state, fleet score, evidence pack (T2-4).** Drift answers "what changed on this host since its
  baseline". Compliance answers the question an auditor actually asks — "what must be true on every applicable host, and who is
  violating it right now" — and hands you a CSV you can invoice for.
  - **Closed check set, so remote execution stays safe.** A policy asserts exactly one thing: `sshd PermitRootLogin`,
    `PasswordAuthentication`, `PermitEmptyPasswords` or `X11Forwarding` equal to a specific permitted value; NTP synchronised; or the
    host timezone equal to an IANA zone. Writing shell in a policy is not expressible — each kind maps to a fixed, hardcoded,
    **read-only** probe (`sshd -T` with a fallback to reading `/etc/ssh/sshd_config`; `timedatectl show`, `chronyc tracking`,
    `ntpq -pn`, `readlink -f /etc/localtime`, `cat /etc/timezone`). Policy arguments are validated by a per-kind discriminated
    zod schema at the API boundary and never interpolated into a command. Like the drift collector, the probe emits one
    base64 payload per category with a closing `END` header, so file content cannot forge a header and a cut transcript can
    never be read as compliance.
  - **Applicability**: every server, or those matching a tag / environment / location (case-exact names). Scope is resolved
    against **live inventory at query time**, not materialised — a host retagged out of scope yesterday drops out of the score
    instead of propping it up with a stale pass. `scope = "all"` ignores `scopeValues`; a non-`all` scope with an empty value
    list applies to **nothing**, so a policy can never fail open by being half-configured.
  - **`unsupported` is never a pass — the load-bearing rule.** A verdict is `pass`, `fail`, `unsupported` or `unknown`.
    `unsupported` means the host answered but this check cannot be evaluated on it (no `sshd -T` and no readable `sshd_config`,
    the option absent from a file that only records what someone explicitly set, a missing time daemon, a value refused by the
    option's grammar); `unknown` means the host produced no complete transcript. The fleet and per-host score is
    `pass / (pass + fail)` with **both excluded from the fraction** — counting them as pass is the classic compliance lie, counting
    them as fail punishes hosts the probe cannot read — and every score ships next to `coverage = (pass + fail) / applicable`,
    because "92 % at 40 % coverage" must not be reported as a win. A score with nothing judgeable is `null`: the UI prints
    `—`, never 0 % and never 100 %.
  - **Violation bookkeeping.** A transition into `fail` opens exactly one `ComplianceViolation` (carrying the `fromStatus` it
    transitioned from, or `new`); an already-recorded fail never duplicates it, exactly like drift's dedup rule. Only an actual
    `pass` closes one — `unsupported` and `unknown` never do, because the host not answering is the absence of evidence of the
    fix, not evidence of the fix. Disabling or deleting a policy closes its open violations with the reason recorded
    (`disabled` / `deleted`); results and violation history are **never** erased, since evidence outlives the rule.
  - **Evidence pack**: `GET /api/v1/compliance/evidence.csv` — policy, host, verdict, the exact fixed command, whether the
    capture was truncated, and the engine's one-line reading of it. `unsupported` and `unknown` are their own rows in the file
    and their own badges in the UI (grey and outlined — never green). The export is audited like any data export.
  - **Scans**: one read-only SSH exec per host evaluates *every* applicable policy; per-host and fleet "Scan now" plus an
    **opt-in** nightly sweep (`COMPLIANCE_SCAN_ENABLED`, default **off** — a standing fleet SSH sweep is a cost, and a score
    nobody reads does not pay for it) guarded by the `compliance:scan` job lock so replicas never sweep twice for one tick.
    A fleet sweep skips hosts no policy applies to (no SSH at all) and one unreachable host never stops the sweep.
  - **`compliance` permission family** (`read` / `manage` / `delete` / `scan`): viewer gets none, editor reads and scans but
    **cannot edit or delete a policy** — rewriting the law is how a baseline gets quietly weakened, so that stays admin-only.
    Every mutation, every scan and the CSV export write an audit row. **Not licence-gated**, following the Tier-1 precedent in
    `gpu.routes.ts` / `drift.routes.ts`: §6 gates scale and governance, not monitoring depth, and compliance reads the same
    hosts the install can already SSH into.
  - **Web UI**: sidebar → Compliance (per-policy score and coverage, results with per-host evidence, open violations, policy
    editor), plus the same verdicts and a per-host scan on the server page.
  - Tables `compliance_policy` / `compliance_check_result` / `compliance_violation`, migration
    `20261218120000_t2b_compliance_policies`. 86 tests.

- **Out-of-band management: IPMI and Redfish (T2-2).** The one thing SSH cannot do: reach a
  machine whose operating system is down, and act on it from outside. New `BmcCredential`
  table plus nullable `Server.bmcAddress`; migration `20261218140000_t2_bmc_out_of_band`.
  - **Two providers.** **IPMI** over `lanplus` (UDP 623) by spawning `ipmitool` with an argv
    array — never a shell, never a composed command line. **Redfish** over HTTPS with no new
    dependency, talking to only five endpoints (service root, Systems collection, one System,
    its Thermal and its LogService). iLO/iDRAC/XClarity/Redfish-generic are the same code path.
  - **`ipmitool` is deliberately not installed in the image.** Left unset, `BMC_IPMITOOL_PATH`
    yields a clean `IPMITOOL_MISSING` result rather than a crash; operators who want IPMI add
    `apk add --no-cache ipmitool` to the API image themselves and point the variable at it.
    Documented as a suggestion — the shipped Dockerfile is unchanged.
  - **Its own outbound rule, allowlist-only.** `BMC_OUTBOUND_ALLOWLIST` defaults to **empty**,
    so a stock install contacts no BMC at all. There is no `..._ALLOW_PRIVATE` sibling, unlike
    alerting and inference, because a BMC address is per-server and writable by `bmc.control`:
    a blanket private-range switch would turn that permission into an internal-network scanner.
    A blocked target is a **200 with `reachable: false`** and a reason naming the variable
    (audited separately as `bmc.target_blocked`), never an error page and never a retry.
  - **TLS verified by default.** `BMC_TLS_INSECURE_DEFAULT=false`; per-credential
    `tlsMode: "insecure"` exists for BMCs that cannot install a CA, and both it and the fleet
    flag write an audit row. The Redfish self-signed-certificate caveat and the fix order
    (BMC CA → container trust store → per-credential opt-in → fleet flag) are in CONFIGURATION.
  - **Four-eyes power gate.** `bmc.control` alone authorises `power on` only. `off`, `cycle` and
    `reset` additionally consume an `AccessRequest` of type `bmc_power_off` / `_cycle` / `_reset`
    for that server that a **different** admin approved, consumed before a single packet leaves
    (expiry moved to now — one approval, one action). Self-approval is refused at grant time and
    again at consume time. `bmc.power_denied` is written for every refusal.
  - **Secrets are write-only, with no reveal path.** Encrypted through the existing vault
    (`v2`, or the `APP_ENCRYPTION_KEY` `v3` envelope when the vault is locked); the credential
    DTO carries `hasPassword`. There is **no endpoint that can return a stored BMC password**,
    which removes the whole reveal-abuse class these features otherwise need rate limits for.
    IPMI usernames are constrained at write time so the executor never has to quote or sanitise
    an argv element.
  - **API**: `GET|PATCH /api/v1/servers/:id/bmc` (stored wiring; the ordinary
    `PATCH /servers/:id` cannot write `bmcAddress` — attaching a BMC is `bmc.manage`),
    `GET .../bmc/status`, `GET .../bmc/sel`, `POST .../bmc/power` (6/min/user),
    `GET|POST /api/v1/bmc-credentials`, `PATCH|DELETE /api/v1/bmc-credentials/:id`,
    plus `GET .../bmc/sel` capped at 200. New permissions `bmc.read` / `bmc.control` /
    `bmc.manage`; no license gate.
  - **Web UI**: an **Out-of-band** tab on the server page (wiring, chassis status, sensor
    sanity, SEL, power buttons) and **Settings → BMC Credentials**. Unknown is rendered as
    *unknown*, never collapsed to "off"; unreachable results render as content with the setting
    that fixes them; destructive actions get their specific consequence in the confirm dialog.
    Probes are click-only, matching the 30/min/user server limit — management processors drop
    sessions under polling.
  - **148 tests across 3 files**, incl. recorded firmware transcripts replayed through a real
    child process, a real local HTTPS BMC with an openssl-minted certificate for the TLS
    posture, and end-to-end four-eyes/RBAC/secrecy coverage of the routes.
  - Fixed while testing: Redfish sensors were classified from `PhysicalContext` (a *location*
    enum), so **every** Redfish sensor landed in `other` and the power-supply check was blind;
    `PSU2 Voltage, cr, No Reading` on IPMI classified as `voltage` rather than `power`, hiding a
    dead PSU; the `sdr elist` header line parsed as a sensor; and an IPMI username beginning
    with `-` was savable although the executor refuses it at spawn.
- **DCIM-lite: rack U-positions and elevation view (T2-12).** Answers "where is it mounted" and nothing more —
  power, weight, cabling and IPAM stay out on purpose (roadmap §7: no NetBox competition).
  - **`Rack` model** under `Location`: name (unique per location), optional short code, height in U (default 42,
    4–60), optional depth and notes. Migration `20261218000000_dcim_lite_racks`.
  - **Server placement**: nullable `rackId`, `rackUnitStart` (1-based bottom U), `rackSize` (U, default 1) and
    `rackFace` (`front` | `back` | `both`, default `front`). A server without a placement is the unchanged normal
    case. The API rejects placements that do not fit the rack, cross locations, or overlap another device on the
    same face (front and back never collide; `both` collides with either) — with clear messages naming the offender.
  - **`GET /api/v1/racks/:id/elevation`** — read-only U map top-down, per face, with free units and the longest
    contiguous free run.
  - **Web UI**: rack list page with capacity bars ("24/42U used, longest contiguous free run 6U"), a front/back
    elevation view (device blocks sized by U, status-coloured, click through to the server), and placement fields in
    the existing server form with a location-filtered rack picker.
  - **Import/export** now carry `RACK`, `RACK_UNIT_START`, `RACK_SIZE_U`, `RACK_FACE`; dry-run reports collisions
    and unknown rack names per row. Unknown racks are an error, never an auto-create.
  - **New permission family `rack`** (`read`/`create`/`update`/`delete`), mirroring `server`: viewer reads, editor
    creates and updates, admin deletes. Placement edits ride on `server.update`. Every mutation audits, and
    placement changes get a dedicated `server.placement_update` audit row with old → new.
  - **Not license-gated**, deliberately: §6 gating scales volume and governance, not inventory depth — and racks
    are the thing the product is named after.
- **T2-6: Webhooks, both directions.** A generic outbound event bus and an inbound
  ingest surface, one admin screen, one secret convention, five new tables.
  - **Outbound event bus, fed from the single alert-emission point.** Every event the
    alerting pipeline already produces (`server_down` … `escalation`, `test`) is fanned
    out to registered endpoints through their own outbox — the alert dispatcher's
    claiming protocol, lease arithmetic, backoff table (0/30s/2m/10m/30m/2h ±20%) and
    token bucket, on a separate loop and prune lock, so a broken receiver can never
    stall alert delivery or vice versa. Events older than `WEBHOOK_MAX_EVENT_AGE_MS`
    are `expired`, not delivered hours late. Delivery is **suppressed** (recorded as
    such, not silently dropped) when a maintenance window covered the target — decided
    once at emission, never re-evaluated at send; resolves are never suppressed and
    `escalation` bypasses suppression, exactly as in the alert pipeline since v1.3.0.
    Quiet hours per endpoint *defer*, like alert channels.
  - **The URL is the dangerous part, and it is treated that way.** Endpoint URLs are
    validated and sent exclusively through `lib/outbound-http.ts` (every resolved
    address checked, socket pinned to the checked answer, link-local and metadata
    ranges always refused, redirects never followed, response capped), under the same
    `ALERT_OUTBOUND_*` policy as alert webhooks — not the inference probe policy. URLs
    and HMAC secrets are AES-GCM sealed at rest; reads return a masked `urlHint` and
    two booleans, and nothing else — `SELECT *` leaks nothing readable either.
  - **Inbound ingest for systems that cannot SSH anywhere.** An anonymous POST to
    `/api/v1/events/ingest/:token` records the payload (bounded, sanitized, retained
    per `WEBHOOK_INBOUND_RETENTION_DAYS`/`WEBHOOK_INBOUND_KEEP`), can append an admin-written note and
    admin-chosen tags to the server matched through an admin-named payload path, and can
    dispatch exactly one admin-chosen runbook with parameters fed from admin-named
    payload paths. `POST` bodies are capped twice (declared `Content-Length` and actual
    bytes), rate-limited per source token **and** per peer across all tokens, deduped by
    an admin-named path or `X-RackMap-Event-Id`, and HMAC-verified over the **raw** body
    against a bounded clock window. Every behaviour above is pinned by 72 tests.
  - **The runbook invariant, in four layers.** (1) The runbook must carry
    `webhookDispatchable`, settable only via `PUT /runbooks/:id/webhook-dispatchable`
    under `runbook:update` (admin — the same person who can author the script); the
    source's own config grants nothing. (2) The mark is re-read on every request —
    unmarking is an immediate kill switch. (3) A payload can only supply *values* for
    paths the admin named; it cannot name a runbook, server or action, and a parameter
    that fails the runbook's own validation blocks the dispatch. (4) Dispatch goes
    through the *existing* `requestUnattendedRun` path with `requestedById: null`, so
    `requireApproval` and `runAs: "root"` land in the approval queue and self-approval
    is structurally impossible — no approval rule can be configured away from the
    webhook side at all. Refusals record a `runbook_blocked` attempt and a `security`
    audit row while still answering 200, so senders stop retrying a refusal.
  - **Honest trust model, in the docs and the code headers.** The ingest token is a
    bearer secret. An HMAC signature proves only knowledge of the signing secret — not
    identity — and the replay defence is exactly `WEBHOOK_INBOUND_MAX_SKEW_SECONDS`
    (default 300 s) with **no nonce cache**; dedupe is best-effort damage-limiting, not
    replay protection. README and `docs/CONFIGURATION.md` say this in these words
    rather than claiming "replay-proof signatures".
  - **Admin UI** (`/webhooks`, sidebar entry gated on `webhook.read`): endpoints and
    sources with enable switches, create/edit dialogs, per-endpoint quiet hours,
    send-test, subscription/filter editing, recent-delivery and inbound logs with
    sanitized response bodies and per-action attempt detail, and rotate/reveal flows
    that follow the existing show-once token pattern. Editing an endpoint never fakes a
    prefill of the sealed URL/secret; wiring a source to a runbook states the runbook's
    current dispatchable truth and can set the mark only for callers who hold
    `runbook:update`.
  - **RBAC:** new `webhook` permission family — viewer nothing; editor `read`
    (masked) only; admin `read`+`manage`+`delete`+`rotateToken`. Per-route guards are
    pinned by 74 tests, including the anonymous ingest route never answering 401/403
    even when the sender sends its own `Authorization`/`X-Api-Key` headers (the reason
    it mounts *before* API-key auth).
  - 15 new `WEBHOOK_*` environment variables, all documented with bounds in
    `docs/CONFIGURATION.md`.
- **T3-B: off-volume backups to S3-compatible object storage.** Every
  `rackmap-*.dump` is copied to a bucket after the nightly dump, so a dead disk no
  longer takes the database and its backups together. **No new dependency**: the
  client is RackMap's own AWS Signature Version 4 signer plus the existing outbound
  guard, so AWS S3, MinIO, R2, Wasabi, B2 and Ceph RGW are all just configuration.
  - **`ObjectStoreConfig` / `BackupObjectCopy`** (migration
    `20261218160000_t3_s3_object_storage`). One singleton destination row (endpoint,
    region, bucket, path-style, prefix, access key id, storage class, SSE, retention
    days, last-test outcome) with the secret sealed like a BMC credential; and one
    row per upload attempt (`uploaded` → `verified`/`failed`/`blocked`), so the
    history of what left the box survives a re-configured destination.
  - **SigV4 verified against the published vectors**, not against itself
    (`lib/aws-sigv4.ts`, 25 tests, fixed clock). From the AWS credential test suite
    (the vectors every SDK is checked against): `get-vanilla`,
    `get-header-key-duplicate`, `get-header-value-trim`, `get-unreserved`,
    `get-vanilla-query-order-key-case`, `get-vanilla-empty-query-key`, `post-vanilla`
    and `post-x-www-form-urlencoded-parameters`, each asserting the `.creq` bytes,
    the `.sts` bytes AND the signature hex, plus the key-derivation chain step by
    step on a path that does not go through `signRequest()`. From the S3 API
    reference's walkthroughs (`service=s3`, signed `x-amz-content-sha256`): the GET
    Object, PUT Object and GET Bucket Lifecycle examples — honestly, only their
    canonical request and StringToSign, because those examples do not publish a
    secret key (asserting their signature hexes would mean guessing one, and a test
    that guessed the key and "matched" would be tautological); the signature-
    verifying fake S3 server closes that loop end to end instead. Honest gaps stated
    in the test file: the published suite has no `get-header-value-multiline` and no
    `put-binary-data` vector, so folding is asserted against the written spec and
    binary payload hashing is exercised end-to-end rather than against a vector.
  - **An object is a copy only when it has been verified.** After a `PUT` is
    accepted, a fresh `HEAD` must agree on the byte size (and on the ETag when the
    store supplied one) before the row becomes `verified` and before anything claims
    the dump is off-volume. Proven against a fake bucket that stores the body and
    then lies in `HEAD` (`missingOnHead`, `headReportsBytes`): a lying store never
    produces a `verified` row. The verify step also records the STORED key, not the
    caller-relative one the seam returns — caught by test, since a relative key
    makes the row's restore pointer point at an object that does not exist.
  - **`ObjectStore` seam** (`lib/object-store.ts` + `services/object-store/{fs-store,s3}.ts`):
    `put/head/get/list/remove/Stat` with the prefix containment enforced in ONE
    place, strictly encoded keys and query strings (the canonical query signed and
    the raw query sent are the same string by construction, because a `URL` +
    `searchParams` round trip re-encodes `%` and `+` differently from SigV4),
    multipart above `OBJECTSTORE_MULTIPART_MIN_MB` with `AbortMultipartUpload` on
    any failure, and error kinds translated (`NotFound`/`Denied`/`Unavailable`/
    `Blocked`/`Prefix`) instead of string-matched. A filesystem implementation
    mirrors it, tested for parity with what `backup.service.ts` writes to disk today.
  - **The fake S3 server in the tests verifies signatures** (`tests/fake-s3-server.ts`,
    re-deriving SigV4 server-side, rejecting a body whose `x-amz-content-sha256`
    disagrees) and has knobs for the failure shapes that matter: redirects to a sink
    host (proving the `Authorization` header never follows a 307), a wrong secret, a
    read-only key, a lying `HEAD`, `ListObjectsV2` that ignores the requested prefix
    (the client re-checks containment itself and refuses), paged listings, and
    multipart part/complete failures.
  - **Retention cannot wipe a bucket.** An empty prefix, `/`, `.`, `..`, any `..`
    segment, a wildcard or a prefix containing whitespace is refused before a single
    list call, per-run delete cap (default 50) with an honest "only 2 of 5" note, a
    1-day age floor, objects without `Last-Modified` never deleted, dry run by
    DEFAULT, real deletes needing `objectStore:prune`, and exactly one audit row per
    run either way. Pinned by a table of 7 hostile prefixes plus one ugly-but-legal
    prefix that must stay scoped to itself.
  - **Its own outbound policy** (`objectstore` rule in `lib/outbound-http.ts`):
    `OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE` / `_ALLOW_HTTP` / `_ALLOWLIST`, deliberately
    not shared with webhooks or BMC probes, so running MinIO on a LAN does not widen
    what an alert webhook may reach. Link-local and cloud-metadata addresses stay
    refused regardless, TLS is always verified (there is no insecure opt-in for this
    rule), redirects are never followed, and responses are read into STRICT buffers —
    a truncated `ListObjectsV2` page would make a retention run believe objects were
    already deleted.
  - **Honest limits, stated in the docs rather than discovered on restore day:** no
    client-side encryption (SSE is a header the endpoint may honour; `http://` shows
    a plaintext warning in the UI, and `https` is required unless opted in); uploads
    and downloads are buffered, so `OBJECTSTORE_MAX_UPLOAD_MB`/`_MAX_DOWNLOAD_MB`
    refuse an oversized dump instead of OOM-killing the API; database dumps only are
    shipped (recorded sessions and report artifacts deliberately are not); no
    presigned URLs, no `UNSIGNED-PAYLOAD`, no reveal endpoint for the secret; and
    nothing deletes remotely on a schedule.
  - **`apps/api/scripts/fetch-object.ts`** — the restore recipe's fetch step, in the
    repo and typechecked, usable with no SDK and **no running API** (on restore day
    the API is the thing that is missing). `docs/deployment.md` prints it verbatim and
    a test asserts the two cannot drift.
  - **Admin UI** (Settings → Object Storage, gated on `objectStore.read` so editors
    can diagnose a nightly failure): destination form with a write-only secret (blank
    = unchanged), enable switch, connection-test result showing writability, TLS and
    latency as data, the verified/failed/unverified counters, a bucket listing with
    per-object size agreement, "Ship now", the copy-record table, and retention with
    dry run first and real deletes behind a confirmation. No reveal control anywhere,
    because the API has no endpoint that could answer one.
  - **RBAC:** new `objectStore` family — viewer nothing; editor `read`+`test`; admin
    `read`+`test`+`manage`+`prune`. Repointing the destination is admin-only because
    it is a one-click way to copy every future dump into an attacker's bucket. The
    four keys were also missing from `buildPermissionMap`, which is what `/api/v1/me`
    returns as `can`.
  - 9 new `OBJECTSTORE_*` environment variables, documented with bounds and
    reasoning in `docs/CONFIGURATION.md`; `docs/{deployment,api,rbac}.md` updated.

- **T4-AUTH: enterprise authentication — passkeys, OIDC SSO, JIT, group mapping, SCIM,
  enforced MFA.** The single-admin login becomes a login an organisation can govern,
  with **no new runtime dependency**: the WebAuthn ceremony, the OIDC relying party, the
  SCIM server and the licence gate are written on `node:crypto`, `fetch` and the pieces
  Better Auth 1.7.30 already ships (`oneTimeToken`, `twoFactor` with recovery codes,
  `multiSession`). better-auth 1.7.30 ships **no** passkey, SAML or SCIM plugin, which is
  why these are in-tree rather than a plugin list.
  - **`AuthPolicy` / `IdpConnection` / `IdpGroupMapping` / `AuthPendingUser` /
    `Passkey` / `PasskeyChallenge` / `SsoFlow` / `ScimToken`** (migration
    `20261221000000_t4_enterprise_auth`). One policy row, seeded from `AUTH_*` env and
    edited afterwards in the UI; the row reports `locked` so the page disables any input
    an env-imposed floor pins.
  - **Passkeys, free on every tier** (`lib/webauthn.ts`, `/api/v1/passkeys/*`). WebAuthn
    Level 3 by hand: minimal CBOR decoder, attestation-object handling, authenticator-data
    parser, ES256/RS256 verification, `rpId`/origin checks derived from the request (or
    `AUTH_WEBAUTHN_RP_ID`). A credential's signature counter is stored, so a *decreasing*
    counter raises `security.sign_count_anomaly` — the clone signal — without blocking the
    sign-in, because bricking someone's only key on a pass-manager counter bug is the
    worse failure. Sign-in ends in a **one-time token** (hashed at rest, 60 s, one shot,
    redeemed at `/api/auth/one-time-token/verify`) carried in a **URL fragment**, since a
    fragment never reaches a `Referer:` header or a server log. Deliberate limits are
    documented, not hidden: no attestation trust roots / AAGUID allow-list, `fido-u2f` and
    `EdDSA` recognised on the wire but refused rather than "verified" by a path that does
    not verify them.
  - **OIDC SSO** (`services/idp.service.ts`, `/api/v1/public/sso/*`). Discovery, **PKCE
    `S256`**, `state`, `nonce`, JWKS fetch with a cache, `id_token` verification (RS256 +
    ES256), and a one-shot 10-minute `SsoFlow` row for the redirect. Any failure leaves the
    API on `${WEB_ORIGIN}/login#ssoError=…` — the API never renders an HTML error page. The
    client secret is **sealed into the vault envelope** (AAD bound to the connection) and no
    endpoint can return it: DTOs carry `hasSecret`, and rotation is write-only, so
    `authConfig.read` is not credential theft. IdP traffic gets its **own outbound rule**
    (`idp`) — private/link-local and plain `http://` issuers refused unless explicitly
    allowed, because an admin-typed issuer reaching `169.254.169.254` is the SSRF shape that
    drains cloud credentials.
  - **JIT provisioning + approval queue, group → role mapping, enforced SSO.** Unknown SSO
    subject ⇒ account at `jitDefaultRole` (default `viewer`), optionally pre-disabled and
    waiting in Approvals. Mapping matches exactly or by `prefix:*` subtree, highest
    `precedence` wins with ties resolving to the more restrictive role, `admin` requires
    `allowSuperAdmin` on the matched rule, and **mapping on with no match falls back to the
    JIT default** — which is what makes leaving an IdP group demote you. A `mappings/preview`
    endpoint runs a draft rule set against pasted claims, so nobody tests governance by
    logging in as themselves. Enforced SSO refuses passwords in a *before*-hook, so the
    password is never compared, with one identical message for unknown and governed
    addresses (no existence oracle), and it leaves exactly two doors: **accounts that own a
    passkey** — a WebAuthn assertion is a phishing-resistant proof whose origin check lives
    inside the signature, and it does not need the IdP to be reachable, which is the shape
    Entra and Google document for enforced-SSO rollouts — and **`AUTH_BREAK_GLASS_USER`**,
    read fresh per sign-in so a dead IdP is recovered by editing the environment and
    restarting, with no database access required.
  - **SCIM 2.0 server at `/scim/v2`** (`modules/enterprise-auth/scim.routes.ts`,
    `services/scim.service.ts`): discovery documents, `Users` CRUD with filters and
    `startIndex`/`count` pagination, `PATCH` add/replace/remove, `204`-idempotent delete
    (soft ban, never a hard delete), and **read-only derived `Groups`** (`role:admin` /
    `role:editor` / `role:viewer`) — a role-changing `PATCH` is refused with `403` rather
    than accepted and ignored. Gate order is policy-then-token, so with SCIM off a garbage
    token gets `403`, never `401`: no oracle. Okta's full-sync `PUT` without `active`
    preserves an existing SCIM ban instead of quietly re-enabling someone, and the
    break-glass account cannot be deprovisioned over SCIM at all. Bearer tokens are
    reveal-once, SHA-256 at rest, instantly revocable, and are the **audit actor**
    (`scim:okta-prod`) rather than a phantom user.
  - **MFA enforcement with grace.** `mfaRequired` stamps `mfaDeadlineAt` at sign-in
    (anchored on the policy-enable date, not on each login, so grace cannot be refreshed by
    logging out and back in) and the Security page shows the countdown. Past the deadline the
    hook deletes the session the sign-in just created and calls better-auth's own
    `deleteSessionCookie` so the `403` cannot smuggle a live cookie onto the wire. People who
    already had 2FA are untouched; recovery codes stay better-auth's.
  - **UI**: new **Admin → Authentication** page (Policy / Identity providers with a
    per-connection mapping dialog and live-claims preview / Approvals / SCIM tokens with
    reveal-once), passkey management and the MFA banner on **Settings → Security**, and SSO
    buttons + a passkey sign-in button on the login page, all driven by the public config.
  - **RBAC:** new `authConfig` family, **admin-only on both halves** — it is the
    privilege-escalation primitive (an IdP connection with `admin` group mapping is a
    self-service admin maker), so neither editor nor viewer holds it. All 23 new audit
    actions are `security`-category and audited, including every policy diff.
  - **Licence gate is a second axis**, not a 13th `LicenseFeature`: `AuthFeature` in
    `packages/shared/src/schemas/auth.ts` (`free` = passkeys;
    `pro` = +`sso_oidc`, `jit_provisioning`; `enterprise` = +`sso_enforced`,
    `group_mapping`, `scim`, `mfa_enforced`), resolved table-driven like
    `license.service.ts`. Gated **writes** fail closed with an upgrade sentence; every
    **read** keeps working, so a lapsed licence never disables auth or blocks debugging it,
    and `passkeys` never reaches a gate.
  - 17 new `AUTH_*` environment variables, documented with bounds and reasoning in
    `docs/CONFIGURATION.md`; new **`docs/auth.md`** (per-IdP recipes for Keycloak, Entra ID,
    Google Workspace and Okta, the redirect URI, SCIM curl examples, the break-glass
    runbook, and the SAML omission stated as an omission), plus `docs/{features,rbac,open-core}.md`.
  - **SAML is not implemented and says so.** No plugin ships, and hand-rolled XML
    signature canonicalisation is the historical CVE factory; an OIDC↔SAML broker
    registered as a connection covers the same admin jobs. See `docs/auth.md`.

### Changed
- **Network Traffic panel rebuilt to match the CPU and Memory panels.** The Live Metrics
  net card was a flat list of every interface with raw RX/TX numbers — unusable on a box
  with a dozen veth/bridge interfaces. It now follows the same rhythm as the CPU/Memory
  panels: one summary line (fleet-wide ↓/↑ rate + `busy/total active`), the top-8 busiest
  interfaces as ranked bars (green RX, blue TX, red/amber threshold colours), and a
  collapsible "Show all (…)" disclosure for the rest. The same component
  (`components/server-metrics/network-panel.tsx`) is used by the server page and the
  server detail modal, replacing two divergent copies.
  - **New data: negotiated link speed.** The probe now also reads
    `/sys/class/net/[iface]/speed`, and `NetInfo` carries `speedMbps` plus cumulative
    `rxBytesTotal`/`txBytesTotal`. With a speed the bar is a true percentage of the wire
    (a 300 Mb/s burst on a 1 Gb/s link looks like 300 Mb/s, not like full utilisation);
    interfaces without a reported speed (virtual, `lo`, drivers returning `-1`) scale
    against the busiest interface and are marked with a dotted indicator and tooltip.
- **Containers removed from the sidebar.** The page (`/containers`) and the per-server
  Containers tab are unchanged — the top-level nav entry duplicated the server page,
  which already shows containers per host.
- **Documentation restructured.** `README.md` was 1737 lines and led with prose; it is now
  ~280 lines and leads with **Quick Start**. Everything moved out verbatim (nothing retyped)
  into `docs/why-rackmap.md`, `docs/features.md`, `docs/api.md`, `docs/deployment.md`,
  `docs/rbac.md`, `docs/encryption.md`, `docs/webhooks.md`, `docs/architecture.md`,
  `docs/integrations.md` and `docs/licensing.md`, indexed from a new Documentation table.
  Dropped rather than moved: the release-note narratives (they live in this file) and the
  README copy of the environment-variable tables — `docs/CONFIGURATION.md` is now the single
  reference, and the README keeps only the five a first run needs. Two prose blocks that
  existed nowhere else (SSH dual-mode authentication, and the host-key
  `sharedWithOtherEndpoints` note) were ported into `docs/CONFIGURATION.md` before their
  originals were removed. Inbound anchors in `USER_GUIDE.md`, `docs/SECURITY.md` and
  `docs/open-core.md`, plus the stale "update the README tables" instructions in
  `CONTRIBUTING.md`, were retargeted; every relative link and `#anchor` in all 21 markdown
  files is machine-verified.
- **Stale capability claims corrected.** `docs/why-rackmap.md` still said there were no rack
  U positions, no elevations, no container inventory, no public status pages, no maintenance
  windows, no session recording and no command filtering, and no way to reach a dead host —
  all of which shipped since that text was written. `docs/SECURITY.md` likewise listed
  recording, filtering and suppression windows as open work items. What genuinely remains
  absent is still stated plainly, and the short-lived-credential objection is now described as
  partly answered rather than unanswered.

### Fixed
- **The inbound ingest route could never match any request.** `new Hono().post("/{regex}")`
  is not a parameter — Hono substitutes a regex only for a *named* param — so the route
  silently answered 404 for every token and the entire inbound surface was dead code.
  Now `/:token{regex}`, matching the heartbeat-ping convention; reverting the fix fails
  69 of the inbound tests.
- **Webhook notes were silently dropped on long remarks.** The note-append bounded the
  combined remark with a head-keeping truncate while the constant and comment both
  promise the tail is kept, so on remarks over 2000 chars the just-written note vanished
  while the attempt reported success. Now truncated tail-keeping (`keepTail`).
- **A NUL byte in a receiver's response body could poison the delivery log.** Response
  bodies are now stripped of NULs before sanitization/storage (caught by the outbound
  suite).

### Tests
- **Enterprise auth (T4-AUTH).** 122 new tests in five suites, all against the real
  database and the real crypto, with **no outbound network at all**: an in-process fake
  OIDC IdP (`http.createServer` + a generated RS256 keypair and JWKS) drives the whole
  SSO flow including expired/wrong-issuer/wrong-nonce/wrong-audience tokens, and an
  in-test fake WebAuthn authenticator (hand-written CBOR encoder, authenticator-data
  builder, real ES256 signatures) registers and asserts credentials. Suites: policy and
  licence gates (22), SSO end-to-end (17), passkeys (36), SCIM (30), enforced SSO + MFA
  deadline (17). Writing them found **two real production bugs**, both in crypto calls:
  `node:crypto`'s `verify(algorithm, data, key, signature)` was being invoked with the
  signature and key swapped (so a correct SSO/passkey signature could never verify —
  fixed in `idp.service.ts` and `lib/webauthn.ts`), and `parseAuthData` sliced the
  `rpIdHash` as 16 bytes where SHA-256 is 32 (fixed). Both are pinned by tests that fail
  on the old line.
- 179 new tests (33 outbound event bus, 74 per-route guards and secret redaction,
  72 inbound ingest). Full API suite: **2239 passed / 85 files** (from a 2060/82 baseline).
  Every production fix above is mutation-checked: removing the behaviour fails the tests.
- **Container / workload inventory (T2-13).** A read-only agentless probe asks each host's own
  container runtime what it is running and stores the answer as a per-server snapshot plus a
  bounded change log (container added / removed / restarted).
  - **The probe** is one fixed script (nothing interpolated) run over the existing SSH exec path:
    `docker version`/`docker ps --no-trunc --all --format …` plus a batched
    `docker inspect --format …` (≤1500 ids, 4-field projection), the same pair for `podman`, and
    `crictl ps --all -o json` only where crictl is trivially present. Each tool call runs under a
    timeout wrapper; every payload section is base64-encoded and byte-capped (4 MiB transcript).
    Compose projects come from runtime labels (`com.docker.compose.*`) — never by reading files
    off the host. Kubernetes orchestration is deliberately out of scope (§7 non-goal: no K8s
    operator); a K8s node is inventoried as its CRI runtime reports it.
  - **Honest zeros.** "No containers" is only claimed when a runtime actually answered the list
    command. Otherwise the scan stores a reason — `no_runtime_found`, `daemon_unreachable`,
    `permission_denied` (the detail names the docker group), `output_truncated`, `probe_failed` —
    and the UI quotes the tool's own words. A failed host keeps its last-good inventory.
  - **Storage** follows the `ServerPatchStatus` pattern: current state per server, delete-and-
    replace inside one transaction only when the scan actually learned something, a global
    5 000-row change log, and hard row caps on parse, store, mounts and ports. No new time
    series — the product's stored-series position (GPU only) is unchanged.
  - **API**: `GET /api/v1/servers/:id/containers[/changes]`, `POST /api/v1/servers/:id/containers/scan`
    (audited), `GET /api/v1/containers` (filter by server/image/state/runtime/restarts/project),
    `GET /api/v1/containers/{summary,changes}`, `POST /api/v1/containers/scan`. New permission
    family `container` (`read` for all roles, `manage` editor+); every scan is audited.
    Ungated by license — none of the 12 feature flags honestly covers it and the product gates on
    scale/governance, not feature depth (reasoning in the collect-service header).
  - **Web UI**: a Containers tab per server and a fleet `/containers` page with search, restart
    warnings per row and as a tile, health and runtime filters, and empty/error states that quote
    the probe's reason.
  - **Scheduler**: opt-in periodic sweep (`CONTAINER_SCAN_ENABLED`, default **off**; interval
    `CONTAINER_SCAN_INTERVAL_MS` default 6 h, `CONTAINER_SCAN_CONCURRENCY` default 5) behind the
    usual job lock. Inventories change on deploys, not on clocks; manual discovery answers when
    asked without a standing SSH sweep of every host.
- **Log viewer fixes.** The keyword search is now literal on both engines (it was passed to
  `journalctl -g` as a raw PCRE and to `grep -i` as raw BRE, so a search for `Failed password (`
  failed remotely and rendered as "no matching entries" — evidence quietly vanishing from a
  forensic tool); the Query button no longer fires a second query with the previous filters;
  journalctl-only inputs (Priority, Since) are disabled for other sources instead of silently
  ignored; and the console header no longer claims "N matching filters" when N is just the
  length of the `-n`-capped tail.

### Tests
- 56 new tests: probe parsers against 20 handwritten transcripts (docker with/without
  containers, missing binaries, permission denied, rootless podman, crictl, malformed rows,
  truncation, 320-/2060-row caps), change-diff semantics, RBAC guards on all five endpoints, and
  log keyword escaping.
- **Forecasts: disk-full projection and load baseline from history you already
  store (Tier 2, `feat/t2-forecast`).** A per-mount **days-until-full** projection
  (weighted least-squares slope over the retained samples, MAD-based outlier
  rejection, a confidence band) and a **14-day per-core load baseline** with
  abnormal-load flags. Plain maths — slope plus MAD, no ML and **no new
  dependencies**.
  - **It stores the history it needs, which did not exist.** An audit found a
    default install kept *zero* disk and *zero* load history: `StatusCheck` is
    status+latency only (30 days ∧ 10 000 rows total), the GPU/inference samples
    are 14 days of GPU data, and the `df`/loadavg readings the metrics alert sweep
    already pays an SSH round-trip for were parsed, thresholded and thrown away.
    `DiskMetricSample` and `LoadMetricSample` now keep those readings,
    piggybacking on that same sweep (**zero extra SSH**), thinned to one row per
    `FORECAST_SAMPLE_INTERVAL_MS` and pruned at `FORECAST_SAMPLE_RETENTION_DAYS=14`.
  - **The horizons exposed are the ones the retention supports, and the UI says
    which they are.** Disk projections are honest to ~14 days of observed history
    and the load baseline is 14 days; `GET /api/v1/forecasts` returns the
    configured retention *and* the oldest sample that actually exists, and the
    Forecasts page prints both. A projection built on less than
    `FORECAST_MIN_HISTORY_DAYS` carries a `limitation` sentence naming the span it
    has, because a forecast over 7 days of data is not a 90-day forecast.
    `insufficient_data` names the minimum it needs verbatim — e.g. *"needs ≥14
    days of history for a 365-day outlook; this host has 4.2 and this install
    retains 14"*.
  - **No number is invented when the data does not support one.** Distinct
    outcomes `projection` / `flat` / `not_filling` / `uncertain` /
    `insufficient_data`, so a cleaned volume and an unmonitored one do not both
    look like "no risk". `uncertain` covers a slope whose band is too wide to act
    on and a recent regime that disagrees with the whole-window fit (a disk that
    grew for 12 days and then was cleaned projects nothing absurd). Outlier
    rejection is MAD-of-residuals with a centred median and a zero-MAD fallback, so
    a 30-point spike cannot halve a projection on an otherwise-exact line.
  - **Load baseline is typical-vs-current, not seasonality-aware, and says so.**
    Robust z-score against the retained window with a spread floor; the UI states
    the nightly-build-host limitation instead of letting the flag look smarter than
    it is.
  - `forecast_risk` joins the existing alert pipeline via `emitAlert` with a
    per-mount dedup key — it fires once, routes through your configured channels,
    **is suppressed inside a maintenance window** like any other alert, and
    auto-resolves when the projection moves out of range. It is added to the
    shared `AlertEventType` union, the channel filter UI's groups, and is
    deliberately *not* a PagerDuty default.
  - New endpoints `GET /api/v1/forecasts` and `GET /api/v1/forecasts/:serverId`
    (`forecast.read`) plus `POST /api/v1/forecasts/:serverId/recalculate`
    (`forecast:manage`, audited as `forecast.recalculate` — it performs an
    on-demand SSH round-trip). New **`forecast:read` / `forecast:manage`**
    permissions; viewers read, editors and admins manage.
  - Web UI: a permission-gated **Forecasts** page sorted by urgency with a
    measured-vs-configured retention header, a named-cause banner when
    `METRICS_ALERT_ENABLED=false` stopped the series growing, and a per-host
    **Forecasts** tab with "Sample and recompute now".
  - **Free tier, no licence flag** — Tier 1 precedent (like GPU fleet mode and the
    v1.2 additions): reading data the product already collects is a single-admin
    operation with no scale or governance dimension, so gating it would meter the
    core value. 88 new tests (45 pure-maths on hand-built synthetic series,
    17 sampler/retention, 14 alerting and window-suppression, 12 route RBAC), and
    the analytics and alerting behaviours were verified by mutation testing. Suite:
    2148 tests / 86 files (baseline 2060 / 82).

## [1.3.0] — 2026-12-17

### Added
- **Launch kit: license detection, funding, and the trust documentation.** No behaviour change;
  every item below is licensing, repository surface, or documentation.
  - **`LICENSE` restored to the canonical GNU text.** See the Fixed entry — this is the one with
    consequences.
  - **[`.github/FUNDING.yml`](.github/FUNDING.yml)** — a sponsor button configuration with every
    provider entry deliberately commented out, so nothing advertises an account that does not
    exist yet. A maintainer uncomments the platforms they actually create; the file explains that
    rule and the fact that sponsorship grants no licence entitlement.
  - **[`docs/SECURITY.md`](docs/SECURITY.md)** — the security/trust page: a version support
    table with concrete response-time targets and an explicit list of what is *not* promised; a
    no-telemetry claim backed by the complete outbound HTTP surface of the API (four calls, all
    inert without `LICENCIA_URL`, no periodic ping); a **field-by-field statement of what licence
    activation sends**, including the two places where reality does not meet the standard we set
    for it; the offline / air-gap Ed25519 lease-token path with its rough edges; a threat model by
    asset and adversary; and an honest list of unclosed security work items.
  - **[`docs/open-core.md`](docs/open-core.md)** — a **proposal, changing nothing**, that argues
    for a physically separate `ee/` tree (Docmost's pattern) and for re-cutting the tiers so
    Community means unlimited hosts with every single-admin operation while paid means scale,
    governance, air-gap and support. It enumerates all 12 feature flags in
    `apps/api/src/services/license.service.ts`, states today's placement and the recommended one
    for each, with reasoning, and records the revenue risk of the recommendation. `license.service.ts`
    is untouched; the maintainer decides.
  - **README launch kit** — a clearly-marked placeholder slot for the hero GIF (no image line, and
    therefore no broken link, until the demo exists), a **comparison table** against Cockpit,
    Uptime Kuma, NetBox, JumpServer, Lansweeper, Pulseway and Vuls that states what each of them
    wins on, a **"What RackMap is not"** list, and a **"Why SSH, and no agent"** section answering
    the three questions a technical launch thread always asks: why no agent, how the envelope
    encryption works, and what the licence ping sends.
  - `docs/SECURITY.md` and `docs/open-core.md` are linked from the README documentation table;
    `SECURITY.md` at the root now cross-links them (root stays the root, because only a root
    `SECURITY.md` feeds GitHub's report form).
- **GPU / AI-inference fleet mode.** A GPU-aware console that stays fully agentless: nothing is installed, enabled or
  changed on a monitored host, and the probe is a fixed read-only script with no host data interpolated into it.
  - **Vendor-agnostic collection with graceful degradation.** Per host the probe detects what already exists and runs
    only that: `nvidia-smi` (CSV plus `-q -d ECC` plus `nvlink -s`), `dcgmi` when a host engine is already running,
    `rocm-smi`/`amd-smi`, the `amdgpu` sysfs interface, `intel_gpu_top -c 1 -J`, `xpu-smi`, falling back to PCI
    device identity when a card is present but unreadable. A host with no GPU, a missing tool, a tool that errors, or
    output that is truncated produces **no rows plus a reason** — never a plausible 0% reading. Remote output is
    byte-capped and parsed defensively (no unvalidated `JSON.parse`, capped rows and fields).
  - **New signal depth:** XID error codes read from the host kernel log (`journalctl -k`, `dmesg` fallback), ECC
    correctable/uncorrectable counts — NVIDIA volatile *and* aggregate, DRAM/SRAM, row-remap pending/failed — per-link
    NVLink state, power draw and limit, temperatures including AMD junction, P-state and clocks, and the per-process
    compute owners NVIDIA/DCGM report. Stored in `gpu_metric_sample`, the one time series RackMap keeps, pruned by
    `GPU_SAMPLE_RETENTION_DAYS`.
  - **Inference endpoint probing** for vLLM (`/metrics`), Ollama (`/_/metrics`) and llama.cpp (`/metrics`,
    `/v1/models`), parsed from the Prometheus text format into queue depth, KV-cache utilisation, tokens/sec and
    time-to-first-token, with the model list bound to the existing `Server`/`GpuType`/`Allocated To` records. Probes
    reuse the existing outbound-HTTP guard (SSRF, pinned DNS answer, size cap, no redirects) under a separate
    `metrics` rule so watching a LAN engine does not widen what an alert webhook may reach; a policy refusal is stored
    as `status="blocked"` with an explanatory message rather than a failure.
  - **Derived economics, no phone-home.** Sustained-idle detection (≤`GPU_IDLE_UTIL_PCT` for `GPU_IDLE_SUSTAINED_HOURS`,
    implemented as a pure function and emitted through the existing alert pipeline with a per-GPU dedup key),
    `$/GPU-hour` from a **local, editable, empty-by-default** price table, `$/token`, monthly cost and a "right-size
    this fleet" recommendation. RackMap ships no price index and never fetches one, so an unpriced GPU type produces
    `null` dollars rather than $0, and missing data reads as *unknown* — never as idle, and never as free.
  - **`gpu:read` / `gpu:manage` / `gpu:delete`** permissions, a **GPU fleet** page (fleet, idle, endpoints, prices) with
    a per-host GPU card on the server page, and `GET /api/v1/gpu/*` routes — every mutating one behind a permission
    check and an audit row. Not license-gated: roadmap §6 gates scale and governance features, not monitoring depth.
  - **Observability contract:** the Prometheus exporter gains ~28 GPU/inference series with a documented, stable label
    set (`server`, `server_id`, `gpu`, `gpu_name`, `gpu_type`, `vendor`, `source`, `uuid`; `source` distinguishes
    "0% because idle" from "0% because that is all that host reports") and the rule that a value RackMap does not have
    is **omitted, never zeroed**. `contrib/grafana/rackmap-fleet.json` gains a GPU row, an inference row and
    `gpu_type` / `gpu_host` / `endpoint` variables.
  - Not gated on the host, deliberately: `nvidia-smi -am/-pm/-rac/-lgc/-pl/-c`, `--reset*`, `--clear-*`,
    `dcgmi health/action/diag`, every `DCGM_FI_PROF_*` field (profiling mode must be enabled on the host),
    `rocm-smi --set*`/`amd-smi set`, `intel_gpu_top`'s streaming mode, and AMD's debugfs RAS counters (root-only).
- **Maintenance windows with suppression (T1-3).** One-off or recurring windows (croner schedules in a per-window IANA
  time zone) scoped to individual servers, a tag, or the whole fleet. New models: `MaintenanceWindow`,
  `MaintenanceOccurrence` (+ target rows), `MaintenanceAck`, `EscalationPolicy`, `EscalationStep` and
  `EscalationStepDelivery`, and `StatusPage` with `StatusPageComponent`; `StatusCheck` gains `windowId` and
  `suppressedBy`.
  - **A window suppresses alert *delivery*, never the data.** Probes keep running, downtime keeps being written, and the
    row is labelled `maintenance` (or `dependent_host`) instead of being silently dropped, so status history tells the
    truth: "down for 40 minutes, expected, window `core-switch-reboot`, ended 03:00". Suppressed deliveries are kept as
    `AlertDelivery.status = "suppressed"` with a reason naming the window and when it ends.
  - **Dependent suppression.** When a host is down, the services on it stop alerting too — the host is the incident. A
    covered host silences its dependents only while it is actually down, and each window can opt out
    (`suppressDependents: false`).
  - **Escalation chains with acknowledgement.** Person → person → channel, each step with its own delay, driven by the
    existing outbox dispatcher rather than a parallel delivery path. An acknowledgement stops the chain and is audited,
    as is every window and policy change. Re-arming happens when a window *closes*: incidents it suppressed are reset
    so anything still down alerts again (`MAINTENANCE_RENOTIFY_ON_CLOSE`).
  - **An edit to a live window takes effect immediately.** Past occurrences are frozen when they are created — which is
    what makes last week's history trustworthy — but the occurrence running *right now* follows the window, so
    shortening a live window shortens the badge, the status-page banner and the suppression in the same request, and
    un-listing a host from a live window stops suppressing that host. Occurrences somebody has acknowledged are never
    rewritten away by an edit.
  - **Per-channel quiet hours** with their own time zone. Quiet hours *defer* an outbox row to the next awake instant
    instead of dropping it, and `ALERT_MAX_EVENT_AGE_MS` still bounds the wait. The `30 2 * * *` spring-forward
    behaviour inherited from croner 11 is documented and tested.
  - **Maintenance Windows**, **Escalation**, and **Status pages** pages in the sidebar (deliberately *not* called
    just "Maintenance": **Settings → Maintenance** already exists and prunes probe history, which is unrelated), "under maintenance" badges on servers and
    services, an app-wide banner while a fleet window is live, and acknowledge buttons. New permission
    `maintenanceWindow` (`read|create|update|delete|acknowledge`) — deliberately named so it does not collide with the
    pre-existing `maintenance.manage`, which prunes probe-history storage and is unrelated.
- **Public status pages (T1-4).** Branded pages built entirely from the probes, services and heartbeats RackMap already
  collects — no new collection, pure re-exposure at `GET /api/v1/public/status/:slug`, rendered at `/status/<slug>`
  outside the login wall. Uptime percentage, per-service daily history, SSL expiry, and maintenance banners that follow
  the windows above, so planned work shows as maintenance rather than an outage. Pages are `public` or `token`
  protected: a token page answers **404** with the identical body used for "no such page" unless the exact
  `X-Status-Page-Token` is supplied. The projection is a hand-written DTO list, not a spread of any database row — it
  carries no hostnames, IPs, ids, credentials or anything about components that are not on the page.
- New settings: `MAINTENANCE_SWEEP_ENABLED`, `MAINTENANCE_SWEEP_INTERVAL_MS`, `MAINTENANCE_OCCURRENCE_HORIZON_HOURS`,
  `MAINTENANCE_MAX_WINDOW_SPAN_DAYS`, `MAINTENANCE_RENOTIFY_ON_CLOSE`, `STATUS_PAGE_CACHE_SECONDS`,
  `STATUS_PAGE_RATE_LIMIT_MAX`. Alert channels gain `quietHours` / `quietTimezone`; a new `escalation` alert event type
  is exempt from window suppression because it is a chain someone wrote on purpose.
- **OpenSSH user certificate authority (agentless).** RackMap now mints short-lived OpenSSH user
  certificates with `ssh-keygen` so operators stop putting long-lived keys in every host's
  `authorized_keys`. An operator registers their own public key and proves possession of the private
  half by signing a challenge (`POST /api/v1/ssh-ca/me/challenge` then `/me/verify`); only a verified
  key can be certified. Certificates default to 8 hours (`SSH_CA_DEFAULT_TTL_MINUTES`) and are capped
  by the expiry of the access request they belong to, so access expires by itself. The CA private key
  lives encrypted in the vault and is decrypted only into a `0700`/`0600` scratch file for the length
  of one signing call, removed in a `finally`; a scratch path inside the checkout is refused at boot,
  because a CA key caught by `git add -A` is unrecoverable. **Nothing is installed on the target host**
  — the only on-host change is one `TrustedUserCAKeys` line. Retiring or rotating the CA stops new
  issuance but does *not* revoke certificates already minted: OpenSSH certificates are stateless, and
  short TTLs are the mitigation, not a revocation list. New permissions `sshCa.read|manage|sign` and
  `sshCredential.manage`; UI at `/ssh-ca`.
- **Session recording of the browser terminal (asciicast v1.1).** Recorded server-side on the
  WebSocket relay, so on the host it is indistinguishable from any other SSH session. Output is plain
  JSON-lines asciicast v1.1 — `asciinema play` and `grep` read an export without RackMap. Files are
  `0700`/`0600`, opened with `O_EXCL` (an existing recording is never overwritten), capped at
  `SSH_RECORDING_MAX_BYTES` with a visible truncation marker rather than a filled volume, and swept by
  an hourly retention job (`SSH_RECORDING_RETENTION_DAYS`, default 90; the job was wired into startup
  here — it had been dead code). Detail reads, transcript search and downloads each write an audit
  entry; `live/active` deliberately carries no recording bytes and audits nothing. New permissions
  `sshSession.read|search|download|manage|purge`; non-admins only ever see their own recordings, and
  that is enforced in the service's queries, not by the API surface. UI at `/ssh-sessions`, including a
  dependency-free replay player.
- **Command filtering (deny-list).** Rules are evaluated on the command text in the terminal before the
  keystrokes reach the host; every refusal is recorded with the rules that matched. Patterns run under
  a ReDoS guard — a pattern that cannot be decided in the time budget fails closed for that command and
  is reported, rather than hanging the session. `action=bypass` rules need a separate `commandFilter.bypass`
  permission, admin-only, because a filter an operator can quietly hand out is not a control. The
  product states its own limit in `FILTER_DISCLAIMER`, shown verbatim in the terminal banner, the UI and
  these docs: it cannot see commands recalled from shell history or produced by an interpreter, so it is
  **not a sandbox** and must not be sold as containment. New permissions `commandFilter.read|manage|bypass`.
- **Tests for all of the above**: 263 tests across the CA service (issuance round-trip through
  `ssh-keygen` where the binary exists, expiry and `valid-before`/`valid-after` parsing, revocation and
  retirement, principal and extension handling), the command-filter engine (deny matches, bypass,
  normalisation and bypass attempts, ReDoS guard), the asciicast writer (valid v1.1 framing, cumulative
  timestamps), the TTY input reassembly, the safe-storage helper (mode assertions on the directory and
  files, refusal to write inside the checkout), and route-level RBAC covering 401/403/200 for every new
  endpoint.

### Changed
- **`STATUS_PAGE_HISTORY_BUCKETS` was never shipped and is gone.** The history bar is one bucket per calendar day with
  the page's own `historyDays` as its length; a partial-day bucket at the left edge made the first bar look healthier
  than the day was, and an axis that moves with a knob is not an axis.
- **Every dependency updated to its latest release.** The API and web apps, the shared package and the toolchain were
  all moved to current versions. The majors worth knowing about:
  - **Prisma 6 → 7.** Prisma no longer ships a query engine, so every client needs a driver adapter and the
    connection URL no longer lives in `schema.prisma`. New: `@prisma/adapter-pg`, `apps/api/prisma.config.ts` (which
    is where the CLI now reads `DATABASE_URL` and `SHADOW_DATABASE_URL`) and `apps/api/src/db-client.ts`, the single
    place a client is constructed. `prisma.config.ts` is copied into the runtime image, and `migrate diff` now takes
    `--to-schema` instead of `--to-schema-datamodel` with no `--shadow-database-url` flag; `db push
    --skip-generate` no longer exists. Prisma 8 is still a release candidate, so 7.10.1 is the intended target.
  - **Hono 5** and `@hono/node-server` 2, **croner 11**, **dotenv 18**, **nodemailer 10**, **p-limit 7**,
    **recharts 3**, **jspdf 4**, **sonner 2**, **lucide-react 1**, **@hookform/resolvers 7**, **tsup 9**, **vitest 5**.
  - **better-auth 1.7.** Credential accounts are now identified by `accountId = userId` rather than by `providerId`
    alone, so accounts created by RackMap's own seed and test fixtures could no longer sign in after the upgrade.
    `prisma/migrations/20261218000000_credential_account_id` backfills existing rows; the seed and fixtures write the
    new shape. Stored password hashes are unchanged and still work.

### Fixed
- **A recorded session's database row and its `.cast` file could not be correlated.** The recording slug
  embedded `Date.now()` and random bytes and was computed twice per session — once for the row, once for
  the filename — so the two never agreed. Retention and delete could then never find the file, and the
  row's own `slug` did not describe the artifact on disk. `buildSlug` is now a pure function of the
  session id, with one caller for both.
- **The terminal could record a session it never started, and could fail to seal one it did.** The
  recording hook (uncommitted work from an earlier attempt) wrote a `failed` row whenever recording was
  disabled, left rows open when no recorder existed, and evaluated the command filter against keystrokes
  that arrived before the rules had loaded — those keystrokes were dropped instead of going through the
  same filter path as live input. Rules now load behind a bounded buffer (64 chunks) that is released
  through the one filter implementation, disabled recording no longer mints a `failed` row, and
  `cleanup()` seals every row it owns.
- **`LICENSE` was not the AGPL-3.0 text, and GitHub reported the repo as `NOASSERTION`.** The
  committed file was 402 lines with **zero blank lines**, and that was the least of it: it had
  been produced by pasting a *truncated, terminal-rendered* copy of the license, so every
  paragraph's leading indentation and blank line separators were gone, it stopped mid-sentence
  inside §11 (`If you convey a covered work, knowingly relying on a patent license,`), and its
  last two lines were literal tool output — the string `[+144 more lines]` followed by a
  `↳ /home/…/tee/…curl…log` path. Roughly a fifth of the license, including all of §§12–15 (no
  surrender, remote network interaction, later GPL versions, termination, acceptance, and the
  "How to Apply" section), was simply absent from the file that supposedly licensed the project.
  It is now byte-identical to <https://www.gnu.org/licenses/agpl-3.0.txt>: **661 lines, 117 blank
  lines, 34,523 bytes, SHA-256 `0d96a4ff68ad6d4b…`**, cross-checked word-for-word (5,535 tokens)
  against the SPDX `AGPL-3.0-only` reference text. The licence itself is unchanged — RackMap
  stays `AGPL-3.0-only` — and the license now *detects*, which it previously did not: a
  non-matching file makes GitHub's detector report `NOASSERTION`, which filters the repo out of
  license search and curated lists and reads as "unlicensed" to a buyer. `CONTRIBUTING.md` now
  records the canonical-text requirement and the `SPDX-License-Identifier: AGPL-3.0-only` header
  convention for new files, rather than mass-editing ~370 existing ones.
- **Two validation gaps found by the new GPU route tests.** `z.string().url()` accepts `javascript:` URLs, so the
  inference-endpoint `url` now additionally requires an `http:`/`https:` scheme; and `.min(1)` accepts an all-whitespace
  name, which the trim then turned into an empty string — so an endpoint could be created with a blank name and a price
  row could be written against a `gpuTypeName` that matches nothing. Both fields now use a shared `trimmedName()`
  refine that rejects whitespace-only input.
- **`pnpm typecheck` now passes.** It failed on 4 errors in `apps/api/src/modules/health/ssl-checker.ts` that
  predate this upgrade — an inline `tls.connect` options object carrying `family`, which `tls.ConnectionOptions`
  does not declare (TypeScript blames the last overload, so the error claimed the argument had to be a `number`),
  plus two indexed `split()` results under `noUncheckedIndexedAccess`. Both are type-level only: `family: 4` still
  forces the A record, confirmed against a live TLS handshake. `apps/api/tsconfig.json` also covers `scripts` and
  `prisma.config.ts` now, which found a `const` redeclaration in the SQLite import script.
- **`scripts/migrate-sqlite-to-postgres.ts` did not load `.env`** and so could not find the target database. It now
  loads it and fails with an instruction instead of a stack trace when `DATABASE_URL` is unset.
- **Scheduled heartbeat deadlines across a DST spring-forward.** croner 11 follows standard cron here: a fixed-time
  job whose time falls in the missing hour runs at the first valid instant after it, and `nextRun()` now reports
  that instant instead of skipping to the following day. The two affected expectations in the schedule tests were
  updated; the deadlines they report are the ones RackMap will actually fire on.
- Prisma 7's `prisma.config.ts` loads `apps/api/.env` with override enabled, so an exported `DATABASE_URL` no longer
  wins against the file the way it did on Prisma 6. Both `prisma db push` call sites now pass the URL explicitly with
  `--url` instead: a test run started with only `TEST_DATABASE_URL` exported would otherwise have pushed the test
  schema onto the production database named in `.env`.

### Known limitations
- **The command filter sees typed text, not executed commands.** Shell history recall (`↑`, `!!`),
  tab completion, and anything an interpreter builds for itself never pass through the evaluator — the
  keystrokes that produce them are not commands. The transcript's reconstructed command list has the
  same limit, and the terminal control-sequence stripper removes backspace *runs* without erasing the
  characters they erased, so a corrected line can appear in the text transcript as it was first typed.
  The `.cast` recording is the authoritative artifact; the command list is an index into it.
- **Issued certificates cannot be revoked.** That is how `TrustedUserCAKeys` works, not an omission.
  Retiring a CA stops new issuance only. Keep `SSH_CA_DEFAULT_TTL_MINUTES` short.
- **The session list's date filter is client-side** (it narrows the current page — the list route's
  query schema does not yet accept `since`/`until`), and the transcript-search highlight is applied in
  the browser because the search result returns the whole line with no match offsets.
- **Retention runs in-process, hourly**, so there is no on-demand "purge now" endpoint to wrap a button
  around; the recordings UI says as much rather than inventing one.
- `@hono/node-ws` 1.3.2 declares a peer dependency on `hono@^4` while shipping a correct `@hono/node-server@^2` peer,
  so its Hono range is stale. Hono 5 works with it in the unit tests, in the live container, and over a real SSH
  WebSocket upgrade (which has no unit coverage), and 1.3.2 is its newest release, so there is nothing to upgrade to
  and the range is left alone.
- `@tanstack/react-table` is declared in `apps/web` but never imported — no file in the workspace references it. It
  was bumped rather than removed here, because deleting a dependency is a different decision from updating one; it is
  worth removing on its own.
- `@types/node` is held to major 24 (`^24.19.5`) to match the `node:24-alpine` runtime image. Majors 25 and 26 exist;
  typing the app against a Node it does not run would let it compile against APIs it does not have.
- pnpm 10 does not run dependency install scripts without approval, which is why `prisma generate` is an explicit
  step in `apps/api/Dockerfile` rather than a side effect of `pnpm install`. This already applied to Prisma 6 and is
  unchanged.

## [1.2.0] — 2026-11-02

### Added
- **Modern Brand Identity and Custom Favicon:**
  Introduced a dedicated geometric vector RackMap logo (`RackMapLogo`) featuring precision server-rack chassis detailing and active status telemetry accents. Integrated throughout the Web UI (Sidebar, Login authentication page, Customer Portal Navigation, and Portal Footer) with support for full-brand and compact icon-only displays. Added matching modern SVG favicon.

### Changed
- **Professional Layout & Dialog Reorganization:**
  Re-engineered dialog and modal views across the entire platform (`service-form-dialog`, `alert-channel-dialog`, `grant-dialog`, `heartbeat-form-dialog`, `rotate-token-dialog`, `run-dialog`, `systemd-tab`, etc.) with responsive max-widths, structured field sections, standard padding, and pinned sticky action footers for optimal usability on all screen resolutions.
- **Enhanced Dark Theme Contrast & Visual Accessibility:**
  Overhauled typography contrast, muted labels, input placeholders, select dropdowns, border definitions, and state badges across all authenticated routes (Servers, Heartbeats, Runbooks, SSH, Patches, Drift Detection, Access Grants, and Security) to ensure crisp legibility and eliminate washed-out text in dark mode.

### Fixed
- **Loopback Probe Routing & Docker Bridge Communication:**
  Fixed HTTP service status checks and SSL certificate probing when running inside Docker containers. Probes pointing to loopback addresses (`localhost`, `127.0.0.1`, `0.0.0.0`) are now automatically mapped to the host gateway (`host.docker.internal`) on Linux/container environments, preventing false-positive connection refused errors.
- **Service Edit Dialog Interaction & Validation:**
  Resolved issue where editing services failed or hung due to loopback probe timeouts and unhandled modal state in Dockerized environments.

## [1.1.2] — 2026-09-30

### Fixed
- **Sign-in returned 403 "Invalid origin" when the browser was at `127.0.0.1` or `0.0.0.0` instead of `localhost`.**
  The four loopback spellings reach the same server but are four different origins to a browser, and only the one in
  `WEB_ORIGIN` was trusted — so the page loaded, the password was right, and the only symptom was a status code in
  the network tab. A loopback entry in `WEB_ORIGIN`/`TRUSTED_ORIGINS` now covers all four spellings on the same
  scheme and port. Non-loopback origins are unchanged: a LAN IP, hostname or domain still has to be listed in
  `TRUSTED_ORIGINS` in full.

### Changed
- The login page turns a rejected origin into an instruction — it names the address the browser is actually at and
  the variable that accepts it — instead of showing Better Auth's two-word "Invalid origin".
- `.env.example`, the README, `docs/CONFIGURATION.md` and the troubleshooting guide say which origins are covered
  automatically and which must be listed.

## [1.1.1] — 2026-09-30

### Fixed
- **A flaky npm registry failed the whole first build, and the error looked like an application bug.** `pnpm install`
  aborts the entire install on a single `EAI_AGAIN`/`ETIMEDOUT`, throwing away minutes of downloads. `make up` then
  fell through to its log dump, which showed the *previous* container still crash-looping — so a network blip
  presented as yesterday's symptom. Both Dockerfiles now retry the install three times with a lower network
  concurrency, and `make up` builds as a separate step that reports a build failure as a build failure. A genuine
  registry outage still fails the build, with the network named as the likely cause.

## [1.1.0] — 2026-09-30

Setting RackMap up for the first time is now two commands. This release also fixes a database-URL bug that made a
first run fail, confusingly, for most people who chose their own PostgreSQL password.

**Upgrading: you must rebuild the api image** (`git pull && make up`, or `docker compose up -d --build`). The image
now carries an entrypoint that assembles `DATABASE_URL`; compose no longer sets it, so an older image started
against this compose file would have no database URL at all.

### Fixed
- **A PostgreSQL password containing `/`, `?` or `#` corrupted `DATABASE_URL` and the API crash-looped** with
  `invalid port number in database URL`. Compose built the connection string by string interpolation and cannot
  percent-encode, so `/` terminated the URL authority early and the port parsed as garbage. `openssl rand -base64 32`
  emits `/` in roughly 70% of draws, and `.env.example` recommended exactly that idiom for the other two secrets —
  so this was easy to hit and very hard to diagnose. The URL is now assembled by `apps/api/entrypoint.sh`, which
  encodes the password properly. Any password works.

  It was hard to diagnose for two more reasons, both addressed: the database container stayed **healthy** while the
  API failed (Postgres takes the same password as a plain value and never parses it as a URL), and the error arrived
  under a `[baseline] FAILED … database in an unknown state` banner, because the baseline script is simply the first
  thing in the start chain to open a connection.
- **A blank `SEED_ADMIN_PASSWORD` created the first admin with an empty password in development.** `seed.ts` used
  `?? "Admin123!"`, which does not catch the empty string that Compose actually sends.
- Environment validation errors were unreadable: Node renders the zod tree to depth 2, so every reason printed as
  the literal token `[Array]`. They are now a plain list naming each variable, what is wrong, and how to fix it.
- `DATABASE_URL` had no format validation, so a malformed value surfaced much later as an opaque Prisma error.

### Added
- **`make up`** — generates `.env` with URL-safe secrets (mode 600, never overwriting an existing file), builds,
  starts, waits for health, and prints the admin login. Plus `make logs`, `make down`, `make doctor`,
  `make credentials`, `make reset`, and `make help`.
- **`make doctor`** — host-side checks that a container cannot do: Docker reachable, compose config resolvable,
  `.env` permissions, port conflicts, and `WEB_ORIGIN`/`PORT` disagreement (the cause of "sign in, bounce straight
  back to the login page").
- **A preflight check** that runs before migrations and turns the common first-run failures into specific
  instructions — unreachable database, wrong password on an existing data directory, an api image older than the
  compose file, a weak first admin password.
- A CI job that resolves the compose config with a deliberately hostile password and fails if `DATABASE_URL` is ever
  built in YAML again.

### Changed
- **`.env.example` is 35 lines instead of 281**, and covers only a Docker first run. The full annotated reference
  moved to `docs/CONFIGURATION.md`, and the bare-metal settings to `apps/api/.env.example` — the root `.env` is read
  by Compose while the API reads `apps/api/.env`, and mixing both in one file was a trap.
- Compose passes `POSTGRES_USER`/`PASSWORD`/`DB`/`HOST`/`PORT` to the api service instead of a pre-built
  `DATABASE_URL`. `DOCKER_DATABASE_URL` still overrides it verbatim for an external database.
- For one-off commands in the api container use `docker compose run --rm api …` rather than `exec`: `exec` does not
  run the entrypoint and so has no `DATABASE_URL`.

- **The sudo password prompt now covers every root action**, not just the OS-user dialogs: cron, systemd, patches,
  drift, access grants and automatic updates too. One app-wide prompt opens whenever sudo on a host needs or rejects
  a password and retries the action. The password can be remembered in memory for the session, or saved as the
  server's (encrypted) password so background jobs — patch/drift scans, scheduled runbooks, access-grant expiry —
  work as well. Clearer messages when sudo rejects the saved password or none is saved.

## [1.0.0] — 2026-09-26

RackMap 1.0 turns the inventory into an operations console: cron editing and monitoring, runbooks across the fleet,
pluggable alerting, systemd control, patch management, drift detection and time-boxed access — on PostgreSQL 18,
with the OS-user management bugs fixed and the security gaps found along the way closed.

**Upgrading from 0.8.x? Read [MIGRATION.md](MIGRATION.md) first** — see *Breaking changes* below.

### Breaking changes
- **PostgreSQL 18 is the only database.** SQLite support is gone. Copy an existing SQLite database across with
  `pnpm --filter @inv/api db:migrate:postgres` (see MIGRATION.md).
- **Docker Compose runs PostgreSQL and requires `POSTGRES_PASSWORD`** (URL-safe). Set `POSTGRES_HOST_PORT` if 5432 is
  already taken on the host.
- **The API image runs as the non-root `node` user.** Volumes written by older root-run images must be re-owned
  (`chown -R node:node /data`) or SSH keys under `/data` become unreadable.
- **Editing and deleting OS users now needs the `remote_os_users` license feature**, like creating them.
- **Checkout and license activation are admin-only**; completing a checkout requires `BILLING_MODE=simulated`, and
  unverified license keys are refused in production.
- **`POST /servers/:id/test-alert` needs `alertChannel:manage`** (admin) and only sends a test event.
- **Rebuild the web image**: nginx changes fix an empty Servers page on 0.8.0 images and add long timeouts for host
  actions.

### Added
- **Cron job editor** on each server page (editor+). Lists user crontabs from the spool directory,
  `/etc/crontab`, `/etc/cron.d/*`, and systemd timers (read-only). Schedule builder with a plain-English
  description and the next run times in the host's time zone, raw editor, diff preview, and "run now".
  Saves are compare-and-set on the file's hash (409 if it changed on the host) and back the previous
  version up to `/var/backups/rackmap-cron` on the host. Root, system files, and users that are
  root-equivalent on the host (sudo/wheel/docker/… membership or a sudoers rule) need admin.
- **Cron heartbeat monitoring.** "Monitor this job" wraps a crontab entry so the host checks in at
  `PUBLIC_BASE_URL/api/v1/ping/<token>` with the job's exit code; missed, late, and failing runs raise
  alerts and recover automatically. Heartbeats can also be created by hand for any job that can call a URL.
- **Runbooks.** Saved, parameterised scripts run against servers chosen by tag, environment, location, or
  name, with target preview, dry run, per-host output, cancel/rerun, and schedules. Parameters reach the
  script as exported environment variables, never string-substituted. Authoring is admin-only; root runs
  requested by editors wait for an admin, and nobody can approve their own run.
- **Alert channels** (Settings → Alerts): Slack, Microsoft Teams, Discord, PagerDuty (incidents open and
  resolve), Telegram, email, and HMAC-signed webhooks, each subscribed to chosen events. Delivery goes
  through a database outbox with retries, backoff, `Retry-After` handling, and a delivery log. Outbound
  requests are pinned to the resolved IP, never follow redirects, and refuse private, link-local, and
  metadata addresses unless allowed. `NOTIFY_WEBHOOK_URL` / `NOTIFY_TELEGRAM_*` keep working and appear as
  read-only channels (the webhook body is unchanged).
- SSL certificates are scanned daily (`SSL_SCAN_CRON`) and alert at 30, 14, 7, and 1 days before expiry.
- **systemd Services tab** — list units, view details and the journal, and start/stop/restart/reload/enable/disable
  them. Protected units (SSH, networking, D-Bus, Docker, `systemd-*`, targets, mounts) need an admin; aliases are
  resolved on the host so a protected unit cannot be acted on under another name.
- **Patch management** — nightly fleet scan of pending and security updates, reboot-required hosts, and kernels for
  apt/dnf/yum/zypper (`PATCH_SCAN_CRON`), with a fleet page, per-server card, and admin-only apply.
- **Drift detection** — nightly configuration snapshots (`DRIFT_SCAN_CRON`) compared with an accepted baseline, with
  severity-ranked events, acknowledgement, and `drift_detected` alerts.
- **Time-boxed access grants** — temporary OS accounts and SSH keys revoked automatically at expiry, with host-side
  expiry as a backstop and alerts when a revoke keeps failing.
- **Prometheus service discovery** (`GET /api/v1/prometheus/sd`), new exporter series (heartbeats, runbooks, alert
  deliveries, patches, drift, access grants), and an example scrape config plus Grafana dashboard in `contrib/`.
- Scheduled PostgreSQL backups with `pg_dump` (`BACKUP_CRON`, `BACKUP_KEEP`); `/health/ready` reports the
  last backup.
- **Status probe history stores far less.** A row is written only when a server's status changes, or once
  per `STATUS_SAMPLE_INTERVAL_MS` (default 15 min) otherwise — about 96 rows per server per day instead of
  about 1,440. The table is capped at `STATUS_MAX_ROWS` (default 10,000) on top of the retention days, and
  admins can see its size and clean it (older than N days, or keep the newest N rows) under
  **Settings → Maintenance**. On upgrade the first prune trims existing history to the cap.
- A per-account sign-in limit (`AUTH_LOGIN_ACCOUNT_RATE_LIMIT_MAX`, default 10/min) alongside the per-IP one.
- CI runs the test suite against PostgreSQL 18 and fails when migrations drift from the schema.

### Fixed
- **Creating, editing, or deleting an OS user hung forever.** The request never returned and leaked the SSH
  connection. The commands also ignored the server's SSH password, so they only worked with passwordless
  sudo.
- **Deleting an OS user always failed with 400.** The query-string booleans were rejected.
- When sudo rejects the stored server password (RackMap usually logs in with a key, so a stale password only shows up
  on root actions), the OS-user dialogs ask for the sudo password once and retry; it is sent as `X-Sudo-Password`
  for that request only and never stored.
- The Servers page showed no servers on 0.8.0 images (nginx 301-redirected the list to a URL the API does not route),
  and the web container always reported unhealthy.
- **The committed PostgreSQL baseline migration was truncated.** It was missing two tables and every foreign
  key and index, and was not valid SQL, so fresh installs could not migrate. If `migrate deploy` already
  failed on it, see [MIGRATION.md](MIGRATION.md).
- `docker compose up` could not start: the defaults still pointed at SQLite, and the PostgreSQL volume was
  mounted where the PostgreSQL 18 image refuses to start.
- Nightly backups silently did nothing on PostgreSQL.
- `ensure-baseline.mjs` queried SQLite system tables and silently skipped on PostgreSQL.
- SSL-expiry emails were never sent (`lib/mail.ts` only logged). Telegram alerts failed for hostnames
  containing `_`.
- The test suite no longer reuses rows across runs, and refuses to run against a database whose name does
  not end in `_test`.

### Security
- The server's SSH password is no longer placed in the remote command line (it was visible in `ps` on the
  host). Remote scripts are uploaded over stdin into a private temp file, and sudo is probed before any
  password is sent.
- Editors can no longer grant sudo or privileged group membership (sudo, wheel, docker, …), change or delete
  root-equivalent accounts, or set a password containing a newline (which injected extra `chpasswd` lines).
  Password changes are no longer written to the audit log.
- Creating or editing an OS user without `server:sudo` is also refused, on the host, when a requested supplementary
  group is root-equivalent there — a group with its own sudoers rule (`%deploy ALL=…`) or gid 0 — even if it is not on
  the static privileged list.
- Checkout and license activation are admin-only. Checkout completes only with `BILLING_MODE=simulated`,
  and in production any-key license activation is refused without a license server.
- `POST /servers/:id/test-alert` requires `alertChannel:manage` and sends a test event only.

### Dependencies
- Resolved the open Dependabot alerts: vitest 4.1 (test runner config migrated), `deepmerge-ts` 8 via a pnpm override
  (Prisma 6.19 pins 7.x), and a single zod 4.6 across packages; better-auth, nodemailer, hono, postcss, browserslist
  and nanoid were already on patched versions.
- Radix UI, TanStack Router, `@vitejs/plugin-react` and `jspdf-autotable` 5 (PDF export moved to the functional API).
- GitHub Actions: `actions/checkout` v7, `docker/metadata-action` v6, `docker/setup-qemu-action` v4,
  `docker/setup-buildx-action` v4, `docker/build-push-action` v7.
- Docker images stay on Node.js 24 LTS; Dependabot now skips Node majors until the next even release reaches LTS.

### Changed
- PostgreSQL 18 is the only supported database. Compose runs it by default and requires `POSTGRES_PASSWORD`.
- New `server:cron`, `alertChannel`, `heartbeat`, and `runbook` permissions; license features
  `remote_cron` and `runbooks` (Pro and Enterprise).

## [0.8.0] — 2026-09-21

Closes out the three items left open by 0.7.0, and fixes two problems found while doing it.

### Added
- **Multi-replica support.** Background jobs now take a database-backed lease before running, so the
  scheduler, the metrics alert sweep and the nightly backup execute on exactly one replica. Previously the
  only thing preventing double-probing and duplicate notifications was `instances: 1` in the PM2 config —
  `docker compose up --scale api=2` broke it immediately. A holder killed mid-job recovers automatically
  once the lease expires (`JOB_LOCK_TTL_MS`, default 120s); the lease is renewed on a heartbeat so a long
  sweep cannot lose it mid-run.
- **Host-key administration** — `GET /api/v1/ssh-host-keys` (editor+) and `DELETE /api/v1/ssh-host-keys/:id`
  (admin, audited). Migrating to `SSH_HOST_POLICY=tofu` previously meant reading the pin store with
  `sqlite3`, and every legitimate reimage meant deleting a row by hand. The listing also flags a
  fingerprint presented by more than one endpoint.
- `TRUSTED_PROXY_CIDRS` for deployments behind more than one proxy hop.

### Changed
- **Legacy credentials are upgraded opportunistically.** A secret still sealed in the pre-0.7 `v1` envelope
  is re-encrypted to `v3` when its row is written for another reason — never on read, never over a value the
  request is itself supplying, and never for a vault-wrapped `v2` blob. A failed upgrade leaves the stored
  credential untouched.
- Dependency updates clearing 24 of 27 Dependabot alerts: `hono` 4.12.25 → 4.13.8 (six advisories),
  `better-auth` 1.6.18 → 1.6.22 (high), `nodemailer` 9.0.1 → 9.1.1 (high), `@hono/node-server` → 1.19.17,
  and transitively `nanoid` → 3.3.19, `postcss` → 8.5.28, `browserslist` → 4.29.0.
- nginx: the 24-hour read timeout is now scoped to the SSH WebSocket path instead of applying to every API
  request, `Connection: upgrade` is only sent when the client asks for it (it was breaking keep-alive on
  every ordinary request), and `client_max_body_size` is raised to 25 MB so XLSX inventory imports are not
  silently rejected at nginx's 1 MB default.
- Compose: the API healthcheck targets `/health/ready` instead of `/health/live`, which returned a literal
  `ok` and could never fail; added a `start_period` so first-boot migrations do not exhaust the retries; the
  web container has a healthcheck; both have log rotation; Postgres binds to loopback rather than every
  interface.

### Fixed
- **2FA verification would have failed at runtime.** better-auth 1.6.21 added an account lockout that is
  enabled by default and writes `failedVerificationCount`, `lockedUntil` and `verified` on every
  verification. The `TwoFactor` model had none of those columns. Added, with a migration.
- **Container start would have aborted on upgrade.** The 0.7.0 schema-adoption step reconciles a
  pre-existing database with `db push` — which creates every table, including ones belonging to later
  migrations — but then recorded only the baseline as applied. `migrate deploy` then failed trying to create
  a table that already existed, and the container's start chain never reached the application. Adoption now
  records the full migration history.
- **A service's auth token could never be updated.** `updateService` did not destructure `authToken`, so it
  reached Prisma as an unknown field and the update threw, despite the schema accepting it.
- **Rate limiting collapsed to a single shared bucket behind multiple proxies.** better-auth 1.6.21 refuses
  to guess which hop is the client and returns no IP for a multi-value `X-Forwarded-For`, after which every
  caller shares one rate-limit key. `trustedProxies` now defaults to loopback plus the RFC1918 ranges.
- The test suite was tripping better-auth's own sign-in limiter — 15 logins in one shared process against a
  cap of 10 per minute — so suites intermittently failed to collect with 429, hitting a different victim
  each run. Sessions are now memoized per role.

### Still open
- `deepmerge-ts` (high) is pinned exactly by `@prisma/config@6.19.3`; reaching the fixed version needs a
  Prisma major upgrade.
- `vitest` 3 → 4 (medium, devDependency) removes `poolOptions`, which this project relies on to keep every
  spec in one process against a shared SQLite test database. Deferred rather than destabilise the suite.

## [0.7.0] — 2026-09-21

Completes the remediation started in 0.6.1 and makes RackMap usable as a source of truth for automation.
**Read "Action required" before upgrading** — the container now runs real migrations, and one default changed.

### Added
- **API keys that actually authenticate.** `Authorization: Bearer sk_...` works on every `/api/v1` route. The
  middleware existed since 0.5 but was never mounted, so keys authenticated nothing. Keys now carry a role
  ceiling (`scopeRole`, defaulting to `viewer`) and an optional expiry. A key can never exceed its creator's
  role, and it is re-capped at request time against the owner's *current* role — demoting or banning a user
  immediately demotes their keys.
- **SSH host-key verification.** Keys are pinned on first contact and compared on every connection, during key
  exchange and therefore *before* any credential is offered. `SSH_HOST_POLICY=tofu` refuses a changed key;
  the `accept-any` default pins and warns loudly so an existing fleet can populate the store without an outage.
  A mismatch never overwrites the stored key.
- **Prometheus exporter** at `/api/v1/metrics`: server, service and certificate counts by status, per-host
  up/down and probe latency, probe staleness, GPU counts, and days remaining on every tracked certificate.
- **Ansible dynamic inventory** — [`contrib/rackmap-inventory.py`](contrib/rackmap-inventory.py), grouping hosts
  by environment, provider, location, type, owning team, tag, probe status and GPU presence.
- **Brute-force protection** on password reveal (5 per record, 20 per user per 5 minutes) and the SSH credential
  test (10 per host, 30 per user). The SSH terminal now caps password attempts per socket instead of allowing
  unlimited retries for an hour.
- Live terminals re-check authorization every `SSH_REAUTH_INTERVAL_MS` and close on ban, role downgrade,
  session revocation or access-request expiry. Previously authorization was checked once at connect.
- `TRUST_PROXY`, `ALLOW_SELF_SIGNUP`, `SSH_REAUTH_INTERVAL_MS` and `SSH_PRIVATE_KEY_PATH` are now documented,
  validated settings.

### Changed
- **Vault passphrase rotation no longer destroys data.** `POST /api/v1/vault/reset` takes
  `{ currentPassphrase, newPassphrase }` and re-wraps the existing key, preserving every stored credential.
  The old behaviour — mint a new key and orphan everything — is now only reachable via an explicit
  `forceDestroy: true`, and the UI puts it behind a separate checkbox.
- **New encryption envelope.** Secrets are now sealed as `v3.` with a random per-secret salt and a scrypt-derived
  key, replacing an unsalted single-round SHA-256 derivation. Existing `v1.` data still decrypts unchanged —
  **no migration or re-encryption is required** — and the derived key is cached so the SSH path does not pay the
  KDF cost per connection.
- **Migration history squashed to a single baseline.** The previous history was missing seven tables, so the
  Docker path (`db push`) and the systemd path (`migrate deploy`) built *different schemas*. Containers now run
  `migrate deploy`, and existing databases are adopted into the migration history automatically on first start.
- `X-Forwarded-For` is only honoured when `TRUST_PROXY=true`. It previously set the audit-log IP and the
  rate-limit bucket unconditionally, so both were attacker-controlled.
- Bans and role changes take effect on the next request; authenticated routes no longer read a cached session.
- Containers run as a non-root user and install from a frozen lockfile. They still carry devDependencies:
  `pnpm deploy --prod` prunes correctly, but under pnpm's isolated layout the generated Prisma client becomes
  unreachable from the pruned tree, and the Prisma CLI needed for `migrate deploy` is itself a devDependency.
  A larger image beats a broken one; tracked as follow-up.
- Seeding is idempotent: it skips entirely once any user exists, gates demo accounts and sample servers behind
  `SEED_DEMO_DATA`, and refuses to create the first admin with a published default password in production.
- Password reveal now consults the RBAC source of truth instead of comparing role strings inline.

### Fixed
- Soft-deleted servers were still being SSH-polled every five minutes.
- A failure in the server sweep also skipped the service sweep and the history prune for that tick; the three
  jobs are now isolated.
- Metrics-check failures were swallowed entirely, so a server whose credentials had rotated silently stopped
  being checked with nothing in the logs.
- A WebSocket that never reached a shell had no maximum-duration cap at all, and its idle timer was reset by any
  inbound traffic, so a credential-less socket could be held open indefinitely.
- Locking your own vault session no longer stops every background job.
- The test database is reset once per run, so results no longer depend on what a previous run left behind.

### Action required on upgrade
1. **Docker containers now run `prisma migrate deploy`.** Databases created by earlier images are adopted into
   the migration history automatically on first start — no manual step. Take a backup first regardless.
2. **`TRUST_PROXY` defaults to `false`.** Behind a reverse proxy, set `TRUST_PROXY=true` or every audit entry
   records the proxy's address. The bundled `docker-compose.yml` sets it for you.
3. **Existing API keys have no `scopeRole`** and therefore inherit their owner's role. Re-mint any key used for
   automation with `scopeRole: "viewer"`.
4. Fleets wanting strict host-key checking should run on `accept-any` until every host has been contacted, then
   switch to `tofu`. See the README.

## [0.6.1] — 2026-09-21

**Security release. Upgrading is recommended for all deployments.** Several defaults were insecure and several
endpoints were missing authorization checks. A GitHub Security Advisory with full detail follows this release.

**Action required on upgrade — see "Breaking defaults" below.** Two defaults changed in ways that can lock you out
of a working deployment if you do not set the matching environment variables.

### Security
- **Authorization** — added the missing role checks to endpoints that were reachable by any authenticated user,
  including the auto-update status endpoint, the SSH connectivity test, the SSH key listing, the alert-channel
  configuration view, and every SSL mutation. Several of these execute commands on managed hosts or reveal
  configuration, and should never have been viewer-reachable.
- **Input validation** — request fields that are interpolated into shell commands executed on managed servers are
  now strictly validated and shell-escaped: ATOP time windows, OS user shells, home directories, group lists, and
  sudoers command entries. Sudoers rules are written via a base64 payload and a `mktemp` file instead of an
  `echo` redirect, closing both the expansion and the predictable-filename race.
- **CORS and CSRF** — `TRUSTED_ORIGINS` no longer defaults to `*`. It now falls back to `WEB_ORIGIN`, so an
  unconfigured deployment is locked to its own origin instead of reflecting any caller with credentials enabled.
  `*` remains available as an explicit opt-in and logs a warning at boot.
- **Session cookies** — `Secure` is now set explicitly whenever `BETTER_AUTH_URL` or `WEB_ORIGIN` is https, rather
  than being inferred from `BETTER_AUTH_URL` alone.
- **Self-registration** — disabled by default behind the new `ALLOW_SELF_SIGNUP` flag. Previously anyone who could
  reach the API could create a working account.
- **Credential vault** — global unlock and lock now require admin-level vault permissions rather than the
  server-update permission an editor holds. Persisting the passphrase to `.env` requires a separate permission,
  is recorded in the audit log, and the UI checkbox now defaults to off. The `.env` write itself is atomic,
  `0600`, and no longer rewrites commented-out or similarly-named variables.
- **Audit coverage** — added entries for SSH key add/remove, SSH connectivity tests, API key issue/revoke,
  access-request deletion, remote auto-update changes, storage recalculation, all SSL mutations, and all four
  inventory export endpoints. These were previously unrecorded.
- **Information disclosure** — SSH key listings no longer return on-disk private key paths, and key fingerprints
  are now derived from the public key instead of the private key file. Remote shell stderr and raw exception text
  are no longer returned to clients from the auto-update and SSL scan endpoints.
- Removed a hardcoded developer home directory from the SSH key search path; the current user's home is resolved
  at runtime, and `SSH_PRIVATE_KEY_PATH` is now a documented, validated setting.

### Fixed
- Documentation and product copy described the credential vault as zero-knowledge with client-side WebCrypto
  encryption. No client-side cryptography exists: the vault is server-side envelope encryption (PBKDF2 → KEK →
  DEK, AES-256-GCM), the passphrase is sent to the server on unlock, and opting in to auto-unlock writes it to
  `.env`. All affected copy in the README, user guide, security policy and product portal now describes the
  actual design. **Run RackMap behind TLS.**
- `SSH_ENABLED` was documented as an RCE kill-switch. It gates only the browser SSH terminal — metrics,
  discovery, log viewing, ATOP and OS user management still execute commands over SSH when it is `false`.
  Corrected everywhere it appears.
- `SSH_HOST_POLICY` is declared but never read, so setting it has no effect. It is now marked as not implemented.
  (Implemented in 0.7.0.)
- Malformed numeric route parameters on SSL endpoints returned a server error instead of a 400.

### Breaking defaults
1. **`TRUSTED_ORIGINS` defaults to `WEB_ORIGIN` instead of `*`.** If you reach RackMap at a hostname or IP that
   differs from `WEB_ORIGIN`, sign-in will be rejected. Set `TRUSTED_ORIGINS` to a comma-separated list of every
   origin you use, or set `WEB_ORIGIN` correctly. `TRUSTED_ORIGINS=*` restores the old behaviour.
2. **`ALLOW_SELF_SIGNUP` defaults to `false`.** The registration form and the checkout sign-up step are hidden
   unless it is enabled. Set `ALLOW_SELF_SIGNUP=true` to restore self-registration.
3. Persisting the vault passphrase to `.env` now fails loudly instead of silently succeeding, and requires an
   admin. The `.env` file is forced to mode `0600`.
4. Requesting a **custom** sudo permission with an empty command list is now rejected. It previously fell back to
   `ALL`, silently granting unrestricted passwordless root — the opposite of what selecting "custom" implies.
   Supply explicit absolute command paths, or choose the full-access option deliberately.

## [0.6.0] — 2026-09-21

First release prepared for public distribution. No breaking changes to the API or database schema.

### Added
- Dashboard screenshot in the README, captured from a live instance with all identifying data masked
- `CONTRIBUTING.md` — development setup, branch and commit conventions, and a PR checklist
- `SECURITY.md` — private vulnerability reporting, disclosure timeline, scope, and an operator hardening checklist
- `CODE_OF_CONDUCT.md` — Contributor Covenant 2.1
- `CHANGELOG.md` — this file
- GitHub issue templates for bug reports and feature requests, plus a pull request template
- Dependabot configuration for npm and GitHub Actions updates

### Changed
- README restructured around a quick start, a documentation index, and collapsible feature sections
- Rewrote the encryption and credential vault documentation as a two-tier guide with an unlock-mode comparison
- Expanded the configuration reference to cover SMTP, metrics alerting, and threshold variables that were previously undocumented

### Fixed
- Documented end-to-end test command corrected from `pnpm test:e2e` to `pnpm e2e`, which is the script that actually exists
- Documented systemd unit filename corrected to `server-inventory.service`
- Documented prerequisites corrected to Node.js 22+ and pnpm 10+, matching CI and the package manifests
- Tech stack table corrected to React 19
- Quick start now uses the real clone URL instead of a `<repo-url>` placeholder
- CI now builds before it typechecks. `apps/web/src/routeTree.gen.ts` is generated by the
  TanStack Router Vite plugin at build time and is intentionally not committed, so `tsc`
  could never resolve it and the typecheck step failed on every run

### Security
- Replaced a real tenant domain with `example.com` in documentation, an SSL checker comment, and a UI placeholder
- Removed internal planning documents containing production IP addresses from the repository and added them to `.gitignore`
- Hardened `.gitignore` to exclude every `.env` variant except `.env.example`, private keys and certificates, database files, and test artifacts

## [0.5.0] — 2026-09-18

### Added
- Licencia subscription integration: tier enforcement, node limits, feature gating, offline signed-token fallback
- Customer-facing product portal and pricing website at `/portal`, with an interactive mock console and checkout flow
- Infrastructure data ingestion pipeline for Grafana, Kubernetes applications, AI models, backups, and AWS inventory
- AI inference topology — vLLM, Ollama, and llama.cpp endpoints modelled as services with encrypted bearer tokens
- Backup policy tracking: script paths, destinations, cron schedules, and retention windows
- SSL wildcard certificate checking, manual wildcard entry, and automatic related-subdomain omission
- SSH password fallback alongside key authentication, plus global vault administration in Settings
- Log storage telemetry — live `/var/log` size and systemd journal disk usage in the log viewer
- Server total-storage calculation and persistence
- Rich authentication metadata on the inventory metadata card and modal
- Host search on the SSH terminal page and multi-field search on the SSL page
- AGPL-3.0 license, CI workflow, and container publishing with OCI metadata

### Changed
- Sticky hostname and action columns on the servers table, with streamlined columns and domain search
- Service action buttons are always visible rather than revealed on hover

## [0.4.0] — 2026-09-18

### Added
- OS user and sudoers management: full CRUD with shells, groups, UID/GID, lock/unlock, and root/SSH safeguards
- Universal numbered pagination across every table
- Field-wise hardware specification columns
- Flexible encryption passphrases, automated vault unlock at startup, and passphrase reset recovery
- ATOP analysis: top 5 processes by CPU, memory, disk, and network, with a date stepper and interval navigation
- Multi-vendor GPU telemetry (NVIDIA, AMD sysfs, AMD ROCm, Intel) and alert channels
- Viewer access requests for SSH and password reveal
- Server detail page with hardware auto-discovery, vault encryption, sudoers panel, forensic logs, SSH keys, and auto-update management

### Changed
- Sidebar navigation grouped into categorized sections
- Upgraded Tailwind CSS to v4.3.3

### Fixed
- Loopback and localhost probes routed to the Docker host, with auto-probe on server creation
- Prisma invocation in the API Dockerfile

## [0.2.0] — 2026-09-17

### Added
- Full service lifecycle management and monitoring, with detail modal and background polling
- Service password access requests for viewers
- Audit reporting dashboard with PDF export
- Dashboard UI and metric enhancements

### Changed
- Project renamed from Server Inventory to RackMap

### Fixed
- Service import 403 errors and UI crashes
- CPU/RAM column handling and GPU field synchronization on update
- Background polling hardened against invalid ports

[Unreleased]: https://github.com/deziss/rackmap/compare/v1.11.1...HEAD
[1.11.1]: https://github.com/deziss/rackmap/compare/v1.11.0...v1.11.1
[1.11.0]: https://github.com/deziss/rackmap/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/deziss/rackmap/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/deziss/rackmap/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/deziss/rackmap/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/deziss/rackmap/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/deziss/rackmap/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/deziss/rackmap/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/deziss/rackmap/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/deziss/rackmap/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/deziss/rackmap/compare/v1.1.2...v1.2.0
[1.1.2]: https://github.com/deziss/rackmap/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/deziss/rackmap/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/deziss/rackmap/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/deziss/rackmap/compare/v0.8.0...v1.0.0
[0.8.0]: https://github.com/deziss/rackmap/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/deziss/rackmap/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/deziss/rackmap/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/deziss/rackmap/releases/tag/v0.6.0
[0.5.0]: https://github.com/deziss/rackmap/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/deziss/rackmap/compare/v0.2.0...v0.4.0
[0.2.0]: https://github.com/deziss/rackmap/releases/tag/v0.2.0
