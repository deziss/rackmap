/**
 * T5 `file-transfer` — the TRUTH layer under
 * `POST /api/v1/files/roots/:ident/transfer-commands`.
 *
 * This is the only place in the transfer feature that decides WHAT a generated
 * command operates on. The command grammar itself lives in
 * `lib/file-transfer-cmd.ts` (fm-cmdgen) and is never re-implemented here: this
 * file turns a root id + a small client request into a `TransferCommandInput`
 * whose host / port / user / bucket / endpoint come from RACKMAP ROWS
 * (`Server` + credential metadata, `ObjectStoreConfig`) — never from the request.
 * The client contributes paths, direction and switches: nothing that could
 * steer a command toward a machine or a credential it was not entitled to.
 *
 * Why the split matters (docs/files.md "Moving files with your own tools"):
 *  - the generator refuses secret-shaped input but cannot know that
 *    `host: "attacker.example"` is a lie — only this layer can;
 *  - the SAME resolved truth is what the audit row records and what the dialog
 *    prints, so "what you saw is what it does" holds for endpoints as well as
 *    for filters (RESEARCH §8 gives that property for filters, §6 for
 *    placeholders).
 *
 * Honest-runtime rule (RESEARCH §1): RackMap's image (node:24-alpine) ships
 * none of rsync/scp/rclone/aws/tar, so every command here is "run it on your
 * machine or on the RackMap host". `containerMissingTools` is the machine-
 * readable form of that sentence for the UI callout — the API never presents a
 * command as something RackMap would run itself.
 */
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import { prisma } from "../db.js";
import { env } from "../env.js";
import { notFound, validationError } from "../lib/errors.js";
import type { AuditCtx } from "../lib/audit.js";
import { resolveTargetHost } from "../lib/target-resolver.js";
import { normalizePrefix } from "../lib/object-store.js";
import { redactEndpoint } from "./object-store/s3.js";
import { sanitizeRelativePath } from "../lib/files/paths.js";
import {
  generateAwsCliCommand,
  generateRecommendedCommands,
  generateRcloneCommand,
  generateRsyncCommand,
  generateScpCommand,
  generateTarSshCommand,
  looksLikeSecret,
  quoteForDisplay,
} from "../lib/file-transfer-cmd.js";
import type {
  GeneratedCommand,
  TransferCommandInput,
  TransferDirection,
  TransferEndpoint,
  TransferPlaceholder,
  TransferTool,
} from "../lib/file-transfer-cmd.js";
import type { FileRoot } from "@prisma/client";

/** Tools the client may ask for. `"auto"` = fm-cmdgen's own preference order. */
export type RequestedTool = "auto" | TransferTool;

/**
 * Binaries RackMap's own container does NOT ship — verified against
 * `apps/api/Dockerfile` (node:24-alpine + postgresql client + openssh-keygen) in
 * RESEARCH §1. `find`/`sort`/`date` are included because the `--files-from` pair
 * needs GNU find(1) where it runs, and Alpine's BusyBox `find` has no
 * `-newermt`; the generator states that too, this list is what lets the UI
 * answer "can RackMap run this itself?" with one lookup.
 */
const MISSING_IN_CONTAINER: readonly string[] = ["rsync", "scp", "rclone", "aws", "tar", "gzip", "find", "sort", "date"];

/** Active transfer tokens one user may hold at a time (mint-abuse bound). */
const MAX_LIVE_TRANSFER_TOKENS = 10;

/** Name prefix that identifies an ApiKey row as a transfer token. */
const TRANSFER_KEY_PREFIX = "files-transfer";

/* ------------------------------------------------------------------ */
/* Shared sanitizer — ONE source of truth for response and audit        */
/* ------------------------------------------------------------------ */

/**
 * The one redactor this feature uses. Deliberately not a local regex:
 * `looksLikeSecret()` is fm-cmdgen's own secret-shape detector — the same one
 * that refused the input — so "what we refuse to generate" and "what we refuse
 * to display or audit" cannot drift apart. The key-name redaction in
 * `lib/audit.ts` `redact()` still runs on top of this for every audit write.
 *
 * `docs/file-transfer-commands.md` states the generated text carries no secret
 * BY CONSTRUCTION (placeholders only); this function is what makes that
 * statement testable instead of aspirational. One exported function, used by the
 * route for BOTH the response DTO and the audit payload.
 */
