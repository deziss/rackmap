import { REPORT_KIND_LABELS, type ReportKind, type ReportScope } from "@inv/shared";
import { prisma } from "../../db.js";
import { env } from "../../env.js";
import { serverExportWhere } from "../../modules/import-export/import.service.js";
import { REPORT_COLUMNS, type ReportTable } from "./format.js";

/**
 * Report bodies (T2-5) — each kind is derived from the query the corresponding
 * screen already runs, so a report and the UI cannot disagree:
 *
 *  - asset_inventory → `serverExportWhere`, the very WHERE behind the "Export"
 *    button on /servers (modules/import-export/import.service.ts). The report is
 *    that extract rendered to CSV/PDF instead of .xlsx.
 *  - patch_status → `server_patch_status` joined to `server`, the two tables
 *    /patches reads (services/patch.service.ts `listPatchFleet`), and the header
 *    totals reproduce `getPatchSummary()`'s definitions over the same rows.
 *  - ssl_expiry → `ssl_status`, what /ssl reads. One deliberate difference: the
 *    UI collapses subdomains covered by an active wildcard. An audit report must
 *    not silently omit certificates that expire, so the report lists them and
 *    says so in the artifact's header lines.
 *  - access_review → `access_grant` + `access_request`, the tables the Access
 *    Grants / Access Requests screens are built from, resolved to person and
 *    approver. "Who still has SSH access, who approved it, when does it end" —
 *    the recurring compliance ask from the roadmap.
 *
 * Scoping (`scope`): tagIds / environment / locationId, ANDed. For the
 * server-shaped kinds it filters servers directly; for ssl_expiry and
 * access_review it goes through the row's linked server, and rows with no linked
 * server are excluded when a scope is set (there is no honest way to claim they
 * match) — the exclusion is counted and stated in the body.
 *
 * Nothing here opens an SSH session: every kind is a database read, so the
 * agentless guarantee is not merely preserved, it is irrelevant.
 */

/** How far back the access review remembers lapsed grants / resolved requests. */
export const ACCESS_REVIEW_LOOKBACK_DAYS = 30;

const iso = (d: Date | null | undefined): string => (d ? d.toISOString() : "");
type Cell = string | number | null;

/** Server predicate from a report scope ({} = the whole fleet). */
export function scopeServerWhere(scope: ReportScope): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];
  if (scope.tagIds?.length) and.push({ tags: { some: { tagId: { in: scope.tagIds } } } });
  if (scope.environment) and.push({ environment: scope.environment });
  if (scope.locationId) and.push({ locationId: scope.locationId });
  return and.length ? { AND: and } : {};
}

function scopeMeta(scope: ReportScope): string[] {
  const bits: string[] = [];
  if (scope.environment) bits.push(`environment=${scope.environment}`);
  if (scope.locationId) bits.push("one location");
  if (scope.tagIds?.length) bits.push(`${scope.tagIds.length} tag(s)`);
  return [bits.length ? `Scope: ${bits.join(", ")}` : "Scope: whole fleet"];
}

/** Applies REPORT_MAX_ROWS and records that it fired (stated in the artifact). */
export function capRows<T>(rows: T[]): { rows: T[]; truncated?: number } {
  if (rows.length <= env.REPORT_MAX_ROWS) return { rows };
  return { rows: rows.slice(0, env.REPORT_MAX_ROWS), truncated: env.REPORT_MAX_ROWS };
}

/** True when a scope filters anything at all. */
export function isScoped(scope: ReportScope): boolean {
  return Boolean(scope.environment || scope.locationId || scope.tagIds?.length);
}

// ── asset_inventory ─────────────────────────────────────────────────────────

/**
 * Asset inventory. `serverExportWhere` gets the same filter object the export
 * button builds; tag scoping is added as an extra AND so the predicate stays
 * shared with the .xlsx path. IPs are included deliberately: the point of an
 * inventory report is "which machine is this", and RackMap's own screen shows
 * them to every signed-in user.
 */
