/**
 * T5-FM-EDIT: retention = the honest S3-lifecycle mapping (RESEARCH §3):
 *
 *   • the CURRENT version is always protected       (= "latest" is never deleted)
 *   • if current is a delete-marker, protect the newest REAL version
 *      (pruning a path to zero restorable states is data loss, not lifecycle)
 *   • protect the newest FILES_VERSION_KEEP_COUNT noncurrent real versions
 *      regardless of age                             (= NewerNoncurrentVersions; AWS caps at 100 so the env bound does)
 *   • protect anything younger than FILES_VERSION_KEEP_DAYS
 *      (0 disables the age rule; count rule still applies)  (= NoncurrentDays)
 *   • keepForever wins outright                      (= pin, ObjectLock analogue)
 *   • never prune a row that ANOTHER un-expired row names as its causeVerId
 *      (our restore provenance is stronger than S3's — S3 cannot need this
 *       rule because it does not track restores; our linear log does, so the
 *       provenance chain the docs promise must survive lifecycle)
 *
 * Two sweeps, like S3 (RESEARCH §3 / the header of versions.ts):
 *
 *   sweep 1 (this file, `planStoreProtection`) decides WHO IS PROTECTED.
 *   sweep 2 (`runGc` inside the same job) deletes blobs that are (a) referenced
 *   by no protected row ANYWHERE (content-addressing means the refcount is
 *   global, across paths and tenants) and (b) older than FILES_GC_GRACE_MINUTES
 *   on disk. Rows are NEVER changed or deleted by either sweep — a version the
 *   lifecycle "pruned" stays listed with `blobPresent: false` and a clear
 *   expiry story, which is a truthful UI and an auditable log. The grace window
 *   is what makes the rows-before-blobs commit order in versions.ts crash-safe.
 *
 *   budget: after protection, if the PROTECTED bytes exceed FILES_STORE_MAX_BYTES,
 *   the globally oldest noncurrent unprotected-from-budget rows lose protection
 *   too (never current, never keepForever, never a marker); deletion still waits
 *   the grace window — so an over-budget store says so through an alert rather
 *   than yanking bytes from under a reader.
 *
 * Scheduling: ONE croner object (reports/scheduler.ts idiom, protect+catch)
 * under the `files:versions-prune` job lock, so N replicas sweep once.
 * Nothing here touches a VFS or a remote host — retention is entirely local.
 */
import { Cron } from "croner";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { withJobLock } from "../job-lock.service.js";
import { emitAlert } from "../alerting/emit.js";
import { listBlobs, deleteBlob } from "../../lib/version-store.js";

export interface VersionRowLite {
  id: number;
  rootId: number;
  pathHash: string;
  seq: number;
  blobRef: string | null;
  op: string;
  keepForever: boolean;
  createdAt: Date;
  causeVerId: number | null;
  bytes: number;
}

export interface ProtectionPlanInput {
  rows: VersionRowLite[];
  currentVerId: number | null;
  keepCount: number;
  keepDays: number;
  nowMs: number;
}

/**
 * Pure: the protected row ids for ONE path. Zero I/O, zero Date.now() (the
 * caller injects the clock — same discipline as compileFilter in RESEARCH §8),
 * so every lifecycle rule above is unit-testable with fixtures.
 */
export function protectedVersionIds(input: ProtectionPlanInput): Set<number> {
  const rowsDesc = [...input.rows].sort((a, b) => b.seq - a.seq);
  const byId = new Map(rowsDesc.map((r) => [r.id, r]));
  const protect = new Set<number>();

  // current
  const cur = input.currentVerId != null ? byId.get(input.currentVerId) : undefined;
  if (cur) protect.add(cur.id);
  // marker ⇒ newest real must survive (never zero restorable states)
  if (!cur || cur.op === "delete-marker") {
    const newestReal = rowsDesc.find((r) => r.op !== "delete-marker");
    if (newestReal) protect.add(newestReal.id);
  }
  // count rule — newest N noncurrent versions regardless of age. S3's
  // NewerNoncurrentVersions counts every noncurrent version INCLUDING delete
  // markers, so they occupy a slot here too (protecting a marker costs no disk
  // at all — it has no blob — it only keeps the honest "(deleted)" row
  // rendered a little longer, which is also exactly what S3 does).
  let kept = 0;
  for (const r of rowsDesc) {
    if (kept >= input.keepCount) break;
    if (r.id === cur?.id) continue;
    protect.add(r.id);
    kept++;
  }
  // age rule — keepDays <= 0 DISABLES the rule entirely (= "no age limit").
  // An enabled window still protects every row inside it regardless of count,
  // matching S3's NoncurrentDays semantics.
  if (input.keepDays > 0) {
    const cutoff = input.nowMs - input.keepDays * 86_400_000;
    for (const r of rowsDesc) {
      if (r.createdAt.getTime() >= cutoff) protect.add(r.id);
    }
  }
  for (const r of rowsDesc) {
    if (r.keepForever) protect.add(r.id);
  }
  // causeVerId rule: a restore that is itself PROTECTED or un-expired keeps its
  // cause version alive; a restore already beyond the window no longer does —
  // that is what "inside the window" means in the brief. (keepDays <= 0 means
  // nothing expires, so every restore keeps vouching for its cause.)
  const unexpired = (r: VersionRowLite) => input.keepDays <= 0 || r.createdAt.getTime() >= input.nowMs - input.keepDays * 86_400_000;
  for (const r of rowsDesc) {
    if (r.causeVerId != null && (protect.has(r.id) || unexpired(r))) {
      if (byId.has(r.causeVerId)) protect.add(r.causeVerId);
    }
  }
  return protect;
}

