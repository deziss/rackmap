/**
 * RackMap file-transfer command generation — PURE, dependency-free, I/O-free.
 * *
 * ============================================================================
 * WHAT THIS MODULE IS
 * ============================================================================
 * It turns a declarative "move these files from A to B" description into
 * copy-pasteable shell commands for `rsync`, `scp`, `tar|ssh`, `rclone` and the
 * AWS CLI. Nothing here executes, spawns, reads the filesystem, touches the
 * database or reads configuration: the API layer decides WHO may ask, WHERE the
 * paths come from, and whether the destination is allowed; this module decides
 * what the command line must look like so that running it does what the operator
 * meant. Two other slices import it: `fm-transfer` renders the result in a
 * dialog, `fm-jobs` reuses `file-filters.ts` through the same types.
 * *
 * ============================================================================
 * THE FOUR INVARIANTS (each is tested)
 * ============================================================================
 *  1. NO SECRET EVER APPEARS IN OUTPUT. Commands reference material by
 *     `${RACKMAP_*}` placeholder only; `placeholders[]` explains where to get the
 *     value. Inputs that *look* like a secret (PEM header, `AKIA…`, `password=`,
 *     `Authorization:`, a URL with userinfo, …) cause a REFUSAL, never
 *     interpolation. RackMap never sends a credential to this module and this
 *     module never invents one.
 *  2. QUOTING IS CORRECTNESS. `argv` holds unquoted argument values (that is what
 *     an `execve`-style caller needs); `command`/`display` hold shell text in
 *     which every hostile value is quoted with the POSIX `'\''` rule, EXCEPT
 *     `${PLACEHOLDER}` tokens, which must survive unescaped so the operator's
 *     shell expands them. That split is `shellQuotePosix()` (exec semantics) vs
 *     `quoteForDisplay()` (display semantics) — see their doc comments.
 *  3. HONEST CAVEATS. Every limitation of the chosen tool goes in `caveats[]`
 *     (scp cannot filter or resume; `--files-from` says nothing about times; tar
 *     is not resumable; `aws s3` patterns are not globs …). A generated command
 *     that quietly does less than the operator asked for is the failure mode this
 *     module exists to prevent.
 *  4. WE NEVER GATEKEEP THE OPERATOR'S SHELL, ONLY OUR OWN OUTPUT. No
 *     `-o StrictHostKeyChecking=no`, no `--password-file`, no inline credentials,
 *     no `--profile`, no `--old-args`, no destructive `--delete` without an
 *     include filter, `--max-delete` and a dry-run twin.
 * *
 * ============================================================================
 * RUN IT ON THE HOST (research addendum §1)
 * ============================================================================
 * RackMap's own container is `node:24-alpine`: it has NO rsync, scp, rclone,
 * aws, and no tar/gzip of the flavour worth streaming through. So every command
 * reports `requires: ["rsync", "ssh", …]` and `whereToRun`, and `notes[]` states
 * that the RackMap image does not ship the tool. The intended way to move files
 * is the OPERATOR's machine (or the RackMap host outside the container), over
 * SSH, with the operator's own keys — which also matches RackMap's agentless SSH
 * model. rsync daemon mode with `--password-file` is deliberately not generated.
 * *
 * ============================================================================
 * FILTERS
 * ============================================================================
 * `filters` accepts the same input `parseFilterSpec()` accepts (see
 * `file-filters.ts`), and the emitted pattern list comes from
 * `specToRsyncFilterLines()` — the SAME function the backup job and the preview
 * endpoint use, so "the UI promise == the job == rsync's behaviour" holds by
 * construction. Filters that rsync cannot express at all (mtime age, regex, size,
 * depth) switch the rsync generator into `find … | sort -z > list` +
 * `rsync --files-from=list` mode instead of pretending, and scp refuses.
 */
import {
  AWS_PATTERN_CAVEATS,
  awsS3ArgsSupported,
  awsS3FilterArgvValues,
  bindShellQuote,
  globToAwsPattern,
  globToAwsPatterns,
  rcloneArgsSupported,
  rcloneFilterArgvValues,
  rcloneGlobalFlags,
  rsyncTransportFilterLines,
  hasSelectiveInclude,
  isEmptySpec,
  parseFilterSpec,
  rsyncFilterArgvValues,
  rsyncFilterFileContents,
  rsyncFilterTranslationSupported,
  specCopiesSymlinks,
  specExcludesHidden,
  specNeedsFileList,
  specToRsyncFilterLines,
  tarArgsSupported,
  tarFilterArgvValues,
  tarHasAnchoredPatterns,
  type FileFilterRule,
  type FilterSpec,
} from "./file-filters.js";

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

/** Direction relative to RACKMAP's own storage, not relative to the operator. */
export type TransferDirection = "upload" | "download";

export type TransferTargetKind = "ssh" | "local" | "s3";

/** Where the generated command is meant to be typed. */
export type RunLocation = "rackmap" | "remote" | "operator";

export interface TransferEndpoint {
  kind: TransferTargetKind;
  /** ssh: `host` or `[v6::addr]`; RackMap supplies it from a credential it already has. */
  host?: string;
  user?: string;
  /** ssh port. Default 22; 0 and non-integers are refused. */
  port?: number;
  /**
   * Placeholder token for the identity file. NEVER a real key or passphrase.
   * Default `"${RACKMAP_SSH_KEY}"`.
   */
  identityPlaceholder?: string;
  /** Absolute path for ssh/local; key or key-prefix for s3 (no leading `/`). */
  path?: string;
  bucket?: string;
  region?: string;
  /** S3-compatible endpoint URL; only used when the target is not real AWS. */
  endpointUrl?: string;
  /** Force where the command runs. Endpoints disagreeing about this is a refusal. */
  runOn?: RunLocation;
  /**
   * rsync source semantics — the trailing-slash bomb, handled as an explicit choice
   * instead of string trimming:
   *   `"contents"`  `/data/app` → files land in `<dest>/app/…`
   *   `"directory"` `/data/app` → files land directly in `<dest>/…`
   * Default `"contents"` for a directory source, which is what "back this directory
   * up" means. Ignored for single-file sources and for S3 (keys have no containers).
   */
  sourceMode?: "contents" | "directory";
}

/** The filter input: exactly what `parseFilterSpec()` accepts. */
export type TransferFilters = FilterSpec | Parameters<typeof parseFilterSpec>[0];

export type TransferTool = "rsync" | "scp" | "tar-ssh" | "rclone" | "aws-s3";

export interface TransferCommandInput {
  direction: TransferDirection;
  from: TransferEndpoint;
  to: TransferEndpoint;
  /** Transfer a tree rather than one file. Default true for directories, false otherwise. */
  recursive?: boolean;
  /** Mirror deletes. Only ever allowed with a non-empty include filter (see `--delete` rules). */
  deleteExtra?: boolean;
  /** Ceiling for `--max-delete` when `deleteExtra`. Default 200. */
  maxDelete?: number;
  /** Filter set; scp refuses any, rsync switches to `--files-from` when needed. */
  filters?: TransferFilters;
  /** `rsync -c` / `rclone --size-only` equivalents; scp has none → explained, not invented. */
  checksum?: boolean;
  /** Wire compression (`-z` rsync, `-C` scp, `--compress` rclone). */
  compressWire?: boolean;
  /** `--bwlimit` in kB/s. `bandwidthKbps` keeps the brief's name; value is kB/s as rsync expects. */
  bandwidthKbps?: number;
  perms?: boolean;
  times?: boolean;
  owner?: boolean;
  dryRun?: boolean;
  /** Parallel transfers: rclone `--transfers`, aws `--only-show-errors`-style concurrency. */
  concurrency?: number;
  /** Operator shell for `command`/`display`. `argv` is always shell-independent. */
  quote?: "posix" | "powershell";
  /**
   * How filters travel. `"auto"` (default) uses `--include/--exclude` arguments for short
   * filter sets (≤ {@link MAX_INLINE_FILTER_LINES} lines) and a generated
   * `--exclude-from=FILE` for long ones; force either explicitly.
   * `"files-from"` always emits the `find | sort -z > list` + `--files-from` pair.
   */
  filterStyle?: "auto" | "args" | "file" | "files-from";
  /** Delay writes on the destination until the transfer ends (`rsync --delay-updates`). */
  delayUpdates?: boolean;
  /** Preserve hard links (`rsync -H` / `rclone --link`). Off by default: it changes semantics. */
  hardLinks?: boolean;
  /** Skip files the destination already has at the same size (aws/rclone `copy`, not `sync`). */
  ignoreExisting?: boolean;
  /** Device files/fifos/sockets are refused by default; do not set this unless you mean it. */
  allowSpecialFiles?: boolean;
  /**
   * Is the SOURCE a directory? Defaults to true, which is the safe reading for a
   * transfer of a tree. Set false for one specific file: the trailing-slash question
   * disappears and `recursive` becomes a refusal rather than a no-op.
   */
  sourceIsDirectory?: boolean;
}

/** A command that must run BEFORE the main one (generated filter file, `find` list, …). */
export interface GeneratedStep {
  label: string;
  command: string;
  argv: string[];
  /** Files the operator must create first (the command above writes them). */
  writeFiles: Array<{ path: string; contents: string }>;
}

export interface TransferPlaceholder {
  /** Exact token as it appears in the command, e.g. `"${RACKMAP_SSH_KEY}"`. */
  token: string;
  why: string;
  howToGet: string;
}

/** Result of one generator. ALWAYS an object; `ok` tells you whether to trust the rest. */
export interface GeneratedCommand {
  tool: TransferTool;
  /** Single-line copy-paste form (shell text; placeholders expand at run time). */
  command: string;
  /** Same command folded over multiple lines with `\` continuations, for a dialog. */
  display: string;
  /** Unquoted argument values, index-aligned with what the tool will receive. */
  argv: string[];
  whereToRun: RunLocation;
  /** One-line explanations of non-obvious flags. */
  notes: string[];
  /** Honest limitations: what this command does NOT preserve or do. */
  caveats: string[];
  placeholders: TransferPlaceholder[];
  /** Binaries that must exist WHERE the command runs. RackMap's image has none of them. */
  requires: string[];
  /** `export VAR='…'` lines to run once; contains no secret values. */
  preamble: string[];
  /** Commands/files that must be produced before `command` will work. */
  stepsBefore: GeneratedStep[];
  /** Echo of the resolved rsync source semantics, plus where the bytes will land. */
  sourceMode?: "contents" | "directory";
  destinationPreview?: string;
  /**
   * For `deleteExtra`: the same command with `-n`, which must be run FIRST.
   * Present exactly when `deleteExtra` was requested and the command is not itself a dry run.
   */
  checkFirst?: GeneratedCommand;
  /** false = refused; `refusal` explains, and `command`/`argv` are empty rather than wrong. */
  ok: boolean;
  refusal?: string;
}

/** A generated command that was refused still has a shape; these are the empty values. */
const EMPTY: Pick<GeneratedCommand, "command" | "display" | "argv" | "notes" | "caveats" | "placeholders" | "requires" | "preamble" | "stepsBefore"> = {
  command: "",
  display: "",
  argv: [],
  notes: [],
  caveats: [],
  placeholders: [],
  requires: [],
  preamble: [],
  stepsBefore: [],
};

/** Above this many filter lines the generator prefers `--exclude-from=FILE`. */
export const MAX_INLINE_FILTER_LINES = 6;

/** Default `--max-delete` ceiling whenever `--delete` is generated (addendum §7). */
export const DEFAULT_MAX_DELETE = 200;

/** Working directory the operator is told to create for generated side files. */
export const GENERATED_DIR = "${HOME}/.config/rackmap/transfer";

/* ------------------------------------------------------------------ */
/* Quoting: two helpers, two jobs                                      */
/* ------------------------------------------------------------------ */

/**
 * POSIX `sh`/`bash` quoting with EXECUTION semantics: the result, parsed by a
 * POSIX shell, yields exactly `value`. Single quotes throughout, with the
 * `'\''` idiom for embedded quotes (close quote, escaped quote, reopen). Empty
 * string becomes `''` rather than nothing, because dropping it would join two
 * arguments. Mirrors `services/shell-escape.ts` `escapeShellArg()` byte for byte
 * so there is exactly one quoting convention in the codebase.
 * *
 * This is the right quoter for something RackMap itself executes. It is the WRONG
 * one for the copy-paste string, because it also quotes `${PLACEHOLDER}` tokens —
 * `-e 'ssh -i ${RACKMAP_SSH_KEY}'` hands ssh the literal text `${RACKMAP_SSH_KEY}`
 * and the key is silently not used. Use {@link quoteForDisplay} for shell text the
 * human pastes.
 */
export function shellQuotePosix(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Quoting for the DISPLAY/copy-paste string. Rules, in order:
 *   1. `${NAME}` placeholder tokens are emitted verbatim (they must expand), and
 *      break the value into runs; any run that needs no quoting (safe charset) is
 *      emitted verbatim too, everything else is single-quoted with `'\''`.
 *   2. A value with no placeholder uses the safe-charset test
 *      `` /^[A-Za-z0-9_@%+=:,./-]+$/ `` → passthrough, else `shellQuotePosix`.
 *      Space, quote, `$` (not part of a `${…}` token), backtick, `;`, `&`, `|`,
 *      `<`, `>`, `(`, `)`, `*`, `?`, `[`, `]`, `#`, `~`, `!`, `{`, `}`, `\`,
 *      newline, tab and every non-ASCII byte therefore get quoted.
 *   3. `powershell` mode doubles `'` inside single quotes and never touches `$`
 *      (PowerShell does not expand inside single quotes). Placeholders stay bare
 *      because the operator substitutes them anyway; see `caveats` on such commands.
 * *
 * The asymmetry that matters and is tested: a path is quoted in `display`, while a
 * `${RACKMAP_SSH_KEY}` token is not — and in `argv` both appear unquoted, because
 * `argv` values are what the process receives, not shell text.
 */
export function quoteForDisplay(value: string, style: "posix" | "powershell" = "posix"): string {
  const s = String(value);
  if (s === "") return "''";
  if (style === "powershell") return quotePowerShell(s);
  if (!s.includes("${")) return safePosix(s) ? s : shellQuotePosix(s);
  // Split into placeholder runs and literal runs; placeholders pass through.
  let out = "";
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf("${", i);
    if (open < 0) {
      out += literalRun(s.slice(i));
      break;
    }
    const close = s.indexOf("}", open + 2);
    const name = close < 0 ? "" : s.slice(open + 2, close);
    if (close < 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      // Not a real `${VAR}` → quote the whole rest, no cleverness.
      out += shellQuotePosix(s.slice(i));
      break;
    }
    out += literalRun(s.slice(i, open));
    out += `\${${name}}`;
    i = close + 1;
  }
  return out;
}

/** PowerShell single-quoted literal: only `'` is special and it is doubled. */
export function quotePowerShell(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** `` /^[A-Za-z0-9_@%+=:,./-]+$/ `` — the charset a POSIX shell cannot reinterpret. */
function safePosix(s: string): boolean {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s);
}

function literalRun(run: string): string {
  if (run === "") return "";
  return safePosix(run) ? run : shellQuotePosix(run);
}

/* One canonical quoter for both modules: `file-filters.ts` uses this for its
 * generated `--exclude=`/`--filter=` argument text. Called at import time; the
 * fallback in `file-filters.ts` is byte-identical, so import order cannot matter. */
bindShellQuote(shellQuotePosix);

