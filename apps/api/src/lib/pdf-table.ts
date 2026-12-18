import type { ReportColumn } from "../services/reports/format.js";

/**
 * Minimal report PDF writer (T2-5).
 *
 * ── Why this exists instead of jsPDF ───────────────────────────────────────
 * The only PDF generation in RackMap today is browser-side: `jspdf` +
 * `jspdf-autotable` are dependencies of `apps/web` (used by the audit-log
 * Reports page) and are not resolvable from the API package at all. A
 * SCHEDULED report is rendered by the API with nobody looking at a browser, so
 * either the API grows a dependency or it renders the PDF itself. A PDF of a
 * table of inventory rows needs exactly three features — a page, a core font,
 * and text at coordinates — which is plain PDF 1.4, so this file writes that
 * directly. No new dependency (the brief forbids one), nothing to maintain.
 *
 * Deliberately absent: fonts beyond the built-in Helvetica (so anything outside
 * printable Latin-1 is replaced, see `pdfText`), images, and per-cell wrapping
 * (a too-long cell is truncated; the CSV artifact of the same run is the
 * lossless representation, and the report always offers it).
 *
 * Layout: A4 landscape, one table, header row repeated per page, page numbers
 * in a footer. PDF user space has its origin at the bottom-left, so "moving
 * down the page" means DECREASING y throughout.
 */

/** PDF points. A4 landscape is 842 x 595. */
const PAGE_W = 842;
const PAGE_H = 595;
const MARGIN = 28;
/** Room kept at the bottom of each page for the footer line. */
const FOOTER_H = 18;
const FONT_SIZE = 8;
const LINE_HEIGHT = 11;
const CELL_PAD_X = 4;
/** Helvetica's average advance width as a fraction of the point size. */
const AVG_CHAR_WIDTH = 0.5;
/** Cells narrower/wider than this are unreadable respectively useless. */
const MIN_COL_W = 40;
const MAX_COL_W = 300;

export interface PdfTableInput {
  title: string;
  /** Free-form metadata lines under the title (generated at, scope, row count). */
  subtitle?: string[];
  columns: ReportColumn[];
  rows: (string | number | null)[][];
  /** Appended to the footer when a row cap truncated the data. */
  truncationNote?: string;
}

interface Draw {
  x: number;
  y: number;
  size: number;
  bold: boolean;
  text: string;
}

interface PageInfo {
  draws: Draw[];
  rules: { y: number; xFrom: number; xTo: number }[];
  /** y at which the next body row goes. */
  nextY: number;
}

/**
 * Escapes for a PDF literal string and maps unsupported characters to "?".
 * PDF core fonts are WinAnsi; a hostname or osPretty can carry anything, and an
 * unescaped parenthesis would corrupt the whole file for every reader.
 */
export function pdfText(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa1 && cp <= 0xff)) out += ch;
    else if (ch === "\t") out += "    ";
    else out += "?";
  }
  return out.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Reverse of `pdfText`'s escaping — used by tests to read a file back. */
export function pdfUnescape(s: string): string {
  return s.replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\");
}

function cellText(v: string | number | null | undefined): string {
  return v === null || v === undefined ? "" : String(v);
}

function fitToWidth(s: string, width: number, size: number): string {
  const fits = Math.max(1, Math.floor((width - 2 * CELL_PAD_X) / (size * AVG_CHAR_WIDTH)));
  // "…" is Latin-1 (0x85 is not printable in WinAnsi), so mark truncation with "+".
  return s.length <= fits ? s : `${s.slice(0, Math.max(1, fits - 1))}+`;
}

/** Content-driven column widths, clamped then normalised to the printable width. */
function columnWidths(columns: ReportColumn[], rows: (string | number | null)[][], usable: number): number[] {
  const wanted = columns.map((col, i) => {
    let longest = col.label.length;
    for (const r of rows) longest = Math.max(longest, cellText(r[i]).length);
    const byContent = longest * FONT_SIZE * AVG_CHAR_WIDTH + 2 * CELL_PAD_X;
    return Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.max(byContent, 60)));
  });
  const total = wanted.reduce((a, b) => a + b, 0);
  return total > 0 ? wanted.map((w) => (w * usable) / total) : columns.map(() => usable / columns.length);
}

