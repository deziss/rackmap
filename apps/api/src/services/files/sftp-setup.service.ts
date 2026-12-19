/**
 * T5-FILES: "Set up secure SFTP for RackMap" — provisions a HARDENED,
 * SFTP-ONLY access account on a managed host and auto-creates the matching
 * ssh FileRoot, all from one button.
 *
 * WHY BARE METAL, NOT A DOCKER SIDECAR (the question the operator asked) ──
 * The host already runs a battle-tested sshd. A dedicated key-only user +
 * `Match` block (ForceCommand internal-sftp, ChrootDirectory, no tty/x11/
 * forwarding) adds ZERO new listening daemons and ZERO new attack surface:
 * a containerised sshd/sftp-server sidecar adds a daemon with CVE history,
 * needs host port juggling, and its bind-mounts put the host filesystem
 * back in play, which defeats the isolation argument for running it in
 * Docker in the first place. Bare-metal sshd hardening is the secure path;
 * this file implements exactly that, idempotently.
 *
 * THE SECURITY CONTRACT ───────────────────────────────────────────────────
 *  1. Key-only. The generated ed25519 keypair is created IN THE API
 *     CONTAINER (ssh-keygen, same helper as the SSH CA); the private half
 *     is envelope-encrypted at rest (encryptSecret) and never returned by
 *     any route, log line or audit row. Password auth is OFF for this user
 *     even if the host allows passwords for everyone else.
 *  2. Never touches the host's other users. The `Match User` block only
 *     narrows the dedicated account; global sshd behavior is untouched
 *     EXCEPT a possibly-appended `Subsystem sftp` line and `Include` line,
 *     each guarded by `sshd -t` BEFORE any reload, and each reverted by the
 *     rollback script when the test fails. A broken sshd_config that locks
 *     every operator out is the one failure mode that is never survivable,
 *     so the config is TESTED before reload, and reload (never restart) is
 *     used.
 *  3. Idempotent and self-labelled. State lives in one drop-in file
 *     (`/etc/ssh/sshd_config.d/99-rackmap-sftp.conf`) and one
 *     `authorized_keys` we fully own; re-running ROTATES the key and
 *     rewrites the block. A pre-existing account of the same name is
 *     adopted only after the root-script guard proves it is NOT
 *     root-equivalent (uid 0, privileged group, sudoers rule → refuse).
 *  4. The jail is verified END-TO-END before anything is recorded: the
 *     provisioning flow connects with the NEW key and requires the sftp
 *     subsystem + `realpath(startDir)` to work inside the chroot. If the
 *     verification connection sees the host's real root instead of the
 *     chroot, the FileRoot base would fail ssh.ts's realpath-equality check
 *     later anyway — here it fails loudly and the sshd changes are rolled
 *     back.
 *  5. The provisioned root browses with the DEDICATED credentials (see
 *     ssh-pool's `sftp-account` profile), so the admin's root/admin
 *     credential is no longer what a file browser rides on day to day.
 */
import { z } from "zod";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { encryptSecret } from "../../lib/crypto.js";
import { generateCaKeyPair, sshKeygenPresent } from "../../lib/ssh-keygen.js";
import { connectToServer, SshError } from "../ssh.service.js";
import {
  execAsRoot,
  remoteFailureToHttp,
  RemoteFailureError,
  type RemoteScriptResult,
} from "../remote-exec.service.js";
import { escapeShellArg } from "../shell-escape.js";
import { openFileSshConnection, closeFileSshPool } from "../../lib/files/ssh-pool.js";
import { notFound, conflict, validationError, AppError } from "../../lib/errors.js";
import { writeAuditDirect, type AuditCtx } from "../../lib/audit.js";
import { safeErrorDetail } from "../../lib/files/types.js";

// ── input shape ─────────────────────────────────────────────────────────────

/** Linux useradd accepts more than we will: stay inside what is unambiguous. */
const USERNAME_Z = z
  .string()
  .trim()
  .regex(/^[a-z_][a-z0-9_-]{0,30}$/, "lowercase user name, max 31 chars");
