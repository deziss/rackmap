import { z } from "zod";

/**
 * Public status pages (T1-4).
 *
 * Two very different DTO families live here, and the difference is a security
 * boundary:
 *
 *  - `StatusPage*`            — the admin view. May name servers, ids, tokens.
 *  - `PublicStatusPage*`      — the anonymous view. Contains ONLY displayName /
 *                               description / aggregated numbers. No hostname,
 *                               no IP, no domain, no email, no ids of entities
 *                               outside the page, nothing about a component the
 *                               page does not list. The API builds these objects
 *                               field by field from an explicit `select`, so a
 *                               new column cannot leak by accident.
 */

export const STATUS_PAGE_VISIBILITIES = ["public", "token"] as const;
export const StatusPageVisibility = z.enum(STATUS_PAGE_VISIBILITIES);
export type StatusPageVisibility = z.infer<typeof StatusPageVisibility>;

export const STATUS_COMPONENT_KINDS = ["server", "service", "heartbeat"] as const;
export const StatusComponentKind = z.enum(STATUS_COMPONENT_KINDS);
export type StatusComponentKind = z.infer<typeof StatusComponentKind>;

/** Aggregated health a viewer can see. Derived, never stored on the component. */
export const PUBLIC_COMPONENT_STATUSES = [
  "operational",
  "degraded",
  "down",
  "under_maintenance",
  "unknown",
] as const;
export const PublicComponentStatus = z.enum(PUBLIC_COMPONENT_STATUSES);
export type PublicComponentStatus = z.infer<typeof PublicComponentStatus>;

/** URL-safe slug; also the only identifier the public API accepts. */
export const STATUS_PAGE_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;

/** Slugs that would collide with an app route or an admin surface. */
export const RESERVED_SLUGS = [
  "api",
  "auth",
  "status",
  "admin",
  "login",
  "logout",
  "signin",
  "sign-in",
  "settings",
  "servers",
  "services",
  "health",
  "ping",
  "public",
  "audit",
  "users",
  "runbooks",
  "heartbeats",
  "maintenance",
  "internal",
] as const;

/** Not a secret, but must not be confused with one: a plain hex colour. */
const AccentColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use #rrggbb").nullish();

/** Only http(s) — a data: or javascript: logo URL would be an XSS vector. */
const LogoUrl = z.string().url().max(500).nullish();

const ComponentInput = z.object({
  kind: StatusComponentKind,
  serverId: z.number().int().positive().optional(),
  serviceId: z.number().int().positive().optional(),
  heartbeatId: z.number().int().positive().optional(),
  displayName: z.string().min(1).max(120),
  description: z.string().max(500).nullish(),
  hidden: z.boolean().default(false),
});

/** Exactly one target id, matching `kind`. */
const ComponentList = z
  .array(ComponentInput)
  .max(100)
  .superRefine((list, ctx) => {
    for (const [i, c] of list.entries()) {
      const ids = [c.serverId, c.serviceId, c.heartbeatId].filter((x) => x !== undefined);
      if (ids.length !== 1) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `A ${c.kind} component needs exactly one target id`,
        });
        continue;
      }
      const provided = c.kind === "server" ? c.serverId : c.kind === "service" ? c.serviceId : c.heartbeatId;
      if (provided === undefined) {
        ctx.addIssue({ code: "custom", path: [i], message: `A ${c.kind} component needs a ${c.kind} id` });
      }
    }
  });

const Slug = z
  .string()
  .regex(STATUS_PAGE_SLUG_PATTERN, "Use lowercase letters, digits and dashes (2-60 chars)")
  // "status", "api", "health" and friends would shadow a real route.
  .refine((s: string) => (RESERVED_SLUGS as readonly string[]).includes(s) === false, {
    message: "This slug is reserved",
  });

export const StatusPageCreateInput = z.object({
  name: z.string().min(1).max(120),
  slug: Slug,
  headline: z.string().max(160).nullish(),
  description: z.string().max(2000).nullish(),
  accentColor: AccentColor,
  logoUrl: LogoUrl,
  visibility: StatusPageVisibility.default("public"),
  showUptime: z.boolean().default(true),
  showHistory: z.boolean().default(true),
  showSsl: z.boolean().default(true),
  showHeartbeats: z.boolean().default(true),
  historyDays: z.number().int().min(1).max(365).default(90),
  enabled: z.boolean().default(true),
  components: ComponentList.default([]),
});
export type StatusPageCreateInput = z.infer<typeof StatusPageCreateInput>;

export const StatusPageUpdateInput = StatusPageCreateInput.partial();
export type StatusPageUpdateInput = z.infer<typeof StatusPageUpdateInput>;

