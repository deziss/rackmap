/**
 * T1-2 — pure helpers + the remote scripts used by the rotation engine.
 *
 * Nothing here talks to the database or to SSH: every function is a string
 * builder or a validator, which is what makes the risky part testable without a
 * host. Two invariants are enforced here rather than in the engine:
 *
 * 1. VALUES NEVER LEAVE THE SCRIPT AS ARGUMENTS. A public key, a path or a user
 *    name is interpolated into a `sh` program, so anything that could break out
 *    of a single-quoted string (a quote, a CR, an LF, a NUL) is refused outright.
 *    The password is delivered the same way the existing OS-user flows deliver
 *    it: inside the script body, which the exec service already pipes over the
 *    channel stdin into a mode-0700 temp file that it deletes.
 *
 * 2. DELETIONS ARE GUARDED. Removal happens against a copy, only after the file
 *    hash still matches what the engine read a moment earlier, only for lines
 *    whose key material is an exact match for a key RackMap wrote, and never in
 *    a way that would leave a user with an empty authorized_keys file. The rename
 *    is atomic, so a crash cannot truncate the file.
 */

import { createHash, createHmac, randomInt } from "node:crypto";

/** Exit code the removal script uses when the file moved underneath us. */
export const ROTATION_CONCURRENT_MODIFICATION_EXIT = 75;
/** Exit code when a removal would leave the file with no keys at all. */
export const ROTATION_ONLY_KEY_EXIT = 71;
/** Comment prefix marking a line as written by RackMap rotation. */
export const ROTATION_KEY_COMMENT_PREFIX = "rackmap-rotation";

const POLICY_KEY_TYPES = ["ssh-ed25519", "rsa_3072", "rsa_4096", "ecdsa_256"] as const;
export type RotationPolicyKeyType = (typeof POLICY_KEY_TYPES)[number];

export function isSupportedRotationKeyType(value: string): value is RotationPolicyKeyType {
  return (POLICY_KEY_TYPES as readonly string[]).includes(value);
}

/** Arguments for `ssh-keygen -t ... -b ...` implementing a policy key type. */
export function keygenArgsForPolicyKeyType(keyType: string): string[] {
  switch (keyType) {
    case "ssh-ed25519":
      return ["-t", "ed25519"];
    case "rsa_3072":
      return ["-t", "rsa", "-b", "3072"];
    case "rsa_4096":
      return ["-t", "rsa", "-b", "4096"];
    case "ecdsa_256":
      return ["-t", "ecdsa", "-b", "256"];
    default:
      throw new Error(
        `Unsupported rotation key type "${keyType}". Supported types: ${POLICY_KEY_TYPES.join(", ")}.`,
      );
  }
}

/** The wire algorithm name that ends up as field 1 of an authorized_keys line. */
export function openSshAlgorithmForPolicyKeyType(keyType: string): string {
  switch (keyType) {
    case "ssh-ed25519":
      return "ssh-ed25519";
    case "rsa_3072":
    case "rsa_4096":
      return "ssh-rsa";
    case "ecdsa_256":
      return "ecdsa-sha2-nistp256";
    default:
      throw new Error(`Unsupported rotation key type "${keyType}".`);
  }
}

/** `rackmap-rotation:p12.r3@web01` — machine-parsable, and it survives copy/paste. */
export function rotationKeyComment(input: { policyId: number; revision: number; hostname: string }): string {
  const host = input.hostname.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return `${ROTATION_KEY_COMMENT_PREFIX}:p${input.policyId}.r${input.revision}@${host}`;
}

/**
 * Normalize an authorized_keys line: `<algo> <base64>` plus our comment.
 *
 * Any pre-existing third field (someone else's comment) is dropped on purpose —
 * the comment is what identifies RackMap's lines in the audit trail, and letting
 * arbitrary text through would put unvalidated content into a file sshd parses.
 */
