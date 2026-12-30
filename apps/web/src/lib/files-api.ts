import type { AccessCheckResult, FilePermissions, FilePermissionsResult, FilePermissionsUpdateInput } from "@inv/shared";
import { ApiError, apiFetch } from "./api";
import { getStoredTenant } from "./tenant-store";

/**
 * Files (T5) client: the FileRoot control plane and the read plane.
 *
 * The types below MIRROR apps/api/src/services/files.service.ts and
 * apps/api/src/lib/files/types.ts by hand (the repo does not share VFS types
 * through @inv/shared yet — wave 2 may move them). If the API shape changes,
 * these are the lines to change with it; the kind/capability semantics are
 * documented once, on the API side, in lib/files/types.ts.
 */

export type RootKind = "local" | "s3" | "ssh";

export interface FileRootDto {
  id: number;
  name: string;
  slug: string;
  kind: RootKind;
  enabled: boolean;
  readOnly: boolean;
  sortOrder: number;
  note: string | null;
  localBasePath: string | null;
  s3ConfigId: number | null;
  s3Prefix: string | null;
  serverId: number | null;
  serverName: string | null;
  sshBasePath: string | null;
  lastProbeAt: string | null;
  lastProbeStatus: string | null;
  lastProbeMessage: string | null;
  createdAt: string;
  updatedAt: string;
  capabilities: {
    write: boolean;
    ranges: boolean;
    virtualDirs: boolean;
    cas: boolean;
    external: { where: "rackmap" | "remote-host"; neededFor: string }[];
  };
  /** local roots only: the stored base still satisfies FILES_ROOT_ALLOW_DIRS. */
  baseAllowed: boolean;
}

/** Mirrors VfsEntry. `path` is the NFC key; render `name` (also NFC). */
export interface VfsEntry {
  path: string;
  utf8Name: string;
  name: string;
  type: "file" | "dir";
  /** Synthesized s3 prefix: bytes/mtime/etag are null, never fabricated. */
  virtualDir: boolean;
  bytes: number | null;
  /** ISO-8601 or null. */
  mtime: string | null;
  etag: string | null;
  symlink: boolean;
  symlinkTarget: string | null;
  mimeType: string | null;
  /** Mode and ownership; absent on s3. Names are null when only ids are known. */
  posix?: { mode: string; uid: number; gid: number; owner: string | null; group: string | null };
}

export interface BrowseListResponse {
  root: Pick<FileRootDto, "id" | "slug" | "name" | "kind" | "readOnly" | "enabled">;
  dir: string;
  entries: VfsEntry[];
  nextToken: string | null;
}

export interface BrowseStatResponse {
  root: BrowseListResponse["root"];
  entry: VfsEntry;
}

/* ── fm-search: bounded name search + filters (GET /r/:ident/search) ─────── */

/** Narrower than VfsEntry: a live walk cannot cheaply know etags or symlink targets. */
export interface SearchResultEntry {
  path: string;
  name: string;
  type: "file" | "dir";
  bytes: number | null;
  mtime: string | null;
  symlink: boolean;
  virtualDir: boolean;
  mimeType: string | null;
}

export interface BrowseSearchResponse {
  root: BrowseListResponse["root"];
  dir: string;
  query: string;
  entries: SearchResultEntry[];
  /** Present while more of the tree is unexplored. null = search finished. */
  nextCursor: string | null;
  /** True when a server budget stopped the walk: "not everything was searched". */
  budgetStopped: boolean;
  dirsScanned: number;
  filesScanned: number;
  truncatedDirs: number;
}

export interface BrowseSearchInput {
  dir: string;
  q?: string;
  type?: string;
  ext?: string;
  minBytes?: number;
  maxBytes?: number;
  mtimeAfter?: string;
  hidden?: boolean;
  sort?: string;
  limit?: number;
  cursor?: string;
}

export function browseSearch(ident: string, input: BrowseSearchInput): Promise<BrowseSearchResponse> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(input)) if (v !== undefined && v !== "") q.set(k, String(v));
  return apiFetch<BrowseSearchResponse>(`/api/v1/files/r/${encodeURIComponent(ident)}/search?${q}`);
}

export interface BrowseTreeResponse {
  root: BrowseListResponse["root"];
  path: string;
  entries: VfsEntry[];
  truncated: boolean;
}

