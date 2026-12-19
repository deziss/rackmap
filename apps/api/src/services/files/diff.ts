/**
 * T5-FM-EDIT: server-side diff (RESEARCH §4).
 *
 * Why server-side: (a) the server already holds BOTH blobs — the client does
 * not; (b) a diff of two immutable content-addressed versions is itself
 * immutable and therefore cacheable forever (Cache-Control: private, immutable
 * — the key is the (a,b) id pair plus a guard: if a == current and the entry
 * later moves, a NEW pair id exists); (c) authorisation happens here, and the
 * +added/−removed counts can feed the audit row; (d) untrusted file content is
 * never diffed inside the app origin.
 *
 * Why `diff@9` (BSD-3-Clause, ESM+CJS, ~7.9 kB gzip, zero deps): `fast-diff`
 * is character-level LCS with no line anchors and no hunks — using it means
 * writing the lines→hunks layer ourselves, which costs more than the bytes it
 * saves. We emit `structuredPatch` JSON so the client renders without
 * re-parsing (`apps/web/src/components/files/versions-panel.tsx`).
 *
 * Guards: either side over FILES_TEXT_MAX_BYTES ⇒ 413 (the same cap the editor
 * imposes — a version of a file nobody can open cannot be meaningfully
 * diffed); a NUL byte in the first 8 kB ⇒ binary ⇒ 415 with only a
 * differs/identical verdict (RESEARCH §4; CWE-400: text-diffing a 2 MB binary
 * is worst-case CPU for a meaningless answer).
 */
import { structuredPatch } from "diff";
import { env } from "../../env.js";
import { AppError } from "../../lib/errors.js";
import { prisma } from "../../db.js";
import { pathKey } from "../../lib/version-store.js";
import { writeAuditDirect } from "../../lib/audit.js";
import type { AuditCtx } from "../../lib/audit.js";
import { VfsConflictError, VfsNotFoundError } from "../../lib/files/types.js";
import { versionContent } from "./versions.js";
import type { FileRoot, FileVersion } from "@prisma/client";

export const BINARY_SNIFF_BYTES = 8192;

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Unified lines with their +/-/space prefix, exactly jsdiff's hunk header order. */
  lines: string[];
}

export interface FileDiffResult {
  oldFileName: string;
  newFileName: string;
  hunks: DiffHunk[];
  added: number;
  removed: number;
  /** True when content differs beyond what hunks were clipped to show. */
  truncated: boolean;
  identical: boolean;
  a: { id: number; seq: number; contentHash: string; bytes: number };
  b: { id: number; seq: number; contentHash: string; bytes: number };
}

/** NUL in the first 8 kB = binary, by the same rule git uses. */
export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0x00) return true;
  return false;
}

export class BinaryContentError extends AppError {
  constructor(public readonly differ: boolean) {
    super("BINARY_CONTENT", differ ? "The versions differ, but at least one is binary; no line diff is produced." : "The binary versions are identical.", 415);
    this.name = "BinaryContentError";
  }
}

/** Cap hunks so a diff response cannot dwarf the files it diffs (quadratic worst cases are real). */
const MAX_HUNK_LINES = 2000;

/**
 * Diff versions `aId` and `bId` under (root, path). 0 for an id means "current"
 * — resolved to the pointer version, so the editor's default "vs current" costs
 * the client no bookkeeping.
 */