export function authorizedKeysLine(publicKey: string, comment: string): string {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) throw new Error("Public key is not a valid authorized_keys line.");
  const algo = parts[0] ?? "";
  const material = parts[1] ?? "";
  if (!/^[a-z0-9-]+$/.test(algo)) throw new Error(`Unexpected public key algorithm "${algo}".`);
  // Real ssh-keygen material is canonical base64: a multiple of 4, `=` only as
  // padding. Anything else (placeholder text, corrupt output) never reaches a host.
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(material)) {
    throw new Error("Public key material is not valid base64.");
  }
  return `${algo} ${material} ${comment}`;
}

/** Exact key-material comparison against one authorized_keys line. */
export function publicKeysMatch(line: string, publicKey: string): boolean {
  const a = line.trim().split(/\s+/);
  const b = publicKey.trim().split(/\s+/);
  if (a.length < 2 || b.length < 2) return false;
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Expand an authorized_keys path template.
 *
 * `%h` (target user's home), `%u` (user) and `%f` (the literal filename) follow
 * sshd's own meaning. `~` is accepted because operators type it. The result must
 * be absolute; a `..` that escapes the resolved root is refused rather than
 * normalized, because a policy that resolves to a shared file would let a
 * rotation grant access to every account on the box.
 */
export function resolveAuthorizedKeysPath(template: string, ctx: { user: string; home?: string | null }): string {
  const raw = (template ?? "").trim();
  if (!raw) throw new Error("authorizedKeysPath must not be empty.");
  if (raw.includes("\0") || raw.includes("\n") || raw.includes("\r")) {
    throw new Error("authorizedKeysPath contains control characters.");
  }
  if (
    raw.includes("$") ||
    raw.includes("`") ||
    raw.includes("'") ||
    raw.includes('"') ||
    raw.includes("\\") ||
    raw.includes("*")
  ) {
    throw new Error(
      "authorizedKeysPath may not contain $, backticks, quotes, backslashes or wildcards. Use %h (the user home) or an absolute path such as /home/deploy/.ssh/authorized_keys.",
    );
  }

  let value = raw;
  if (value === "~" || value.startsWith("~/")) {
    if (!ctx.home) {
      throw new Error(`authorizedKeysPath "${raw}" needs the user's home directory, which could not be read.`);
    }
    value = ctx.home + value.slice(1);
  }
  value = value.split("%u").join(ctx.user);
  if (value.includes("%h")) {
    if (!ctx.home) {
      throw new Error(`authorizedKeysPath "${raw}" uses %h but the home directory of ${ctx.user} could not be read.`);
    }
    value = value.split("%h").join(ctx.home);
  }
  // %h and %u are already expanded; anything left must be %f (the literal
  // filename), and a stray %x (or a trailing %) is refused rather than passed
  // through, because sshd would interpret it differently than the operator meant.
  for (const match of value.matchAll(/%(.?)/g)) {
    if (match[1] !== "f") {
      throw new Error(
        `authorizedKeysPath "${raw}" contains an unsupported %-escape (${match[0]}). Only %h, %u and %f are supported.`,
      );
    }
  }
  value = value.split("%f").join("authorized_keys");

  // Collapse empty and "." segments textually. ".." is refused outright: there
  // is no legitimate authorized_keys path that needs to climb out of the
  // directory the operator just named, and normalising `..` is how `/home/x`
  // quietly becomes `/etc`.
  const segments: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw new Error(
        `authorizedKeysPath "${raw}" contains a ".." segment. Give the absolute path of the per-user file instead.`,
      );
    }
    segments.push(part);
  }
  if (!value.startsWith("/")) {
    throw new Error(
      `authorizedKeysPath "${raw}" must be absolute or start with ~ or %h. A relative path would resolve against the home directory of whichever account the SSH session lands in, not ${ctx.user}'s.`,
    );
  }
  const resolved = `/${segments.join("/")}`;
  if (resolved === "/" || resolved === "/.ssh" || resolved === "/authorized_keys") {
    throw new Error(`authorizedKeysPath "${raw}" resolves to "${resolved}", which is not a per-user authorized_keys file.`);
  }
  return resolved;
}

/**
 * True when a template can only be expanded with the target user's home
 * directory. The engine probes once with the raw template to learn the home, then
 * re-probes with the resolved path to get a meaningful file hash.
 */
export function templateNeedsHome(template: string): boolean {
  const raw = (template ?? "").trim();
  return raw === "~" || raw.startsWith("~/") || raw.includes("%h");
}