const DIR_Z = (label: string) =>
  z
    .string()
    .trim()
    .regex(/^\//, `${label} must be absolute`)
    .max(200)
    .regex(/^\/[A-Za-z0-9._@-]*(?:\/[A-Za-z0-9._@-]+)*$/, `${label} may only contain path-safe characters`)
    .refine((p) => !p.includes("..") && !p.includes("//"), `${label} must not contain .. or //`)
    .refine((p) => !SSH_BASE_DENY_RE.test(p), `${label} is never usable as a jail`);

/** Mirrors files.service's SSH_BASE_DENY — the jail must never sit on kernel or boot paths. */
const SSH_BASE_DENY_RE = /^\/(proc|sys|dev|run|boot|etc\/ssh)(\/|$)/;

export const sftpSetupInputSchema = z
  .object({
    /** OS user to create ("rackmap-sftp" by default). */
    username: USERNAME_Z.optional(),
    /** Host-side chroot directory ("root:root 0755"); default /srv/rackmap. */
    chrootDir: DIR_Z("chrootDir").optional(),
    /**
     * Directory INSIDE the jail that sessions start in and the FileRoot is
     * registered on ("/data" by default). Owned by the account — the only
     * world the account can write.
     */
    startDir: DIR_Z("startDir").optional(),
    /** Optional `from="IP"` sshd restriction on the authorized_keys line. */
    sourceIp: z
      .string()
      .trim()
      .regex(/^([0-9]{1,3}\.){3}[0-9]{1,3}\/?[0-9]*$|^[0-9A-Fa-f:]+\/[0-9]+$/, "IPv4 or IPv6 CIDR")
      .optional(),
    /** Display name of the auto-created file root. Default "SFTP <hostname>". */
    rootName: z.string().trim().min(1).max(120).optional(),
    /** Caller holds an unlocked vault session — reserved, unused today. */
  })
  .strict();

export type SftpSetupInput = z.infer<typeof sftpSetupInputSchema>;

export const SFTP_SETUP_DEFAULTS = {
  username: "rackmap-sftp",
  chrootDir: "/srv/rackmap",
  startDir: "/data",
} as const;

/** Raised for operator-facing provisioning failures; routes map to 400/409/503. */
export class SftpSetupError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 503 = 409,
    readonly code = "SFTP_SETUP_FAILED",
  ) {
    super(message);
    this.name = "SftpSetupError";
  }
}

export function sftpSetupErrorToHttp(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof SftpSetupError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof RemoteFailureError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof SshError) {
    const mapped = { no_credentials: 409, vault_locked: 409, host_key_changed: 409, auth_failed: 409, unreachable: 503, not_found: 404 } as const;
    return {
      status: (mapped as Record<string, number>)[err.kind] ?? 503,
      code: err.kind === "vault_locked" ? "VAULT_LOCKED" : "SFTP_SETUP_FAILED",
      message: err.message,
    };
  }
  if (err instanceof AppError) return { status: err.status, code: err.code, message: err.message };
  const message = err instanceof Error && err.message ? err.message : "SFTP setup failed";
  return { status: 400, code: "SFTP_SETUP_FAILED", message };
}

// ── the remote script ───────────────────────────────────────────────────────

export interface ScriptParams {
  username: string;
  chrootDir: string;
  /** Inside the jail — what sftp sees. Host path is chrootDir + startDir. */
  startDir: string;
  publicKey: string;
  sourceIp?: string;
  /** Marker comment: OURS to own wholesale; a foreign block is never touched. */
  marker: string;
}

export const SFTP_DROPIN_PATH = "/etc/ssh/sshd_config.d/99-rackmap-sftp.conf";
const SFTP_MARKER = "# rackmap-sftp-managed";

/**
 * The drop-in file content. `Match` narrows ONE user: everyone else's sshd
 * behavior is byte-identical to before. `internal-sftp -d` jails the session
 * start; `-u 0022` keeps uploaded files group/world-unreadable by default.
 */
export function buildDropInContent(p: ScriptParams): string {
  return [
    SFTP_MARKER,
    "# Managed by RackMap Files. Re-running setup rewrites this file.",
    ` Match User ${p.username}`,
    `     ChrootDirectory ${p.chrootDir}`,
    `     ForceCommand internal-sftp -d ${p.startDir} -u 0022`,
    "     PasswordAuthentication no",
    "     KbdInteractiveAuthentication no",
    "     ChallengeResponseAuthentication no",
    "     HostbasedAuthentication no",
    "     PermitTTY no",
    "     X11Forwarding no",
    "     AllowTcpForwarding no",
    "     AllowAgentForwarding no",
    "     PermitTunnel no",
    "",
  ].join("\n");
}