export const StatusPageComponentDto = z.object({
  id: z.number().int(),
  kind: StatusComponentKind,
  serverId: z.number().int().nullable(),
  serviceId: z.number().int().nullable(),
  heartbeatId: z.number().int().nullable(),
  displayName: z.string(),
  description: z.string().nullable(),
  hidden: z.boolean(),
  position: z.number().int(),
  /** What the component is actually called in the inventory, for the editor. */
  sourceName: z.string().nullable(),
});
export type StatusPageComponentDto = z.infer<typeof StatusPageComponentDto>;

export const StatusPageDto = z.object({
  id: z.number().int(),
  name: z.string(),
  slug: z.string(),
  headline: z.string().nullable(),
  description: z.string().nullable(),
  accentColor: z.string().nullable(),
  logoUrl: z.string().nullable(),
  visibility: StatusPageVisibility,
  showUptime: z.boolean(),
  showHistory: z.boolean(),
  showSsl: z.boolean(),
  showHeartbeats: z.boolean(),
  historyDays: z.number().int(),
  enabled: z.boolean(),
  components: z.array(StatusPageComponentDto),
  /** Set only by create / rotate: the raw access token, shown exactly once. */
  accessToken: z.string().optional(),
  /** Masked hint for a token-protected page, e.g. "aB3…x9". */
  tokenPrefix: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StatusPageDto = z.infer<typeof StatusPageDto>;

export const StatusPageListResponse = z.object({
  items: z.array(StatusPageDto),
  total: z.number().int(),
});
export type StatusPageListResponse = z.infer<typeof StatusPageListResponse>;

/** One day of the history bar. `day` is a UTC yyyy-mm-dd. */
export const PublicHistorySegment = z.object({
  day: z.string(),
  /** Minutes the component was reachable, out of 1440. */
  upMinutes: z.number().int(),
  /** Minutes counted as maintenance (excluded from downtime in `uptimePercent`). */
  maintenanceMinutes: z.number().int(),
  status: PublicComponentStatus,
});
export type PublicHistorySegment = z.infer<typeof PublicHistorySegment>;

export const PublicComponentDto = z.object({
  /** The only name a viewer ever sees for this component. */
  name: z.string(),
  description: z.string().nullable(),
  status: PublicComponentStatus,
  /** Overall uptime for the window, maintenance excluded from downtime. */
  uptimePercent: z.number().min(0).max(100),
  /** True when the window has no data at all, so "100%" is not misleading. */
  hasData: z.boolean(),
  /** Down right now, excluding downtime explained by maintenance. */
  currentlyDown: z.boolean(),
  /** A window covers this component right now. */
  underMaintenance: z.boolean(),
  lastCheckedAt: z.string().nullable(),
  /** Set when SSL expiry is shown for this component. */
  ssl: z
    .object({
      /** True when the certificate chain is valid today. */
      valid: z.boolean(),
      expiresAt: z.string().nullable(),
      daysRemaining: z.number().int().nullable(),
    })
    .nullable(),
  history: z.array(PublicHistorySegment),
});
export type PublicComponentDto = z.infer<typeof PublicComponentDto>;

export const PublicMaintenanceBanner = z.object({
  name: z.string(),
  /** The window's own text — operator written, safe to publish. */
  description: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  /** "scheduled" (has not started) | "active" (in progress). */
  state: z.enum(["scheduled", "active"]),
  /** Names of the components on THIS page that the window covers. */
  affects: z.array(z.string()),
});
export type PublicMaintenanceBanner = z.infer<typeof PublicMaintenanceBanner>;

/** Incident-style note: the page says "we know", not "nobody is looking". */
export const PublicIncidentNote = z.object({
  component: z.string(),
  acknowledgedAt: z.string(),
  acknowledgedBy: z.string(),
});
export type PublicIncidentNote = z.infer<typeof PublicIncidentNote>;

export const PublicStatusPageResponse = z.object({
  name: z.string(),
  slug: z.string(),
  headline: z.string().nullable(),
  description: z.string().nullable(),
  accentColor: z.string().nullable(),
  logoUrl: z.string().nullable(),
  /** T4-MSP: the tenant's white-label brand line ("Monitoring by AcmeOps").
   *  OMITTED while MSP is off or when the tenant set no statusPageBrand, so a
   *  flag-off payload is byte-identical to the pre-tenancy response. */
  brand: z.string().optional(),
  /** Instant this payload was built, so a cached page can say "updated …". */
  generatedAt: z.string(),
  historyDays: z.number().int(),
  showUptime: z.boolean(),
  showHistory: z.boolean(),
  showSsl: z.boolean(),
  overall: PublicComponentStatus,
  components: z.array(PublicComponentDto),
  maintenance: z.array(PublicMaintenanceBanner),
  acknowledged: z.array(PublicIncidentNote),
});
export type PublicStatusPageResponse = z.infer<typeof PublicStatusPageResponse>;
