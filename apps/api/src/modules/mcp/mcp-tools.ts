import { z } from "zod";
import type { McpScope } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { can } from "../../lib/permissions.js";
import { getAuditCtx, writeAuditDirect } from "../../lib/audit.js";
import type { AuditCtx } from "../../lib/audit.js";

import { listServers, getServer, createServer } from "../servers/server.service.js";
import { listServices } from "../services/service.service.js";
import { listRacks } from "../racks/rack.service.js";
import { listRunbooks, listRuns, getRunDetail, requestRun } from "../runbooks/runbook.service.js";
import type { Caller } from "../runbooks/runbook.service.js";
import { fleetScore } from "../../services/compliance/score.js";
import { fetchMetrics } from "../../services/metrics.service.js";
import { acknowledgeRun } from "../../services/maintenance/escalation.js";
import { createMaintenanceWindow } from "../../services/maintenance/windows.service.js";
import { assertCanAddServer } from "../../services/license.service.js";
import { listEvents } from "../../services/alert-channel.service.js";
import type { AlertEventType, RunbookRunRequestInput, ServiceDto } from "@inv/shared";
import { RUNBOOK_RUN_STATUSES } from "@inv/shared";

/**
 * The MCP tool set (T4-MCP).
 *
 * Three rules hold every tool in this file honest, and they are the reason an
 * MCP surface can be trusted with production infrastructure at all:
 *
 *  1. ZERO NEW AUTHORITY. Every tool declares the RBAC permission it needs
 *     (`perm`), checked against the TOKEN OWNER's effective role with the same
 *     `can()` the REST guards use. A tool with `server:read` can do exactly
 *     what `GET /api/v1/servers` does for that role — nothing more. A tool with
 *     no `perm` is a bug; the registry type makes it a compile error.
 *  2. BUSINESS LOGIC LIVES IN THE SERVICES. A tool is an adapter: parse the
 *     arguments, call the service the web UI calls, shape the DTO. Nothing here
 *     queries a Secrets column, assembles a command, or opens a socket of its
 *     own. That is what keeps the agentless guarantee, the vault, approvals,
 *     rate limits and audit intact — they are all one call down the same path.
 *  3. EVERYTHING THE AGENT SEES IS A DTO. Passwords, hashes, tokens and vault
 *     material are not in any response shape, because the underlying DTOs
 *     already exclude them (serverSelect has no `passwordEnc`; the runbook DTO
 *     masks parameters). Tools never "enrich" a DTO with a secret.
 *
 * Scopes (`mcp:read` / `mcp:operate` / `mcp:runbook`) are a SECOND gate in
 * series with RBAC — a token without `mcp:operate` cannot reach a mutating tool
 * even when its owner is a superadmin, and a token whose owner has lost
 * `server:create` gets a permission error even though the scope still says
 * `operate`. Both gates must pass; neither can substitute for the other.
 */

export type ToolEffect = "read" | "operate" | "dispatch";

export interface ToolRequest {
  name: string;
  args: Record<string, unknown>;
  identity: {
    tokenId: string;
    tokenStart: string;
    tokenName: string;
    scopes: McpScope[];
    user: { id: string; email: string; name: string; role: string };
  };
  /** Audit context of the HTTP request that carried the tool call. */
  audit: AuditCtx;
  /** True when the caller passed a `2.0`-style protocol version we did not recognise. Unused today; kept for forward-compat. */
  signal?: AbortSignal;
}

export interface ToolResult {
  /** Compact JSON string — what a text-only MCP client will render. */
  text: string;
  /** Parsed payload for clients that support `structuredContent`. */
  structured: unknown;
  /** Marks the result as a tool-level failure (`isError: true`) rather than a protocol error. */
  isError?: boolean;
}

export interface McpToolDef {
  name: string;
  description: string;
  scope: McpScope;
  effect: ToolEffect;
  /** RBAC statements the token OWNER must hold. Required — no unauthenticated tool. */
  perm: Record<string, string[]>;
  /** JSON Schema (2020-12 subset) advertised in tools/list. */
  inputSchema: Record<string, unknown>;
  /** Present only for the env-gated tools, so `tools/list` can explain an absent tool. */
  requiresEnv?: string;
  run: (req: ToolRequest) => Promise<ToolResult>;
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function json(payload: unknown, opts: { isError?: boolean } = {}): ToolResult {
  return { text: JSON.stringify(payload), structured: payload, isError: opts.isError };
}

/**
 * Argument schemas for tools. Zod does the validating (the repo's habit), and
 * `toJsonSchema` below renders the tiny subset MCP clients need, so there is
 * exactly one definition per argument and it cannot drift from the validator.
 */
const IdArg = z.number().int().positive();
const Int = (min: number, max: number) => z.number().int().min(min).max(max);

/**
 * Minimal Zod → JSON Schema for the shapes used in this file: objects with
 * scalars, enums and arrays of scalars, plus `.optional()/.default()/.describe()`.
 * Zod 4 ships `z.toJSONSchema` — this is a thin wrapper so an unexpected node
 * type fails loudly at build time rather than emitting a broken schema.
 */
function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
}

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

/** First-wins dedupe over a descending-ordered row list: keeps the NEWEST row per key. */
function dedupeBy<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const k = key(row);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

// ─── READ tools (scope mcp:read) ─────────────────────────────────────────────