/** Quote a value for interpolation into a `sh` program. */
export function shellSingleQuote(value: string): string {
  const BACKSLASH = String.fromCharCode(92);
  const SQUOTE = String.fromCharCode(39);
  return SQUOTE + value.split(SQUOTE).join(BACKSLASH + SQUOTE + SQUOTE) + SQUOTE;
}

/** True when `value` is safe to embed in a single-quoted `sh` literal. */
export function isShellSafeValue(value: string): boolean {
  return !value.includes(String.fromCharCode(39)) && !/[\r\n\0]/.test(value);
}

function assertSafeValue(name: string, value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  if (!isShellSafeValue(value)) {
    throw new Error(`${name} contains a character that cannot be embedded in a remote shell command.`);
  }
  return value;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Keyed digest recorded instead of a password.
 *
 * A plain hash of a 20-character password is trivially brute-forced from a
 * database dump; an HMAC under the application key is not, and it is still
 * deterministic, so "is this the password we already have?" needs no decryption.
 */
export function passwordFingerprint(secret: string, key: Buffer): string {
  return `sha256:${createHmac("sha256", key).update(secret, "utf8").digest("base64")}`;
}

const PW_LOWER = "abcdefghjkmnpqrstuvwxyz";
const PW_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const PW_DIGITS = "23456789";
const PW_SYMBOLS = "!@#$%^&*-_=+?";

/**
 * Machine-generated password, unambiguous alphabet.
 *
 * l I O 0 1 are excluded: these passwords get read aloud and typed into
 * consoles. Each required class is placed first, then the whole thing is
 * shuffled with a Fisher-Yates driven by `randomInt` (CSPRNG) — concatenating
 * one of each class followed by random characters would put the symbol in a
 * predictable position.
 */
export function generateRotationPassword(opts: { length?: number; requireSymbols?: boolean } = {}): string {
  const length = opts.length ?? 24;
  if (!Number.isInteger(length) || length < 12 || length > 128) {
    throw new Error("passwordLength must be an integer between 12 and 128.");
  }
  const requireSymbols = opts.requireSymbols ?? true;
  const pools = requireSymbols ? [PW_LOWER, PW_UPPER, PW_DIGITS, PW_SYMBOLS] : [PW_LOWER, PW_UPPER, PW_DIGITS];
  const all = pools.join("");

  const chars: string[] = pools.map((pool) => randomPick(pool));
  while (chars.length < length) chars.push(randomPick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i] as string;
    chars[i] = chars[j] as string;
    chars[j] = tmp;
  }
  return chars.join("");
}

function randomPick(pool: string): string {
  return String.fromCharCode(pool.charCodeAt(randomInt(pool.length)));
}

// ---------------------------------------------------------------------------
// Remote scripts
//
// Common shape: the script prints a small machine-readable report on stdout and
// exits non-zero with a keyword on stderr when it refuses. `set -u` (not -e) so
// the report still prints for a file that legitimately does not exist yet.
// ---------------------------------------------------------------------------

export interface ProbeReport {
  home: string | null;
  fileSha256: string | null;
  lineCount: number;
}

/**
 * Report the target user's home and the current authorized_keys state.
 *
 * The home directory is read here rather than from the database because %h must
 * match what sshd will expand to, and only the host knows that.
 */
export function buildRotationProbeScript(input: { user: string; path: string }): string {
  const user = assertSafeValue("user", input.user);
  const file = assertSafeValue("path", input.path);
  return [
    "set -u",
    `RACKMAP_USER=${shellSingleQuote(user)}`,
    `RACKMAP_FILE=${shellSingleQuote(file)}`,
    'RACKMAP_HOME=$(getent passwd "$RACKMAP_USER" 2>/dev/null | cut -d: -f6)',
    'if [ -n "$RACKMAP_HOME" ] && [ -d "$RACKMAP_HOME" ]; then echo "HOME $RACKMAP_HOME"; else echo "HOME"; fi',
    'if [ -f "$RACKMAP_FILE" ] && [ -r "$RACKMAP_FILE" ]; then',
    '  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$RACKMAP_FILE" | cut -d" " -f1 | sed "s/^/SHA /";',
    '  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$RACKMAP_FILE" | cut -d" " -f1 | sed "s/^/SHA /";',
    '  else echo "SHA UNSUPPORTED"; fi',
    '  echo "LINES $(grep -c "" "$RACKMAP_FILE" 2>/dev/null || true)"',
    "else echo \"SHA ABSENT\"; fi",
    "exit 0",
  ].join("\n");
}

