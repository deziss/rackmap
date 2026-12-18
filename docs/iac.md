# 📦 Infrastructure as Code — `rackmap.yaml` (T4)

RackMap can be reconciled **from** a file. `rackmap.yaml` is a declarative
description of locations, racks, servers, services, tags and maintenance
windows; you keep it in Git, and the `iaac` feature plans and applies it into
the database. It is the mirror image of the NetBox publisher (T3-A): that one
pushes RackMap's inventory out, this one pulls a declared inventory in.

```
Git repo with rackmap.yaml          RackMap database
        │                                   ▲
        │  pnpm iaac plan   (dry run)       │
        ├──────────────────────────────────►│  nothing written
        │  pnpm iaac apply  --yes           │
        └──────────────────────────────────►│  creates/updates applied
        ◄───────────────────────────────────┤  pnpm iaac pull
                              (export: DB → file, secret-free)
```

- API: [`/api/v1/iaac`](api.md#infrastructure-as-code-iaac)
- Permissions: `iaac.read`, `iaac.plan`, `iaac.apply` ([rbac.md](rbac.md))
- Settings: `IAC_*` ([CONFIGURATION.md](CONFIGURATION.md#infrastructure-as-code--rackmapyaml-t4))
- CLI: `apps/api/scripts/iaac.ts` (`pnpm iaac …` in `apps/api`)
- Example file: [`../examples/rackmap.yaml`](../examples/rackmap.yaml)

## The three rules

1. **No secrets in the file. Ever.** Before anything else, the *raw parsed
   tree* is scanned for keys whose names look like credentials (`password`,
   `token`, `secret`, `sshkey`, `passphrase`, … case- and punctuation-
   insensitive at any depth) and the whole file is refused, with the offending
   **paths** listed — values are never echoed anywhere. Credentials are
   referenced **by name only**:

   ```yaml
   credential: vault:hosts/web-01
   ```

   This is an *annotation*, honestly stated: RackMap stores server passwords
   as opaque sealed values, not under user-chosen names, so apply records the
   reference's existence in the plan and writes **nothing** — it never sets,
   changes or clears a stored credential. Export never emits `credential:` at
   all, so a `pull` + `apply` round-trip cannot touch secret material in either
   direction. The file is always safe to commit.

2. **The plan is the product.** Every apply either goes through a plan you
   read (a `planId` from `POST /iaac/plan`, valid `IAC_PLAN_TTL_MINUTES`) or
   re-plans your exact document and refuses anything it would not have shown
   you. `confirm: true` is mandatory on every path; `--yes` is mandatory in
   the CLI. A plan is claimed exactly once — two applies cannot consume one
   plan.

3. **A hand-created row can never be deleted.** Deletions happen only with
   `prune` AND `IAC_ALLOW_PRUNE=true` AND the `iaac.apply` permission, and
   even then only for rows the importer itself created — recorded in a
   provenance table (`IacManaged`). If a human edits a managed server, rack,
   service or window through the normal API/UI, its provenance is dropped at
   that moment: the human took it over, and prune will report it as
   *protected* forever after. Prune of servers and services is a **soft
   delete** (the trash can still save you); re-adding the object to the file
   restores the same row instead of twin-creating it.

## The file (v1)

```yaml
version: 1
locations: []           # name
racks: []               # name + location  (code, heightU, depthMm, notes)
servers: []             # hostname (+ip)    (tags, location, rack, rackUnit…)
services: []            # serviceName       (server, port, tags, status…)
tags: []                # name              (color "#rrggbb")
maintenanceWindows: []  # name              (kind, startsAt, scope, targets…)
```

Objects are keyed the way a human names them — hostname, `name@location`,
service name, window name — never a database id, so the file survives a
backup-restore. Duplicate keys are refused in the schema. References are
resolved in dependency order (tags, locations → racks → servers → services →
windows), and objects may reference **other objects the same file creates**;
an unresolvable reference becomes a *skipped* plan item with a stated reason,
never a crash or a partial guess.

Omission is declarative. If a managed server is in the database mounted in a
rack and the file entry no longer lists `rack:`, the plan says *un-mount*.
The one exception is tags on servers/services *created outside* this feature:
first contact does not silently wipe someone's tagging.

### The YAML subset (and why hand-rolled)

The parser (`apps/api/src/lib/rackmap-file.ts`, zero dependencies) accepts:
block mappings, block sequences, flow lists `[a, b]`, single/double quoted
strings, `true/false/null`, integers, floats, and `#` comments. It refuses —
with **line numbers**, never a silent misparse — anything outside that: tabs
in indentation, inconsistent indents, duplicate keys, a scalar value on a key
that has children, `yes/no/on/off` as booleans, multi-document streams,
anchors/aliases, flow *mappings* (`{a: 1}`) and any mapping inside a flow
list. Round-trip is tested: `parse(serialize(parse(x))) === parse(x)`,
byte-for-byte stable, keys and lists emitted in a fixed deterministic order
so `git diff` on an exported file only shows real changes.

The justification for hand-rolling: `js-yaml`/`yaml` add a large dependency
surface and accept anchors, merge keys, aliases and alias-bombs — everything
an inventory file must not have. A refused construct is a *feature*: v1 stays
a machine-writable, diff-friendly subset, and `iaac pull` output always
re-parses.

## What the plan shows

Each planned item is `create | update | restore | delete | protected | skip |
no-op` with a field-level `{from, to}` diff for updates and a one-line reason
for skips, deletes and protections. Nothing is hidden: items beyond the list
cap are counted, and a warning says the list (not the counts) was truncated.
Counts always cover the whole plan.

## Apply semantics worth knowing

- Creates go through the **same services** the UI uses (slug generation,
  hashing, audit, licence quota). A licence over quota makes individual
  creates *skip* with a stated reason — it never half-applies a server.
- Updates re-resolve names at execution time; apply re-verifies the plan
  hash matched what you read and refuses a stale or already-consumed plan.
- Deletes execute in reverse dependency order (services/servers → racks →
  locations → tags), and a rack/location/tag still in use by something is
  *skipped* with a reason, not force-deleted.
- Per-object outcomes (applied/failed/skipped + reason) are recorded on the
  run; the run is `completed`, `partial` or `failed`. `GET /iaac/runs/:planId`
  replays them.
- Plan, apply and export are audit-logged (`iaac.plan`, `iaac.apply`,
  `iaac.export`) like every other sensitive path.

## The CLI

```bash
cd apps/api
RM_API_URL=https://rackmap.example.com RM_API_KEY=rm_live_xxx pnpm iaac plan rackmap.yaml
RM_API_URL=… RM_API_KEY=… pnpm iaac apply rackmap.yaml --prune --yes
RM_API_URL=… RM_API_KEY=… pnpm iaac pull --out rackmap.yaml --location DC1
RM_API_URL=… RM_API_KEY=… pnpm iaac runs
```

The key's user needs `iaac.plan`/`iaac.apply`/`iaac.read` respectively.
`apply` always re-plans first and prints the plan; the CLI refuses a plan
containing deletions unless `--prune` was passed.

## Deliberate limits of v1 (said out loud)

- **Unknown inner keys are ignored** (forward compatibility); unknown
  top-level keys warn. A typo inside a server (`ramm: 64GB`) is silently
  dropped — Git review is your linter. Chosen deliberately over refusing
  every future version's fields; this is the documented cost until v2
  tightens it.
- `credential:` is annotation only (see rule 1); RackMap never validates that
  the named secret exists.
- No BMC/ILO/iDRAC references; the out-of-band module owns those secrets and
  stays secret-store-side.
- Tags are never auto-created: a `tags:` name the file doesn't declare and
  the database doesn't have makes the owner *skip*.
- Window `targets` referencing unknown objects are a skip on the whole
  window, not a partial window.
- There is no Terraform provider and no web editor for the file. v1 is file +
  CLI + API; the UI keeps the human takeover path (which is exactly what the
  provenance handoff is for). Plan history stays in the database; the file's
  own history stays in Git, where it belongs.
- Export covers the whole shape with optional `location`/`tag` filters and a
  parents-closure (a server's location/rack are included when the server is).
  It is deterministic and secret-free by construction.
