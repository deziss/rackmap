/**
 * The CSV renderer for generated files (T2-5).
 *
 * RackMap already writes CSV in exactly one place — `gpuUtilizationCsv` in
 * services/gpu/fleet.service.ts — which builds its header and every row by
 * hand. That is fine when there is one CSV; scheduled reports add four more
 * (asset, patch, SSL, access review) whose columns are defined once and used
 * for CSV, PDF and the UI table alike. Quoting rules copied four times is how
 * the first spreadsheet-corrupting bug happens, so reports share this helper.
 * `gpuUtilizationCsv` is left as it is: it has a published byte-for-byte
 * contract asserted by tests, and rewriting it to use this file would be an
 * unrelated change.
 *
 * Rules (RFC 4180 plus the pragmatic additions every spreadsheet expects):
 *  - a header is ALWAYS written, so an empty report is a one-line file that is
 *    self-describing rather than a 0-byte "did the job even run?" mystery;
 *  - a field is quoted when it contains a comma, quote, CR or LF; embedded
 *    quotes double up;
 *  - a field starting with =, +, - or @ is prefixed with ' (CSV-injection:
 *    without it, a hostname called `=HYPERLINK(...)` becomes a click in Excel),
 *    which is the one place this differs from the GPU writer;
 *  - lines end CRLF per RFC 4180.
 */

export type CsvValue = string | number | boolean | null | undefined;

const FORMULA_LEAD = /^[=+\-@\t\r]/;

export function csvField(v: CsvValue): string {
  if (v === null || v === undefined) return "";
  let s = typeof v === "string" ? v : String(v);
  if (FORMULA_LEAD.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values: CsvValue[]): string {
  return values.map(csvField).join(",");
}

/** Full document: header row + one row per record + trailing newline. */
export function toCsv(headers: string[], rows: CsvValue[][]): string {
  return [csvRow(headers), ...rows.map(csvRow)].join("\r\n") + "\r\n";
}

/**
 * Parses a CSV document written by `toCsv` (quoted fields, doubled quotes,
 * CRLF or LF). Used by the tests to prove a generated artifact round-trips,
 * which is a stronger claim than "the string contains a comma".
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