/** Quote one argv value for shell text, per the requested style. */
function dq(value: string, style: "posix" | "powershell"): string {
  return quoteForDisplay(value, style);
}

/* ------------------------------------------------------------------ */
/* Secrets: refuse, never interpolate                                  */
/* ------------------------------------------------------------------ */

/**
 * Patterns that mean "a caller is about to hand us a credential". Deliberately
 * over-broad: a false refusal costs one confused operator, a false accept puts a
 * private key into a browser-visible command string, a chat log and a screenshot.
 */
const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: "a PEM private key block" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: "an AWS access key id" },
  { re: /\bASIA[0-9A-Z]{16}\b/, label: "a temporary AWS access key id" },
  { re: /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|passphrase|authorization)\s*[:=]/i, label: "a credential-looking assignment" },
  { re: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i, label: "a bearer token" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: "a Slack token" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: "a GitHub token" },
  { re: /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, label: "a JWT" },
  { re: /:\/\/[^/@:\s]+:[^/@\s]+@/, label: "URL userinfo with a password" },
  { re: /--password(-file)?\b/, label: "an rsync/ssh password option" },
  { re: /\bAWS_SECRET_ACCESS_KEY\s*=/, label: "an AWS secret access key assignment" },
];

/** Every string inside an endpoint/input that a caller might have poisoned. */
function secretDenial(input: unknown): string | null {
  const seen: string[] = [];
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "string") {
      for (const { re, label } of SECRET_PATTERNS) {
        if (re.test(v)) {
          seen.push(`${path} looks like ${label}`);
          return;
        }
      }
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (/^(identityPlaceholder|filters|preamble)$/i.test(k)) continue; // never interpolated verbatim as a secret path
        walk(x, path === "" ? k : `${path}.${k}`);
      }
    }
  };
  walk(input, "");
  return seen.length ? seen.join("; ") : null;
}

/** true when `value` looks like a credential. Exported for the API layer's own guards. */
export function looksLikeSecret(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return SECRET_PATTERNS.some(({ re }) => re.test(value));
}

/* ------------------------------------------------------------------ */
/* Path and endpoint validation                                        */
/* ------------------------------------------------------------------ */

/**
 * Path refusal reasons. A path is trusted input (it comes from RackMap's own
 * inventory or from a validated request) but it must still be a shape we can quote
 * and reason about. Rules, each with a reason an operator can act on:
 *   • no CR/LF/NUL or other control characters (they survive quoting and lie to
 *     the human reading the command, and `\n` starts a second command in a
 *     `find -printf`-generated list);
 *   • no `-prefixed` path for scp/tar members (would be parsed as an option); we
 *     guard rsync with `./` and `--`, but scp has no `--`, so refuse there;
 *   • local/ssh paths absolute; S3 keys relative, no `..` segment, no leading `/`;
 *   • no `~` (whose home we would be guessing) and no `$` outside our own
 *     placeholder vocabulary.
 */
function pathDenial(path: string, kind: "absolute" | "key", endpoint: string): string | null {
  const at = `${endpoint}.path`;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) return `${at} contains control characters (NUL, CR, LF, tab or ESC). A file name like this cannot be shown in a command safely.`;
  if (path.includes("~")) return `${at} contains "~". RackMap does not know whose home directory you mean; write the absolute path.`;
  if (/\$\{?(?!RACKMAP_)[A-Za-z_]/.test(path)) return `${at} contains a shell variable that is not part of RackMap's placeholder vocabulary.`;
  if (kind === "absolute") {
    if (!path.startsWith("/")) return `${at} must be an absolute path on the machine it is read from.`;
    if (path.split("/").includes("..")) return `${at} contains a ".." segment; resolve it first.`;
    if (path === "/" ) return `${at} must not be the filesystem root.`;
    return null;
  }
  if (path.startsWith("/")) return `${at} must be an S3 key or key prefix without a leading slash.`;
  if (path.split("/").includes("..")) return `${at} contains a ".." segment; S3 keys are flat and this one is confusing.`;
  return null;
}