/** RackMap's own placeholder vocabulary (file-transfer-cmd PH table). These are
 * NAMES, and the command-language only ever contains names — so they are
 * removed BEFORE the secret probe, never masked by it. Without this, the
 * generator's own `${RACKMAP_TOKEN}` text would redact itself and the operator
 * would copy `[redacted…]` into their shell. */
const PLACEHOLDER_OK = /\$\{(?:RACKMAP_[A-Z_]+|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY)\}/g;
/** curl's header SYNTAX with the placeholder as its value: `Authorization:` is
 * grammar here (looksLikeSecret's credential-assignment shape), and the VALUE
 * is the placeholder above. Anything else after `Bearer ` still trips the
 * bearer-token pattern — `Authorization: Bearer sk_live_…` gets redacted. */
const SAFE_AUTH_HEADER = /\bAuthorization\s*:\s*Bearer\s+\$\{RACKMAP_TOKEN\}/gi;

export function auditSafeText(text: string): string {
  const probe = text.replace(SAFE_AUTH_HEADER, "auth-header").replace(PLACEHOLDER_OK, "");
  return looksLikeSecret(probe) ? "[redacted:secret-shaped-text]" : text;
}

/** Same guard applied to a whole DTO: deep, cheap, and it never rewrites a path. */
function auditSafeDeep<T>(value: T): T {
  if (typeof value === "string") return auditSafeText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => auditSafeDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = auditSafeDeep(v);
    return out as unknown as T;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Endpoint truth                                                      */
/* ------------------------------------------------------------------ */

/** Display-facing projection of one endpoint (what the dialog labels the legs). */
export interface ResolvedEndpointInfo {
  kind: "ssh" | "local" | "s3";
  /** ssh only: the address RackMap itself connects to (`resolveTargetHost(ip)`). */
  host?: string;
  port?: number;
  user?: string;
  /** Absolute path (ssh/local) or object key/prefix (s3). */
  path: string;
  bucket?: string;
  region?: string | null;
  /** s3 only: endpoint scrubbed by the object-store path's own redactor. */
  endpoint?: string;
  /** Human label for the leg ("Server root: prod-logs", "Your machine", …). */
  label: string;
  /**
   * ssh only: basename of the key RackMap is configured with, so the operator
   * knows WHICH key to point `RACKMAP_SSH_KEY` at. Basename only — a container
   * path would be useless to them, and key contents are never read here.
   */
  keyBasename?: string | null;
  /** ssh only: does the inventory hold a vault-stored password (metadata only)? */
  passwordStored?: boolean;
}

export interface PeerRequest {
  kind: "ssh" | "local" | "s3";
  serverId?: number;
  path?: string;
  prefix?: string;
}

/** Peer ssh / peer local path: absolute, no `..`, no `//`, no shell syntax. */
function assertAbsolutePeerPath(p: string, where: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(p)) throw validationError(`${where} contains control characters`);
  if (!p.startsWith("/")) throw validationError(`${where} must be an absolute path on the machine it is read from`);
  if (p.includes("..") || p.includes("//")) throw validationError(`${where} must not contain ".." or "//"`);
  if (p.includes("$") || p.includes("~")) throw validationError(`${where} must be a literal path (no ~ and no shell variables)`);
  return p;
}

function tenantFilter(tenantId: number) {
  return tenantId ? { tenantId } : {};
}

/** The rows the ssh leg needs, fetched once per request (tenant-scoped). */
interface SshTruth {
  host: string;
  port: number;
  user: string;
  keyBasename: string | null;
  passwordStored: boolean;
  hostname: string;
}

/**
 * SSH truth, resolved the way `ssh.service.ts` resolves a connection:
 * address = `resolveTargetHost(server.ip)`, port + user from the `Server` row,
 * key = the BASENAME of `SSH_PRIVATE_KEY_PATH`, password = its EXISTS-fact only.
 * `passwordEnc` is never decrypted here: a generated command must not be able to
 * reveal what the vault holds, and it does not need it — the transport runs
 * `BatchMode=yes`, which refuses a password prompt by design.
 */