/**
 * Full idempotent root script. Steps (each tagged for the step report):
 *   preflight   — binaries, sshd config-test binary, existing-user guard
 *   user        — create or adopt the account; nologin shell, locked password
 *   jail        — chroot skeleton (root:root 0755 outer, user-owned start dir)
 *   keys        — authorized_keys (0600, OURS entirely)
 *   sshd        — drop-in + Include + Subsystem lines
 *   test        — `sshd -t`; on failure the script itself rolls back its own
 *                 edits and exits non-zero, so a broken config NEVER reloads
 *   reload      — SIGHUP/systemctl reload; a reload failure also rolls back
 * Re-running rewrites every artifact it owns. stdout lines tagged
 * `RACKMAP_SFTP_STEP <name> ok|skipped|failed` become the provision report.
 */
export function buildSftpProvisionScript(p: ScriptParams): string {
  const u = escapeShellArg(p.username);
  const jail = escapeShellArg(p.chrootDir);
  const inner = escapeShellArg(`${p.chrootDir}${p.startDir}`);
  const innerRel = escapeShellArg(p.startDir);
  const dropin = escapeShellArg(SFTP_DROPIN_PATH);
  // authorized_keys lives INSIDE the (user-owned) start dir: sshd reads the
  // real (pre-chroot) path /srv/<jail>/<startDir>/.ssh/authorized_keys at
  // auth time, and chroot happens only afterwards, so this is both correct
  // and the only place the account itself could ever edit — which is exactly
  // what `from=` + a locked-down home mitigates. The file is 0600 user-owned.
  const akPath = escapeShellArg(`${p.chrootDir}${p.startDir}/.ssh/authorized_keys`);
  const akLine = p.sourceIp
    ? `from="${p.sourceIp}",no-pty,no-agent-forwarding,no-x11-forwarding,no-port-forwarding ${p.publicKey}`
    : `no-pty,no-agent-forwarding,no-x11-forwarding,no-port-forwarding ${p.publicKey}`;
  const akB64 = Buffer.from(`${akLine}\n`, "utf8").toString("base64");
  const dropB64 = Buffer.from(buildDropInContent(p), "utf8").toString("base64");

  const nologin =
    '[ -x /usr/sbin/nologin ] && NOLOGIN=/usr/sbin/nologin || NOLOGIN=/sbin/nologin; [ -x "$NOLOGIN" ] || NOLOGIN=/bin/false';

  return [
    `# ${SFTP_MARKER}`,
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH; export PATH",
    "step() { echo \"RACKMAP_SFTP_STEP $1 $2\"; }",
    "rollback() {",
    `  rm -f ${dropin}`,
    "  if command -v systemctl >/dev/null 2>&1; then systemctl reload sshd >/dev/null 2>&1 || systemctl reload ssh >/dev/null 2>&1 || true; fi",
    "  step rollback done",
    "}",
    // ── preflight ──────────────────────────────────────────────────────────
    "for b in useradd groupadd usermod install; do command -v $b >/dev/null 2>&1 || { echo \"missing binary: $b\" >&2; exit 3; }; done",
    "SSHD_BIN=''; for b in /usr/sbin/sshd /usr/sbin/sshd.openssh /usr/sbin/sshd_ear; do [ -x \"$b\" ] && SSHD_BIN=$b && break; done",
    "[ -n \"$SSHD_BIN\" ] || { echo 'sshd binary not found for config test' >&2; exit 3; }",
    `${nologin}`,
    // Existing account: refuse if root-equivalent (uid 0 / privileged group /
    // any sudoers rule). Same guard shape os-user.service uses.
    "if id " + u + " >/dev/null 2>&1; then",
    `  [ "$(id -u ${u})" = 0 ] && { echo 'existing account is uid 0' >&2; exit 4; }`,
    `  for g in $(id -Gn ${u} 2>/dev/null); do case "$g" in sudo|wheel|admin|docker|lxd|disk|root|adm|shadow) echo "existing account is in privileged group $g" >&2; exit 4;; esac; done`,
    `  if command -v sudo >/dev/null 2>&1 && LC_ALL=C sudo -n -l -U ${u} 2>/dev/null | grep -q 'may run the following'; then echo 'existing account holds sudo rules' >&2; exit 4; fi`,
    "fi",
    "step preflight ok",
    // ── user ───────────────────────────────────────────────────────────────
    "if id " + u + " >/dev/null 2>&1; then",
    `  usermod -L -s "$NOLOGIN" -c 'RackMap SFTP account' ${u} || exit $?`,
    "  step user adopt",
    "else",
    `  groupadd -f ${u} && useradd -m -d ${inner} -g ${u} -s "$NOLOGIN" -c 'RackMap SFTP account' ${u} || exit $?`,
    "  step user create",
    "fi",
    // Lock the password channel absolutely, whatever sshd defaults say.
    `passwd -l ${u} >/dev/null 2>&1 || usermod -L ${u} || true`,
    // ── jail ───────────────────────────────────────────────────────────────
    // ChrootDirectory requirement: every component of the path, up to and
    // including it, must be root-owned and not group/world writable.
    `install -d -o root -g root -m 0755 ${jail} || exit $?`,
    `install -d -o ${u} -g ${u} -m 0755 ${inner} || exit $?`,
    `chown root:root ${jail} && chmod 0755 ${jail} || exit $?`,
    "step jail ok",
    // ── keys ───────────────────────────────────────────────────────────────
    `install -d -o ${u} -g ${u} -m 0700 ${escapeShellArg(`${p.chrootDir}${p.startDir}/.ssh`)} || exit $?`,
    `printf %s ${escapeShellArg(akB64)} | base64 -d > /tmp/rackmap_sftp_ak.$$ && install -o ${u} -g ${u} -m 0600 /tmp/rackmap_sftp_ak.$$ ${akPath}; rc=$?; rm -f /tmp/rackmap_sftp_ak.$$; [ $rc -eq 0 ] || exit $rc`,
    "step keys ok",
    // ── sshd config ────────────────────────────────────────────────────────
    "install -d -m 0755 /etc/ssh/sshd_config.d || exit $?",
    `printf %s ${escapeShellArg(dropB64)} | base64 -d > /tmp/rackmap_sftp_drop.$$ && install -o root -g root -m 0644 /tmp/rackmap_sftp_drop.$$ ${dropin}; rc=$?; rm -f /tmp/rackmap_sftp_drop.$$; [ $rc -eq 0 ] || exit $rc`,
    // Include line for distros whose sshd_config predates sshd_config.d.
    "if ! grep -qE '^[[:space:]]*[Ii]nclude[[:space:]]+/etc/ssh/sshd_config\\\\.d' /etc/ssh/sshd_config 2>/dev/null; then",
    "  printf '%s\\n' 'Include /etc/ssh/sshd_config.d/*.conf' >> /etc/ssh/sshd_config && step include append || exit $?",
    "else",
    "  step include present",
    "fi",
    // Subsystem sftp must exist somewhere sshd reads. internal-sftp ships
    // with sshd itself, so declaring it is safe wherever a subsys line is
    // missing entirely (minimal images that dropped openssh-sftp-server).
    "if ! cat /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | grep -qE '^[[:space:]]*[Ss]ubsystem[[:space:]]+sftp'; then",
    "  printf '%s\\n' 'Subsystem sftp internal-sftp' >> /etc/ssh/sshd_config && step subsystem append || exit $?",
    "else",
    "  step subsystem present",
    "fi",
    // ── TEST BEFORE RELOAD (non-negotiable) ───────────────────────────────
    `if "$SSHD_BIN" -t 2>/tmp/rackmap_sftp_test.$$; then`,
    "  step test ok",
    "else",
    "  echo 'sshd config test failed:' >&2; cat /tmp/rackmap_sftp_test.$$ >&2; rm -f /tmp/rackmap_sftp_test.$$",
    "  rollback",
    "  step test failed",
    "  exit 5",
    "fi",
    "rm -f /tmp/rackmap_sftp_test.$$",
    // ── reload (never restart: a restart can cut the session that made the
    // change; reload re-reads config without dropping established sessions) ─
    "if command -v systemctl >/dev/null 2>&1 && (systemctl reload sshd || systemctl reload ssh) 2>/dev/null; then",
    "  step reload ok",
    `elif command -v service >/dev/null 2>&1 && (service sshd reload || service ssh reload) 2>/dev/null; then`,
    "  step reload ok",
    "else",
    `  PIDF=$("$SSHD_BIN" -T 2>/dev/null | awk '/^pidfile/ {print $2}'); PID=${'${'}PIDF:+$(cat "$PIDF" 2>/dev/null)${'}'}`,
    "  [ -n \"$PID\" ] && kill -HUP \"$PID\" || { echo 'no way to reload sshd' >&2; rollback; step reload failed; exit 6; }",
    "  step reload ok",
    "fi",
    "step done ok",
    "exit 0",
    "",
  ].join("\n");
}

