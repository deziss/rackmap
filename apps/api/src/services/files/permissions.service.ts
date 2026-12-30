/**
 * Permissions of files inside a FileRoot: read and change modes, ownership,
 * POSIX ACLs, attributes, SELinux labels and capabilities.
 *
 *  - ssh roots run the scripts in permission-scripts.ts over an exec channel.
 *    sftp cannot express an ACL, so this is the one Files feature that needs exec.
 *  - local roots support plain modes only (no binary is ever spawned in
 *    RackMap's own container, and its user could not chown anyway).
 *  - s3 has no POSIX permissions.
 */
import { constants } from "node:fs";
import fs from "node:fs/promises";
import type { FileRoot } from "@prisma/client";
import type { AccessCheckResult, FilePermissions, FilePermissionsResult, FilePermissionsUpdate } from "@inv/shared";
import { prisma } from "../../db.js";
import { forbidden } from "../../lib/errors.js";
import { FsLocalVfs } from "../../lib/files/local.js";
import { openNoFollow, resolveWithin, sanitizeRelativePath } from "../../lib/files/paths.js";
import { resolveDedicatedSftpCredential } from "../../lib/files/ssh-pool.js";
import { VfsConflictError, VfsDeniedError, VfsNotFoundError, VfsNotSupportedError, VfsUnavailableError } from "../../lib/files/types.js";
import { openVfs } from "../files.service.js";
import {
  describeRemoteFailure,
  execRemoteScript,
  remoteFailureToHttp,
  RemoteFailureError,
  type RemoteScriptResult,
} from "../remote-exec.service.js";
import { connectToServer, SshError, sshErrorToHttp } from "../ssh.service.js";
import {
  buildAccessCheckScript,
  buildApplyScript,
  buildInspectScript,
  JAIL_MESSAGES,
  jailRefusal,
  parseAccessCheck,
  parseApplyOutput,
  parseInspectOutput,
} from "./permission-scripts.js";

/**
 * Changes that can hand out more than write access to the root: anything run as
 * root, a new owner, a setuid/setgid program, kernel flags, labels, capabilities.
 * These need server:sudo on top of file:write.
 */
export function needsSudoPermission(input: FilePermissionsUpdate): boolean {
  return (
    input.asRoot ||
    input.owner !== undefined ||
    input.group !== undefined ||
    (input.fileMode !== undefined && /^[1-7]\d{3}$/.test(input.fileMode)) ||
    input.attributes !== undefined ||
    input.selinux !== undefined ||
    input.capabilities !== undefined
  );
}

const segmentsOf = (rel: string): string[] => (rel === "" ? [] : sanitizeRelativePath(rel).segments);

/**
 * Where an ssh root really is on the host. A hardened SFTP root is browsed from
 * inside its chroot, but exec runs outside it as the server's own SSH account.
 */
async function hostBase(row: FileRoot): Promise<{ serverId: number; base: string }> {
  if (row.serverId == null || !row.sshBasePath) throw forbidden("This ssh root is missing its server or base path");
  let jail = "";
  if (await resolveDedicatedSftpCredential(row.serverId)) {
    const access = await prisma.serverSftpAccess.findUnique({ where: { serverId: row.serverId }, select: { chrootDir: true } });
    jail = access?.chrootDir ?? "";
  }
  const base = `${jail}${row.sshBasePath}`.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
  return { serverId: row.serverId, base };
}

async function runOnHost(serverId: number, script: string, asRoot: boolean, timeoutSec: number): Promise<RemoteScriptResult> {
  let conn: Awaited<ReturnType<typeof connectToServer>>;
  try {
    conn = await connectToServer(serverId);
  } catch (err) {
    if (err instanceof SshError) throw new VfsUnavailableError(sshErrorToHttp(err).message);
    throw err;
  }
  try {
    const result = await execRemoteScript(conn.client, {
      script,
      asRoot,
      sudoPassword: conn.password,
      timeoutSec,
      maxOutputBytes: 1024 * 1024,
    });
    // SUDO_ERROR / VAULT_LOCKED reach the client as such: the UI asks for the password on them.
    const failure = remoteFailureToHttp(result, { passwordUnavailable: conn.passwordUnavailable });
    if (failure) throw new RemoteFailureError(failure, failure.message);
    return result;
  } finally {
    conn.client.end();
  }
}

function throwScriptFailure(result: RemoteScriptResult): never {
  const reason = jailRefusal(result.stderr);
  if (reason === "notfound") throw new VfsNotFoundError(JAIL_MESSAGES.notfound);
  if (reason) throw new VfsDeniedError(JAIL_MESSAGES[reason]);
  throw new VfsConflictError(describeRemoteFailure(result).slice(0, 500));
}