async function resolveSshTruth(serverId: number, tenantId: number): Promise<SshTruth> {
  const server = await prisma.server.findFirst({
    where: { id: serverId, ...tenantFilter(tenantId), deletedAt: null },
    select: { id: true, hostname: true, ip: true, username: true, sshPort: true, passwordEnc: true },
  });
  if (!server) throw notFound("Server");
  return {
    host: resolveTargetHost(server.ip),
    port: server.sshPort,
    user: server.username,
    keyBasename: env.SSH_PRIVATE_KEY_PATH ? path.basename(env.SSH_PRIVATE_KEY_PATH) : null,
    passwordStored: !!server.passwordEnc,
    hostname: server.hostname,
  };
}

function sshEndpoint(truth: SshTruth, absPath: string): TransferEndpoint {
  return {
    kind: "ssh",
    host: truth.host,
    user: truth.user,
    port: truth.port,
    // The placeholder token and nothing else. Never key material, never a path
    // inside this container, never a password (RESEARCH §6).
    identityPlaceholder: "${RACKMAP_SSH_KEY}",
    path: absPath,
  };
}

function sshInfo(truth: SshTruth, absPath: string, label: string): ResolvedEndpointInfo {
  // `hostname` is deliberately NOT the command operand (RackMap routes the ip);
  // it belongs in the label so a human can recognise the machine.
  return {
    kind: "ssh",
    host: truth.host,
    port: truth.port,
    user: truth.user,
    path: absPath,
    label,
    keyBasename: truth.keyBasename,
    passwordStored: truth.passwordStored,
  };
}

/** Object-store rows the s3 leg needs (credential columns never selected). */
interface S3Truth {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
}

/**
 * The S3 leg from `ObjectStoreConfig`: endpoint through `redactEndpoint()` (the
 * object-store path's own scrubber), key pinned INSIDE the store's configured
 * prefix exactly like `S3Vfs` pins a root, so no request can name a bucket or
 * reach outside the prefix. The access key id and the secret are never selected,
 * so no code path below can echo them.
 */
async function resolveS3Truth(s3ConfigId: number | undefined): Promise<S3Truth> {
  const cfg = await prisma.objectStoreConfig.findFirst({
    where: s3ConfigId == null ? { enabled: true } : { id: s3ConfigId },
    select: { id: true, endpoint: true, region: true, bucket: true, prefix: true, enabled: true },
  });
  if (!cfg) throw notFound("Object store configuration");
  if (!cfg.enabled) throw validationError("The object store this root points at is disabled");
  return { endpoint: cfg.endpoint, region: cfg.region, bucket: cfg.bucket, prefix: cfg.prefix };
}

/**
 * The generator refuses a `region` that is not AWS-shaped (MinIO and Ceph run
 * "auto" or arbitrary labels); omit the field rather than refuse the transfer —
 * both S3 tools work off the endpoint.
 */
function usableRegion(region: string): string | null {
  return /^[a-z]{2}(-[a-z]+)+-\d$/.test(region) ? region : null;
}

/** Absolute path for a local/ssh root leg: administered base + jailed rel path. */
function joinRootPath(base: string, rel: string): string {
  const b = base.replace(/\/+$/, "") || "/";
  return rel === "" ? b : `${b}/${rel}`;
}

/* ------------------------------------------------------------------ */
/* Plan                                                                */
/* ------------------------------------------------------------------ */

/** One generated command, addressed to the path it moves (multi-path request). */
export interface TransferCommandDto extends GeneratedCommand {
  /** Root-relative path this command moves ("" = the root itself). */
  relPath: string;
  /** A dry-run twin is emitted BEFORE its executable twin; the UI must not reorder. */
  variant: "dry-run" | "execute";
}

