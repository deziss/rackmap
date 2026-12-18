/**
 * The `rackmap.yaml` reader/writer (T4-IaC) — a deliberately small YAML subset,
 * written by hand instead of adding a YAML dependency.
 *
 * ── Why hand-rolled ──────────────────────────────────────────────────────────
 * The API ships almost nothing on purpose (Hono, Prisma, pg, ssh2, nodemailer,
 * croner, zod, xlsx, dotenv, p-limit, date-fns, better-auth). Tier 3 made the
 * same call twice — the SigV4 signer in lib/aws-sigv4.ts and the OTLP encoder
 * in lib/otel.ts are hand-written for exactly one wire format. This is the same
 * trade: a general YAML library is ~1 MB of source for a format whose full
 * generality (anchors, aliases, custom tags, multi-document streams, complex
 * keys, block scalars, merge keys) is precisely the part we must REJECT in an
 * inventory file that is applied to a live database. A subset parser cannot
 * express the dangerous constructions; a general parser needs a policy layer to
 * refuse them, and that policy layer is most of this file anyway.
 *
 * ── What the subset is ───────────────────────────────────────────────────────
 *   - block mappings and block sequences at consistent indentation (any width
 *     that aligns keys with their siblings);
 *   - flow sequences of scalars only: `tags: [web, prod]`;
 *   - scalars: plain, single-quoted ('' escapes), double-quoted (\" \\ \n \t
 *     \uXXXX escapes), and the usual true/false/null/integer/float words;
 *   - sequences may sit at the same indent as their key (the common
 *     hand-written style `servers:\n- name: a`) or indented under it;
 *   - whole-line and trailing `# comments`;
 *   - CRLF is tolerated and normalised.
 *
 * ── What it refuses, loudly ──────────────────────────────────────────────────
 * Anchors and aliases (`&a`, `*a`), tags (`!!python/...`), merge keys (`<<`),
 * multiple documents (`---`/`...`), block scalars (`|`, `>`), flow mappings
 * (`{ }`, except the empty one), complex keys (`? `), duplicate keys in one
 * mapping, inconsistent indentation, ambiguous yes/no words, and any byte count
 * over the caller's cap. Every refusal cites a line number, because these files
 * live in Git and the operator needs to know WHICH line to fix.
 *
 * ── Round-trip guarantee ─────────────────────────────────────────────────────
 * `parse(stringify(v))` reproduces `v` for every value in the subset (tested).
 * `stringify` preserves object key insertion order, so an export whose field
 * order is fixed by export.ts produces byte-identical text for identical
 * inventory. That is what makes the file committable.
 */

/** Nesting limit for a document — a 12-deep inventory file is already a bug. */
const MAX_DEPTH = 12;
/** Line ceiling: even a capped 1 MiB file of one-char lines is pathological. */
export const YAML_MAX_LINES = 20_000;

export type YamlScalar = string | number | boolean | null;
export type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };

export class YamlParseError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(line > 0 ? `line ${line}: ${message}` : message);
    this.name = "YamlParseError";
    this.line = line;
  }
}

type Line = { indent: number; text: string; no: number };

/** indexed access with the guard `noUncheckedIndexedAccess` wants */
function lineAt(lines: Line[], i: number): Line {
  const l = lines[i];
  if (!l) throw new YamlParseError("internal error: line index out of range", i + 1);
  return l;
}

const isSeqItem = (t: string) => t === "-" || t.startsWith("- ");

/** Splits the leading indentation from the content, rejecting tabs. */
function indentOf(raw: string, no: number): { indent: number; text: string } {
  const m = /^([ \t]*)(.*)$/.exec(raw);
  const indentStr = m?.[1] ?? "";
  const content = m?.[2] ?? "";
  if (indentStr.includes("\t")) {
    throw new YamlParseError("indentation must use spaces, not tabs", no);
  }
  return { indent: indentStr.length, text: content };
}

/**
 * Removes a trailing comment from one content line. A `#` only starts a comment
 * at the start of the content or after a space, and never inside quotes —
 * `remark: "rack #1"` must survive intact while `port: 22  # ssh` must not feed
 * "22  # ssh" to the scalar parser. Unterminated quotes are an error here, at
 * the right line.
 */
function stripComment(text: string, no: number): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "#" && (i === 0 || text[i - 1] === " ")) return text.slice(0, i).trimEnd();
  }
  if (inSingle) throw new YamlParseError("unterminated single-quoted string", no);
  if (inDouble) throw new YamlParseError("unterminated double-quoted string", no);
  return text.trimEnd();
}