/* ── sweeps ────────────────────────────────────────────────────────────────── */

export interface PruneGcResult {
  entries: number;
  versions: number;
  protectedVersions: number;
  blobs: number;
  blobsDeleted: number;
  bytesReclaimed: number;
  /** Unreferenced but still inside the grace window (S3's "asynchronously"). */
  blobsDeferred: number;
  budgetBytes: number;
  /** Rows whose protection the STORE_MAX_BYTES budget revoked this run. */
  budgetRevoked: number;
  overBudget: boolean;
}

const ENTRY_CHUNK = 2000;

/**
 * One full lifecycle run (prune-plan → budget → GC). Idempotent and safe to
 * run on demand right after the cron tick: the decision is a pure function of
 * the rows + clock + disk, and deletion is by absence-of-reference.
 */
export async function runPruneAndGc(nowMs: number = Date.now()): Promise<PruneGcResult> {
  const out: PruneGcResult = {
    entries: 0,
    versions: 0,
    protectedVersions: 0,
    blobs: 0,
    blobsDeleted: 0,
    bytesReclaimed: 0,
    blobsDeferred: 0,
    budgetBytes: 0,
    budgetRevoked: 0,
    overBudget: false,
  };
  const keepCount = env.FILES_VERSION_KEEP_COUNT;
  const keepDays = env.FILES_VERSION_KEEP_DAYS;
  const graceMs = env.FILES_GC_GRACE_MINUTES * 60_000;

  // Sweep 1: walk every pointer with its versions (keyset by (rootId,pathHash);
  // this table only ever contains paths RackMap has versioned — small by
  // design). Rows are held in memory only as the LITE shape above: a 5 GB
  // budget with ~100 kB average version is at worst ~50k rows ≈ a few MB.
  const allRows = new Map<string, VersionRowLite[]>();
  const currentByPath = new Map<string, number | null>();
  let cursorRoot = 0;
  let cursorPath = "";
  for (;;) {
    const entries = await prisma.fileEntry.findMany({
      where:
        cursorRoot === 0 && cursorPath === ""
          ? {}
          : { OR: [{ rootId: { gt: cursorRoot } }, { rootId: cursorRoot, pathHash: { gt: cursorPath } }] },
      select: { rootId: true, pathHash: true, currentVerId: true },
      orderBy: [{ rootId: "asc" }, { pathHash: "asc" }],
      take: ENTRY_CHUNK,
    });
    if (entries.length === 0) break;
    for (const e of entries) {
      out.entries++;
      cursorRoot = e.rootId;
      cursorPath = e.pathHash;
      const rows = (await prisma.fileVersion.findMany({
        where: { rootId: e.rootId, pathHash: e.pathHash },
        select: { id: true, rootId: true, pathHash: true, seq: true, blobRef: true, op: true, keepForever: true, createdAt: true, causeVerId: true, bytes: true },
        orderBy: { seq: "desc" },
        take: 5000,
      })) as VersionRowLite[];
      out.versions += rows.length;
      allRows.set(`${e.rootId}/${e.pathHash}`, rows);
      currentByPath.set(`${e.rootId}/${e.pathHash}`, e.currentVerId);
    }
  }

  const protectedIds = new Set<number>();
  for (const [k, rows] of allRows) {
    const prot = protectedVersionIds({ rows, currentVerId: currentByPath.get(k) ?? null, keepCount, keepDays, nowMs });
    for (const id of prot) protectedIds.add(id);
    out.protectedVersions += prot.size;
  }

  // Blob refcounts over PROTECTED rows only. Content addressing makes the
  // refcount global (two paths holding the same bytes share one file), so the
  // budget revocation must decrement, not delete: a blob survives as long as
  // ANY protected row anywhere names it.
  const refcount = new Map<string, number>();
  const blobBytes = new Map<string, number>();
  // A row committed (or just unprotected) within the grace window still pins
  // its blob for one more cycle: the sweep's DB snapshot races a concurrent
  // commit whose blob is seconds old, and S3-style deletion is async anyway.
  const graceCutoffMs = nowMs - graceMs;
  const gracePins = new Set<string>();
  let protectedBytes = 0;
  for (const rows of allRows.values()) {
    for (const r of rows) {
      if (!r.blobRef) continue;
      if (protectedIds.has(r.id)) {
        if (!refcount.has(r.blobRef)) {
          refcount.set(r.blobRef, 0);
          blobBytes.set(r.blobRef, r.bytes);
          protectedBytes += r.bytes;
        }
        refcount.set(r.blobRef, refcount.get(r.blobRef)! + 1);
      } else if (r.createdAt.getTime() > graceCutoffMs) {
        gracePins.add(r.blobRef);
      }
    }
  }
  out.budgetBytes = protectedBytes;

  // Budget pass: over FILES_STORE_MAX_BYTES, revoke protection for the
  // globally oldest noncurrent, non-keepForever, non-marker versions until the
  // projection fits. Deletion still honours the grace window — an over-budget
  // store warns through the alert plumbing rather than yanking bytes from under
  // an in-flight reader.
  if (protectedBytes > env.FILES_STORE_MAX_BYTES) {
    out.overBudget = true;
    const flat: VersionRowLite[] = [];
    for (const rows of allRows.values()) for (const r of rows) flat.push(r);
    flat.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
    for (const r of flat) {
      if (protectedBytes <= env.FILES_STORE_MAX_BYTES) break;
      if (!r.blobRef || r.op === "delete-marker" || r.keepForever) continue;
      if (!protectedIds.has(r.id)) continue;
      // The CURRENT row of some path is never revoked (its pointer would point
      // at collectable bytes; S3 keeps "latest" for exactly this reason).
      if (currentByPath.get(`${r.rootId}/${r.pathHash}`) === r.id) continue;
      protectedIds.delete(r.id);
      const n = refcount.get(r.blobRef)! - 1;
      if (n <= 0) {
        refcount.delete(r.blobRef);
        protectedBytes -= blobBytes.get(r.blobRef) ?? 0;
      } else {
        refcount.set(r.blobRef, n);
      }
      out.budgetRevoked++;
    }
    // Alert through the house plumbing; dedupKey keeps it to one incident.
    await emitAlert({
      type: "system",
      severity: "warning",
      action: "trigger",
      dedupKey: "rackmap:files:store-budget",
      title: "Files version store over FILES_STORE_MAX_BYTES",
      summary: `Protected version bytes ${protectedBytes} exceed the budget ${env.FILES_STORE_MAX_BYTES}; ${out.budgetRevoked} old noncurrent versions were marked for collection (deletion waits the ${env.FILES_GC_GRACE_MINUTES}min grace).`,
      payload: { protectedBytes, budget: env.FILES_STORE_MAX_BYTES, revoked: out.budgetRevoked },
    }).catch((err) => console.error("[files-prune] budget alert failed:", err));
  }

  // Sweep 2: GC. Every disk blob referenced by NO protected row and older than
  // the grace window is unlinked (S3 deletes it "asynchronously"; the grace is
  // what makes versions.ts's rows-before-blobs order crash-safe: an orphan from
  // a half-finished commit is simply young).
  const blobs = await listBlobs();
  out.blobs = blobs.length;
  for (const b of blobs) {
    if (refcount.has(b.hash)) continue;
    // Defer while inside the grace window (fresh blob == possible in-flight
    // commit) or while a row newer than the window still names it.
    if (nowMs - b.mtimeMs < graceMs || gracePins.has(b.hash)) {
      out.blobsDeferred++;
      continue;
    }
    const gone = await deleteBlob(b.hash).catch((err) => {
      console.error("[files-gc] unlink failed:", err);
      return false;
    });
    if (gone) {
      out.blobsDeleted++;
      out.bytesReclaimed += b.bytes;
    }
  }
  return out;
}

