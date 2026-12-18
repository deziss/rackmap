# Generated file-transfer commands

RackMap can copy or sync a directory tree between two machines and hand you the
exact command to run, instead of pretending it did the copy itself. A second
module turns the same include/exclude filter language you use in the file map
and in backup jobs into the native filter syntax of each tool.

| Concern | Module |
| --- | --- |
| Command generation (pure, no I/O) | `apps/api/src/lib/file-transfer-cmd.ts` |
| Filter engine + per-tool filter translation (pure, no I/O) | `apps/api/src/lib/file-filters.ts` |

Both are dependency-free and DB-free: they take data in and return text. Nothing
in RackMap executes the result — you do.

Related: [File map](./files.md), [Backups](./backups.md),
[Local vs container paths](./local-vs-container-paths.md),
[API keys and credentials](./api-keys.md).

---

## 1. Read this first: the four invariants

1. **No secret ever reaches the generated command.** Every credential is written
   as a `${ENV_VAR}` placeholder that *you* export. The generator actively refuses
   input that looks like a secret (a `PRIVATE KEY` header, a `BEGIN …` PEM, an
   `AKIA…` access key, a `sk-…` token, a password in a URL) rather than quoting
   it neatly.
2. **`command` is for humans, `argv` is for machines.** See
   [quoting for display vs execution](#2-quoting-for-display-vs-execution).
3. **The tool has to exist where the command runs.** RackMap's own image has
   `ssh` and `tar` only. Every result carries a `requires` list and a
   `whereToRun` answer. See [Run it on the host](#3-run-it-on-the-host).
4. **Risky operations come in pairs.** A destructive or irreversible command
   (`--delete`, a mirror `rclone sync`, an `aws s3 sync --delete`, a
   public-read S3 ACL) is always returned as *dry run first, real command second*
   (`checkFirst: true`). A single "run only what you have read" warning goes at
   the top of the block, not above every line.

---

## 2. Quoting for display vs execution

POSIX single quotes are not what you paste into a shell when a path contains a
credential placeholder. `'-i ${RACKMAP_SSH_KEY}'` hands ssh the literal six
characters `${RACKMAP_SSH_KEY}`, and the run fails with a confusing
"no such identity file". RackMap therefore produces **two renderings of the same
command**:

| Field | Built with | Purpose |
| --- | --- | --- |
| `command` (`string`) / `commandByLine` | `quoteForDisplay()` | what you paste. Paths are POSIX-quoted; `${RACKMAP_SSH_KEY}` and the generated filter-file paths are left unquoted so the shell expands them. |
| `argv` (`string[]`) | `shellQuotePosix()` | the same command as an argument vector. Every element is literal — no expansion happens. Use it with `execve(2)`, `ssh … sh -c`, or `child_process.spawn`. |
| `windowsCommand` | PowerShell `'…'` doubling | pasteable into PowerShell; `$`, backtick and `"` survive verbatim inside PowerShell single quotes. |

Rules for the display quoter, in order:

1. an argument that is exactly `${NAME}` → written bare (that is the point);
2. an argument made of `${NAME}` tokens plus safe filler (`[A-Za-z0-9._/:=@+-]`)
   → written bare too, which is what keeps `-i${RACKMAP_SSH_KEY}` and
   `user@${RACKMAP_S3_HOST}:/bucket` working;
3. an argument containing shell control characters (`$ & ( ) ; | < > \ " ! { } #
   ~ * ? [ ]` newline/tab) → wrapped in `"…"`, with `` ` `` `\` `$` `"` escaped,
   because one of the `ssh -o` options is really several words in a single
   argument;
4. anything else → classic `'…'\''…'` escaping and nothing else.

`renderShellText(text)` assembles the final block: an optional preamble comment,
a `cd` line, then one or more `whereToRun` banners with the `requires`/placeholder
notes under each. `renderShellText(text, { inline: true })` returns just the
command lines — that is the field a browser copy button should copy.

---

## 3. `#run-it-on-the-host`

The API container can talk SSH, but it does not ship `rsync`, `scp`, `rclone`,
`tar` or the AWS CLI. Generated commands therefore come with provenance:

```ts
{
  tool: "rclone",
  ok: true,
  command: "rclone copy /data/app ${RACKMAP_RCLONE_REMOTE}:bucket/app",
  argv: ["rclone", "copy", "/data/app", "${RACKMAP_RCLONE_REMOTE}:bucket/app"],
  requires: ["rclone"],   // every binary needed WHERE the command runs
  whereToRun: "operator", // "rackmap" | "remote" | "operator"
  notes: ["rclone is not installed in RackMap's container image (node:24-alpine): run "
          + "this on your own machine, or on the RackMap HOST — not inside the container."
          + " See docs/file-transfer-commands.md#run-it-on-the-host."],
}
```

`RunLocation` values — they answer "which filesystem does that path refer to?":

| Value | Meaning |
| --- | --- |
| `operator` (default) | any machine that has the tool *and* the credentials, and can reach both paths (or is one of the two hosts). Nothing is inferred, because a wrong guess reads the wrong disk. |
| `remote` | run it **on the SSH peer**; only set this with `runOn: "remote"`, because the local path in the command then means the *peer's* filesystem. |
| `rackmap` | inside RackMap's own container — it has to be asked for explicitly, and for `rsync`/`scp`/`tar-ssh` it means installing the tool first. |

`TransferEndpoint.runOn` forces the choice; the two endpoints disagreeing about it
is a refusal rather than a coin flip. RackMap never suggests running a bulk copy
inside its own container, and SSH is the recommended transport precisely because
`ssh` is the one binary the image does have — even then `rsync` must exist on both
endpoints, which `requires: ["rsync", "ssh"]` spells out (the `find`/`sort` list
mode adds them to the same array, since a missing `find` is exactly the kind of
failure a generated pipeline should warn about up front).

A good way to satisfy "must be run on the host" from a container that does have
the tool is to mount the path and the key read-only:

```bash
docker run --rm -it \
  -v /var/lib/app:/var/lib/app:ro \
  -v ~/.ssh:/home/operator/.ssh:ro \
  -e RACKMAP_SSH_KEY \
  busybox sh
```

---

## 4. Placeholders and where each value comes from

Every placeholder appears in `placeholders[]` with its meaning and its
provenance, so the comment above the command answers "what goes here?" without
leaving the terminal.

| Placeholder | Meaning | Provenance |
| --- | --- | --- |
| `RACKMAP_SSH_KEY` | private key for the transfer | Path on the machine you run the command on, usually `/home/<user>/.ssh/id_ed25519 rackmap_deploy`. Generate with `ssh-keygen -t ed25519 -a 100 -C "rackmap-backup"`, copy over with `ssh-copy-id -i … user@host`, `chmod 600` it. |
| `RACKMAP_KNOWN_HOSTS` | known_hosts to pin the peer | Generated once per deployment (`ssh-keyscan -p 2222 host >> ~/.ssh/known_hosts`); never disable the check instead. |
| `FILES_RSYNC_PATH` | remote rsync binary | On Debian/Ubuntu the apt package installs `/usr/bin/rsync`; use `command -v rsync` on the target, and `--rsync-path="sudo rsync"` when restoring into root-owned files. |
| `FILES_RSYNC_FILTER_FILE` | generated filter file | RackMap can emit the contents (`stepsBefore`); write it and point the flag at it instead of inlining dozens of `--filter` tokens. |
| `RACKMAP_SFTPCMD` | sftp-server path | `ssh -Q help` or `find / -name sftp-server` — commonly `/usr/lib/openssh/sftp-server`. |
| `AWS_REGION` | s3 region | The bucket's own region. |
| `RACKMAP_AWS_PROFILE` | named AWS CLI profile | From `~/.aws/credentials`; use a profile instead of exporting long-lived keys. |
| `RACKMAP_RCLONE_REMOTE` | rclone remote name | From `rclone config`; headless setup is `RCLONE_CONFIG_MYS3_TYPE=s3` plus `RCLONE_CONFIG_MYS3_PROVIDER=…`, `RCLONE_CONFIG_MYS3_ENDPOINT=…`, `RCLONE_CONFIG_MYS3_ACCESS_KEY_ID`, `RCLONE_CONFIG_MYS3_SECRET_ACCESS_KEY`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | S3 credentials | Never written into a command. They are listed as guidance so you export them yourself, or let the tool use an instance profile / `aws configure`. |
| `FILES_PARTIAL_SUFFIX` | temp-file suffix | `--partial-dir=.rsync-partial`, or `.FILE.part` for `cp --partial`. |
| `HOME` | generated filter-file directory | `${HOME}/.config/rackmap/transfer` under your own uid. |

The `command` never contains a password, key body or access token — only these
names.

---

## 5. rsync: the semantics that actually matter

### 5.1 Trailing slash decides everything

`/var/lib/app` copies the *directory*; `/var/lib/app/` copies its *contents* into
the destination. RackMap never trims or guesses: the UI choice is
`sourceMode: "contents" | "directory"`, which names **what the source operand
denotes**, not what gets copied — `"directory"` means "the operand denotes the
directory as a container, so put its contents in the destination" (trailing
slash), `"contents"` means "the operand denotes an entry in its parent listing"
(no slash, the directory itself travels). The generator emits the slash (or its
absence) explicitly and returns `destinationPreview` — the concrete path the
source lands on — so you read the outcome instead of reasoning about it:

| `sourceMode` | operand sent to rsync | result |
| --- | --- | --- |
| `"contents"` (default) | `/var/lib/app` | `/backups/app/app/…` — the directory itself is copied |
| `"directory"` | `/var/lib/app/` | `/backups/app/…` — its contents land directly |

`--delete` always deletes the **contents** of the destination, never the
destination directory itself.

### 5.2 Transport

The generated `-e` argument is one single argument (which is why it needs display
double-quoting) and always carries the four options that prevent an unattended
run from hanging:

```
ssh -p PORT -i ${RACKMAP_SSH_KEY} -o BatchMode=yes -o ConnectTimeout=10 \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${RACKMAP_KNOWN_HOSTS}
```

There is no gateway/jump-host field: `TransferEndpoint` carries `host`, `port`,
`user` and `path` only, so a bastion belongs in your `~/.ssh/config` (`ProxyJump`),
which both `-e "ssh …"` and scp inherit for free. `--compress` (`-z`) appears only
when you ask for `compressWire`, and then `--skip-compress=` is always set
(`gz/zip/tgz/tbz2/txz/zst/xz/mp4/mov/mkv/jpg/jpeg/png/gif/webp/webm/woff2/bz2`) so
an already-compressed artifact costs CPU and nothing else. `--partial-dir` is
always `.rsync-partial`, with no override: a part file lives in its own directory
so an interrupted transfer can resume *and* an incomplete file is never mistaken
for a good one. `--rsync-path` (the "sudo rsync on the far side" case) is not
modelled — add it to the printed line yourself, and prefer a correctly-owned path
over a privileged daemon. rsync 3.2+'s `--whole-args` is emitted as `-s`, not
`--old-args`, and never with `--secluded-args` ambiguity: see 5.5.

### 5.3 Archive flags are decomposed, not `-a`

`-a` silently implies `-rlptgoD`. That is wrong for the common case of "copy this
as me, not as root". The generator builds the letters it needs from the three
booleans it has (`perms`, `times`, `owner`) and never emits `-a`:

| Input | Emitted |
| --- | --- |
| defaults (`perms: false`, `times: false`, `owner: false`) | `-rl` |
| `perms: true, times: true, owner: true` | `-rlptgo` |
| `perms: true` | `-rlp` |
| `times: true` | `-rlt` |
| `owner: true` | `-rlgo` |

`-r` and `-l` are always present (a tree, with symlinks as symlinks). `-o -g` come
only from `owner: true`, and the notes say plainly that they need root on both
ends and are silently ignored otherwise. Device and special files are *never*
transferred, so the `-D` half of `-a` is deliberately absent and
`allowSpecialFiles: true` is a refusal rather than a flag.

`hardLinks` adds `-H`; `delayUpdates` adds `--delay-updates` (staging file,
`mv` at the end: the destination is either old or complete); `checksum` swaps
size+mtime for `--checksum`; `ignoreExisting` maps to `--ignore-existing`.

### 5.4 Delete, and the forced dry run

`--delete` plus `--delete-excluded` (which also removes excluded files from the
destination) is dangerous: a typo in the filter language becomes a deletion of
everything. So `--delete` never goes out alone:

* `--max-delete=N` is always emitted with it (default `200`; raise
  `maxDelete` if you really mean it), plus `--delete-delay`
  (`--delete-during` for old peers);
* the result is a **two-step** command: `checkFirst` is the same invocation with
  `-n --itemize-changes`, the second step is the real one. `ok` stays `true` —
  you get both steps and the copy-first-run-only-once warning.

`--filter` arguments are placed before `--include`/`--exclude` and RackMap mixes
the two families never. `--secluded-args` (`-s`) is always emitted so filter
arguments survive whitespace in their own values, and `--old-args` is **never**
emitted — it is a bug-compatible escape hatch, not a feature.

### 5.5 Filter-file style

`filterStyle` decides how filters travel:

| Value | Behaviour |
| --- | --- |
| `auto` (default) | inline `--include=` / `--exclude=` arguments while the rule count is ≤ `MAX_INLINE_FILTER_LINES` (6); beyond that, a generated filter file. `"auto"` also switches to the `--files-from` list automatically when the filter set contains something rsync has no option for (size, age, depth, regex). |
| `args` | always inline arguments — and an honest refusal if the set needs the list mode. |
| `file` | always generate `${HOME}/.config/rackmap/transfer/filters.conf` and pass `--exclude-from=FILE`; the file's contents come back in `stepsBefore[].writeFiles`. |
| `files-from` | always the two-step pair: `mkdir -p DIR && cd ROOT && find . … -print0 \| sort -z > LIST`, then `rsync … -0 -s --files-from=LIST -m` (see 7.2). |

File style is what you want for a big backup: the file is reviewable with `cat`,
survives ARG_MAX, and is what you send to a colleague.

### 5.6 Verifying afterwards

No `--verify` flag exists. Verify by running the same transfer again with `-n -c`
(`checksum` + `dryRun`) — it must report nothing to transfer. `checksum` in the
input controls the real run; `checkFirst` is always the `-n -c` form.

---

## 6. When rsync is the wrong tool

| Tool | Choose it when | It cannot |
| --- | --- | --- |
| `rsync` | default: incremental, resumable, deletable, filterable | run where the binary is missing (most containers); copy a file list built from mtime/regex logic |
| `scp` | one-shot copy of a few paths, or when only OpenSSH exists | filter anything (refused); keep permissions of symlinks; resume |
| `tar-ssh` | peer has no rsync and no bash, but has `tar` (BusyBox, BusyBox-based installers) | filter from the receiving side; verify; resume; any progress beyond nothing |
| `rclone` | destination is S3-compatible; you want rclone's own checksum/bwlimit | rely on rsync-style rule ordering with `--include/--exclude` (RackMap uses `--filter` only) |
| `aws-s3` | destination is S3 and you want the AWS CLI | rate-limit at all (`--bwlimit` does not exist); express per-rule sizes |

`generateRecommendedCommands(input)` runs a refusal-aware ladder over
`TOOL_PREFERENCE` (filesystem: rsync → scp → tar-ssh; object store: rclone →
aws-s3) and returns the first tool that accepts your filters, keeping every
`notes[]` from the tools it rejected. That way "scp cannot do this, here is the
closest thing" becomes data, not a silent downgrade.

### 6.1 scp: honest about being scp

`perms` maps to `-p`, which is the only attribute scp can carry — and note that
scp's `-p` sets mode **and** times together, so `times` is honoured as a side
effect and `owner` is not available at all. `compressWire` maps to `-C`.
Everything scp cannot do is a refusal rather than a silent drop:

* any filter → refusal naming the tool ("scp cannot filter") with alternatives
  (rsync, or tar-ssh with `--exclude`);
* `deleteExtra` → refusal (scp can add, never mirror); `checksum` → refusal (it
  always re-sends every byte); `ignoreExisting` → refusal; `dryRun` → refusal,
  because there is no `--dry-run` to fake and pretending one is worse than none;
* both ends remote → refusal rather than `-3`, which would route the copy through
  whichever laptop ran the command.

`-O` is always emitted: OpenSSH ≥ 8.0 made SFTP the default and plenty of
appliances/Juniper/old-`sshd` targets have no `sftp-server`, which is the classic
"subsystem request failed". `-O` costs the SFTP fast path, so the note says so.

The known trap with `-r` is in the notes: a recursive copy into an **existing**
directory nests (`/a/b` → `/c/b`, i.e. rsync without the trailing slash), while a
destination whose parent does not exist is *created as the copy itself*. scp has
no trailing-slash syntax to control that, so `sourceMode` is reported as ignored
and the notes tell you to pre-create the parent and trust `destinationPreview`.

### 6.2 tar over SSH

The pipeline is `tar -C SRC -cf - .` piped into `ssh … 'tar -C DEST -xf -'` — the
dot form plus `-C` is what avoids both the leading `./` prefix and the
"directory itself or its contents" ambiguity.

**Which end creates is decided by `direction`, not by the shape of the string.** A
pipe only moves bytes left to right, so a *push* (source is the local leg) creates
locally and extracts on the peer, while a *pull* (source is the SSH leg) swaps the
two halves:

```
push:  tar -C SRC --numeric-owner -cf - .
         | ssh -p 2222 -i "${RACKMAP_SSH_KEY}" … host 'tar -C DEST -xf -'
pull:  ssh -p 2222 -i "${RACKMAP_SSH_KEY}" … host
         'tar -C SRC --numeric-owner -cf - .' | tar -C DEST -xf -
```

Emitting the push shape for a pull would not fail — it would copy in the wrong
direction and overwrite on the peer, which is worse than an error. Both forms
therefore come from the same builder, `notes[]` states `PUSH` or `PULL` and which
machine each half runs on, and `destinationPreview` shows the *local* path for a
pull (no `user@host:` prefix). A pull also carries a caveat that extraction always
overwrites, so point it at a fresh directory.

A single-file source is `tar -C <its PARENT directory> … <file name>`: tar's `-C`
must be a directory, so `-C /etc/app.conf` is an error, and this form keeps the
member a bare relative name.

* `compressWire` maps to `z` in the create flags (`-czf -`) and the matching `z`
  in the extract command, and adds `gzip` to `requires[]`. There is no
  `--zstd`/`--zstd=1` form here: gzip is what every BusyBox, Apache and BSD tar
  build actually has, and there is no `compressionLevel` knob to invent flags for.
* Encryption: `ssh` is the transport and is always on implicitly. **tar has no
  `--encrypt` flag**, so nothing pretends otherwise; for encryption at rest use
  rclone's `crypt`.
* `--numeric-owner` is always emitted on create, and the notes explain why: it is
  what prevents uid-1001 on the source from quietly becoming somebody else's
  account on the destination (addendum §7: `R` sync means numeric owners).
* `perms` chooses the `p` letter in the create flags and `-p` in the generated
  extract command. With `perms: false` a note tells you to add
  `--no-same-owner`/`--no-same-permissions` to the *extract* command — they are
  extract-side switches, and emitting them on the create side would be a no-op
  dressed up as behaviour (`--no-perms` is not a tar option at all). No
  `--mode=` expression is generated: a set-mode mask silently rewrites every mode
  in the tree, which should be an operator's explicit choice.
* `times` has no create-side flag (tar records mtime always and restores it by
  default); `delayUpdates`/`overwriteOlder` are not modelled for tar, because the
  equivalents (`--delay`, `--skip-old-files`) change which files are written at
  all. `ignoreExisting` is reported, not translated.
* No `--checkpoint` is invented for a progress bar: `--checkpoint=10000
  --checkpoint-action=echo` is far too noisy to be a progress bar, and
  `--totals --verbose` is not one either. tar's honest answer — stated in
  `caveats[]` — is "no per-file progress"; `pv` in the middle of the pipe is the
  suggestion.
* Filters are supported with tar's *actual* defaults: patterns are unanchored and
  `*` does not match `/`, which is why `--exclude=.git` prunes a nested
  `.git` without any `**`. The `--exclude=` arguments are generated on the
  **creating** side only — the extracting side is handed a byte stream and cannot
  re-apply a selection it was never told about — so what the archive holds is
  decided entirely before the pipe starts, and a selective *include* set is
  refused outright rather than approximated by excludes.

### 6.3 rclone → S3

`rclone copy` (additive) versus `rclone sync` when `deleteExtra` asks for a
mirror, plus `--transfers=N` from `concurrency`, `--bwlimit` from
`bandwidthKbps` (emitted as **plain bytes/s**: rclone's units are bytes, its
suffixes are binary, and rsync's `--bwlimit` is kB/s — so the arithmetic is done
once, loudly, in a note), `--checksum` from `checksum`, `--dry-run -vv` from
`dryRun` (`-vv` because a bare `--dry-run` prints almost nothing) and `--link`
from `hardLinks`. Nothing else: `--retries`, `--low-level-retries`, `--contimeout`,
`--timeout` and `--max-backlog` are **not** emitted and not pretended to be — they
are per-deployment knobs (a flaky VPN wants different numbers than a datacentre),
they vary by rclone version, and RackMap does not have a field for them, so a
generated command that silently set `--retries=5` would be a policy you never
asked for. Add them by hand if you need them. Same reasoning for `--fast-list`
(memory-vs-request trade-off depends on the backend) and `--ignore-case`
(re-matches your patterns against a case-folded world).

The remote itself must be configured — a bare `--s3-endpoint http://…` is not
accepted by rclone, so a named remote plus the `RCLONE_CONFIG_MYS3_*` environment
variables are the documented path, and the generated operand is exactly
`${RACKMAP_RCLONE_REMOTE}:bucket/prefix`.

Size and age bounds inside a rule (`minBytes`/`maxBytes`/`olderThanMs`) are
**refused** rather than translated: rclone's `--min-size`/`--max-size` are global,
not per-rule, and silently widening "only these 5 MB logs" into "nothing over 5 MB
anywhere" is the exact mistake this module exists to prevent. `includeRegex` *is*
supported — it compiles to rclone's own regexp form `/{(?i)…}` (`--filter`
patterns are matched against the whole relative path, so the `^…$` anchoring is
semantic, not decoration).

