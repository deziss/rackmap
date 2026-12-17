import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createPrivateFile, withPrivateTempDir } from "./safe-storage-dir.js";

/**
 * The one place RackMap talks to OpenSSH's own tools.
 *
 * RackMap must not contain a hand-written SSH wire-format signer. Building a
 * certificate encoder by hand means getting the wire encoding, the signature
 * blob, the validity interval and the principals extension exactly right, and
 * every mistake in that code is a credential a hostile host can forge. So every
 * byte of cryptography here is produced by `ssh-keygen` itself — the same binary
 * that generates the CA key and the same one `sshd` on the target uses to check
 * the result. That is what makes "the CA works" verifiable: the oracle is
 * OpenSSH, not our own test.
 *
 * Three rules this module exists to enforce:
 *
 *  1. Private key material never reaches argv. `ps` is readable by every process
 *     on the machine, so a passphrase on the command line is a leak; everything
 *     sensitive goes through a 0600 file inside a 0700 directory removed in a
 *     `finally` (see safe-storage-dir.ts).
 *  2. `ssh-keygen` is spawned with stdin closed. Several of its modes are
 *     interactive and would otherwise block a request handler forever waiting
 *     for a passphrase nobody is going to type.
 *  3. Anything we ask `ssh-keygen` to validate (`-L`, `-Y verify`) is treated as
 *     authoritative. Where `-L` reports a field, that field is what the target
 *     host will enforce — we do not re-implement the check and hope we agree.
 */

const SSH_KEYGEN = "ssh-keygen";

/**
 * Validity intervals are exchanged as local wall-clock, without an offset.
 * `-V` is given the compact form; `-L` on modern OpenSSH prints it ISO-style with
 * dashes, so both spellings are accepted on the way back in.
 */
const SSH_TIME_COMPACT = /^\d{8}\d{6}$/;
const SSH_TIME_ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/;

export type CaKeyType = "ed25519" | "rsa" | "ecdsa";

export class SshKeygenError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "SshKeygenError";
  }
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], options: { cwd?: string; input?: string } = {}): RunResult {
  const res = spawnSync(SSH_KEYGEN, args, {
    encoding: "utf8",
    cwd: options.cwd,
    // stdin closed unless this call supplies an input stream: no interactive
    // prompts, ever. `input` is ignored by spawnSync when `stdio` is an array,
    // so the array has to name the pipe itself.
    stdio: options.input !== undefined ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    // A signing operation is a handful of syscalls; if the binary hangs (a
    // stuck entropy source, an NFS-mounted disk) a request must not hang with it.
    timeout: 30_000,
    killSignal: "SIGKILL",
    // `ssh-keygen -Y verify` reads the signed message from stdin, so some calls
    // do need an input stream; it is explicit per call, never inherited.
    ...(options.input !== undefined ? { input: options.input } : {}),
  });
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SshKeygenError(
        "ssh-keygen is not installed. The SSH certificate authority needs the OpenSSH client tools.",
      );
    }
    throw new SshKeygenError(`Failed to run ssh-keygen: ${res.error.message}`);
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

let cachedPresence: boolean | null = null;
let cachedVersion: string | null | undefined;

