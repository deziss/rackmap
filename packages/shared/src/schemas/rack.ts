import { z } from "zod";
import { CursorQuery } from "./common.js";

/**
 * DCIM-lite (T2-12). The only question this answers is "where is it mounted":
 * which rack, which U, which face. Power, weight, cabling and IPAM are
 * deliberately absent — the roadmap forbids becoming a NetBox competitor.
 */

/** Faces a device can occupy. "both" collides with devices on either face. */
export const RACK_FACES = ["front", "back", "both"] as const;
export type RackFace = (typeof RACK_FACES)[number];

/** Racks are 4U desktop cases to 60U full cabinets in practice; clamp there. */
export const RACK_HEIGHT_MIN = 4;
export const RACK_HEIGHT_MAX = 60;

const optionalTrimmed = (max: number) =>
  z.string().trim().max(max).nullable().optional();

export const RackCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  code: optionalTrimmed(30),
  locationId: z.number().int().positive(),
  heightU: z
    .number()
    .int()
    .min(RACK_HEIGHT_MIN)
    .max(RACK_HEIGHT_MAX)
    .default(42)
    .optional(),
  depthMm: z.number().int().min(100).max(3000).nullable().optional(),
  notes: optionalTrimmed(2000),
});
export type RackCreateInput = z.infer<typeof RackCreateInput>;

/** PATCH body: any subset. */
export const RackUpdateInput = RackCreateInput.partial();
export type RackUpdateInput = z.infer<typeof RackUpdateInput>;

export const RackListQuery = CursorQuery.extend({
  q: z.string().trim().max(255).optional(),
  locationId: z.coerce.number().int().positive().optional(),
});
export type RackListQuery = z.infer<typeof RackListQuery>;

export const RackDto = z.object({
  id: z.number().int(),
  name: z.string(),
  code: z.string().nullable(),
  locationId: z.number().int(),
  location: z.object({ id: z.number().int(), name: z.string() }),
  heightU: z.number().int(),
  depthMm: z.number().int().nullable(),
  notes: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Mounted devices (non-deleted servers with a rackId). */
  deviceCount: z.number().int(),
  /** Sum of device U; overlapping devices count once per U they occupy. */
  usedU: z.number().int(),
  /** Longest run of consecutive free U; 0 when fully packed. */
  longestFreeRunU: z.number().int(),
});
export type RackDto = z.infer<typeof RackDto>;

export const RackListResponse = z.object({
  items: z.array(RackDto),
  nextCursor: z.number().int().nullable(),
  total: z.number().int(),
});
export type RackListResponse = z.infer<typeof RackListResponse>;

/** One mounted device as rendered in an elevation slot. */
export const RackElevationDevice = z.object({
  serverId: z.number().int(),
  hostname: z.string(),
  status: z.string(),
  unitStart: z.number().int(),
  size: z.number().int(),
  face: z.enum(RACK_FACES),
});
export type RackElevationDevice = z.infer<typeof RackElevationDevice>;

/**
 * Read-only elevation projection: which U is occupied by which server.
 * `units` is ordered TOP-DOWN (highest U first) — the way an elevation is drawn.
 * A "both"-face device appears on both faces.
 */
export const RackElevationResponse = z.object({
  rack: z.object({
    id: z.number().int(),
    name: z.string(),
    code: z.string().nullable(),
    heightU: z.number().int(),
    location: z.object({ id: z.number().int(), name: z.string() }),
  }),
  front: z.array(RackElevationDevice),
  back: z.array(RackElevationDevice),
  /** Free U per face, ascending numerically; length <= heightU. */
  freeUnits: z.object({
    front: z.array(z.number().int()),
    back: z.array(z.number().int()),
  }),
  /** Longest contiguous free run per face. */
  longestFreeRunU: z.object({ front: z.number().int(), back: z.number().int() }),
});
export type RackElevationResponse = z.infer<typeof RackElevationResponse>;

// ── Server placement (mirrors the optional columns on the Server model) ──────

export const ServerPlacementInput = z.object({
  rackId: z.number().int().positive().nullable().optional(),
  rackUnitStart: z.number().int().min(1).nullable().optional(),
  rackSize: z.number().int().min(1).max(RACK_HEIGHT_MAX).optional(),
  rackFace: z.enum(RACK_FACES).optional(),
});
export type ServerPlacementInput = z.infer<typeof ServerPlacementInput>;

export const ServerPlacementDto = z.object({
  rack: z.object({ id: z.number().int(), name: z.string(), code: z.string().nullable() }).nullable(),
  rackUnitStart: z.number().int().nullable(),
  rackSize: z.number().int(),
  rackFace: z.enum(RACK_FACES),
});
export type ServerPlacementDto = z.infer<typeof ServerPlacementDto>;