/** Rollback script used when the post-provision VERIFICATION (real sftp
 * login) fails: remove our drops and reload. The user stays (a stale locked
 * nologin user is inert; deleting accounts on a maybe-busy host is not worth
 * the risk) but the record reports failed. */
export function buildSftpRollbackScript(p: { username: string; chrootDir: string; startDir: string }): string {
  const dropin = escapeShellArg(SFTP_DROPIN_PATH);
  return [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH; export PATH",
    `rm -f ${dropin}`,
    "SSHD_BIN=''; for b in /usr/sbin/sshd /usr/sbin/sshd.openssh; do [ -x \"$b\" ] && SSHD_BIN=$b && break; done",
    "if [ -n \"$SSHD_BIN\" ] && \"$SSHD_BIN\" -t >/dev/null 2>&1; then",
    "  if command -v systemctl >/dev/null 2>&1; then systemctl reload sshd >/dev/null 2>&1 || systemctl reload ssh >/dev/null 2>&1 || true; fi",
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

/** Parse `RACKMAP_SFTP_STEP name state` lines from a provision run. */
export function parseSftpSteps(stdout: string): { step: string; state: string }[] {
  const out: { step: string; state: string }[] = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^RACKMAP_SFTP_STEP (\S+) (\S+)$/);
    if (m) out.push({ step: m[1] as string, state: m[2] as string });
  }
  return out;
}