export async function assetInventoryRowsFor(scope: ReportScope): Promise<Record<string, Cell>[]> {
  const filters: Record<string, string | undefined> = {};
  if (scope.environment) filters.environment = scope.environment;
  if (scope.locationId) filters.locationId = String(scope.locationId);
  const where = serverExportWhere(filters);
  const tagAnd = scopeServerWhere(scope);
  const combined = tagAnd.AND ? { AND: [...(tagAnd.AND as object[]), where] } : where;

  const servers = await prisma.server.findMany({
    where: combined as never,
    orderBy: { hostname: "asc" },
    select: {
      hostname: true,
      ip: true,
      environment: true,
      location: { select: { name: true } },
      tags: { select: { tag: { select: { name: true } } }, orderBy: { tag: { name: "asc" } } },
      lastStatus: true,
      osType: true,
      cpu: true,
      ram: true,
      lastCheckedAt: true,
    },
  });
  return servers.map((s) => ({
    hostname: s.hostname,
    ip: s.ip,
    environment: s.environment ?? "",
    location: s.location?.name ?? "",
    tags: s.tags.map((t) => t.tag.name).join(", "),
    status: s.lastStatus,
    os: s.osType ?? "",
    cpu: s.cpu ?? "",
    ram: s.ram ?? "",
    last_checked: iso(s.lastCheckedAt),
  }));
}

// ── patch_status ────────────────────────────────────────────────────────────

export interface PatchReportSummary {
  scanned: number;
  neverScanned: number;
  withSecurityUpdates: number;
  totalSecurityUpdates: number;
  rebootRequired: number;
  errors: number;
}

/** Patch rows plus the fleet totals the Patches page shows (same definitions as getPatchSummary). */
export async function patchStatusRowsFor(
  scope: ReportScope,
): Promise<{ rows: Record<string, Cell>[]; summary: PatchReportSummary }> {
  const servers = await prisma.server.findMany({
    where: { deletedAt: null, ...scopeServerWhere(scope) } as never,
    orderBy: { hostname: "asc" },
    select: {
      hostname: true,
      environment: true,
      location: { select: { name: true } },
      patchStatus: {
        select: {
          packageManager: true,
          upgradableCount: true,
          securityCount: true,
          rebootRequired: true,
          osPretty: true,
          status: true,
          scannedAt: true,
        },
      },
    },
  });

  const summary: PatchReportSummary = {
    scanned: 0,
    neverScanned: 0,
    withSecurityUpdates: 0,
    totalSecurityUpdates: 0,
    rebootRequired: 0,
    errors: 0,
  };
  const rows = servers.map((s) => {
    const p = s.patchStatus;
    if (p) {
      summary.scanned += 1;
      summary.totalSecurityUpdates += p.securityCount;
      if (p.securityCount > 0) summary.withSecurityUpdates += 1;
      if (p.rebootRequired) summary.rebootRequired += 1;
      if (p.status === "error") summary.errors += 1;
    } else summary.neverScanned += 1;
    return {
      hostname: s.hostname,
      environment: s.environment ?? "",
      location: s.location?.name ?? "",
      os: p?.osPretty ?? "",
      manager: p?.packageManager ?? "",
      security: p?.securityCount ?? 0,
      upgradable: p?.upgradableCount ?? 0,
      reboot: p ? (p.rebootRequired ? "yes" : "no") : "",
      status: p?.status ?? "never",
      scanned: iso(p?.scannedAt),
    };
  });
  return { rows, summary };
}

// ── ssl_expiry ──────────────────────────────────────────────────────────────

export interface SslReportSummary {
  expiring30: number;
  expired: number;
  errors: number;
}