export interface TransferPlan {
  root: { id: number; slug: string; name: string; kind: FileRoot["kind"]; readOnly: boolean };
  direction: TransferDirection;
  sourceMode: "contents" | "directory";
  resolved: { root: ResolvedEndpointInfo; peer: ResolvedEndpointInfo };
  commands: TransferCommandDto[];
  /** Tools that declined, verbatim from the generator (never invented here). */
  refusals: Array<{ relPath: string; tool: TransferTool; refusal: string }>;
  /** Union of every command's `requires[]`. */
  requires: string[];
  /** Subset of `requires` that RackMap's own container image does not ship. */
  containerMissingTools: string[];
  preamble: string[];
  placeholders: TransferPlaceholder[];
  caveats: string[];
  destinationPreviews: string[];
  /** Present when `deleteExtra` was asked for: dry-run-first + the `--max-delete` bound. */
  deleteGuard: { requested: boolean; maxDelete: number | null; dryRunFirst: boolean } | null;
  httpPull: { url: string; curl: string; expiresInSeconds: number } | null;
  token: { ttlMinutes: number; scopeRole: "viewer"; shownOnce: true } | null;
  limits: { maxPaths: number; tokenTtlMinutes: number; tokenMintCap: number };
}

export interface TransferPlanRequest {
  rootRow: FileRoot;
  tenantId: number;
  direction: TransferDirection;
  paths: string[];
  peer: PeerRequest;
  sourceMode?: "contents" | "directory";
  tool?: RequestedTool;
  filters?: unknown;
  deleteExtra?: boolean;
  maxDelete?: number;
  checksum?: boolean;
  compressWire?: boolean;
  bandwidthKbps?: number;
  perms?: boolean;
  times?: boolean;
  owner?: boolean;
  delayUpdates?: boolean;
  ignoreExisting?: boolean;
  hardLinks?: boolean;
  filterStyle?: "auto" | "args" | "file" | "files-from";
  dryRun?: boolean;
  /** Public base URL of THIS RackMap instance (for the curl block). */
  baseUrl: string;
}

/** Legs for one path, built from already-resolved truth (no per-path queries). */
type LegBuilder = (rel: string) => { endpoint: TransferEndpoint; info: ResolvedEndpointInfo };

/**
 * Build the whole response payload. Throws `AppError` for request-level
 * nonsense (400/404 — the client is wrong) and returns `refusals[]` for
 * tool-level refusals, which are the generator's words, not ours.
 */