/** Parse `buildRotationProbeScript` output. Null when the report is unusable. */
export function parseProbeOutput(stdout: string): ProbeReport | null {
  const lines = (stdout ?? "").split("\n");
  let home: string | null = null;
  let sha: string | null = null;
  let lineCount = 0;
  let sawHome = false;
  for (const line of lines) {
    if (line.startsWith("HOME ")) {
      sawHome = true;
      home = line.slice(5).trim() || null;
    } else if (line.trim() === "HOME") {
      sawHome = true;
      home = null;
    } else if (line.startsWith("SHA ")) {
      const value = line.slice(4).trim();
      if (/^[0-9a-f]{64}$/.test(value)) sha = value;
      else if (value === "ABSENT") sha = null;
      else return null;
    } else if (line.startsWith("LINES ")) {
      const n = Number.parseInt(line.slice(6).trim(), 10);
      lineCount = Number.isFinite(n) && n > 0 ? n : 0;
    }
  }
  if (!sawHome) return null;
  return { home, fileSha256: sha, lineCount };
}

/** The `SHA <hash>` the install/remove scripts echo back, or null. */
export function parseFileSha(stdout: string): string | null {
  for (const line of (stdout ?? "").split("\n")) {
    if (line.startsWith("SHA ")) {
      const value = line.slice(4).trim();
      if (/^[0-9a-f]{64}$/.test(value)) return value;
    }
  }
  return null;
}

/**
 * Append one key. Idempotent: the same key material already present is a no-op
 * reported as `ALREADY_PRESENT`, which is what makes a retried run harmless.
 */
export function buildRotationInstallScript(input: { user: string; path: string; line: string }): string {
  const user = assertSafeValue("user", input.user);
  const file = assertSafeValue("path", input.path);
  const line = assertSafeValue("line", input.line);
  const lastSlash = file.lastIndexOf("/");
  const dir = lastSlash > 0 ? file.slice(0, lastSlash) : "/";
  return [
    "set -u",
    `RACKMAP_USER=${shellSingleQuote(user)}`,
    `RACKMAP_FILE=${shellSingleQuote(file)}`,
    `RACKMAP_DIR=${shellSingleQuote(dir)}`,
    `RACKMAP_LINE=${shellSingleQuote(line)}`,
    "RACKMAP_UID=$(id -u 2>/dev/null || echo -1)",
    'if [ ! -d "$RACKMAP_DIR" ]; then',
    "  mkdir -p -m 700 \"$RACKMAP_DIR\" 2>/dev/null || { echo \"Cannot create $RACKMAP_DIR\" >&2; exit 66; }",
    "fi",
    'if [ ! -f "$RACKMAP_FILE" ]; then : > "$RACKMAP_FILE" 2>/dev/null || { echo "Cannot create $RACKMAP_FILE" >&2; exit 66; }; fi',
    // Compare on algorithm + material only, so an existing line carrying a
    // different comment is recognized as the same key instead of duplicated.
    'RACKMAP_HEAD=$(printf "%s" "$RACKMAP_LINE" | cut -d" " -f1,2)',
    'if awk -v k="$RACKMAP_HEAD" \'BEGIN{r=1} {if (($1" "$2)==k) {r=0; exit}} END{exit r}\' "$RACKMAP_FILE" 2>/dev/null; then',
    '  echo "ALREADY_PRESENT"',
    "else",
    '  printf "%s\\n" "$RACKMAP_LINE" >> "$RACKMAP_FILE" || { echo "Cannot append to $RACKMAP_FILE" >&2; exit 65; }',
    '  echo "INSTALLED"',
    "fi",
    'chmod 700 "$RACKMAP_DIR" 2>/dev/null || true',
    'chmod 600 "$RACKMAP_FILE" 2>/dev/null || chmod 644 "$RACKMAP_FILE" 2>/dev/null || true',
    // Ownership only when running as root: chown as a plain user always fails,
    // and failing here would report a successful install as an error.
    'if [ "$RACKMAP_UID" = "0" ]; then',
    '  RACKMAP_GID=$(id -g "$RACKMAP_USER" 2>/dev/null || true)',
    '  if [ -n "$RACKMAP_GID" ]; then chown "$RACKMAP_USER:$RACKMAP_GID" "$RACKMAP_DIR" "$RACKMAP_FILE" 2>/dev/null || true; fi',
    "fi",
    'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$RACKMAP_FILE" | cut -d" " -f1;',
    'else shasum -a 256 "$RACKMAP_FILE" | cut -d" " -f1; fi | sed "s/^/SHA /"',
    "exit 0",
  ].join("\n");
}