/** Splits the table across pages, repeating the header row on each. */
function paginate(input: PdfTableInput): PageInfo[] {
  const usableW = PAGE_W - 2 * MARGIN;
  const widths = columnWidths(input.columns, input.rows, usableW);
  const pages: PageInfo[] = [];

  const newPage = (withTitle: boolean): PageInfo => {
    const page: PageInfo = { draws: [], rules: [], nextY: 0 };
    let y = PAGE_H - MARGIN;
    if (withTitle && input.title) {
      page.draws.push({ x: MARGIN, y, size: 14, bold: true, text: fitToWidth(input.title, usableW, 14) });
      y -= 18;
      for (const line of input.subtitle ?? []) {
        page.draws.push({ x: MARGIN, y, size: FONT_SIZE, bold: false, text: fitToWidth(line, usableW, FONT_SIZE) });
        y -= LINE_HEIGHT;
      }
      y -= 6;
    }
    const headY = y - FONT_SIZE;
    let x = MARGIN;
    for (let i = 0; i < input.columns.length; i++) {
      const w = widths[i] ?? 0;
      page.draws.push({ x: x + CELL_PAD_X, y: headY, size: FONT_SIZE, bold: true, text: fitToWidth(input.columns[i]!.label, w, FONT_SIZE) });
      x += w;
    }
    page.rules.push({ y: headY + 3, xFrom: MARGIN, xTo: MARGIN + usableW });
    page.nextY = headY - LINE_HEIGHT;
    return page;
  };

  let page = newPage(true);
  pages.push(page);
  for (const row of input.rows) {
    if (page.nextY - LINE_HEIGHT < MARGIN + FOOTER_H) {
      page = newPage(false);
      pages.push(page);
    }
    let cx = MARGIN;
    for (let i = 0; i < input.columns.length; i++) {
      const w = widths[i] ?? 0;
      page.draws.push({ x: cx + CELL_PAD_X, y: page.nextY, size: FONT_SIZE, bold: false, text: fitToWidth(cellText(row[i]), w, FONT_SIZE) });
      cx += w;
    }
    page.nextY -= LINE_HEIGHT;
  }
  return pages;
}

function contentStream(page: PageInfo, pageNum: number, pageCount: number, note?: string): string {
  const parts: string[] = ["0.5 w 0.45 0.45 0.45 RG"];
  for (const r of page.rules) parts.push(`${r.xFrom.toFixed(2)} ${r.y.toFixed(2)} m ${r.xTo.toFixed(2)} ${r.y.toFixed(2)} l S`);
  for (const d of page.draws) {
    parts.push(`BT /${d.bold ? "F2" : "F1"} ${d.size} Tf 1 0 0 1 ${d.x.toFixed(2)} ${d.y.toFixed(2)} Tm (${pdfText(d.text)}) Tj ET`);
  }
  const footer = `Page ${pageNum} of ${pageCount}${note ? ` - ${note}` : ""}`;
  parts.push(`BT /F1 7 Tf 0.35 0.35 0.35 rg 1 0 0 1 ${MARGIN} ${MARGIN} Tm (${pdfText(footer)}) Tj ET`);
  const body = parts.join("\n");
  return `<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`;
}

/**
 * Renders the PDF. Object ids: 1 catalog, 2 page tree, 3 Helvetica,
 * 4 Helvetica-Bold, then per page a /Page object and its content stream.
 */
export function renderPdfTable(input: PdfTableInput): Buffer {
  const pages = paginate(input);
  const firstPageObj = 5;
  const kids = pages.map((_, i) => `${firstPageObj + i * 2} 0 R`);

  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  for (let i = 0; i < pages.length; i++) {
    const contentId = firstPageObj + i * 2 + 1;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objects.push(contentStream(pages[i]!, i + 1, pages.length, input.truncationNote));
  }

  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (s: string) => {
    const b = Buffer.from(s, "latin1");
    chunks.push(b);
    offset += b.length;
  };

  // The binary comment line marks the file as binary so tools do not mangle it.
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset);
    push(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
  }

  const startxref = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, "0")} 00000 n \n`;
  push(xref + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`);

  return Buffer.concat(chunks);
}