function assertPosix(row: FileRoot): void {
  if (row.kind === "s3") throw new VfsNotSupportedError("Object storage has no Linux permissions; use bucket policies instead");
}

export async function inspectPermissions(row: FileRoot, rel: string, asRoot: boolean): Promise<FilePermissions> {
  assertPosix(row);
  const vfs = await openVfs(row, { forWrite: false }); // feature flag, enabled, allow-list
  const segments = segmentsOf(rel);
  const key = segments.join("/");
  if (vfs instanceof FsLocalVfs) return inspectLocal(vfs.basePath, key);
  const { serverId, base } = await hostBase(row);
  const result = await runOnHost(serverId, buildInspectScript(base, segments), asRoot, 60);
  if (result.exitCode !== 0) throwScriptFailure(result);
  return parseInspectOutput(result.stdout, key);
}

export async function applyPermissions(row: FileRoot, input: FilePermissionsUpdate): Promise<FilePermissionsResult[]> {
  assertPosix(row);
  const vfs = await openVfs(row, { forWrite: true });
  const targets = input.paths.map(segmentsOf);
  const keys = targets.map((s) => s.join("/"));
  if (vfs instanceof FsLocalVfs) return applyLocal(vfs.basePath, keys, input);
  const { serverId, base } = await hostBase(row);
  const result = await runOnHost(serverId, buildApplyScript(base, targets, input), input.asRoot, 600);
  if (result.exitCode !== 0) throwScriptFailure(result);
  return parseApplyOutput(result.stdout, keys);
}

export async function checkAccess(row: FileRoot, rel: string, username: string): Promise<AccessCheckResult> {
  assertPosix(row);
  if (row.kind !== "ssh") throw new VfsNotSupportedError("Access checks need a file root on a managed server");
  await openVfs(row, { forWrite: false });
  const { serverId, base } = await hostBase(row);
  const abs = [base === "/" ? "" : base, ...segmentsOf(rel)].join("/") || "/";
  return checkHostAccess(serverId, abs, username);
}

/** Same question for any absolute path on a server. Always runs as root. */
export async function checkHostAccess(serverId: number, absPath: string, username: string): Promise<AccessCheckResult> {
  const result = await runOnHost(serverId, buildAccessCheckScript(username, absPath), true, 60);
  if (result.exitCode !== 0) throw new VfsConflictError(describeRemoteFailure(result).slice(0, 500));
  return parseAccessCheck(result.stdout, username, absPath);
}

// ── local roots ────────────────────────────────────────────────────────────

const octal = (mode: number) => (mode & 0o7777).toString(8).padStart(4, "0");

async function inspectLocal(base: string, key: string): Promise<FilePermissions> {
  const { abs } = await resolveWithin(base, key, { allowMissingFinal: false });
  const st = await fs.lstat(abs);
  if (!st.isDirectory() && !st.isFile()) throw new VfsDeniedError(JAIL_MESSAGES.special);
  return {
    path: key,
    kind: st.isDirectory() ? "dir" : "file",
    backend: "local",
    mode: octal(st.mode),
    uid: st.uid,
    gid: st.gid,
    owner: null,
    group: null,
    links: st.nlink,
    chain: [],
    acl: { supported: false, entries: [] },
    attributes: null,
    selinux: null,
    capabilities: null,
    ranAs: null,
  };
}

async function applyLocal(base: string, keys: string[], input: FilePermissionsUpdate): Promise<FilePermissionsResult[]> {
  const modeOnly =
    !input.asRoot && !input.recursive && !input.owner && !input.group && !input.acl && !input.attributes && !input.selinux && input.capabilities === undefined;
  if (!modeOnly) throw new VfsNotSupportedError("Local file roots support changing the mode of single items only");
  const results: FilePermissionsResult[] = [];
  for (const path of keys) {
    try {
      const { abs, stat } = await resolveWithin(base, path, { allowMissingFinal: false });
      if (!stat?.isDirectory() && !stat?.isFile()) throw new VfsDeniedError(JAIL_MESSAGES.special);
      const mode = stat.isDirectory() ? input.dirMode : input.fileMode;
      if (mode !== undefined) {
        const fh = await openNoFollow(abs, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          await fh.chmod(parseInt(mode, 8));
        } finally {
          await fh.close();
        }
      }
      results.push({ path, ok: true, applied: mode === undefined ? [] : ["mode"] });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const error =
        code === "EPERM" || code === "EACCES"
          ? "The account RackMap runs as does not own this file"
          : err instanceof VfsDeniedError || err instanceof VfsNotFoundError
            ? err.message
            : "The mode could not be changed";
      results.push({ path, ok: false, applied: [], error });
    }
  }
  return results;
}
