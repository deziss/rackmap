import { prisma } from "../../db.js";
import type { ComplianceScope } from "@inv/shared";

/**
 * Which servers a policy applies to.
 *
 * Applicability is resolved from live inventory at query/scan time rather than
 * materialised into a join table: tags, environments and locations move, and a
 * compliance report that quietly keeps asserting about servers that were
 * retagged last week is worse than no report.
 *
 * Names are matched case-exactly (Tag.name, Location.name and Server.environment
 * are all name-keyed in the schema), which is also what the pickers in the UI
 * send. `scope = "all"` deliberately ignores `scopeValues`; a non-"all" scope
 * with an empty value list applies to NOTHING — never everything, so a policy
 * can never fail open by being half-configured.
 */

export interface PolicyScope {
  scope: ComplianceScope;
  scopeValues: string[];
  /**
   * MSP: when set, the policy applies only to hosts in this tenant, whatever
   * its scope says. Undefined = flag off = pre-tenancy semantics.
   */
  tenantId?: number;
}

/** Server attributes an applicability decision needs. */
export interface HostAttributes {
  id: number;
  hostname: string;
  environment: string | null;
  locationName: string | null;
  tagNames: string[];
  /** MSP: policies only ever apply within their own tenant. */
  tenantId: number;
}

export function appliesToHost(policy: PolicyScope, host: HostAttributes): boolean {
  if (policy.tenantId !== undefined && host.tenantId !== policy.tenantId) return false;
  switch (policy.scope) {
    case "all":
      return true;
    case "environment":
      return host.environment !== null && policy.scopeValues.includes(host.environment);
    case "location":
      return host.locationName !== null && policy.scopeValues.includes(host.locationName);
    case "tag":
      return host.tagNames.some((t) => policy.scopeValues.includes(t));
  }
}

/** The `select` shape that yields HostAttributes. */
export const HOST_ATTR_SELECT = {
  id: true,
  hostname: true,
  environment: true,
  tenantId: true,
  location: { select: { name: true } },
  tags: { select: { tag: { select: { name: true } } } },
} as const;

type HostRow = {
  id: number;
  hostname: string;
  environment: string | null;
  tenantId: number;
  location: { name: string } | null;
  tags: { tag: { name: string } }[];
};

export function toHostAttributes(row: HostRow): HostAttributes {
  return {
    id: row.id,
    hostname: row.hostname,
    environment: row.environment,
    tenantId: row.tenantId,
    locationName: row.location?.name ?? null,
    tagNames: row.tags.map((t) => t.tag.name),
  };
}

/** Every live server with its applicability attributes, ascending by id. */
export async function loadHostAttributes(serverIds?: number[], tenantId: number | null = null): Promise<HostAttributes[]> {
  const rows = await prisma.server.findMany({
    where: {
      deletedAt: null,
      ...(serverIds ? { id: { in: serverIds } } : {}),
      ...(tenantId !== null ? { tenantId } : {}),
    },
    select: HOST_ATTR_SELECT,
    orderBy: { id: "asc" },
  });
  return rows.map(toHostAttributes);
}

/**
 * Ids of live servers a policy applies to. A policy that applies to nothing
 * returns [] and its score is null, rather than "100 % of zero things".
 */
export async function resolveApplicableServerIds(policy: PolicyScope): Promise<number[]> {
  // MSP: a policy's inventory universe is its own tenant's. With the flag off
  // callers leave tenantId unset and this stays the pre-tenancy query.
  const tenantFilter = policy.tenantId !== undefined ? { tenantId: policy.tenantId } : {};
  if (policy.scope === "all") {
    const rows = await prisma.server.findMany({ where: { deletedAt: null, ...tenantFilter }, select: { id: true }, orderBy: { id: "asc" } });
    return rows.map((r) => r.id);
  }
  if (policy.scopeValues.length === 0) return [];

  const where =
    policy.scope === "environment"
      ? { environment: { in: policy.scopeValues } }
      : policy.scope === "location"
        ? { location: { name: { in: policy.scopeValues } } }
        : { tags: { some: { tag: { name: { in: policy.scopeValues } } } } };
  const rows = await prisma.server.findMany({ where: { deletedAt: null, ...tenantFilter, ...where }, select: { id: true }, orderBy: { id: "asc" } });
  return rows.map((r) => r.id);
}