### 6.4 AWS CLI → S3

`aws s3 sync` (with `--delete`) or `aws s3 cp --recursive`, `--region` when the
request names one, `--dryrun`, `--no-overwrite` for `ignoreExisting`,
`--checksum-mode ENABLED` for `checksum` (with a caveat that it *validates* rather
than *selects*), `--max-concurrent-requests` for `concurrency` plus a caveat that
it is a config option in some versions, and always `--only-show-errors
--no-progress`. `TransferEndpoint` has no encryption, storage-class, ACL,
cache-control or content-type fields, so none of `--sse aws:kms`,
`--sse-kms-key-id`, `--storage-class`, `--acl`, `--cache-control` or
`--content-type` appear: they would be defaults you never chose, applied to data in
somebody else's bucket.

`--endpoint-url` is **not** emitted even when the endpoint is stored. An endpoint
decides where the bytes land, and RackMap will not silently aim an aws CLI at a
host it picked for you; the URL is printed in a caveat so you can add the flag
yourself after confirming it (`AWS_ENDPOINT_URL` is the modern alternative, and a
MinIO/Ceph gateway needs the matching `--region`, which *is* emitted).

Two S3-specific rules are stated and enforced, and both come from the CLI's own
documentation:

* **later** `--include`/`--exclude` win, the opposite of rsync — so RackMap emits
  the list in reverse order and says so in a note;
