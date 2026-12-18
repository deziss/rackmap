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
