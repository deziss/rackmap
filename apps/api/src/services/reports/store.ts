import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../../env.js";
import {
  ensurePrivateDir,
  isSameOrInside,
  resolveUnder,
  safeFileStem,
} from "../../lib/safe-storage-dir.js";

/**
 * Where generated report files live (T2-5).
 *
 * Same rule as the SSH recordings, and the same helper enforces it
 * (`lib/safe-storage-dir.ts`): a report artifact is a copy of the fleet's
 * inventory, entitlements or certificate estate, so it must never land inside a
 * git checkout, where `git add -A` would publish it. Resolution order:
 *
 *   REPORT_DIR  →  $BACKUP_DIR/reports  →  <os.tmpdir()>/rackmap-reports
 *
 * Anything that resolves to a path under the process's working directory is
 * refused with a warning, exactly like SSH_RECORDING_DIR. Directories are 0700
 * and files 0600 so a shared host does not hand the fleet to whoever can read
 * /tmp.
 *
 * Layout is one directory per run: reportsDir()/r<runId>/<safe-stem>.<fmt>. A
 * run's artifacts therefore die together with the run's retention clock, and a
 * directory listing of the store never needs the database to be interpretable.
 */

const REPORT_DIR_NAME = "rackmap-reports";

let cachedDir: string | null = null;

export function reportsDir(): string {
  if (cachedDir) return cachedDir;
  const cwd = process.cwd();
  const configured = (process.env.REPORT_DIR ?? env.REPORT_DIR ?? "").trim();
  if (configured) {
    const abs = path.resolve(configured);
    if (!isSameOrInside(cwd, abs)) {
      cachedDir = ensurePrivateDir(abs);
      return cachedDir;
    }
    console.warn(
      `[reports] REPORT_DIR="${configured}" is inside the application directory (${abs}); ` +
        "using a fallback instead. Report files contain fleet inventory and must not be inside a git checkout.",
    );
  } else if ((env.BACKUP_DIR ?? "").trim()) {
    const abs = path.resolve((env.BACKUP_DIR ?? "").trim(), REPORT_DIR_NAME);
    if (!isSameOrInside(cwd, abs)) {
      cachedDir = ensurePrivateDir(abs);
      return cachedDir;
    }
    console.warn(`[reports] BACKUP_DIR resolves inside the application directory (${abs}); using the OS temp directory instead.`);
  }
  cachedDir = ensurePrivateDir(path.join(os.tmpdir(), REPORT_DIR_NAME));
  return cachedDir;
}

/** Test hook: forget the cached directory so a spec can point REPORT_DIR elsewhere. */
export function resetReportsDirCache(): void {
  cachedDir = null;
}

/** Deterministic artifact name for one format of one run. */
export function artifactFileName(definitionId: number | null, runId: number, format: string): string {
  const base = safeFileStem(`report-${definitionId ?? "orphan"}-run-${runId}`);
  return `${base}.${format}`;
}

/**
 * Absolute path for a stored artifact, with the containment assertion
 * (`resolveUnder`) that makes a hostile `fileName` column harmless.
 */
export function artifactPath(runId: number, fileName: string): string {
  return resolveUnder(reportsDir(), `r${runId}`, safeFileStem(fileName));
}

/** Writes one artifact with 0600 permissions and returns its byte length. */
export function writeArtifact(runId: number, fileName: string, data: Buffer): { path: string; bytes: number; safeName: string } {
  const safeName = safeFileStem(fileName);
  const target = resolveUnder(reportsDir(), `r${runId}`, safeName);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, data, { mode: 0o600 });
  return { path: target, bytes: data.length, safeName };
}

/** Reads an artifact back. Throws when retention already removed it. */
export function readArtifact(runId: number, fileName: string): Buffer {
  return fs.readFileSync(artifactPath(runId, fileName));
}

export function artifactExists(runId: number, fileName: string): boolean {
  try {
    return fs.existsSync(artifactPath(runId, fileName));
  } catch {
    // A path that fails the containment check is by definition not present.
    return false;
  }
}

/** Removes a run's whole directory (retention and explicit delete share this). */
export function removeRunDir(runId: number): number {
  const dir = resolveUnder(reportsDir(), `r${runId}`);
  let bytes = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      try {
        bytes += fs.statSync(path.join(dir, f)).size;
      } catch {
        // raced with another prune; nothing to count
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return 0;
  }
  return bytes;
}