* `--recursive` is emitted **only** for `cp` of something declared as a directory.
  On `cp`, `--recursive` turns a key into a *prefix*, so `aws s3 cp --recursive
  s3://bucket/app/prod` would copy every key under `app/prod/` when you asked for
  the one object `app/prod/app.env`. A single-object transfer therefore gets a bare
  `cp` plus a note, and `sync` never needs the flag at all;
* patterns are matched against the path *with the source prefix*, so `*.log`
  would never match anything: RackMap emits `*`-prefixed alternates, but refuses
  any pattern that would silently widen (a `*` crossing `/` inside one element,
  or a wildcard that is not in the last element) rather than quietly matching
  more than you asked for.

`sync` deletes only with `--delete`, so `--delete` accompanies it when you ask
for a mirror — with `--dryrun` as `checkFirst`, because there is no `--dry-run`.
There is no rate limit in the AWS CLI, so `bwlimitKbps` is refused instead of
being approximated with `--expected-size`. Credentials are guidance, never text.

---

## 7. Filters: one language, many dialects

`file-filters.ts` is the single source of truth. Backup jobs, the preview
endpoint and every code generator in this document go through `compileFilter()`,
which has **no clocks and no I/O**: pass `nowMs` in, evaluate as many subjects as
you like. That parity is the point — a preview must agree with the command, and
both must agree with rsync, or the preview is a lie.

