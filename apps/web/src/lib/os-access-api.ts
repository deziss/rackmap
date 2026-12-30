import type {
  AccessCheckResult,
  CreateOsGroupInput,
  LoginPolicy,
  OsGroupInfo,
  PasswordAging,
  PasswordAgingInput,
  PermissionAuditResult,
} from "@inv/shared";
import { apiFetch } from "./api";

/** Groups, password ageing, login policy and permission checks on one server. */

const S = (id: number, sub: string) => `/api/v1/servers/${id}${sub}`;
type Done = { ok: boolean; message: string };

export const osAccessKeys = {
  groups: (id: number) => ["servers", id, "os-groups"] as const,
  policy: (id: number) => ["servers", id, "login-policy"] as const,
  aging: (id: number, username: string) => ["servers", id, "aging", username] as const,
};

export const fetchOsGroups = (id: number) => apiFetch<{ groups: OsGroupInfo[] }>(S(id, "/os-groups"));
export const createOsGroup = (id: number, input: Partial<CreateOsGroupInput> & { name: string }) =>
  apiFetch<Done>(S(id, "/os-groups"), { method: "POST", body: JSON.stringify(input) });
export const updateOsGroup = (id: number, name: string, input: { addMembers?: string[]; removeMembers?: string[]; newName?: string }) =>
  apiFetch<Done>(S(id, `/os-groups/${encodeURIComponent(name)}`), { method: "PATCH", body: JSON.stringify(input) });
export const deleteOsGroup = (id: number, name: string) =>
  apiFetch<Done>(S(id, `/os-groups/${encodeURIComponent(name)}`), { method: "DELETE" });

export const fetchPasswordAging = (id: number, username: string) =>
  apiFetch<{ aging: PasswordAging }>(S(id, `/os-users/${encodeURIComponent(username)}/aging`));
export const updatePasswordAging = (id: number, username: string, input: PasswordAgingInput) =>
  apiFetch<Done>(S(id, `/os-users/${encodeURIComponent(username)}/aging`), { method: "PATCH", body: JSON.stringify(input) });

export const fetchLoginPolicy = (id: number) => apiFetch<{ policy: LoginPolicy }>(S(id, "/access/policy"));
export const checkHostAccess = (id: number, username: string, path: string) =>
  apiFetch<{ result: AccessCheckResult }>(S(id, "/access/check"), { method: "POST", body: JSON.stringify({ username, path }) });
export const auditPermissions = (id: number, path: string) =>
  apiFetch<{ audit: PermissionAuditResult }>(S(id, "/access/audit"), { method: "POST", body: JSON.stringify({ path }) });