export interface RootsDefaults {
  allowDirs: { path: string; exists: boolean }[];
  s3Configs: { id: number; bucket: string; prefix: string; label: string }[];
  sshServers: { id: number; hostname: string; ip: string; hasStoredPassword: boolean }[];
  defaults: { readOnly: boolean; enabled: boolean };
}

export interface FileRootInput {
  name: string;
  slug?: string;
  enabled?: boolean;
  readOnly?: boolean;
  sortOrder?: number;
  note?: string | null;
  kind: RootKind;
  localBasePath?: string;
  s3ConfigId?: number;
  s3Prefix?: string;
  serverId?: number;
  sshBasePath?: string;
}

export const filesKeys = {
  all: ["files"] as const,
  permissions: (ident: string, path: string, asRoot: boolean) => ["files", "permissions", ident, path, asRoot] as const,
  roots: () => ["files", "roots"] as const,
  defaults: () => ["files", "roots", "defaults"] as const,
  /**
   * `hidden` is part of the identity of the result, not a modifier of it:
   * `browseList` sends `?hidden=true`, which returns dotfiles. Keying without it
   * meant the "show hidden" toggle re-ran the queryFn against a cache entry that
   * already existed, so React Query served the previous (hidden-less) listing and
   * the switch appeared to do nothing.
   */
  list: (ident: string, dir: string, token?: string, hidden = false) =>
    ["files", "list", ident, dir, token ?? "", hidden ? "hidden" : ""] as const,
  stat: (ident: string, path: string) => ["files", "stat", ident, path] as const,
};

export function fetchFileRoots(): Promise<{ roots: FileRootDto[] }> {
  return apiFetch<{ roots: FileRootDto[] }>("/api/v1/files/roots");
}

export function fetchRootsDefaults(): Promise<RootsDefaults> {
  return apiFetch<RootsDefaults>("/api/v1/files/roots/defaults");
}

export function createFileRoot(input: FileRootInput): Promise<FileRootDto> {
  return apiFetch<FileRootDto>("/api/v1/files/roots", { method: "POST", body: JSON.stringify(input) });
}

export function updateFileRoot(ident: string, patch: Partial<FileRootInput>): Promise<FileRootDto> {
  return apiFetch<FileRootDto>(`/api/v1/files/roots/${encodeURIComponent(ident)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteFileRoot(ident: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/v1/files/roots/${encodeURIComponent(ident)}`, { method: "DELETE" });
}

export function probeFileRoot(ident: string): Promise<{ status: "ok" | "error"; message: string | null; sample: number; root: FileRootDto }> {
  return apiFetch(`/api/v1/files/roots/${encodeURIComponent(ident)}/probe`, { method: "POST" });
}

export function browseList(ident: string, dir: string, token?: string, hidden = false): Promise<BrowseListResponse> {
  const q = new URLSearchParams({ dir });
  if (token) q.set("token", token);
  if (hidden) q.set("hidden", "true");
  return apiFetch<BrowseListResponse>(`/api/v1/files/r/${encodeURIComponent(ident)}/list?${q}`);
}

export function browseDownloadUrl(ident: string, path: string): string {
  // Plain GET URL: sessions ride the cookie, so <a href> / window.open work.
  return `/api/v1/files/r/${encodeURIComponent(ident)}/download?path=${encodeURIComponent(path)}`;
}

/* ── fm-view: inline preview + read-only mounts ─────────────────────────── */

/** Same URL for `GET` (inline bytes) and `HEAD` (size/type probes). */
export function browsePreviewUrl(ident: string, path: string): string {
  return `/api/v1/files/r/${encodeURIComponent(ident)}/preview?path=${encodeURIComponent(path)}`;
}

export type MountTransport = "ok" | "partial" | "error";

/** A mounted real filesystem (df row enriched by lsblk). "Browse" applies to these. */
export interface ServerMountEntry {
  device: string;
  fstype: string;
  mountpoint: string | null;
  sizeBytes: number | null;
  usedBytes: number | null;
  availBytes: number | null;
  usePct: number | null;
  kind: "filesystem";
}

/** lsblk metadata row. NEVER browsable — displayed, with that stated in the UI. */
export interface ServerDeviceEntry {
  device: string;
  fstype: string;
  mountpoint: string | null;
  sizeBytes: number | null;
  deviceType: string;
  browsable: false;
}

