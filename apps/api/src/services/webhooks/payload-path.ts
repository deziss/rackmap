/**
 * Reading a value out of an untrusted JSON payload at an admin-named path.
 *
 * The path itself is admin configuration and is validated by
 * `WebhookPayloadPath` (`PAYLOAD_PATH_PATTERN`), which permits only plain
 * property names and numeric array indices. This module still refuses
 * prototype-ish segments on its own, because "the admin typed a safe path" is a
 * fact about today's configuration, not about the code path: a `constructor` or
 * `__proto__` segment must never be reachable even if the schema is loosened or
 * a path arrives from somewhere else.
 *
 * Values leaving here are capped in length by the caller; nothing here parses or
 * executes anything.
 */

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

/** Parses a body as JSON and rejects anything whose depth is absurd (a 65KB nested-array bomb). */
export function parseJsonBody(raw: string, maxDepth = 32): { ok: true; value: JsonValue } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Body is not valid JSON" };
  }
  if (tooDeep(value, maxDepth)) return { ok: false, error: `JSON is nested more deeply than ${maxDepth} levels` };
  return { ok: true, value: value as JsonValue };
}

function tooDeep(v: unknown, depth: number): boolean {
  if (depth < 0) return true;
  if (Array.isArray(v)) return v.some((x) => tooDeep(x, depth - 1));
  if (v && typeof v === "object") return Object.values(v).some((x) => tooDeep(x, depth - 1));
  return false;
}

/**
 * Walks `a.b.0.c`. Returns undefined for anything missing, for a segment that
 * does not exist, and for any prototype-ish segment. Array indices are
 * supported because Alertmanager and Grafana both send arrays.
 */
export function readPayloadPath(root: JsonValue | unknown, path: string): JsonValue | undefined {
  let cur: unknown = root;
  for (const seg of path.split(".")) {
    if (FORBIDDEN_SEGMENTS.has(seg)) return undefined;
    if (cur === null || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur as JsonValue | undefined;
}

/**
 * The single form a payload value is allowed to take on its way into inventory
 * text or a runbook parameter: scalar, control characters removed, length
 * bounded. An object or array is JSON-stringified (bounded) rather than
 * stringified with `String()`, which would produce "[object Object]".
 *
 * Stripping control characters matters: a note is appended to a human's remark
 * field, and a `\n` from an anonymous POST would otherwise forge an extra line.
 */
export function scalarize(value: JsonValue | undefined, maxChars: number): string | null {
  if (value === undefined || value === null) return null;
  let s: string;
  if (typeof value === "string") s = value;
  else if (typeof value === "number" || typeof value === "boolean") s = String(value);
  else {
    try {
      s = JSON.stringify(value);
    } catch {
      return null;
    }
  }
  const clean = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").trim();
  if (!clean) return null;
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}