/**
 * Remove exactly one key, guarded.
 *
 * Guards, in order: (a) the file still hashes to the value the engine measured
 * earlier in this run — otherwise our view is stale and we exit 75; (b) the line
 * is matched on exact algorithm + material, never by comment or line number;
 * (c) if the removal would empty a file that had content, refuse with exit 71 —
 * wiping the last key is how an outage starts, and rotation should never do it.
 * The edit happens in a temp file in the SAME directory and is renamed into
 * place, so the operation is atomic even if sshd is reading it concurrently.
 */
export function buildRotationRemoveScript(input: {
  user: string;
  path: string;
  publicKey: string;
  expectedSha256?: string | null;
}): string {
  const user = assertSafeValue("user", input.user);
  const file = assertSafeValue("path", input.path);
  const publicKey = assertSafeValue("publicKey", input.publicKey);
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) throw new Error("publicKey is not a valid authorized_keys line.");
  const match = `${parts[0]} ${parts[1]}`;
  const expected = input.expectedSha256 ?? null;
  if (expected !== null && !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error("expectedSha256 must be a lowercase hex sha256 digest or null.");
  }

  const guard: string[] = [];
  if (expected !== null) {
    guard.push('if [ ! -f "$RACKMAP_FILE" ]; then echo "authorized_keys disappeared during the run" >&2; exit 75; fi');
    guard.push(
      'RACKMAP_NOW=$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$RACKMAP_FILE"; else shasum -a 256 "$RACKMAP_FILE"; fi)',
    );
    guard.push('RACKMAP_NOW=$(printf "%s" "$RACKMAP_NOW" | cut -d" " -f1)');
    guard.push(
      `if [ "$RACKMAP_NOW" != ${shellSingleQuote(expected)} ]; then echo "authorized_keys changed during the run - nothing was removed" >&2; exit 75; fi`,
    );
  }

  return [
    "set -u",
    `RACKMAP_FILE=${shellSingleQuote(file)}`,
    `RACKMAP_USER=${shellSingleQuote(user)}`,
    `RACKMAP_MATCH=${shellSingleQuote(match)}`,
    "RACKMAP_UID=$(id -u 2>/dev/null || echo -1)",
    'if [ ! -f "$RACKMAP_FILE" ]; then echo "ABSENT"; exit 0; fi',
    'if ! [ -r "$RACKMAP_FILE" ]; then echo "authorized_keys is not readable" >&2; exit 66; fi',
    ...guard,
    // NOTE the `|| true`: `grep -c` prints its count AND exits 1 on a zero match,
    // so `|| echo 0` would append a second line and turn the comparison below
    // into a string that never equals "0" — silently defeating the guard.
    'RACKMAP_TOTAL=$(grep -c "" "$RACKMAP_FILE" 2>/dev/null || true)',
    'if ! grep -qF -- "$RACKMAP_MATCH" "$RACKMAP_FILE" 2>/dev/null; then',
    '  echo "ABSENT"',
    "  exit 0",
    "fi",
    'RACKMAP_TMP=$(mktemp "${RACKMAP_FILE}.rackmapXXXXXX" 2>/dev/null) || { echo "Cannot create a temporary file beside $RACKMAP_FILE" >&2; exit 73; }',
    'trap \'rm -f "$RACKMAP_TMP" 2>/dev/null\' EXIT',
    // Drop lines whose first two fields are exactly our key; keep everything
    // else, including blank lines and comments, byte for byte.
    'awk -v k="$RACKMAP_MATCH" \'BEGIN{OFS=" "} { if ($1" "$2 == k) next; print }\' "$RACKMAP_FILE" > "$RACKMAP_TMP"',
    'RACKMAP_LEFT=$(grep -c "[^[:space:]]" "$RACKMAP_TMP" 2>/dev/null || true)',
    'if [ "$RACKMAP_LEFT" = "0" ] && [ "$RACKMAP_TOTAL" -gt 0 ]; then',
    '  echo "refusing to leave $RACKMAP_FILE with no usable key" >&2; exit 71',
    "fi",
    'RACKMAP_MODE=$(stat -c "%a" "$RACKMAP_FILE" 2>/dev/null || echo 600)',
    'chmod "$RACKMAP_MODE" "$RACKMAP_TMP" 2>/dev/null || chmod 600 "$RACKMAP_TMP" 2>/dev/null || true',
    'if [ "$RACKMAP_UID" = "0" ]; then',
    '  RACKMAP_GID=$(id -g "$RACKMAP_USER" 2>/dev/null || true)',
    '  if [ -n "$RACKMAP_GID" ]; then chown "$RACKMAP_USER:$RACKMAP_GID" "$RACKMAP_TMP" 2>/dev/null || true; fi',
    "fi",
    // Rename within one filesystem replaces the target atomically.
    'mv -f "$RACKMAP_TMP" "$RACKMAP_FILE" || { echo "Cannot replace $RACKMAP_FILE" >&2; exit 70; }',
    "trap - EXIT",
    'echo "REMOVED"',
    'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$RACKMAP_FILE" | cut -d" " -f1;',
    'else shasum -a 256 "$RACKMAP_FILE" | cut -d" " -f1; fi | sed "s/^/SHA /"',
    "exit 0",
  ].join("\n");
}

