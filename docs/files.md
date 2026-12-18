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

- **Not** an editor — no file gets modified through `/files` yet (wave:
  `fm-edit`: versions, preview/edit view, CAS uploads).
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
