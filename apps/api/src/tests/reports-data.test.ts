import { describe, it, expect, beforeAll } from "vitest";
import { REPORT_COLUMNS } from "../services/reports/format.js";
import {
  ACCESS_REVIEW_LOOKBACK_DAYS,
  accessReviewRowsFor,
  assetInventoryRowsFor,
  buildReportTable,
  capRows,
  patchStatusRowsFor,
  scopeServerWhere,
  sslExpiryRowsFor,
} from "../services/reports/data.js";
import { parseCsv } from "../lib/csv.js";
import { renderCsv, renderPdf } from "../services/reports/format.js";
import { pdfUnescape } from "../lib/pdf-table.js";
import { env } from "../env.js";
import { prisma } from "../db.js";

/**
 * Row derivation for each report kind, against fixture data (T2-5).
 *
 * The contract being asserted per kind is narrow but real: the report contains
 * exactly the rows the corresponding UI screen lists for the same fixtures, in
 * the same shape, and it contains NOTHING that the egress policy forbids. The
 * last test in the file is the PII assertion — every serialized artifact of a
 * fleet whose servers carry SSH usernames and encrypted passwords is grepped
 * for that material.
 *
 * Prefix "rp" keeps fixtures from colliding with other specs sharing the DB.
 */

const P = "rp";
const DAY = 86_400_000;

let srvProdId = 0;
let srvDevId = 0;
let tagId = 0;
let grantId = 0;

beforeAll(async () => {
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@inventory.local" }, select: { id: true } });
  const editor = await prisma.user.findUniqueOrThrow({ where: { email: "editor@inventory.local" }, select: { id: true } });

  const loc = await prisma.location.create({ data: { name: `${P}-dc1` }, select: { id: true } });
  const tag = await prisma.tag.create({ data: { name: `${P}-core` }, select: { id: true } });
  tagId = tag.id;

  const prod = await prisma.server.create({
    data: {
      hostname: `${P}-prod.internal`,
      ip: "10.99.0.1",
      username: "root-ssh",
      passwordEnc: "v1.iviviviviviviviv.tagtagtagtagtag.base64ciphertext",
      environment: "production",
      locationId: loc.id,
      lastStatus: "up",
      osType: "Debian 12",
      cpu: "16",
      ram: "64",
      tags: { create: { tagId: tag.id } },
    },
    select: { id: true },
  });
  const dev = await prisma.server.create({
    data: { hostname: `${P}-dev.internal`, ip: "10.99.0.2", username: "root-ssh", environment: "development", lastStatus: "down" },
    select: { id: true },
  });
  srvProdId = prod.id;
  srvDevId = dev.id;

  await prisma.serverPatchStatus.create({
    data: { serverId: prod.id, packageManager: "apt", upgradableCount: 9, securityCount: 4, rebootRequired: true, osPretty: "Debian GNU/Linux 12", status: "ok", scannedAt: new Date() },
  });
  await prisma.serverPatchStatus.create({
    data: { serverId: dev.id, packageManager: "apt", upgradableCount: 0, securityCount: 0, status: "error", error: "ssh fail", scannedAt: new Date() },
  });

  await prisma.sslStatus.create({
    data: { domain: `${P}-soon.example.com`, daysRemaining: 12, validTo: new Date(Date.now() + 12 * DAY), status: "ok", issuer: "Let's Encrypt", serverId: prod.id, team: "platform" },
  });
  await prisma.sslStatus.create({
    data: { domain: `${P}-lost.example.com`, daysRemaining: -3, validTo: new Date(Date.now() - 3 * DAY), status: "expired", serverId: dev.id },
  });
  await prisma.sslStatus.create({
    data: { domain: `${P}-orphan.example.com`, daysRemaining: 200, validTo: new Date(Date.now() + 200 * DAY), status: "ok" },
  });

  const grant = await prisma.accessGrant.create({
    data: {
      serverId: prod.id,
      kind: "ssh_key",
      // The username is exactly the secret-ish thing the access review must NOT
      // export. It has to be fixture data for that assertion to mean anything.
      username: "root",
      keyFingerprint: "SHA256:aBcDeFgHpLz0123456789abcdefghijklmnopqrstuvwx",
      reason: "nightly deploy",
      expiresAt: new Date(Date.now() + 7 * DAY),
      status: "active",
      createdById: admin.id,
    },
    select: { id: true },
  });
  grantId = grant.id;
  // The person the grant is FOR, via the grant-derived request row.
  await prisma.accessRequest.create({
    data: { requesterId: editor.id, serverId: prod.id, type: "ssh", status: "approved", source: "access_grant", sourceId: String(grant.id), maxTtlMinutes: 60, principals: "root", expiresAt: new Date(Date.now() + 7 * DAY) },
  });
  await prisma.accessRequest.create({
    data: { requesterId: editor.id, serverId: prod.id, type: "ssh", status: "pending", note: "incident 4711", requestedAt: new Date() },
  });
});