export interface ServerMountsResponse {
  target: { id: number; hostname: string };
  transport: MountTransport;
  probedAt: string;
  cached: boolean;
  dfOk: boolean;
  lsblkOk: boolean;
  note: string | null;
  entries: ServerMountEntry[];
  devices: ServerDeviceEntry[];
}

export function fetchServerMounts(serverId: number, refresh = false): Promise<ServerMountsResponse> {
  return apiFetch<ServerMountsResponse>(`/api/v1/files/servers/${serverId}/mounts${refresh ? "?refresh=true" : ""}`);
}

/**
 * Client-side join of mounts ↔ registered roots: a mount is "browsable" only
 * when an ADMIN has registered an ssh root whose base path IS that mountpoint.
 * Lives client-side because the roots list is already cached by RootPicker's
 * query — and because the API refuses to browse anything by construction.
 */
export function findBrowsableRoot(_resp: ServerMountsResponse, roots: FileRootDto[]): Map<string, FileRootDto> {
  const byPath = new Map<string, FileRootDto>();
  for (const r of roots) {
    if (r.kind === "ssh" && r.enabled && r.sshBasePath) byPath.set(r.sshBasePath, r);
  }
  return byPath;
}

/* ── T5-FM-EDIT: editor + versions client ─────────────────────────────────────
 * Shapes mirror apps/api/src/modules/files/edit.routes.ts. Errors are thrown
 * as ApiError (apiFetch) with `status` + parsed body under `.body` when the
 * route shipped one — the editor branches on 428/409 payloads, so it must not
 * lose the JSON. Check apiFetch's error contract before changing this.
 */

export interface EditorTextResponse {
  root: { id: number; slug: string; name: string };
  path: string;
  text: string;
  /** Our pointer token `sha256:<hex>`; null = never versioned (blind create is legal). */
  etag: string | null;
  bytes: number;
  truncated: boolean;
  /** True for ?versionId reads and detected external edits. */
  stale: boolean;
  mtime: string | null;
  maxBytes: number;
}

export interface SaveResponse {
  status: "saved" | "unchanged" | "debounced" | "already";
  versionId: number | null;
  seq: number | null;
  etag: string | null;
  bytes: number;
  restoredFrom?: number;
  deleteMarker?: boolean;
}

export interface ConflictBody {
  error: { code: string; message: string; yourHash?: string | null; currentHash?: string | null; currentVerId?: number | null };
}

export interface VersionRow {
  id: number;
  seq: number;
  op: "put" | "restore" | "delete-marker";
  bytes: number;
  contentHash: string | null;
  authorId: string;
  authorKind: string;
  causeVerId: number | null;
  keepForever: boolean;
  createdAt: string;
  current: boolean;
  deleted: boolean;
}