export async function sslExpiryRowsFor(
  scope: ReportScope,
): Promise<{ rows: Record<string, Cell>[]; meta: string[]; summary: SslReportSummary }> {
  const scoped = isScoped(scope);
  const certs = await prisma.sslStatus.findMany({
    where: {
      deletedAt: null,
      // A scope is a statement about servers, so it can only be honoured through
      // the certificate's linked server. Unscoped keeps every certificate.
      ...(scoped ? { server: { is: { deletedAt: null, ...(scopeServerWhere(scope) as object) } } } : {}),
    },
    orderBy: [{ daysRemaining: "asc" }, { domain: "asc" }],
    select: {
      domain: true,
      daysRemaining: true,
      validTo: true,
      status: true,
      issuer: true,
      lastError: true,
      team: true,
      server: { select: { hostname: true } },
      service: { select: { serviceName: true } },
    },
  });

  const summary: SslReportSummary = { expiring30: 0, expired: 0, errors: 0 };
  for (const c of certs) {
    if (c.daysRemaining === null) summary.errors += 1;
    else if (c.daysRemaining < 0) summary.expired += 1;
    else if (c.daysRemaining <= 30) summary.expiring30 += 1;
  }

  const rows = certs.map((c) => ({
    domain: c.domain,
    days_remaining: c.daysRemaining ?? "",
    expires: iso(c.validTo),
    status: c.status,
    issuer: c.issuer ?? "",
    server: c.server?.hostname ?? "",
    service: c.service?.serviceName ?? "",
    team: c.team ?? "",
    last_error: c.lastError ?? "",
  }));

  // Exact count of what the scope (or the deleted filter) left out, so nobody
  // mistakes a narrowed report for the whole fleet.
  const total = await prisma.sslStatus.count({ where: { deletedAt: null } });
  const excluded = total - certs.length;

  const meta: string[] = [];
  if (scoped && excluded > 0) {
    meta.push(`Scope active: ${excluded} of ${total} certificate(s) fall outside it and are not listed.`);
  }
  meta.push("Subdomains covered by a wildcard are listed individually; /ssl in the UI collapses them.");
  return { rows, meta, summary };
}

// ── access_review ───────────────────────────────────────────────────────────

/**
 * The access review: live grants, grants that lapsed within the lookback
 * (evidence that expiry is actually enforced), pending requests, approvals that
 * are still valid, and requests resolved inside the lookback.
 *
 * What is EXCLUDED is the egress decision for this kind, and it is asserted in
 * tests: no `AccessGrant.username` / `Server.username` (the name of a privileged
 * account on a production host is a credential identifier, not review data), no
 * host IPs (a reviewer maps person→host, not person→network), and never
 * anything from the vault. `keyFingerprint` stays: it is the public SHA256
 * fingerprint an auditor cross-checks with `ssh-keygen -lf`.
 */
export async function accessReviewRowsFor(
  scope: ReportScope,
  now = new Date(),
): Promise<{ rows: Record<string, Cell>[]; meta: string[] }> {
  const scoped = isScoped(scope);
  const serverFilter = scoped
    ? ({ deletedAt: null, ...(scopeServerWhere(scope) as object) } as never)
    : ({ deletedAt: null } as never);

  const since = new Date(now.getTime() - ACCESS_REVIEW_LOOKBACK_DAYS * 86_400_000);

  const [grants, requests] = await Promise.all([
    prisma.accessGrant.findMany({
      where: {
        server: { is: serverFilter },
        OR: [{ status: "active" }, { expiresAt: { gte: since } }],
      },
      orderBy: [{ status: "asc" }, { expiresAt: "asc" }],
      select: {
        id: true,
        kind: true,
        status: true,
        reason: true,
        expiresAt: true,
        keyFingerprint: true,
        server: { select: { hostname: true } },
        createdBy: { select: { email: true } },
      },
    }),
    prisma.accessRequest.findMany({
      where: {
        ...(scoped ? { server: { is: serverFilter } } : {}),
        // Grant-derived approvals (source="access_grant") describe the same
        // access as their grant row; listing both would double-count.
        source: null,
        OR: [
          { status: "pending" },
          { status: "approved", expiresAt: { gte: now } },
          { status: { in: ["approved", "rejected"] }, requestedAt: { gte: since } },
        ],
      },
      orderBy: [{ status: "asc" }, { requestedAt: "desc" }],
      select: {
        id: true,
        type: true,
        status: true,
        note: true,
        requestedAt: true,
        expiresAt: true,
        requester: { select: { email: true } },
        resolver: { select: { email: true } },
        server: { select: { hostname: true } },
        service: { select: { serviceName: true } },
      },
    }),
  ]);

  // A grant created on someone's behalf has an AccessRequest row written at
  // grant time (source="access_grant", sourceId=grant id) naming the person the
  // access is FOR. Without one, the creator is the holder (self-granted, admin
  // flow). createdBy is always the APPROVER — never the holder guess.
  const grantHolders = await prisma.accessRequest.findMany({
    where: { source: "access_grant", sourceId: { in: grants.map((g) => String(g.id)) } },
    select: { sourceId: true, requester: { select: { email: true } } },
  });
  const holderByGrant = new Map(grantHolders.map((r) => [r.sourceId ?? "", r.requester?.email ?? "(deleted user)"]));

  const rows: Record<string, Cell>[] = [];
  for (const g of grants) {
    const state =
      g.status === "active"
        ? g.expiresAt <= now
          ? "active, expiry awaiting host enforcement"
          : "active"
        : g.status === "revoked"
          ? "revoked"
          : g.status;
    rows.push({
      source: `grant #${g.id}`,
      holder: holderByGrant.get(String(g.id)) ?? g.createdBy?.email ?? "(unknown)",
      resource: g.server?.hostname ?? "(deleted server)",
      type: g.kind === "ssh_key" ? "SSH key" : "temporary account",
      state,
      expires: iso(g.expiresAt),
      approved_by: g.createdBy?.email ?? "",
      reason: g.reason ?? "",
      key_fingerprint: g.keyFingerprint ?? "",
    });
  }
  for (const r of requests) {
    rows.push({
      source: `request #${r.id}`,
      holder: r.requester?.email ?? "(deleted user)",
      resource: r.server?.hostname ?? r.service?.serviceName ?? "(deleted)",
      type:
        r.type === "ssh" ? "SSH access" : r.type === "password_reveal" ? "Password reveal" : "Service password reveal",
      state: r.status,
      expires: iso(r.status === "approved" ? r.expiresAt : null),
      approved_by: r.resolver?.email ?? (r.status === "pending" ? "(awaiting approval)" : ""),
      reason: r.note ?? "",
      key_fingerprint: "",
    });
  }

  const meta = [
    `Covers ${grants.length} grant(s) (active, or expired since ${since.toISOString().slice(0, 10)}) and ${requests.length} request(s) (pending, still-valid approvals, or resolved since ${since.toISOString().slice(0, 10)}).`,
    "Excludes host account names, IP addresses and all credential material by design.",
  ];
  return { rows, meta };
}