describe("asset inventory rows", () => {
  it("lists live servers with hostname, IP, tags, environment — matching fleet fields", async () => {
    const rows = await assetInventoryRowsFor({});
    const prod = rows.find((r) => r.hostname === `${P}-prod.internal`);
    expect(prod).toBeDefined();
    expect(prod!.ip).toBe("10.99.0.1");
    expect(prod!.tags).toBe(`${P}-core`);
    expect(prod!.environment).toBe("production");
    expect(prod!.location).toBe(`${P}-dc1`);
    expect(prod!.status).toBe("up");
    // Excluded forever: soft-deleted servers.
    const gone = await prisma.server.create({ data: { hostname: `${P}-gone.internal`, ip: "10.99.0.9", username: "u", lastStatus: "up", deletedAt: new Date() } });
    const after = await assetInventoryRowsFor({});
    expect(after.some((r) => r.hostname === `${P}-gone.internal`)).toBe(false);
    await prisma.server.delete({ where: { id: gone.id } });
  });

  it("honours environment and tag scopes, ANDed", async () => {
    const prodOnly = await assetInventoryRowsFor({ environment: "production" });
    expect(prodOnly.some((r) => r.hostname === `${P}-prod.internal`)).toBe(true);
    expect(prodOnly.some((r) => r.hostname === `${P}-dev.internal`)).toBe(false);

    const tagScoped = await assetInventoryRowsFor({ tagIds: [tagId] });
    expect(tagScoped.every((r) => String(r.tags).includes(P))).toBe(true);
    expect(tagScoped.some((r) => r.hostname === `${P}-dev.internal`)).toBe(false);

    // AND semantics: the tag matches prod, environment=development does not.
    const both = await assetInventoryRowsFor({ environment: "development", tagIds: [tagId] });
    expect(both.some((r) => r.hostname === `${P}-prod.internal`)).toBe(false);
  });
});

describe("patch status rows", () => {
  it("one row per live server plus the fleet totals the Patches page shows", async () => {
    const { rows, summary } = await patchStatusRowsFor({ environment: "production" });
    const prod = rows.find((r) => r.hostname === `${P}-prod.internal`);
    expect(prod).toMatchObject({ security: 4, upgradable: 9, reboot: "yes", status: "ok", manager: "apt" });
    expect(summary).toMatchObject({ scanned: 1, neverScanned: 0, withSecurityUpdates: 1, totalSecurityUpdates: 4, rebootRequired: 1, errors: 0 });

    const never = await prisma.server.create({ data: { hostname: `${P}-new.internal`, ip: "10.99.0.3", username: "u", environment: "production", lastStatus: "unknown" } });
    const wide = await patchStatusRowsFor({ environment: "production" });
    expect(wide.rows.find((r) => r.hostname === `${P}-new.internal`)).toMatchObject({ status: "never", os: "" });
    expect(wide.summary.neverScanned).toBe(1);
    await prisma.server.delete({ where: { id: never.id } });
  });
});

describe("SSL expiry rows", () => {
  it("sorts by urgency and totals expiring/expired/unreadable", async () => {
    const { rows, summary } = await sslExpiryRowsFor({});
    const soon = rows.findIndex((r) => r.domain === `${P}-soon.example.com`);
    const lost = rows.findIndex((r) => r.domain === `${P}-lost.example.com`);
    expect(lost).toBeGreaterThanOrEqual(0);
    expect(soon).toBeGreaterThanOrEqual(0);
    expect(lost).toBeLessThan(soon); // -3 days before +12 days
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    expect(summary.expiring30).toBeGreaterThanOrEqual(1);

    const orphan = rows.find((r) => r.domain === `${P}-orphan.example.com`);
    expect(orphan!.server).toBe(""); // unlinked cert is listed, server column blank

    // Wildcard-collapse difference is DISCLOSED, not hidden.
    const table = await buildReportTable("ssl_expiry", "t", {});
    expect(table.meta.join("\n")).toMatch(/wildcard/i);
  });

  it("a scope excludes unlinked certificates and SAYS how many", async () => {
    const { rows, meta } = await sslExpiryRowsFor({ environment: "production" });
    expect(rows.every((r) => r.server !== "")).toBe(true);
    expect(meta.join(" ")).toMatch(/not listed/);
  });
});