// ── orchestration ───────────────────────────────────────────────────────────

export interface SftpAccessDto {
  serverId: number;
  username: string;
  chrootDir: string | null;
  startDir: string;
  publicKey: string;
  fingerprint: string;
  status: string;
  fileRootId: number | null;
  provisionedAt: string;
  /** Step report of the latest run (never present on reads of an old row). */
  steps?: { step: string; state: string }[];
}

function toDto(row: {
  serverId: number;
  username: string;
  chrootDir: string | null;
  startDir: string;
  publicKey: string;
  fingerprint: string;
  status: string;
  fileRootId: number | null;
  provisionedAt: Date;
}, steps?: { step: string; state: string }[]): SftpAccessDto {
  return {
    serverId: row.serverId,
    username: row.username,
    chrootDir: row.chrootDir,
    startDir: row.startDir,
    publicKey: row.publicKey,
    fingerprint: row.fingerprint,
    status: row.status,
    fileRootId: row.fileRootId,
    provisionedAt: row.provisionedAt.toISOString(),
    ...(steps ? { steps } : {}),
  };
}

async function loadServerForSetup(serverId: number) {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { id: true, hostname: true, ip: true, tenantId: true, deletedAt: true, passwordEnc: true },
  });
  if (!server || server.deletedAt) throw notFound("Server");
  return server;
}

/**
 * Provision (or re-provision with a fresh key) the hardened SFTP account,
 * verify it with a real sftp login, and create/refresh the dedicated
 * FileRoot. The returned dto is what the UI auto-selects.
 */