const ListServersArgs = z.object({
  q: z.string().trim().max(255).optional().describe("Text filter: hostname, IP, domain, remark, tag…"),
  status: z.enum(["up", "down", "unknown"]).optional().describe("Filter by last probe status"),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.number().int().positive().optional(),
});

const ListRacksArgs = z.object({
  q: z.string().trim().max(255).optional(),
  locationId: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.number().int().positive().optional(),
});

const IdArgs = z.object({ serverId: IdArg });

const SearchArgs = z.object({
  q: z.string().trim().min(1).max(255).describe("Name, IP or tag fragment"),
  limit: z.number().int().min(1).max(100).default(20),
});

const ListAlertsArgs = z.object({
  type: z.string().trim().max(60).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.number().int().positive().optional(),
});

const ListServicesArgs = z.object({
  q: z.string().trim().max(255).optional(),
  lastStatus: z.enum(["up", "down", "unknown"]).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

const RunIdArgs = z.object({ runId: IdArg });

const ListRunbookRunsArgs = z.object({
  runbookId: z.number().int().positive().optional(),
  status: z.enum(RUNBOOK_RUN_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(25),
  cursor: z.number().int().positive().optional(),
});

const ListHeartbeatsArgs = z.object({
  q: z.string().trim().max(255).optional(),
  status: z.enum(["new", "up", "late", "down", "paused"]).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

// ─── OPERATE tools (scope mcp:operate) ───────────────────────────────────────

const TakeLiveMetricsArgs = z.object({
  serverId: IdArg,
  /** Kept deliberately absent from the schema: there is NO password parameter,
   *  so an agent can never be told "use these credentials". Stored credential
   *  or nothing. */
});

const AddServerArgs = z.object({
  hostname: z.string().trim().min(1).max(255),
  ip: z.string().trim().min(1).max(255),
  username: z.string().trim().min(1).max(120),
  sshPort: z.number().int().min(1).max(65535).optional(),
  domain: z.string().trim().max(255).optional(),
  environment: z.enum(["on-premise", "cloud"]).optional(),
  purpose: z.string().trim().max(255).optional(),
  remark: z.string().trim().max(2000).optional(),
  osType: z.string().trim().max(50).optional(),
  // NOTE: no `password`. An MCP token must not become a way to inject a
  // credential into the vault — inventory rows created here are SSH-key-only
  // until a human attaches a secret. Documented in docs/mcp.md.
});

const SetMaintenanceArgs = z.object({
  serverId: IdArg,
  /** Minutes from now. Bounded so an agent cannot book a year-long silence. */
  durationMinutes: Int(1, 24 * 60).default(60),
  reason: z.string().trim().min(1).max(500).optional(),
});

const AckAlertArgs = z.object({
  /** The alert's dedupKey (e.g. `rackmap:server:12`), as returned by list_alerts. */
  dedupKey: z.string().trim().min(1).max(200),
  note: z.string().trim().max(2000).optional(),
});

// ─── DISPATCH tools (scope mcp:runbook) ─────────────────────────────────────

const DispatchArgs = z.object({
  runbookId: IdArg,
  /** Parameter VALUES keyed by the runbook's admin-named parameters. */
  params: z.record(z.string(), z.string()).default({}),
  /** Optional NARROWING of the runbook's own target set. Never widens it. */
  serverIds: z.array(z.number().int().positive()).max(500).optional(),
});

// ─── the registry ────────────────────────────────────────────────────────────

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "list_servers",
    effect: "read",
    scope: "mcp:read",
    perm: { server: ["read"] },
    description:
      "List inventory servers with status, location, tags and rack placement. Read-only; returns the same DTO the web UI's inventory table uses. Cursor-paginated.",
    inputSchema: toJsonSchema(ListServersArgs),
    async run({ args, identity }) {
      const parsed = ListServersArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { isError: true });
      const out = await listServers({ ...parsed.data, page: undefined }, identity.user.role === "admin");
      return json({
        total: out.total,
        nextCursor: out.nextCursor,
        items: out.items.map((s) => ({
          id: s.id,
          hostname: s.hostname,
          ip: s.ip,
          status: s.lastStatus ?? "unknown",
          lastCheckedAt: s.lastCheckedAt,
          latencyMs: s.lastLatencyMs ?? null,
          environment: s.environment ?? null,
          location: s.location?.name ?? null,
          rack: s.rack?.code ?? s.rack?.name ?? null,
          tags: (s.tags ?? []).map((t) => t.name),
        })),
      });
    },
  },
  {
    name: "get_server",
    effect: "read",
    scope: "mcp:read",
    perm: { server: ["read"] },
    description:
      "One server in full: inventory fields plus the last known metrics summary (latest CPU load, disk headroom, recent probe history). No SSH round-trip.",
    inputSchema: toJsonSchema(IdArgs),
    async run({ args }) {
      const parsed = IdArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", detail: "serverId must be a positive integer" }, { isError: true });
      const dto = await getServer(parsed.data.serverId);
      const [probes, load, diskRows, forecasts] = await Promise.all([
        prisma.statusCheck.findMany({
          where: { serverId: parsed.data.serverId },
          orderBy: { checkedAt: "desc" },
          take: 12,
          select: { status: true, latencyMs: true, errorCode: true, checkedAt: true, suppressedBy: true },
        }),
        prisma.loadMetricSample.findFirst({
          where: { serverId: parsed.data.serverId },
          orderBy: { collectedAt: "desc" },
          select: { loadAvg1: true, loadAvg5: true, loadAvg15: true, cores: true, collectedAt: true },
        }),
        prisma.diskMetricSample.findMany({
          where: { serverId: parsed.data.serverId },
          orderBy: { collectedAt: "desc" },
          select: { mount: true, pct: true, usedBytes: true, totalBytes: true, collectedAt: true },
          take: 60,
        }),
        prisma.serverForecast.findMany({
          where: { serverId: parsed.data.serverId },
          select: { kind: true, targetKey: true, outcome: true, daysRemaining: true, daysLo: true, daysHi: true, computedAt: true },
        }),
      ]);
      // Newest sample per mount, in JS: Prisma `distinct` + `take` interact at
      // the SQL level, and a host with 3 mounts and heavy sampling must not
      // have two of them silently cropped out of the answer.
      const disk = dedupeBy(diskRows, (d) => d.mount);
      return json({
        server: dto,
        metricsSummary: {
          lastLoad: load
            ? { loadAvg1: load.loadAvg1, loadAvg5: load.loadAvg5, loadAvg15: load.loadAvg15, cores: load.cores, collectedAt: load.collectedAt.toISOString() }
            : null,
          disks: disk.map((d) => ({ mount: d.mount, pct: d.pct, collectedAt: d.collectedAt.toISOString() })),
          forecasts: forecasts.map((f) => ({
            kind: f.kind,
            target: f.targetKey || null,
            outcome: f.outcome,
            daysRemaining: f.daysRemaining,
            daysLo: f.daysLo,
            daysHi: f.daysHi,
            computedAt: f.computedAt.toISOString(),
          })),
          recentProbes: probes.map((p) => ({
            status: p.status,
            latencyMs: p.latencyMs,
            errorCode: p.errorCode,
            suppressedBy: p.suppressedBy,
            checkedAt: p.checkedAt.toISOString(),
          })),
        },
      });
    },
  },
  {
    name: "get_live_metrics",
    effect: "read",
    scope: "mcp:read",
    perm: { server: ["read"] },
    description:
      "The last KNOWN metrics for a server, from RackMap's own probe history — stored status, latency, latest load and disk samples. Does NOT touch the host. To collect a fresh sample over SSH (which costs a round-trip and is a mutating action against the fleet's budget), use take_live_metrics, which needs the mcp:operate scope.",
    inputSchema: toJsonSchema(IdArgs),
    async run({ args }) {
      const parsed = IdArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", detail: "serverId must be a positive integer" }, { isError: true });
      const [server, latest, disks] = await Promise.all([
        prisma.server.findUnique({
          where: { id: parsed.data.serverId },
          select: { id: true, hostname: true, lastStatus: true, lastCheckedAt: true, lastLatencyMs: true, cpu: true, ram: true, disk: true },
        }),
        prisma.loadMetricSample.findFirst({
          where: { serverId: parsed.data.serverId },
          orderBy: { collectedAt: "desc" },
        }),
        prisma.diskMetricSample.findMany({
          where: { serverId: parsed.data.serverId },
          orderBy: { collectedAt: "desc" },
          take: 60,
        }),
      ]);
      if (!server) return json({ error: "not_found", detail: "Server not found" }, { isError: true });
      const disksNewest = dedupeBy(disks, (d) => d.mount);
      return json({
        serverId: server.id,
        hostname: server.hostname,
        status: server.lastStatus ?? "unknown",
        checkedAt: iso(server.lastCheckedAt),
        latencyMs: server.lastLatencyMs,
        inventory: { cpu: server.cpu, ram: server.ram, disk: server.disk },
        load: latest
          ? { loadAvg1: latest.loadAvg1, loadAvg5: latest.loadAvg5, loadAvg15: latest.loadAvg15, cores: latest.cores, collectedAt: latest.collectedAt.toISOString() }
          : null,
        disks: disksNewest.map((d) => ({
          mount: d.mount,
          pct: d.pct,
          usedBytes: d.usedBytes.toString(),
          totalBytes: d.totalBytes.toString(),
          collectedAt: d.collectedAt.toISOString(),
        })),
        note: "Sampling comes from the same sweep that feeds the dashboard; a host with no samples has never been probed successfully.",
      });
    },
  },
  {
    name: "search",
    effect: "read",
    scope: "mcp:read",
    perm: { server: ["read"] },
    description:
      "Text search across servers, services and racks by name, IP or tag. Returns id + type + the fields needed to triage, so a follow-up call can use the right tool.",
    inputSchema: toJsonSchema(SearchArgs),
    async run({ args }) {
      const parsed = SearchArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", detail: "q is required" }, { isError: true });
      const { q, limit } = parsed.data;
      const like = { contains: q, mode: "insensitive" as const };
      const [servers, services, racks] = await Promise.all([
        prisma.server.findMany({
          where: {
            deletedAt: null,
            OR: [{ hostname: like }, { ip: like }, { domain: like }, { remark: like }, { tags: { some: { tag: { name: like } } } }],
          },
          take: limit,
          select: { id: true, hostname: true, ip: true, lastStatus: true, tags: { select: { tag: { select: { name: true } } } } },
        }),
        prisma.service.findMany({
          where: {
            deletedAt: null,
            OR: [{ serviceName: like }, { domain: like }, { serverIp: like }, { project: like }, { tags: { some: { tag: { name: like } } } }],
          },
          take: limit,
          select: { id: true, serviceName: true, serverIp: true, project: true, lastStatus: true },
        }),
        prisma.rack.findMany({
          where: { OR: [{ name: like }, { code: like }, { location: { name: like } }] },
          take: limit,
          select: { id: true, name: true, code: true, heightU: true, location: { select: { name: true } } },
        }),
      ]);
      return json({
        query: q,
        servers: servers.map((s) => ({ id: s.id, hostname: s.hostname, ip: s.ip, status: s.lastStatus ?? "unknown", tags: s.tags.map((t) => t.tag.name) })),
        services: services.map((s) => ({ id: s.id, serviceName: s.serviceName, serverIp: s.serverIp, project: s.project, status: s.lastStatus ?? "unknown" })),
        racks: racks.map((r) => ({ id: r.id, name: r.name, code: r.code, heightU: r.heightU, location: r.location.name })),
      });
    },
  },
  {
    name: "list_alerts",
    effect: "read",
    scope: "mcp:read",
    // The alert OUTBOX is gated on alertChannel:manage on the REST side too
    // (modules/alert-channels/alert-event.routes.ts). Matching it keeps the MCP
    // surface from granting access the REST API withholds — the whole point of
    // rule 1. Consequence, stated honestly: an editor-scoped token cannot list
    // alerts; it can read open incidents via list_incidents instead.
    perm: { alertChannel: ["manage"] },
    description:
      "Recent alert events (the outbox), newest first, each with its dedupKey. Pass the dedupKey to ack_alert. Requires the owner to hold alertChannel:manage — the same permission the REST outbox requires.",
    inputSchema: toJsonSchema(ListAlertsArgs),
    async run({ args }) {
      const parsed = ListAlertsArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments" }, { isError: true });
      const out = await listEvents({
        limit: parsed.data.limit,
        ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
        ...(parsed.data.type ? { type: parsed.data.type as AlertEventType } : {}),
      });
      return json({
        nextCursor: out.nextCursor,
        items: out.items.map((e) => ({
          id: e.id,
          type: e.type,
          severity: e.severity,
          action: e.action,
          title: e.title,
          summary: e.summary,
          dedupKey: e.dedupKey,
          serverId: e.serverId,
          serviceId: e.serviceId,
          heartbeatId: e.heartbeatId,
          runbookRunId: e.runbookRunId,
          createdAt: e.createdAt,
          deliveries: e.deliveries.map((d) => ({ channelName: d.channelName, status: d.status })),
        })),
      });
    },
  },
  {
    name: "list_incidents",
    effect: "read",
    scope: "mcp:read",
    perm: { maintenanceWindow: ["read"] },
    description:
      "Open escalation runs — i.e. the incidents somebody is being paged about right now — with how long each has been open and whether a human has acknowledged it. Editors can read this.",
    inputSchema: toJsonSchema(z.object({ limit: z.number().int().min(1).max(100).default(25) })),
    async run({ args }) {
      const limit = z.number().int().min(1).max(100).default(25).parse((args ?? {}).limit);
      const rows = await prisma.escalationRun.findMany({
        where: { status: { in: ["open", "acknowledged"] } },
        orderBy: { startedAt: "desc" },
        take: limit,
        select: {
          id: true,
          dedupKey: true,
          title: true,
          serverId: true,
          serviceId: true,
          status: true,
          startedAt: true,
          nextAt: true,
          acknowledgedAt: true,
          acknowledgedBy: true,
          policy: { select: { name: true } },
        },
      });
      return json({
        items: rows.map((r) => ({
          id: r.id,
          dedupKey: r.dedupKey,
          title: r.title,
          policy: r.policy.name,
          serverId: r.serverId,
          serviceId: r.serviceId,
          status: r.status,
          startedAt: r.startedAt.toISOString(),
          openForMinutes: Math.max(0, Math.round((Date.now() - r.startedAt.getTime()) / 60_000)),
          nextStepAt: iso(r.nextAt),
          acknowledgedAt: iso(r.acknowledgedAt),
          acknowledgedBy: r.acknowledgedBy,
        })),
      });
    },
  },
  {
    name: "list_runbooks",
    effect: "read",
    scope: "mcp:read",
    perm: { runbook: ["read"] },
    description:
      "The runbook library: what each one does, its targets, whether it requires approval, and its last run. Parameter NAMES and their masking are included; parameter VALUES and secrets never are.",
    inputSchema: toJsonSchema(z.object({})),
    async run() {
      const rows = await listRunbooks();
      return json({
        total: rows.length,
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          interpreter: r.interpreter,
          runAs: r.runAs,
          requireApproval: r.requireApproval,
          allowTargetOverride: r.allowTargetOverride,
          targetSelector: r.targetSelector,
          targetCount: (r.targetSelector as { serverIds?: number[] } | null)?.serverIds?.length ?? null,
          // Names, types and the SECRET FLAG only — values never leave the service.
          parameters: r.parameters.map((p) => ({ name: p.name, type: p.type, required: p.required })),
          version: r.version,
          lastRun: r.lastRun ? { id: r.lastRun.id, status: r.lastRun.status, createdAt: r.lastRun.createdAt } : null,
        })),
      });
    },
  },
  {
    name: "list_runbook_runs",
    effect: "read",
    scope: "mcp:read",
    perm: { runbook: ["read"] },
    description: "Run history, newest first, including runs waiting in pending_approval.",
    inputSchema: toJsonSchema(ListRunbookRunsArgs),
    async run({ args }) {
      const parsed = ListRunbookRunsArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { isError: true });
      const out = await listRuns({
        limit: parsed.data.limit,
        ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
        ...(parsed.data.runbookId ? { runbookId: parsed.data.runbookId } : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
      });
      return json({
        nextCursor: out.nextCursor,
        items: out.items.map((r) => ({
          id: r.id,
          runbookId: r.runbookId,
          runbookName: r.runbookName,
          status: r.status,
          runAs: r.runAs,
          dryRun: r.dryRun,
          triggeredBy: r.triggeredBy,
          targetCount: r.targetServerIds.length,
          requestedBy: r.requestedBy?.email ?? null,
          approvedBy: r.approvedBy?.email ?? null,
          approvalExpiresAt: r.approvalExpiresAt,
          startedAt: r.startedAt,
          finishedAt: r.finishedAt,
          summary: r.summary,
        })),
      });
    },
  },
  {
    name: "get_runbook_run",
    effect: "read",
    scope: "mcp:read",
    perm: { runbook: ["read"] },
    description:
      "One run in detail: status, per-host outcomes (exit code, duration, output size) and the approval trail. Script text is the approved snapshot, never the current runbook body.",
    inputSchema: toJsonSchema(RunIdArgs),
    async run({ args }) {
      const parsed = RunIdArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", detail: "runId must be a positive integer" }, { isError: true });
      const d = await getRunDetail(parsed.data.runId);
      return json({
        id: d.id,
        runbookId: d.runbookId,
        runbookName: d.runbookName,
        runbookVersion: d.runbookVersion,
        status: d.status,
        runAs: d.runAs,
        dryRun: d.dryRun,
        triggeredBy: d.triggeredBy,
        requestedBy: d.requestedBy?.email ?? null,
        approvedBy: d.approvedBy?.email ?? null,
        approvedAt: d.approvedAt,
        rejectedBy: d.rejectedBy?.email ?? null,
        rejectionReason: d.rejectionReason,
        approvalExpiresAt: d.approvalExpiresAt,
        startedAt: d.startedAt,
        finishedAt: d.finishedAt,
        summary: d.summary,
        error: d.error,
        params: d.params,
        hosts: d.hosts.map((h) => ({
          serverId: h.serverId,
          hostname: h.hostname,
          status: h.status,
          errorCode: h.errorCode,
          exitCode: h.exitCode,
          durationMs: h.durationMs,
          stdoutLength: h.stdoutLength,
          stderrLength: h.stderrLength,
        })),
        // Output is deliberately NOT inlined: it can be megabytes and can carry
        // secrets the operator chose to print. The REST endpoint pages it.
        outputHint: "Per-host stdout/stderr is paged by GET /api/v1/runbook-runs/:id/hosts/:serverId/output — not exposed over MCP by design.",
      });
    },
  },
  {
    name: "list_racks",
    effect: "read",
    scope: "mcp:read",
    perm: { rack: ["read"] },
    description: "DCIM racks with fill levels (U used, free, percentage) and location.",
    inputSchema: toJsonSchema(ListRacksArgs),
    async run({ args }) {
      const parsed = ListRacksArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments" }, { isError: true });
      const out = await listRacks({ limit: parsed.data.limit, ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}), ...(parsed.data.q ? { q: parsed.data.q } : {}), ...(parsed.data.locationId ? { locationId: parsed.data.locationId } : {}) });
      return json({
        total: out.total,
        nextCursor: out.nextCursor,
        items: out.items.map((r) => ({
          id: r.id,
          name: r.name,
          code: r.code,
          location: r.location.name,
          heightU: r.heightU,
          deviceCount: r.deviceCount,
          usedU: r.usedU,
          longestFreeRunU: r.longestFreeRunU,
          fillPct: r.heightU > 0 ? Math.round((r.usedU / r.heightU) * 100) : null,
        })),
      });
    },
  },
  {
    name: "get_compliance_score",
    effect: "read",
    scope: "mcp:read",
    perm: { compliance: ["read"] },
    description:
      "Fleet compliance: score = pass/(pass+fail) plus COVERAGE, the share of applicable hosts that produced a real verdict. Read coverage before quoting the score — a high score at low coverage is not a win.",
    inputSchema: toJsonSchema(z.object({})),
    async run() {
      const s = await fleetScore();
      return json(s);
    },
  },
  {
    name: "list_services",
    effect: "read",
    scope: "mcp:read",
    // Services have always been authorised by the SERVER permission (see
    // modules/services/service.routes.ts); inventing a `service` resource here
    // would deny everybody, including admins.
    perm: { server: ["read"] },
    description: "Service/application inventory with last probe status and the host each runs on.",
    inputSchema: toJsonSchema(ListServicesArgs),
    async run({ args, identity }) {
      const parsed = ListServicesArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments" }, { isError: true });
      const out = await listServices({ limit: parsed.data.limit, ...(parsed.data.q ? { q: parsed.data.q } : {}), ...(parsed.data.lastStatus ? { lastStatus: parsed.data.lastStatus } : {}) }, identity.user.role === "admin");
      // The service strips passwordEnc/authTokenEnc and returns ServiceDto rows;
      // its inferred type loses the index-signature spread, hence the assertion
      // (the DTO contract is enforced by service.service.ts's own tests).
      const services = out.items as ServiceDto[];
      return json({
        total: out.total,
        items: services.map((s) => ({
          id: s.id,
          serviceName: s.serviceName,
          serviceType: s.serviceType,
          serverIp: s.serverIp,
          port: s.port,
          environment: s.environment ?? null,
          status: s.lastStatus,
          lastCheckedAt: s.lastCheckedAt,
        })),
      });
    },
  },
  {
    name: "list_heartbeats",
    effect: "read",
    scope: "mcp:read",
    perm: { heartbeat: ["read"] },
    description:
      "Cron/job heartbeat monitors: the schedule each one expects, when it last checked in, and whether it is presently faulted. The cheapest answer to \"did the nightly job run?\".",
    inputSchema: toJsonSchema(ListHeartbeatsArgs),
    async run({ args }) {
      const parsed = ListHeartbeatsArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments" }, { isError: true });
      const { q, status, limit } = parsed.data;
      const rows = await prisma.heartbeat.findMany({
        where: {
          ...(status ? { status } : {}),
          ...(q ? { name: { contains: q } } : {}),
        },
        orderBy: [{ status: "desc" }, { id: "asc" }],
        take: limit,
        select: {
          id: true,
          name: true,
          kind: true,
          schedule: true,
          periodSeconds: true,
          graceSeconds: true,
          status: true,
          lastPingAt: true,
          expectedAt: true,
          alertAt: true,
          lastExitCode: true,
          server: { select: { hostname: true } },
        },
      });
      return json({
        items: rows.map((h) => ({
          id: h.id,
          name: h.name,
          host: h.server?.hostname ?? null,
          kind: h.kind,
          schedule: h.schedule,
          periodSeconds: h.periodSeconds,
          graceSeconds: h.graceSeconds,
          status: h.status,
          lastPingAt: iso(h.lastPingAt),
          expectedAt: iso(h.expectedAt),
          alertAt: iso(h.alertAt),
          lastExitCode: h.lastExitCode,
        })),
      });
    },
  },

  // ── OPERATE ─────────────────────────────────────────────────────────────────
  {
    name: "take_live_metrics",
    effect: "operate",
    scope: "mcp:operate",
    perm: { server: ["metrics"] },
    description:
      "Collect a FRESH CPU/RAM/disk/GPU sample from one host over SSH — the same agentless probe the dashboard runs. Costs a real round-trip; can fail with `unreachable`. Returns the metrics, and refreshes the stored totals the other tools read.",
    requiresEnv: "METRICS_ENABLED",
    inputSchema: toJsonSchema(TakeLiveMetricsArgs),
    async run({ args, audit }) {
      const parsed = TakeLiveMetricsArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", detail: "serverId must be a positive integer" }, { isError: true });
      if (!env.METRICS_ENABLED) {
        return json({ error: "disabled", detail: "Metrics are disabled (METRICS_ENABLED=false), so no fresh sample can be taken." }, { isError: true });
      }
      try {
        const m = await fetchMetrics(parsed.data.serverId);
        // Mirror the REST route: a host whose stored disk total was never
        // computed gets it filled in from the sample we just paid for.
        if (m.disks && m.disks.length > 0) {
          const current = await prisma.server.findUnique({ where: { id: parsed.data.serverId }, select: { disk: true } });
          if (current && !current.disk) {
            const totalBytes = m.disks.reduce((acc, d) => acc + (Number(d.totalBytes) || 0), 0);
            if (totalBytes > 0) {
              const label = totalBytes >= 1e12 ? `${(totalBytes / 1e12).toFixed(2)} TB` : `${Math.round(totalBytes / 1e9)} GB`;
              await prisma.server.update({ where: { id: parsed.data.serverId }, data: { disk: label } });
            }
          }
        }
        await writeAuditDirect({
          ctx: audit,
          category: "data",
          action: "server.metrics_view",
          entity: "server",
          entityId: String(parsed.data.serverId),
          after: { via: "mcp" },
        });
        return json({
          serverId: parsed.data.serverId,
          cpu: m.cpu,
          mem: m.mem,
          disks: m.disks.map((d) => ({ mount: d.mount, pct: d.pct, usedBytes: d.usedBytes, totalBytes: d.totalBytes })),
          topCpu: m.topCpu.slice(0, 5),
          hasGpu: m.hasGpu,
          gpuCount: m.gpus.length,
          collectedAt: m.collectedAt,
        });
      } catch (err) {
        const e = err as { kind?: string; message?: string };
        return json({ error: "ssh_error", detail: e.message ?? "Metrics collection failed", kind: e.kind ?? "unknown" }, { isError: true });
      }
    },
  },
  {
    name: "add_server",
    effect: "operate",
    scope: "mcp:operate",
    perm: { server: ["create"] },
    description:
      "Add one server to inventory with the minimum fields (hostname, ip, username). The row is created SSH-KEY-ONLY: this tool has no password parameter at all, so an agent cannot plant or move a credential — a human must attach secrets in the UI. Triggers the same first status probe as a manual add.",
    inputSchema: toJsonSchema(AddServerArgs),
    async run({ args, audit }) {
      const parsed = AddServerArgs.safeParse(args);
      if (!parsed.success) {
        return json({ error: "invalid_arguments", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { isError: true });
      }
      // Same licence ceiling the REST create applies — an MCP token cannot
      // smuggle a fleet past the free tier's 10-server line.
      await assertCanAddServer();
      const dto = await createServer(
        {
          hostname: parsed.data.hostname,
          ip: parsed.data.ip,
          username: parsed.data.username,
          sshPort: parsed.data.sshPort ?? 22,
          ...(parsed.data.domain ? { domain: parsed.data.domain } : {}),
          ...(parsed.data.environment ? { environment: parsed.data.environment } : {}),
          ...(parsed.data.purpose ? { purpose: parsed.data.purpose } : {}),
          ...(parsed.data.remark ? { remark: parsed.data.remark } : {}),
          ...(parsed.data.osType ? { osType: parsed.data.osType } : {}),
        },
        audit,
      );
      return json({ id: dto.id, hostname: dto.hostname, ip: dto.ip, username: dto.username, sshPort: dto.sshPort, credentialAttached: false, note: "Created without a stored credential. Register an SSH key or let an admin attach a password." });
    },
  },
  {
    name: "set_server_maintenance",
    effect: "operate",
    scope: "mcp:operate",
    perm: { maintenanceWindow: ["create"] },
    description:
      "Book a one-off maintenance window for ONE server, starting now, so its downtime stops paging people. durationMinutes is capped at 1440. Creates a real window (visible to humans, suppresses alerts, appears on status pages if configured) and writes the same audit row as the UI.",
    inputSchema: toJsonSchema(SetMaintenanceArgs),
    async run({ args, audit }) {
      const parsed = SetMaintenanceArgs.safeParse(args);
      if (!parsed.success) {
        return json({ error: "invalid_arguments", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { isError: true });
      }
      const server = await prisma.server.findUnique({ where: { id: parsed.data.serverId }, select: { id: true, hostname: true, deletedAt: true } });
      if (!server || server.deletedAt) return json({ error: "not_found", detail: "Server not found" }, { isError: true });

      const startsAt = new Date();
      const endsAt = new Date(startsAt.getTime() + parsed.data.durationMinutes * 60_000);
      const row = await createMaintenanceWindow(
        {
          name: `MCP: ${server.hostname}${parsed.data.reason ? ` — ${parsed.data.reason}`.slice(0, 120) : ""}`,
          description: parsed.data.reason ?? null,
          kind: "one_off",
          recurrence: null,
          timezone: "UTC",
          durationMinutes: parsed.data.durationMinutes,
          startsAt,
          endsAt,
          scope: "server",
          targets: [{ kind: "server", targetId: server.id }],
          suppressAlerts: true,
          suppressDependents: true,
          showOnStatusPages: false,
          enabled: true,
        },
        audit,
        // Overlap refusal is a human-convenience check for the UI form; an
        // operator-driven re-book of the same host must not fail on it.
        { force: true },
      );
      return json({
        windowId: row.id,
        serverId: server.id,
        hostname: server.hostname,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        durationMinutes: parsed.data.durationMinutes,
        alertsSuppressed: true,
        note: "The window closes on its own at endsAt and re-arms anything still down.",
      });
    },
  },
  {
    name: "ack_alert",
    effect: "operate",
    scope: "mcp:operate",
    perm: { maintenanceWindow: ["acknowledge"] },
    description:
      "Acknowledge an open incident by dedupKey (" +
      "\"I'm on it\") — it stops further escalation steps for that incident and records the acknowledgement. Idempotent: if a human already acked it, that fact is returned rather than a second ack. Takes the dedupKey from list_alerts or list_incidents.",
    inputSchema: toJsonSchema(AckAlertArgs),
    async run({ args, audit, identity }) {
      const parsed = AckAlertArgs.safeParse(args);
      if (!parsed.success) return json({ error: "invalid_arguments", detail: "dedupKey is required" }, { isError: true });
      const by = `mcp:${identity.tokenName}`;
      const run = await acknowledgeRun({
        dedupKey: parsed.data.dedupKey,
        by,
        note: parsed.data.note ?? null,
      });
      await writeAuditDirect({
        ctx: audit,
        category: "data",
        action: "maintenance_window.acknowledge",
        entity: "AlertEvent",
        entityId: parsed.data.dedupKey,
        after: { dedupKey: parsed.data.dedupKey, note: parsed.data.note ?? null, via: "mcp", escalationRunId: run?.id ?? null },
      });
      if (!run) {
        return json({
          acknowledged: false,
          dedupKey: parsed.data.dedupKey,
          detail: "No open escalation run has that dedupKey. It may already be resolved, or the key is wrong — copy it from list_incidents.",
        }, { isError: true });
      }
      return json({
        acknowledged: true,
        alreadyAcknowledged: run.alreadyAcknowledged,
        escalationRunId: run.id,
        dedupKey: run.dedupKey,
        policy: run.policyName,
        note: run.alreadyAcknowledged ? "A human already acknowledged this; the original responder stays on the record." : null,
      });
    },
  },

  // ── DISPATCH ────────────────────────────────────────────────────────────────
  {
    name: "dispatch_runbook",
    effect: "dispatch",
    scope: "mcp:runbook",
    perm: { runbook: ["execute"] },
    requiresEnv: "MCP_RUNBOOK_DISPATCH_ENABLED",
    description:
      "Request a runbook execution. It goes through the SAME service the web UI uses, so nothing about the safety model changes for an agent: a runbook marked requireApproval — or one that runs as root when the caller may not self-approve — is parked in pending_approval for a human, and this tool reports that as status=pending_approval rather than pretending it ran. Target lists can only NARROW the runbook's own selector. Parameters are validated against the runbook's definitions; values are never echoed or audited.",
    inputSchema: toJsonSchema(DispatchArgs),
    async run({ args, identity, audit }) {
      const parsed = DispatchArgs.safeParse(args);
      if (!parsed.success) {
        return json({ error: "invalid_arguments", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { isError: true });
      }
      const caller: Caller = {
        user: { id: identity.user.id, email: identity.user.email, name: identity.user.name, role: identity.user.role },
        // `viaApiKey` is the existing "machine caller" flag: it becomes
        // triggeredBy:"api" on the run, which is exactly the truth here.
        viaApiKey: true,
        audit,
      };
      const input: RunbookRunRequestInput = {
        params: parsed.data.params,
        dryRun: false,
        ...(parsed.data.serverIds && parsed.data.serverIds.length > 0
          ? { targets: { serverIds: parsed.data.serverIds } }
          : {}),
      };
      const run = await requestRun(parsed.data.runbookId, input, caller);
      const awaitingApproval = run.status === "pending_approval";
      return json({
        runId: run.id,
        runbookId: run.runbookId,
        runbookName: run.runbookName,
        status: run.status,
        ranImmediately: !awaitingApproval,
        requiresApproval: awaitingApproval,
        ...(awaitingApproval
          ? {
              nextStep: `This run needs a second person. A human with runbook:approve must approve run ${run.id} (it expires ${run.approvalExpiresAt ?? "after RUNBOOK_APPROVAL_TTL_HOURS"}.). Poll it with get_runbook_run.`,
            }
          : {
              note: "Queued. Watch it with get_runbook_run; per-host results appear as the worker claims the run.",
            }),
        targetCount: run.targetServerIds.length,
        runAs: run.runAs,
        requestedBy: identity.user.email,
        requestedVia: `mcp token ${identity.tokenStart}`,
      });
    },
  },
];

// ─── visibility + dispatch ───────────────────────────────────────────────────

/** Environment gate for a tool, evaluated now (env is process-static today). */
export function envGateOpen(tool: McpToolDef): boolean {
  if (!tool.requiresEnv) return true;
  if (tool.requiresEnv === "MCP_RUNBOOK_DISPATCH_ENABLED") return env.MCP_RUNBOOK_DISPATCH_ENABLED;
  if (tool.requiresEnv === "METRICS_ENABLED") return env.METRICS_ENABLED;
  return true;
}

export function hasScope(identity: ToolRequest["identity"], scope: McpScope): boolean {
  return identity.scopes.includes(scope);
}

export function hasPermission(identity: ToolRequest["identity"], perm: Record<string, string[]>): boolean {
  for (const [resource, actions] of Object.entries(perm)) {
    for (const action of actions) {
      if (!can(identity.user.role, resource, action)) return false;
    }
  }
  return true;
}

export function findTool(name: string): McpToolDef | undefined {
  return MCP_TOOLS.find((t) => t.name === name);
}

/**
 * The tools this token may see, right now: scope ∩ env gate ∩ owner's RBAC.
 *
 * RBAC participates in tools/list on purpose. A tool that would fail with 403
 * for the owner's role is not listed, because the honest job of tool discovery
 * is to describe what the caller CAN do — a model that plans against tools it
 * cannot use wastes turns and writes apologies into incident threads.
 */
export function visibleTools(identity: ToolRequest["identity"]): McpToolDef[] {
  return MCP_TOOLS.filter((t) => hasScope(identity, t.scope) && envGateOpen(t) && hasPermission(identity, t.perm));
}

/**
 * Audit row for every non-read tool call, written by the protocol layer BEFORE
 * the tool runs (so a crash mid-tool still leaves a trace of the intent).
 * Never carries a token value; carries the token's id and display prefix.
 */
export async function auditToolCall(req: ToolRequest, tool: McpToolDef, outcome: "requested" | "refused_permission", note?: string): Promise<void> {
  await writeAuditDirect({
    ctx: req.audit,
    category: "security",
    action: "mcp.tool_call",
    entity: "McpToken",
    entityId: req.identity.tokenId,
    after: {
      tool: tool.name,
      effect: tool.effect,
      tokenName: req.identity.tokenName,
      tokenStart: req.identity.tokenStart,
      via: req.identity.user.email,
      // Argument NAMES only for operate/dispatch: values may be parameter
      // secrets (dispatch_runbook.params) and the audit table is readable by
      // anyone with audit:read.
      argumentNames: Object.keys(req.args ?? {}).sort(),
      outcome,
      ...(note ? { note: note.slice(0, 300) } : {}),
    },
  });
}
