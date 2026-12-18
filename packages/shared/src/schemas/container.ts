import { z } from "zod";
import { CursorQuery } from "./common.js";

/**
 * Container/workload inventory (T2-13). One SSH probe per server answers
 * "what runs on this box"; the fleet view answers "which box runs this image".
 *
 * Everything here is CURRENT STATE, one snapshot per server (the
 * ServerPatchStatus shape): the stored series stays the one it already is
 * (GPU), and the only history kept is the bounded *change* log — a container
 * appearing, vanishing, or restarting — not a per-scan time series.
 *
 * RackMap does not become a Kubernetes/ecs operator here: a host whose
 * containers are created by an orchestrator is inventoried as it is reported
 * by the container runtime; nothing schedules, scales or heals.
 */

/** Which runtime reported a container. `cri` = crictl against a CRI runtime. */
export const CONTAINER_RUNTIMES = ["docker", "podman", "cri"] as const;
export type ContainerRuntime = (typeof CONTAINER_RUNTIMES)[number];

/**
 * Why a scan found nothing. Emitted ONLY when the probe could not ask, never
 * as decoration around a real zero — the UI quotes `reasonDetail` verbatim.
 *
 *  no_runtime_found  — no docker, podman or crictl binary exists on the host (a true zero)
 *  daemon_unreachable — the tool is there but its daemon socket refused/closed
 *  permission_denied — the daemon refused this SSH user (e.g. not in docker group)
 *  output_truncated  — the probe output hit the byte cap; the zero may be false
 *  probe_failed      — the tool failed in some other way (stderr tail in reasonDetail)
 */
export const CONTAINER_NO_DATA_REASONS = [
  "no_runtime_found",
  "daemon_unreachable",
  "permission_denied",
  "output_truncated",
  "probe_failed",
] as const;
export type ContainerNoDataReason = (typeof CONTAINER_NO_DATA_REASONS)[number];

/** Mount entry, bounded to what the probe reads (type + host path + target). */
export const ContainerMount = z.object({
  type: z.string(),
  source: z.string(),
  destination: z.string(),
});
export type ContainerMount = z.infer<typeof ContainerMount>;

/** One container as stored for its server (current state only). */
export const ContainerRecordDto = z.object({
  id: z.number().int(),
  serverId: z.number().int(),
  runtime: z.enum(CONTAINER_RUNTIMES),
  /** Short id as the runtime prints it (12 hex chars on docker/podman). */
  containerId: z.string(),
  name: z.string(),
  /** Image reference as reported, e.g. `nginx:1.27-alpine`. */
  image: z.string(),
  /** Repository without tag when it could be split (`nginx`), else null. */
  imageBase: z.string().nullable(),
  /** Tag/digest part (`1.27-alpine`), null when the reference carried none. */
  imageTag: z.string().nullable(),
  /** Runtime state verbatim, lower-cased: running/exited/created/paused/… */
  state: z.string(),
  /** Human status line from the runtime ("Up 3 hours", "Exited (0) 5 min ago"). */
  status: z.string().nullable(),
  /** Healthcheck status (healthy/unhealthy/starting) — null when none/not reported. */
  health: z.string().nullable(),
  /** Restart count, or null when the runtime did not answer (never a fake 0). */
  restarts: z.number().int().nullable(),
  /** Container start time when the runtime reported it (ISO). */
  startedAt: z.string().nullable(),
  /** When the container was created (ISO, from inspect; null when absent). */
  createdAt: z.string().nullable(),
  /** Published ports as the runtime prints them. */
  ports: z.array(z.string()),
  /** Bounded mount list (never more than the probe cap). */
  mounts: z.array(ContainerMount),
  /** Compose project from runtime labels, when the container has one. */
  composeProject: z.string().nullable(),
  /** Compose project working directory from labels, when known. */
  composeDir: z.string().nullable(),
  scannedAt: z.string(),
});
export type ContainerRecordDto = z.infer<typeof ContainerRecordDto>;