export async function buildTransferPlan(req: TransferPlanRequest): Promise<TransferPlan> {
  if (req.paths.length === 0) throw validationError("At least one path is required");
  if (req.paths.length > env.FILES_TRANSFER_MAX_PATHS) {
    // A 10 000-argument rsync line is not copy-pasteable; the cap is the UI's.
    throw validationError(`At most ${env.FILES_TRANSFER_MAX_PATHS} paths may be transferred per request (FILES_TRANSFER_MAX_PATHS)`);
  }
  // ONE sanitiser for every root-relative path — the same reject-based function the
  // VFS uses — so "a path the browser can list" == "a path a command may name", and
  // nothing else can be named. Throws VfsConflictError (→ 409) on traversal.
  const relPaths = [...new Set(req.paths.map((p) => sanitizeRelativePath(p).key))];

  const rootKind = req.rootRow.kind;
  const peer = req.peer;
  const caveats: string[] = [];
  const sourceMode = req.sourceMode ?? "contents";

  // ── RackMap-side leg (the peer leg is resolved further down) ────────────
  let buildRootLeg: LegBuilder;
  if (rootKind === "ssh") {
    const row = req.rootRow;
    if (row.serverId == null || !row.sshBasePath) throw validationError("This ssh root has no server or base path");
    const truth = await resolveSshTruth(row.serverId, req.tenantId);
    if (peer.kind === "ssh" && peer.serverId === row.serverId) {
      throw validationError("The peer is the same server this root lives on — that is a server-local copy, not a transfer");
    }
    const label = `Server root: ${row.name} (${truth.hostname})`;
    const basePath = row.sshBasePath;
    buildRootLeg = (rel) => {
      const abs = joinRootPath(basePath, rel);
      return { endpoint: sshEndpoint(truth, abs), info: sshInfo(truth, abs, label) };
    };
    caveats.push(
      "The ssh leg is the directory RackMap browses over sftp; the generated commands talk to the same host over plain ssh with a key YOU control (RACKMAP_SSH_KEY). RackMap's own key material never leaves the container, and no password is ever part of a command.",
    );
  } else if (rootKind === "local") {
    const row = req.rootRow;
    if (!row.localBasePath) throw validationError("This local root has no base path");
    if (peer.kind === "local") {
      // Both legs "local" is the one combination the container turns into a lie:
      // one path is inside it, the other is on the operator's laptop.
      throw validationError(
        "A local root with a local peer cannot be one command: one path lives inside RackMap's container and the other on your machine. Choose an ssh peer (your jump host or the server) so rsync/tar has two real ends, or use this dialog's direct HTTP download/upload.",
      );
    }
    const label = `RackMap storage: ${row.name}`;
    const basePath = row.localBasePath;
    buildRootLeg = (rel) => {
      const abs = joinRootPath(basePath, rel);
      return { endpoint: { kind: "local", path: abs }, info: { kind: "local", path: abs, label } };
    };
    // The honest local-vs-container story (docs/files.md#local-vs-container-paths).
    caveats.push(
      "A local root is a path INSIDE RackMap's container. On the RackMap host that is usually a bind-mounted directory: translate the path before running anything here (or use `docker cp`). RackMap never guesses the host path.",
    );
  } else {
    const row = req.rootRow;
    if (row.s3ConfigId == null) throw validationError("This s3 root has no object store configuration");
    if (peer.kind === "s3") throw validationError("Both legs are object storage — there is nothing for RackMap's own bucket to do in the middle");
    const truth = await resolveS3Truth(row.s3ConfigId);
    const region = usableRegion(truth.region);
    const endpoint = redactEndpoint(truth.endpoint);
    const rootPrefix = row.s3Prefix ?? "";
    const label = `Bucket root: ${row.name} (${truth.bucket})`;
    buildRootLeg = (rel) => {
      // Pin INSIDE the store's own prefix, the same composition S3Vfs uses, so a
      // request can neither leave the prefix nor name a different bucket.
      const inner = normalizePrefix(`${rootPrefix}/${rel}`.replace(/^\/+/, ""));
      const key = normalizePrefix(inner ? `${truth.prefix}/${inner}` : truth.prefix);
      return {
        endpoint: { kind: "s3", bucket: truth.bucket, ...(region ? { region } : {}), endpointUrl: endpoint, path: key },
        info: { kind: "s3", path: key, bucket: truth.bucket, region, endpoint, label },
      };
    };
    caveats.push(
      "Object-storage legs are named by bucket + prefix taken from RackMap's storage connection (endpoint shown without credentials) and referenced by a remote/profile NAME only: no access key, no secret, no invented --profile.",
    );
  }

  // ── peer leg ────────────────────────────────────────────────────────────
  let buildPeerLeg: LegBuilder;
  if (peer.kind === "ssh") {
    if (peer.serverId == null || !peer.path) throw validationError("An ssh peer needs serverId and an absolute path");
    const truth = await resolveSshTruth(peer.serverId, req.tenantId);
    const abs = assertAbsolutePeerPath(peer.path, "peer.path");
    buildPeerLeg = () => ({ endpoint: sshEndpoint(truth, abs), info: sshInfo(truth, abs, `Your server: ${truth.hostname}`) });
  } else if (peer.kind === "local") {
    if (!peer.path) throw validationError("A local peer needs an absolute path on the machine you will run the command on");
    const abs = assertAbsolutePeerPath(peer.path, "peer.path");
    buildPeerLeg = () => ({ endpoint: { kind: "local", path: abs }, info: { kind: "local", path: abs, label: "Your machine (where you run this)" } });
  } else {
    const truth = await resolveS3Truth(undefined);
    const peerPrefix = peer.prefix ?? "";
    const region = usableRegion(truth.region);
    const endpoint = redactEndpoint(truth.endpoint);
    buildPeerLeg = () => {
      const key = normalizePrefix(`${truth.prefix}/${peerPrefix}`.replace(/^\/+/, ""));
      return {
        endpoint: { kind: "s3", bucket: truth.bucket, ...(region ? { region } : {}), endpointUrl: endpoint, path: key },
        info: { kind: "s3", path: key, bucket: truth.bucket, region, endpoint, label: `Your bucket: ${truth.bucket}` },
      };
    };
    caveats.push("The peer bucket is RackMap's own configured storage connection: bucket, endpoint and prefix come from that row, never from this request.");
  }

  const rootIsSource = req.direction === "download";
  const commandCaveats = new Set<string>();

  // ── one generator call per path ─────────────────────────────────────────
  const commands: TransferCommandDto[] = [];
  const refusals: TransferPlan["refusals"] = [];
  for (const rel of relPaths) {
    const rootLeg = buildRootLeg(rel);
    const peerLeg = buildPeerLeg(rel);
    const rootSideIsSource = rootIsSource;
    const from = rootSideIsSource ? rootLeg.endpoint : peerLeg.endpoint;
    const to = rootSideIsSource ? peerLeg.endpoint : rootLeg.endpoint;
    const input: TransferCommandInput = {
      direction: req.direction,
      // The trailing-slash choice is an explicit UI value, never string trimming
      // (RESEARCH §7). It belongs to the SOURCE leg — the generator refuses it on
      // a destination — and S3 keys have no containers, so it is attached only
      // where it is legal and meaningful.
      from: { ...from, ...(rootSideIsSource && rootKind !== "s3" ? { sourceMode } : {}) },
      to,
      filters: req.filters ?? null,
      checksum: req.checksum,
      compressWire: req.compressWire,
      bandwidthKbps: req.bandwidthKbps,
      perms: req.perms,
      times: req.times,
      owner: req.owner,
      delayUpdates: req.delayUpdates,
      ignoreExisting: req.ignoreExisting,
      hardLinks: req.hardLinks,
      filterStyle: req.filterStyle,
      deleteExtra: req.deleteExtra,
      maxDelete: req.maxDelete,
      dryRun: req.dryRun,
    };
    const made = req.tool && req.tool !== "auto" ? [generatorFor(req.tool)(input)] : generateRecommendedCommands(input);
    for (const g of made) {
      if (!g.ok) {
        refusals.push({ relPath: rel, tool: g.tool, refusal: g.refusal ?? "refused" });
        continue;
      }
      for (const c of g.caveats) commandCaveats.add(c);
      const twin = g.checkFirst && g.checkFirst.ok ? g.checkFirst : undefined;
      // RESEARCH §7: `--delete` ships dry-run-first. Flattening the twin into the
      // list (instead of nesting it) means a UI that renders commands
      // top-to-bottom cannot get the safety order wrong; `variant` carries the
      // distinction for styling and for the tests.
      if (twin) commands.push({ ...twin, checkFirst: undefined, relPath: rel, variant: "dry-run" });
      commands.push({ ...g, checkFirst: twin, relPath: rel, variant: req.dryRun ? "dry-run" : "execute" });
    }
  }

  if (commands.length === 0) {
    // Everything refused: refusals[] IS the answer. No command is invented to
    // fill the gap (fm-cmdgen keeps `command`/`argv` empty for the same reason).
    caveats.push(
      "No tool could satisfy this request. Every entry in refusals[] is the generator's own reason — usually a filter set rsync/scp cannot express, or a leg pair with no tool in common.",
    );
  }

  const requires = [...new Set(commands.flatMap((c) => c.requires))];
  const containerMissingTools = requires.filter((r) => MISSING_IN_CONTAINER.includes(r));
  const preamble = [...new Set(commands.flatMap((c) => c.preamble))];
  const placeholders = dedupePlaceholders(commands.flatMap((c) => c.placeholders));

  if (containerMissingTools.length > 0) {
    caveats.push(
      `RackMap's own container does not ship ${containerMissingTools.join(", ")} (node:24-alpine). Run these commands on your own machine, on the RackMap HOST outside the container, or on the ssh peer. RackMap does not run them for you.`,
    );
  }
  if (rootKind === "local" && rootIsSource) {
    caveats.push(
      "For a local root the direct HTTP download (this dialog's Download tab) is usually the shortest path: no tool to install, one audited request, bytes over the connection you already have.",
    );
  }

  const deleteGuard = req.deleteExtra
    ? {
        requested: true,
        maxDelete: req.maxDelete ?? 200,
        // True when an executable `--delete` command exists — the dry-run twins
        // that precede it in commands[] are what must be run first.
        dryRunFirst: commands.some((c) => c.variant === "execute" && c.argv.includes("--delete")),
      }
    : null;

  // Every kind answers GET /r/:ident/download (s3 is streamed through RackMap's
  // own T3-B credentials — the bucket key never crosses the wire), so the HTTP
  // pull block and its short-lived token exist for s3 roots too. For a bucket
  // with thousands of objects the generated rclone/aws commands are still the
  // better tool for a tree; the dialog shows both and says so.
  const httpPull = buildHttpPull(req.baseUrl, req.rootRow.slug, relPaths);
  const token = { ttlMinutes: env.FILES_TRANSFER_TOKEN_TTL_MIN, scopeRole: "viewer" as const, shownOnce: true as const };
  const first = relPaths[0] ?? "";

  return auditSafeDeep<TransferPlan>({
    root: { id: req.rootRow.id, slug: req.rootRow.slug, name: req.rootRow.name, kind: req.rootRow.kind, readOnly: req.rootRow.readOnly },
    direction: req.direction,
    sourceMode,
    resolved: { root: buildRootLeg(first).info, peer: buildPeerLeg(first).info },
    commands,
    refusals,
    requires,
    containerMissingTools,
    preamble,
    placeholders,
    caveats: [...caveats, ...commandCaveats],
    destinationPreviews: [...new Set(commands.map((c) => c.destinationPreview).filter((d): d is string => !!d))],
    deleteGuard,
    httpPull,
    token,
    limits: {
      maxPaths: env.FILES_TRANSFER_MAX_PATHS,
      tokenTtlMinutes: env.FILES_TRANSFER_TOKEN_TTL_MIN,
      tokenMintCap: MAX_LIVE_TRANSFER_TOKENS,
    },
  });
}