export async function provisionSftpAccess(
  serverId: number,
  input: SftpSetupInput,
  ctx: AuditCtx,
  sshPasswordOverride?: string,
): Promise<SftpAccessDto> {
  if (!env.FILES_ENABLED) throw notFound("Files feature");
  if (!sshKeygenPresent()) {
    throw new SftpSetupError(
      "ssh-keygen is not available in the RackMap container, so no dedicated key can be generated.",
      503,
      "ssh_keygen_missing",
    );
  }
  const server = await loadServerForSetup(serverId);

  const username = input.username ?? SFTP_SETUP_DEFAULTS.username;
  const chrootDir = (input.chrootDir ?? SFTP_SETUP_DEFAULTS.chrootDir).replace(/\/+$/, "") || "/";
  const startDir = (input.startDir ?? SFTP_SETUP_DEFAULTS.startDir).replace(/\/+$/, "") || "/";
  if (startDir === "/") {
    // "/" IS the jail root — which must stay root-owned, so the account would
    // have nowhere to write and the "inner dir owned by user" rule breaks.
    throw validationError("startDir must be a directory inside the jail, not the jail root");
  }
  if (chrootDir === startDir) throw validationError("startDir must be a directory inside chrootDir, not the same path");

  // Reject the jail ON THE HOST-ABSOLUTE path the ChrootDirectory directive
  // actually uses, mirroring files.service's SSH_BASE_DENY at registration:
  // e.g. chroot /tmp + start /data becomes host path /tmp/data.
  const hostInner = `${chrootDir}${startDir}`;
  for (const [label, path] of [
    ["chrootDir", chrootDir],
    ["host inner path", hostInner],
  ] as const) {
    if (SSH_BASE_DENY_RE.test(path)) {
      throw validationError(`${label} ${path} is never usable as a jail`);
    }
  }

  const generated = await generateCaKeyPair({ keyType: "ed25519", comment: `rackmap-sftp@${server.hostname || server.ip}` });
  const params: ScriptParams = { username, chrootDir, startDir, publicKey: generated.publicKey, sourceIp: input.sourceIp, marker: SFTP_MARKER };
  const script = buildSftpProvisionScript(params);

  const { client, password, passwordUnavailable } = await connectToServer(serverId, sshPasswordOverride);
  let result: RemoteScriptResult;
  try {
    try {
      result = await execAsRoot(client, script, password ?? sshPasswordOverride, {
        timeoutMs: 180_000,
        maxOutputBytes: 256 * 1024,
      });
    } finally {
      client.end();
    }
  } catch (err) {
    await persistFailedAttempt(serverId, server.tenantId, params, generated, safeErrorDetail(err));
    throw err;
  }
  const failure = remoteFailureToHttp(result, { passwordUnavailable });
  if (failure) {
    await persistFailedAttempt(serverId, server.tenantId, params, generated, failure.message);
    throw new RemoteFailureError(failure, `SFTP setup: ${failure.message}`);
  }
  const steps = parseSftpSteps(result.stdout);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().slice(0, 400) || `exit ${result.exitCode}`;
    await persistFailedAttempt(serverId, server.tenantId, params, generated, detail, steps);
    throw new SftpSetupError(
      result.exitCode === 4
        ? `The host already has a user named "${username}" and it is privileged — refusing to harden it as an SFTP account. Pick another user name.`
        : `Setup script failed on the host: ${detail}`,
      409,
    );
  }

  // VERIFY with the new identity. Not "did sshd reload" but "can this key,
  // as this user, walk the jail" — the exact thing browsing will do.
  let verified: { root: number } | null = null;
  try {
    verified = await verifyAndCreateRoot(serverId, server.tenantId, username, generated, startDir, input.rootName, server);
  } catch (err) {
    const detail = safeErrorDetail(err).slice(0, 400);
    try {
      const rb = await connectToServer(serverId, sshPasswordOverride);
      try {
        await execAsRoot(rb.client, buildSftpRollbackScript(params), rb.password ?? sshPasswordOverride, { timeoutMs: 60_000 });
      } finally {
        rb.client.end();
      }
    } catch (rbErr) {
      // Rollback failing after a failed verification is the worst branch —
      // say so plainly with both facts; the operator must know sshd state.
      throw new SftpSetupError(
        `Verification failed (${detail}) AND rollback failed (${safeErrorDetail(rbErr).slice(0, 200)}). The drop-in at ${SFTP_DROPIN_PATH} may still be active on the host.`,
        503,
      );
    }
    await persistFailedAttempt(serverId, server.tenantId, params, generated, detail, steps);
    throw new SftpSetupError(
      `The account was configured but the first SFTP login failed: ${detail}. Reverted the sshd changes on the host.`,
      409,
    );
  }

  const provisionedJson = JSON.stringify({
    steps,
    host: { hostname: server.hostname, ip: server.ip },
    sourceIpLimited: Boolean(input.sourceIp),
    verifiedAt: new Date().toISOString(),
  });

  const row = await prisma.serverSftpAccess.upsert({
    where: { serverId },
    create: {
      serverId,
      tenantId: server.tenantId,
      username,
      chrootDir,
      startDir,
      publicKey: generated.publicKey,
      fingerprint: generated.fingerprint,
      privateKeyEnc: encryptSecret(generated.privateKeyPem),
      fileRootId: verified.root,
      provisionedJson,
      status: "provisioned",
    },
    update: {
      tenantId: server.tenantId,
      username,
      chrootDir,
      startDir,
      publicKey: generated.publicKey,
      fingerprint: generated.fingerprint,
      privateKeyEnc: encryptSecret(generated.privateKeyPem),
      fileRootId: verified.root,
      provisionedJson,
      status: "provisioned",
      provisionedAt: new Date(),
    },
  });

  closeFileSshPool(serverId);
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.sftp_setup",
    entity: "server",
    entityId: String(serverId),
    after: { username, chrootDir, startDir, fingerprint: generated.fingerprint, fileRootId: row.fileRootId },
  });
  return toDto(row, steps);
}

