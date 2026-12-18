import { z } from "zod";
import { CursorQuery } from "./common.js";

/**
 * T3-C subnet discovery DTOs.
 *
 * NOTHING in these shapes carries credential material, and nothing carries
 * executable data: a scan result is an observation (open port, first protocol
 * line, PTR name). Promotion creates an *unauthenticated* server; credentials
 * are added afterwards under the normal approval rules, and no field here can
 * smuggle one.
 */

export const DISCOVERY_SCAN_STATUS = ["queued", "running", "completed", "cancelled", "timeout", "failed"] as const;
export type DiscoveryScanStatus = (typeof DISCOVERY_SCAN_STATUS)[number];

export const DISCOVERY_PROMOTION_STATE = ["new", "promoted", "ignored"] as const;
export type DiscoveryPromotionState = (typeof DISCOVERY_PROMOTION_STATE)[number];

/** A single scan-range entry: the CIDR plus what the server derived from it. */
export const DiscoveryScanCreateInput = z.object({
  /** e.g. "10.0.5.0/24". Prefix required; normalised server-side. */
  cidr: z.string().trim().min(3).max(64),
  /** Ports to probe per address. 1–10 ports; server-side default is [22]. */
  ports: z.array(z.number().int().min(1).max(65535)).min(1).max(10).default([22]),
  /**
   * Which of `ports` should additionally have its first protocol line read (the
   * SSH banner). Must be a subset of `ports`; defaults to whichever of `ports`
   * is 22. Omitting it is the normal case.
   */
  sshBannerPorts: z.array(z.number().int().min(1).max(65535)).min(1).max(10).optional(),
});
export type DiscoveryScanCreateInput = z.infer<typeof DiscoveryScanCreateInput>;

export const DiscoveryScanDto = z.object({
  id: z.number().int(),
  cidr: z.string(),
  ports: z.array(z.number().int()),
  /** Subset of `ports` the engine read an SSH banner from. */
  sshBannerPorts: z.array(z.number().int()),
  status: z.enum(DISCOVERY_SCAN_STATUS),
  totalAddresses: z.number().int(),
  totalProbes: z.number().int(),
  probesDone: z.number().int(),
  reachableCount: z.number().int(),
  cancelRequested: z.boolean(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});
export type DiscoveryScanDto = z.infer<typeof DiscoveryScanDto>;

export const DiscoveryScanListResponse = z.object({
  items: z.array(DiscoveryScanDto),
  nextCursor: z.number().int().nullable(),
});
export type DiscoveryScanListResponse = z.infer<typeof DiscoveryScanListResponse>;

export const DiscoveryResultListQuery = CursorQuery.extend({
  reachableOnly: z
    .union([z.boolean(), z.string()])
    .transform((v) => v === true || v === "true")
    .optional(),
  promotionState: z.enum(DISCOVERY_PROMOTION_STATE).optional(),
});
export type DiscoveryResultListQuery = z.infer<typeof DiscoveryResultListQuery>;

export const DiscoveryResultDto = z.object({
  id: z.number().int(),
  address: z.string(),
  port: z.number().int(),
  reachable: z.boolean(),
  errorCode: z.string().nullable(),
  latencyMs: z.number().int().nullable(),
  sshBanner: z.string().nullable(),
  reverseDns: z.string().nullable(),
  firstSeenAt: z.string(),
  promotionState: z.enum(DISCOVERY_PROMOTION_STATE),
  /** Server already in inventory whose address matches (triage side-by-side). */
  knownServerId: z.number().int().nullable(),
  knownServerHostname: z.string().nullable(),
  promotedServerId: z.number().int().nullable(),
});
export type DiscoveryResultDto = z.infer<typeof DiscoveryResultDto>;

export const DiscoveryResultListResponse = z.object({
  items: z.array(DiscoveryResultDto),
  nextCursor: z.number().int().nullable(),
});
export type DiscoveryResultListResponse = z.infer<typeof DiscoveryResultListResponse>;

/**
 * Promotion input. Deliberately NARROW: address/port/sshBanner come from the
 * result row, `hostname`/`locationId`/`purpose` are operator labels, and there
 * is NO password/private-key field — a scan result must not be able to arrive
 * with a credential attached, in one API or by accident.
 */
export const DiscoveryPromoteInput = z.object({
  resultIds: z.array(z.number().int().positive()).min(1).max(200),
  hostname: z.string().trim().min(1).max(255).optional(),
  username: z.string().trim().min(1).max(120).default("root"),
  locationId: z.number().int().positive().nullable().optional(),
  purpose: z.string().trim().max(255).nullable().optional(),
});
export type DiscoveryPromoteInput = z.infer<typeof DiscoveryPromoteInput>;

export const DiscoveryPromoteResponse = z.object({
  created: z.array(z.object({ resultId: z.number().int(), serverId: z.number().int(), hostname: z.string() })),
  skipped: z.array(z.object({ resultId: z.number().int(), reason: z.string() })),
});
export type DiscoveryPromoteResponse = z.infer<typeof DiscoveryPromoteResponse>;

export const DiscoveryIgnoreInput = z.object({
  /** Ignore exactly these (address, port) result rows. */
  resultIds: z.array(z.number().int().positive()).min(1).max(500),
  reason: z.string().trim().max(500).optional(),
});
export type DiscoveryIgnoreInput = z.infer<typeof DiscoveryIgnoreInput>;

/** One entry of the ignore set — the operator's "never surface this again". */
export const DiscoveryIgnoredDto = z.object({
  id: z.number().int(),
  address: z.string(),
  port: z.number().int(),
  reason: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});
export type DiscoveryIgnoredDto = z.infer<typeof DiscoveryIgnoredDto>;

export const DiscoveryIgnoredListResponse = z.object({
  items: z.array(DiscoveryIgnoredDto),
  nextCursor: z.number().int().nullable(),
});
export type DiscoveryIgnoredListResponse = z.infer<typeof DiscoveryIgnoredListResponse>;

/** Bounds the UI shows BEFORE a start attempt, so forms fail locally too. */
export const DiscoveryLimitsDto = z.object({
  enabled: z.boolean(),
  maxScanAddresses: z.number().int(),
  maxProbesPerSecond: z.number().int(),
  maxConcurrency: z.number().int(),
  probeTimeoutMs: z.number().int(),
  scanTimeoutMs: z.number().int(),
  bannerMaxBytes: z.number().int(),
  maxPortsPerScan: z.number().int(),
  reverseDns: z.boolean(),
  /** Scans this process is running right now (other workers may run more). */
  runningLocally: z.number().int(),
  /** Empty = default posture (private space only). */
  allowedCidrs: z.array(z.string()),
});
export type DiscoveryLimitsDto = z.infer<typeof DiscoveryLimitsDto>;
