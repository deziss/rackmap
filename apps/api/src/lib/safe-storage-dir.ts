import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where RackMap writes sensitive artifacts it must NOT leave in the repository:
 * transient CA private-key material during a signing operation, and terminal
 * session recordings.
 *
 * Two invariants, both enforced here rather than at the call sites:
 *
 *  1. The directory never lives inside the process's working directory. A worktree
 *     (or a checkout, in a bare-metal `pnpm dev` install) is what `git add -A`
 *     sweeps up, and a CA private key or a .cast recording committed even once is
 *     a permanent secret leak. `resolveSensitiveDir` refuses a configured path
 *     that is the cwd or below it and falls back to the OS temp directory.
 *  2. Everything created under the directory is private to the process: 0700
 *     directories, 0600 files, and `createPrivateFile` deliberately opens with
 *     O_EXCL so a pre-planted symlink cannot be followed into someone else's file.
 */

const DEFAULT_MODE = 0o700;

/** True when `child` is `parent` or lives beneath it. */
export function isSameOrInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve (and create) a directory for sensitive artifacts.
 *
 * `configured` comes from an env var. When it is unset, empty, or points inside
 * the checkout, the fallback is `<os.tmpdir()>/<name>` — which on the bundled
 * container is /tmp, on a developer machine is a real temp dir, and in either
 * case is not a git repository.
 */
export function resolveSensitiveDir(configured: string | undefined, name: string): string {
  const cwd = process.cwd();
  const candidate = configured?.trim();
  if (candidate) {
    const abs = path.resolve(candidate, name);
    if (!isSameOrInside(cwd, abs)) {
      return ensurePrivateDir(abs);
    }
    console.warn(
      `[storage] refusing to place "${name}" inside the application directory (${abs} is under ${cwd}); ` +
        `using the OS temp directory instead. Point the configured directory outside the checkout to change this.`,
    );
  }
  return ensurePrivateDir(path.join(os.tmpdir(), name));
}

/** mkdir -p with an explicit 0700 mode, even if `umask` is more permissive. */
export function ensurePrivateDir(dir: string): string {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: DEFAULT_MODE });
  }
  // mkdir's mode argument is masked by umask, and an existing directory keeps
  // whatever mode it already had. Setting it explicitly makes the outcome
  // independent of both.
  try {
    fs.chmodSync(dir, DEFAULT_MODE);
  } catch {
    // Best effort: a read-only mount will show up on the next write anyway.
  }
  return dir;
}

/**
 * A deterministic, non-escaping file name stem.
 *
 * Recording identifiers reach this code from the database, and the name is later
 * joined onto the recording directory and opened. Rather than trusting callers to
 * sanitize, every producer funnels through here: anything outside [A-Za-z0-9._-]
 * is replaced, "." and ".." (and any leading dots) are dropped, and the result is
 * length-bounded. `resolveUnder` then asserts the containment a second time, so a
 * caller that skips sanitization still cannot escape the base directory.
 */
export function safeFileStem(raw: string, maxLength = 120): string {
  const cleaned = (raw ?? "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, maxLength);
  return cleaned.length > 0 ? cleaned : "unnamed";
}

/**
 * Join `segments` onto `base` and prove the result stayed inside `base`.
 * Throws when it did not — this is the check that makes traversal in a stored
 * file name harmless instead of merely unlikely.
 */
export function resolveUnder(base: string, ...segments: string[]): string {
  const resolvedBase = path.resolve(base);
  const target = path.resolve(resolvedBase, ...segments);
  if (!isSameOrInside(resolvedBase, target)) {
    throw new Error(`Path "${segments.join(path.sep)}" escapes ${resolvedBase}`);
  }
  return target;
}

/** Create a 0600 file, failing if the path already exists (no symlink swap). */
export function createPrivateFile(filePath: string, data: string | Buffer): void {
  ensurePrivateDir(path.dirname(filePath));
  const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Run `fn` with a throwaway 0700 directory that is removed afterwards.
 *
 * Used by the CA signer: the decrypted CA private key exists on disk only inside
 * this directory, only for the duration of one `ssh-keygen` invocation, and the
 * removal happens in a `finally` so a signing failure cannot strand it.
 */
export async function withPrivateTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const root = privateWorkRoot();
  const dir = fs.mkdtempSync(path.join(root, prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leaked temp directory is cleared by the OS; never mask the real error.
    }
  }
}

let cachedRoot: string | null = null;

/** Root for throwaway signing directories (never inside the checkout). */
export function privateWorkRoot(): string {
  if (cachedRoot) return cachedRoot;
  cachedRoot = resolveSensitiveDir(process.env["SSH_CA_WORK_DIR"], "rackmap-ca-work");
  return cachedRoot;
}

/** Test hook: forget the cached root so a test can point the var somewhere else. */
export function resetPrivateWorkRootCache(): void {
  cachedRoot = null;
}