// ── dispatcher ──────────────────────────────────────────────────────────────

/** Builds the body of any kind. Pure read: writes nothing, emails nothing. */
export async function buildReportTable(kind: ReportKind, name: string, scope: ReportScope, now = new Date()): Promise<ReportTable> {
  const base = { kind, title: `${REPORT_KIND_LABELS[kind]} — ${name}`, meta: scopeMeta(scope) };

  if (kind === "asset_inventory") {
    const capped = capRows(await assetInventoryRowsFor(scope));
    return { ...base, columns: REPORT_COLUMNS.asset_inventory, rows: capped.rows, truncated: capped.truncated };
  }

  if (kind === "patch_status") {
    const { rows, summary } = await patchStatusRowsFor(scope);
    const capped = capRows(rows);
    return {
      ...base,
      meta: [
        ...base.meta,
        `Totals: ${summary.scanned} scanned, ${summary.neverScanned} never scanned, ${summary.withSecurityUpdates} with security updates (${summary.totalSecurityUpdates} updates), ${summary.rebootRequired} needing reboot, ${summary.errors} scan error(s).`,
      ],
      columns: REPORT_COLUMNS.patch_status,
      rows: capped.rows,
      truncated: capped.truncated,
    };
  }

  if (kind === "ssl_expiry") {
    const { rows, meta, summary } = await sslExpiryRowsFor(scope);
    const capped = capRows(rows);
    return {
      ...base,
      meta: [
        ...base.meta,
        `Totals: ${summary.expiring30} expiring within 30 days, ${summary.expired} expired, ${summary.errors} unreadable/unscanned.`,
        ...meta,
      ],
      columns: REPORT_COLUMNS.ssl_expiry,
      rows: capped.rows,
      truncated: capped.truncated,
    };
  }

  const { rows, meta } = await accessReviewRowsFor(scope, now);
  const capped = capRows(rows);
  return {
    ...base,
    meta: [...base.meta, ...meta],
    columns: REPORT_COLUMNS.access_review,
    rows: capped.rows,
    truncated: capped.truncated,
  };
}