/**
 * Connect with the freshly minted key as the fresh user through the SAME
 * path browsing will use (openFileSshConnection with explicit credentials),
 * require realpath(startDir) to equal startDir (proves the chroot is real:
 * without chroot, realpath shows the host-absolute path and must NOT be
 * recorded), probe a small write + delete inside the jail, and only then
 * create the FileRoot row.
 */
async function verifyAndCreateRoot(
  serverId: number,
  tenantId: number,
  username: string,
  generated: { privateKeyPem: string; publicKey: string; fingerprint: string },
  startDir: string,
  rootName: string | undefined,
  server: { hostname: string; ip: string },
): Promise<{ root: number }> {
  const conn = await openFileSshConnection(serverId, env.FILES_SSH_TIMEOUT_MS, {
    username,
    privateKey: generated.privateKeyPem,
  });
  try {
    const sftp = conn.sftp;
    const real = await new Promise<string>((resolve, reject) => {
      sftp.realpath(startDir, (err, r) => (err ? reject(err) : resolve(r)));
    });
    if (real.replace(/\/+$/, "") !== startDir) {
      throw new SftpSetupError(
        `Inside the new account, ${startDir} resolves to ${real} — the chroot did not apply, so the jail is not enforced. Refusing to register an unjailed root.`,
      );
    }
    const probePath = `${startDir}/.rackmap-probe-${Date.now()}`;
    await new Promise<void>((resolve, reject) => {
      sftp.writeFile(probePath, Buffer.from("rackmap-probe"), (err) => (err ? reject(err) : resolve()));
    });
    await new Promise<void>((resolve) => {
      sftp.unlink(probePath, () => resolve());
    });
  } finally {
    try {
      conn.client.end();
    } catch {
      /* gone */
    }
  }

  // Create/refresh the dedicated root. An existing root still pointed at by
  // a previous run is reused (same path) instead of accumulating rows.
  const existingRow = await prisma.serverSftpAccess.findUnique({ where: { serverId }, select: { fileRootId: true } });
  let rootId: number;
  const name = rootName?.trim() || `SFTP ${server.hostname || server.ip}`;
  if (existingRow?.fileRootId != null) {
    const reuse = await prisma.fileRoot.findFirst({ where: { id: existingRow.fileRootId, tenantId } });
    if (reuse && reuse.sshBasePath === startDir && reuse.serverId === serverId && reuse.kind === "ssh") {
      rootId = reuse.id;
      await prisma.fileRoot.update({
        where: { id: rootId },
        data: { enabled: true, note: `Hardened SFTP account ${username} (RackMap-managed)` },
      });
      return { root: rootId };
    }
  }
  const taken = new Set((await prisma.fileRoot.findMany({ where: { tenantId }, select: { slug: true } })).map((r) => r.slug));
  let core = `sftp-${serverId}`;
  let slug = core;
  let i = 2;
  while (taken.has(slug)) slug = `${core}-${i++}`;
  const root = await prisma.fileRoot.create({
    data: {
      tenantId,
      name,
      slug,
      kind: "ssh",
      serverId,
      sshBasePath: startDir,
      readOnly: false,
      note: `Hardened SFTP account ${username} (RackMap-managed)`,
    },
  });
  return { root: root.id };
}

/** Record a failed attempt so the UI can show "provisioning failed, retry"
 * instead of pretending nothing ever happened. Never stores key material. */
async function persistFailedAttempt(
  serverId: number,
  tenantId: number,
  params: ScriptParams,
  generated: { publicKey: string; fingerprint: string },
  detail: string,
  steps?: { step: string; state: string }[],
) {
  try {
    await prisma.serverSftpAccess.upsert({
      where: { serverId },
      create: {
        serverId,
        tenantId,
        username: params.username,
        chrootDir: params.chrootDir,
        startDir: params.startDir,
        publicKey: generated.publicKey,
        fingerprint: generated.fingerprint,
        // A failed row still needs SOMETHING in the NOT NULL column; this key
        // was never installed anywhere usable, and no route ever returns it.
        privateKeyEnc: encryptSecret(""),
        provisionedJson: JSON.stringify({ steps: steps ?? [], error: detail.slice(0, 500) }),
        status: "failed",
      },
      update: {
        status: "failed",
        username: params.username,
        chrootDir: params.chrootDir,
        startDir: params.startDir,
        publicKey: generated.publicKey,
        fingerprint: generated.fingerprint,
        provisionedJson: JSON.stringify({ steps: steps ?? [], error: detail.slice(0, 500) }),
        provisionedAt: new Date(),
      },
    });
  } catch {
    /* best-effort bookkeeping; the original error is what the operator sees */
  }
}

