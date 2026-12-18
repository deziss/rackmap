import { apiFetch } from "./api";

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