export interface VersionsResponse {
  entry: { currentVerId: number | null; contentHash: string | null; bytes: number | null; remoteMtime: string | null; displayPath: string; updatedAt: string } | null;
  versions: VersionRow[];
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface DiffResponse {
  oldFileName: string;
  newFileName: string;
  hunks: DiffHunk[];
  added: number;
  removed: number;
  truncated: boolean;
  identical: boolean;
  a: { id: number; seq: number; contentHash: string; bytes: number };
  b: { id: number; seq: number; contentHash: string; bytes: number };
}

export function editText(ident: string, path: string, versionId?: number): Promise<EditorTextResponse> {
  const q = new URLSearchParams({ path });
  if (versionId != null) q.set("versionId", String(versionId));
  return apiFetch<EditorTextResponse>(`/api/v1/files/r/${encodeURIComponent(ident)}/text?${q}`);
}

export function saveText(ident: string, path: string, content: string, ifMatch?: string | null): Promise<SaveResponse> {
  return apiFetch<SaveResponse>(`/api/v1/files/r/${encodeURIComponent(ident)}/text?path=${encodeURIComponent(path)}`, {
    method: "PUT",
    headers: ifMatch ? { "If-Match": ifMatch } : undefined,
    body: JSON.stringify({ content }),
  });
}

export function deleteFileText(ident: string, path: string): Promise<SaveResponse & { deleteMarker: boolean }> {
  return apiFetch(`/api/v1/files/r/${encodeURIComponent(ident)}/text?path=${encodeURIComponent(path)}`, { method: "DELETE" });
}

export function fetchVersions(ident: string, path: string, limit = 100): Promise<VersionsResponse> {
  const q = new URLSearchParams({ path, limit: String(limit) });
  return apiFetch<VersionsResponse>(`/api/v1/files/r/${encodeURIComponent(ident)}/versions?${q}`);
}

export function fetchDiff(ident: string, path: string, a: number, b: number): Promise<DiffResponse> {
  const q = new URLSearchParams({ path, a: String(a), b: String(b) });
  return apiFetch<DiffResponse>(`/api/v1/files/r/${encodeURIComponent(ident)}/versions/diff?${q}`);
}

export function versionRawUrl(ident: string, verId: number, path: string): string {
  return `/api/v1/files/r/${encodeURIComponent(ident)}/versions/${verId}/raw?path=${encodeURIComponent(path)}`;
}

export function restoreVersion(ident: string, verId: number, path: string): Promise<SaveResponse> {
  return apiFetch(`/api/v1/files/r/${encodeURIComponent(ident)}/versions/${verId}/restore?path=${encodeURIComponent(path)}`, { method: "POST" });
}

export function pinVersion(ident: string, path: string, versionId: number, keepForever: boolean): Promise<{ id: number; keepForever: boolean }> {
  return apiFetch(`/api/v1/files/r/${encodeURIComponent(ident)}/versions/pin`, {
    method: "POST",
    body: JSON.stringify({ path, versionId, keepForever }),
  });
}

export function versionHistoryKey(ident: string, path: string) {
  return [...filesKeys.all, "versions", ident, path] as const;
}

/* ── T5-FM-TRANSFER: generated commands + pull token client ─────────────────
 * Shapes mirror apps/api/src/services/file-transfer.service.ts by hand, like
 * every other block in this file. Two rules that mirror API-side invariants:
 *  - nothing endpoint-shaped (host/user/port/bucket/endpoint) is ever sent:
 *    the API resolves legs from RackMap rows, and a stray key 400s;
 *  - commands arrive in RUN ORDER (dry-run twins immediately before their
 *    executable twin). `variant` labels them; never re-sort this array.
 */

export type TransferTool = "rsync" | "scp" | "tar-ssh" | "rclone" | "aws-s3";
export type TransferDirection = "download" | "upload";

/** The three peer shapes the route's discriminated union accepts — mirrors peerZ. */
export type TransferPeerRequest =
  | { kind: "ssh"; serverId: number; path: string }
  | { kind: "local"; path: string }
  | { kind: "s3"; prefix?: string };

export interface TransferRequestBody {
  direction: TransferDirection;
  path?: string;
  paths?: string[];
  peer: TransferPeerRequest;
  sourceMode?: "contents" | "directory";
  tool?: "auto" | TransferTool;
  /** Raw filter spec (same engine the file view uses — RESEARCH §8). */
  filters?: unknown;
  deleteExtra?: boolean;
  maxDelete?: number;
  checksum?: boolean;
  compressWire?: boolean;
  /** kB/s — rsync --bwlimit units; convert Mbps at the UI edge. */
  bandwidthKbps?: number;
  perms?: boolean;
  times?: boolean;
  owner?: boolean;
  delayUpdates?: boolean;
  ignoreExisting?: boolean;
  hardLinks?: boolean;
  filterStyle?: "auto" | "args" | "file" | "files-from";
  dryRun?: boolean;
}

export interface TransferPlaceholder {
  token: string;
  why: string;
  howToGet: string;
}

export interface TransferCommand {
  tool: TransferTool;
  command: string;
  display: string;
  argv: string[];
  whereToRun: string;
  notes: string[];
  caveats: string[];
  placeholders: TransferPlaceholder[];
  requires: string[];
  preamble: string[];
  sourceMode?: "contents" | "directory";
  destinationPreview: string;
  /** Kept for completeness; the service FLATTENS twins into `commands[]`. */
  checkFirst?: unknown;
  ok: true;
  relPath: string;
  variant: "dry-run" | "execute";
}

export interface TransferPlan {
  root: { id: number; slug: string; name: string; kind: RootKind; readOnly: boolean };
  direction: TransferDirection;
  sourceMode: "contents" | "directory";
  resolved: { root: ResolvedEndpointInfo; peer: ResolvedEndpointInfo };
  commands: TransferCommand[];
  refusals: { relPath: string; tool: TransferTool; refusal: string }[];
  requires: string[];
  /** Machine-readable "RackMap cannot run this itself" — drives the callout. */
  containerMissingTools: string[];
  preamble: string[];
  placeholders: TransferPlaceholder[];
  caveats: string[];
  destinationPreviews: string[];
  deleteGuard: { requested: boolean; maxDelete: number | null; dryRunFirst: boolean } | null;
  httpPull: { url: string; curl: string; expiresInSeconds: number } | null;
  token: { ttlMinutes: number; scopeRole: "viewer"; shownOnce: true } | null;
  limits: { maxPaths: number; tokenTtlMinutes: number; tokenMintCap: number };
}

export interface ResolvedEndpointInfo {
  kind: "ssh" | "local" | "s3";
  host?: string;
  port?: number;
  user?: string;
  path: string;
  bucket?: string;
  region?: string | null;
  endpoint?: string;
  label: string;
  keyBasename?: string | null;
  passwordStored?: boolean;
}

export interface TransferTokenResponse {
  rootSlug: string;
  token: string;
  tokenId: string;
  start: string;
  scopeRole: string;
  expiresAt: string;
  ttlMinutes: number;
  /** "DELETE /api/v1/api-keys/<id>" — revoke early like any API token. */
  revoke: string;
}

export function fetchTransferCommands(ident: string, body: TransferRequestBody): Promise<TransferPlan> {
  return apiFetch<TransferPlan>(`/api/v1/files/roots/${encodeURIComponent(ident)}/transfer-commands`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function mintTransferToken(ident: string): Promise<TransferTokenResponse> {
  return apiFetch<TransferTokenResponse>(`/api/v1/files/roots/${encodeURIComponent(ident)}/transfer-token`, { method: "POST" });
}


/** fm-ops archive download (browse ignores unknown params today, so the menu
 * item is GATED on `dirArchive` until fm-ops merges — see transfer-dialog-core). */
export function browseArchiveUrl(ident: string, dir: string): string {
  const q = new URLSearchParams({ path: dir, as: "dir.tar.gz" });
  return `/api/v1/files/r/${encodeURIComponent(ident)}/download?${q}`;
}

/* ── T5-FM-OPS: mutation plane client ─────────────────────────────────────
 * Mirrors apps/api/src/modules/files/mutate.routes.ts. Status codes:
 * 200 single success · 201 created · 207 per-item truth (MULTI_STATUS: the
 * body ALWAYS carries the full results array — never treat 207 as failure,
 * walk the items) · 4xx/5xx throw ApiError with the parsed body preserved.
 * `atomic:false` on copy/move/rename means an s3 prefix walk: it completed
 * but was NOT one operation — surfaces verbatim in the dialogs.
 */

export interface OpResult {
  op: string;
  ok: boolean;
  path: string;
  atomic?: boolean;
  partial?: boolean;
  bytes?: number;
  error?: { code: string; message: string };
  skipped?: { name: string; reason: string }[];
}

export interface MoveCopyResult extends OpResult {
  from: string;
  to: string;
}

export interface ResultsEnvelope {
  results: OpResult[];
}

export interface CompressResult {
  op: "compress";
  ok: boolean;
  path: string;
  format: string;
  bytes: number;
  files: number;
  dirs: number;
  atomic: boolean;
  skipped: { name: string; reason: string }[];
  sourceBytes: number;
}

export interface ExtractResult {
  op: "extract";
  archive: string;
  dest: string;
  dryRun: boolean;
  format: string | null;
  container: string | null;
  entries: number;
  dirs: number;
  totalBytes: number;
  skipped: { name: string; reason: string }[];
  duplicates: string[];
  ok: boolean;
  /** dryRun answer only. */
  written?: boolean;
  /** Real write only (ExtractWriteResult fields). */
  files?: number;
  failed?: { name: string; reason: string }[];
  partial?: boolean;
}

export type BatchOp =
  | { op: "mkdir"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "copy"; from: string; to: string; overwrite?: boolean }
  | { op: "move"; from: string; to: string; overwrite?: boolean };

const R = (ident: string, sub: string) => `/api/v1/files/r/${encodeURIComponent(ident)}${sub}`;

export function opsMkdir(ident: string, path: string): Promise<OpResult> {
  return apiFetch<OpResult>(R(ident, "/mkdir"), { method: "POST", body: JSON.stringify({ path }) });
}

export function opsRename(ident: string, from: string, to: string): Promise<MoveCopyResult> {
  return apiFetch<MoveCopyResult>(R(ident, "/rename"), { method: "POST", body: JSON.stringify({ from, to }) });
}

export function opsCopy(ident: string, from: string, to: string, overwrite = false): Promise<MoveCopyResult> {
  return apiFetch<MoveCopyResult>(R(ident, "/copy"), { method: "POST", body: JSON.stringify({ from, to, overwrite }) });
}

export function opsMove(ident: string, from: string, to: string, overwrite = false): Promise<MoveCopyResult> {
  return apiFetch<MoveCopyResult>(R(ident, "/move"), { method: "POST", body: JSON.stringify({ from, to, overwrite }) });
}

/** Single path answers with its real status (throws); many paths answer 200/207. */
export function opsDelete(ident: string, paths: string[], recursive: boolean): Promise<ResultsEnvelope> {
  return apiFetch<ResultsEnvelope>(R(ident, "/delete"), { method: "POST", body: JSON.stringify({ paths, recursive }) });
}

export function opsBatch(ident: string, ops: BatchOp[]): Promise<ResultsEnvelope> {
  return apiFetch<ResultsEnvelope>(R(ident, "/batch"), { method: "POST", body: JSON.stringify({ ops }) });
}

export function opsCompress(ident: string, paths: string[], dest: string, format?: string): Promise<CompressResult> {
  return apiFetch<CompressResult>(R(ident, "/compress"), {
    method: "POST",
    body: JSON.stringify({ paths, dest, ...(format ? { format } : {}) }),
  });
}

export function opsExtract(
  ident: string,
  archive: string,
  dest: string,
  opts: { dryRun?: boolean; stripComponents?: number; refuseLinks?: boolean } = {},
): Promise<ExtractResult> {
  return apiFetch<ExtractResult>(R(ident, "/extract"), {
    method: "POST",
    body: JSON.stringify({
      archive,
      dest,
      dryRun: opts.dryRun ?? false,
      refuseLinks: opts.refuseLinks ?? false,
      ...(opts.stripComponents ? { stripComponents: opts.stripComponents } : {}),
    }),
  });
}

/**
 * Multipart upload. apiFetch's send() sets Content-Type: application/json on
 * EVERY request; for FormData that header must be ABSENT (the boundary rides
 * it and fetch fills it), so this one call goes out raw — same cookie, same
 * tenant header, same ApiError contract. 200/207 both resolve; read results[].
 */
export async function opsUpload(ident: string, dir: string, files: File[]): Promise<ResultsEnvelope> {
  const fd = new FormData();
  fd.append("dir", dir);
  for (const f of files) fd.append("files", f, f.name);
  const tenant = getStoredTenant();
  const res = await fetch(R(ident, "/upload"), {
    method: "POST",
    credentials: "include",
    body: fd,
    headers: tenant ? { "x-rackmap-tenant": tenant } : undefined,
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const e = (body ?? {}) as { error?: { code?: string; message?: string } };
    throw new ApiError(e.error?.code ?? "UNKNOWN", e.error?.message ?? res.statusText, res.status, body);
  }
  return (body ?? { results: [] }) as ResultsEnvelope;
}

type HostRoot = Pick<FileRootDto, "slug" | "serverId">;

export function fetchPermissions(root: HostRoot, path: string, asRoot: boolean): Promise<{ permissions: FilePermissions }> {
  const query = new URLSearchParams({ path, asRoot: String(asRoot) });
  return apiFetch(`${R(root.slug, "/permissions")}?${query.toString()}`, undefined, { serverId: root.serverId });
}

/** 200 and 207 both resolve; read `results`. */
export function updatePermissions(root: HostRoot, input: FilePermissionsUpdateInput): Promise<{ results: FilePermissionsResult[] }> {
  return apiFetch(R(root.slug, "/permissions"), { method: "POST", body: JSON.stringify(input) }, { serverId: root.serverId });
}

export function checkFileAccess(root: HostRoot, path: string, username: string): Promise<{ result: AccessCheckResult }> {
  return apiFetch(R(root.slug, "/permissions/check"), { method: "POST", body: JSON.stringify({ path, username }) }, { serverId: root.serverId });
}

/** Directory archive download URL (server streams compress on the fly). */
export function browseDownloadArchivedUrl(ident: string, path: string, as: string): string {
  return `${R(ident, "/download")}?path=${encodeURIComponent(path)}&as=${encodeURIComponent(as)}`;
}

/* ══════════════════════════════════════════════════════════════════════════
 * T5-FM-JOBS: scheduled backups. Mirrors apps/api/src/services/files/
 * backup-jobs.ts (jobDto/runDto/RunSummary/preview) by hand; bytes fields are
 * DECIMAL STRINGS — a backup set exceeds 2^53, so the API never sends them as
 * numbers and these types refuse numbers too.
 * ═════════════════════════════════════════════════════════════════════════ */

const JOBS = "/api/v1/files/jobs";

export const jobsKeys = {
  list: () => [...filesKeys.all, "jobs", "list"] as const,
  job: (id: number) => [...filesKeys.all, "jobs", "job", id] as const,
  runs: (id: number, before?: number | null) => [...filesKeys.all, "jobs", "runs", id, before ?? ""] as const,
  run: (runId: number) => [...filesKeys.all, "jobs", "run", runId] as const,
};

export type BackupMode = "compressed" | "copy";
export type BackupArchiveFormat = "tar" | "tar.gz" | "tar.zst" | "zip";

export interface BackupJobDto {
  id: number;
  tenantId: number;
  name: string;
  enabled: boolean;
  sourceRootId: number;
  sourceRootName: string | null;
  /** Every selected path, in the order the operator picked them. */
  sourcePaths: string[];
  /** @deprecated Mirrors `sourcePaths[0]`; the API still returns it for one release. */
  sourcePath: string;
  destRootId: number;
  destRootName: string | null;
  destPath: string;
  mode: BackupMode;
  format: BackupArchiveFormat;
  keep: number;
  /** Output-name prefix chosen server-side from the name (unique per tenant). */
  stem: string;
  filters: unknown;
  schedule: string;
  timezone: string;
  options: unknown;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastOutput: string | null;
  consecutiveFailures: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Run row WITHOUT detail (the paged list). bytes* are decimal strings. */
export interface BackupRunDto {
  id: number;
  jobId: number;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  matched: number | null;
  copied: number | null;
  skipped: number | null;
  bytesIn: string | null;
  bytesOut: string | null;
  archiveKey: string | null;
  error: string | null;
  stopReason: string | null;
  /** Non-fatal warnings that explain the status, e.g. a source path that vanished. */
  notes: string[];
  filtersSnapshot: unknown;
}

/** One run WITH its bounded per-item detail (skipped list + truncation flag). */
export interface BackupRunDetailDto extends BackupRunDto {
  detail: unknown[];
  detailTruncated: boolean;
}

export interface BackupRunsPage {
  runs: BackupRunDto[];
  nextBefore: number | null;
}

/** POST /jobs/preview — the SAME enumerator a run walks (file:read). */
export interface BackupPreviewResult {
  jobId?: number;
  name?: string;
  matched: number;
  totalBytes: number;
  scanned: number;
  sample: string[];
  truncated: boolean;
  dirsPruned: number;
  stopReason: string | null;
  /** compileFilter's own explanation lines — the UI quotes the engine verbatim. */
  describe: string[];
  rootId: number;
  rootName: string;
  sourcePaths: string[];
  /** @deprecated Mirrors `sourcePaths[0]`. */
  sourcePath: string;
  /**
   * Selected paths that do not exist on the source root right now. A job can match
   * 1,204 files and still be silently wrong if two of its four paths are gone, so
   * the form lists these beside the totals.
   */
  missing: Array<{ path: string; reason: string }>;
}

/** GET /jobs/validate-schedule — croner's verdict; cronstrue runs client-side. */
export interface BackupScheduleEcho {
  ok: boolean;
  expr?: string;
  timezone: string;
  nextRuns: string[];
  minGapMinutes: number | null;
  error?: string;
}

/** 202 body of POST /jobs/:id/run (and the `run` of a 409 skipped-overlap). */
export interface BackupRunSummary {
  runId: number;
  jobId: number;
  status: string;
  matched: number | null;
  copied: number | null;
  skipped: number | null;
  bytesIn: string | null;
  bytesOut: string | null;
  archiveKey: string | null;
  stopReason: string | null;
  error: string | null;
  notes: string[];
  durationMs: number | null;
}

export interface BackupJobInput {
  name: string;
  sourceRootId: number;
  /** One path or several; a PATCH replaces the whole list. */
  sourcePaths: string[];
  destRootId: number;
  destPath: string;
  mode?: BackupMode;
  format?: BackupArchiveFormat;
  keep?: number;
  filters: unknown;
  schedule: string;
  timezone?: string;
  options?: Record<string, unknown> | null;
  enabled?: boolean;
}

export function fetchBackupJobs(): Promise<{ jobs: BackupJobDto[]; enabled: boolean }> {
  return apiFetch<{ jobs: BackupJobDto[]; enabled: boolean }>(JOBS);
}

export function createBackupJob(input: BackupJobInput): Promise<{ job: BackupJobDto }> {
  return apiFetch<{ job: BackupJobDto }>(JOBS, { method: "POST", body: JSON.stringify(input) });
}

export function updateBackupJob(id: number, patch: Partial<BackupJobInput>): Promise<{ job: BackupJobDto }> {
  return apiFetch<{ job: BackupJobDto }>(`${JOBS}/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
}

export function deleteBackupJob(id: number): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`${JOBS}/${id}`, { method: "DELETE" });
}

export function setBackupJobEnabled(id: number, enabled: boolean): Promise<{ job: BackupJobDto }> {
  return apiFetch<{ job: BackupJobDto }>(`${JOBS}/${id}/${enabled ? "enable" : "disable"}`, { method: "POST" });
}

/** Runs synchronously server-side; 202 = it ran (verdict in the body). */
export function runBackupJobNow(id: number): Promise<{ run: BackupRunSummary }> {
  return apiFetch<{ run: BackupRunSummary }>(`${JOBS}/${id}/run`, { method: "POST" });
}

export function fetchBackupRuns(id: number, opts: { before?: number | null; limit?: number } = {}): Promise<BackupRunsPage> {
  const q = new URLSearchParams();
  if (opts.before) q.set("before", String(opts.before));
  if (opts.limit) q.set("limit", String(opts.limit));
  const qs = q.toString();
  return apiFetch<BackupRunsPage>(`${JOBS}/${id}/runs${qs ? `?${qs}` : ""}`);
}

export function fetchBackupRun(runId: number): Promise<{ run: BackupRunDetailDto }> {
  return apiFetch<{ run: BackupRunDetailDto }>(`${JOBS}/runs/${runId}`);
}

export function previewBackupJob(body: {
  jobId?: number;
  sourceRootId?: number;
  sourcePaths?: string[] | string;
  filters?: unknown;
  options?: Record<string, unknown> | null;
}): Promise<BackupPreviewResult> {
  return apiFetch<BackupPreviewResult>(`${JOBS}/preview`, { method: "POST", body: JSON.stringify(body) });
}

export function validateBackupSchedule(expr: string, tz?: string, count = 5): Promise<BackupScheduleEcho> {
  const q = new URLSearchParams({ expr });
  if (tz) q.set("tz", tz);
  if (count !== 5) q.set("count", String(count));
  return apiFetch<BackupScheduleEcho>(`${JOBS}/validate-schedule?${q}`);
}

// ── T5-FILES: hardened SFTP setup (docs/files.md §16) ──────────────────────

export interface SftpAccessStep {
  step: string;
  state: string;
}

export interface SftpAccessDto {
  serverId: number;
  username: string;
  chrootDir: string | null;
  startDir: string;
  publicKey: string;
  fingerprint: string;
  status: "provisioned" | "failed" | string;
  fileRootId: number | null;
  provisionedAt: string;
  steps?: SftpAccessStep[];
}

export interface SftpSetupInput {
  username?: string;
  chrootDir?: string;
  startDir?: string;
  sourceIp?: string;
  rootName?: string;
}

export const filesSftpKey = (serverId: number) => ["files", "sftp-setup", serverId] as const;

export function getSftpAccess(serverId: number): Promise<SftpAccessDto> {
  return apiFetch<SftpAccessDto>(`/api/v1/files/servers/${serverId}/sftp-setup`);
}

/** 200 on success; ApiError carries the operator-readable failure message. */
export function provisionSftpAccess(serverId: number, input: SftpSetupInput): Promise<SftpAccessDto> {
  return apiFetch<SftpAccessDto>(`/api/v1/files/servers/${serverId}/sftp-setup`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function revokeSftpAccess(serverId: number, deleteAccount = false): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(
    `/api/v1/files/servers/${serverId}/sftp-setup${deleteAccount ? "?deleteAccount=true" : ""}`,
    { method: "DELETE" },
  );
}