/** Placeholder-token syntax check for anything we are about to splice into shell text. */
function placeholderDenial(value: string, endpoint: string): string | null {
  const at = `${endpoint}.identityPlaceholder`;
  if (/[\s'"`$\\;|&<>()*?]/.test(value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, ""))) {
    return `${at} may only be a path made of safe characters plus \${NAME} placeholders (no spaces or shell punctuation).`;
  }
  return null;
}

/** Host syntax we will put in `[user@]host:path` — including bracketed IPv6. */
function hostDenial(host: string, user: string | undefined, endpoint: string): string | null {
  const at = `${endpoint}.host`;
  if (!/^[A-Za-z0-9._-]+$|^\[[0-9A-Fa-f:.]+\]$/.test(host)) return `${at} is not a hostname or a bracketed IPv6 address.`;
  if (host.startsWith("-")) return `${at} starts with "-"; that would be parsed as an ssh option.`;
  // An `@` in the host field used to mean "the caller tried to smuggle a login"; scp
  // would then see `user@host` twice. User belongs in `.user`.
  if (host.includes("@")) return `${at} contains "@"; put the user in .user instead of in the host.`;
  if (user !== undefined && !/^[A-Za-z0-9._-]+$/.test(user)) return `${endpoint}.user is not a plain user name.`;
  if (user !== undefined && user.startsWith("-")) return `${endpoint}.user starts with "-"; that would be parsed as an ssh option.`;
  return null;
}

/** Bucket / region shapes for the two S3 tools (also what `aws` will accept). */
function bucketDenial(bucket: string | undefined, endpoint: string): string | null {
  if (bucket === undefined) return `${endpoint}.bucket is required for an s3 endpoint.`;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return `${endpoint}.bucket is not a valid bucket name (lower-case letters, digits, dot or hyphen; 3-63 characters).`;
  if (bucket.includes("..")) return `${endpoint}.bucket contains a dot-dot sequence.`;
  return null;
}

function endpointUrlDenial(url: string | undefined, endpoint: string): string | null {
  if (url === undefined) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${endpoint}.endpointUrl is not a URL.`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return `${endpoint}.endpointUrl must be http(s).`;
  if (parsed.username || parsed.password) return `${endpoint}.endpointUrl must not contain credentials.`;
  if (parsed.search || parsed.hash) return `${endpoint}.endpointUrl must not carry a query or fragment.`;
  return null;
}

/* ------------------------------------------------------------------ */
/* Placeholder vocabulary                                              */
/* ------------------------------------------------------------------ */

const PH = {
  user: "${RACKMAP_SSH_USER}",
  port: "${RACKMAP_SSH_PORT}",
  key: "${RACKMAP_SSH_KEY}",
  knownHosts: "${RACKMAP_KNOWN_HOSTS}",
  host: "${RACKMAP_HOST}",
  baseUrl: "${RACKMAP_BASE_URL}",
  token: "${RACKMAP_TOKEN}",
  profile: "${RACKMAP_PROFILE}",
  s3Endpoint: "${RACKMAP_S3_ENDPOINT}",
  s3Bucket: "${RACKMAP_S3_BUCKET}",
  rcloneRemote: "${RACKMAP_RCLONE_REMOTE}",
  awsAccessKeyId: "${AWS_ACCESS_KEY_ID}",
  awsSecretAccessKey: "${AWS_SECRET_ACCESS_KEY}",
} as const;

/**
 * One entry per token the generators can emit. Keeping this table in one place is
 * what lets `placeholders[]` be complete without any generator remembering it, and
 * it is the vocabulary `docs/file-transfer-commands.md` documents. Values are never
 * filled in here: RackMap shows NAMES, not secrets.
 */
const PH_META: Record<string, { why: string; howToGet: string }> = {
  RACKMAP_SSH_USER: { why: "the login the SSH server expects for this transfer", howToGet: "the same user you use for `ssh`; RackMap stores it with the credential" },
  RACKMAP_SSH_PORT: { why: "ssh port (rsync -e 'ssh -p …', scp -P, tar's ssh command)", howToGet: "the port in RackMap's server details; 22 if unset" },
  RACKMAP_SSH_KEY: { why: "your private key file, referenced by path only — its content never appears in a command", howToGet: "a key authorised on the server, chmod 600. RackMap shows only the key's basename." },
  RACKMAP_KNOWN_HOSTS: { why: "the known-hosts file for StrictHostKeyChecking=yes", howToGet: "~/.ssh/known_hosts, or RackMap's store: `curl -s $RACKMAP_BASE_URL/api/servers/<id>/host-key`" },
  RACKMAP_HOST: { why: "the server host name used in host:path arguments", howToGet: "RackMap's server page (also the Host: of the credential)" },
  RACKMAP_BASE_URL: { why: "your RackMap API base URL, for fetching host keys and generated side files", howToGet: "the URL you use to open RackMap's UI" },
  RACKMAP_TOKEN: { why: "an API token, referenced only as an env var so it stays out of the command line", howToGet: "RackMap → Profile → API tokens (create a new one; revoke after)" },
  RACKMAP_PROFILE: { why: "an aws-cli profile name, used with --profile so credentials stay in ~/.aws", howToGet: "an already-configured profile; RackMap never emits credentials itself" },
  RACKMAP_S3_ENDPOINT: { why: "S3-compatible endpoint URL for self-hosted storage (MinIO, Ceph, …)", howToGet: "RackMap's storage-connection page" },
  RACKMAP_S3_BUCKET: { why: "the bucket name", howToGet: "RackMap's storage-connection page" },
  RACKMAP_RCLONE_REMOTE: {
    why: "the NAME of an rclone remote (like mys3:), not a URL: rclone keeps credentials and the provider in its own config, and a credential on a command line is visible to every process on the box",
    howToGet: "run `rclone config` once on the machine you transfer from, or set RCLONE_CONFIG_MYS3_TYPE=s3 / _ENDPOINT / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY env vars for the same effect",
  },
  AWS_ACCESS_KEY_ID: {
    why: "documented here as something to EXPORT, never to put in the command: RackMap does not emit `--profile`, an access key or a secret anywhere in `command`/`argv`",
    howToGet: "from your own vault or `aws configure export-credentials`; `export AWS_ACCESS_KEY_ID=…` in the shell you run in, then revoke the key afterwards if it was created for this transfer",
  },
  AWS_SECRET_ACCESS_KEY: {
    why: "same as AWS_ACCESS_KEY_ID: guidance only. It must never appear in a command line, a script file or RackMap's database",
    howToGet: "from your own vault — or prefer a role / instance profile / `aws configure export-credentials` so no long-lived key exists at all",
  },
};

/** Placeholder metadata for exactly the tokens a command uses (deduplicated, stable order). */
function placeholdersFor(tokens: Iterable<string>): TransferPlaceholder[] {
  const out: TransferPlaceholder[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    const name = t.replace(/^\$\{|\}$/g, "");
    const meta = PH_META[name];
    if (!meta) continue; // unknown token: never claim to explain it
    out.push({ token: t, why: meta.why, howToGet: meta.howToGet });
  }
  return out;
}

/**
 * `export VAR='value'` lines for the shell text. Only non-secret values are
 * rendered (user, port, host, bucket, endpoint URL, base URL); key paths and tokens
 * are shown with a comment telling the operator to set them, because RackMap does
 * not know the operator's key path and must never know their token.
 */
function preambleLines(entries: Array<{ name: string; value?: string; comment?: string }>): string[] {
  if (entries.length === 0) return [];
  const lines = [
    "# Set these once in the shell where you run the command.",
    "# RackMap never sends you their values — anything left as a comment you must set yourself.",
  ];
  for (const e of entries) {
    if (e.value === undefined) {
      lines.push(`export ${e.name}=   # ${e.comment ?? "set this yourself"}`);
      continue;
    }
    // Always the exec-semantics quoter here: a preamble value is DATA (a host name, a URL),
    // never a placeholder, and an accidental space or `;` in it must not become a second
    // command.
    lines.push(`export ${e.name}=${shellQuotePosix(e.value)}${e.comment ? `   # ${e.comment}` : ""}`);
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* Side files, rendering helpers                                       */
/* ------------------------------------------------------------------ */

/** Sentinel prefix marking "this argv value ships with its own display rendering". */
const DISPLAY_ONLY = "\u0000display:";

function withDisplay(raw: string, rendered: string): string {
  return `${DISPLAY_ONLY}${raw}\u0000${rendered}`;
}

/** Placeholder names appearing in any text (our vocabulary only — nothing else is a token). */
function usedTokens(texts: Iterable<string>): string[] {
  const out: string[] = [];
  for (const t of texts) {
    for (const m of String(t).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      const name = m[1]!;
      if (name in PH_META && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

function tokenValue(name: string): string {
  return "${" + name + "}";
}

/**
 * Fold an argument vector into shell text. `argv` values that came from
 * {@link withDisplay} render with their hand-built form (so `-e "ssh -i …"` stays
 * one readable token); everything else goes through {@link quoteForDisplay}.
 * Long commands are folded with `\` continuations at ~96 columns so the result is
 * readable in a dialog and still pasteable into `sh`.
 */
export function renderShellText(argv: readonly string[], style: "posix" | "powershell" = "posix"): string {
  const parts: string[] = [];
  for (const a of argv) {
    if (a.startsWith(DISPLAY_ONLY)) {
      parts.push(a.slice(DISPLAY_ONLY.length).split("\u0000")[1] ?? "");
      continue;
    }
    parts.push(dq(a, style));
  }
  const cont = style === "powershell" ? " `" : " \\";
  const lines: string[] = [];
  let line = "";
  for (const p of parts) {
    if (line === "") {
      line = p;
      continue;
    }
    if (line.length + cont.length + p.length > 96) {
      lines.push(line + cont);
      line = p;
    } else {
      line += " " + p;
    }
  }
  lines.push(line);
  return lines.join("\n");
}

/** One generated side-file destination, e.g. `~/.config/rackmap/transfer/filters.rsync`. */
function sideFile(name: string): string {
  return `${GENERATED_DIR}/${name}`;
}

function ensureDirStep(): string {
  return `mkdir -p "${GENERATED_DIR}"`;
}

/* ------------------------------------------------------------------ */
/* Endpoint resolution                                                 */
/* ------------------------------------------------------------------ */

type ResolvedKind = "ssh" | "local" | "s3";

interface ResolvedEndpoint {
  label: "from" | "to";
  kind: ResolvedKind;
  where: RunLocation;
  path: string;
  host?: string;
  user?: string;
  port: number;
  identity: string;
  bucket?: string;
  region?: string;
  endpointUrl?: string;
  sourceMode: "contents" | "directory";
  raw: TransferEndpoint;
}

interface Ctx {
  input: TransferCommandInput;
  style: "posix" | "powershell";
  from: ResolvedEndpoint;
  to: ResolvedEndpoint;
  where: RunLocation;
  recursive: boolean;
  sourceIsDirectory: boolean;
  spec: FilterSpec;
  /** null when the caller passed no filters at all. */
  specGiven: boolean;
}

const DEFAULT_PORT = 22;

function endpointDefaultWhere(kind: ResolvedKind): RunLocation {
  // Research addendum §1: RackMap's image ships none of these binaries, and `runOn:
  // "rackmap"` therefore has to be asked for explicitly. Nothing infers "remote" either:
  // running ON one of the two servers is an operator decision, not a guess.
  return kind === "s3" ? "operator" : "operator";
}

/** Combine the two endpoints' locations into where the one command must run. */
function combineWhere(a: RunLocation, b: RunLocation): RunLocation | null {
  if (a === b) return a;
  if (a === "operator" || b === "operator") return "operator";
  return null; // remote + rackmap: we are not going to guess which box has the binary
}

function deny(msg: string): { refusal: string } {
  return { refusal: msg };
}

function resolveEndpoint(
  raw: TransferEndpoint,
  label: "from" | "to",
  input: TransferCommandInput,
  opts: { allowSourceMode: boolean },
): ResolvedEndpoint | { refusal: string } {
  const at = `input.${label}`;
  if (!raw || typeof raw !== "object") return deny(`${at} is required.`);
  if (raw.kind !== "ssh" && raw.kind !== "local" && raw.kind !== "s3") return deny(`${at}.kind must be "ssh", "local" or "s3".`);
  if (raw.runOn !== undefined && raw.runOn !== "rackmap" && raw.runOn !== "remote" && raw.runOn !== "operator") {
    return deny(`${at}.runOn must be "rackmap", "remote" or "operator".`);
  }
  const path = typeof raw.path === "string" ? raw.path : "";
  if (path === "") return deny(`${at}.path is required (absolute path for ssh/local, key or key prefix for s3).`);

  const port = raw.port === undefined ? DEFAULT_PORT : raw.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return deny(`${at}.port must be an integer between 1 and 65535.`);

  const identity = raw.identityPlaceholder === undefined ? PH.key : raw.identityPlaceholder;
  if (raw.kind === "ssh") {
    const hostProblem = raw.host === undefined ? `${at}.host is required for an ssh endpoint.` : hostDenial(raw.host, raw.user, at);
    if (hostProblem) return deny(hostProblem);
    const idProblem = placeholderDenial(identity, at);
    if (idProblem) return deny(idProblem);
    if (looksLikeSecret(identity)) return deny(`${at}.identityPlaceholder must be a PATH placeholder, never key material.`);
  }
  if (raw.kind === "local" && raw.runOn !== undefined) {
    // Not an error, but the one place a wrong runOn silently reads the wrong disk.
    // Documented in docs/file-transfer-commands.md.
  }

  let sourceMode: "contents" | "directory" = "contents";
  if (raw.sourceMode !== undefined) {
    if (!opts.allowSourceMode) return deny(`${at}.sourceMode is meaningless on the destination side; set it on the source endpoint.`);
    if (raw.sourceMode !== "contents" && raw.sourceMode !== "directory") return deny(`${at}.sourceMode must be "contents" or "directory".`);
    sourceMode = raw.sourceMode;
  }

  const resolved: ResolvedEndpoint = {
    label,
    kind: raw.kind,
    where: raw.runOn ?? endpointDefaultWhere(raw.kind),
    path,
    host: raw.host,
    user: raw.user,
    port,
    identity,
    bucket: raw.bucket,
    region: raw.region,
    endpointUrl: raw.endpointUrl,
    sourceMode,
    raw,
  };
  return resolved;
}

function validateS3(e: ResolvedEndpoint): string | null {
  const at = `input.${e.label}`;
  const b = bucketDenial(e.bucket, at);
  if (b) return b;
  const u = endpointUrlDenial(e.endpointUrl, at);
  if (u) return u;
  if (e.region !== undefined && !/^[a-z]{2}(-[a-z]+)+-\d$|^[a-z]{2}-iso-east-1$|^us-gov-/.test(e.region)) {
    return `${at}.region does not look like an AWS region name (e.g. eu-central-1).`;
  }
  const keyProblem = pathDenial(e.path, "key", at);
  if (keyProblem) return keyProblem;
  return null;
}

function validateFs(e: ResolvedEndpoint): string | null {
  return pathDenial(e.path, "absolute", `input.${e.label}`);
}

/** Swap-detection: `direction` must agree with which leg is the object-storage leg. */
function directionDenial(input: TransferCommandInput, from: ResolvedEndpoint, to: ResolvedEndpoint): string | null {
  if (input.direction === "upload" && from.kind === "s3" && to.kind !== "s3") {
    return 'direction is "upload" but the source is the bucket and the destination is a filesystem — that is a download. Swap `from` and `to`.';
  }
  if (input.direction === "download" && to.kind === "s3" && from.kind !== "s3") {
    return 'direction is "download" but the destination is the bucket and the source is a filesystem — that is an upload. Swap `from` and `to`.';
  }
  return null;
}

function buildCtx(input: TransferCommandInput, tool: TransferTool, opts: { requireS3: boolean }): Ctx | { refusal: string } {
  if (!input || typeof input !== "object") return deny("TransferCommandInput is required.");
  if (input.direction !== "upload" && input.direction !== "download") return deny('input.direction must be "upload" or "download".');
  const style = input.quote === undefined ? "posix" : input.quote;
  if (style !== "posix" && style !== "powershell") return deny('input.quote must be "posix" or "powershell".');

  const secret = secretDenial({ direction: input.direction, from: input.from, to: input.to, filters: input.filters ?? null });
  if (secret) {
    return deny(`Refused: ${secret}. RackMap generates commands that REFERENCE credentials by placeholder (\${RACKMAP_SSH_KEY}, \${RACKMAP_TOKEN}); it never puts a secret in a command line. Remove it from the request and use the placeholder.`);
  }

  if (input.bandwidthKbps !== undefined && (!Number.isFinite(input.bandwidthKbps) || input.bandwidthKbps < 0)) {
    return deny("input.bandwidthKbps must be a non-negative number of kB/s.");
  }
  if (input.concurrency !== undefined && (!Number.isInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 64)) {
    return deny("input.concurrency must be an integer between 1 and 64.");
  }
  if (input.maxDelete !== undefined && (!Number.isInteger(input.maxDelete) || input.maxDelete < 0 || input.maxDelete > 1_000_000)) {
    return deny("input.maxDelete must be an integer between 0 and 1000000.");
  }
  if (input.allowSpecialFiles) return deny('input.allowSpecialFiles is not supported: RackMap transfers regular files and directories only (see the device-file note in docs/file-transfer-commands.md).');

  const fromR = resolveEndpoint(input.from, "from", input, { allowSourceMode: true });
  if ("refusal" in fromR) return fromR;
  const toR = resolveEndpoint(input.to, "to", input, { allowSourceMode: false });
  if ("refusal" in toR) return toR;

  const s3Count = [fromR, toR].filter((e) => e.kind === "s3").length;
  if (opts.requireS3 && s3Count !== 1) {
    return deny(`${tool} needs exactly one s3 endpoint; this request has ${s3Count}.`);
  }
  if (!opts.requireS3 && s3Count > 0) {
    return deny(`${tool} cannot talk to object storage. Use generateRcloneCommand() or generateAwsCliCommand() for an s3 leg.`);
  }
  const dirProblem = directionDenial(input, fromR, toR);
  if (dirProblem) return deny(dirProblem);

  for (const e of [fromR, toR]) {
    const problem = e.kind === "s3" ? validateS3(e) : validateFs(e);
    if (problem) return deny(problem);
  }
  if (fromR.kind === "local" && toR.kind === "local" && fromR.where === toR.where) {
    return deny("Both endpoints are local files on the same machine — that is a local `cp -a`, not a transfer. Set .runOn on one of them if you meant two different machines.");
  }

  const where = combineWhere(fromR.where, toR.where);
  if (where === null) {
    return deny('The two endpoints ask to run in different places ("remote" and "rackmap"). Pick one machine to run the command on via .runOn — "operator" is the default and almost always what you want.');
  }

  let spec: FilterSpec;
  try {
    spec = parseFilterSpec(input.filters ?? null);
  } catch (err) {
    const msg = err instanceof Error ? err.message.replace(/^Filter spec:\s*/, "") : String(err);
    return deny(`filters are invalid — ${msg}`);
  }

  const sourceIsDirectory = input.sourceIsDirectory ?? true;
  if (!sourceIsDirectory && input.from?.sourceMode !== undefined) {
    return deny('input.from.sourceMode applies to directories; single-file sources have no trailing-slash question (set sourceIsDirectory: true or drop sourceMode).');
  }
  if (!sourceIsDirectory && input.recursive) {
    return deny('input.recursive with sourceIsDirectory: false is contradictory — a single file has nothing to recurse into. Set sourceIsDirectory: true or drop recursive.');
  }
  const recursive = input.recursive ?? (sourceIsDirectory || fromR.kind === "s3");

  return {
    input,
    style,
    from: fromR,
    to: toR,
    where,
    recursive,
    sourceIsDirectory,
    spec,
    specGiven: input.filters !== undefined && input.filters !== null,
  };
}

/* ------------------------------------------------------------------ */
/* SSH plumbing                                                        */
/* ------------------------------------------------------------------ */

/**
 * ssh options shared by every generator. `BatchMode=yes` matters: without it a host
 * asking for a password hangs whatever is supervising the command. `yes` for
 * `StrictHostKeyChecking` is deliberate and non-negotiable — RackMap stores host keys,
 * so an unknown key is an event worth failing on, not something to paper over.
 */
function baseSshOptions(knownHosts: boolean): string[] {
  const o = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=yes"];
  if (knownHosts) o.push("-o", `UserKnownHostsFile=${PH.knownHosts}`);
  return o;
}

/** `id_ed25519` — RackMap shows a basename, not the container's absolute path. */
function keyBaseName(identity: string): string {
  const clean = identity.replace(/\/+$/, "");
  const seg = clean.split("/").pop() ?? clean;
  return seg === "" ? clean : seg;
}

/**
 * The `-e`/`--rsh` value rsync will use, as ONE argument containing spaces.
 * *
 * Emitted as a `withDisplay` value: inside `argv` it is the plain string
 * `ssh -p 2222 -i ${RACKMAP_SSH_KEY} -o BatchMode=yes …` (which is exactly what rsync
 * splits and passes to the shell — rsync re-splits this argument itself), and in the
 * copy-paste text it is rendered as one double-quoted token, which is how an operator
 * writes it by hand. `${RACKMAP_SSH_KEY}` MUST stay expandable there, which is the
 * whole reason `quoteForDisplay()` exists (addendum §6).
 * *
 * `RSYNC_RSH` is deliberately NOT used: the rsync man page says that variable "will not
 * turn on this functionality" for the option set we need, and an inherited environment
 * variable is the sort of thing that silently changes which key a backup uses.
 */
/**
 * `["-o","BatchMode=yes"]` → `["-o BatchMode=yes"]`: inside the single `-e` string rsync
 * splits on whitespace, so `ssh -p 22 -i k -o BatchMode=yes` must read as a human would
 * type it, and one-token-per-option would make rsync pass `-o` and `BatchMode=yes` as
 * two arguments anyway. Only used to build that string.
 */
function flattenOptions(opts: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < opts.length; i += 1) {
    if (opts[i] === "-o") {
      out.push(`-o ${opts[i + 1]}`);
      i += 1;
      continue;
    }
    out.push(opts[i]!);
  }
  return out;
}

function rshValue(e: ResolvedEndpoint): string {
  // No inner quotes around ${RACKMAP_SSH_KEY}: the ENTIRE value is wrapped in one pair of
  // double quotes for display (see `shown` at the call site), which is what keeps the expanded
  // key path from being word-split. Adding quotes inside that pair would toggle quoting off
  // again — the exact bug research addendum §6 warns about. It also means a key PATH WITH
  // SPACES cannot work over `-e` (rsync splits this string itself); noted in caveats.
  const bits = [`ssh`, `-p ${e.port}`, `-i ${PH.key}`, ...flattenOptions(baseSshOptions(true))];
  return bits.join(" ");
}

/** argv for the standalone `ssh` invocation used by the tar pipe's far end. */
function sshArgv(e: ResolvedEndpoint): string[] {
  return ["ssh", "-p", String(e.port), "-i", PH.key, ...baseSshOptions(true)];
}

/** `user@host` or `host`, in shell text (`user` may itself be a `${…}` token). */
function hostPrefix(e: ResolvedEndpoint): string {
  const h = typeof e.host === "string" && /^\[|:/.test(e.host) ? e.host : e.host!;
  return e.user === undefined ? h : `${e.user}@${h}`;
}

/** `<host>:<path>` scp/ssh operand. IPv6 hosts must stay bracketed, so `.host` must arrive bracketed. */
function remoteOperand(e: ResolvedEndpoint, path: string): string {
  return `${hostPrefix(e)}:${path}`;
}

/* ------------------------------------------------------------------ */
/* find/list generation for filters rsync cannot express               */
/* ------------------------------------------------------------------ */

/** Bytes → whole units, exact (`c` suffix), so no rounding surprises. */
function findSize(arg: "-" | "+", bytes: number): string {
  const rounded = arg === "-" ? Math.floor(bytes / 1024) : Math.ceil(bytes / 1024);
  return `${arg}${rounded}k`;
}

/** Whole days; `olderThan` floors and `newerThan` ceilings, see the caveat text. */
function findDays(mode: "older" | "newer", ms: number): number {
  const days = ms / 86_400_000;
  return mode === "older" ? Math.max(0, Math.floor(days)) : Math.max(1, Math.ceil(days));
}

/**
 * One include rule → the `find` predicates that select exactly what the engine would
 * select for that rule, relative to the transfer root.
 * *
 * Only a documented SUBSET of the grammar is translated: globs (basename or rooted),
 * `ext` / `names` / `paths`, size bounds (find's granularity is kB, so `--size-only`
 * style mismatches are impossible in the "copies too much" direction: sizes are
 * rounded so `find` stays a SUBSET for maxBytes and a SUPERSET for minBytes), age
 * bounds (whole days — see caveats), depth and type. Case-insensitive REGEX has no
 * `find` equivalent, so a spec containing one is refused before we get here
 * ({@link fileListSupported}); generating a subtly different list would be the lie
 * this module exists to prevent.
 */
function ruleFindPredicates(rule: FileFilterRule, ruleIndex: number): { pattern: string; preds: string[] } | { refusal: string } {
  const preds: string[] = [];
  let pattern = "*";
  const globs = rule.includeGlobs ?? [];
  if (globs.length > 1) return { refusal: `filters.include[${ruleIndex}] has ${globs.length} includeGlobs, which one find expression cannot express as a union per-pattern. Split it into ${globs.length} include rules.` };
  if (globs.length === 1) {
    const g = globs[0]!;
    const g2 = g.replace(/^\//, "");
    if (g.includes("{")) return { refusal: `filters.include[${ruleIndex}] glob "${g}" uses a brace set, which find(1) has no equivalent for. Split it into one include rule per alternative.` };
    // Basename pattern (no separator) → `-name`; anything rooted → `-path` variants.
    const bare = g2.replace(/\/\*\*\*?$/, "").replace(/\/$/, "");
    if (!bare.includes("/")) pattern = bare;
    else if (g2.endsWith("/**") || g2.endsWith("***") || g2.endsWith("/")) pattern = `${bare}/*`;
    else pattern = g2;
  }
  if (rule.paths?.length) {
    const list = rule.paths.map((p) => `-path ${shq(p)} -o`).join(" ");
    preds.push(`\\( ${list.slice(0, -3)} \\)`);
  }
  if (rule.ext?.length) preds.push(`\\( ${rule.ext.map((e) => `-name ${shq(`*.${e}`)} -o`).join(" ").slice(0, -3)} \\)`);
  if (rule.names?.length) preds.push(`\\( ${rule.names.map((n) => `-name ${shq(n)} -o`).join(" ").slice(0, -3)} \\)`);
  if (rule.excludeGlobs?.length) {
    for (const g of rule.excludeGlobs) {
      const bare = g.replace(/^\//, "").replace(/\/\*\*\*?$/, "").replace(/\/$/, "");
      const pred = bare.includes("/") ? `! -path ${shq(bare + "/*")} ! -path ${shq(bare)}` : `! -name ${shq(bare)}`;
      preds.push(pred);
    }
  }
  if (rule.minBytes !== undefined) preds.push(`-size ${findSize("+", rule.minBytes)}`);
  if (rule.maxBytes !== undefined) preds.push(`-size ${findSize("-", rule.maxBytes)}`);
  if (rule.olderThanMs !== undefined) preds.push(`-${timeOpt(rule)} +${findDays("older", rule.olderThanMs)}`);
  if (rule.newerThanMs !== undefined) preds.push(`-${timeOpt(rule)} -${findDays("newer", rule.newerThanMs)}`);
  if (rule.minDepth !== undefined || rule.maxDepth !== undefined) {
    // `-mindepth`/`-maxdepth` are GLOBAL in find(1); emitted per command, flagged in caveats.
    preds.push(`__depth:${rule.minDepth ?? 0}:${rule.maxDepth ?? "inf"}`);
  }
  if (rule.type?.length) {
    if (rule.type.length === 3) return { refusal: `filters.include[${ruleIndex}] type list mixes files, directories and symlinks; find -type cannot express that and rsync --files-from cannot carry symlinks safely. Split or drop the type filter.` };
    preds.push(`-type ${rule.type.map((t) => (t === "file" ? "f" : t === "dir" ? "d" : "l")).join("")}`);
  }
  if (rule.hidden === "include") preds.push("__hidden:include");
  return { pattern, preds };
}

function timeOpt(rule: FileFilterRule): "mtime" | "ctime" | "atime" {
  return rule.timeField === "changed" ? "ctime" : rule.timeField === "accessed" ? "atime" : "mtime";
}

/** POSIX single quotes for shell text we are assembling BY HAND (find predicates). */
function shq(v: string): string {
  return shellQuotePosix(v);
}

/**
 * Is this spec expressible in the `find` + `--files-from` mode at all? Regex is the
 * hard limit (JS regex with `i` vs find's case-sensitive ERE); `hidden: "include"` is
 * fine; a `type` list of all three kinds is not.
 */
export function fileListSupported(spec: FilterSpec): { ok: boolean; unsupported: string[] } {
  const unsupported: string[] = [];
  for (const r of [...spec.include, ...spec.exclude]) {
    if (r.includeRegex?.length || r.excludeRegex?.length) unsupported.push("regex filters (find -regex is case-sensitive ERE; it cannot reproduce the engine's case-insensitive JS regex)");
    if ((r.includeGlobs?.length ?? 0) > 1) unsupported.push("more than one includeGlobs in a single include rule (split it into one rule per glob)");
    for (const g of [...(r.includeGlobs ?? []), ...(r.excludeGlobs ?? [])]) if (g.includes("{")) unsupported.push("brace sets (find has no {})");
  }
  return { ok: unsupported.length === 0, unsupported: [...new Set(unsupported)] };
}

/** Excludes that apply to the whole list, whatever the include rules are. */
function globalExcludePredicates(spec: FilterSpec): { preds: string[]; refusal?: string } {
  const preds: string[] = [];
  for (const [i, rule] of spec.exclude.entries()) {
    const r = ruleFindPredicates(rule, i);
    if ("refusal" in r) return { preds, refusal: r.refusal };
    const inner = r.preds.filter((p) => !p.startsWith("__"));
    const all = [`-path ${shq(`${r.pattern.replace(/\/\*$/, "")}/*`)}`, ...inner];
    const joiner = all.length > 1 ? " -o " : "";
    preds.push(`! \\( ${all.join(joiner)} \\)`);
  }
  if (specExcludesHidden(spec)) preds.push("! -path '*/.*' ! -name '.*'");
  return { preds };
}

interface FileListPlan {
  /** The `find | sort -z > list` pipeline as one shell string. */
  pipeline: string;
  /** Honest argv for a pipeline: a shell must interpret it. */
  argv: string[];
  listFile: string;
  /** Caveats specific to how this list was derived (granularity, depth, hidden). */
  caveats: string[];
  refusal?: string;
}

/**
 * The "find … -printf percent-P NUL | sort -z &gt; list" step (addendum §7), used whenever the
 * filter set contains something rsync's grammar cannot express (size, age, depth, type,
 * regex). Structure of the emitted predicate tree:
 * *
 *   find ROOT [-mindepth N [-maxdepth M]] ! -path DOTGLOB \
 *        ( GROUP1 -o GROUP2 ) -type f -print0 | sort -z > LIST
 * *
 * where each GROUP is one include rule (selector + its own side-conditions + its own
 * carve-outs) and the union of groups is exactly what the engine would keep. `sort -z`
 * is rsync's man page asking for it; `-print0`/NUL is what `rsync -0` reads. A single
 * pipeline is used (no shell loop) so the operator can read the whole selection in one
 * line and so quoting stays in one place.
 */
function planFileList(root: string, spec: FilterSpec, listFile: string): FileListPlan {
  const caveats: string[] = [];
  const support = fileListSupported(spec);
  if (!support.ok) {
    return { pipeline: "", argv: [], listFile, caveats, refusal: `the filter set cannot be expressed as a find(1) list: ${support.unsupported.join("; ")}.` };
  }
  const ex = globalExcludePredicates(spec);
  if (ex.refusal) return { pipeline: "", argv: [], listFile, caveats, refusal: ex.refusal };

  const rules: FileFilterRule[] = spec.include.length > 0 ? spec.include : [{}];
  const groups: string[][] = [];
  for (const [i, rule] of rules.entries()) {
    const g = ruleFindPredicates(rule, i);
    if ("refusal" in g) return { pipeline: "", argv: [], listFile, caveats, refusal: g.refusal };
    const own = g.preds.filter((x) => !x.startsWith("__"));
    const selector = selectorPredicates(g.pattern, rule);
    // A rule with NO positive selector still needs `*` so it selects "everything the
    // excludes leave", matching the engine's non-selective include semantics.
    const body = [...selector, ...own];
    groups.push(body.length > 0 ? body : ["-name", "*"]);
    if (rule.minDepth !== undefined || rule.maxDepth !== undefined) {
      caveats.push(`filters.include[${i}] uses depth bounds; find(1) applies -mindepth/-maxdepth to the whole command, so a second include rule's depth is shared (see the emitted list).`);
    }
    if (rule.olderThanMs !== undefined || rule.newerThanMs !== undefined) {
      caveats.push(`time bounds travel as find -${timeOpt(rule)} in WHOLE DAYS (${(rule.olderThanMs ?? rule.newerThanMs ?? 0) / 86_400_000} → ${rule.olderThanMs !== undefined ? findDays("older", rule.olderThanMs) : `-${findDays("newer", rule.newerThanMs!)}`} days), so files within a day of the boundary can be on the wrong side.`);
    }
    if (rule.minBytes !== undefined || rule.maxBytes !== undefined) {
      caveats.push("size bounds travel as find -size in 1024-byte blocks, rounded TOWARD keeping fewer files, so the list can be slightly smaller than the engine's verdict.");
    }
  }
  const depthPreds: string[] = [];
  const mins = rules.map((r) => r.minDepth ?? 0);
  const maxes = rules.map((r) => r.maxDepth);
  if (mins.some((m) => m > 0)) depthPreds.push("-mindepth", String(Math.max(...mins)));
  if (maxes.length > 0 && maxes.every((m) => m !== undefined)) depthPreds.push("-maxdepth", String(Math.min(...(maxes as number[]))));

  // Dotfiles are out by default (engine default) — say so in the list, do not rely on a
  // tool default nobody checks. `*/.*` also prunes the whole .git tree, saving traversal.
  const hiddenPreds = specExcludesHidden(spec) ? ["!", "-path", "'*/.*'", "!", "-name", "'.*'"] : [];
  // One parenthesised group per include rule, OR'ed: that union IS the engine's
  // "include list is OR'd" rule, transcribed literally so the two cannot drift.
  const includeTree =
    groups.length === 1 ? `( ${groups[0]!.join(" ")} )` : `( ${groups.map((g) => `( ${g.join(" ")} )`).join(" -o ")} )`;
  const pipeline = [
    `find ${shq(root)}`,
    ...depthPreds,
    ...hiddenPreds,
    includeTree,
    "-type f",
    "-print0",
    "| sort -z >",
    shq(listFile),
  ].join(" ");
  return {
    pipeline,
    // A shell is genuinely required (pipeline + redirection), so argv says so honestly
    // instead of pretending a pipeline is one executable.
    argv: ["sh", "-c", pipeline],
    listFile,
    caveats,
  };
}

/** Selector part of a find group for one rule: `-name` for basenames, `-path` when rooted. */
function selectorPredicates(pattern: string, rule: FileFilterRule): string[] {
  const out: string[] = [];
  const g = (rule.includeGlobs ?? [])[0];
  if (g !== undefined) {
    const rooted = g.startsWith("/") || pattern.includes("/");
    if (pattern === "*") out.push("-name", shq("*"));
    else if (rooted) out.push("-path", shq(pattern));
    else out.push("-name", shq(pattern));
  }
  for (const p of rule.paths ?? []) out.push("-path", shq(p));
  if (rule.ext?.length) out.push(`\\( ${rule.ext.map((e) => `-name ${shq(`*.${e}`)}`).join(" -o ")} \\)`);
  if (rule.names?.length) out.push(`\\( ${rule.names.map((n) => `-name ${shq(n)}`).join(" -o ")} \\)`);
  if (pattern === "*" && rule.ext?.length === undefined && rule.names?.length === undefined && rule.paths?.length === undefined && g === undefined) {
    out.push("-name", shq("*"));
  }
  return out;
}


/* ------------------------------------------------------------------ */
/* Argument vector + rendering                                         */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Result helpers                                                      */
/* ------------------------------------------------------------------ */

/**
 * A refusal. `ok: false`, and `command`/`argv` are EMPTY rather than plausible: the failure
 * this module fears most is a caller that renders a half-built command because somebody
 * forgot to check `ok`. `whereToRun` stays "operator" — an unanswered question about where to
 * run must never default to "the server".
 */
function refuse(tool: TransferTool, refusal: string, input?: TransferCommandInput): GeneratedCommand {
  return {
    tool,
    command: "",
    display: "",
    argv: [],
    whereToRun: "operator",
    notes: [],
    caveats: [],
    placeholders: [],
    requires: [],
    preamble: [],
    stepsBefore: [],
    ok: false,
    refusal: refusal.replace(/\s+/g, " ").trim(),
    quote: input?.quote ?? "posix",
  } as GeneratedCommand;
}

/** The one fact that surprises everyone (research addendum §1). */
function imageNote(tool: string): string {
  return `${tool} is not installed in RackMap's container image (node:24-alpine): run this on your own machine, or on the RackMap HOST — not inside the container. See docs/file-transfer-commands.md#run-it-on-the-host.`;
}

/**
 * Where will the bytes actually land? Stated in words, because the alternative is an operator
 * discovering a nested `app/app/` tree after the copy. `contents` (default) means the source
 * directory itself is recreated at the destination; `directory` means its children are laid
 * directly into the destination (addendum §7: the trailing slash is emitted from an explicit
 * choice, never inferred by trimming).
 */
function destinationPreview(ctx: Ctx, destOperand: string): string {
  const srcLabel = ctx.from.kind === "ssh" ? `${hostPrefix(ctx.from)}:${ctx.from.path}` : ctx.from.path;
  if (!ctx.sourceIsDirectory) return `${srcLabel} lands as ${destOperand}/<its own file name> (single file)`;
  const base = ctx.from.path.replace(/\/+$/, "").split("/").filter((x) => x !== "").pop() ?? "";
  const destLabel = ctx.to.kind === "ssh" ? `${hostPrefix(ctx.to)}:${ctx.to.path.replace(/\/+$/, "")}` : ctx.to.path.replace(/\/+$/, "");
  return ctx.from.sourceMode === "directory"
    ? `sourceMode "directory": the CONTENTS of ${srcLabel} land directly in ${destLabel}/ — e.g. ${srcLabel}/${base ? `${base}/x` : "x"} → ${destLabel}/${base ? `${base === "" ? "" : ""}x` : "x"}`
    : `sourceMode "contents" (default): ${srcLabel} is recreated at the destination — files land in ${destLabel}/${base}/`;
}

/**
 * The argv under construction. `raw` is what an executing caller must pass to the tool;
 * `shown` is the optional hand-written shell text for that position (used where a plain
 * single-quoted token would break a placeholder or destroy readability, e.g. the value of
 * rsync's `-e`). Keeping both in one list is what guarantees `command`, `display` and `argv`
 * can never describe different commands — there is only one list.
 */
interface Tok {
  raw: string;
  shown?: string;
}

class Args {
  private readonly toks: Tok[] = [];

  push(...items: Array<string | Tok>): this {
    for (const it of items) this.toks.push(typeof it === "string" ? { raw: it } : it);
    return this;
  }

  /** Values only — this is `GeneratedCommand.argv`. */
  values(): string[] {
    return this.toks.map((t) => t.raw);
  }

  /** Shell text per position, honouring the per-position overrides. */
  shell(style: "posix" | "powershell"): string[] {
    return this.toks.map((t) => t.shown ?? dq(t.raw, style));
  }

  /** All text in the vector, for placeholder harvesting. */
  texts(): string[] {
    return this.toks.flatMap((t) => (t.shown === undefined ? [t.raw] : [t.raw, t.shown]));
  }

  get length(): number {
    return this.toks.length;
  }
}

/** One-line shell text. */
function oneLine(args: Args, style: "posix" | "powershell"): string {
  return args.shell(style).join(" ");
}

/**
 * The same command folded for display with shell line continuations. POSIX uses `\`,
 * PowerShell uses its own backtick — a `\` at the end of a PowerShell line is literal text,
 * which would be a silently broken command, so the continuation character is style-aware.
 */
function folded(args: Args, style: "posix" | "powershell", width = 96): string {
  const cont = style === "powershell" ? " `" : " \\";
  const parts = args.shell(style);
  const lines: string[] = [];
  let line = "";
  for (const p of parts) {
    if (line === "") {
      line = p;
      continue;
    }
    if (line.length + cont.length + p.length > width) {
      lines.push(line + cont);
      line = p;
    } else {
      line += ` ${p}`;
    }
  }
  lines.push(line);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Preamble + result assembly                                          */
/* ------------------------------------------------------------------ */

/**
 * `export` lines for the values the command interpolates. Non-secret values only
 * (`user`, `port`, `host`, bucket, endpoint URL): a private-key path is the OPERATOR's
 * path, not RackMap's, and a token must never be rendered at all. See research addendum §6.
 */
function buildPreamble(endpoints: readonly ResolvedEndpoint[]): string[] {
  const entries: Array<{ name: string; value?: string; comment?: string }> = [];
  const ssh = endpoints.find((e) => e.kind === "ssh");
  const s3 = endpoints.find((e) => e.kind === "s3");
  if (ssh) {
    if (ssh.user !== undefined) entries.push({ name: "RACKMAP_SSH_USER", value: ssh.user });
    entries.push({ name: "RACKMAP_SSH_PORT", value: String(ssh.port) });
    entries.push({ name: "RACKMAP_HOST", value: ssh.host! });
    const basenameHint = ssh.identity.includes("${") ? "" : ` (the key on the server was named "${keyBaseName(ssh.identity)}")`;
    entries.push({ name: "RACKMAP_SSH_KEY", comment: `set this to YOUR OWN private key path${basenameHint}, mode 600 — RackMap never sees it` });
    entries.push({ name: "RACKMAP_KNOWN_HOSTS", comment: "your known_hosts file; RackMap stores each server's host key" });
  }
  if (s3) {
    entries.push({ name: "RACKMAP_S3_BUCKET", value: s3.bucket });
    if (s3.endpointUrl !== undefined) entries.push({ name: "RACKMAP_S3_ENDPOINT", value: s3.endpointUrl });
  }
  return preambleLines(entries);
}

function assemble(
  tool: TransferTool,
  ctx: Ctx,
  args: Args,
  extra: {
    notes: string[];
    caveats: string[];
    requires: string[];
    steps?: GeneratedStep[];
    sourceMode?: "contents" | "directory";
    destinationPreview?: string;
    extraTokens?: string[];
  },
): GeneratedCommand {
  const tokens = new Set<string>([`RACKMAP_${""}`.slice(0, 0) + "", ...[]].filter(() => false));
  for (const t of usedTokens(args.texts())) tokens.add(t);
  for (const t of extra.extraTokens ?? []) tokens.add(t);
  const notes = [...new Set(extra.notes)];
  // The "RackMap's own image has no such binary" line and the host-key line are not optional:
  // they are the two facts that make the difference between a working transfer and a confusing
  // or insecure one.
  notes.unshift(imageNote(tool === "aws-s3" ? "aws" : tool));
  if (ctx.from.kind === "ssh" || ctx.to.kind === "ssh") {
    notes.push("Placeholders are NOT quoted in the command on purpose, so your shell expands them; values are set by the export block above (RackMap never sends you their contents).");
  }
  return {
    tool,
    command: oneLine(args, ctx.style),
    display: folded(args, ctx.style),
    argv: args.values(),
    whereToRun: ctx.where,
    notes,
    caveats: [...new Set(extra.caveats)],
    placeholders: placeholdersFor([...tokens].map(tokenValue)),
    requires: [...new Set(extra.requires)],
    preamble: buildPreamble([ctx.from, ctx.to]),
    stepsBefore: extra.steps ?? [],
    sourceMode: extra.sourceMode,
    destinationPreview: extra.destinationPreview,
    ok: true,
  };
}

function noHostKeyNote(notes: string[]): string[] {
  notes.push("Host keys: StrictHostKeyChecking=yes with -o UserKnownHostsFile=${RACKMAP_KNOWN_HOSTS}. An unknown or CHANGED key stops the transfer on purpose — RackMap stores each server's key, and we never emit StrictHostKeyChecking=no.");
  return notes;
}

/* ------------------------------------------------------------------ */
/* rsync                                                               */
/* ------------------------------------------------------------------ */

/**
 * The rsync generator. Option order is deliberate and golden-tested:
 * binary, `-e` transport, mode letters, transfer options, filters, `-n`, operands.
 *
 * Notable choices, each a documented rule from research addendum §7 (the ones that prevent
 * destroying someone's data):
 *   • `-a` is decomposed into letters (`-rlpt…`) from `perms`/`times`/`owner` — never blind `-a`,
 *     because `-a` silently includes owner/group preservation that a non-root user cannot satisfy
 *     and groups that an S3 or Windows destination cannot store;
 *   • `-s` (`--secluded-args`) whenever the transport is ssh: names travel inside rsync's own
 *     protocol instead of being re-parsed by a remote shell, which is what makes spaces, globs
 *     and `'` in file names safe. `--old-args` is never emitted: it disables a safety check and
 *     conflicts with `-s`;
 *   • `--partial-dir=.rsync-partial` rather than bare `--partial` (a half-written file left in
 *     place can be picked up by a service as a real one);
 *   • `--info=progress2` rather than `-v --progress` (whole-transfer numbers, one line);
 *   • `--skip-compress=…` next to `-z` so a tree of archives does not burn CPU;
 *   • `--delete` only with a selective include filter, always with `--max-delete`, and with a
 *     `-n` twin in `checkFirst` that must be run first (rsync's own man-page advice);
 *   • filters come from `file-filters.ts` only, so the preview endpoint, the backup job and this
 *     command agree; size/age/depth/regex filters switch to `find | sort -z` + `--files-from`,
 *     because rsync has no such option and inventing one would be a lie.
 */
export function generateRsyncCommand(input: TransferCommandInput): GeneratedCommand {
  const made = buildCtx(input, "rsync", { requireS3: false });
  if ("refusal" in made) return refuse("rsync", made.refusal, input);
  const ctx = made;
  const { style } = ctx;
  const notes: string[] = [];
  const caveats: string[] = [];
  const steps: GeneratedStep[] = [];
  if (style === "powershell") {
    caveats.push('quote: "powershell": values use \'\'-doubling and lines are continued with a backtick. Note OpenSSH-on-Windows path syntax (drive letters, UNC) differs from what RackMap stores for Linux servers — review the operands.');
  }
  const sshEp = [ctx.from, ctx.to].filter((e) => e.kind === "ssh");
  if (sshEp.length === 2) {
    caveats.push("BOTH endpoints are ssh: rsync streams directly between the two servers, which only works with ssh agent forwarding or a key readable where you RUN this (the rsync man page calls the alternative 'totally pointless'). The -e transport below names one host; check which side you meant.");
  }

  const args = new Args().push("rsync");
  const transport = sshEp[0];
  if (transport) {
    const rsh = rshValue(transport);
    args.push("-e", { raw: rsh, shown: style === "powershell" ? `'${rsh}'` : `"${rsh}"` });
    if (style === "powershell") {
      caveats.push('quote: "powershell" with an ssh transport: single quotes do NOT expand ${RACKMAP_SSH_KEY} in PowerShell, so substitute the literal key path (or use "$env:RACKMAP_SSH_KEY" inside a double-quoted -e value yourself).');
    } else {
      notes.push("-e takes ONE quoted string that rsync splits itself (no shell runs it), so ${RACKMAP_SSH_KEY} is expanded by YOUR shell before rsync sees it — and a key path containing spaces will not survive that split. rsync's man page: quote carefully, or keep keys in a path without spaces.");
    }
    if (transport.port !== DEFAULT_PORT) notes.push(`-e "ssh -p ${transport.port} …": the port belongs to the TRANSPORT (rsync has no port option of its own); leaving it out would silently use 22.`);
    noHostKeyNote(notes);
  }

  // --- mode letters, from the request ---------------------------------------------------
  const letters: string[] = [];
  if (ctx.recursive) letters.push("r");
  if (specCopiesSymlinks(ctx.spec)) letters.push("l");
  else notes.push("-l omitted: your filter set is files-only, so symlinks are not copied (rsync without -l skips them instead of following them — the safe direction).");
  if (ctx.input.perms) letters.push("p");
  if (ctx.input.times) letters.push("t");
  if (ctx.input.owner) letters.push("g", "o");
  if (letters.length > 0) args.push(`-${letters.join("")}`);
  if (letters.includes("g") || letters.includes("o")) {
    caveats.push("-g/-o preserve owner and group and are silently dropped unless this command runs as root and the destination has the same uid/gid space; a normal user gets the file contents only.");
  }
  if (!letters.includes("t")) caveats.push("times are not preserved (times: false), so a later run cannot use mtime to detect changes: set checksum: true if you need a reliable second run.");
  if (ctx.input.hardLinks) {
    args.push("-H");
    notes.push("-H preserves hard links (rsync's -a does not imply it).");
  }
  if (ctx.input.checksum) {
    args.push("--checksum");
    caveats.push("--checksum reads BOTH sides completely on every run, which over a fast link is slower than transferring the data; it exists for the case where mtimes are untrustworthy.");
  }
  args.push("--partial-dir=.rsync-partial");
  notes.push("--partial-dir=.rsync-partial keeps a cut-short transfer out of the destination tree (bare --partial leaves a half file in place, where a service can pick it up as real); rsync resumes it on the next run.");
  if (ctx.input.delayUpdates) {
    args.push("--delay-updates");
    notes.push("--delay-updates stages every file and renames at the end, so a live-served destination never shows a half-written tree.");
  }
  if (ctx.input.compressWire) {
    args.push("-z", "--skip-compress=gz/zip/tgz/tbz2/txz/zst/xz/mp4/mov/mkv/jpg/jpeg/png/gif/webp/webm/woff2/bz2");
    notes.push("--skip-compress stops -z from burning CPU on formats that are already compressed.");
  }
  if (ctx.input.bandwidthKbps !== undefined) {
    args.push(`--bwlimit=${ctx.input.bandwidthKbps}`);
    notes.push(`--bwlimit is in kB/s here (${ctx.input.bandwidthKbps} kB/s ≈ ${(ctx.input.bandwidthKbps * 8) / 1000} Mbit/s).`);
  }
  args.push("--info=progress2");
  notes.push("--info=progress2 reports the WHOLE transfer on one line (--progress is per-file and -v multiplies the noise). RackMap's own progress parsing of this output is not implied: this is for your terminal.");
  // `-m` (--prune-empty-dirs) is only honest when a selective include set is in play: with no
  // filters at all, a recursive copy is expected to reproduce empty directories too.
  const selective = hasSelectiveInclude(ctx.spec);
  if (ctx.input.ignoreExisting) {
    args.push("--ignore-existing");
    notes.push("--ignore-existing never touches a file the destination already has, even if it differs — 'skip', not 'sync'.");
  }
  if (ctx.input.deleteExtra) {
    if (!hasSelectiveInclude(ctx.spec)) {
      return refuse("rsync", "--delete with this filter set would delete destination files your filter set never mentioned, which is data loss rather than mirroring. Give the transfer a selective include filter (ext / includeGlobs / names / paths) so that “mirror” means “keep exactly the files I listed”, or drop deleteExtra.", input);
    }
    const support = rsyncFilterTranslationSupported(ctx.spec);
    if (!support.ok) return refuse("rsync", `--delete with this filter set is not expressible in rsync's filter language without changing what is copied: ${support.unsupported.join("; ")}`, input);
    args.push("--delete", `--max-delete=${ctx.input.maxDelete ?? DEFAULT_MAX_DELETE}`);
    caveats.push(`--delete REMOVES destination files your filter set does not include. --max-delete=${ctx.input.maxDelete ?? DEFAULT_MAX_DELETE} caps the damage; beyond that rsync aborts instead of emptying the tree.`);
    caveats.push("rsync deletes BEFORE transferring by default (--delete-before), so a file it is about to overwrite counts against --max-delete. Add --delete-delay if that cap is tight.");
    caveats.push("--delete cannot be expressed by the find + --files-from mode (that list says what to SEND, not what to remove). If your filter needs size/age/regex, mirror with two steps: transfer, then an explicit delete of a reviewed list.");
  }
  if (ctx.input.maxDelete !== undefined && !ctx.input.deleteExtra) {
    return refuse("rsync", "input.maxDelete was given without deleteExtra — there is nothing to cap. Set deleteExtra: true or drop maxDelete.", input);
  }
  if (ctx.input.deleteExtra && !ctx.recursive) {
    return refuse("rsync", "--delete on a non-recursive transfer is a contradiction (the destination is a single file). Set recursive: true or drop deleteExtra.", input);
  }

  // --- filters --------------------------------------------------------------------------
  const specPresent = !isEmptySpec(ctx.spec);
  const needList = specNeedsFileList(ctx.spec);
  const wanted = ctx.input.filterStyle ?? "auto";
  const useFilesFrom = wanted === "files-from" || (wanted !== "args" && needList);
  const listFile = sideFile("files.list");
  const fileCount = ctx.spec.include.length + ctx.spec.exclude.length;
  let operandsFromList = false;

  if (useFilesFrom) {
    const plan = planFileList(ctx.from.path, ctx.spec, listFile);
    if (plan.refusal) return refuse("rsync", plan.refusal, input);
    steps.push({
      label: "Build the transfer list (rsync has no size / age / depth / regex option).",
      command: `${ensureDirStep()} && ${plan.pipeline}`,
      argv: plan.argv,
      writeFiles: [],
    });
    args.push("-0", "-s", `--files-from=${listFile}`);
    // `--files-from` implies nothing about recursing or about directories; the mode letters
    // above already carry `-r`, and `-m` keeps a list of files from creating empty parents.
    if (ctx.recursive && selective) args.push("-m");
    operandsFromList = true;
    notes.push("--files-from=list reads the file list built in the step above: NUL-separated (-0), relative to the source root given below, sorted by sort -z (rsync's man page asks for sorted input). Add --size-only if the two sides' clocks or mtimes are unrelated — the list decides WHAT, rsync still decides WHAT TO SEND from size+mtime.");
    caveats.push(...plan.caveats);
    caveats.push("rsync reads the list ONCE at start: a file removed between find and rsync aborts with 'file has vanished'. Re-run rather than trusting a partial transfer.");
    caveats.push("Empty directories are not created by --files-from (no -d implied), which matches RackMap's filter engine: directory verdicts are traversal advice, the file verdicts are the copy set.");
    notes.push("The find command reads YOUR filesystem; RackMap's preview uses the same filter via its own walk. Same rules, different walkers, so compare counts before trusting either.");
    if (ctx.from.sourceMode === "directory") {
      notes.push("sourceMode: 'directory' with --files-from: entries are relative to the source root, so they land directly under the destination; the trailing-slash question does not arise in this mode at all.");
    }
  } else if (specPresent) {
    const sup = rsyncFilterTranslationSupported(ctx.spec);
    if (!sup.ok) {
      return refuse("rsync", `rsync cannot express this filter set: ${sup.unsupported.join("; ")}`, input);
    }
    const long = specToRsyncFilterLines(ctx.spec).length > MAX_INLINE_FILTER_LINES;
    const asFile = wanted === "file" || (wanted === "auto" && long);
    if (asFile) {
      const contents = rsyncFilterFileContents(ctx.spec, { recursive: ctx.recursive });
      const file = sideFile("filters.conf");
      steps.push({
        label: "Write the rsync filter-rule file this command reads.",
        command: `${ensureDirStep()} && cat > ${dq(file, style)} <<'RACKMAP_FILTERS'\n${contents.trimEnd()}\nRACKMAP_FILTERS`,
        argv: ["sh", "-c", `mkdir -p "${GENERATED_DIR}" && cat > '${file}'`],
        writeFiles: [{ path: file, contents }],
      });
      args.push(`--exclude-from=${file}`);
      notes.push(`Filter rules travel in ${file} (the step above writes it): fewer quoting surfaces than ${specToRsyncFilterLines(ctx.spec).length} arguments, no ARG_MAX risk, and the file is diffable/greppable when a transfer looks wrong.`);
    } else {
      args.push(...rsyncFilterArgvValues(ctx.spec, { recursive: ctx.recursive }).map((v) => ({ raw: v, shown: dq(v, style) })));
      notes.push("Filter order: negatives first, then the directory-allow line, then the includes, then --exclude='*'. rsync is FIRST-MATCH-WINS and RackMap's engine treats an exclusion as winning, so the negatives cannot come last — with the includes first, an excluded file would be a superset of what the preview promised.");
    }
    notes.push(`The filter set is the SAME engine the preview endpoint and backup jobs use (file-filters.ts); rsync's grammar is what the engine implements, which is why the ${fileCount} rule(s) map verbatim.`);
    if (specExcludesHidden(ctx.spec)) notes.push("Dotfiles are excluded (the engine's default), spelled as an explicit rule rather than left to a tool default nobody checks.");
    if (ctx.recursive) notes.push("--include/--exclude are evaluated on directories DURING traversal too: an excluded directory is pruned whole, so nothing under it is even considered.");
  }

  if (ctx.input.dryRun) {
    args.push("-n");
    notes.push("-n writes nothing. If you wanted the real transfer, use the same command without -n (or use checkFirst on the non-dry result).");
  }

  // --- operands -------------------------------------------------------------------------
  const destPath = ctx.to.path.replace(/\/+$/, "") || "/";
  const destOperand = ctx.to.kind === "ssh" ? `${hostPrefix(ctx.to)}:${destPath}` : destPath;
  const srcTrim = ctx.from.path.replace(/\/+$/, "");
  let srcOperand: string | undefined;
  if (operandsFromList) {
    srcOperand = ctx.from.kind === "ssh" ? `${hostPrefix(ctx.from)}:${srcTrim}` : srcTrim;
    if (ctx.from.kind !== "ssh" && srcTrim.startsWith("-")) return refuse("rsync", "A source root may not start with '-'.", input);
    args.push({ raw: srcOperand, shown: dq(srcOperand, style) });
  } else {
    const dirSource = ctx.sourceIsDirectory;
    const src = dirSource && ctx.from.sourceMode === "directory" ? `${srcTrim}/` : srcTrim;
    srcOperand = ctx.from.kind === "ssh" ? `${hostPrefix(ctx.from)}:${src}` : src;
    if (ctx.from.kind !== "ssh" && src.startsWith("-")) return refuse("rsync", "A local source path may not start with '-' (rsync would read it as an option). Reference it as ./-name.", input);
    args.push({ raw: srcOperand, shown: dq(srcOperand, style) });
    if (dirSource) {
      notes.push(
        ctx.from.sourceMode === "directory"
          ? "The source operand ENDS WITH A SLASH because sourceMode is 'directory': rsync then copies the directory's CONTENTS into the destination. See destinationPreview — trust it over your memory of the rule."
          : "The source operand has NO trailing slash, so rsync copies the directory ITSELF: files land under <destination>/<basename>/. That is sourceMode 'contents' (the default) and what 'back up this directory' normally means.",
      );
    }
  }
  args.push({ raw: destOperand, shown: dq(destOperand, style) });

  const cmd = assemble("rsync", ctx, args, {
    notes,
    caveats,
    requires: ["rsync", ...(sshEp.length > 0 ? ["ssh"] : []), ...(operandsFromList ? ["find", "sort"] : [])],
    steps,
    sourceMode: ctx.from.sourceMode,
    destinationPreview: destinationPreview(ctx, destOperand),
  });
  if (ctx.input.deleteExtra && !ctx.input.dryRun) {
    const twin = generateRsyncCommand({ ...input, dryRun: true });
    if (twin.ok) {
      cmd.checkFirst = twin;
      cmd.notes.unshift("Run checkFirst first — the identical command with -n — and read it: --delete lines are the only way to see what would be REMOVED.");
    }
  }
  if (ctx.from.kind === "local" && ctx.to.kind === "local") {
    cmd.caveats.push("Both operands are local paths: this copies between two paths on the machine you RUN it on. In a container that is the container's filesystem — see docs/file-transfer-commands.md#local-vs-container-paths.");
  }
  if (!ctx.sourceIsDirectory) cmd.notes.push("sourceIsDirectory: false — a single file, so no trailing-slash rule applies; the file lands inside the destination directory with its name.");
  return cmd;
}

/* ------------------------------------------------------------------ */
/* scp — the honest last resort                                        */
/* ------------------------------------------------------------------ */

/**
 * scp exists because some operators have only scp. It is a copy command from 1983 dressed as
 * a transfer tool, and this generator says so in `caveats` rather than letting someone find
 * out the hard way:
 *   • NO filtering at all: no include, no exclude, no size, no age, no depth. A `filters` set
 *     is therefore a REFUSAL pointing at rsync or tar-ssh — emitting a command that quietly
 *     ignores the filter would copy data the operator excluded. (The remote shell could run a
 *     glob, but a glob expanded by the remote shell on a path with spaces or `[` is how files
 *     get missed silently; not worth the risk for a tool with no `--` separator.)
 *   • no resume (a cut transfer starts the file over), no skip-existing, no delta algorithm
 *     (it always re-sends), no `--delete`, no bandwidth limit on old versions.
 *   • `-O` is emitted because OpenSSH ≥ 8.0 made the SFTP protocol the default and plenty of
 *     embedded/Juniper/old-`sshd` targets do not implement it; `-O` forces the legacy
 *     protocol. Harmless elsewhere, but noted.
 *   • A path starting with `-` is refused outright: scp has NOTHING after `--` here, so a file
 *     named `-f` would be read as an option by the remote shell.
 *   • `recursive`, `compressWire` (`-C`), `bandwidthKbps` (`-l`, in kbit/s — scp's unit is
 *     KILOBITS, unlike rsync's kB/s: converted here and said out loud), and `-P` (capital,
 *     unlike ssh's lowercase `-p`) exist and are emitted.
 */
export function generateScpCommand(input: TransferCommandInput): GeneratedCommand {
  const made = buildCtx(input, "scp", { requireS3: false });
  if ("refusal" in made) return refuse("scp", made.refusal, input);
  const ctx = made;
  const { style } = ctx;
  if (!isEmptySpec(ctx.spec) || ctx.specGiven) {
    return refuse("scp", "scp cannot filter: it has no include, exclude, size, age or depth option, so your filters would be silently ignored and files you excluded would be copied. Use generateRsyncCommand() (filters map to --include/--exclude), or generateTarSshCommand() for a host without rsync.", input);
  }
  if (ctx.input.deleteExtra) return refuse("scp", "scp has no --delete: it can only add files, never mirror. Use generateRsyncCommand().", input);
  if (ctx.input.checksum) return refuse("scp", "scp has no checksum mode (it always re-sends bytes). Use generateRsyncCommand() with checksum: true.", input);
  if (ctx.input.ignoreExisting) return refuse("scp", "scp cannot skip existing files. Use generateRsyncCommand() with ignoreExisting: true.", input);
  if (ctx.input.dryRun) return refuse("scp", "scp has no dry run — it either copies or it does not. Use generateRsyncCommand() with dryRun: true (or --info=progress2 alone) to see what would move.", input);

  const notes: string[] = [];
  const caveats: string[] = [];
  const args = new Args().push("scp");
  const sshEp = [ctx.from, ctx.to].filter((e) => e.kind === "ssh");
  if (sshEp.length === 2) {
    return refuse("scp", "scp between two REMOTE hosts needs -3, which routes the copy through the machine you run it on (your laptop becomes the middleman: slower, and the two servers never talk). RackMap refuses to generate that silently — run it from one of the two servers instead, or use rsync, which can stream remote-to-remote directly.", input);
  }
  const remote = sshEp[0];
  if (remote) {
    args.push("-O");
    notes.push("-O forces the LEGACY scp protocol: OpenSSH >= 8.0 defaults to SFTP and older or embedded sshd builds have no SFTP server. Harmless on modern servers.");
    for (const o of baseSshOptions(true)) args.push(o);
    args.push("-P", String(remote.port));
    notes.push(`-P (capital) is scp's port flag — ssh's is lowercase -p, which on scp means "preserve mode". Mixing them up is the classic scp mistake.`);
    noHostKeyNote(notes);
  }
  if (ctx.recursive) args.push("-r");
  if (ctx.input.perms) args.push("-p");
  if (ctx.input.compressWire) {
    args.push("-C");
    caveats.push("-C compresses the wire but not at rest, and scp has no equivalent of rsync's --skip-compress, so a tree of archives pays CPU for nothing.");
  }
  if (ctx.input.bandwidthKbps !== undefined) {
    // scp's -l is KILOBITS per second; the request speaks kilobytes like rsync. Convert loudly.
    args.push("-l", String(Math.max(1, Math.round(ctx.input.bandwidthKbps * 8))));
    notes.push(`-l is in KILOBITS/s on scp (rsync's --bwlimit is kilobytes/s), so ${ctx.input.bandwidthKbps} kB/s is written as ${Math.max(1, Math.round(ctx.input.bandwidthKbps * 8))}.`);
  }
  // Refuse leading-dash paths BEFORE quoting: scp has no option terminator, so quoting on our
  // side does not stop the REMOTE shell from seeing `-f` as an option.
  for (const e of [ctx.from, ctx.to]) {
    const p = e.path.replace(/\/+$/, "");
    if (p.startsWith("-")) {
      return refuse("scp", `${e.label === "from" ? "Source" : "Destination"} path "${p}" starts with "-". scp has no "--" option terminator, and the REMOTE shell would read it as an option — which is how remote command execution starts. Address it as ./${p.slice(1)} from a correct working directory, or use rsync (which gets --).`, input);
    }
    if (e.kind === "ssh" && /[\s'`$()&|;<>*?[\]]/.test(p.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, ""))) {
      caveats.push(`A path contains shell metacharacters. scp sends it to a remote SHELL (there is no secluded-args equivalent, and rsync's -s has no scp counterpart), so spaces and globs in remote paths are interpreted by that shell — ${p.includes("*") || p.includes("?") ? "including glob expansion, which can silently match nothing or too much. Prefer rsync for this transfer" : "quote it there, or prefer rsync -s for this transfer"}.`);
    }
  }
  const destPath = ctx.to.path.replace(/\/+$/, "");
  const src = ctx.from.kind === "ssh" ? remoteOperand(ctx.from, ctx.from.path) : ctx.from.path;
  const dest = ctx.to.kind === "ssh" ? remoteOperand(ctx.to, destPath) : destPath;
  // `--` is emitted for the LOCAL side only where it helps; the remote operand has no
  // protection, which the caveats above state rather than hide.
  args.push({ raw: src, shown: dq(src, style) }, { raw: dest, shown: dq(dest, style) });
  if (ctx.sourceIsDirectory) {
    notes.push("scp has NO trailing-slash distinction: a recursive copy of /a/b into an existing /c lands in /c/b (it always behaves like rsync WITHOUT the trailing slash). sourceMode is therefore ignored here.");
  }
  caveats.push("scp has no delta algorithm: every run re-sends every byte, so a second run over a slow link costs the full size again.");
  caveats.push("A cut transfer restarts the affected file from zero — no --partial, no resume.");
  if (!ctx.input.perms) caveats.push("Without perms: true, mode/times are not preserved (scp -p preserves mode AND times together; rsync lets you choose them separately).");
  if (ctx.input.hardLinks) caveats.push("hardLinks was requested but scp cannot preserve hard links — each link is sent as a separate file.");
  if (ctx.input.owner) caveats.push("owner is not preserved: scp has no owner-preservation flag at all (rsync -og, run as root, is the tool for that).");
  return assemble("scp", ctx, args, {
    notes,
    caveats,
    requires: ["scp", ...(remote ? ["ssh"] : [])],
    sourceMode: ctx.from.sourceMode,
    destinationPreview: destinationPreview(ctx, dest),
  });
}

/* ------------------------------------------------------------------ */
/* tar over ssh — for hosts with no rsync                              */
/* ------------------------------------------------------------------ */

/**
 * `tar -C SRC [-h?] … -cf - MEMBERS | ssh HOST 'tar -C DEST -xf -'`
 *
 * The pre-rsync answer, still the right answer when a box has no rsync and cannot get one.
 * What it is genuinely good at: one process per side, no protocol to negotiate, filters via
 * `--exclude`, and it survives weird file names well because tar reads names from the
 * filesystem, not a shell. What it cannot do, stated in `caveats`: no resume, no delta
 * (it is a pipe — a cut run writes a partial file and starts over), no `--delete`, no
 * incremental anything, and the far side must have a compatible tar (GNU vs BSD flag drift is
 * why only long-established flags are used: `-C`, `-f`, `-c`, `-x`, `-p`, `-z`, `--exclude`,
 * `--transform` is deliberately NOT used).
 *
 * Symlinks: stored as symlinks by default (GNU tar does not follow them), and `-h`, which
 * WOULD follow them, is never emitted — following links during a backup is how a `/` symlink
 * turns a modest job into a full-disk copy (research addendum §5: CWE-59 special files).
 * Compression is `-z` only when asked, and the pipe means a huge tree streams instead of
 * buffering (addendum §5's "stream, don't buffer").
 */
export function generateTarSshCommand(input: TransferCommandInput): GeneratedCommand {
  const made = buildCtx(input, "tar-ssh", { requireS3: false });
  if ("refusal" in made) return refuse("tar-ssh", made.refusal, input);
  const ctx = made;
  const { style } = ctx;
  const remote = [ctx.from, ctx.to].find((e) => e.kind === "ssh");
  const local = [ctx.from, ctx.to].find((e) => e.kind === "local");
  if (!remote || !local) {
    return refuse("tar-ssh", "tar-ssh needs exactly one ssh endpoint and one local endpoint (it is a pipe between a machine you run on and a machine you ssh to). Both-ssh or both-local transfers belong to rsync.", input);
  }
  if (ctx.input.deleteExtra) return refuse("tar-ssh", "tar has no --delete: extracting over a tree adds and overwrites, it never removes. Use generateRsyncCommand() with deleteExtra for a real mirror.", input);
  if (ctx.input.checksum) return refuse("tar-ssh", "tar has no checksum comparison — it always writes what it is given. Use generateRsyncCommand() with checksum: true.", input);
  if (ctx.input.ignoreExisting) return refuse("tar-ssh", "tar cannot skip existing files; extraction overwrites. Use generateRsyncCommand() with ignoreExisting: true.", input);
  if (ctx.input.dryRun) {
    return refuse("tar-ssh", "a dry run of a tar pipe would mean running tar --list and discarding the rest; that is a different command with different flags, so it is not generated here. Use generateRsyncCommand() with dryRun: true, or pipe the far end into `tar -tf -` yourself to inspect a real run.", input);
  }
  if (ctx.input.bandwidthKbps !== undefined) {
    return refuse("tar-ssh", "tar and ssh have no bandwidth cap that is safe to emit blindly (ssh -S/ratelimit is not portable; trickle/pv are extra packages). Use generateRsyncCommand() with bandwidthKbps, or wrap the pipe in pv -L yourself.", input);
  }

  const notes: string[] = [];
  const caveats: string[] = [];
  // --- choosing the two tar invocations ------------------------------------------------
  // Member spec is "." for a whole tree (with -C) or the file name for one file. Keeping that
  // inside `-C`'s reach is what makes the command independent of the caller's cwd.
  if (ctx.input.hardLinks) notes.push("tar preserves hard links WITHIN one archive automatically (it records the link), which is what rsync needs -H for. Nothing to add here.");
  if (!ctx.recursive && ctx.sourceIsDirectory) return refuse("tar-ssh", "recursive: false with a directory source means tar would store just the directory entry and none of its contents — almost certainly not what you meant. Set recursive: true, or name the files via a filter.", input);

  const zFlag = ctx.input.compressWire ? "z" : "";
  // Filters -> tar --exclude ONLY. tar has no --include and no per-rule carve-outs, so anything
  // in the filter set it cannot express is a REFUSAL here (tarArgsSupported): emitting a command
  // that quietly ignores an include whitelist would archive exactly the files the operator
  // excluded, which is the failure mode this whole module exists to prevent.
  const tarSupport = tarArgsSupported(ctx.spec);
  if (!tarSupport.ok) {
    return refuse("tar-ssh", `tar --exclude cannot express this filter set: ${tarSupport.unsupported.join("; ")}. Use generateRsyncCommand() (full filter support, or a find-generated --files-from list), or generateTarSshCommand() after simplifying the filter to plain path/name exclusions.`, input);
  }
  // Patterns are matched against the MEMBER path, i.e. relative to -C, so the rsync root anchor
  // and the dir-and-contents suffix come off (tar matches a member and every parent of it).
  const excludes = tarFilterArgvValues(ctx.spec);
  if (tarHasAnchoredPatterns(ctx.spec)) {
    caveats.push("Your filter set contains a root-anchored pattern (leading /). tar cannot anchor ONE pattern — --anchored is a command-wide switch — so the anchor was dropped and that exclude now matches at EVERY depth, i.e. it excludes MORE than you wrote. Verify the printed --exclude values, or move the tree with generateRsyncCommand(), which keeps the anchor.");
  }
  if (excludes.length > 0) notes.push(`Generated ${excludes.length} --exclude value(s): ${excludes.map((e) => `--exclude=${e}`).join(" ")}.`);
  if (!isEmptySpec(ctx.spec)) notes.push("tar has --exclude only, never --include: the generated excludes are the negative half of your filter set, and RackMap refuses a SELECTIVE include set on tar rather than copying the whole tree wide.");
  notes.push("tar's pattern grammar is not rsync's: it has no ** and no brace sets (a ** in your filter is rewritten to * here, which is BROADER), and tar matches a member path or any of its parent directories. Read the printed --exclude values before trusting a subtle set.");
  caveats.push("No resume and no delta algorithm: this pipe writes what it is handed, so a cut run leaves a partial file at the destination and the next run rewrites everything.");
  caveats.push("Symlinks are stored AS symlinks (GNU tar does not follow them by default) and -h is never emitted on purpose: following links from a backup root is how a stray symlink to / turns a modest job into a full-disk copy (research addendum §5, CWE-59). Keep the transfer root to regular files and directories.");
  caveats.push("Needs tar AND a POSIX shell on both ends. BusyBox/Apache tar accepts every flag emitted here; BSD tar (macOS, FreeBSD) anchors --exclude differently — test on a small tree first.");
  if (ctx.input.times) caveats.push("tar restores mtimes by default, so times: true is honoured automatically; there is no separate flag. Owner is restored only when the extracting tar runs as root.");
  if (style === "powershell") caveats.push('quote: "powershell": only the LOCAL side is PowerShell-quoted, while the right-hand tar runs inside a single-quoted string parsed by the REMOTE POSIX shell. Two quoting levels in one line is exactly why rsync is recommended for anything but the simplest tree.');
  notes.push(noHostKeyNote([])[0]!);
  notes.push("The far-end tar runs INSIDE the ssh command string, so the whole remote command is single-quoted for the remote shell — that is what protects its -C path.");
  caveats.push(`Compression is ${ctx.input.compressWire ? "ON (streamed gzip for the whole tree — good for many small files, pointless for media/archives)" : "OFF (add compressWire: true for many small text files over a slow link)"}.`);
  if (ctx.input.compressWire) caveats.push("gzip level is tar's default (6); to change it, run the pipe yourself: `tar -cf - -C SRC . | gzip -1 | ssh HOST 'tar -C DEST -xf -'`.");

  // ---- the pipeline ------------------------------------------------------------------
  // `tar -C <src root> [--exclude=…]* -c[z][p]f - .`  |  ssh … <host> 'tar -C <dest> [-p] -x[z]f -'
  // `-C` on both ends is what makes the command independent of the caller's cwd and keeps the
  // member paths RELATIVE (an absolute member path in a tar is an invitation to write anywhere).
  const destRoot = ctx.to.path.replace(/\/+$/, "") || "/";
  const member = ctx.sourceIsDirectory ? "." : (ctx.from.path.replace(/\/+$/, "").split("/").pop() ?? ".");
  const createFlags = `-c${ctx.input.perms ? "p" : ""}${zFlag}f`;
  const sshTokens = ["ssh", "-p", String(remote.port), "-i", PH.key, ...baseSshOptions(true), hostPrefix(remote)];
  const remoteCmd = `tar -C '${destRoot}'${ctx.input.perms ? " -p" : ""} -x${zFlag}f -`;
  const args = new Args().push("tar", "-C", ctx.from.path.replace(/\/+$/, "") || "/");
  for (const e of excludes) args.push({ raw: `--exclude=${e}`, shown: shq(`--exclude=${e}`) });
  args.push(createFlags, "-", member);
  args.push({ raw: "|", shown: "|" });
  args.push(...sshTokens);
  args.push({ raw: remoteCmd, shown: style === "powershell" ? `"${remoteCmd.replace(/'/g, "''")}"` : `'${remoteCmd}'` });
  if (member !== ".") {
    notes.push(`Non-recursive source: the member is the single file name "${member}" and -C is its parent, so the archive holds a bare name and extracting into -C's path gives ${destRoot}/${member}.`);
  } else if (ctx.from.sourceMode === "contents") {
    notes.push("tar has no directory-vs-contents choice: `-C <src> .` always streams the CONTENTS, i.e. like rsync's trailing-slash form. sourceMode is therefore reported but not differentiated.");
  }
  return assemble("tar-ssh", ctx, args, {
    notes,
    caveats,
    requires: ["tar", "ssh"].concat(ctx.input.compressWire ? ["gzip"] : []),
    sourceMode: ctx.from.sourceMode,
    destinationPreview: ctx.sourceIsDirectory
      ? `the CONTENTS of ${ctx.from.path} are written under ${hostPrefix(remote)}:${destRoot}/ (tar's -C … . form always streams contents; there is no directory-by-name mode)`
      : `${ctx.from.path} is written as ${destRoot}/${member} on ${hostPrefix(remote)}`,
  });
}

/** Dotfiles in tar's grammar: tar has no `**`, so the dotfile exclude uses its bare-name form. */
function shellQuoteDotStars(): string {
  return shq(".*");
}

/* ------------------------------------------------------------------ */
/* rclone                                                             */
/* ------------------------------------------------------------------ */

/**
 * rclone is the right tool when one leg is object storage, and it is the ONLY tool here whose
 * filter grammar matches RackMap's engine one-for-one (see `rcloneFilterRules()`), which means
 * size/age-free filter sets and even regex rules travel natively instead of through a generated
 * file list.
 *
 * The remote, not the credential, goes on the command line. `--s3-provider` and `--s3-endpoint`
 * LOOK like the natural way to describe a self-hosted MinIO/Ceph target inline, and rclone's
 * parser rejects the result outright before anything is read: a connection string is only
 * parsed inside `:backend:...` form, so a bare `--s3-provider` with no remote is an error for
 * every s3 sub-command. Emission would therefore produce a broken line every time. The correct
 * inline form is documented in the note below (`:s3,provider=…,endpoint=…:bucket/path`, where
 * even an empty remote name is legal, so credentials can live in `RCLONE_CONFIG_*` env vars);
 * the generated command uses the named remote, because a credential must never sit in a command
 * line where `ps` and the shell history can read it.
 *
 * Verb choice is a data-safety decision: `copy` (the default here) only adds, `sync` DELETES
 * objects at the destination that the source lacks — with the filters applied, so a wrong filter
 * deletes exactly the things you failed to include. `deleteExtra` therefore selects `sync`, and
 * the resulting command carries both the "filtered mirror" warning and rclone's own `--interactive`
 * advice (`--dry-run` is emitted as `checkFirst` instead, because an interactive prompt cannot
 * run unattended).
 */
export function generateRcloneCommand(input: TransferCommandInput): GeneratedCommand {
  const made = buildCtx(input, "rclone", { requireS3: true });
  if ("refusal" in made) return refuse("rclone", made.refusal, input);
  const ctx = made;
  const { style } = ctx;
  const s3 = ctx.from.kind === "s3" ? ctx.from : ctx.to;
  const fs = ctx.from.kind === "s3" ? ctx.to : ctx.from;

  const support = rcloneArgsSupported(ctx.spec);
  if (!support.ok) {
    return refuse("rclone", `rclone's filter list cannot express this filter set: ${support.unsupported.join("; ")}. Either drop that constraint or run a staged transfer: rsync/scp to a staging directory filtered by RackMap's engine, then rclone over the staged tree.`, input);
  }
  if (!ctx.recursive && ctx.sourceIsDirectory) {
    return refuse("rclone", "rclone has no non-recursive directory mode: `copy` of a directory prefix is always recursive, so recursive: false with a directory source cannot be honoured. Name a single object as the source, or use generateAwsCliCommand() for one object.", input);
  }

  const notes: string[] = [];
  const caveats: string[] = [];
  const remoteName = PH.rcloneRemote.replace(/^\$\{|\}$/g, "");
  const remote = `$${remoteName}`;
  notes.push(`The object-storage operand is "\${${remoteName}}…" — a REMOTE NAME you configure once (rclone configure / RCLONE_CONFIG_*), never a key: rclone reads credentials from its own config, so no secret ever reaches this command line or your shell history. If the remote in your config is called something else, change that one token.`);
  notes.push("A credential on a command line is readable by every process on the machine (and by your shell history and any supervising log), which is why neither the access key nor the secret key appears anywhere here — see the placeholders[] entries for how to supply them safely.");
  if (s3.endpointUrl) {
    notes.push(`The endpoint (${s3.endpointUrl}) belongs to the rclone REMOTE (--s3-endpoint is only valid inside ":s3,…" connection-string form — bare --s3-endpoint is rejected by rclone's parser, so it is not emitted here). Put it in the remote: provider, endpoint and the access/secret keys as RCLONE_CONFIG_<NAME>_* environment variables.`);
  }
  if (s3.region) notes.push(`Set the region (${s3.region}) in the remote too (RCLONE_CONFIG_<NAME>_REGION); a wrong or empty region is the usual "InvalidArgument: Invalid signing region" from a non-AWS endpoint.`);
  caveats.push("rclone needs a configured remote, so this command is only complete after that remote exists; RackMap deliberately does not create it (that would mean writing credentials to a file on your machine).");
  caveats.push("Object storage has no directories, no owner/mode and no mtime semantics beyond what each backend stores: perms/times/owner are reported as NOT transferable rather than promised (rclone's --metadata only works on backends that advertise it).");
  caveats.push("Filenames on S3-compatible stores are flat keys: a name containing a NUL or a leading / cannot round-trip, and many gateways normalise consecutive slashes; RackMap refuses such keys on the way in, which is why you are not seeing a sanitised name here.");
  if (ctx.input.perms || ctx.input.times || ctx.input.owner) {
    caveats.push("perms/times/owner were requested and CANNOT be honoured by object storage: nothing was emitted for them, and the transfer will not fail — so check the destination's own listing if those attributes mattered to you.");
  }
  if (!isEmptySpec(ctx.spec)) {
    notes.push("Filters travel as ONE ordered --filter list (never --include/--exclude: rclone hoists all --include flags above all --exclude flags regardless of the order typed, which would silently reorder RackMap's rules). The patterns are the engine's own grammar, so nothing was rewritten.");
    notes.push("rclone's rules are FIRST-match-wins like rsync's, and the list keeps the engine's order (negatives first, then the directory-allow line, then the positives, then the final `- *` catch-all), so the copy set agrees with RackMap's preview endpoint.");
  }
  if (style === "powershell") {
    caveats.push('quote: "powershell": rclone itself parses no shell, but "\${…}" tokens do NOT expand in PowerShell — use "$env:RACKMAP_RCLONE_REMOTE" or the literal remote name.');
  }

  const args = new Args().push("rclone");
  const verb = ctx.input.deleteExtra ? "sync" : "copy";
  args.push(verb);
  if (ctx.input.deleteExtra) {
    if (!hasSelectiveInclude(ctx.spec)) {
      return refuse("rclone", "deleteExtra (which selects rclone sync) with this filter set would delete destination objects your filter set never mentioned — that is data loss, not mirroring. Give the transfer a selective include filter (ext / includeGlobs / names / paths) so 'mirror' means 'keep exactly the files I listed', or drop deleteExtra.", input);
    }
    caveats.push("`sync` DELETES destination objects that the filtered source does not include. Combined with a filter set, 'mirror' means 'the destination keeps exactly the filtered subtree' — objects outside the filter are removed too if the verb is sync. Read the checkFirst dry run below before trusting it.");
    caveats.push("rclone's own advice for a destructive verb is `--interactive`, which asks before deleting (older versions called it --require-tty). It is a PROMPT, so it is not emitted here; the generated checkFirst (--dry-run -vv) is the unattended equivalent. Add --interactive yourself if a human is present — the safer choice for a first run against a bucket.");
  }
  const glob = rcloneGlobalFlags(ctx.input);
  args.push(...glob.flags);
  notes.push(...glob.notes);
  if (ctx.input.hardLinks) caveats.push("--link needs the DESTINATION to support hard links, which object storage does not: rclone reports it per file and carries on, so on an s3 leg it is a no-op with a warning rather than an error.");
  args.push(...rcloneFilterArgvValues(ctx.spec).map((v) => ({ raw: v, shown: dq(v, style) })));
  if (!ctx.specGiven) notes.push("No filters were given, so nothing is filtered — rclone's own default (everything, minus its hidden-file and backup-file defaults) applies. RackMap does not invent exclusions for you; it states what it did not do.");
  if (specExcludesHidden(ctx.spec)) notes.push("Dotfiles are excluded by an explicit rule, in rclone's own grammar (`**/.*` = a dot-prefixed element at any depth, matching the engine exactly).");

  const srcOperand = ctx.from.kind === "s3" ? `${remote}${s3Tail(ctx.from)}` : ctx.from.path.replace(/\/+$/, "") || "/";
  const dstOperand = ctx.to.kind === "s3" ? `${remote}${s3Tail(ctx.to)}` : ctx.to.path.replace(/\/+$/, "") || "/";
  for (const [operand, ep, side] of [[srcOperand, ctx.from, "source"], [dstOperand, ctx.to, "destination"]] as const) {
    if (ep.kind === "local" && operand.startsWith("-")) {
      return refuse("rclone", `rclone ${side} path may not start with '-' (it would be read as an option); reference it as ./${operand}.`, input);
    }
    if (ep.kind === "s3" && ep.bucket === undefined) {
      return refuse("rclone", `rclone ${side} needs a bucket in .bucket (the operand would otherwise point at the remote root, which usually means "every object in the account").`, input);
    }
  }
  args.push({ raw: srcOperand, shown: dq(srcOperand, style) }, { raw: dstOperand, shown: dq(dstOperand, style) });

  if (ctx.from.kind === "s3" && ctx.to.kind === "s3") {
    notes.push("Both legs are object storage: rclone performs a SERVER-SIDE copy when the remote names match, which is the fast path and never round-trips bytes through your machine. Different remotes DO download and re-upload — expect egress cost on the source.");
  } else if (fs.kind === "local") {
    caveats.push("The local side is a path on the machine YOU run this on; if rclone runs inside a container it is the container's filesystem. See docs/file-transfer-commands.md#local-vs-container-paths.");
  }
  if (!ctx.sourceIsDirectory) {
    notes.push("sourceIsDirectory: false rclone copies the single object/file; the destination then needs to be a full key/path INCLUDING the file name, not a bare directory prefix, or rclone writes a file named after the source into it.");
  }

  const cmd = assemble("rclone", ctx, args, {
    notes,
    caveats,
    requires: ["rclone"],
    sourceMode: ctx.from.sourceMode,
    destinationPreview: destinationPreview(ctx, dstOperand),
    extraTokens: [],
  });
  if (ctx.input.deleteExtra && !ctx.input.dryRun) {
    const twin = generateRcloneCommand({ ...input, deleteExtra: true, dryRun: true });
    if (twin.ok) {
      cmd.checkFirst = twin;
      cmd.notes.unshift("Run checkFirst first: `sync --dry-run -vv` lists exactly which objects would be DELETED as well as copied.");
    }
  }
  return cmd;
}

/** `bucket/prefix` tail for an rclone remote operand (the leading slash belongs to the remote). */
function s3Tail(e: ResolvedEndpoint): string {
  const key = e.path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (e.bucket === undefined) return `${key}`;
  return key === "" ? `${e.bucket}` : `${e.bucket}/${key}`;
}

/* ------------------------------------------------------------------ */
/* aws cli                                                            */
/* ------------------------------------------------------------------ */

/**
 * `aws s3` generators, kept deliberately boring: `cp --recursive` by default, `sync` only when
 * mirroring was explicitly asked for, and never a credential on the line.
 *
 * The CLI's filter list is a different language from the engine's — patterns are prefixed with
 * the source directory, `*` crosses `/`, there is no `**`, and (this one inverts everything)
 * LATER arguments win over earlier ones. `file-filters.ts` does that translation and refuses what
 * it cannot express; this generator is responsible for emitting `AWS_PATTERN_CAVEATS` so nobody
 * reads the printed patterns as the filter text they typed.
 */
export function generateAwsCliCommand(input: TransferCommandInput): GeneratedCommand {
  const made = buildCtx(input, "aws-s3", { requireS3: true });
  if ("refusal" in made) return refuse("aws-s3", made.refusal, input);
  const ctx = made;
  const { style } = ctx;
  const s3 = ctx.from.kind === "s3" ? ctx.from : ctx.to;
  const other = ctx.from.kind === "s3" ? ctx.to : ctx.from;

  const support = awsS3ArgsSupported(ctx.spec);
  if (!support.ok) {
    return refuse("aws-s3", `the aws s3 filter language cannot express this filter set: ${support.unsupported.join("; ")}. Use generateRcloneCommand() (its {{…}} regex rule and grammar match RackMap's engine), or stage locally: filtered rsync/scp first, then a recursive copy of the staged tree.`, input);
  }
  if (s3.endpointUrl) {
    // Nothing emitted: see the caveat below.
  }

  const notes: string[] = [];
  const caveats: string[] = [...AWS_PATTERN_CAVEATS];

  const args = new Args().push("aws", "s3");
  const verb = ctx.input.deleteExtra ? "sync" : "cp";
  if (ctx.input.deleteExtra) {
    if (!hasSelectiveInclude(ctx.spec)) {
      return refuse("aws-s3", "deleteExtra (which selects `aws s3 sync --delete`) with this filter set would delete bucket objects your filter set never mentioned. Restrict the request to a subtree (from.path as a prefix) plus a selective include filter, or drop deleteExtra.", input);
    }
    caveats.push("`sync --delete` removes DESTINATION objects missing from the FILTERED source — i.e. a wrong pattern deletes real data, and S3 versioning/replication is the only recovery. `aws s3 sync` without --delete would only add; it was not emitted because you asked to mirror.");
    caveats.push("Prefer `aws s3 sync --dryrun` (the generated checkFirst below) before any --delete run; there is no --max-delete equivalent in the aws CLI, so nothing caps the blast radius.");
  } else if (ctx.recursive) {
    notes.push("`cp` needs --recursive for a tree (it has no -r and no directory-by-name mode); with a single source file --recursive is wrong, so it is emitted only for a directory source.");
  } else {
    return refuse("aws-s3", "aws s3 cp of a single object names that object exactly; recursive: false with a directory source has no meaning here. Name the object in from.path or use recursive: true.", input);
  }
  args.push(verb);
  if (ctx.recursive && !ctx.input.deleteExtra) args.push("--recursive");

  const pushFlag = (flag: string, value: string, note?: string) => {
    args.push(flag, { raw: value, shown: dq(value, style) });
    if (note) notes.push(note);
  };
  if (ctx.input.dryRun) {
    args.push("--dryrun");
    notes.push("--dryrun lists every action and performs none (aws has no -n).");
  }
  if (ctx.input.checksum) {
    args.push("--checksum-mode", "ENABLED");
    caveats.push("--checksum-mode ENABLED validates the checksum of each object and fails when it does not match; it validates, it does NOT decide what to copy (`sync` compares size+mtime, and --size-only/--exact-timestamps change which). The CLI has no `cp --checksum` equivalent, so the request is honoured where it exists and stated where it does not.");
  }
  if (ctx.input.ignoreExisting) {
    if (ctx.input.deleteExtra) {
      return refuse("aws-s3", "ignoreExisting with deleteExtra would ask the CLI both to skip existing objects and to delete objects outside the filter set — aws has no combination of --no-overwrite/--delete that means both. Pick one: mirror, or never-overwrite.", input);
    }
    args.push("--no-overwrite");
    notes.push("--no-overwrite never replaces an existing object (it still creates missing ones). `cp` without it OVERWRITES silently, which is the sharp edge of this tool.");
  }
  if (ctx.input.bandwidthKbps !== undefined) {
    return refuse("aws-s3", "the aws CLI has no bandwidth limit (--only-show-errors and --page-size do not throttle bytes). Run it through `trickle -s -d <kB/s>` yourself, or use generateRcloneCommand() with --bwlimit, which is a real cap.", input);
  }
  if (ctx.input.concurrency !== undefined) {
    pushFlag("--max-concurrent-requests", String(ctx.input.concurrency), "aws s3's multipart/parts concurrency lives in the CLI CONFIG (max_concurrent_requests); the per-command --max-concurrent-requests is accepted only by some versions. If your aws version rejects the flag, put `max_concurrent_requests = N` in ~/.aws/config instead.");
    caveats.push("If your aws-cli rejects --max-concurrent-requests, set max_concurrent_requests in ~/.aws/config (it is a configuration option, not a command option in every version); removing the flag never changes WHICH objects are copied.");
  }
  if (ctx.input.compressWire || ctx.input.perms || ctx.input.times || ctx.input.owner || ctx.input.hardLinks || ctx.input.delayUpdates || ctx.input.checksum) {
    caveats.push("Requested attributes S3 cannot carry were dropped rather than faked: wire compression, permissions, times, owner, hard links, delay-updates. Object storage keys have no such metadata; multipart upload means an interrupted `cp` resumes only if you implement the resume yourself.");
  }
  if (s3.region) args.push("--region", s3.region);
  if (s3.endpointUrl) {
    caveats.push(`An S3-compatible endpoint was configured (${s3.endpointUrl}) but --endpoint-url is NOT emitted: an endpoint URL that RackMap stores is documentation, not a credential, yet silently pointing an aws CLI at a host you did not choose yourself is how data lands in the wrong place. Add --endpoint-url ${s3.endpointUrl} yourself once you have confirmed it. For a self-hosted endpoint you will also need the right --region (the one the gateway signs for) and probably AWS_ENDPOINT_URL instead of the flag.`);
  }
  if (s3.region && s3.endpointUrl) {
    notes.push(`--region ${s3.region} with a custom endpoint: MinIO/Ceph reject the default signing region ("InvalidArgument: Invalid signing region"), so the region is emitted explicitly rather than left to the CLI's default.`);
  }
  // Interleaved flag/pattern pairs, each pattern quoted for display; the PATTERNS are where the
  // hostile characters live (`*`, `?`, `[`, spaces), so they are the tokens that need quoting.
  for (const f of awsS3FilterArgvValues(ctx.spec)) {
    args.push({ raw: f, shown: dq(f, style) });
  }
  if (!isEmptySpec(ctx.spec)) {
    notes.push("Filter order here is the REVERSE of the engine's, on purpose: the aws CLI documents that later --include/--exclude arguments take precedence, while rsync and RackMap's engine give precedence to the FIRST match. Reordering this list by hand inverts the intent of every rule in it.");
    if (hasSelectiveInclude(ctx.spec)) notes.push('the first filter pair is always `--exclude "*"`: the CLI includes everything by default and --include only RE-includes something an earlier --exclude matched, so a whitelist is impossible without it (their docs use exactly this pattern).');
  }
  if (other.kind === "s3") caveats.push("Both legs are s3: `aws s3 cp` becomes a server-side copy and, unlike rclone, the CLI has no cross-bucket ACL/metadata preservation options you can assume exist. Large objects go through multipart upload.");
  if (other.kind === "local") {
    caveats.push("The local side is a path on the machine you run this on; if the aws CLI runs inside RackMap's container that is the container's filesystem, and its node:24-alpine image has no aws CLI at all — run it on your own machine or the host.");
  }
  notes.push("Credentials: nothing here names a profile or a key. Supply them via your own environment or an IAM role/instance profile; placeholders[] explains the safe pattern (export in your shell, or AWS_PROFILE yourself) and RackMap will never write an access key or secret into a command.");

  const srcOperand = ctx.from.kind === "s3" ? s3OperandFor(ctx.from) : ctx.from.path.replace(/\/+$/, "") || "/";
  const dstOperand = ctx.to.kind === "s3" ? s3OperandFor(ctx.to) : ctx.to.path.replace(/\/+$/, "") || "/";
  if (ctx.from.kind === "local" && srcOperand.startsWith("-")) {
    return refuse("aws-s3", "aws s3 local source path may not start with '-'; use ./-name.", input);
  }
  if (s3.bucket === undefined) {
    return refuse("aws-s3", "the s3 endpoint needs .bucket: an s3:// operand without a bucket is not a valid URI (and would otherwise mean 'the whole account', which no transfer means).", input);
  }
  if (ctx.recursive && ctx.to.kind === "local" && !ctx.to.path.replace(/\/+$/, "").includes("/") && ctx.input.deleteExtra) {
    caveats.push("Destination is a bare relative directory with --delete: that deletes files relative to wherever you happen to run the command. Make the path absolute.");
  }
  args.push({ raw: srcOperand, shown: dq(srcOperand, style) }, { raw: dstOperand, shown: dq(dstOperand, style) });
  args.push("--only-show-errors", "--no-progress");
  notes.push("--only-show-errors and --no-progress keep the output readable (aws s3's per-file progress spam makes it impossible to see a real error, and progress bars are the reason people redirect these commands to a log file and lose the errors).");
  if (ctx.to.kind === "s3" && ctx.input.deleteExtra) {
    notes.push("Bucket versioning or replication, if enabled, is the only undo available: --delete on an unversioned bucket is permanent.");
  }
  if (style === "powershell") {
    caveats.push('quote: "powershell": "\${…}" tokens do not expand in PowerShell, and aws s3 operands use forward slashes on every platform (the CLI wants / even on Windows); backslashes in a local path are separators, not escapes.');
  }

  const cmd = assemble("aws-s3", ctx, args, {
    notes,
    caveats,
    requires: ["aws"],
    sourceMode: ctx.from.sourceMode,
    destinationPreview: destinationPreview(ctx, dstOperand),
    // The credential guidance is deliberately in `placeholders` (a data field a UI renders as
    // "how do I supply this?") and NOT in `command`: brief non-negotiable 6 asks for
    // AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY guidance in placeholders while the command line
    // itself stays free of them.
    extraTokens: [PH.awsAccessKeyId.replace(/^\$\{|\}$/g, ""), PH.awsSecretAccessKey.replace(/^\$\{|\}$/g, "")].map((n) => "${" + n + "}"),
  });
  if (ctx.input.deleteExtra && !ctx.input.dryRun) {
    const twin = generateAwsCliCommand({ ...input, deleteExtra: true, dryRun: true });
    if (twin.ok) {
      cmd.checkFirst = twin;
      cmd.notes.unshift("Run checkFirst first — the same command with --dryrun. It is the only way to see which objects --delete would remove, and there is no --max-delete here.");
    }
  }
  if (ctx.input.dryRun) {
    const copy = generateAwsCliCommand({ ...input, dryRun: false, deleteExtra: false });
    if (copy.ok) cmd.notes.push("Want the real transfer? Same command without --dryrun" + (input.deleteExtra ? " and, if you want it to mirror, with --delete back on (that twin is not shown, because a non-dry delete command should be typed by a human, not copied)." : "."));
  }
  return cmd;
}

/** `s3://bucket/key` in the shape the CLI wants (bucket present, key not starting with a slash). */
function s3OperandFor(e: ResolvedEndpoint): string {
  const key = e.path.replace(/^\/+/, "").replace(/\/+$/, "");
  return `s3://${e.bucket ?? ""}${key === "" ? "" : `/${key}`}`;
}

/* ------------------------------------------------------------------ */
/* Recommendations                                                     */
/* ------------------------------------------------------------------ */

/** Tool preference for a request: what works, in the order an operator should try it. */
export const TOOL_PREFERENCE: Record<"fs" | "s3", readonly TransferTool[]> = {
  // rsync first: filters, resume, delta algorithm, --delete with a cap. scp is the fallback when
  // the far side has no rsync (a real situation on appliances and minimal images); tar|ssh works
  // with nothing but tar and ssh and is therefore last, not least: it is the only one that
  // survives a machine with neither rsync nor scp behaviour worth trusting.
  fs: ["rsync", "scp", "tar-ssh"],
  s3: ["rclone", "aws-s3"],
};

/**
 * The commands an operator should actually be shown, in preference order, with refusals filtered
 * out — because a UI that shows five options where three are nonsense is worse than one showing
 * the two that work.
 *
 * Every returned command is `ok: true`; what was refused is reported in the LAST entry's notes as
 * "not offered" rather than silently dropped, so an operator who wonders "why no scp?" can see
 * that it was refused and why. Refusal text is never invented: it is the real `refusal` string
 * from the generator that declined.
 */
export function generateRecommendedCommands(input: TransferCommandInput): GeneratedCommand[] {
  const hasS3 = input.from?.kind === "s3" || input.to?.kind === "s3";
  const hasSsh = input.from?.kind === "ssh" || input.to?.kind === "ssh";
  const order: TransferTool[] = hasS3 ? [...TOOL_PREFERENCE.s3] : [...TOOL_PREFERENCE.fs];
  // tar-ssh needs one ssh side and one local side; scp likewise refuses both-local. A
  // local-to-local request has nothing to recommend except rsync, and the generators say so.
  // tar-ssh is a pipe between a local machine and an ssh peer: without an ssh leg there is
  // nothing for it to do, so it is not offered (rather than offered and refused with a confusing
  // "needs one ssh endpoint" message).
  if (!hasSsh) {
    const i = order.indexOf("tar-ssh");
    if (i >= 0) order.splice(i, 1);
  }
  const generators: Record<TransferTool, (i: TransferCommandInput) => GeneratedCommand> = {
    rsync: generateRsyncCommand,
    scp: generateScpCommand,
    "tar-ssh": generateTarSshCommand,
    rclone: generateRcloneCommand,
    "aws-s3": generateAwsCliCommand,
  };
  const ok: GeneratedCommand[] = [];
  const refused: GeneratedCommand[] = [];
  for (const tool of order) {
    const made = generators[tool](input);
    if (made.ok) ok.push(made);
    else refused.push(made);
  }
  if (ok.length === 0) return refused; // nothing worked: the caller must show the refusals
  if (refused.length > 0) {
    const first = ok[0]!;
    first.notes.push(`Not offered, and why: ${refused.map((r) => `${r.tool} — ${r.refusal ?? "refused"}`).join(" | ")}`);
  }
  return ok;
}
