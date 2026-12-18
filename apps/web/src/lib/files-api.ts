import type { ErrorResponse } from "@inv/shared";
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
  roots: () => ["files", "roots"] as const,
  defaults: () => ["files", "roots", "defaults"] as const,
  list: (ident: string, dir: string, token?: string) => ["files", "list", ident, dir, token ?? ""] as const,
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

/**
 * Upload through fm-ops's write endpoint (`POST /r/:ident/upload` with the raw
 * multipart body — content-type must stay unset, hence raw fetch). The route
 * is fm-ops's: until it merges, a 404 is translated into an honest, retryable
 * message instead of a raw fetch error. Session cookies ride `credentials`.
 */
export async function uploadFileToRoot(ident: string, relPath: string, file: File): Promise<{ ok: boolean; path?: string; bytes?: number }> {
  const form = new FormData();
  form.append("file", file);
  const tenant = getStoredTenant();
  const res = await fetch(`/api/v1/files/r/${encodeURIComponent(ident)}/upload?path=${encodeURIComponent(relPath)}`, {
    method: "POST",
    credentials: "include",
    headers: { ...(tenant ? { "x-rackmap-tenant": tenant } : {}) },
    body: form,
  });
  if (res.status === 404) {
    throw new ApiError(
      "UPLOAD_NOT_AVAILABLE",
      "The direct upload endpoint is not available on this server yet (it is an admin feature of newer RackMap builds). Use the copy-paste commands in the Copy-commands tab, or Ask an admin to enable Files.",
      404,
    );
  }
  if (!res.ok) {
    let body: ErrorResponse | undefined;
    try {
      body = (await res.json()) as ErrorResponse;
    } catch {
      /* no JSON body */
    }
    throw new ApiError(body?.error.code ?? "UNKNOWN", body?.error.message ?? res.statusText, res.status, body);
  }
  return (await res.json()) as { ok: boolean; path?: string; bytes?: number };
}

/** fm-ops archive download (browse ignores unknown params today, so the menu
 * item is GATED on `dirArchive` until fm-ops merges — see transfer-dialog-core). */
export function browseArchiveUrl(ident: string, dir: string): string {
  const q = new URLSearchParams({ path: dir, as: "dir.tar.gz" });
  return `/api/v1/files/r/${encodeURIComponent(ident)}/download?${q}`;
}