### 7.1 Syntax (rsync's documented grammar)

| Token | Meaning |
| --- | --- |
| `?` | any character except `/` |
| `*` | any run of characters, not crossing `/`, matches leading dots |
| `**` | any run including `/` |
| `***` (trailing) | the directory **and** everything under it — the only way to say that: `upload***` |
| trailing `/` | directories only; a bare directory name prunes that directory and its whole subtree |
| leading `/` | anchored to the transfer root, not to the current directory |
| `/a/**/b` | `a/b`, `a/x/b`, `a/x/y/b` |
| first match wins | in rule order; `include` rules are not "additive unless excluded" |

Every ceiling in that paragraph is an exported constant (`MAX_RULES_PER_LIST`,
`MAX_PATTERNS_PER_FIELD`, `MAX_GLOB_CHARS`, `MAX_REGEX_CHARS`,
`MAX_TOTAL_PATTERN_CHARS`), not an environment variable: these two modules are
pure, so reading `process.env` would make them untestable and would let a config
change alter a *verdict*. (The surrounding file-transfer feature does use the
`FILES_*` environment prefix — `FILES_MAX_*`, `FILES_TEXT_MAX_BYTES` — for the
request-level caps owned by the routes layer; those bound the HTTP input, these
bound the compiled engine.)