export function isRemovalSuccess(stdout: string): boolean {
  return /(^|\n)(REMOVED|ABSENT)(\n|$)/.test(stdout ?? "");
}

/** True when a removal failed because the file changed under us (retry next run). */
export function isConcurrentModification(exitCode: number | null): boolean {
  return exitCode === ROTATION_CONCURRENT_MODIFICATION_EXIT;
}

/** True when a removal was refused because it would empty the file. */
export function isOnlyKeyRefusal(exitCode: number | null): boolean {
  return exitCode === ROTATION_ONLY_KEY_EXIT;
}

/**
 * chpasswd step for a password rotation.
 *
 * The secret is embedded in the script (the exec service pipes the script over
 * the channel stdin into a 0700 temp file and deletes it afterwards), which is
 * required rather than incidental: `execPreferRoot` re-runs a script through
 * `sudo -S` on the SAME stdin, so a secret relying on a private stdin would be
 * consumed by sudo's password prompt instead.
 *
 * `chpasswd` is resolved with an augmented PATH because non-login SSH shells
 * often lack /usr/sbin, where it lives on Debian and RHEL alike.
 */
export function buildChpasswdStep(user: string, password: string): string {
  const u = assertSafeValue("user", user);
  const p = assertSafeValue("password", password);
  return [
    'PATH="$PATH:/usr/sbin:/sbin"; export PATH',
    'if ! command -v chpasswd >/dev/null 2>&1; then echo "chpasswd is not available (is the shell PATH missing /usr/sbin?)" >&2; exit 69; fi',
    `printf '%s\\n' ${shellSingleQuote(`${u}:${p}`)} | chpasswd 2>&1 && echo "CHPASSWD_OK" || { echo "chpasswd failed" >&2; exit 77; }`,
    "exit 0",
  ].join("\n");
}

export function isChpasswdSuccess(stdout: string): boolean {
  return /(^|\n)CHPASSWD_OK(\n|$)/.test(stdout ?? "");
}