/* ── scheduler (reports/scheduler.ts idiom) ────────────────────────────────── */

let cron: Cron | null = null;
const JOB_LOCK = "files:versions-prune";
/** Worst-case lease; the heartbeat renews it while the sweep is alive. */
const LEASE_MS = 30 * 60_000;

export async function pruneOnce(nowMs?: number) {
  const res = await withJobLock(JOB_LOCK, LEASE_MS, () => runPruneAndGc(nowMs));
  if (!res.acquired) return { skipped: true as const };
  if (res.result.blobsDeleted > 0 || res.result.budgetRevoked > 0) {
    console.log(
      `[files-prune] protected ${res.result.protectedVersions}/${res.result.versions} versions of ${res.result.entries} paths; gc deleted ${res.result.blobsDeleted} blobs (${res.result.bytesReclaimed} B), deferred ${res.result.blobsDeferred}`,
    );
  }
  return res.result;
}

export function startFilesVersionSweeper(): void {
  if (cron) return;
  if (!env.FILES_ENABLED || !env.FILES_EDIT_ENABLED) return;
  try {
    cron = new Cron(env.FILES_PRUNE_CRON, { protect: true, catch: true }, () => {
      void pruneOnce().catch((err) => console.error("[files-prune] sweep failed:", err));
    });
    console.log(`[files-prune] nightly sweep armed (${env.FILES_PRUNE_CRON})`);
  } catch (err) {
    console.error(`[files-prune] invalid FILES_PRUNE_CRON "${env.FILES_PRUNE_CRON}" — sweep NOT armed:`, err);
  }
}

export function stopFilesVersionSweeper(): void {
  cron?.stop();
  cron = null;
}
