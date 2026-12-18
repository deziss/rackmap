import { REPORT_KIND_LABELS, type ReportKind, type ReportScope } from "@inv/shared";
import { toCsv, type CsvValue } from "../../lib/csv.js";
import { renderPdfTable, type PdfTableInput } from "../../lib/pdf-table.js";

/**
 * Report body rendering (T2-5): one column definition per kind, from which the
 * CSV artifact, the PDF artifact and the run summary all come. Defining the
 * columns ONCE is the point — an emailed CSV and an emailed PDF that disagree
 * about what a column means is worse than no report, because the reader has no
 * way to tell which one the number came from.
 *
 * ── PII contract, restated here because this is where it is enforced ────────
 * A report is fleet data leaving the box over the operator's SMTP. These column
 * lists ARE the egress policy: no kind has a column that carries a password, a
 * private key, vault material or a hash of anything secret. `key_fingerprint` is
 * the SHA256 SSH public-key fingerprint (public by design — it is what
 * `ssh-keygen -lf` prints and what an auditor cross-checks), so it stays.
 * `apps/api/src/tests/reports-data.test.ts` asserts these names exactly, so a
 * column cannot be added later without the test suite noticing.
 */

export interface ReportColumn {
  key: string;
  label: string;
  /** Relative width hint for the PDF layout (0..1). Ignored by CSV. */
  width?: number;
}

export interface ReportTable {
  kind: ReportKind;
  title: string;
  /** Human lines describing how the body was filtered (goes into PDF + email). */
  meta: string[];
  columns: ReportColumn[];
  rows: Record<string, CsvValue>[];
  /** Present when a row cap truncated the body; quoted in the artifact. */
  truncated?: number;
}

/** Columns per kind, in report order. */
export const REPORT_COLUMNS: Record<ReportKind, ReportColumn[]> = {
  asset_inventory: [
    { key: "hostname", label: "Hostname" },
    { key: "ip", label: "IP" },
    { key: "environment", label: "Environment" },
    { key: "location", label: "Location" },
    { key: "tags", label: "Tags" },
    { key: "status", label: "Status" },
    { key: "os", label: "OS" },
    { key: "cpu", label: "CPU" },
    { key: "ram", label: "RAM" },
    { key: "last_checked", label: "Last checked" },
  ],
  patch_status: [
    { key: "hostname", label: "Hostname" },
    { key: "environment", label: "Environment" },
    { key: "location", label: "Location" },
    { key: "os", label: "OS" },
    { key: "manager", label: "Manager" },
    { key: "security", label: "Security updates" },
    { key: "upgradable", label: "Upgradable" },
    { key: "reboot", label: "Reboot required" },
    { key: "status", label: "Scan status" },
    { key: "scanned", label: "Scanned at" },
  ],
  ssl_expiry: [
    { key: "domain", label: "Domain" },
    { key: "days_remaining", label: "Days left" },
    { key: "expires", label: "Expires" },
    { key: "status", label: "Status" },
    { key: "issuer", label: "Issuer" },
    { key: "server", label: "Server" },
    { key: "service", label: "Service" },
    { key: "team", label: "Team" },
    { key: "last_error", label: "Last error" },
  ],
  /**
   * The access review — the compliance ask. Person → host → why → when it ends →
   * who said yes. Deliberately NO ssh username of the target account, no IP and
   * no credential material: a reviewer is deciding whether THIS PERSON should
   * still have THIS HOST, and the account name is a credential identifier that
   * has no business being in an emailed attachment. `key_fingerprint` stays
   * because it is the public identifier an auditor cross-checks.
   */
  access_review: [
    { key: "source", label: "Item" },
    { key: "holder", label: "Holder" },
    { key: "resource", label: "Resource" },
    { key: "type", label: "Type" },
    { key: "state", label: "State" },
    { key: "expires", label: "Expires" },
    { key: "approved_by", label: "Approved by" },
    { key: "reason", label: "Reason" },
    { key: "key_fingerprint", label: "Key fingerprint" },
  ],
};

/** CSV bytes for a table. Header always present, so an empty run is legible. */
export function renderCsv(table: ReportTable): Buffer {
  const headers = table.columns.map((c) => c.label);
  const rows = table.rows.map((r) => table.columns.map((c) => r[c.key] ?? ""));
  return Buffer.from(toCsv(headers, rows), "utf8");
}

/** PDF bytes for the same table. */
export function renderPdf(table: ReportTable): Buffer {
  const input: PdfTableInput = {
    title: table.title,
    subtitle: table.meta,
    columns: table.columns,
    rows: table.rows.map((r) => table.columns.map((c) => asCell(r[c.key]))),
    truncationNote: table.truncated ? `truncated at ${table.truncated} rows` : undefined,
  };
  return renderPdfTable(input);
}

function asCell(v: CsvValue): string | number | null {
  if (v === null || v === undefined) return null;
  return typeof v === "number" ? v : String(v);
}

export function reportTitle(kind: ReportKind, name: string): string {
  return `${REPORT_KIND_LABELS[kind]} — ${name}`;
}