/** Splits a flow sequence body: `[a, "b, c", d]` → ["a", '"b, c"', "d"]. */
function splitFlow(body: string, no: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'" && body[i + 1] === "'") cur += body[++i];
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") { cur += ch + (body[++i] ?? ""); continue; }
      cur += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    if ((ch === "{" || ch === "}") && depth === 0) {
      throw new YamlParseError("flow mappings inside lists are not supported", no);
    }
    cur += ch;
  }
  if (inSingle) throw new YamlParseError("unterminated single-quoted string in list", no);
  if (inDouble) throw new YamlParseError("unterminated double-quoted string in list", no);
  if (depth !== 0) throw new YamlParseError("unbalanced [ ] in list", no);
  out.push(cur.trim());
  return out.filter((s) => s.length > 0);
}

const PLAIN_INT = /^[-+]?\d+$/;
const PLAIN_FLOAT = /^[-+]?(?:\d+\.\d*|\.\d+|\d+[eE][-+]?\d+)$/;
const PLAIN_HEX = /^0x[0-9a-fA-F]+$/;
const PLAIN_OCT = /^0o[0-7]+$/;
/** YAML 1.1 compat words: refused unquoted rather than silently applied. */
const AMBIGUOUS_WORDS = new Set(["yes", "no", "on", "off", "y", "n"]);

/** Turns one scalar token into its value. Quote state decides string vs word. */
function scalar(tokenRaw: string, no: number): YamlValue {
  const token = tokenRaw.trim();
  if (token.length === 0) return null;
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
    let out = "";
    for (let i = 1; i < token.length - 1; i++) {
      const ch = token[i];
      if (ch !== "\\") { out += ch; continue; }
      const nx = token[++i];
      switch (nx) {
        case "n": out += "\n"; break;
        case "t": out += "\t"; break;
        case "r": out += "\r"; break;
        case "0": out += "\0"; break;
        case '"': out += '"'; break;
        case "\\": out += "\\"; break;
        case "u": {
          const hex = token.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new YamlParseError("bad \\u escape in string", no);
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          break;
        }
        default: throw new YamlParseError(`unsupported escape \\${nx} in double-quoted string`, no);
      }
    }
    return out;
  }
  if (token.length >= 2 && token.startsWith("'") && token.endsWith("'")) {
    return token.slice(1, -1).replace(/''/g, "'");
  }
  if (token === "[]") return [];
  if (token === "{}") return {};
  if (token.startsWith("[") || token.startsWith("{")) {
    throw new YamlParseError("flow collections may only appear as the value of a key", no);
  }
  if (token.startsWith("&") || token.startsWith("*")) {
    throw new YamlParseError("anchors and aliases (*, &) are not supported in rackmap.yaml", no);
  }
  if (token.startsWith("!")) {
    throw new YamlParseError("tags (!!type) are not supported in rackmap.yaml", no);
  }
  if (token.startsWith("|") || token.startsWith(">")) {
    throw new YamlParseError("block scalars (| and >) are not supported; use a quoted string", no);
  }
  if (token === "null" || token === "~" || token === "Null" || token === "NULL") return null;
  if (token === "true" || token === "True" || token === "TRUE") return true;
  if (token === "false" || token === "False" || token === "FALSE") return false;
  if (PLAIN_INT.test(token)) {
    const n = Number(token);
    if (!Number.isSafeInteger(n)) throw new YamlParseError(`number ${token} is too large`, no);
    return n;
  }
  if (PLAIN_FLOAT.test(token)) return Number(token);
  if (PLAIN_HEX.test(token)) return parseInt(token.slice(2), 16);
  if (PLAIN_OCT.test(token)) return parseInt(token.slice(2), 8);
  if (token.startsWith("0x") || token.startsWith("0o")) {
    throw new YamlParseError(`malformed number ${token}`, no);
  }
  if (AMBIGUOUS_WORDS.has(token.toLowerCase())) {
    throw new YamlParseError(`"${token}" is ambiguous; quote it ("${token}") or use true/false`, no);
  }
  return token;
}

/**
 * Splits `key: value` at the first `:` that ends the key — outside quotes and
 * followed by a space or end of line. Returns null when the line is not a
 * mapping entry.
 */
