# Files (T5) — storage-agnostic file roots and the file browser

**Status: core (wave 1) + edit & version store (wave 2) + mutations and pure-JS
archives (wave 3).** What ships: the `FileRoot` model, one VFS seam over three
backends, the read/browse/download API, the `/files` page — plus a text editor
with a **local, content-addressed version store** ("history"), server-side diff,
delete markers, restore, pinned versions, and an age/count retention sweeper
([Version store](#10-version-store-wave-2)) — plus mkdir/rename/copy/move/delete/
batch/upload, `compress`/`extract`/`download?as=` with no `tar` or `gzip` in the
container, and the mutation dialogs in the browser
([Compress, extract and mutations](#12-compress-extract-and-mutations-wave-3))
— plus **name search with filters**, a live walk inside server-owned budgets
that says so when it could not finish
([Search](#17-search-the-fm-search-wave)).
What is still planned on top of it (a search **index**) is listed under
[What this is not](#what-this-is-not) — those waves are the reason the
seams below look slightly over-specified for a "file listing page".

Files turns directories an operator has explicitly blessed into browsable,
downloadable, RBAC-gated roots. It is **not** a general-purpose file manager,
a web shell, or a sync client, and the design says so where it costs
convenience.

---

## 1. Concepts

| Concept | Meaning |
|---|---|
| **FileRoot** | A named, tenant-scoped row (`file_root`) that exposes exactly one location: a `local` directory, an `s3` bucket prefix, or an `ssh` server path. Admins create them (`file.manage`); everyone with `file.read` browses the enabled ones. |
| **VFS** | The one interface all three backends implement (`apps/api/src/lib/files/types.ts`): `list` / `stat` / `readBytes(path, max)` / `open()` / optional `write` / `mkdir` / `rename` / `copy` / `remove`. Routes and every later wave talk only to it. |
| **Capabilities** | Per-adapter truth, not aspiration: `ranges`, `cas`, `virtualDirs`, `external[]`. The UI and any later wave branch on them instead of discovering failures. |
| **NFC key vs. original bytes** | Every entry carries `path` (NFC — the key to hash/store), `utf8Name` (the backend's raw bytes — the string for I/O and downloads) and `name` (NFC — for display). One file must never become two version rows because APFS returned NFD. |

## 2. The three backends at a glance

| | local | s3 | ssh |
|---|---|---|---|
| Containment | layered jail (`resolveWithin`, §4) | pinned prefix inside the store's own prefix | sftp `lstat` per component under the registered base |
| Symlinks | listed with their target as metadata; **never followed, never readable** | n/a (keys don't link) | listed as links; never followed |
| Writes | atomic temp+rename, optional CAS (`sha256:`) | full-object PUT; **no CAS** | sftp write; **no CAS** |
| `mkdir` | real directory | **documented no-op success** (markers would pollute the bucket) | real directory |
| `rename` | atomic | **copy + delete, not atomic** (so `copy` is a separate method) | sftp rename |
| `copy` | yes | GET+PUT through the seam (v1) | **not supported** — refuses, honestly |
| "Directories" | real | **synthesized** `virtualDir: true` entries with `bytes: null`, `mtime: null`, `etag: null` — never a fabricated 0-byte dir | real |
| External binaries inside RackMap | none | none (SigV4 is in-process HTTPS) | none — and on the host it requires the **remote SFTP subsystem**; a server that only offers `exec` is refused with a typed error. RackMap never installs anything, anywhere. |
| Extra binaries required | none | none | none (sftp is part of OpenSSH's sshd, but it is a *remote* requirement: declared in `capabilities.external[]` with `where: "remote-host"`) |

The API container is `node:24-alpine` plus `postgresql18-client` and
`openssh-keygen` — nothing else. Core therefore shells out to **nothing**: no
`tar`, no `gzip`, no `rsync`. Anything that would need a binary is a
`capabilities` lie waiting to happen, so it is not in core.

## 3. Enable it

Eight variables, all defaulted OFF — see
[CONFIGURATION.md](CONFIGURATION.md) for the full text. The minimum:

```bash
FILES_ENABLED=true
FILES_ROOT_ALLOW_DIRS=/srv/rackmap-files   # absolute, comma-separated parents
```

With `FILES_ENABLED=false` every `/api/v1/files*` route answers a bare 404,
`/me` reports `features.filesEnabled: false`, and the sidebar entry is hidden:
an install without the feature exposes nothing about it existing.

`FILES_ROOT_ALLOW_DIRS` is the blast-radius control: a `local` FileRoot may
only be registered — **and re-opened, every time** — under one of those real
directories. Rotating the allow-list takes effect without a restart because
the saved path is re-resolved on every open; roots that fall out of it keep
existing (404 on bytes, `baseAllowed: false` in the DTO) instead of silently
deleting themselves.

## 4. The `local` jail (the part to read if you read one section)

`sanitizeRelativePath` → `resolveWithin` → `O_NOFOLLOW`, three layers, and the
rules are deliberately boring:

1. **L1, lexical, reject-based.** NUL/control/bidi/zero-width, backslashes,
   absolute paths, drive letters, double-encoded separators/dots: refused.
   `..` is **resolved if it stays inside** (`ok/../ok.txt` → `ok.txt`, the
   author's intent) and **rejected if it would leave** — it is never silently
   *stripped*, because stripping turns `../../etc/passwd` into
   `etc/passwd` **inside** the jail, which hides an attempt instead of ending
   it.
2. **L2, per-component `lstat`.** Every path component between root and target
   is `lstat`ed and **any symlink component is a hard refusal**, at any depth.
   The corpus case: `jail/sub → /etc`, then a request for `sub/passwd` → 403,
   whether or not `/etc/passwd` is readable by the service account.
3. **L3, realpath containment.** The deepest existing ancestor (and the target
   when it exists) must realpath inside the root's realpath.
4. **L4, `O_NOFOLLOW`** on every file open, closing the swap-the-name window.

**Honest residue:** Node has no `openat2(RESOLVE_BENEATH)`/`openat`-relative
API, so between L3's check and L4's open there is a TOCTOU window in which an
attacker who can *already write inside the root as the RackMap user* can swap
a component. `O_NOFOLLOW` covers the final component; the window on ancestors
is documented, not fixed. If an ancestor's parent is owned by the service
account, containment in v1 is "very probably"; make roots world-readable and
service-write-only and it is that much stronger. Files roots should never be
a directory the service's *users* (not process) write into.

Why so strict: RackMap ships behind proxies, on shared hosts, and next to the
postgres data dir. A `..` parser bug in a product with SSH credentials in the
same process is a support ticket titled "we own your fleet". Precedent, same
posture: **Filebrowser's `ScopedFs`** (rejects symlink traversal, added after
a real CVE chain) and **rsync 3.4's default-deny `--insecure-links`** (writing
outbound symlinks must now be opted into). This module refuses by default for
the same reason.

Registration-time refusals (a separate, cheaper layer): base must be absolute,
no `~`, must sit inside an allow-listed parent's realpath, must not itself be
a symlink, not `/proc|/sys|/dev|/run|/boot` (even if those are allow-listed).
ssh bases additionally refuse `/etc/ssh`.

## 5. Permissions (RBAC)

| Verb | Grants | Roles |
|---|---|---|
| `file.read` | list/stat/tree/search inside enabled roots | viewer, editor, admin |
| `file.download` | `/download` bytes incl. ranges | viewer, editor, admin |
| `file.write` | upload/mkdir/rename/delete where the root allows it | editor, admin (wave 2 routes; the verbs exist now) |
| `file.manage` | create/edit/delete FileRoot rows, `POST /probe`, the defaults picker | admin |
| `file.backup` | reserved for the transfer wave (rsync/backup jobs) | admin (granted now, unused in core) |
| `file.command` | generate transfer commands + mint pull tokens for a root (wave 4) | admin |
| `server.read` | `GET /servers/:id/mounts` only — the mounts view reuses the **server** permission, not a new `file.*` verb, because it asks RackMap "what does this host you already manage have mounted?", not "may I browse this root?" | viewer, editor, admin |

A root-level `readOnly` switch subtracts write verbs *per root*: `file.write`
plus a read-only root still refuses, and the DTO's `capabilities.write`
already reports false so forms can grey out instead of failing.

Downloads and jail refusals are audited (`file.download`, `file.read_denied`,
category `security`); every FileRoot mutation is audited with the config,
never with base paths beyond what the operator just stored.

See [rbac.md](rbac.md) for the matrix rows.

## 6. HTTP surface

| Route | Permission | Notes |
|---|---|---|
| `GET /api/v1/files/roots` | file.read | picker list, static capabilities per kind |
| `GET /api/v1/files/roots/defaults` | file.manage | allow-dirs (+mounted), s3 configs, ssh servers for the form |
| `POST /api/v1/files/roots` | file.manage | kind-conditional body (discriminated union), 201 |
| `GET/PATCH/DELETE /api/v1/files/roots/:ident` | read / manage / manage | `:ident` = id or slug; kind immutable; tenant-scoped (cross-tenant → 404) |
| `POST /api/v1/files/roots/:ident/probe` | file.manage | one-page live listing; stores only `ok\|error` + scrubbed message |
| `GET /api/v1/files/r/:ident/list?dir=&token=&limit=&hidden=` | file.read | one level + continuation token |
| `GET /api/v1/files/r/:ident/stat?path=` | file.read | `path=` (empty) returns the root itself |
| `GET /api/v1/files/r/:ident/tree?path=&depth≤4&entries≤500` | file.read | bounded DFS for the file map; `truncated` flag |
| `GET /api/v1/files/r/:ident/search?dir=&q=&type=&ext=&minBytes=&maxBytes=&mtimeAfter=&mtimeBefore=&hidden=&sort=&limit=&cursor=` | file.read | bounded name search + filters over a subtree; `nextCursor` + `budgetStopped` (§17) |
| `GET /api/v1/files/r/:ident/download?path=` | file.download | Range (single range; multi ignored), `FILES_MAX_DOWNLOAD_MB` → 413 before streaming |
| `GET/HEAD /api/v1/files/r/:ident/preview?path=` | file.read | **the only inline response in the app** — sniffed-type allowlist, 415/413, 304, Range; see §7 |
| `GET /api/v1/files/servers/:id/mounts` | server.read | read-only `df`+`lsblk` over SSH; devices are metadata; see §8 |
| `GET /api/v1/files/r/:ident/text?path=&versionId=` | file.read | UTF-8 text for the editor; `versionId` = `current` (default) or a version row. 415 binary, 413 over `FILES_TEXT_MAX_BYTES` (body carries a `download` escape hatch) |
| `PUT /api/v1/files/r/:ident/text?path=` | file.write | Save with `If-Match: "sha256:…"` CAS. No `If-Match` → **428** (fresh token in the error body); mismatch → **409** with yours/theirs ids |
| `DELETE /api/v1/files/r/:ident/text?path=` | file.write | Writes a S3-style **delete marker** (the version history stays) and removes the backing file on local/ssh. `If-Match` optional ( mismatch → 409); deleting twice is `already`, not 404. `readOnly` root → 409 |
| `GET /api/v1/files/r/:ident/versions?path=&before=&limit=` | file.read | History page, newest first; marker rows carry `op: "delete-marker"` |
| `GET /api/v1/files/r/:ident/versions/diff?path=&a=&b=` | file.read | Server-side unified diff (`structuredPatch` + stats), 409 if either side is a marker, 415 if binary, 413 over the text cap. `Cache-Control: private, immutable` |
| `GET /api/v1/files/r/:ident/versions/:verId` | file.read | One version's metadata (content via `/text?versionId=`) |
| `GET /api/v1/files/r/:ident/versions/:verId/raw` | file.read | Immutable raw bytes of one version; `Cache-Control: private, immutable, max-age=31536000`, attachment-only headers like `/download` |
| `POST /api/v1/files/r/:ident/versions/:verId/restore` | file.write | Replays those bytes as a **new** version (`op: "restore"`, `causeVerId` set). Refused on `s3` roots. CAS against current like a save |
| `POST /api/v1/files/r/:ident/versions/pin` | file.write | `{path, versionId, keepForever}` — exempt a version from pruning and GC |
| `POST /api/v1/files/r/:ident/versions/prune` | file.manage | Runs the retention + GC sweep now (all roots; the root in the path only gates authorization and the audit row). Counters: `versions`, `blobsDeleted`, `bytesReclaimed`, `blobsDeferred` |
| `GET /api/v1/files/r/:ident/permissions?path=&asRoot=` | file.read (**+ server:sudo** with `asRoot=true`) | Mode, ownership, ACL, attributes, SELinux, capabilities, parent chain; see §18 |
| `POST /api/v1/files/r/:ident/permissions` | file.write (**+ server:sudo** for escalating changes) | Change them for 1–50 paths; 207 with per-path results on partial failure; §18 |
| `POST /api/v1/files/r/:ident/permissions/check` | file.read **+ server:sudo** | Effective access of one Linux user to one path; §18 |
| `POST /api/v1/files/servers/:id/sftp-setup` | file.manage **+ server:update** | One-click hardened SFTP-only account + chroot + auto file root; see §16 |
| `GET /api/v1/files/servers/:id/sftp-setup` | file.read | Status of a past setup (never any private key material); §16 |
| `DELETE /api/v1/files/servers/:id/sftp-setup` | file.manage **+ server:update** | Tear the setup down (`?deleteAccount=true` to remove the account); §16 |

Download responses always carry: `Content-Type` = `guessMimeType` (html/xhtml/
svg/xml are **downgraded to `application/octet-stream`** — the browser must
never execute a browsed file in RackMap's origin), `Content-Disposition:
attachment` with sanitized `filename` + RFC 5987 `filename*`,
`X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and
`Accept-Ranges`. Nothing in this table except `/preview` answers `inline`, and
`/preview` only ever answers inline for types it sniffed out of the bytes (§7).

## 7. Previews and the gallery (wave 2)

The browser can now *show* a file, which is a different security problem from
handing it over as a download. Only one route answers `inline`:

```
GET /api/v1/files/r/:ident/preview?path=<file>
```

**The type is decided from the bytes, not from the name.** `lib/files/sniff.ts`
matches magic signatures; `decideInlineType()` in `modules/files/preview.routes.ts`
turns that into exactly one of "inline as this type" or "refuse, here is the
download URL". Consequences worth stating out loud:

- a text script named `photo.png` is **refused**, never announced as `image/png`;
- real PNG bytes named `notes.txt` are announced as `image/png` — that is what
  they are, and lying about it to keep the extension authoritative would be
  stranger;
- the announced type is always one from `INLINE_MIMES`: images
  (png/jpeg/gif/webp/bmp/tiff/x-icon/avif), video (mp4/webm/quicktime), audio
  (mpeg/ogg/flac/wav/mp4/aac/opus/aiff), `application/pdf`, and — for a name on
  the textual list whose bytes decode as clean UTF-8 — `text/plain`, `text/csv`
  or `application/json`. Text is decided by extension *plus* a UTF-8/control-byte
  check, never by "the bytes happened to look printable".

**Never inline, whatever the bytes say**: `text/html`, `xhtml`, `xml` are not on
the allowlist, and the *names* `.html` `.htm` `.xhtml` `.xml` `.svg` are refused
inline even when the first 8 KiB is clean text — a probe window is not a document
scan. `apps/web/src/components/files/media-kinds.ts` keeps a mirror of this list
client-side, so a cached or proxied `text/html` response renders as a download
card rather than as text.

**SVG: scanned, and refused rather than rewritten.** An `.svg` is inline only when
a static scan finds no `<script>`, no `on*=` handler, no `foreignObject`, no
`<iframe>/<embed>/<applet>`, no `<!DOCTYPE` (entity risk), no `javascript:` URL,
no remote `xlink:href`/`href` and no `url(http…)`/`<font>` remote resource, **and**
the closing `</svg>` is visible inside the probe window. We deliberately do not
sanitize: silently editing an operator's file would make RackMap the author of
bytes nobody saved (and would break every checksum around it). Hostile or
unverifiable SVG downloads, with the reason in the 415 body. A clean SVG gets the
strictest policy in the app — `Content-Security-Policy: default-src 'none';
sandbox` — and the web layer only ever mounts it inside an `<img>`; never
`dangerouslySetInnerHTML`, never `<object>`. The scan is defence in depth, not the
reason the file is trusted.

**Headers on every inline response**: `X-Content-Type-Options: nosniff`, CSP
`sandbox` + `default-src 'none'`, `Cross-Origin-Resource-Policy: same-origin`,
`Referrer-Policy: no-referrer`, `X-Frame-Options: SAMEORIGIN`, `Content-Disposition:
inline` with sanitized `filename` + RFC 5987 `filename*`, `Cache-Control: private,
max-age=300`, `Accept-Ranges`, and `X-RackMap-Root: <slug>` — a slug, never a host
path. Symlink entries and s3 `virtualDir` prefixes refuse before any read, and a
jail refusal audits as `file.read_denied` with `via: "preview"`.

**Bounded before the read, not during it**: over `FILES_MAX_PREVIEW_MB` the answer
is `413 {code:"PREVIEW_TOO_LARGE", download, maxBytes, bytes}` with the file never
opened; `If-None-Match` returns 304 before any read (ETag is an **opaque validator**
— a multipart s3 ETag is never presented as a content hash); one `Range` gives
206/416 so media seeking works; a client that walks away cancels the stream, so an
abandoned 900 MB video does not keep draining.

**Gallery and lightbox are deliberately dull about guessing.** Thumbnails are
fetched for plain image files only (never for prefixes, symlinks or videos), at
most 24 in flight per folder. Text renders read-only in a `<pre>` capped at 2000
lines. `kindOf()` in `apps/web/src/components/files/kinds.ts` keeps the verdicts
fm-core published — its return values are unchanged, `media-kinds.ts` layers on
top — so the parallel editor slice sees exactly the contract it was written
against.

## 8. Mounts and block devices (read-only, agentless)

The honest answer to "can RackMap show block or other types of files?" is: it can
show you what a server has mounted and what devices it has, and it will not
pretend a raw disk is a folder.

```
GET /api/v1/files/servers/:id/mounts[?refresh=true]     (server.read)
```

One SSH session, running the two commands the rest of RackMap already runs —
`LC_ALL=C df -P -B1` and `LC_ALL=C lsblk -b -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE`
— nothing else. The session is opened through the same `connectToServer()` seam the
Terminal and metrics features use, closed afterwards, hard-floored at
`FILES_SSH_TIMEOUT_MS + 5000`, and capped at 4 MB of output. **No collector is
installed and no code path here writes anything**; `MOUNTS_CMD` contains no
write-capable redirection and no mutating verb, and there is a test asserting that.

**Framing is paranoid on purpose.** Each output line is `base64 -w0`'d between
`===DISK===…===DISKEND===` and `===BLK===…===BLKENDE===`, so a mountpoint that
literally contains `===DISKEND===`, a locale warning printed by the shell, or a
CRLF game cannot forge or shift a row; there is a fixture for exactly that
filename. `LC_ALL=C` keeps the columns stable across locales.

**What is shown and what is hidden.** `df` and `lsblk` are joined on *mountpoint*
(df reports `/dev/sda1`, `lsblk -d` reports `sda`, so a device-name join would
match almost nothing), which is how a filesystem row gains a FSTYPE that `df -P`
does not carry. Kernel-interface filesystems (`tmpfs`, `overlay`, `cgroup2`,
`squashfs`, …), sources that are not storage (`none`, `fuse.*`, anything with no
`/` or `:`), mountpoints under `/proc` `/sys` `/dev` `/run` `/boot` `/snap`, and
container-managed trees (`/var/lib/docker/…`, `/var/lib/kubelet/…`) are filtered
out of `entries` — RackMap refuses to register a root there anyway, so a "Browse"
button on such a row would be a lie. **Raw devices appear in `devices[]` with
`browsable: false`, always metadata.** The "Browse this mount" action is a
deep-link into the root form; registering still goes through `file.manage` and
re-runs the same refusals server-side.

**Failure honesty**: if either half of the probe fails, `transport` is `partial`
with a note naming what is missing (`df failed; sizes shown are unallocated device
totals…`); if both fail it is an error, never an empty 200 that looks like a server
with no disks. Notes pass through `safeErrorDetail`, so a credential cannot ride
along. Results cache per server for 60 s with a 5 s anti-stampede floor even for
`?refresh=true`, and a stale good snapshot keeps rendering under an error banner.

## 9. Wave-2 contract (if you are building on this)

`apps/api/src/lib/files/types.ts` is the contract file; re-read it before
importing anything else. Rules wave 2 may not break:

- writes accept `VfsWriteOpts.expectedHash` — `undefined` = overwrite always,
  `"sha256:<hex>"` = compare-and-set (local only today — `capabilities.cas`),
  and a mismatch is `VfsConflictError` → 409. The version store keys on the
  **NFC path** and stores the **`sha256:` content hash**, which is exactly what
  `expectedHash` wants on `local`. Never treat an s3 ETag as a content hash:
  multipart ETags (`"-N"`) are not MD5s of the bytes.
- buffered reads only via `readBytes(path, max)` with a real `max`; anything
  that might meet a 4 GB file uses `open()` (streams). This box has 14 GB total.
- `virtualDir` entries cannot be renamed, emptied, deleted or restored onto.
- sftp servers without the SFTP subsystem fail with `VfsNotSupportedError`:
  show it, do not "retry with exec". There is no exec fallback anywhere, and
  that sentence is a test, not a vibe.

## 10. What this is not

- **Not** a general-purpose editor — the text editor (wave 2) covers
  UTF-8 text up to `FILES_TEXT_MAX_BYTES` per file with per-file history;
  anything binary, larger, or needing multi-file transactions is out of scope
  (download, edit on the host, re-upload).
- **Not** a transfer/sync tool — wave 3 added per-entry copy/move and pure-JS
  archives (§13), wave 4 hands you rsync-class commands to run yourself instead
  of proxying bytes (§14), and wave 5 added **scheduled backup jobs** (§15): a
  filter-bounded copy from one root to another, on a cron, verified before it
  claims success. What it still is not: rsync *inside* RackMap, resumable or
  queued ad-hoc transfers, or cross-root move. Capabilities and copy/rename
  separation exist precisely so each backend can be honest about what it did.
- **Not** a block-device browser — `/servers/:id/mounts` answers what exists,
  and `browsable: false` on raw devices is a policy, not a missing feature
  (§8). There is no code path that reads bytes off `/dev/sdX`.
- **Not** an SVG sanitizer — hostile SVG is refused, never rewritten (§7).
- **Not** a search index — `/search` (§17) walks the root live on every query,
  under budgets, and `tree` stays bounded by design (depth ≤ 4, entries ≤ 500).
  Ranking, relevance scoring, content/full-text search and cross-root queries
  need the index, which no wave has shipped; the index will sit on `FileRoot`,
  not on top of the browse API.
- **Not** an S3 editor illusion: no empty dirs, no CAS, renames that can
  interleave with readers. `capabilities` says so per row.
- **Not** a way to read RackMap's own config or secrets: the app's directories
  are not in any allow-list by default, `.env` names are never logged, and the
  probe/audit strings go through `safeErrorDetail`.

## 11. Limitations worth knowing before filing an issue

- Symlinks are metadata-only everywhere (read/list/serve are refusals, not
  resolutions). If your legitimate use case is "expose a data dir that is
  *behind* a symlink", register the *real* path as the root.
- `tree` walks one `list()` per directory: fine for UI maps, wrong for a
  million-file crawl — a search is the same walk, which is exactly why it
  carries the `FILES_SEARCH_*` budgets and reports `budgetStopped` instead of
  finishing (§17). An index would be the fix, and no wave has built one.
- The `s3` listing simulation and the real `delimiter=/` path are separate
  code paths tested to agree; if a third object store returns weird
  `CommonPrefixes`, the simulation tests will keep the fallback honest.
- `ssh` roots need sshd's SFTP subsystem on the target and the same credentials
  the Terminal feature uses; agent/key resolution is unchanged. Browses reuse
  the authenticated connection through a keep-alive pool
  (`FILES_SSH_POOL_*`, `FILES_SSH_POOL_ENABLED=false` restores a fresh
  connection per call). Reuse re-verifies the pinned host key, the server
  row's `updatedAt` (credential edits) and soft-deletion on every operation —
  an endpoint without a host-key pin is never pooled. See `lib/files/ssh-pool.ts`.
- Range requests on `s3` require `ObjectStore.getRange` (the standard S3
  adapter has it; the `FsObjectStore` fallback does not, and the capability
  flag reflects reality per built store).

## 12. Version store (wave 2)

Editing a file through `/files` never overwrites history. Every accepted write
becomes an immutable **version row** (`FileVersion`) plus a **content-addressed
blob** under `FILES_PRIVATE_DIR/versions/blobs/ab/cd/<sha256>` (or, if you
opted in, the same objects in an S3-compatible bucket — §12.1). sha256 of the
content is the address; two files with identical bytes share one blob; racing
writers collide instead of corrupting; and `readBlob` re-verifies the hash on
every read, so one flipped byte is a `BlobIntegrityError`, never a
silently-altered "version".

**Why local blobs when the root may be S3 or SSH?** The requirement was
"version store in local storage, not on the server": RackMap's history is
RackMap's own data, one code path for all three backends, and it survives a
bucket/prefix that gets repointed or a host that gets decommissioned (as long
as the rows exist — see limits). The backing store still holds exactly one
current copy per file; we never dirty it with version traffic — a FileRoot's
bucket is not where RackMap keeps its own history. `local` remains the default;
`FILES_VERSION_STORE=s3` (§12.1) is for installs whose reason for wanting
history off the container's disk is exactly the disk it would otherwise sit on.

**The S3 mapping is deliberate** — if you know bucket versioning you already
know this store:

| S3 | here |
|---|---|
| object version | `FileVersion` row (`op: put`), immutable after insert |
| delete marker | `op: "delete-marker"` row: `blobRef` null, `bytes` 0; `/text` answers 404, history still lists |
| current version | `FileEntry.currentVerId` pointer — a row the routes CAS under `SELECT … FOR UPDATE` |
| `NoncurrentDays` | `FILES_VERSION_KEEP_DAYS` (age rule; 0 disables it) |
| `NewerNoncurrentVersions` | `FILES_VERSION_KEEP_COUNT` (count rule; 0 disables it) |
| lifecycle async deletion | the separate nightly **GC sweep** — retention decides *today*, GC deletes only blobs that have been un-referenced longer than `FILES_GC_GRACE_MINUTES` |
| `ObjectLock` retain | `keepForever` per version (pin route): never pruned, never GC'd |
| `If-Match` / S3-If-Match | `expectedHash` CAS: `If-Match: "sha256:…"` on `PUT`/restore |

`hash == address` also buys dedup: saving identical bytes returns
`status: "unchanged"` and creates **no row**; a backup-job writer that rewrites
the same `config.json` every five minutes therefore costs one row, ever.
(`FILES_VERSION_MIN_INTERVAL_SEC`, default off, additionally debounces changed
machine writes; a manual editor save is never debounced — an operator expects
their save to count.)

**What `expectedHash` does.** A save must present the token it read
(`GET /text` returns it as the file's `etag`). Unknown token → **428** with a
fresh token in the body (this is the "blind overwrite" class of bug, made
unrepresentable). Stale token → **409** with `{yourHash, currentHash,
currentVerId}` — the editor shows "yours / theirs / diff" instead of silently
picking a winner. The final compare is a conditional UPDATE inside the same
transaction that claims the pointer, so two racing saves produce exactly one
winner even with no prior read. If the remote write then fails (ssh host gone
mid-save), the attempt is rolled back and the client gets **503** — the
pointer, the row and the world agree.

**Restore is replay, not time travel.** `POST …/versions/:id/restore` reads
those bytes (sha256-verified) and commits them as a *new* current version with
`op: "restore"` and `causeVerId` pointing at the ancestor — history stays
append-only, and the restored version is protected from the age/count rules
along with its ancestor (you cannot prune your way into losing what a restore
just relied on). Restore onto an `s3` root is refused: the bucket has its own
versioning, and superimposing two histories on one key helps nobody. The same
CAS rules apply, so a restore cannot steamroll a concurrent save.

**Retention.** `POST …/versions/prune` (file:manage) runs the same pure plan
the nightly cron (`FILES_PRUNE_CRON`) runs: protect the current pointer, the
newest real version under a delete marker, pins, and restore causality; then
apply the count rule and the age rule to the rest. Rows survive; only
un-referenced **blobs** are garbage-collected, and only after the grace window
— so a crash between "decide" and "delete" loses nothing, and `GET
…/versions/:verId` can honestly report `blobPresent: false` instead of lying
about bytes that are gone. `FILES_STORE_MAX_BYTES` is the last-resort budget:
when the store exceeds it, the sweeper drops oldest-protected-exempt versions
until it fits (current versions and pins are never touched).

### 12.1 Where the blobs live: `FILES_VERSION_STORE=local|s3`

The store above can sit on the API's disk (the default, `local`, and the only
behaviour until this switch existed) or in a **self-hosted S3-compatible
endpoint** — a bucket behind RustFS, MinIO or Ceph RGW. `lib/version-store.ts`
is the seam every version service imports; it dispatches on the variable and
nothing above it knows which medium is live.

**What does not change under `s3`:** the layout is
`<prefix=versions>/<hash[0:2]>/<hash>` with raw bytes as the object, sha256 is
still the address, `putBlob` still reports a re-save of identical bytes as
`deduped` without rewriting (so a dedup hit never buys a blob a fresh GC grace
window), **`readBlob` re-hashes what the endpoint returned and raises
`BlobIntegrityError` on a mismatch**, a HEAD miss is the same
`{present: false, bytes: null, mtimeMs: null}` as a stat miss, `deleteBlob`
still answers `false` when there was nothing to delete, and the GC grace window
is measured from `Last-Modified`. A refusal or an unreachable endpoint is
deliberately **not** reported as "this blob is gone" — a GC sweep reading a
transient 403 as an absent object is how you lose history.

One honest difference: `blobStream` **buffers** over S3 instead of streaming. A
version blob is capped at `FILES_VERSION_MAX_BYTES` and the editor refuses
`FILES_TEXT_MAX_BYTES` (2 MB default), so the object is fetched once, verified,
and then handed out as a readable over the verified buffer. That is stricter
than mid-air verification — no byte that failed the hash is ever exposed.
`blobStream` is therefore `async` in the seam (the disk original is sync); it
has no production caller today.

**What switching is NOT: a migration.** Existing local blobs stay on disk and
become unreachable while `s3` is in effect — their version rows keep listing in
history and honestly report `blobPresent: false`, and `GET …/raw` fails the way
it does for any collected blob. Going back to `local` restores them. Copying the
history across is an out-of-band operation with your own S3 client, done while
RackMap is stopped, because the layouts differ by one level: the disk store uses
`blobs/ab/cd/<hash>` and the bucket uses `<prefix>/ab/<hash>`. There is no
built-in copy command and no `sync` one-liner that does it in one step — a plain
`aws s3 sync` of `blobs/` into `versions/` lands the objects at
`versions/ab/cd/<hash>`, which is a layout only `putBlob` writes and nothing
reads. Copy with a short script that renames each path as it uploads (two
segment levels in, one out), then verify the count and total size against the
source directory (`storeUsage()`/`listBlobs()` in `lib/version-store.ts` are what
the GC sweep uses, and a prune run reports the blob count it can see). If you
would rather not write that script, the honest option is to accept that
pre-switch history is unreachable and start the new store fresh.

**The env contract** (all of it is in `docs/CONFIGURATION.md`):
`FILES_VERSION_STORE`, and when it is `s3` the five required
`FILES_VERSION_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY_ID,SECRET_ACCESS_KEY}`
plus optional `FILES_VERSION_S3_FORCE_PATH_STYLE` (default true) and
`FILES_VERSION_S3_PREFIX` (default `versions`, never empty — a shared bucket
stays scoped, so the GC sweep cannot see objects that are not ours). This is
**env-only infra config on purpose**: unlike the T3-B backup/artifact object
store, which is a Settings-managed DB row with a sealed secret, the version
store has to be resolvable at module load with no database round trip, because
it sits under every version read.

**Reaching it** is RackMap's own SigV4 client (`services/object-store/s3.ts`,
no AWS SDK) through the `objectstore` SSRF rule. List the endpoint's hostname on
`OBJECTSTORE_OUTBOUND_ALLOWLIST` — an allowlisted host is exempt from the
https-only and private-address rules, so `http://rustfs:9000` on the compose
network works without opening `OBJECTSTORE_OUTBOUND_ALLOW_PRIVATE`/`_ALLOW_HTTP`
(which are shared with the T3-B store — leave them false). The compose file
defaults the allowlist to `rustfs`; if you set it yourself, keep that name in.

**RustFS notes** (the bundled optional service, verified against 1.1.0 before
shipping): image pinned `rustfs/rustfs:1.1.0`; single node takes one argument,
`/data`; S3 API 9000, console 9001; its credential variables are
`RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY` (not MinIO's `MINIO_ROOT_*`), and the
docs warn against the built-in `rustfsadmin` pair; it runs as uid 10001, so a
**named volume** at `/data` is what avoids a host-side chown; readiness is
`GET :9000/health/ready` (which is what the compose healthcheck and
`depends_on: service_healthy` use). **RustFS does not create a bucket on the
first PUT** — a write against a missing bucket fails with "the bucket does not
exist", so create `rackmap-versions` from the console (`:9001`) or with any S3
client before opting in.

**Honest limits.**
- Versioning is **per file**, not a snapshot: a rename on disk (or through the
  terminal) moves the path key, and a new path starts a new history at `seq 1`.
  The rows under the old key survive until retention removes them.
- Paths are keyed by **NFC** sha256 of the root-relative path. A filesystem
  that hands you the NFD spelling of `été.txt` is the other filename — its own
  history. This follows the wave-1 jail rule (the key is never a display name).
- Versions ride the root: `FileEntry` cascades on root delete, so removing a
  root in the UI removes its pointers and version rows (blobs go via the GC
  sweep). A version outlives a *file* deleted on the host — never a root
  deleted in RackMap.
- ssh roots: the CAS token is our own last-known `sha256`, not the host's —
  someone editing the file *outside* RackMap between your GET and PUT is an
  external race no ETag can see (the same caveat any "compare-and-set over
  SFTP" story has). Local/ssh: the content is re-read and diffed at commit
  time, so a same-bytes save is still deduped even after an external edit.
- The editor edits **text** only, up to `FILES_TEXT_MAX_BYTES` (2 MB default);
  binary is a 415 with a download suggestion, oversized is a 413 whose body
  carries the download URL and an `rsync`/`scp` hint. It is an ops config
  editor, not an IDE.

## 13. Compress, extract and mutations (wave 3)

This is the part the wave-1 capabilities existed for: `mkdir`, `rename`,
`copy`, `move`, `delete`, `batch`, `upload`, `compress`, `extract`, and
`download?as=<archive>` — all `file:write` (destructive included: `file:manage`
already means "you can delete a whole root", so a per-directory delete needing
a second role bought nothing), all audited as `file.<op>` with the scrubbed
path/counts, and all refused with 409 before any work when the root is
`readOnly`. One request touches exactly **one root**: there is no cross-root
move, and nopretence of a transaction across two backends.

Every one of them rides the same VFS seam as browse: the route asks the
adapter (`local` / `s3` / `ssh`) for the capability, and where the backend
cannot do the honest thing the response says so instead of faking it (§13.4).

### 13.1 Why the archiver is pure JavaScript

**RackMap's container has no `tar` and no `gzip`** — the API image is alpine,
and shelling out to either binary would mean either installing two more
programs with their own CVE history into the image or shipping a feature that
only works on a developer's laptop. Both are wrong. So:

- **inflate/inflateRaw/deflate** and raw **gzip/zstd** streams come from
  `node:zlib` (`Gzip`, `ZstdCompress`/`ZstdDecompress`, `gunzipSync`,
  `zstdDecompressSync`) — no dependency, and `maxOutputLength` gives the
  decompression-bomb ceiling for free.
- **ZIP** is the one permitted third-party piece: `fflate@0.8.4`. It is
  0 dependencies, MIT, ESM+CJS, and has no known advisories, unlike
  `adm-zip` (six published advisories — path traversal, zip-bomb DoS, others)
  and `decompress-zip`/`node-tar`-style wrappers, which is why the ban on
  `adm-zip` is written into the slice brief. fflate is used **buffer-first**
  (`Zip`/`Unzip` in stream mode where the boundary is natural) and every
  member length is capped independently of what the container claims.
- **tar** is hand-rolled: a USTAR reader and writer in ~400 lines
  (`lib/files/tar-ustar.ts`) with the odd parts pinned by tests — the
  `name`/`prefix` split, the octal field widths, the two terminator blocks,
  GNU long-name (`L`/`x`) and Pax (`x`/`K`) extension headers are recognised
  and **skipped with a reason**, not silently mis-packed. Writing a reader
  for a 512-byte fixed-format header is smaller and more auditable than
  depending on one.

The result is `apps/api/src/lib/files/archives.ts`, whose export surface is
what the next wave (compressed backups, `fm-jobs`) should call:
`archiveCaps`, `CapCounter`, `compressArchive(format, sources, caps?)`,
`planExtract({bytes, filename, caps?, stripComponents?, refuseLinks?})`
→ `writeExtraction(vfs, dest, planned)`, `collectStream`, `archiveFileName`,
`formatFromName`, `detectCompression`, `jailMemberName`. Nothing in it knows
about HTTP, tenancy, or which root it belongs to.

### 13.2 Formats

| Format | Pack | Extract | Notes |
| --- | --- | --- | --- |
| `tar.gz` | ✅ (default) | ✅ | Deterministic member order, mtime from the entry |
| `tar` | ✅ | ✅ | Extract needs a recognisable name (`.tar`, `.tar.gz`/`.tgz`, `.tar.zst`/`.tzst`, `.zip`); an unrecognisable one is a 422, never a guess |
| `tar.zst` | ✅ opt-in | ✅ | Needs `node:zlib` zstd — **Node ≥ 22.15**; below that, packing is a 422 `ARCHIVE_UNSUPPORTED` |
| `zip` | ✅ | ✅ | Deflate level 6 per member (`ZipDeflate`); members are streamed, never held whole |

The **container** is always decided by the *filename*, the **compression** by
the archive's own magic bytes: `.zip` must actually be a zip (a gzip-wrapped
zip is refused, because an exception to the name rule is where rot starts), and
a `.tar.gz` whose bytes are not gzip is reported as corrupt, not re-guessed. `refuseLinks`
skips nothing — it turns *any* skipped special member into a 422 for the whole
archive, which is what you want in a pipeline. Two
zstd rules worth stating plainly: `tar.zst` must never be the **only** copy of
anything (an archive you cannot open on an older runtime is a backup you do
not have), and extracts of zstd members are capped exactly like gzip ones
(`maxOutputLength` = the remaining extracted-byte budget).

Stored modes are normalised at **pack** time, not on the way out: directory →
`0755`, file → `0755` if the executable bit is set else `0644`. Setuid,
setgid, sticky and group/other permutations therefore never enter an archive
RackMap made, which is also why extracting a foreign one can *change* the
mode of what lands — the archive is not a permissions transport.

### 13.3 Extract is the dangerous half: what gets refused

Extracting an archive is the only place in Files where attacker-controlled
bytes decide **what paths get written**. The rules, in the order they run:

1. **zip-slip / jail escape (CWE-22)** — every member name goes through
   `jailMemberName()` → the same `sanitizeRelativePath()` jail as browse and
   download. Absolute paths, drive letters, UNC, control and bidi bytes:
   refused exactly as in the request plane.
2. **No rewriting, ever.** A name containing a `.`/`..` **segment** — even a
   "harmless" `a/../b` — is refused outright instead of being normalised, as
   is any name that changes when percent-decoded (`%2e%2e%2f` and its
   double-encoded cousins). An extraction tool that quietly renames what the
   archive stated is where differential bugs live.
3. **Symlinks, hardlinks, fifo/device/character members are skipped**, with a
   `{name, reason}` entry in `skipped[]` — inside the jail too: a symlink
   cannot escape the root, but RackMap will not create a link it cannot audit
   and cannot keep from being followed by *someone else's* later operation.
   `refuseLinks:true` turns every such member into a 422 instead.
4. **Counters, not claims (CWE-400)** — nothing trusts a header field. Sizes
   are counted while bytes cross a boundary, so a zip whose central directory
   lies about its inflated length stops at the first byte past the ceiling.

The caps, all resolved per call from env so one bad root cannot exhaust the
box (raise them only after reading what each defends against):

| Env | Default | Breach | Defends against |
| --- | --- | --- | --- |
| `FILES_MAX_ARCHIVE_BYTES` | 2 GiB | 413 `details.cap: archiveBytes` | Size of the archive itself, in and out (declared size is checked pre-read for extract) |
| `FILES_MAX_EXTRACTED_BYTES` | 4 GiB | `extractedBytes` | Sum of member bytes, checked against *declared totals* and again against *observed* bytes (zip bomb / 42-terabyte-gif class, CWE-409) |
| `FILES_MAX_ENTRY_RATIO` | 200 | `entryRatio` | Per-entry compression ratio, once an entry has enough bytes to judge |
| `FILES_MAX_ENTRIES` | 100 000 | `entries` | Inode/CPU exhaustion from a million-member archive |
| `FILES_MAX_DIRS` | 10 000 | `dirs` | Deep/wide directory-flood packs |
| `FILES_MAX_DEPTH` | 32 | `depth` | Path-depth abuse, and `PATH_MAX` failures mid-write; also the ceiling `tree` already uses |
| `FILES_MAX_MEMBER_NAME_BYTES` | 255 | `memberNameBytes` | Overlong names (Linux `NAME_MAX`), which fail half-way through a write |
| `FILES_EXTRACT_DEADLINE_SEC` | 300 | `deadline` | Wall-clock cap for one pack/unpack, checked between members |
| `FILES_MAX_UPLOAD_MB` | 512 | 413 `PAYLOAD_TOO_LARGE` | Per-request upload total, counted on observed bytes |
| `FILES_S3_RENAME_MAX_KEYS` | 5 000 | 409 | Bounded s3 prefix rename (§13.4) |

A breach is always 413 `ARCHIVE_LIMIT` with `details.cap` naming the knob, and
a cap hit **mid-pack never leaves a corpse at `dest`**: the pack stream feeds
the adapter's `write()` directly, so when the counter throws, the write errors
with it — and `local` in particular writes to a `.partial` sibling and renames
only on a clean finish, so there is no `dest` at all after an aborted pack
(over `ssh` a failed write leaves last-sent bytes at the name, exactly as a
truncated `scp` would; the response still says 413, never 201). The route
awaits the pack result *after* the write for the same
reason — a half-written archive can only ever be a failed request.

### 13.4 What "renamed" means per backend (the honest truth table)

| Operation | `local` | `s3` | `ssh` |
| --- | --- | --- | --- |
| `mkdir` | real `mkdir` | **no-op success** — no directory objects are invented (§2) | real `mkdir`, single level (the ops layer walks) |
| `rename` file | `rename(2)`, `atomic: true` | copy + delete, `atomic: false`; a crash in between leaves **both** objects (recoverable), which is why `copy` is a separate capability | `rename` over SFTP, `atomic: true` |
| `rename` dir | one call, `atomic: true` | bounded prefix copy+delete, `atomic: false`, `partial` if any key failed; **refused at 409** above `FILES_S3_RENAME_MAX_KEYS` rather than half-doing it | per-entry walk under the tree; not atomic as a tree |
| `copy` | read + write through `.partial`, `bytes` reported | server-side copy when the store supports it, streamed otherwise | streamed read+write |
| `delete` | unlink/rmdir after a per-entry emptiness check | prefix delete over real leaf keys only; a virtual dir is refused, never "emptied" | unlink/rmdir after listing |
| `upload` | O_EXCL `.partial` + rename | one PUT per file; no partially visible object | plain overwrite over SFTP |
| `compress` / `extract` | ✅ | ✅ (objects, not directories) | ✅ |

Two consequences are enforced in code, not prose: `virtualDir` entries are
**refused** for rename/move/delete (a synthesized namespace cannot be mutated),
and any response with `atomic: false` or `partial: true` is rendered by the UI
as a **warning carrying the per-item reasons** — never as a green success.
That is the entire purpose of 207 MULTI_STATUS here: "8 of 10 moved, these 2
failed" is a different fact from "moved".

### 13.5 Archived-in-place policy

`compress` writes its artefact inside the same root as its sources and
`extract` writes its members inside the root holding the archive. RackMap is
deliberately not an archive manager: it will unpack an archive you point at
(subject to every refusal in §13.3), but the primary, fully-supported flow is
**an archive RackMap made** — through `compress` or `download?as=`, whose
members came out of code that normalises modes, orders members deterministically
and never emits links. Foreign archives pay the full cost of the cap table and
often end with `skipped[]` populated; that is the correct outcome, not a bug to
route around. Removing the source after a successful extract is always a
**separate explicit** `delete` — the UI never chains the two, so a bad extract
still has its archive next to it.

### 13.6 Browser surface

The `/files` selection bar carries the mutation toolbar (new folder, rename,
copy, cut, paste, compress, extract, delete) and a create/upload bar appears
whenever the directory is writable; rows carrying an archive name offer
"Extract here" and "Download as .zip/.tar.gz" (`?as=`, one URL, `file:download`).
Dialogs are confirm-first: delete requires typing the confirmation word when the
selection is non-empty, extract shows a `dryRun` preview of exactly what would be
written (entries, dirs, bytes, skipped, duplicates), upload shows a per-file plan
with the size caps applied **before** a byte moves, and copy/paste reports
clashes up front. Every result envelope — including 207 partials — is displayed
verbatim with its reasons. Text is in en/de/fr/hi (`files.ops.*`).

## 14. Moving files with your own tools (wave 4 — transfer UI over the command engine)

RackMap browses, previews, edits and versions files. It deliberately does **not
run these commands for you.** Copying tens of gigabytes through the API process
would make RackMap a bandwidth proxy and a credential sink; instead the Files
dialog generates, for every selection, the exact `rsync` / `scp` / tar-over-ssh /
`rclone` / `aws s3` command that does the move — and you run it on a machine that
already has the tool. Grammar, safety flags and filter semantics are the ones
[docs/file-transfer-commands.md](file-transfer-commands.md) pins; the dialog is a
thin consumer of the same generator the docs test against.

**The three directions** (dialog tabs):

1. **Download (HTTP)** — direct `/download` links, `.tar.gz` for directories on
   `local`/`ssh` roots, and a `curl` block that authenticates with a **minted
   short-lived token** (below). No tool required anywhere; this is the shortest
   path for a handful of files on any root kind, including `s3` (bytes stream
   through RackMap's own bucket credentials — the bucket key never crosses the
   wire).
2. **Upload (HTTP)** — one file at a time through the existing VFS write path
   (same caps as everything else: the root's jail, `readOnly`, and the text/mut
   limits of the edit wave). Read-only roots never offer it.
3. **Commands** — a **peer** on the other end: a RackMap-managed server row, a
   literal absolute path on *the machine you will run the command on*, or
   RackMap's object store. The generated set moves trees *from/to the root*
   against that peer, with your filters compiled in.

**Command truth comes from RackMap rows, never from your request.** The request
body has no host/port/user/bucket/endpoint/credential field (`.strict()` refuses
one loudly); an `ssh` leg is a `serverId`, an `s3` leg is the tenant's own
`ObjectStoreConfig`. A caller can therefore never steer a generated command —
or an audit row — toward a machine or credential it is not entitled to.

**Placeholders: why they are never filled in.** Commands carry `${…tokens}` only:

| Token | Means | Where the value comes from |
|---|---|---|
| `${RACKMAP_SSH_KEY}` | identity file for the server's stored key | the file on the machine you run on (`$HOME/.ssh/id_ed25519`); RackMap stores the *basename* it expects, and if the key is a passphrase-protected password credential the command uses `-i` + asks for it interactively — a password **never** appears in any command, response or audit row |
| `${RACKMAP_SSH_PASSWORD}` | (never generated) | password auth over scp exists as `-o PreferredAuthentications=password` guidance, because no tool takes a password argument securely |
| `${RACKMAP_TOKEN}` | the pull token for the `curl` block | this dialog's mint button; shown once |
| `${AWS_ACCESS_KEY_ID}` / `${AWS_SECRET_ACCESS_KEY}` | aws-cli credentials | your own `aws configure`/profile — RackMap's bucket keys are never serialised into a command, and S3 commands address a **named profile or rclone remote** instead |
| `${RACKMAP_RCLONE_REMOTE}` / `${RACKMAP_AWS_PROFILE}` | named endpoint on your side | your `rclone.conf` / `~/.aws/config`; the endpoint/bucket that the *name* must stand for is printed above the command, resolved from RackMap's config |

**`--delete` policy.** The delete switch never emits a bare `--delete`: the plan
ships a dry-run twin first (`-n` / `rclone -i`) with `--max-delete=200` on the
executable twin, an amber warning band spells the rule out, and the switch is
*only* available with a selective filter or explicit paths (the
`hasSelectiveInclude` rule of the engine) — an unfiltered "mirror this root"
delete is refused by design.

**Filters are the same engine.** Chips/JSON applied in the file view are sent
verbatim to `parseFilterSpec()`, so the command's behaviour and the listing's
behaviour are the *same compiled predicate* — size/date filters on `rsync` even
travel as `--files-from` built with `find` in the preamble when the native flags
cannot express them. `scp` refuses filters instead of silently faking them; the
refusal is shown verbatim, not hidden.

**Requires and honesty.** Every command names the tools it needs on the machine
that runs it, and when RackMap's own container lacks one (`rsync` is not in
node:24-alpine) the plan says so in a callout: *"run this on your own machine,
on the RackMap host, or on the peer."* Commands whose tool set is fully absent
are never presented as if RackMap could execute them.

**The pull token.** `POST /api/v1/files/roots/:ident/transfer-token` mints a
`sk_…` credential through the existing API-keys seam: sha256-hashed at rest,
role-capped at `viewer`, scoped no further than your own `file.download`,
`FILES_TRANSFER_TOKEN_TTL_MIN` (default 15) minutes to live, at most 10 live
per user. It is **short-lived and revocable, NOT single-use** — revoke early at
Profile → API tokens (that is literally `DELETE /api/v1/api-keys/:id`). The raw
value appears in exactly one response body; audit stores only its 10-char
public prefix.

### 14.1 HTTP surface of this wave

| Route | Permission | Notes |
|---|---|---|
| `POST /api/v1/files/roots/:ident/transfer-commands` | file.command (+ file.download for downloads, file.write for uploads) | the plan: commands in run order, `refusals[]` verbatim, `requires[]`, preamble, placeholders, `deleteGuard`, `httpPull` |
| `POST /api/v1/files/roots/:ident/transfer-token` | file.command + file.download | shown-once `sk_…` token; audited as `file.transfer_token` with prefix+expiry only |

`file.command` audits the **redacted display text** of every command through
the same sanitizer the response passed through — "what the operator saw" and
"what the audit holds" are the same string (and neither can contain a secret
from a stored credential; `${…}` placeholders survive because they are the
command itself). Env vars for this wave are in
[CONFIGURATION.md](CONFIGURATION.md): `FILES_TRANSFER_ENABLED`
(tri-state over `FILES_ENABLED`), `FILES_TRANSFER_TOKEN_TTL_MIN`,
`FILES_TRANSFER_MAX_PATHS`.

## 15. Scheduled backups (wave 5 — backup jobs)

A **backup job** copies a SET of files or directories ("sources": a `FileRoot`
+ one or more root-relative paths) into another root ("destination"), on a cron schedule,
through a filter spec — either as a single compressed archive (`tar`,
`tar.gz`, `tar.zst`, `zip`) or as a direct per-file copy into a per-run
directory. Jobs are `FileBackupJob` rows with `FileBackupRun` history, admin-
managed (`file.backup`), readable by anyone with `file.read` — an on-call
viewer must be able to see "nightly-etc, last run failed", and start nothing.
The whole subsystem is off until `FILES_BACKUP_ENABLED=true` (under
`FILES_ENABLED`), and while off its routes answer 404, `/me` reports
`features.backupEnabled=false`, and the nav entry is gone.

### 15.1 The promise: what the preview showed is what the job copies

`lib/file-filters.ts`'s `compileFilter()` is the ONE filter engine (it is also
what wave 5's command generator translates). A job run and a UI preview share
code down to the generator: `backup-core.ts` `enumerateMatches()` is the walk
(the engine's `testAll` verdicts decide every entry, `prefixLive()` prunes
directories), `previewMatch()` is the same walk with a sample cap —
`runBackup()` and `POST /jobs/preview` are its two consumers. There is no
job-side matcher to drift. Each run additionally **snapshots the filter spec at
run-row creation**: editing a job later never rewrites what a past run thought
it was doing (each run row carries its own `filtersSnapshot`, shown in the runs
drawer).

The preview route is a read (`file.read`): it lists, it does not write, which
is what `file.read` authorises everywhere else in this module. A live form
therefore shows the job's own verdict — count, total bytes, sample paths,
`truncated`, `dirsPruned`, stopReason, `missing[]`, and `compileFilter.describe()`
verbatim (including the secret-material warning when a preset like `config` or
`certs` pulls in `.env*` or private keys).

### 15.2 Compressed vs direct; how `ok` is earned

- **Compressed** archives stream through `compressArchive()` (§13.1) with
  `archiveCaps()` — the same `FILES_MAX_ARCHIVE_*` counters that bind browser
  compresses bind job archives — into the destination root's VFS. With a
  scratch volume (`FILES_BACKUP_TEMP_DIR`) the archive stages on disk first;
  without, it streams straight into the destination.
- **Direct copy** mirrors the source subtree under a per-run directory
  `<destPath>/<stem>-<yyyymmdd-HHMMSS>/` and writes each file through the
  destination VFS — bytes only. Modes and mtimes are **not** preserved (that
  would need a `chmod/utimes` seam the VFS deliberately does not have — the
  same reason the transfer-command docs say the tool, not RackMap, is the
  faithful copier); conflict policy is `skip` (default) or `overwrite`. There
  is **no cross-file atomicity** in copy mode — the run's detail lists exactly
  which files landed; that is the whole truth.

A run reports `ok` only after **verification**: the written destination is
re-statted and its size must match the streamed counter and the packer's own
total (per-file `stat` for copies). A mismatch removes the artifact and the run
is `failed` (write/verify error) or `partial` (some files skipped/failed or the
walk was cut short) — never an optimistic `ok`. A job that matched **nothing**
is `partial` + `stopReason "no-matches"`, not a silent success: a backup that
quietly stopped matching is the failure mode worth catching. `bytesIn/bytesOut`
are BigInt columns surfaced as decimal strings; a backup set over 2^53 bytes
exists and does not round.

### 15.3 Scheduling, overlap, and missed fires

`croner` (`protect:true, catch:true`) per enabled job. The same deliberate
policy as report schedules: **a missed fire is not back-filled**. Laptop-lid or
deploy-window gaps will not stampede a volume with five late "nightly" runs;
the next scheduled instant just happens, and the missed window is visible in
`lastRunAt`/`nextRunAt`. Schedules are the vixie 5-field set plus `@daily`-style
nicknames (`@reboot` and friends are refused) with an optional IANA timezone. An
expression whose first five fires are closer together than
`FILES_BACKUP_MIN_INTERVAL_MIN` (default 5 minutes) is refused at save time —
`* * * * *` against a 200 GB tree should be a 400, not an incident.

Each run takes a **per-job lease** (`files:backup:<id>`): a run still going when
the next fire arrives makes that fire a recorded `skipped-overlap` run row (it
does not count as a failure), and `POST /jobs/:id/run` answers **409** while the
lease is held. `ok/partial/failed` runs answer **202** with the verdict in the
body — a 200 would invite clients to read the status code as the run's outcome.
Disabled jobs hold no cron; enabling/disabling re-arms through a reconcile loop
(`FILES_BACKUP_RECONCILE_INTERVAL_MS`, default 60s) that also picks up schedule
edits and deleted jobs across replicas.

### 15.4 Retention: rotation may only delete its own mess

Outputs are named `<stem>-<yyyymmdd-HHMMSS>.<ext>` where the **stem is unique
per tenant** (derived from the job name; renames keep it). After a successful
run, `keep` (= per-job, default 14) trims older outputs — but ONLY entries whose
leaf begins `<stem>-` inside the job's own `destPath`, never the directory
itself, and a `destPath` that resolves to a root's base is refused at save time
(rotating into `/` is a foot-gun). Foreign files, other jobs' stems, and the
source are untouchable by construction; a copy-mode run directory is emptied
through the VFS jail (`removeTreeBelow`), and symlinks encountered on the way
abort that subtree rather than follow it. **Deleting a job deletes rows only —
its backup files stay.** Run history itself trims to
`FILES_BACKUP_RUN_KEEP` rows per job (default 200).

### 15.5 Caps, alerting, and where this stops

Resource caps, outermost first: the preview scan budget
(`FILES_BACKUP_PREVIEW_SCAN_MAX`), per-job hard bounds (`options.maxFiles/
maxBytes`, which can only LOWER the env ceilings `FILES_BACKUP_MAX_FILES`
200 000 / `FILES_BACKUP_MAX_BYTES` 64 GiB), the archive packer caps
(§13.1), the per-run wall clock `FILES_BACKUP_TIMEOUT_MIN` (default 120), and
`RUN_KEEP`-bounded history. Every one of them surfaces as `partial` + its
`stopReason` (`maxFiles`, `maxBytes`, `scan-budget`, `deadline`) — a truncated
backup says it is truncated.

**Alerting:** the `FILES_BACKUP_ALERT_AFTER_FAILURES`-th consecutive `failed`
run (default 2) raises one incident on the existing alert channels with dedup
key `rackmap:files:backup:<id>`; a later non-failed run resolves it. One
transient failure pages nobody; a silently-dead nightly pages everybody
appropriate. (A `partial` run closes the incident — the page was about
repeated failure, not about perfection.)

Honest limits, in order of how much they should shape your setup:

- **One writer per job.** The lease serialises runs of the SAME job; two jobs
  whose destinations overlap can still race each other — that is a naming
  problem the operator owns, and rotation will not fix it.
- **A backup is only as good as the volume it lands on.** A job inside one
  NAS's two roots copies data to the same hardware. For off-volume copies use
  an S3/`ssh` destination root; for the S3 object-store shipping feature see
  the object-store docs, not this one.
- **s3/ssh destinations buffer.** Those adapters materialise a write up to
  their root's read caps before it lands — a 40 GB archive into an `ssh` root
  will meet `VfsQuotaError`. Direct-copy mode (many small writes) is the
  compatible mode for remote roots.
- **`tar.zst` uses Node's experimental zstd.** It runs and verifies; do not
  keep a `.tar.zst` as the only copy of anything, exactly as §13.2 says for
  browser archives.
- Copy mode has no per-directory transaction and no metadata preservation
  (§15.2) — bytes arrive, attributes do not. If modes/mtimes matter, ship
  archives: the tar header carries them (§13.2).

### 15.6 Selections: many paths, one job

A job's `sourcePaths` is a list — one path is the ordinary case, several is the
point. It exists because a backup in the head of a sysadmin is never one path:
"`/etc/nginx`, `/etc/hosts`, `/var/log/nginx`" is ONE thing to back up, and
three jobs would mean three schedules to keep in sync, three retention windows,
and three archives to unpack together on the restore. So:

- **The API** takes `sourcePaths: string[]` on create and PATCH (PATCH replaces
  the whole list). `sourcePath` is still accepted and still returned — it
  mirrors `sourcePaths[0]` for one release. `MAX_SOURCE_PATHS` is 200.
  `cleanBackupPaths()` rejects an empty list, duplicates, `.`/`..` leakage, and
  a selection where one path is inside another (`etc` + `etc/nginx` would
  archive `etc/nginx` twice, which is a mistake, not a choice).
- **Layout**: the archive's top level is the selected paths' **common parent**
  (`commonParentDir()`, compared segment-wise, so `etc/nginx-b` and `etc/nginx`
  share `etc`, not `etc/nginx`). `["etc/nginx"]` therefore archives exactly what
  it always did. `["etc/nginx","var/log"]` shares no parent, so the members are
  stored root-relative (`etc/nginx/…`, `var/log/…`). Copy mode uses the same
  base, which is what keeps two selected `logs/` directories from landing on
  each other.
- **A path that is gone** is reported, never hidden. All selected paths missing
  ⇒ the run `failed` before a byte is written (`None of the N selected source
  path(s) exist`). One missing ⇒ the rest still archives, the run is `partial`
  with `stopReason: "source-missing"`, and `notes` on the run row carries
  `missing-source(<paths>) — …`, which the runs drawer prints in amber. The form
  shows the same thing from the preview's `missing[]` before you save.
- **Where it lands** is a destination `FileRoot`, which is the whole point of
  routing backups through the VFS rather than `tar | scp`: the same job can
  write to a **local S3 root** (the MinIO/rustfs container — the default, and
  the only option that survives the loss of the box), to **a path on this same
  server** (a `local` root over a second disk), or to **another server** (an
  `ssh` root — SFTP, which beats shelling out to `scp`: it is authenticated by
  the credential store, jailed to the root's base path, and gets the same
  write-verify as every other destination). Rotation, self-rotation guard,
  symlink refusal and caps behave identically in all three.
- **From the browser**: tick anything in any root and hit **Backup these…** in
  the selection bar. It opens the same `JobFormDialog` the Backups page uses,
  prefilled with this root and exactly those paths (destination preselected to
  a writable local-S3 root when one exists). There is no second form and no
  second preview path, so a job made from a selection and one made by hand
  cannot mean different things.

Env vars: [CONFIGURATION.md](CONFIGURATION.md) `FILES_BACKUP_*`. Route list:
[api.md](api.md) Files section. UI: Files → Backup jobs (nav entry only appears
when the feature is on); the form's preview, schedule echo and runs drawer all
render the server's answers, never client-side guesses.

## 16. One-click hardened SFTP access (wave 6)

The Files browser already spoke SSH with the server's own admin credential.
This wave adds the inverse: a button that builds a **purpose-built, minimally
capable identity** for RackMap on a host, and then uses only that identity.
Provisioning rewrites sshd state on the host, so it is gated by `file.manage`
**and** `server:update` together — one of the two is never enough.

### 16.1 HTTP surface

| Route | Gate | Behaviour |
|---|---|---|
| `POST /api/v1/files/servers/:id/sftp-setup` | file.manage + server:update | Provision (or re-provision with a fresh key): create the account, write the drop-in, `sshd -t`, reload, verify with a real SFTP login using the NEW key only, register/reuse the dedicated `FileRoot`. 200 with the access dto (steps, fingerprint, `fileRootId`). Body: `{username?, chrootDir?, startDir?, sourceIp?, rootName?}` — all optional. `x-ssh-password` header carries sudo when the vault is locked. Failures map to 400/409/503 with honest prose; a verified failure means the host was rolled back. |
| `GET /api/v1/files/servers/:id/sftp-setup` | file.read | Status of a past setup: username, chroot/start dirs, public key + fingerprint, step report. **Never returns private key material.** 404 when nothing was provisioned. |
| `DELETE /api/v1/files/servers/:id/sftp-setup` | file.manage + server:update | Remove the drop-in, reload (config-tested first), lock the account (`?deleteAccount=true` removes it instead), delete the dedicated root and the row. Idempotent on the host: absent artifacts count as success. |

Audit actions: `file.sftp_setup`, `file.sftp_revoke`.

### 16.2 What the host actually gets

Everything lives in ONE owned file — `/etc/ssh/sshd_config.d/99-rackmap-sftp.conf` —
with a `# rackmap-sftp-managed` marker. Re-running rewrites it; a foreign
block is never touched.

```
# rackmap-sftp-managed
 Match User rackmap-sftp
     ChrootDirectory /srv/rackmap
     ForceCommand internal-sftp -d /data -u 0022
     PasswordAuthentication no        # + KbdInteractive/ChallengeResponse/Hostbased no
     PermitTTY no  X11Forwarding no  AllowTcpForwarding no
     AllowAgentForwarding no  PermitTunnel no
```

Plus, on the host: the account (`nologin` shell, locked password, key-only),
the jail (`chrootDir` root:root 0755 every component up — sshd's hard rule;
the account owns only the inner start dir), and `authorized_keys` (0600, ours
entirely, optional `from="IP"` + `no-pty,no-agent-forwarding,no-x11-forwarding,
no-port-forwarding` options baked in).

Safety rails, in order of how much sleep they buy:

- **`sshd -t` before reload, always.** If the config test fails, the script
  deletes its own drop-in and reloads the OLD config back in before reporting
  failure. A broken sshd is never loaded.
- **Reload, never restart.** A restart can cut the very session doing the
  work; a reload re-reads config without dropping sessions.
- **Existing-account guard.** Refuses uid 0, members of sudo/wheel/admin/
  docker/lxd/disk/root/adm/shadow, or anyone with sudoers rules — RackMap
  adopting an operator's real account would be privilege confusion, not
  convenience.
- **Verification before record.** Setup is only stored after RackMap logs in
  over SFTP *with the new key* and `realpath(startDir)` comes back as
  `startDir` — proof the chroot is real (without it you would see the host-
  absolute path). A write+delete probe runs inside the jail. Failure → remote
  rollback + the row records `failed`; the pool never adopts a credential
  that could not be proven.
- **The private half never leaves this side.** It is stored envelope-encrypted
  (`APP_ENCRYPTION_KEY`) next to the row and is not accepted as input nor
  returned by any route.

### 16.3 Credential precedence and the pool

While a row is `provisioned`, the Files SSH pool logs in with the dedicated
key instead of the server's own credential — on every connect AND on every
pool reuse (the entry carries its credential `profile`; a setup/revoke/
rotation changes the profile and the live entry is destroyed). If decryption
of the dedicated key ever fails, browsing falls back to the server credential
silently rather than breaking the page. This is also why the account is
worth creating even on hosts you already browse: browsing stops needing
sudo-capable credentials.

### 16.4 Honest limits

- A **hardened sshd, not a container.** The isolation boundary is OpenSSH's
  chroot, which is real but shares the host kernel and `/etc/passwd` with
  everyone. For tenant-hard multi-tenancy run the SFTP server as a separate
  container/VM and register it as a normal SSH root; this feature is designed
  for "give the monitoring tool a key that can do almost nothing".
- `authorized_keys` lives inside the user-owned start dir (the jail root must
  be root-owned, so there is nowhere user-writable to put it outside). The
  account could in principle edit its own key file — mitigated by `from=`,
  ForceCommand and the fact that the entire design goal is key-rotatable-
  at-any-time (re-provision replaces everything).
- Chrooted SFTP has no groups/users: listings show numeric uid/gid from the
  host. That is sshd, not RackMap.
- Revoke leaves the (locked, nologin) user by default. Deleting accounts on a
  maybe-busy host is riskier than an inert leftover; pass `deleteAccount=true`
  if you own the host and want it gone.

## 17. Search (the fm-search wave)

`GET /api/v1/files/r/:ident/search` (`apps/api/src/services/files/search.service.ts`)
finds files and folders **by name** anywhere under a root or one of its
subdirectories. It is a live walk of the VFS, not an index: a `FileRoot` points
at storage someone else changes, and an index we had to invalidate would be
wrong more often than it is useful. Wrong results are worse than slow ones, so
every query pays a bounded walk and admits what it did not reach.

**What the browser gives you** (`/files` toolbar; `components/files/search-core.ts`
owns the URL codec):

- One search box — `Enter`/blur commits, `Esc`/`✕` clears — plus a **Filters**
  popover holding everything that is not a name: extension list (`ts, log, pdf`),
  type (everything / files / folders), modified in the last 24 h / 7 d / 30 d,
  size (under 1 MB / over 100 MB), sort (path / name / size / modified) and
  **Where**: the whole location (the default) or the current folder only. The
  button badge counts how many filters depart from their defaults.
- Filters, results and the "am I searching?" mode live in the URL (`?q ?type
  ?ext ?mod ?size ?sort ?scope`) with defaults never encoded, so back/forward,
  reload and a shared link reproduce the same sweep. While a search is active it
  **replaces** the directory listing; clearing it restores browsing.
- A results header states the query and how much was looked at ("Scanned N files
  in M folders"), and warns when some folders came back paginated
  (`truncatedDirs`). **Load more results** appears while the server still has an
  unexplored frontier.
- When a budget stops the walk the header says so plainly — results may be
  incomplete, narrow the scope or the filters — instead of showing a shorter list
  and implying it was the whole tree. No matches says "try a shorter name or a
  wider scope". Text is in en/de/fr/hi (`files.search.*`).

The `Modified` and `Size` controls are presets over the API's structured
filters: they become `mtimeAfter` (now − window) and `minBytes`/`maxBytes`. The
listing's hidden-files toggle carries into the search as `?hidden=true`; every
result row keeps its full root-relative path as the name tooltip, because a hit
can live anywhere under the root, and a folder row in search results navigates on
its name like a file row does.

```
GET /api/v1/files/r/:ident/search
  dir=            root-relative subtree ("" = the whole root); absolute and
                  `.`/`..` segments are rejected by the schema
  q=              ≤200 chars, case-insensitive substring of the ENTRY NAME
                  ("" is legal: filters alone = "browse with filters")
  type=           any | files | dirs
  ext=            comma-separated extensions WITH NO DOTS, ≤16; files only, and
                  the LAST extension wins (`a.tar.gz` matches `gz`, not `tar`)
  minBytes= maxBytes=          integers, inclusive window
  mtimeAfter= mtimeBefore=     ISO date/datetime; an entry with unknown mtime
                               (s3 prefixes) fails any mtime filter, by design
  hidden=         0|1|true|false
  sort=           name | size | mtime | path (default `path` = walk order,
                  shallow first, which is the honest "closest to here" default)
  limit=          1..500; omit for FILES_SEARCH_PAGE_SIZE
  cursor=         opaque continuation from a previous page
```

The schema is `.strict()`: an unknown query param is a 400, not an ignored
suggestion. The handler re-resolves `:ident` through the tenant scope before any
byte is read, so a root from another tenant is a 404 and a disabled one a 403,
and with `FILES_ENABLED=false` the route is indistinguishable from not existing
(§3).

Response: `root`, `dir`, `query`, `entries[]` (`path`, `name`, `type`, `bytes`,
`mtime`, `symlink`, `virtualDir`, `mimeType` — no etags or symlink targets, which
a walk cannot cheaply know), plus the honest counters: `nextCursor` (`null` when
the sweep is genuinely finished), `budgetStopped`, `dirsScanned` (`list()` calls
so far, this search's pages included), `filesScanned` (entries those listings
returned, whatever their type) and `truncatedDirs` (folders with more entries
than one page could carry). One listing reads at most `min(FILES_MAX_LIST,
2000)` entries — the 2000 is hard-coded, exactly like `/tree`'s caps.

Filters run **during** the walk, in the service, never in the browser after
pagination — because listing first and filtering afterwards silently turns "20
results" into 3 and breaks every count the continuation makes. An entry that
fails a filter was still scanned and still counts against the budget.

**Ordering, paging and the wall — the three things worth understanding:**

1. **Breadth-first, shallow first**: a directory's pages are drained before its
   subdirectories join the tail of the queue. `sort=` orders the page it returns,
   not some global result set — there is no global set, which is what "live walk"
   means (the default `path` order is therefore the only one that stays coherent
   across pages).
2. **The cursor carries the BFS queue, not an offset.** It is `s1:` + base64url
   of the pending `(dir, listing-token)` pairs plus the running counters — the
   standard live-crawl checkpoint. Offsets would require re-listing the world on
   every click, and object stores have no "skip N" to ask for anyway. Garbage in
   `cursor=` is a clean 400 telling you to start a fresh search. A directory is
   consumed **atomically**: every entry of a listed page is counted and matched
   even after the limit is reached, because a per-page continuation token cannot
   be re-entered mid-page — so a response may carry slightly more than `limit`,
   never a silently-truncated subset of a page it already read.
3. **A budget is a wall, not a pause.** `FILES_SEARCH_MAX_DIRS`,
   `FILES_SEARCH_MAX_ENTRIES` and the `FILES_SEARCH_TIME_BUDGET_MS` slice are
   read from env and are never client-tunable — an endpoint whose budget comes
   from the query string is a denial-of-service machine on any large root, which
   is the same reasoning that hard-codes `/tree`'s caps. When one of them stops a
   walk, `budgetStopped` is true and `nextCursor` is `null`: the answer is to
   narrow the query, not to keep paging, and RackMap would rather say that than
   let a partial answer look complete.

**Scope, and what is the same as everywhere else in this module:** search obeys
the jail rather than earning an exception to it. Only a `FileRoot` the caller can
already resolve in their tenant is searchable, so `FILES_ROOT_ALLOW_DIRS` containment,
the per-component symlink refusals and the s3 prefix pin apply to every directory
the walk opens — including a directory named inside a cursor, which is untrusted
input reaching `list()` exactly like a `?dir=` would. Symlinked directories are
never enqueued (that is what §4 forbids), symlinked files appear as metadata rows
only, and dotfiles are excluded unless `hidden` says otherwise. Search adds no
new permission (`file.read`), no new capability and no audit verb; a jail refusal
mid-walk is a 403 through the same error translator the rest of the module uses
(§4).

On `s3` a sweep is one delimited listing per synthesized prefix, which is a lot of
requests; on `ssh` it runs over the pooled connection (§11) and the per-operation
timeout is what bounds a hung host. Both answer with the same partial-yet-honest
envelope. A client that navigates away is not left draining the backend: the
request signal is threaded into every `list()` and checked between directories,
so an abandoned search stops walking. The knobs are in
[CONFIGURATION.md](CONFIGURATION.md): `FILES_SEARCH_MAX_DIRS`,
`FILES_SEARCH_MAX_ENTRIES`, `FILES_SEARCH_TIME_BUDGET_MS`, `FILES_SEARCH_PAGE_SIZE`.

## 18. Linux permissions and ACLs

The **Permissions** action (shield icon on a row, in the toolbar for the current
folder, or on a selection of up to 50 items) reads and changes who may do what.

| | `ssh` | `local` | `s3` |
|---|---|---|---|
| Mode | yes, recursive | single items | no |
| Owner, group, ACL, attributes, SELinux, capabilities | yes | no | no |
| Access check for a user | yes | no | no |

**How it runs.** sftp cannot express an ACL, so this is the one Files feature
that uses an SSH *exec* channel. It needs a POSIX shell and, per feature, tools
the host already has: `getfacl`/`setfacl` (package `acl`), `lsattr`/`chattr`,
`getcap`/`setcap`, `restorecon`/`chcon`. Recursive changes need a `find` with
`-execdir` (GNU findutils; BusyBox lacks it). RackMap installs nothing. A root made by the hardened SFTP
setup (§16) is translated to its real host path, and commands run as the server's
own SSH user, not the SFTP-only account.

**Who may do what.** `file:write` covers plain modes, setgid/sticky on folders,
and ACLs, executed as the SSH user. `server:sudo` is needed as well for anything
that can escalate: `asRoot`, owner or group, a special bit on a file, attributes,
SELinux, capabilities. A `readOnly` root refuses all of it.

**Order and partial results.** Attributes are cleared first, then owner, mode,
ACL, SELinux, capabilities, and attributes are set last. Steps are not rolled
back: a failed item reports the steps that did complete.

**Mode and ACL interact.** On an item with an ACL, the group bits of the mode are
the ACL *mask*, which caps every named entry. The dialog shows the effective
rights where the mask reduces them. When a mode and ACL entries are changed
together, the group digit is also written to the owning group's own entry, so
`0600` really removes the group's access even though `ls` then shows the mask.

**The jail.** The script enters the root and each parent one component at a time,
refuses symlinks, and verifies the resulting directory after every step.
Recursion stays on one filesystem and never follows a link. Residual risk: a
local user who can write to the folder could swap a *file* for a link between the
check and the command, and a hard link inside a tree is changed like any file
(`fs.protected_hardlinks`, on by default, prevents planting one). Prefer not to
run recursive changes as root in folders untrusted users can write to.