/** GET /servers/:id/containers — the stored snapshot, null when never scanned. */
export const ServerContainerInventoryDto = z.object({
  serverId: z.number().int(),
  /** Runtimes that REPORTED (answered the list command), not merely installed. */
  runtimes: z.array(z.enum(CONTAINER_RUNTIMES)),
  containerCount: z.number().int(),
  runningCount: z.number().int(),
  /** Containers found on the host but not stored (over the store cap). */
  storedTruncated: z.boolean(),
  /** The probe transcript hit its byte cap; restart counts may be incomplete. */
  outputTruncated: z.boolean(),
  /** True when the snapshot came from the root second pass. */
  ranAsRoot: z.boolean(),
  /** Reason code when the scan returned no rows and the probe could not ask. */
  reason: z.enum(CONTAINER_NO_DATA_REASONS).nullable(),
  /** Operator-facing reason, quoting the tool's own words. Shown verbatim. */
  reasonDetail: z.string().nullable(),
  /** Non-fatal notes from the probe ("rootful podman socket not visible…"). */
  notes: z.array(z.string()),
  scannedAt: z.string(),
  containers: z.array(ContainerRecordDto),
});
export type ServerContainerInventoryDto = z.infer<typeof ServerContainerInventoryDto>;

const queryBool = z.preprocess((v) => v === "true" || v === true, z.boolean());

/**
 * GET /containers (fleet). `q` searches name and image; `image` is an exact
 * image-reference match; `state` an exact runtime state; `restartedOnly` flags
 * the restart-count warning; `serverId` scopes to one box.
 */
export const ContainerListQuery = CursorQuery.extend({
  q: z.string().trim().max(255).optional(),
  serverId: z.coerce.number().int().positive().optional(),
  image: z.string().trim().max(512).optional(),
  state: z.string().trim().max(32).optional(),
  runtime: z.enum(CONTAINER_RUNTIMES).optional(),
  restartedOnly: queryBool.optional(),
  composeProject: z.string().trim().max(255).optional(),
});
export type ContainerListQuery = z.infer<typeof ContainerListQuery>;

export const ContainerFleetRow = ContainerRecordDto.extend({
  server: z.object({
    id: z.number().int(),
    hostname: z.string(),
    ip: z.string(),
    environment: z.string().nullable(),
  }),
});
export type ContainerFleetRow = z.infer<typeof ContainerFleetRow>;

export const ContainerListResponse = z.object({
  items: z.array(ContainerFleetRow),
  total: z.number().int(),
  page: z.number().int(),
  totalPages: z.number().int(),
});
export type ContainerListResponse = z.infer<typeof ContainerListResponse>;

/** GET /containers/summary — fleet tiles. */
export const ContainerSummary = z.object({
  totalServers: z.number().int(),
  scannedServers: z.number().int(),
  neverScanned: z.number().int(),
  totalContainers: z.number().int(),
  runningContainers: z.number().int(),
  unhealthyContainers: z.number().int(),
  /** Containers the last scan reported with restarts > 0. */
  restartFlagged: z.number().int(),
  lastScannedAt: z.string().nullable(),
});
export type ContainerSummary = z.infer<typeof ContainerSummary>;

/** Change-log kinds (bounded history of *changes*, not a time series). */
export const CONTAINER_CHANGE_KINDS = ["added", "removed", "restarted"] as const;
export type ContainerChangeKind = (typeof CONTAINER_CHANGE_KINDS)[number];

export const ContainerChangeDto = z.object({
  id: z.number().int(),
  serverId: z.number().int(),
  hostname: z.string().nullable(),
  kind: z.enum(CONTAINER_CHANGE_KINDS),
  runtime: z.enum(CONTAINER_RUNTIMES),
  name: z.string(),
  image: z.string(),
  /** Short id when the runtime reported one. */
  containerId: z.string().nullable(),
  /** Restarts counted between the two scans that produced this event. */
  restartDelta: z.number().int().nullable(),
  detectedAt: z.string(),
});
export type ContainerChangeDto = z.infer<typeof ContainerChangeDto>;

export const ContainerChangeListResponse = z.object({
  items: z.array(ContainerChangeDto),
  total: z.number().int(),
});
export type ContainerChangeListResponse = z.infer<typeof ContainerChangeListResponse>;

/** POST /servers/:id/containers/scan — discover now. Returns the new snapshot. */
export const ContainerScanInput = z.object({});
export type ContainerScanInput = z.infer<typeof ContainerScanInput>;