function splitKey(text: string, no: number): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") { if (text[i + 1] === "'") i++; else inSingle = false; }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "[" || ch === "{") return null; // a flow collection is a value, never a key
    if (ch === ":" && (i === text.length - 1 || text[i + 1] === " ")) {
      const rawKey = text.slice(0, i).trim();
      if (rawKey.length === 0) throw new YamlParseError("mapping key is empty", no);
      if (rawKey === "<<") throw new YamlParseError("merge keys (<<) are not supported", no);
      if (rawKey.startsWith("?")) throw new YamlParseError("complex keys (? ) are not supported", no);
      if (rawKey.startsWith("&") || rawKey.startsWith("*") || rawKey.startsWith("!")) {
        throw new YamlParseError("anchors, aliases and tags are not supported", no);
      }
      if (
        (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
        (rawKey.startsWith("'") && rawKey.endsWith("'"))
      ) {
        return { key: String(scalar(rawKey, no)), rest: text.slice(i + 1).trim() };
      }
      return { key: rawKey, rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

/** Structural refusals that apply to any content line before parsing. */
function assertLineAllowed(text: string, no: number): void {
  if (text === "---" || text === "...") {
    throw new YamlParseError("multiple documents (--- / ...) are not supported; one rackmap.yaml is one document", no);
  }
  if (text.startsWith("? ")) throw new YamlParseError("complex keys (? ) are not supported", no);
  if (/^([&*!]|!!)/.test(text)) throw new YamlParseError("anchors, aliases and tags are not supported", no);
}

/** Parses the value of `key:` with nothing after it: a deeper block, a
 * same-indent sequence, or null. `i` points AT the key line. */
function parseKeyValue(lines: Line[], i: number, indent: number, depth: number): { value: YamlValue; next: number } {
  const nxt = lines[i + 1];
  if (nxt && nxt.indent > indent) {
    return parseNode(lines, i + 1, indent + 1, depth + 1);
  }
  if (nxt && nxt.indent === indent && isSeqItem(nxt.text)) {
    // The hand-written style:
    //   servers:
    //   - name: a
    return parseSeq(lines, i + 1, indent, depth + 1);
  }
  return { value: null, next: i + 1 };
}

/** Parses a flow/plain value token appearing after `key: `. */
function parseInlineValue(rest: string, no: number): YamlValue {
  if (rest.startsWith("[") && rest.endsWith("]")) {
    return splitFlow(rest.slice(1, -1), no).map((t) => asScalarToken(t, no));
  }
  if (rest.startsWith("[")) throw new YamlParseError("unbalanced [ ] in list", no);
  return scalar(rest, no);
}

/** Flow items are scalars only — a nested collection or an inline mapping
 * (`[a: 1]`) is a clear refusal rather than a silently-stringified mistake. */
function asScalarToken(token: string, no: number): YamlScalar {
  const t = token.trim();
  if (!t.startsWith('"') && !t.startsWith("'") && /:(\s|$)/.test(t)) {
    throw new YamlParseError("mappings may not appear inside a flow list; use block style", no);
  }
  const v = scalar(token, no);
  if (v !== null && typeof v === "object") {
    throw new YamlParseError("lists may not nest inside flow lists; use block style", no);
  }
  return v;
}

/**
 * Parses a block node starting at `lines[i]` whose content sits at an indent of
 * at least `minIndent`. Decides sequence vs mapping vs scalar from the first
 * line. Returns the index of the first line NOT consumed.
 */
function parseNode(lines: Line[], i: number, minIndent: number, depth: number): { value: YamlValue; next: number } {
  if (depth > MAX_DEPTH) throw new YamlParseError(`document nests more than ${MAX_DEPTH} levels deep`, lines[i]?.no ?? 0);
  const ln = lines[i];
  if (!ln || ln.indent < minIndent) return { value: null, next: i };
  if (isSeqItem(ln.text)) return parseSeq(lines, i, ln.indent, depth);
  if (splitKey(ln.text, ln.no)) return parseMap(lines, i, ln.indent, depth);
  // A bare scalar node.
  return { value: scalar(ln.text, ln.no), next: i + 1 };
}

function parseSeq(lines: Line[], start: number, indent: number, depth: number): { value: YamlValue; next: number } {
  if (depth > MAX_DEPTH) throw new YamlParseError(`document nests more than ${MAX_DEPTH} levels deep`, lines[start]?.no ?? 0);
  const items: YamlValue[] = [];
  let i = start;
  while (i < lines.length) {
    const ln = lineAt(lines, i);
    if (ln.indent < indent) break;
    if (ln.indent > indent) throw new YamlParseError("unexpected indentation inside a list", ln.no);
    if (!isSeqItem(ln.text)) break; // a sibling key at this indent ends the list
    const inline = ln.text === "-" ? "" : ln.text.slice(2).trim();
    if (inline.length === 0) {
      const nxt = lines[i + 1];
      if (nxt && nxt.indent > indent) {
        const r = parseNode(lines, i + 1, indent + 1, depth + 1);
        items.push(r.value);
        i = r.next;
      } else {
        items.push(null);
        i++;
      }
      continue;
    }
    // `- <content>` rewrites the line IN PLACE to a normal node two columns in
    // ("- " is exactly two columns) and parses from that line. Indices stay
    // 1:1 and the rewritten line is never re-read at its old shape, so no
    // item can claim a sibling's line.
    lines[i] = { indent: indent + 2, text: inline, no: ln.no };
    const r = parseNode(lines, i, indent + 2, depth + 1);
    items.push(r.value);
    i = r.next;
  }
  return { value: items, next: i };
}

function parseMap(lines: Line[], start: number, indent: number, depth: number): { value: YamlValue; next: number } {
  if (depth > MAX_DEPTH) throw new YamlParseError(`document nests more than ${MAX_DEPTH} levels deep`, lines[start]?.no ?? 0);
  const obj: Record<string, YamlValue> = {};
  let i = start;
  while (i < lines.length) {
    const ln = lineAt(lines, i);
    if (ln.indent < indent) break;
    if (ln.indent > indent) {
      throw new YamlParseError("unexpected indentation: keys of one mapping must align", ln.no);
    }
    if (isSeqItem(ln.text)) {
      throw new YamlParseError("list item where a mapping key was expected", ln.no);
    }
    const pair = splitKey(ln.text, ln.no);
    if (!pair) throw new YamlParseError(`expected "key: value", got "${ln.text}"`, ln.no);
    if (Object.prototype.hasOwnProperty.call(obj, pair.key)) {
      throw new YamlParseError(`duplicate key "${pair.key}"`, ln.no);
    }
    if (pair.rest.length > 0) {
      obj[pair.key] = parseInlineValue(pair.rest, ln.no);
      i++;
      continue;
    }
    const r = parseKeyValue(lines, i, indent, depth);
    obj[pair.key] = r.value;
    i = r.next;
  }
  return { value: obj, next: i };
}

/**
 * Parses one rackmap.yaml document into plain data. `maxBytes` is the caller's
 * size cap (IAC_MAX_FILE_BYTES), enforced here too so no caller can forget it.
 * Throws YamlParseError with a line number on anything the subset refuses.
 */
export function parseRackmapText(text: string, maxBytes: number = 16 * 1024 * 1024): YamlValue {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new YamlParseError(
      `file is ${bytes} bytes, over the ${maxBytes}-byte limit (raise IAC_MAX_FILE_BYTES deliberately)`,
      0,
    );
  }
  if (text.includes("\0")) throw new YamlParseError("file contains a NUL byte (binary?)", 0);
  const normalised = text.replace(/\r\n/g, "\n");

  const rawLines = normalised.split("\n");
  if (rawLines.length > YAML_MAX_LINES) {
    throw new YamlParseError(`file has more than ${YAML_MAX_LINES} lines`, 0);
  }
  const lines: Line[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const { indent, text: content } = indentOf(rawLines[i] ?? "", i + 1);
    const stripped = stripComment(content, i + 1);
    if (stripped.length === 0) continue;
    assertLineAllowed(stripped, i + 1);
    lines.push({ indent, text: stripped, no: i + 1 });
  }
  if (lines.length === 0) return {};
  const first = lineAt(lines, 0);
  if (first.indent !== 0) {
    throw new YamlParseError("the document must start at indentation 0", first.no);
  }
  const r = parseNode(lines, 0, 0, 1);
  const trailing = lines[r.next];
  if (trailing) {
    throw new YamlParseError(`unexpected content at top level: "${trailing.text}"`, trailing.no);
  }
  return r.value;
}

// ─── Serialisation ───────────────────────────────────────────────────────────

const QUOTE_WORDS = new Set(["true", "false", "yes", "no", "on", "off", "y", "n", "null"]);

/**
 * Keys never need word-quoting: this parser always resolves an unquoted key
 * to its literal string, so `yes: 1` round-trips as the key "yes". Keys are
 * quoted only when the text could not be read back as the same key.
 */
function quoteKey(v: string): string {
  if (v === "") return '""';
  const structural =
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(v) ||
    v.includes(": ") ||
    v.includes(" #") ||
    /\s$/.test(v) ||
    /^\s/.test(v) ||
    /[\x00-\x1f\x7f]/.test(v);
  return structural ? JSON.stringify(v) : v;
}

/** Quotes a scalar only when it must be quoted — plain text stays plain. */
function quoteString(v: string): string {
  if (v === "") return '""';
  const numericish = PLAIN_INT.test(v) || PLAIN_FLOAT.test(v) || PLAIN_HEX.test(v) || PLAIN_OCT.test(v);
  const ambiguous = QUOTE_WORDS.has(v.toLowerCase()) || v === "~";
  const structural =
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(v) ||
    v.includes(": ") ||
    v.includes(" #") ||
    /\s$/.test(v) ||
    /^\s/.test(v) ||
    /[\x00-\x1f\x7f]/.test(v);
  if (numericish || ambiguous || structural) return JSON.stringify(v);
  return v;
}

function emitScalar(v: YamlScalar): string {
  if (v === null) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return quoteString(v);
}

/** True when a list is written block-style (at least one item is a collection). */
function isBlockList(v: YamlValue[]): boolean {
  return v.length > 0 && v.some((x) => x !== null && typeof x === "object");
}

/**
 * Serialises a value as YAML in block style, keys in insertion order. This is
 * the deterministic half of the round-trip guarantee: export.ts fixes the
 * insertion order and the same inventory always writes the same bytes.
 */
export function stringifyRackmap(value: YamlValue): string {
  const out: string[] = [];
  emit(value, 0, out);
  return out.join("\n") + "\n";
}

function emit(value: YamlValue, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  if (value === null || typeof value !== "object") {
    out.push(`${pad}${emitScalar(value as YamlScalar)}`);
    return;
  }
  if (Array.isArray(value)) {
    emitSeq(value, indent, out);
    return;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    out.push(`${pad}{}`);
    return;
  }
  emitMap(value as Record<string, YamlValue>, indent, out);
}

function emitSeq(items: YamlValue[], indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  for (const item of items) {
    if (item === null || typeof item !== "object") {
      out.push(`${pad}- ${emitScalar(item as YamlScalar)}`);
      continue;
    }
    const nested: string[] = [];
    emit(item, indent + 2, nested);
    // The first nested line rides on the dash; `- ` and two spaces are equal.
    const [head, ...tail] = nested;
    out.push(`${pad}- ${head!.trimStart()}`);
    out.push(...tail);
  }
}

function emitMap(map: Record<string, YamlValue>, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  for (const key of Object.keys(map)) {
    const v = map[key];
    const qk = quoteKey(key);
    if (v === null || typeof v !== "object") {
      out.push(`${pad}${qk}: ${emitScalar(v as YamlScalar)}`);
      continue;
    }
    if (Array.isArray(v)) {
      if (v.length === 0) {
        out.push(`${pad}${qk}: []`);
        continue;
      }
      if (isBlockList(v)) {
        out.push(`${pad}${qk}:`);
        emitSeq(v, indent + 2, out);
        continue;
      }
      out.push(`${pad}${qk}: [${(v as YamlScalar[]).map((s) => emitScalar(s)).join(", ")}]`);
      continue;
    }
    const nestedKeys = Object.keys(v);
    if (nestedKeys.length === 0) {
      out.push(`${pad}${qk}: {}`);
      continue;
    }
    out.push(`${pad}${qk}:`);
    emit(v, indent + 2, out);
  }
}

/**
 * Deep equality for parsed documents, key order irrelevant. Used by the
 * round-trip tests and by anything comparing two files' meaning rather than
 * their bytes.
 */
export function yamlEquals(a: YamlValue, b: YamlValue): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => yamlEquals(x, b[i] as YamlValue));
  }
  const ao = a as Record<string, YamlValue>;
  const bo = b as Record<string, YamlValue>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  return ak.every(
    (k) => Object.prototype.hasOwnProperty.call(bo, k) && yamlEquals(ao[k] as YamlValue, bo[k] as YamlValue),
  );
}