describe("access review rows", () => {
  it("lists the live grant with holder, approver, expiry and fingerprint", async () => {
    const { rows } = await accessReviewRowsFor({});
    const g = rows.find((r) => r.source === `grant #${grantId}`);
    expect(g).toBeDefined();
    expect(g!.resource).toBe(`${P}-prod.internal`);
    // Holder comes from the grant-derived request (editor), NOT the admin who
    // created the grant — the difference IS the compliance answer.
    expect(g!.holder).toBe("editor@inventory.local");
    expect(g!.approved_by).toBe("admin@inventory.local");
    expect(g!.state).toBe("active");
    expect(String(g!.expires)).toMatch(/^\d{4}-/);
    expect(g!.key_fingerprint).toMatch(/^SHA256:/);
    expect(g!.type).toBe("SSH key");
  });

  it("lists pending requests with an explicit awaiting-approval marker", async () => {
    const { rows } = await accessReviewRowsFor({});
    const pending = rows.find((r) => r.state === "pending" && r.holder === "editor@inventory.local");
    expect(pending).toBeDefined();
    expect(pending!.approved_by).toBe("(awaiting approval)");
    expect(pending!.reason).toBe("incident 4711");
  });

  it("the grant-derived request is not double-listed", async () => {
    const { rows } = await accessReviewRowsFor({});
    // Exactly one row per (grant, derived request) pair — the source= filter.
    const forProd = rows.filter((r) => r.resource === `${P}-prod.internal` && r.holder === "editor@inventory.local");
    // grant row + the separate pending request = 2; the approved+source row is suppressed.
    expect(forProd).toHaveLength(2);
    expect(forProd.some((r) => String(r.source).startsWith("request #") && r.state === "approved")).toBe(false);
  });

  it("remembers a lapsed grant inside the lookback window and drops one outside it", async () => {
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@inventory.local" }, select: { id: true } });
    const recent = await prisma.accessGrant.create({
      data: { serverId: srvProdId, kind: "ssh_key", username: "root", expiresAt: new Date(Date.now() - 2 * DAY), status: "expired", createdById: admin.id },
      select: { id: true },
    });
    const ancient = await prisma.accessGrant.create({
      data: { serverId: srvDevId, kind: "ssh_key", username: "root", expiresAt: new Date(Date.now() - (ACCESS_REVIEW_LOOKBACK_DAYS + 40) * DAY), status: "expired", createdById: admin.id },
      select: { id: true },
    });
    const { rows } = await accessReviewRowsFor({});
    expect(rows.some((r) => r.source === `grant #${recent.id}`)).toBe(true);
    expect(rows.some((r) => r.source === `grant #${ancient.id}`)).toBe(false);
    await prisma.accessGrant.deleteMany({ where: { id: { in: [recent.id, ancient.id] } } });
  });
});

describe("PII / egress policy (assert, do not trust)", () => {
  it("credential material never reaches CSV or PDF bytes of any kind", async () => {
    const forbidden = [
      "root-ssh", // Server.username: privileged account name
      "v1.iviviviviviviviv", // Server.passwordEnc blob
      "base64ciphertext",
    ];
    for (const kind of ["asset_inventory", "patch_status", "ssl_expiry", "access_review"] as const) {
      const table = await buildReportTable(kind, "egress test", {});
      const csv = parseCsv(renderCsv(table).toString("utf8"));
      const csvText = JSON.stringify(csv);
      const pdfText = pdfUnescape(renderPdf(table).toString("latin1"));
      for (const needle of forbidden) {
        expect(csvText, `${kind} CSV`).not.toContain(needle);
        expect(pdfText, `${kind} PDF`).not.toContain(needle);
      }
    }
    // The access review additionally excludes the target account name and IPs.
    const ar = await buildReportTable("access_review", "egress test", {});
    const arCsv = JSON.stringify(parseCsv(renderCsv(ar).toString("utf8")));
    expect(arCsv).not.toContain('"root"');
    expect(arCsv).not.toContain("10.99.0.");
    // And the SSH grant's GRANTED username is checked to exist as a fixture,
    // so the assertion above cannot pass vacuously.
    expect(await prisma.accessGrant.findUniqueOrThrow({ where: { id: grantId }, select: { username: true } })).toEqual({ username: "root" });
  });

  it("column lists match the row keys exactly for every kind", async () => {
    for (const kind of ["asset_inventory", "patch_status", "ssl_expiry", "access_review"] as const) {
      const table = await buildReportTable(kind, "shape", {});
      for (const column of REPORT_COLUMNS[kind]) {
        for (const row of table.rows) {
          expect(row, `${kind}.${column.key}`).toHaveProperty(column.key);
        }
      }
    }
  });
});

describe("row cap", () => {
  it("caps at REPORT_MAX_ROWS and reports how many rows were dropped", () => {
    const saved = env.REPORT_MAX_ROWS;
    (env as { REPORT_MAX_ROWS: number }).REPORT_MAX_ROWS = 3;
    try {
      const capped = capRows([1, 2, 3, 4, 5, 6]);
      expect(capped.rows).toHaveLength(3);
      expect(capped.truncated).toBe(3);
      expect(capRows([1]).truncated).toBeUndefined();
    } finally {
      (env as { REPORT_MAX_ROWS: number }).REPORT_MAX_ROWS = saved;
    }
  });
});

describe("scopeServerWhere", () => {
  it("ANDs every scope clause", () => {
    const w = scopeServerWhere({ environment: "production", locationId: 4, tagIds: [1, 2] });
    const and = w.AND as unknown[];
    expect(and).toHaveLength(3);
    expect(scopeServerWhere({})).toEqual({});
  });
});