/** True when the `ssh-keygen` binary can be executed. Cached after first probe. */
export function sshKeygenPresent(): boolean {
  if (cachedPresence !== null) return cachedPresence;
  try {
    const res = spawnSync(SSH_KEYGEN, ["-?"], { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    cachedPresence = !res.error;
  } catch {
    cachedPresence = false;
  }
  return cachedPresence;
}

/** e.g. "OpenSSH_10.2p1" — recorded on the CA row so a problem can be reproduced. */
export function openSshVersion(): string | null {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    // `ssh-keygen -W` fails with "unknown option" but the binary's version banner
    // is printed by the same exit path on builds that carry it. There is no
    // --version flag, so an absent match here just means "we could not tell".
    const res = spawnSync(SSH_KEYGEN, ["-?"], { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    const text = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    cachedVersion = text.match(/OpenSSH[_/][\d.]+[\w.]*/)?.[0]?.replace("_", " ") ?? null;
  } catch {
    cachedVersion = null;
  }
  return cachedVersion;
}

/** Test hook: forget the cached probe results. */
export function resetOpenSshProbeCache(): void {
  cachedPresence = null;
  cachedVersion = undefined;
}

// ── time ────────────────────────────────────────────────────────────────────

function pad(n: number, width = 2): string {
  return String(Math.trunc(Math.abs(n))).padStart(width, "0");
}

/**
 * Format a Date the way `ssh-keygen -V` expects and the way `-L` prints it:
 * local wall-clock `YYYYMMDDHHMMSS`, no timezone suffix.
 *
 * OpenSSH has no concept of a UTC certificate time — it compares the value it
 * printed against the local clock of the machine running `sshd`. Encoding both
 * ends through this one function is what keeps a certificate issued at 20:04
 * from being read back as some other hour depending on the API's timezone.
 */
export function formatSshTime(date: Date): string {
  return (
    pad(date.getFullYear(), 4) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

/** `FROM:TO` for `-V`. A relative `-`/`+` form is deliberately not used. */
export function formatSshInterval(from: Date, to: Date): string {
  return `${formatSshTime(from)}:${formatSshTime(to)}`;
}

/** Parse the `YYYYMMDDHHMMSS` form back into a Date (local time), or null. */
export function parseSshTime(raw: string): Date | null {
  const trimmed = (raw ?? "").trim();
  let y: number, mo: number, d: number, h: number, mi: number, s: number;
  if (SSH_TIME_COMPACT.test(trimmed)) {
    y = Number(trimmed.slice(0, 4));
    mo = Number(trimmed.slice(4, 6)) - 1;
    d = Number(trimmed.slice(6, 8));
    h = Number(trimmed.slice(8, 10));
    mi = Number(trimmed.slice(10, 12));
    s = Number(trimmed.slice(12, 14));
  } else {
    const m = trimmed.match(SSH_TIME_ISO);
    if (!m) return null;
    y = Number(m[1]);
    mo = Number(m[2]) - 1;
    d = Number(m[3]);
    h = Number(m[4]);
    mi = Number(m[5]);
    s = Number(m[6]);
  }
  const date = new Date(y, mo, d, h, mi, s);
  return Number.isNaN(date.getTime()) ? null : date;
}

// ── public keys ─────────────────────────────────────────────────────────────

/**
 * `SHA256:...` over the key blob — the fingerprint format OpenSSH itself prints.
 * Computed locally so a user can confirm the key they pasted is the key stored,
 * without a round trip through ssh-keygen.
 */
export function fingerprintOfPublicKey(publicKey: string): string | null {
  const parts = (publicKey ?? "").trim().split(/\s+/);
  const blob = parts[1];
  if (!blob) return null;
  try {
    const buf = Buffer.from(blob, "base64");
    // Reject anything that is not real base64 rather than hashing garbage.
    if (buf.length === 0 || buf.toString("base64").replace(/=+$/, "") !== blob.replace(/=+$/, "")) return null;
    return `SHA256:${createHash("sha256").update(buf).digest("base64").replace(/=+$/, "")}`;
  } catch {
    return null;
  }
}

export interface PublicKeyInfo {
  keyType: string;
  fingerprint: string;
  bits: number;
  comment: string;
}

/**
 * Validate a user-supplied authorized_keys line with ssh-keygen itself.
 *
 * `ssh-keygen -lf` is the same parser `sshd` uses. If it rejects the line, a
 * certificate signed for it would be useless, so rejecting here is the honest
 * thing to do — and it means RackMap never stores a "public key" that turns out
 * to be a truncated paste or a private key pasted into the wrong box.
 */
export async function assertOpenSshPublicKey(publicKey: string): Promise<PublicKeyInfo> {
  const line = (publicKey ?? "").trim();
  if (!line) throw new SshKeygenError("Public key is empty.");
  if (line.length > 16_384) throw new SshKeygenError("Public key is unreasonably long.");
  if (line.includes("\n") || line.includes("\r")) {
    throw new SshKeygenError("Public key must be a single line in authorized_keys format.");
  }
  if (line.startsWith("-----BEGIN")) {
    throw new SshKeygenError("That looks like a private key. Paste the contents of the .pub file instead.");
  }

  return withPrivateTempDir("pubkey-", async (dir) => {
    const file = path.join(dir, "candidate.pub");
    createPrivateFile(file, `${line}\n`);
    const res = run(["-l", "-f", file]);
    if (res.status !== 0) {
      throw new SshKeygenError(
        "Not a valid SSH public key. Expected one line like `ssh-ed25519 AAAAC3... user@host`.",
        sanitizeDetail(res.stderr),
      );
    }
    // "256 SHA256:xxxx comment (ED25519)"
    const match = res.stdout.trim().match(/^(\d+)\s+(\S+)\s+(.*?)\s+\((.+)\)$/);
    if (!match) throw new SshKeygenError(`Could not parse ssh-keygen output: ${res.stdout.trim()}`);
    const info: PublicKeyInfo = {
      keyType: typeFromLabel(match[4] ?? ""),
      fingerprint: match[2] ?? "",
      bits: Number(match[1]),
      comment: match[3] ?? "",
    };
    if (!info.fingerprint.startsWith("SHA256:")) {
      throw new SshKeygenError("Could not read the key fingerprint from ssh-keygen output.");
    }
    // Cross-check against the blob. If these ever disagree, the stored key is
    // not the key ssh-keygen is looking at.
    const local = fingerprintOfPublicKey(line);
    if (local && local !== info.fingerprint) {
      throw new SshKeygenError(`Public key fingerprint mismatch (${local} != ${info.fingerprint}).`);
    }
    return info;
  });
}

/** `ED25519` / `RSA` / `ECDSA` as printed by -l/-L → the wire name. */
function typeFromLabel(label: string): string {
  switch (label.toUpperCase()) {
    case "ED25519":
    case "ED25519-CERT":
      return "ssh-ed25519";
    case "RSA":
    case "RSA-CERT":
      return "ssh-rsa";
    case "ECDSA":
    case "ECDSA-CERT":
      return "ecdsa-sha2-nistp256";
    default:
      return label.toLowerCase();
  }
}

// ── CA key generation ───────────────────────────────────────────────────────

export interface GeneratedCaKey {
  privateKeyPem: string;
  publicKey: string;
  fingerprint: string;
  keyType: string;
  bitSize: number | null;
}

const KEY_TYPE_ARGS: Record<CaKeyType, string[]> = {
  ed25519: ["-t", "ed25519"],
  rsa: ["-t", "rsa", "-b", "4096"],
  ecdsa: ["-t", "ecdsa", "-b", "521"],
};

/**
 * Generate a fresh CA key pair.
 *
 * Returns the private key as a PEM string; it is the caller's job to put it
 * somewhere safe (services/ssh-ca.service.ts envelope-encrypts it and stores
 * only the ciphertext). The key is written unencrypted inside the private temp
 * directory, which is why no passphrase has to appear on a command line at
 * generation or at signing time.
 */
export async function generateCaKeyPair(
  options: { keyType?: CaKeyType; comment?: string } = {},
): Promise<GeneratedCaKey> {
  const keyType = options.keyType ?? "ed25519";
  const typeArgs = KEY_TYPE_ARGS[keyType];
  if (!typeArgs) throw new SshKeygenError(`Unsupported CA key type "${keyType}". Use ed25519, rsa or ecdsa.`);
  const comment = sanitizeArgument(options.comment ?? "rackmap-ca");

  return withPrivateTempDir("ca-gen-", async (dir) => {
    const keyPath = path.join(dir, "ca_key");
    const res = run(["-q", "-N", "", "-C", comment, "-f", keyPath, ...typeArgs]);
    if (res.status !== 0) {
      throw new SshKeygenError("ssh-keygen could not generate the CA key.", sanitizeDetail(res.stderr));
    }
    const privateKeyPem = fs.readFileSync(keyPath, "utf8");
    const publicKey = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();
    const fingerprint = fingerprintOfPublicKey(publicKey);
    if (!fingerprint) throw new SshKeygenError("Generated CA public key has no parseable blob.");
    const info = await assertOpenSshPublicKey(publicKey);
    return {
      privateKeyPem,
      publicKey,
      fingerprint,
      keyType: info.keyType,
      bitSize: keyType === "ed25519" ? null : info.bits,
    };
  });
}

// ── certificate signing ─────────────────────────────────────────────────────

export interface SignCertificateOptions {
  /** Unencrypted CA private key PEM. Written to a 0600 temp file, never to argv. */
  caPrivateKeyPem: string;
  /** The user's authorized_keys line to certify. */
  userPublicKey: string;
  principals: string[];
  keyId: string;
  serial: bigint | number;
  validFrom: Date;
  validTo: Date;
  /** Certificate extensions, e.g. ["permit-pty"]. Anything not listed is denied. */
  extensions: string[];
  /** Optional `source-address` critical option (CIDR list). */
  sourceAddress?: string;
}

const EXTENSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PRINCIPAL_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/;

/**
 * Mint an `ssh_user_certificate`.
 *
 * Always passes `-O clear` first, then re-enables exactly the requested
 * extensions. OpenSSH's default for a signed certificate is ALL forwarding
 * permissions on; without `-O clear`, a certificate meant to allow a pty would
 * also allow agent forwarding — a lateral-movement primitive handed to every
 * host the user then connects to. The same reasoning is why `permit-user-rc` is
 * refused below and never granted anywhere in RackMap: it lets the *target host*
 * run arbitrary code when the certificate holder logs in with it, which is the
 * exact reverse of the threat model this feature is built on.
 */
export async function signUserCertificate(opts: SignCertificateOptions): Promise<{ certificate: string }> {
  const principals = [...new Set((opts.principals ?? []).map((p) => p.trim()).filter(Boolean))];
  if (principals.length === 0) throw new SshKeygenError("A certificate needs at least one principal.");
  for (const p of principals) {
    if (!PRINCIPAL_RE.test(p)) throw new SshKeygenError(`Invalid certificate principal: ${JSON.stringify(p)}`);
  }
  const extensions = [...new Set((opts.extensions ?? []).map((e) => e.trim()).filter(Boolean))];
  for (const e of extensions) {
    if (!EXTENSION_RE.test(e)) throw new SshKeygenError(`Invalid certificate extension: ${JSON.stringify(e)}`);
  }
  if (extensions.includes("permit-user-rc")) {
    throw new SshKeygenError("permit-user-rc is never granted: it lets a target host run code on the user's machine.");
  }
  if (opts.validTo.getTime() <= opts.validFrom.getTime()) {
    throw new SshKeygenError("Certificate would expire before it becomes valid.");
  }
  const serial = BigInt(opts.serial);
  if (serial < 0n || serial > 0xffffffffffffffffn) {
    throw new SshKeygenError(`Certificate serial out of range: ${serial}`);
  }
  if (opts.sourceAddress && !/^[A-Za-z0-9.,:/-]{1,256}$/.test(opts.sourceAddress)) {
    throw new SshKeygenError("Invalid source-address restriction.");
  }

  return withPrivateTempDir("ca-sign-", async (dir) => {
    const caPath = path.join(dir, "ca_key");
    createPrivateFile(caPath, opts.caPrivateKeyPem.endsWith("\n") ? opts.caPrivateKeyPem : `${opts.caPrivateKeyPem}\n`);
    // NB: no ".pub" suffix. ssh-keygen derives the certificate path by replacing
    // a trailing ".pub" with "-cert.pub" and otherwise appends "-cert.pub", so
    // naming the input "user.pub" would make us look for "user.pub-cert.pub".
    const userKeyPath = path.join(dir, "user_key");
    createPrivateFile(userKeyPath, `${opts.userPublicKey.trim()}\n`);

    const args = [
      "-s",
      caPath,
      "-I",
      sanitizeArgument(opts.keyId),
      "-n",
      principals.join(","),
      "-V",
      formatSshInterval(opts.validFrom, opts.validTo),
      "-z",
      serial.toString(),
      // Blank OpenSSH's defaults, then opt back in. See the comment above.
      "-O",
      "clear",
    ];
    for (const e of extensions) args.push("-O", e);
    if (opts.sourceAddress) args.push("-O", `source-address=${opts.sourceAddress}`);
    args.push(userKeyPath);

    const res = run(args);
    if (res.status !== 0) {
      throw new SshKeygenError("ssh-keygen refused to sign the certificate.", sanitizeDetail(res.stderr));
    }
    const certPath = `${userKeyPath}-cert.pub`;

    if (!fs.existsSync(certPath)) throw new SshKeygenError("ssh-keygen reported success but wrote no certificate.");
    const certificate = fs.readFileSync(certPath, "utf8").trim();
    if (!certificate) throw new SshKeygenError("ssh-keygen wrote an empty certificate.");
    return { certificate };
  });
}

// ── certificate inspection ──────────────────────────────────────────────────

export interface ParsedCertificate {
  /** e.g. "ssh-ed25519-cert-v01@openssh.com user certificate" */
  type: string;
  /** Fingerprint of the certified (user) public key. */
  keyFingerprint: string;
  /** Fingerprint of the CA that signed it — must equal the CA row's fingerprint. */
  caFingerprint: string;
  keyId: string;
  serial: string;
  validFromRaw: string;
  validToRaw: string;
  validFrom: Date | null;
  validTo: Date | null;
  principals: string[];
  criticalOptions: string[];
  extensions: string[];
}

/**
 * Read a certificate back with `ssh-keygen -L`.
 *
 * This is not a convenience. The round-trip that gives this feature its
 * confidence signs a throwaway key and then asserts, from *ssh-keygen's own
 * reading of the artifact*, that the lifetime and principals really are what the
 * grant said. A bug in how the arguments are assembled therefore shows up here
 * instead of during a first SSH login gone wrong at 3am.
 */
export async function verifyUserCertificate(certificate: string): Promise<ParsedCertificate> {
  const line = (certificate ?? "").trim();
  if (!line) throw new SshKeygenError("Certificate is empty.");
  if (line.includes("\n") || line.includes("\r")) throw new SshKeygenError("Certificate must be a single line.");

  return withPrivateTempDir("cert-read-", async (dir) => {
    const file = path.join(dir, "candidate-cert.pub");
    createPrivateFile(file, `${line}\n`);
    const res = run(["-L", "-f", file]);
    if (res.status !== 0) {
      throw new SshKeygenError("Not a valid OpenSSH certificate.", sanitizeDetail(res.stderr));
    }
    return parseCertificateListing(res.stdout);
  });
}

const CERT_FIELDS = new Set([
  "Type",
  "Public key",
  "Signing CA",
  "Serial",
  "Valid",
  "Key ID",
  "Principals",
  "Critical Options",
  "Extensions",
  "Signature",
]);

/** Parses `ssh-keygen -L` output. Exported so the parser itself can be tested. */
export function parseCertificateListing(output: string): ParsedCertificate {
  const fields: Record<string, string> = {};
  const listSections: Record<string, string[]> = {};
  let currentList: string | null = null;

  for (const raw of (output ?? "").split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) continue; // the "<file>:" banner and re-wrapped list bodies
    const trimmed = raw.trim();
    const idx = trimmed.indexOf(":");
    const key = idx >= 0 ? trimmed.slice(0, idx).trim() : "";
    if (indent <= 8 && CERT_FIELDS.has(key)) {
      const value = trimmed.slice(idx + 1).trim();
      currentList = null;
      if (value === "") {
        currentList = key;
        listSections[key] = [];
      } else {
        fields[key] = value;
      }
    } else if (currentList) {
      if (trimmed === "(none)" || trimmed === "(zero)" || trimmed === "(id zero)") continue;
      listSections[currentList]?.push(trimmed);
    }
  }

  const validMatch = (fields["Valid"] ?? "").match(/from\s+(\S+)\s+to\s+(\S+)/);
  return {
    type: fields["Type"] ?? "",
    keyFingerprint: (fields["Public key"] ?? "").match(/(SHA256:\S+)/)?.[1] ?? "",
    caFingerprint: (fields["Signing CA"] ?? "").match(/(SHA256:\S+)/)?.[1] ?? "",
    keyId: unquote(fields["Key ID"] ?? ""),
    serial: (fields["Serial"] ?? "").trim(),
    validFromRaw: validMatch?.[1] ?? "",
    validToRaw: validMatch?.[2] ?? "",
    validFrom: validMatch ? parseSshTime(validMatch[1] ?? "") : null,
    validTo: validMatch ? parseSshTime(validMatch[2] ?? "") : null,
    principals: listSections["Principals"] ?? [],
    criticalOptions: listSections["Critical Options"] ?? [],
    extensions: listSections["Extensions"] ?? [],
  };
}

function unquote(raw: string): string {
  const t = raw.trim();
  return t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/**
 * Proves a certificate was signed by a specific CA key.
 *
 * `ssh-keygen -Q` only checks a Key Revocation List — it has no "does this
 * certificate verify against this CA?" mode. So the comparison is done between
 * the CA fingerprint `-L` reports (which ssh-keygen computed from the signature
 * field it parsed out of the certificate) and the fingerprint of the CA public
 * key we hold. A certificate forged with a different key cannot produce a
 * matching value; the ultimate check remains a live `sshd` with TrustedUserCAKeys.
 */
export function certificateSignedByCa(parsed: ParsedCertificate, caPublicKey: string): boolean {
  const caFp = fingerprintOfPublicKey(caPublicKey);
  return !!caFp && !!parsed.caFingerprint && caFp === parsed.caFingerprint;
}

/** The `ssh-ed25519 AAAA…` line for the key a certificate certifies (`-L` output). */
export function publicKeyLineFromCertificate(certificate: string): string | null {
  const parts = (certificate ?? "").trim().split(/\s+/);
  const blobB64 = parts[1];
  if (!blobB64 || !parts[0]?.endsWith("-cert-v01@openssh.com")) return null;
  try {
    const blob = Buffer.from(blobB64, "base64");
    // A certificate blob starts with a 4-byte length + the cert type string.
    const typeLen = blob.readUInt32BE(0);
    const type = blob.subarray(4, 4 + typeLen).toString("utf8");
    if (4 + typeLen + 4 > blob.length) return null;
    const baseType = type.replace("-cert-v01@openssh.com", "");
    // After <type><nonce> comes the user's public key as a length-prefixed blob.
    let off = 4 + typeLen;
    const nonceLen = blob.readUInt32BE(off);
    off += 4 + nonceLen;
    if (off + 4 > blob.length) return null;
    const pkLen = blob.readUInt32BE(off);
    const pk = blob.subarray(off + 4, off + 4 + pkLen);
    return `${baseType} ${pk.toString("base64")}${parts[2] ? ` ${parts.slice(2).join(" ")}` : ""}`;
  } catch {
    return null;
  }
}

// ── proof of private-key possession ─────────────────────────────────────────

const CHALLENGE_NAMESPACE = "rackmap-sshca-challenge";
const IDENTITY_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/;

/**
 * Sign a challenge with a user's private key (`ssh-keygen -Y sign`).
 *
 * Server-side, this is what stops a user from registering somebody else's public
 * key and minting certificates as them: registration alone leaves a key
 * "unverified", and it becomes signable only once the caller proves they hold the
 * matching private key by signing a server-issued nonce. RackMap never sees a
 * private key — the signature is made on the user's own machine by their own
 * OpenSSH client, and only the path to the key is supplied per request (which is
 * what makes this usable from the same machine as RackMap in dev, and unusable
 * for anyone who cannot read the file).
 */
export async function signChallenge(options: {
  privateKeyPath: string;
  challenge: string;
  identity?: string;
}): Promise<{ signature: string; identity: string }> {
  const identity = options.identity ?? "rackmap-user";
  if (!IDENTITY_RE.test(identity)) throw new SshKeygenError("Invalid identity.");
  if (!fs.existsSync(options.privateKeyPath)) {
    throw new SshKeygenError(`Private key file not found: ${options.privateKeyPath}`);
  }
  return withPrivateTempDir("challenge-sign-", async (dir) => {
    const message = path.join(dir, "challenge");
    fs.writeFileSync(message, options.challenge, { mode: 0o600 });
    const res = run(["-Y", "sign", "-n", CHALLENGE_NAMESPACE, "-f", options.privateKeyPath, message]);
    if (res.status !== 0) {
      throw new SshKeygenError("Could not sign the challenge with that private key.", sanitizeDetail(res.stderr));
    }
    const signature = fs.readFileSync(`${message}.sig`, "utf8").trim();
    return { signature, identity };
  });
}

/** Verify a challenge signature against a registered public key (`ssh-keygen -Y verify`). */
export async function verifyChallenge(options: {
  publicKey: string;
  identity: string;
  challenge: string;
  signature: string;
}): Promise<boolean> {
  if (!IDENTITY_RE.test(options.identity ?? "")) return false;
  const firstLine = (options.signature ?? "").trim().split(/\r?\n/)[0] ?? "";
  if (!/^-{3,}BEGIN SSH SIGNATURE-{3,}$/.test(firstLine)) return false;

  return withPrivateTempDir("challenge-verify-", async (dir) => {
    const message = path.join(dir, "challenge");
    fs.writeFileSync(message, options.challenge, { mode: 0o600 });
    const sig = path.join(dir, "challenge.sig");
    fs.writeFileSync(sig, `${options.signature.trim()}\n`, { mode: 0o600 });
    const allowed = path.join(dir, "allowed_signers");
    fs.writeFileSync(allowed, `${options.identity} ${options.publicKey.trim()}\n`, { mode: 0o600 });
    const res = run(["-Y", "verify", "-f", allowed, "-I", options.identity, "-n", CHALLENGE_NAMESPACE, "-s", sig], {
      input: options.challenge,
    });
    return res.status === 0;
  });
}

// ── argument hygiene ────────────────────────────────────────────────────────

/**
 * Free text handed to ssh-keygen as an argument (key comments, certificate Key
 * IDs). Whitespace collapses to single spaces and everything outside a safe set
 * is dropped, so a username like `x"; reboot` can never become two arguments or
 * smuggle a newline into a certificate field.
 */
export function sanitizeArgument(raw: string, maxLength = 200): string {
  const cleaned = (raw ?? "")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/["'`$\\;]/g, "")
    .trim()
    .slice(0, maxLength);
  return cleaned || "rackmap";
}

/** Keep ssh-keygen's complaints for diagnostics without echoing a temp path. */
function sanitizeDetail(stderr: string): string {
  return (stderr ?? "")
    .trim()
    .replace(/\/\S*rackmap-\S+/g, "<temp>")
    .slice(0, 400);
}