function generatorFor(tool: TransferTool): (input: TransferCommandInput) => GeneratedCommand {
  const map: Record<TransferTool, (i: TransferCommandInput) => GeneratedCommand> = {
    rsync: generateRsyncCommand,
    scp: generateScpCommand,
    "tar-ssh": generateTarSshCommand,
    rclone: generateRcloneCommand,
    "aws-s3": generateAwsCliCommand,
  };
  return map[tool];
}

function dedupePlaceholders(list: TransferPlaceholder[]): TransferPlaceholder[] {
  const out: TransferPlaceholder[] = [];
  const seen = new Set<string>();
  for (const p of list) {
    if (seen.has(p.token)) continue;
    seen.add(p.token);
    out.push(p);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* HTTP pull block — the one leg fm-cmdgen does not generate           */
/* ------------------------------------------------------------------ */

/**
 * `file-transfer-cmd.ts` generates commands for EXTERNAL binaries; RackMap's own
 * HTTP route is not one of them, so the pull line is composed here. Quoting
 * still comes from the generator's `quoteForDisplay()`, so display semantics
 * cannot fork into a second convention, and the token stays the
 * `${RACKMAP_TOKEN}` PLACEHOLDER: this function cannot see a token value (the
 * dialog mints one through the API-keys seam and the operator exports it) — the
 * same discipline `docs/file-transfer-commands.md` states for `RACKMAP_SSH_KEY`.
 */
function buildHttpPull(baseUrl: string, slug: string, relPaths: string[]): TransferPlan["httpPull"] {
  const one = relPaths[0] ?? "";
  const origin = baseUrl.replace(/\/+$/, "");
  const url = `${origin}/api/v1/files/r/${encodeURIComponent(slug)}/download?path=${encodeURIComponent(one)}`;
  const out = quoteForDisplay(one.split("/").filter(Boolean).pop() || "download");
  const curl = [
    // -fL: fail on HTTP errors instead of writing the JSON error body into a
    // file; --fail-with-body keeps the server's reason on stderr; with --retry,
    // --retry-all-errors makes a flaky link or a 429 self-healing. (An older
    // curl without --fail-with-body still works: drop that one flag.)
    "curl -fL --fail-with-body --retry 3 --retry-all-errors",
    // Bearer, never a cookie: a session cookie pasted into a shell history line
    // is a hijackable credential with hours of life left.
    '-H "Authorization: Bearer ${RACKMAP_TOKEN}"',
    `-o ${out}`,
    quoteForDisplay(url),
  ].join(" \\\n  ");
  return { url, curl, expiresInSeconds: env.FILES_TRANSFER_TOKEN_TTL_MIN * 60 };
}

/* ------------------------------------------------------------------ */
/* Short-lived transfer token (existing API-keys seam, no new table)   */
/* ------------------------------------------------------------------ */

export interface MintedTransferToken {
  /** The ONLY time this value exists outside the database. */
  token: string;
  tokenId: string;
  /** Public 10-char prefix — safe to display and to audit. */
  start: string;
  scopeRole: string;
  expiresAt: string;
  ttlMinutes: number;
  /** How to take it away early (same seam as Profile → API tokens). */
  revoke: string;
}

const ROLE_RANK: Record<string, number> = { viewer: 0, editor: 1, admin: 2 };

/**
 * Mint a transfer token by writing an `ApiKey` row through exactly the seam
 * `POST /api-keys` uses (sha256 at rest; `enabled` / `expiresAt` / `deletedAt`
 * honoured by `apiKeyAuth`; effective role = the lower of key scope and owner).
 * No new table, no new auth path: the docs say "RackMap mints a short-lived
 * token through the same API-token seam", and this is that sentence.
 *
 * Limits, each pinned by a test in `file-transfer-api.test.ts`:
 *  - TTL = `FILES_TRANSFER_TOKEN_TTL_MIN` (default 15, env-bounded to 1440): a
 *    transfer credential that outlives the transfer is a standing secret.
 *  - `scopeRole` is `viewer` — the role holding file:read + file:download —
 *    never the minter's role, so a lost token is not an admin credential.
 *  - at most {@link MAX_LIVE_TRANSFER_TOKENS} live transfer tokens per user.
 *  - the raw value is returned exactly ONCE and is never audited; the audit row
 *    carries the public `start` prefix, the scope and the expiry only.
 *  - NOT one-use: `apiKeyAuth` counts requests best-effort, so the honest
 *    description is "short-lived and revocable" — `docs/files.md` says exactly
 *    that, and the response hands back the `revoke` path.
 */
export async function mintTransferToken(args: {
  userId: string;
  ownerRole: string;
  rootSlug: string;
}): Promise<{ minted: MintedTransferToken; audit: { tokenId: string; start: string; scopeRole: string; expiresAt: string } }> {
  const ownerRank = ROLE_RANK[args.ownerRole] ?? 0;
  // A key is a CEILING, never a promotion (the same rule the keys route applies).
  const scopeRole = (ROLE_RANK.viewer ?? 0) <= ownerRank ? "viewer" : args.ownerRole;
  const ttlMin = env.FILES_TRANSFER_TOKEN_TTL_MIN;

  const live = await prisma.apiKey.count({
    where: {
      userId: args.userId,
      name: { startsWith: TRANSFER_KEY_PREFIX },
      deletedAt: null,
      enabled: true,
      expiresAt: { gt: new Date() },
    },
  });
  if (live >= MAX_LIVE_TRANSFER_TOKENS) {
    throw validationError(`Too many live transfer tokens (${live}/${MAX_LIVE_TRANSFER_TOKENS}). Revoke one at Profile → API tokens and retry.`);
  }

  const raw = "sk_" + randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(raw).digest("hex");
  const start = raw.slice(0, 10);
  const id = randomBytes(12).toString("hex");
  const expiresAt = new Date(Date.now() + ttlMin * 60_000);
  const name = `${TRANSFER_KEY_PREFIX} ${args.rootSlug} ${id.slice(0, 8)}`;

  await prisma.apiKey.create({ data: { id, name, key: hash, start, userId: args.userId, scopeRole, expiresAt } });

  return {
    minted: { token: raw, tokenId: id, start, scopeRole, expiresAt: expiresAt.toISOString(), ttlMinutes: ttlMin, revoke: `DELETE /api/v1/api-keys/${id}` },
    audit: { tokenId: id, start, scopeRole, expiresAt: expiresAt.toISOString() },
  };
}
