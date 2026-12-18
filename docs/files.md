# Files (T5) — storage-agnostic file roots and the file browser

**Status: core (wave 1) + edit & version store (wave 2).** What ships: the
`FileRoot` model, one VFS seam over three backends, the read/browse/download
API, the `/files` page — plus a text editor with a **local, content-addressed
version store** ("history"), server-side diff, delete markers, restore, pinned
versions, and an age/count retention sweeper ([Version store](#10-version-store-wave-2)).
What is still planned on top of it (rsync-style transfer, search) is listed
under [What this is not](#what-this-is-not) — those waves are the reason the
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
[CONFIGURATION.md](CONFIGURATION.md#files-t5) for the full text. The minimum:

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
| `file.read` | list/stat/tree inside enabled roots | viewer, editor, admin |
| `file.download` | `/download` bytes incl. ranges | viewer, editor, admin |
| `file.write` | upload/mkdir/rename/delete where the root allows it | editor, admin (wave 2 routes; the verbs exist now) |
| `file.manage` | create/edit/delete FileRoot rows, `POST /probe`, the defaults picker | admin |
| `file.backup` | reserved for the transfer wave (rsync/backup jobs) | admin (granted now, unused in core) |
| `file.command` | reserved: registered commands against a root's host | admin (granted now, unused in core) |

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
| `GET /api/v1/files/r/:ident/download?path=` | file.download | Range (single range; multi ignored), `FILES_MAX_DOWNLOAD_MB` → 413 before streaming |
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

Download responses always carry: `Content-Type` = `guessMimeType` (html/xhtml/
svg/xml are **downgraded to `application/octet-stream`** — the browser must
never execute a browsed file in RackMap's origin), `Content-Disposition:
attachment` with sanitized `filename` + RFC 5987 `filename*`,
`X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and
`Accept-Ranges`.

## 7. Wave-2 contract (if you are building on this)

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

## 8. What this is not

- **Not** a general-purpose editor — the text editor (wave 2) covers
  UTF-8 text up to `FILES_TEXT_MAX_BYTES` per file with per-file history;
  anything binary, larger, or needing multi-file transactions is out of scope
  (download, edit on the host, re-upload).
- **Not** a transfer/sync tool — no rsync/tar/zip streams in core (wave:
  `fm-ops`; capabilities and copy/rename separation exist precisely so it can
  be honest per backend).
- **Not** a search index — `tree` is bounded by design (depth ≤ 4, entries ≤
  500); the search wave will build the indexed part on `FileRoot`, not by
  crawling the browse API.
- **Not** an S3 editor illusion: no empty dirs, no CAS, renames that can
  interleave with readers. `capabilities` says so per row.
- **Not** a way to read RackMap's own config or secrets: the app's directories
  are not in any allow-list by default, `.env` names are never logged, and the
  probe/audit strings go through `safeErrorDetail`.

## 9. Limitations worth knowing before filing an issue

- Symlinks are metadata-only everywhere (read/list/serve are refusals, not
  resolutions). If your legitimate use case is "expose a data dir that is
  *behind* a symlink", register the *real* path as the root.
- `tree` walks one `list()` per directory: fine for UI maps, wrong for a
  million-file crawl — that is what the search wave's indexer is for.
- The `s3` listing simulation and the real `delimiter=/` path are separate
  code paths tested to agree; if a third object store returns weird
  `CommonPrefixes`, the simulation tests will keep the fallback honest.
- `ssh` roots need sshd's SFTP subsystem on the target and the same credentials
  the Terminal feature uses; agent/key resolution is unchanged.
- Range requests on `s3` require `ObjectStore.getRange` (the standard S3
  adapter has it; the `FsObjectStore` fallback does not, and the capability
  flag reflects reality per built store).

## 10. Version store (wave 2)

Editing a file through `/files` never overwrites history. Every accepted write
becomes an immutable **version row** (`FileVersion`) plus a **content-addressed
blob** under `FILES_PRIVATE_DIR/versions/blobs/ab/cd/<sha256>` (sha256 of the
content is the address; two files with identical bytes share one blob,
`O_EXCL` makes
racing writers collide, and `readBlob` re-verifies the hash on every read —
one flipped byte is a `BlobIntegrityError`, not a silently-altered "version").

**Why local blobs when the root may be S3 or SSH?** The requirement was
"version store in local storage, not on the server": RackMap's history is
RackMap's own data, one code path for all three backends, and it survives a
bucket/prefix that gets repointed or a host that gets decommissioned (as long
as the rows exist — see limits). The backing store still holds exactly one
current copy per file; we never dirty it with version traffic.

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