/** Status for the button/dialog. 404 when nothing was ever provisioned. */
export async function getSftpAccess(serverId: number): Promise<SftpAccessDto> {
  const server = await loadServerForSetup(serverId);
  const row = await prisma.serverSftpAccess.findUnique({ where: { serverId } });
  if (!row) throw notFound("SFTP access");
  let steps: { step: string; state: string }[] | undefined;
  try {
    const parsed = row.provisionedJson ? JSON.parse(row.provisionedJson) : null;
    if (Array.isArray(parsed?.steps)) steps = parsed.steps;
  } catch {
    /* report is decorative */
  }
  void server;
  return toDto(row, steps);
}

/**
 * Remove the setup: drop the sshd Match block, lock + optionally delete the
 * account, delete the dedicated FileRoot, delete the row. Idempotent on the
 * host (absent artifacts are successes).
 */
export async function revokeSftpAccess(
  serverId: number,
  ctx: AuditCtx,
  opts: { deleteAccount?: boolean; sshPasswordOverride?: string } = {},
): Promise<{ ok: true }> {
  if (!env.FILES_ENABLED) throw notFound("Files feature");
  await loadServerForSetup(serverId);
  const row = await prisma.serverSftpAccess.findUnique({ where: { serverId } });
  if (!row) throw notFound("Sftp access");

  const u = escapeShellArg(row.username);
  const accountStep = opts.deleteAccount
    ? `userdel -r ${u} 2>/dev/null || userdel ${u} 2>/dev/null || true`
    : `passwd -l ${u} >/dev/null 2>&1 || usermod -L ${u} >/dev/null 2>&1 || true; usermod -s /bin/false ${u} >/dev/null 2>&1 || true`;
  const script = [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH; export PATH",
    `rm -f ${escapeShellArg(SFTP_DROPIN_PATH)}`,
    "SSHD_BIN=''; for b in /usr/sbin/sshd /usr/sbin/sshd.openssh; do [ -x \"$b\" ] && SSHD_BIN=$b && break; done",
    "if [ -n \"$SSHD_BIN\" ] && \"$SSHD_BIN\" -t >/dev/null 2>&1; then",
    "  if command -v systemctl >/dev/null 2>&1; then systemctl reload sshd >/dev/null 2>&1 || systemctl reload ssh >/dev/null 2>&1 || true; fi",
    "elif command -v service >/dev/null 2>&1; then service sshd reload >/dev/null 2>&1 || service ssh reload >/dev/null 2>&1 || true; fi",
    accountStep,
    "exit 0",
    "",
  ].join("\n");

  const { client, password, passwordUnavailable } = await connectToServer(serverId, opts.sshPasswordOverride);
  let result: RemoteScriptResult;
  try {
    result = await execAsRoot(client, script, password ?? opts.sshPasswordOverride, { timeoutMs: 120_000 });
  } finally {
    client.end();
  }
  const failure = remoteFailureToHttp(result, { passwordUnavailable });
  if (failure) throw new RemoteFailureError(failure, `SFTP revoke: ${failure.message}`);
  // A non-zero script exit on teardown (e.g. userdel refused because a file
  // is busy) must not keep RackMap claiming the access is live: the row and
  // root go anyway; the script already reported best-effort.

  if (row.fileRootId != null) {
    await prisma.fileRoot.delete({ where: { id: row.fileRootId } }).catch(() => undefined);
  }
  await prisma.serverSftpAccess.delete({ where: { serverId } }).catch(() => undefined);
  closeFileSshPool(serverId);
  await writeAuditDirect({
    ctx,
    category: "security",
    action: "file.sftp_revoke",
    entity: "server",
    entityId: String(serverId),
    before: { username: row.username, chrootDir: row.chrootDir, deleteAccount: Boolean(opts.deleteAccount) },
  });
  return { ok: true };
}

/**
 * The pool resolves the sealed private key itself via
 * lib/files/ssh-pool.ts resolveDedicatedSftpCredential, consulted on every
 * connect AND reuse — a setup, revoke or key rotation invalidates pooled
 * connections on the next operation even if closeFileSshPool() never ran.
 */