/**
 * Move sshd to a new port.
 *
 * Ordering is the whole point: the config is validated with `sshd -t` and only
 * then reloaded, and the pre-edit copy is restored on EVERY failure path (bad
 * config, failed reload, and — separately, by the engine — a reconnect failure).
 * All existing Port lines are replaced, because leaving a stale second port
 * behind would keep an old listener open forever. Everything else, including
 * ListenAddress lines, is preserved verbatim: dropping them would silently
 * widen the bind address.
 */
export function buildRotationPortScript(newPort: number, service = "sshd"): string {
  if (!Number.isInteger(newPort) || newPort < 1 || newPort > 65535) {
    throw new Error("newPort must be an integer between 1 and 65535.");
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(service)) {
    throw new Error(`Unsupported sshd service name "${service}".`);
  }
  return [
    "set -u",
    `RACKMAP_PORT=${newPort}`,
    `RACKMAP_SERVICE=${shellSingleQuote(service)}`,
    'PATH="$PATH:/usr/sbin:/sbin"; export PATH',
    "RACKMAP_CONF=/etc/ssh/sshd_config",
    'if ! [ -w "$RACKMAP_CONF" ]; then echo "$RACKMAP_CONF is not writable; sshd config cannot be changed" >&2; exit 66; fi',
    'cp -p "$RACKMAP_CONF" "$RACKMAP_CONF.rackmap-bak" || { echo "Could not back up $RACKMAP_CONF" >&2; exit 66; }',
    'restore() { if [ -f "$RACKMAP_CONF.rackmap-bak" ]; then cp -p "$RACKMAP_CONF.rackmap-bak" "$RACKMAP_CONF"; fi; }',
    "RACKMAP_KEEP=0",
    'awk -v p="$RACKMAP_PORT" \'BEGIN{done=0} { if ($1 == "Port") { if (!done) { print "Port " p; done=1 }; next } print }\' "$RACKMAP_CONF.rackmap-bak" > "$RACKMAP_CONF.new"',
    'mv -f "$RACKMAP_CONF.new" "$RACKMAP_CONF"',
    "RACKMAP_BIN=$(command -v sshd || echo /usr/sbin/sshd)",
    'if ! "$RACKMAP_BIN" -t 2>/tmp/rackmap-sshd-test.err; then',
    '  echo "sshd rejected the new configuration: $(cat /tmp/rackmap-sshd-test.err 2>/dev/null)" >&2',
    "  restore; rm -f \"$RACKMAP_CONF.rackmap-bak\"; exit 77",
    "fi",
    // Reload keeps existing sessions alive; restart is the fallback where the
    // unit has no ExecReload (some container images).
    'if command -v systemctl >/dev/null 2>&1; then',
    '  if ! systemctl reload "$RACKMAP_SERVICE" 2>/tmp/rackmap-sshd-reload.err; then',
    '    if ! systemctl restart "$RACKMAP_SERVICE" 2>>/tmp/rackmap-sshd-reload.err; then',
    '      echo "Could not reload or restart $RACKMAP_SERVICE: $(cat /tmp/rackmap-sshd-reload.err 2>/dev/null)" >&2',
    "      restore; rm -f \"$RACKMAP_CONF.rackmap-bak\"; exit 78",
    "    fi",
    "  fi",
    'elif command -v service >/dev/null 2>&1; then',
    '  if ! service "$RACKMAP_SERVICE" reload 2>/dev/null; then',
    '    if ! service "$RACKMAP_SERVICE" restart 2>/dev/null; then echo "Could not reload sshd" >&2; restore; rm -f "$RACKMAP_CONF.rackmap-bak"; exit 78; fi',
    "  fi",
    "else",
    '  echo "No service manager found; refusing to edit sshd_config without a way to apply it" >&2',
    "  restore; rm -f \"$RACKMAP_CONF.rackmap-bak\"; exit 79",
    "fi",
    'rm -f "$RACKMAP_CONF.rackmap-bak"',
    'echo "PORT_APPLIED $RACKMAP_PORT"',
    "exit 0",
  ].join("\n");
}

export function isPortApplied(stdout: string): boolean {
  return /(^|\n)PORT_APPLIED [0-9]+(\n|$)/.test(stdout ?? "");
}
