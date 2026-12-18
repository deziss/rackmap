import { z } from "zod";
import { SERVER_STATUS } from "../constants.js";
import { CursorQuery } from "./common.js";
import { RACK_FACES } from "./rack.js";

const lookupRef = z.object({ id: z.number().int(), name: z.string() });

const nullableId = z.number().int().positive().nullable().optional();

export const ServerCreateInput = z.object({
  hostname: z.string().trim().min(1).max(255),
  ip: z.string().trim().min(1).max(255),
  username: z.string().trim().min(1).max(120),
  password: z.string().min(1).max(512).nullable().optional(),
  sshPort: z.number().int().min(1).max(65535).default(22),
  cpu: z.string().trim().max(255).nullable().optional(),
  ram: z.string().trim().max(255).nullable().optional(),
  gpuCount: z.number().int().min(0).max(100_000).nullable().optional(),
  remark: z.string().trim().max(2000).nullable().optional(),
  domain: z.string().trim().max(255).nullable().optional(),
  environment: z.enum(["on-premise", "cloud"]).default("on-premise").optional(),
  cloudProviderId: nullableId,
  gpuTypeId: nullableId,
  allocatedToId: nullableId,
  locationId: nullableId,
  serverTypeId: nullableId,
  networkTypeId: nullableId,
  // ── T2-12 rack placement (optional; a server without one is normal) ──
  rackId: nullableId,
  rackUnitStart: z.number().int().min(1).nullable().optional(),
  rackSize: z.number().int().min(1).max(60).optional(),
  rackFace: z.enum(RACK_FACES).optional(),
  // NOTE: BMC wiring (bmcAddress / bmcCredentialId) is deliberately NOT
  // settable here. `server.update` must not be a side door into out-of-band
  // control of a machine — that is `bmc.manage` and lives on
  // PATCH /api/v1/servers/:id/bmc, where it is audited as a BMC change.
  tagIds: z.array(z.number().int().positive()).max(50).optional(),
  osType: z.string().trim().max(50).nullable().optional(),
  disk: z.string().trim().max(255).nullable().optional(),
  isPrivateIp: z.boolean().default(false).optional(),
  purpose: z.string().trim().max(255).nullable().optional(),
  createdBy: z.string().trim().max(100).nullable().optional(),
  backupScript: z.string().trim().max(1000).nullable().optional(),
  backupDestination: z.string().trim().max(1000).nullable().optional(),
  backupSchedule: z.string().trim().max(255).nullable().optional(),
  backupDurability: z.string().trim().max(100).nullable().optional(),
  backupDataType: z.string().trim().max(500).nullable().optional(),
});
export type ServerCreateInput = z.infer<typeof ServerCreateInput>;

/** PATCH body: any subset. `password` omitted = unchanged, null = cleared. */
export const ServerUpdateInput = ServerCreateInput.partial();
export type ServerUpdateInput = z.infer<typeof ServerUpdateInput>;

export const ServerListQuery = CursorQuery.extend({
  q: z.string().trim().max(255).optional(),
  cloudProviderId: z.coerce.number().int().positive().optional(),
  gpuTypeId: z.coerce.number().int().positive().optional(),
  allocatedToId: z.coerce.number().int().positive().optional(),
  locationId: z.coerce.number().int().positive().optional(),
  serverTypeId: z.coerce.number().int().positive().optional(),
  networkTypeId: z.coerce.number().int().positive().optional(),
  tagId: z.coerce.number().int().positive().optional(),
  status: z.enum(SERVER_STATUS).optional(),
  includeDeleted: z
    .union([z.boolean(), z.string()])
    .transform((v) => v === true || v === "true")
    .optional(),
});
export type ServerListQuery = z.infer<typeof ServerListQuery>;

export const ServerDto = z.object({
  id: z.number().int(),
  hostname: z.string(),
  ip: z.string(),
  username: z.string(),
  hasPassword: z.boolean(),
  authType: z.string().optional(),
  sshPort: z.number().int(),
  cpu: z.string().nullable(),
  ram: z.string().nullable(),
  gpuCount: z.number().int().nullable(),
  remark: z.string().nullable(),
  domain: z.string().nullable(),
  environment: z.string().nullable(),
  cloudProvider: lookupRef.nullable(),
  gpuType: lookupRef.nullable(),
  allocatedTo: lookupRef.nullable(),
  location: lookupRef.nullable(),
  serverType: lookupRef.nullable(),
  networkType: lookupRef.nullable(),
  rack: z.object({ id: z.number().int(), name: z.string(), code: z.string().nullable() }).nullable(),
  rackUnitStart: z.number().int().nullable(),
  rackSize: z.number().int(),
  rackFace: z.enum(RACK_FACES),
  // T2-2. Present so the server detail page can decide whether to render the
  // out-of-band card at all. `bmcCredential` carries name+provider only — the
  // credential's username and password are never in a server payload.
  bmcAddress: z.string().nullable(),
  bmcCredential: z.object({ id: z.number().int(), name: z.string(), provider: z.enum(["redfish", "ipmi"]) }).nullable(),
  tags: z.array(z.object({ id: z.number().int(), name: z.string(), color: z.string().nullable() })),
  lastStatus: z.enum(SERVER_STATUS),
  lastCheckedAt: z.string().nullable(),
  lastLatencyMs: z.number().int().nullable(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  updatedByEmail: z.string().nullable(),
  osType: z.string().nullable(),
  disk: z.string().nullable(),
  isPrivateIp: z.boolean(),
  purpose: z.string().nullable(),
  createdBy: z.string().nullable(),
  backupScript: z.string().nullable().optional(),
  backupDestination: z.string().nullable().optional(),
  backupSchedule: z.string().nullable().optional(),
  backupDurability: z.string().nullable().optional(),
  backupDataType: z.string().nullable().optional(),
});
export type ServerDto = z.infer<typeof ServerDto>;

export const ServerListResponse = z.object({
  items: z.array(ServerDto),
  nextCursor: z.number().int().nullable(),
  total: z.number().int(),
  page: z.number().int().optional(),
  totalPages: z.number().int().optional(),
});
export type ServerListResponse = z.infer<typeof ServerListResponse>;

export const RevealPasswordResponse = z.object({
  password: z.string().nullable(),
});
export type RevealPasswordResponse = z.infer<typeof RevealPasswordResponse>;