Leading `./` is unnecessary; backslashes are literal, not escapes. A `//`
anywhere is rejected (rsync reads `//` as a filter-rule split), as is `.`/`..`
(a filter must never describe a path outside its root), an absolute `paths:`
entry, a `names:` entry containing `/`, an unknown `preset`, a regex that does not
compile, and anything over the ceilings above — each reported as
`FilterParseError.rulePath`, which the API turns into `400`. A lone `**` is
accepted on purpose: "everything" is a legitimate (if pointless) request, and
silently rewriting it would make the preview disagree with the command.

Regex is opt-in and screened (`validateRegex`, `regexDenialReason`), because
`compileFilter()` runs on user input behind a preview endpoint and a single
catastrophic pattern is a denial-of-service bug with a filter-shaped login. Three
shapes are refused: a quantified group nested in a quantified group (`((a|aa)+)+`),
an ambiguous repetition whose branches consume different lengths (`(a|aa)+`,
`(foo|foobar)*`), and a repetition count above 999. Deterministic ones like
`(jpg|png|gif)+`, `(\d|\w)+` or `^(vendor|node_modules)/` pass; JS's backtracker is
linear for those.

### 7.2 Translation

| Engine concept | rsync | tar | rclone | AWS CLI |
| --- | --- | --- | --- | --- |
| `includeGlobs: ["*.log"]` | `--include=*.log` (bare glob = basename at any depth, exactly like the engine) | impossible: tar has `--exclude` only → refusal | `--filter=+*.log` | `--include '*.log'` (+ `--include '*/*.log'`-style alternates, because patterns match the key *with* the source prefix) |
| `excludeGlobs: ["node_modules/"]` | `--exclude=node_modules/` (trailing `/` = directories, pruned at any depth) | `--exclude=node_modules` | `--filter=-node_modules` + `--filter=-node_modules/**` | `--exclude 'node_modules/*'`, `'*/node_modules/*'`, … |
| `names: ["keep.me"]` | `--include=keep.me` | refused (an include cannot be expressed) | `--filter=+keep.me` | `--include 'keep.me'` (+ prefix forms) |
| `paths: ["a/b.txt"]` | `--include=/a/b.txt` (engine anchoring is transcribed as rsync's own root anchor; `globToRsyncPattern()` also anchors any pattern containing a slash) | the anchor is **dropped** — `--anchored` is a command-wide switch → widened-match caveat | `--filter=+a/b.txt` | `--include 'a/b.txt'` |
| `ext: ["log"]` | per-extension `--include=*.log` | refused | per-extension `+` rules | per-extension `--include` |
| `olderThanMs` / `newerThanMs` / `minBytes` / `maxBytes` / `maxDepth` | **no option** → `find` + `--files-from` list (forced `args` style → refusal) | refused | refused (rclone's `--min-size`/`--max-size` are global, not per-rule, so translating them would widen the rule) | refused |
| `includeRegex` | **refused**: rsync's `regex` rule is whole-path, case-sensitive ERE, so it cannot reproduce the engine's partial case-insensitive match (the `--filter=+ regex /x/` form exists, but emitting it here would copy a different set; use `rclone`) | refused | `--filter=+{{(?i)…}}`, anchored to the whole relative path | refused |
| `hidden: "exclude"` (default) | `--exclude=*/.*` (engine glob verbatim) plus the `+ */` directory-traversal line before the positives | `--exclude=.*` | `--filter=-**/.*` | `--exclude '.*'` + `--exclude '*/.*'` |

Two structural facts drive most of the table:

* **rsync** gives you no mtime and no size and no depth predicate, so age/size/depth
  selection has to be decided *before* rsync runs. `specNeedsFileList()` says
  when; the generator then returns the pair

  ```
  mkdir -p "${HOME}/.config/rackmap/transfer" && cd '/var/lib/app' && find . ! '(' '(' -name 'tmp' -o -path '*/tmp/*' ')' ')' ! '(' -path '*/.*' -o -name '.*' ')' '(' '(' -name '*.log' -size -5000001c ! -newermt "@$(( $(date +%s) - 604800 ))" ')' ')' -type f -print0 | sort -z > "${HOME}/.config/rackmap/transfer/files.list"
  ```

  ```
  rsync -e "ssh …" -rl -0 -s "--files-from=${HOME}/.config/rackmap/transfer/files.list" -m ops@h1.example.com:/var/lib/app /backups/app
  ```

  Two details are load-bearing. The list is **root-relative** — rsync resolves a
  `--files-from` line against the source root, so an absolute list fails with
  `link_stat "/abs/root/abs/root/x" failed`, which is how this was caught. That is
  why the pipeline is `cd ROOT && find . … -print0` and *not*
  `find ROOT -printf '%P\0'`: BusyBox `find` (the base image of every Alpine host,
  and of RackMap's own container) has no `-printf` at all, and the `find .` form
  prints `./x`, which rsync accepts. The size terms are byte-exact (`-size -Nc`
  means "strictly smaller than N bytes", so `maxBytes: 5000000` is `-size -5000001c`
  and `minBytes: 1024` is `! -size -1024c`) because the block-rounded `-size 5000k`
  form disagrees with the engine's byte comparison and, for a maximum below 1024
  bytes, silently matches nothing. The age term is `! -newermt "@(now - bound)"`, where `now`
  comes from `date +%s` **at run time** (which is why `date` joins `requires[]`), and NOT
  `-mtime +N`: 36 hours and 167 hours both round to `+7`, so a day-rounded term would make the
  reviewed command select a different set than the preview the operator approved. `find -newermt`
  does not exist on BusyBox — the command fails loudly there, which is deliberate: the `-mtime`
  fallback would not have failed, it would have quietly copied the wrong files (see
  `caveats`).
  The `find` predicates come from the same compiled filter, so
  `compileFilter(spec, { nowMs }).test()` and the list agree **term for term** —
  that parity is asserted by executing the generated pipeline against a real tree in
  `src/tests/file-transfer-cmd-find-parity.test.ts`. NUL output avoids the newline
  problem entirely, and `sort -z` satisfies the man page's "sorted input"
  requirement. `--files-from` implies nothing, so `-r` comes from the archive
  letters, `--from0` is `-0`, `-s` (`--secluded-args`) is explicit — and
  `--old-args` is never emitted — and `--prune-empty-dirs` (`-m`) is added when the
  set is selective. The notes warn that `--size-only` or `--checksum` may be needed
  when the two sides' clocks disagree, and that a file deleted between `find` and
  `rsync` aborts with "file has vanished". Both side files (`files.list`,
  `filters.conf`) have fixed names under `GENERATED_DIR`, so two transfers must not
  share a working directory at the same moment.
* **the engine is the truth**, so the emitters do not preserve your rule order
  blindly: negatives first, then the `*/` directory-traversal line (without it
  `--include */` style patterns can never be reached), then positives, then
  `- *`. Excluded directories are never traversed, so pruning `vendor/` must
  precede any re-include beneath it.

`compileFilter().describe()` renders the compiled filter as human text for
previews, with the `hidden`/`showHidden` state spelled out; `patternSources()`
returns what matched — `glob:vendor/`, `ext:log`, `regex:…` — which is the data
behind "why was this file included?".

### 7.3 Presets

`FILTER_PRESETS` ships the defaults you would otherwise write on a whiteboard:
`config` (dotfiles included — dotfiles *are* configuration), `logs`, `code`
(`node_modules`/`vendor`/`dist`/`target`/`__pycache__`), `media`, `certs`
(private keys), `nothing-but-config`. Each carries up to `MAX_PRESETS` entries
and each is paired with `PRESET_WARNINGS` — the honest footnote (logs: consider
`olderThanMs` before shipping a year of them; media: extension filters can miss
type by extension alone; certs: private keys, so mind encryption at rest and
`--partial-dir`, and never `--delete-excluded`).

---

## 8. Reading a generated block

```
# Generated by RackMap. Review before running. Run only what you have read.
# Run this on: the source host — "/data/app" only exists there.
# Needs on that machine: rclone (and ssh for an S3-free peer if you switch tools).
# ${RACKMAP_SSH_KEY} is the private key used for the transfer.
#   Provenance: generate with ssh-keygen -t ed25519 -C rackmap-backup; copy with ssh-copy-id.
cd /data/app
rclone sync --transfers=4 --bwlimit=524288 '--filter=-**/.*' '--filter=-node_modules' '--filter=+**/*.log' '--filter=- *' --checksum /data/app ${RACKMAP_RCLONE_REMOTE}:bucket/app
```

Fields worth reading programmatically: `ok`, `refusal` (`code` is stable:
`invalid_path`, `missing_field`, `unsupported_for_tool`, `secret_in_input`,
`invalid_option`, `too_many_filters`), `requires`, `whereToRun`, `preamble`,
`stepsBefore`, `checkFirst`, `destinationPreview`, `placeholders`, and
`notes[]` — which is where every "this cannot do X" and "tar's `--exclude` on the
receiving side cannot re-apply…" honesty lives.

## 9. What is deliberately not automated

* No execution, no retries, no scheduling: generation only. Scheduling lives in
  the backup-job runner, which consumes this same filter engine.
* No SSH key provisioning — see the `RACKMAP_SSH_KEY` provenance line.
* No `--password`/`-p` style flags for rsync daemon or rclone, ever. An inline
  password lands in `~/.bash_history` and in `ps(1)` output, which is why daemon
  mode is documented as an advanced escape hatch instead of being generated.
* No progress reporting for tar, and no `--verify` flag for rsync (there isn't
  one): see §§6.2 and 5.6.

## 10. Who consumes this (transfer UI and backup jobs)

`apps/api/src/services/file-transfer.service.ts` is the first and only consumer:
it resolves an endpoint from RackMap rows (Server + credential metadata,
ObjectStoreConfig — never from client input), builds `TransferCommandInput`,
calls the exports above, and hands the result to
`POST /api/v1/files/roots/:ident/transfer-commands` plus the Files dialog. The
UI adds nothing to the grammar; if a case is missing, it is added HERE, with
tests HERE, and the dialog renders whatever comes back (`refusals[]` included,
verbatim).

Two notes the UI depends on and cannot change:

- **Audit redaction lives one level up.** The service exposes `auditSafeText()`,
  which keeps this module's `${RACKMAP_*}` placeholders (they *are* the command)
  and redacts everything else that is secret-shaped. One sanitizer, one source
  of truth; audits and responses pass through the same function.
- **HTTP pull is the seam for "download without a tool".** The dialog's curl
  block uses `GET /r/:ident/download` with a minted `sk_…` token
  (`POST /roots/:ident/transfer-token`, audited `file.transfer_token`,
  viewer-scoped, short TTL, revocable via `DELETE /api/v1/api-keys/:id` —
  explicitly short-lived + revocable, NOT one-use). It exists for every root
  kind, s3 included: bytes stream through RackMap's own bucket credentials,
  which never appear in a generated command by the rule above.

See [files.md §14](files.md) for the operator-facing story.
