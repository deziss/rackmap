# Files (T5) — storage-agnostic file roots and the file browser

**Status: core (wave 1).** What ships: the `FileRoot` model, one VFS seam over
three backends, the read/browse/download API, the `/files` page. What is
planned on top of it (versions & editing, rsync-style transfer, search) is
listed under [What this is not](#what-this-is-not) — those waves are the reason
the seams below look slightly over-specified for a "file listing page".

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
| `GET /api/v1/files/r/:ident/download?path=` | file.download | Range (single range; multi ignored), `FILES_MAX_DOWNLOAD_MB` → 413 before streaming |
| `GET/HEAD /api/v1/files/r/:ident/preview?path=` | file.read | **the only inline response in the app** — sniffed-type allowlist, 415/413, 304, Range; see §7 |
| `GET /api/v1/files/servers/:id/mounts` | server.read | read-only `df`+`lsblk` over SSH; devices are metadata; see §8 |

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

- **Not** an editor — nothing in *this* slice writes. The editor/version slice
  (`fm-edit`, 2 of 6) ships in the same wave and owns the write verbs; where its
  routes land, they ride the same `kindOf()` contract unchanged.
- **Not** a transfer/sync tool — no rsync/tar/zip streams in core (wave:
  `fm-ops`; capabilities and copy/rename separation exist precisely so it can
  be honest per backend).
- **Not** a block-device browser — `/servers/:id/mounts` answers what exists,
  and `browsable: false` on raw devices is a policy, not a missing feature
  (§8). There is no code path that reads bytes off `/dev/sdX`.
- **Not** an SVG sanitizer — hostile SVG is refused, never rewritten (§7).
- **Not** a search index — `tree` is bounded by design (depth ≤ 4, entries ≤
  500); the search wave will build the indexed part on `FileRoot`, not by
  crawling the browse API.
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
  million-file crawl — that is what the search wave's indexer is for.
- The `s3` listing simulation and the real `delimiter=/` path are separate
  code paths tested to agree; if a third object store returns weird
  `CommonPrefixes`, the simulation tests will keep the fallback honest.
- `ssh` roots need sshd's SFTP subsystem on the target and the same credentials
  the Terminal feature uses; agent/key resolution is unchanged.
- Range requests on `s3` require `ObjectStore.getRange` (the standard S3
  adapter has it; the `FsObjectStore` fallback does not, and the capability
  flag reflects reality per built store).