export async function diffVersions(
  root: FileRoot,
  pathNfc: string,
  aId: number,
  bId: number,
  ctx: AuditCtx,
): Promise<FileDiffResult> {
  // NOTE: diffs of RackMap-versioned content are allowed on EVERY root kind —
  // reading our own history does not double-version anything; only RESTORE onto
  // s3 is refused (versions.ts). ph is computed below from the NFC path.
  const ph = pathKey(pathNfc);
  const resolve = async (id: number): Promise<{ version: FileVersion; content: Buffer }> => {
    if (id === 0) {
      const cur = await prisma.fileEntry.findUnique({ where: { rootId_pathHash: { rootId: root.id, pathHash: ph } }, select: { currentVerId: true } });
      if (!cur?.currentVerId) throw new VfsNotFoundError("This path has no versions yet");
      const v = await versionContent(root.id, pathNfc, cur.currentVerId);
      if (!v) throw new VfsNotFoundError("Current version row is missing (integrity)");
      return v;
    }
    const v = await versionContent(root.id, pathNfc, id);
    if (!v) throw new VfsNotFoundError("No such version for this root and path");
    return v;
  };
  const [av, bv] = await Promise.all([resolve(aId), resolve(bId)]);
  if (av.version.op === "delete-marker" || bv.version.op === "delete-marker") {
    throw new VfsConflictError("A delete marker has no bytes to diff. Pick a real version on both sides.");
  }
  const cap = env.FILES_TEXT_MAX_BYTES;
  if (av.content.byteLength > cap || bv.content.byteLength > cap) {
    throw new AppError("EDITOR_TOO_LARGE", `A version exceeds FILES_TEXT_MAX_BYTES (${cap}); download both and diff them locally.`, 413);
  }
  const identical = av.version.blobHash === bv.version.blobHash;
  if (identical) {
    return shape(av, bv, [], 0, 0, false, true);
  }
  if (looksBinary(av.content) || looksBinary(bv.content)) {
    throw new BinaryContentError(true);
  }
  // Context 3 (RESEARCH §4): the diff-editor convention, matching `git diff`
  // and every unified-diff tool an operator already reads.
  const patches = structuredPatch(
    `v${av.version.seq}`,
    `v${bv.version.seq}`,
    av.content.toString("utf8"),
    bv.content.toString("utf8"),
    "",
    "",
    { context: 3 },
  );
  let added = 0;
  let removed = 0;
  let budget = MAX_HUNK_LINES;
  let truncated = false;
  const hunks: DiffHunk[] = [];
  for (const p of patches.hunks) {
    for (const line of p.lines) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
    if (budget <= 0) {
      truncated = true;
      continue; // keep counting stats, stop shipping lines
    }
    budget -= p.lines.length;
    if (budget < 0) {
      // This hunk alone would cross the cap: ship the part that fits and say
      // so. Shipping the whole oversized hunk because it arrived first would
      // make MAX_HUNK_LINES a lie exactly when it matters most.
      truncated = true;
      const keep = Math.max(0, p.lines.length + budget);
      hunks.push({ oldStart: p.oldStart, oldLines: p.oldLines, newStart: p.newStart, newLines: p.newLines, lines: p.lines.slice(0, keep) });
    } else {
      hunks.push({ oldStart: p.oldStart, oldLines: p.oldLines, newStart: p.newStart, newLines: p.newLines, lines: p.lines });
    }
  }
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.version_diff",
    entity: "file_root",
    entityId: String(root.id),
    after: { pathHash: ph, a: av.version.id, b: bv.version.id, added, removed },
  }).catch((err) => console.error("[files-diff] audit failed:", err));
  return shape(av, bv, hunks, added, removed, truncated, false);
}

function shape(
  av: { version: FileVersion; content: Buffer },
  bv: { version: FileVersion; content: Buffer },
  hunks: DiffHunk[],
  added: number,
  removed: number,
  truncated: boolean,
  identical: boolean,
): FileDiffResult {
  const ref = (v: FileVersion, c: Buffer) => ({ id: v.id, seq: v.seq, contentHash: `sha256:${v.blobHash}`, bytes: c.byteLength });
  return {
    oldFileName: `v${av.version.seq}`,
    newFileName: `v${bv.version.seq}`,
    hunks,
    added,
    removed,
    truncated,
    identical,
    a: ref(av.version, av.content),
    b: ref(bv.version, bv.content),
  };
}
