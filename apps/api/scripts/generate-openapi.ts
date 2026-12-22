/**
 * Regenerates `src/openapi/route-catalog.ts` and `src/openapi/schema-snapshot.ts`.
 *
 *   pnpm --filter @inv/api openapi:generate
 *
 * Why a generator instead of a hand-written spec: the API has ~480 operations spread
 * over 97 route files. Anything maintained by hand drifts. This script reads two
 * sources that cannot lie:
 *
 *  1. `createApp().routes` — Hono's own dispatch table, which fixes the set of
 *     operations (existence) and their path patterns; and
 *  2. the route modules' TypeScript, which fixes method-level detail: the summary
 *     comments above each handler, the `zValidator(...)` schemas, the guards
 *     (`requireSession`, `requirePermission`, …) and the status codes the handlers
 *     actually return.
 *
 * Route modules are composited (`filesRoutes.route("/", browseRoutes)` and friends),
 * so (1) is the authority for *which* paths exist, while (2) supplies documentation
 * for the path + method pair it registered. A route that exists but has no parsed
 * fact still lands in the catalog, documented generically — never silently dropped.
 *
 * Zod request schemas are converted with `z.toJSONSchema` at generation time, so the
 * published document is plain JSON and the server never walks 500 schemas per request.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import * as shared from "@inv/shared";
import { z } from "zod";

const API_ROOT = resolve(import.meta.dirname, "..");
const SRC = join(API_ROOT, "src");
const OUT_DIR = join(SRC, "openapi");

// ─────────────────────────────────────────────────────────────────────────────
// Small source-analysis helpers. The route files are ordinary TypeScript, so a
// balanced-bracket scan is enough; no parser dependency is added to the app.
// ─────────────────────────────────────────────────────────────────────────────
type Call = { name: string; args: string; at: number };

function balanced(s: string, i: number): string {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const close = pairs[s[i] ?? ""];
  let d = 0;
  let inS: string | null = null;
  let inT = false;
  let inLC = false;
  let inBC = false;
  for (let j = i; j < s.length; j++) {
    const ch = s[j] ?? "";
    const nx = s[j + 1] ?? "";
    if (inLC) { if (ch === "\n") inLC = false; continue; }
    if (inBC) { if (ch === "*" && nx === "/") { inBC = false; j++; } continue; }
    if (inS) { if (ch === "\\") { j++; continue; } if (ch === inS) inS = null; continue; }
    if (inT) { if (ch === "\\") { j++; continue; } if (ch === "`") inT = false; continue; }
    if (ch === "/" && nx === "/") { inLC = true; j++; continue; }
    if (ch === "/" && nx === "*") { inBC = true; j++; continue; }
    if (ch === '"' || ch === "'") { inS = ch; continue; }
    if (ch === "`") { inT = true; continue; }
    if (ch === s[i]) d++;
    else if (ch === close) { d--; if (d === 0) return s.slice(i, j + 1); }
  }
  return s.slice(i);
}

/** Top-level `.name( … )` calls of a chained expression, in source order. */
function topLevelCalls(s: string): Call[] {
  const calls: Call[] = [];
  let inS: string | null = null;
  let inT = false;
  let inLC = false;
  let inBC = false;
  let d = 0;
  for (let j = 0; j < s.length; j++) {
    const ch = s[j] ?? "";
    const nx = s[j + 1] ?? "";
    if (inLC) { if (ch === "\n") inLC = false; continue; }
    if (inBC) { if (ch === "*" && nx === "/") { inBC = false; j++; } continue; }
    if (inS) { if (ch === "\\") { j++; continue; } if (ch === inS) inS = null; continue; }
    if (inT) { if (ch === "\\") { j++; continue; } if (ch === "`") inT = false; continue; }
    if (ch === "/" && nx === "/") { inLC = true; j++; continue; }
    if (ch === "/" && nx === "*") { inBC = true; j++; continue; }
    if (ch === '"' || ch === "'") { inS = ch; continue; }
    if (ch === "`") { inT = true; continue; }
    if ("([{".includes(ch)) d++;
    else if (")]}".includes(ch)) d--;
    else if (d === 0 && ch === "." && /^[A-Za-z_$]/.test(nx || "")) {
      const m = /^\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(s.slice(j));
      if (m) {
        const args = balanced(s, j + m[0].length - 1);
        calls.push({ name: m[1]!, args, at: j });
        j += m[0].length - 2 + args.length;
      }
    }
  }
  return calls;
}

(["get", "post", "put", "patch", "delete"]);

/**
 * The one-line summary an author wrote for a handler: the first meaningful line of the
 * comment block attached to the registration (comments further up the file document
 * something else, so the walk stops at the first non-comment line).
 */
function firstCommentLine(lines: string[], registrationLine: number): string {
  const block: string[] = [];
  for (let l = registrationLine - 2; l >= 0 && block.length < 24; l--) {
    const raw = (lines[l] ?? "").trim();
    if (!raw) break;
    if (!/^(?:\/\/|\*|\/\*)/.test(raw)) break;
    block.unshift(raw.replace(/^[\/\s.*]+/, "").replace(/[\/\s.]+$/, "").trim());
  }
  const usable = block.filter((c) => c && !/^@\w/.test(c) && !c.startsWith("```"));
  // Route authors label their handlers (`// GET /servers — …`); that line makes the
  // best summary, and prose underneath it belongs in a description nobody reads.
  const preferred = usable.find((c) => /^(GET|POST|PUT|PATCH|DELETE)\s+\//i.test(c)) ?? usable[0];
  if (!preferred) return "";
  const flat = preferred.replace(/\s+/g, " ");
  if (flat.length <= 150) return flat;
  // Drop a word the 150-character budget would have cut in half.
  return flat.slice(0, 150).replace(/\s\S*$/, "");
}

/** `src/lib/errors.ts` helpers and the status `onError` turns them into. */
const HELPER_STATUS: [string, string][] = [
  ["notFound", "404"],
  ["conflict", "409"],
  ["forbidden", "403"],
  ["validationError", "400"],
];

/** Path argument of a `.on(["GET"], "/path", …)` / `.on(methods, "/path", …)` call. */
const PATH_AFTER_METHOD_LIST = /^\s*(?:\[[^\]]*\]|[A-Za-z_$][\w$]*)\s*,\s*(["'`])((?:[^"'`\\]|\\.)*)\1/;

/** One non-bracket argument: everything up to this call's next top-level comma. */
function simpleArg(s: string, i: number): string {
  let d = 0;
  let inS: string | null = null;
  for (let j = i; j < s.length; j++) {
    const ch = s[j] ?? "";
    if (inS) { if (ch === "\\") { j++; continue; } if (ch === inS) inS = null; continue; }
    if ('"\'`'.includes(ch)) { inS = ch; continue; }
    if ("([{".includes(ch)) d++;
    else if (")]}".includes(ch)) { if (d === 0) return s.slice(i, j); d--; }
    else if (ch === "," && d === 0) return s.slice(i, j);
  }
  return s.slice(i);
}

/** The argument list of a call, without the wrapping parentheses. */
function argList(args: string): string {
  return args.startsWith("(") ? args.slice(1, -1) : args;
}

/**
 * Methods declared by a `.on(["GET", "POST"], path, …)` registration, where the list
 * is either literal or a top-level array const (`.on(methods, …)`).
 */
function methodsOf(args: string, src = ""): string[] | null {
  let list: string | null = null;
  const inline = /^\s*\[([^\]]*)\]/.exec(args);
  if (inline) list = inline[1] ?? "";
  else {
    const named = /^\s*([A-Za-z_$][\w$]*)\s*,/.exec(args);
    const def = named ? new RegExp(`^const ${named[1]}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(src) : null;
    if (def) list = def[1] ?? "";
  }
  if (list === null) return null;
  const out = [...list.matchAll(/["'`]([A-Za-z]+)["'`]/g)]
    .map((x) => (x[1] ?? "").toUpperCase())
    .filter((x) => METHODS.has(x.toLowerCase()));
  return out.length ? out : null;
}

interface Fact {
  path: string;
  method: string;
  file: string;
  line: number;
  summary: string;
  validators: Record<string, string>;
  guards: string[];
  ok: string[];
  errors: string[];
  fields: string[];
  contentType: string;
  kinds: Record<string, string>;
  explicitTypes: Record<string, string>;
}

// ── zod expression → JSON Schema ─────────────────────────────────────────────
const schemaJson = new Map<string, unknown>();
const schemaErrors: string[] = [];

function freezeSchema(key: string, expr: string, scope: FileScope): boolean {
  try {
    const schema = evalZodExpr(expr, scope);
    if (!schema || typeof schema !== "object" || !("_zod" in (schema as object))) return false;
    schemaJson.set(key, z.toJSONSchema(schema as z.ZodType, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>);
    return true;
  } catch (err) {
    schemaErrors.push(`${key}: ${(err as Error).message.split("\n")[0]}`);
    if (process.env.OPENAPI_DEBUG && schemaErrors.length < 6) console.log("DBG", key, (err as Error).message.split("\n").slice(0, 3).join(" | "));
    return false;
  }
}

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

const fileCache = new Map<string, string>();
function read(f: string): string {
  if (!fileCache.has(f)) fileCache.set(f, readFileSync(f, "utf8"));
  return fileCache.get(f) as string;
}

/**
 * Text of every top-level `const NAME = …` in a file, restricted to expressions that
 * cannot reach outside the file. Route modules declare part of their zod vocabulary
 * locally (`const idParam = z.object({ id: z.string() })`), and the generator has to
 * evaluate exactly what the route validates — so those expressions are kept and run
 * through the same `z.toJSONSchema` path as `@inv/shared`'s exports.
 */
function constExpressions(src: string): Record<string, string> {
  const table: Record<string, string> = {};
  for (const m of src.matchAll(/^const ([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*/gm)) {
    const expr = balancedTop(src, m.index + m[0].length);
    if (!expr || expr.length > 20000) continue;
    if (/\b(await|async|import\(|require|process\.|globalThis|new |Date\.now|fetch)/.test(expr)) continue;
    table[m[1]!] = expr;
  }
  return table;
}

interface FileScope {
  names: string[];
  values: Record<string, unknown>;
}

/**
 * Names a route module's own expressions can mention: its top-level consts (lazily
 * evaluated, so they may reference each other) plus its imports, which resolve
 * against `@inv/shared` — the only module any route file imports zod from. Anything
 * else evaluates to `undefined` and surfaces as an unsupported schema rather than a
 * silently wrong one.
 */
function makeScope(src: string, exprs: Record<string, string>): FileScope {
  const imported = new Set<string>();
  for (const m of src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'][^"']+/g))
    for (const raw of (m[1] ?? "").split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) imported.add(name);
    }
  for (const m of src.matchAll(/import\s+([A-Za-z_$][\w$]*)\s*from/g)) imported.add(m[1]!);
  const names = [...new Set([...Object.keys(exprs), ...imported])].filter((n) => !RESERVED_SCOPE.has(n));
  const memo: Record<string, unknown> = {};
  const computing = new Set<string>();
  const fileScope: FileScope = { names, values: {} };
  for (const name of names) {
    if (!(name in exprs) && (shared as Record<string, unknown>)[name] === undefined) continue;
    Object.defineProperty(fileScope.values, name, {
      configurable: true,
      get() {
        if (name in memo) return memo[name];
        if (computing.has(name) || !(name in exprs)) {
          memo[name] = (shared as Record<string, unknown>)[name];
          return memo[name];
        }
        computing.add(name);
        try {
          memo[name] = evalZodExpr(exprs[name]!, fileScope);
        } finally {
          computing.delete(name);
        }
        return memo[name];
      },
    });
  }
  return fileScope;
}

/** Names that must not be shadowed from `@inv/shared` while evaluating route code. */
const RESERVED_SCOPE = new Set(["z", "S", "SCOPE", "Object", "Array", "JSON", "Math", "Date", "String", "Number", "Boolean", "RegExp", "Promise", "Set", "Map"]);

function evalZodExpr(expr: string, scope: FileScope): unknown {
  // Destructuring every name would force every getter, so pull in only what this
  // expression mentions.
  const used = scope.names.filter((n) => new RegExp(`\\b${n}\\b`).test(expr));
  const prelude = used.length ? `const { ${used.join(", ")} } = SCOPE;\n` : "";
  type ZodFn = (zod: typeof z, S: Record<string, unknown>, sc: Record<string, unknown>) => unknown;
  const fn = new Function("z", "S", "SCOPE", `"use strict";\n${prelude}return (${expr});`) as ZodFn;
  return fn(z, shared as unknown as Record<string, unknown>, scope.values);
}

/** Zod source attached to a `zValidator("<where>", …)` argument, following local consts. */
function validatorExpr(
  src: string,
  args: string,
  localNames: Set<string>,
): { where: string; expr: string } | null {
  const m = /^\s*"([a-z]+)"\s*,\s*\(?/.exec(args);
  if (!m) return null;
  const where = m[1] ?? "";
  let cursor = m[0].length;
  while (/\s/.test(args[cursor] ?? "")) cursor++;
  const head = /^[A-Za-z_$][\w$.]*/.exec(args.slice(cursor))?.[0] ?? "";
  if (head.startsWith("z.")) {
    const expr = balancedAt(args, cursor);
    return { where, expr };
  }
  if (head && !head.includes(".")) {
    // A named schema: prefer the shared export, else its local definition text.
    if ((shared as Record<string, unknown>)[head] && "_zod" in ((shared as Record<string, unknown>)[head] as object)) {
      return { where, expr: `S.${head}` };
    }
    if (localNames.has(head)) return { where, expr: `SCOPE.${head}` };
    return null;
  }
  return null;
}
function balancedAt(s: string, i: number): string {
  // s[i] may start an expression containing balanced brackets; scan to the end of
  // the expression at this call's nesting level.
  let d = 0;
  for (let j = i; j < s.length; j++) {
    const ch = s[j] ?? "";
    if ("([{".includes(ch)) d++;
    else if (")]}".includes(ch)) {
      if (d === 0) return s.slice(i, j);
      d--;
    } else if (ch === "," && d === 0) return s.slice(i, j);
  }
  return s.slice(i);
}
function balancedTop(s: string, i: number): string | null {
  if (!"([{".includes(s[i] ?? "")) {
    // An expression that starts with an identifier (`z.object(…)`, `baseSchema.extend(…)`):
    // take everything up to the statement's semicolon at nesting depth zero.
    let d = 0;
    let inS: string | null = null;
    let inT = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j] ?? "";
      if (inS) { if (ch === "\\") { j++; continue; } if (ch === inS) inS = null; continue; }
      if (inT) { if (ch === "\\") { j++; continue; } if (ch === "`") inT = false; continue; }
      if ('"\''.includes(ch)) { inS = ch; continue; }
      if (ch === "`") { inT = true; continue; }
      if ("([{".includes(ch)) d++;
      else if (")]}".includes(ch)) d--;
      else if (ch === ";" && d === 0) return s.slice(i, j).replace(/\s+/g, " ").trim() || null;
    }
    return null;
  }
  let end = i;
  let d = 0;
  let inS: string | null = null;
  let inT = false;
  for (let j = i; j < s.length; j++) {
    const ch = s[j] ?? "";
    if (inS) { if (ch === "\\") { j++; continue; } if (ch === inS) inS = null; continue; }
    if (inT) { if (ch === "\\") { j++; continue; } if (ch === "`") inT = false; continue; }
    if ('"\''.includes(ch)) { inS = ch; continue; }
    if (ch === "`") { inT = true; continue; }
    if ("([{".includes(ch)) d++;
    else if (")]}".includes(ch)) { d--; if (d === 0) { end = j + 1; break; } }
  }
  let expr = s.slice(i, end);
  // Chain tails (`.refine(...)`, `.meta(...)`, `.optional()`) sit after the closing bracket.
  let k = end;
  for (;;) {
    const m = /^\s*\.\s*[\w$]+/.exec(s.slice(k));
    if (!m) break;
    let p = k + m[0].length;
    if (s[p] !== "(") break;
    expr += s.slice(k, p) + balanced(s, p);
    k = p + balanced(s, p).length;
  }
  return expr.replace(/\s+/g, " ").trim() || null;
}

function objectKeys(arg: string): string[] {
  const inner = arg.replace(/^\{/, "").replace(/\}$/, "");
  const keys: string[] = [];
  let d = 0;
  let inS: string | null = null;
  let cur = "";
  for (const ch of inner) {
    if (inS) { cur += ch; if (ch === inS) inS = null; continue; }
    if ('"\''.includes(ch)) { inS = ch; cur += ch; continue; }
    if ("([{".includes(ch)) d++;
    if (")]}".includes(ch)) d--;
    if (ch === "," && d === 0) { keys.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) keys.push(cur);
  const out: string[] = [];
  for (const raw of keys) {
    const t = raw.trim();
    const m = /^(?:async\s+)?["']?([A-Za-z_$][\w$]*)["']?\s*:/.exec(t);
    if (m) out.push(m[1]!);
    else if (/^["']?([A-Za-z_$][\w$]*)["']?$/.test(t)) out.push(RegExp.$1);
    else if (t.startsWith("...") || t.startsWith("[")) out.push("…");
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Live route table (authoritative for existence).
// ─────────────────────────────────────────────────────────────────────────────
process.env.DATABASE_URL ||= "postgresql://openapi:generator@127.0.0.1:5432/rackmap_gap_api_test";
process.env.BETTER_AUTH_SECRET ||= "openapi-generation-secret-not-used-0001";
process.env.APP_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
// The spec documents the surface the artifact ships, which includes ee/ (SSO,
// SCIM, admin auth policy, tenants): a free install answers those paths as a
// free install would, but the contract is one document, and the test suite
// boots with the same flags (tests/setup.ts) — a catalog generated without
// them would fail the 1:1 check against the live table.
process.env.ENTERPRISE_ENABLED ||= "true";
process.env.ENTERPRISE_REQUIRE ||= "true";
const { createApp } = await import(pathToFileURL(join(SRC, "app.ts")).href);
const app: Hono = await (createApp as () => Promise<Hono> | Hono)();

/**
 * Hono keeps a route's regex constraint inside the pattern (`/:id{[0-9]+}`,
 * nested for `(?:a|b){2,3}`). OpenAPI has nowhere to put it, so remove the
 * balanced group and keep `:id`.
 */
function stripParamConstraints(pattern: string, into?: Map<string, string>): string {
  let out = "";
  for (let i = 0; i < pattern.length; ) {
    const m = /^:([A-Za-z_]\w*)\{/.exec(pattern.slice(i));
    if (!m) { out += pattern[i]; i++; continue; }
    let d = 0;
    let j = i + m[0].length - 1;
    for (; j < pattern.length; j++) {
      if (pattern[j] === "{") d++;
      else if (pattern[j] === "}") { d--; if (d === 0) { j++; break; } }
    }
    if (into) into.set(m[1]!, pattern.slice(i + m[0].length, j - 1));
    out += pattern.slice(i, i + m[0].length - 1);
    i = j;
  }
  return out;
}

function canonicalPath(pattern: string): string | null {
  if (!pattern) return null;
  // A path may be built as a template literal whose `${…}` is a regex constraint
  // (`/:token${TOKEN}`); in OpenAPI the constraint has nowhere to live.
  const untemplate = pattern.replace(/\$\{[\w.]+\}/g, "");
  if (untemplate === "*" || untemplate === "/*") return null;
  const constraints = new Map<string, string>();
  let p = stripParamConstraints(untemplate, constraints);
  if (/^\/api\/:locale(\/|$)/.test(p)) p = p.replace("/:locale", "") || "/";
  if (!p.startsWith("/")) return null;
  if (p.includes("*")) return p === "/api/auth/*" ? p : null;
  const canonical = p.replace(/\/+$/, "") || "/";
  if (constraints.size) paramConstraints.set(canonical, constraints);
  return canonical;
}

/** Regex each path parameter is constrained to, per canonical path. */
const paramConstraints = new Map<string, Map<string, string>>();
function toTemplate(p: string): string {
  return p.replace(/:([A-Za-z_][\w]*)/g, "{$1}");
}

const live = new Map<string, { method: string; path: string; constraints?: Record<string, string> }>();
for (const route of app.routes as unknown as { method: string; path: string; handler?: unknown }[]) {
  if (!("handler" in route)) continue;
  const method = route.method.toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
  const c = canonicalPath(route.path);
  if (!c) continue;
  const constraints = paramConstraints.get(c);
  live.set(`${method} ${c}`, {
    method,
    path: toTemplate(c),
    constraints: constraints && constraints.size ? Object.fromEntries(constraints) : undefined,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Source facts: walk app.ts, follow every mount into its chain, resolve the
//    path each handler was registered under, and read its documentation.
// ─────────────────────────────────────────────────────────────────────────────
const appSrc = read(join(SRC, "app.ts"));
const facts = new Map<string, Fact>();
const routeGraph: { mount: string; ident: string }[] = [];
{
  const bodyStart = appSrc.indexOf("{", appSrc.indexOf("export function createApp")) + 1;
  for (const call of topLevelCalls(appSrc.slice(bodyStart))) {
    if (call.name === "route") {
      const m = /^\(\s*"([^"]*)"\s*,\s*([A-Za-z_$][\w$]*)/.exec(call.args);
      if (m) routeGraph.push({ mount: m[1]!, ident: m[2]! });
      continue;
    }
    const onCall = call.name === "on" ? argList(call.args) : null;
    const onMethods = onCall ? methodsOf(onCall, appSrc) : null;
    if (!onMethods && !METHODS.has(call.name)) continue;
    const pm = onCall ? PATH_AFTER_METHOD_LIST.exec(onCall) : /^\(\s*(["'`])((?:[^"'`\\]|\\.)*)\1/.exec(call.args);
    if (!pm) continue;
    for (const method of onMethods ?? [call.name.toUpperCase()])
      record(pm[2]!, method, call.args, "app.ts", appSrc, bodyStart + call.at);
  }
}

function record(
  subPath: string,
  method: string,
  args: string,
  relFile: string,
  src: string,
  at: number,
  mountPrefix = "",
) {
  const full = canonicalPath((mountPrefix + subPath).replace(/\/{2,}/g, "/"));
  if (!full || full.includes("${")) return;
  const key = `${method} ${full}`;
  if (facts.has(key)) return;
  const line = src.slice(0, at).split("\n").length;
  const exprs = constExpressions(src);
  const scope = makeScope(src, exprs);
  const validators: Record<string, string> = {};
  for (const vm of args.matchAll(/zValidator\(\s*"([a-z]+)"/g)) {
    const open = vm.index + "zValidator".length;
    const inner = balanced(args, args.indexOf("(", open)).slice(1, -1);
    const got = validatorExpr(src, inner, new Set(Object.keys(exprs)));
    if (!got) continue;
    const name = got.expr.startsWith("S.") ? got.expr.slice(2) : `${relFile.replace(/[^\w]+/g, "_")}_${got.where}_${key.replace(/\W+/g, "_")}`;
    if (freezeSchema(name, got.expr, scope)) validators[got.where] = name;
  }
  const guards: string[] = [];
  for (const g of args.matchAll(/\b(requireSession|requireAdmin|requirePermission|apiKeyAuth|attachApiKeyAuth|assertFeatureEnabled|tokenLimit|rateLimit)\b/g))
    if (!guards.includes(g[1]!)) guards.push(g[1]!);
  const ok = new Set<string>();
  const errors = new Set<string>();
  let fields: string[] = [];
  let contentType = "application/json";
  let n = 0;
  // `body` indexes are relative to itself, so every slice below reads `body`, not `args`.
  // Read the handler body, whether the author wrote `async (c) =>` or `(c) =>`
  // (and a `(c, next)` middleware stays out of it, since it has no reply).
  let handlerAt = Math.max(args.lastIndexOf("async (c)"), args.lastIndexOf("(c) =>"), args.lastIndexOf("(c)=>"));
  if (handlerAt < 0) handlerAt = 0;
  const base = args.slice(handlerAt);
  for (const sm of base.matchAll(/c\.json\(/g)) {
    if (n++ > 60) break;
    let k = sm.index + "c.json(".length;
    while (/\s/.test(base[k] ?? " ")) k++;
    // The payload is usually an object literal, but just as often a variable or a
    // service call — the status code still has to be read in that case.
    const arg = "([{".includes(base[k] ?? "") ? balanced(base, k) : simpleArg(base, k);
    const rest = base.slice(k + arg.length);
    const code = (/^\s*,\s*(\d{3})\s*\)/.exec(rest) || [])[1] || "200";
    if (/^2\d\d$/.test(code)) {
      ok.add(code);
      if (code === "200" && !fields.length && arg.startsWith("{")) fields = objectKeys(arg);
    } else if (/^[45]\d\d$/.test(code)) errors.add(code);
  }
  // Statuses raised through the shared helpers (`throw conflict(...)`) instead of an
  // explicit `c.json(…, 409)`; see `src/lib/errors.ts` for the mapping.
  for (const [helper, status] of HELPER_STATUS) if (new RegExp(`\\b${helper}\\(`).test(base)) errors.add(status);
  // Kinds per status: `c.text`/`c.html`/`c.body`/`c.redirect` may sit next to
  // `c.json`, and a 204 from `c.body(null, 204)` has no body at all.
  const kinds = new Map<string, string>();
  const explicitTypes = new Map<string, string>();
  for (const call of base.matchAll(/c\.(text|html|redirect|body)\(/g)) {
    let k = call.index + call[0].length;
    while (/\s/.test(base[k] ?? " ")) k++;
    const arg = "([{".includes(base[k] ?? "") ? balanced(base, k) : simpleArg(base, k);
    const rest = base.slice(k + arg.length);
    const code = (/^\s*,\s*(\d{3})/.exec(rest) || [])[1] ?? (call[1] === "redirect" ? "302" : "200");
    if (call[1] === "redirect") kinds.set(code, "redirect");
    else if (call[1] === "text") kinds.set(code, "text");
    else if (call[1] === "html") kinds.set(code, "html");
    else kinds.set(code, /^null\b/.test(base.slice(k, k + 6)) ? "empty" : "binary");
    const ct = /["']?[Cc]ontent-[Tt]ype["']?\s*:\s*["']([^"']+)["']/.exec(rest.slice(0, 400));
    if (ct) explicitTypes.set(code, ct[1]!);
  }
  for (const m of base.matchAll(/new Response\(/g)) {
    let k = m.index + m[0].length;
    const first = "([{".includes(base[k] ?? "") ? balanced(base, k) : simpleArg(base, k);
    const rest = base.slice(k + first.length);
    const code = /^(\d{3})\b/.exec(rest.trim())?.[1] ?? (/status:\s*(\d{3})/.exec(rest)?.[1] ?? "200");
    if (!["2", "3", "4", "5"].includes(code[0]!)) continue;
    kinds.set(code, kinds.get(code) ?? "binary");
    const ct = /["']?[Cc]ontent-[Tt]ype["']?\s*:\s*["']([^"'`]+)["']/.exec(rest.slice(0, 500));
    if (ct && !explicitTypes.has(code)) explicitTypes.set(code, ct[1]!);
  }
  // A handler may delegate the reply to a local helper (`return llmsResponse(c, …)`),
  // so scan one level of those too — otherwise a `text/plain` endpoint would be
  // documented as JSON because the `c.body` call lives in the helper.
  for (const helper of base.matchAll(/return ([A-Za-z_$][\w$]*)\(c[,)]/g)) {
    const decl = new RegExp(`(?:^|\\n)(?:export )?function ${helper[1]}\\s*\\(`, "m").exec(src);
    if (!decl) continue;
    const start = src.indexOf("{", decl.index);
    if (start < 0) continue;
    const fn = balanced(src, start).slice(1, -1);
    for (const call of fn.matchAll(/c\.(text|html|json|body)\(/g)) {
      let k = call.index + call[0].length;
      while (/\s/.test(fn[k] ?? " ")) k++;
      const arg = "([{".includes(fn[k] ?? "") ? balanced(fn, k) : simpleArg(fn, k);
      const code = (/^\s*,\s*(\d{3})/.exec(fn.slice(k + arg.length)) || [])[1] ?? "200";
      if (!/^[2345]\d\d$/.test(code)) continue;
      if (/^2\d\d$/.test(code)) ok.add(code);
      else errors.add(code);
      if (kinds.has(code)) continue;
      kinds.set(code, call[1] === "text" ? "text" : call[1] === "html" ? "html" : /^null\b/.test(fn.slice(k, k + 6)) ? "empty" : call[1] === "json" ? "json" : "binary");
      const ct = /["']?[Cc]ontent-[Tt]ype["']?\s*:\s*["']([^"'`]+)["']/.exec(fn.slice(k + arg.length, k + arg.length + 400));
      if (ct) explicitTypes.set(code, ct[1]!);
    }
  }
  for (const code of ok) if (!kinds.has(code)) kinds.set(code, "json");
  for (const [code, ct] of explicitTypes) if (kinds.get(code) === "binary" && /^text\//.test(ct)) kinds.set(code, "text");
  // Success and failure are whatever was actually observed; a handler that can only
  // answer 405 documents 405 rather than a success code it never returns.
  ok.clear();
  for (const [code, kind] of kinds) {
    if (/^2\d\d$/.test(code)) ok.add(code);
    else if (!("json" === kind && false)) errors.add(code);
  }
  // An empty `kinds` means no reply was observed at all (the handler delegates to a
  // service and returns whatever it gives); that reply is a success.
  if (!ok.size && !kinds.size) ok.add("200");
  const summary = firstCommentLine(src.split("\n"), line);

  facts.set(key, {
    path: full, method, file: relFile, line,
    summary: summary.replace(/\s+/g, " ").trim().slice(0, 200),
    validators, guards, ok: [...ok].sort(), errors: [...errors].sort(), fields, contentType,
    kinds: Object.fromEntries(kinds), explicitTypes: Object.fromEntries(explicitTypes),
  });
}

function walkFile(file: string, mountPrefix: string, ident: string, depth: number) {
  if (depth > 6) return;
  const src = read(file);
  const m = new RegExp(`(?:^|\\n)(?:export )?const ${ident}\\s*(?::[^=\\n]+)?=\\s*new Hono\\(\\)`).exec(src);
  if (!m) {
    console.warn(`warn: no \`const ${ident} = new Hono()\` in ${relative(SRC, file)}`);
    return;
  }
  const rel = relative(SRC, file);
  for (const call of topLevelCalls(src.slice(m.index + m[0].length))) {
    if (call.name === "route") {
      const rm = /^\(\s*(["'`])([^"'`]*)\1\s*,\s*([A-Za-z_$][\w$]*)/.exec(call.args);
      if (!rm) continue;
      const target = resolveRouteFile(src, rm[3]!, file);
      if (target) walkFile(target, (mountPrefix + rm[2]!).replace(/\/{2,}/g, "/").replace(/\/$/, ""), rm[3]!, depth + 1);
      continue;
    }
    const onCall = call.name === "on" ? argList(call.args) : null;
    const onMethods = onCall ? methodsOf(onCall, src) : null;
    if (!onMethods && !METHODS.has(call.name)) continue;
    const pm = onCall ? PATH_AFTER_METHOD_LIST.exec(onCall) : /^\(\s*(["'`])((?:[^"'`\\]|\\.)*)\1/.exec(call.args);
    const idm = !pm && !onMethods && /^\(\s*([A-Za-z_$][\w$]*)\s*,/.exec(call.args);
    let p = pm ? (pm[2] ?? null) : null;
    if (p === null && idm) {
      const v = new RegExp(`\\b${idm[1]}\\s*=\\s*["'\`]([^"'\`]*)["'\`]`).exec(src);
      p = v ? (v[1] ?? null) : null;
    }
    if (p === null || !p.startsWith("/")) continue;
    for (const method of onMethods ?? [call.name.toUpperCase()])
      // `call.at` indexes the slice taken *after* the declaration, so the absolute
      // position — and therefore the comment line — includes its length.
      record(p, method, call.args, rel, src, m.index + m[0].length + call.at, mountPrefix);
  }
  recordStatements(src, rel, ident, mountPrefix);
}

/** Statements of the form `xRoutes.get("/path", …)`, which several modules use. */
function recordStatements(src: string, rel: string, ident: string, mountPrefix: string): void {
  // Indented as well: the OpenAPI routes are registered inside a helper function.
  for (const stmt of src.matchAll(new RegExp(`^[ \\t]*${ident}\\.(get|post|put|patch|delete)\\(`, "gm"))) {
    const args = balanced(src, stmt.index + stmt[0].length - 1);
    const pm = /^\(\s*(["'`])((?:[^"'`\\]|\\.)*)\1/.exec(args);
    if (!pm?.[2]?.startsWith("/")) continue;
    record(pm[2], stmt[1]!.toUpperCase(), args, rel, src, stmt.index, mountPrefix);
  }
}

function resolveRouteFile(fromSrc: string, ident: string, fromFile: string): string | null {
  const imp = new RegExp(`import\\s*(?:type\\s*)?\\{[^}]*\\b${ident}\\b[^}]*\\}\\s*from\\s*"([^"]+)"`).exec(fromSrc);
  if (imp) {
    const p = resolve(fromFile, "..", (imp[1] ?? "").replace(/\.js$/, ".ts"));
    if (readFileSyncExists(p)) return p;
  }
  const p = routeFileIndex.get(ident);
  return p ?? null;
}
function readFileSyncExists(p: string): boolean {
  try {
    readFileSync(p, "utf8");
    return true;
  } catch {
    return false;
  }
}

const routeFileIndex = new Map<string, string>();
{
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "tests") walk(p); continue; }
      if (!e.name.endsWith(".ts") || e.name.endsWith(".test.ts") || e.name.endsWith(".client.ts")) continue;
      const src = read(p);
      for (const m of src.matchAll(/export const (\w+)\s*(?::[^=\n]+)?=\s*new Hono\(\)/g))
        if (!routeFileIndex.has(m[1]!)) routeFileIndex.set(m[1]!, p);
    }
  };
  walk(join(SRC, "modules"));
  walk(join(SRC, "middleware"));
}

// The OpenAPI routes are installed by a helper (`registerOpenApiDocsRoutes(app)`)
// rather than `app.route()`, so their `app.get(…)` statements live in another file.
if (/^\s*registerOpenApiDocsRoutes\(app\);?$/m.test(appSrc)) {
  const docsFile = resolve(SRC, "openapi/routes.ts");
  if (readFileSyncExists(docsFile)) recordStatements(read(docsFile), "openapi/routes.ts", "app", "");
}

const imports: Record<string, string> = {};
for (const m of appSrc.matchAll(/import\s+(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))\s+from\s+"(\.[^"]+)"/g))
  for (const nm of (m[1] || m[2] || "").split(",").map((s) => s.trim().split(" as ").pop() ?? "")) if (nm) imports[nm] = m[3]!;
for (const { mount, ident } of routeGraph) {
  const file = imports[ident] ? resolve(SRC, imports[ident].replace(/\.js$/, ".ts")) : routeFileIndex.get(ident);
  if (file && readFileSyncExists(file)) walkFile(file, mount, ident, 0);
  else console.warn(`warn: mount ${ident} at ${mount} not followed`);
}

// ee/ mounts registerEnterprise() at runtime, so they are invisible to the
// app.ts walk above. Read the same mount table off ee/src/index.ts. Without
// this the live ee routes still enter the catalog (they come from the live
// route table) but lose their source facts — the 1:1 check passes while the
// status-code check silently loses e.g. DELETE /scim/v2/Users/:id → 204.
const eeRoot = resolve(API_ROOT, "../../ee");
const eeIndex = join(eeRoot, "src", "index.ts");
if (readFileSyncExists(eeIndex)) {
  const eeSrc = read(eeIndex);
  const eeImports: Record<string, string> = {};
  for (const m of eeSrc.matchAll(/import\s+(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))\s+from\s+"(\.[^"]+)"/g))
    for (const nm of (m[1] || m[2] || "").split(",").map((s) => s.trim().split(" as ").pop() ?? "")) if (nm) eeImports[nm] = m[3]!;
  const eeBodyStart = eeSrc.indexOf("{", eeSrc.indexOf("export async function registerEnterprise")) + 1;
  for (const call of topLevelCalls(eeSrc.slice(eeBodyStart))) {
    if (call.name !== "route") continue;
    const m = /^\(\s*"([^"]*)"\s*,\s*([A-Za-z_$][\w$]*)/.exec(call.args);
    if (!m) continue;
    const resolved = eeImports[m[2]!] ? resolve(eeIndex, "..", eeImports[m[2]!]!.replace(/\.js$/, ".ts")) : routeFileIndex.get(m[2]!);
    if (resolved && readFileSyncExists(resolved)) walkFile(resolved, m[1]!, m[2]!, 0);
    else console.warn(`warn: ee mount ${m[2]} at ${m[1]} not followed`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Merge: every live operation gets a catalog entry.
// ─────────────────────────────────────────────────────────────────────────────
const TAGS: [string, string][] = [
  ["/health", "Health"],
  ["/api/auth", "Authentication"],
  ["/api/v1/public", "Public status"],
  ["/api/v1/ping", "Health probes"],
  ["/api/v1/webhooks", "Webhooks"],
  ["/api/v1/events", "Webhooks"],
  ["/api/v1/agent", "Agent"],
  ["/api/v1/alerts", "Alerting"],
  ["/api/v1/alert-channels", "Alerting"],
  ["/api/v1/alert-events", "Alerting"],
  ["/api/v1/escalation", "Alerting"],
  ["/api/v1/audit", "Audit"],
  ["/api/v1/api-keys", "Access control"],
  ["/api/v1/access-", "Access control"],
  ["/api/v1/users", "Users"],
  ["/api/v1/me", "Users"],
  ["/api/v1/auth-admin", "Enterprise"],
  ["/api/v1/idps", "Enterprise"],
  ["/api/v1/scim", "Enterprise"],
  ["/api/v1/passkeys", "Enterprise"],
  ["/api/v1/vault", "Secrets"],
  ["/api/v1/ssh", "SSH"],
  ["/api/v1/bmc", "Secrets"],
  ["/api/v1/ssl", "TLS"],
  ["/api/v1/servers", "Servers"],
  ["/api/v1/services", "Services"],
  ["/api/v1/racks", "Racks"],
  ["/api/v1/tags", "Organisation"],
  ["/api/v1/views", "Organisation"],
  ["/api/v1/lookups", "Organisation"],
  ["/api/v1/health", "Monitoring"],
  ["/api/v1/heartbeats", "Monitoring"],
  ["/api/v1/cron", "Automation"],
  ["/api/v1/systemd", "Automation"],
  ["/api/v1/runbook", "Automation"],
  ["/api/v1/prometheus", "Metrics"],
  ["/scim/v2", "Enterprise"],
  ["/llms", "Documentation"],
  ["/api/openapi.json", "Documentation"],
  ["/api/docs", "Documentation"],
  ["/api/v1/bulk", "Automation"],
  ["/api/v1/iaac", "Automation"],
  ["/api/v1/mcp", "MCP"],
  ["/api/v1/metrics-export", "Metrics"],
  ["/api/v1/otel", "Metrics"],
  ["/api/v1/status-history", "Metrics"],
  ["/api/v1/gpu", "GPU"],
  ["/api/v1/cloud", "Cloud"],
  ["/api/v1/netbox", "Cloud"],
  ["/api/v1/containers", "Containers"],
  ["/api/v1/drift", "Compliance"],
  ["/api/v1/compliance", "Compliance"],
  ["/api/v1/patches", "Patching"],
  ["/api/v1/forecasts", "Analytics"],
  ["/api/v1/reports", "Analytics"],
  ["/api/v1/discovery", "Discovery"],
  ["/api/v1/maintenance", "Maintenance"],
  ["/api/v1/status-pages", "Status pages"],
  ["/api/v1/tenants", "Tenants"],
  ["/api/v1/files", "Files"],
  ["/api/v1/browse", "Files"],
  ["/api/v1/file-transfer", "Files"],
  ["/api/v1/object-store", "Files"],
  ["/api/v1/versioning", "Versioning"],
  ["/api/v1/import", "Import and export"],
  ["/api/v1/checkout", "Licensing"],
  ["/api/v1/license", "Licensing"],
];
function tagOf(p: string): string {
  let best: [number, string] | null = null;
  for (const [pre, tag] of TAGS) if (p.startsWith(pre) && (!best || pre.length > best[0])) best = [pre.length, tag];
  return best ? best[1] : "Miscellaneous";
}

/**
 * How an operation authenticates, taken from `createApp()`'s middleware order.
 * `apiKeyAuth` is mounted at `/api/v1/*` *after* the public mounts, so anything
 * registered before it is reachable unauthenticated; that is documented rather
 * than papered over.
 */
function securityOf(key: string, fact: Fact | undefined): string[] {
  const path = key.slice(key.indexOf(" ") + 1);
  if (path === "/health" || path.startsWith("/health/")) return [];
  if (path.startsWith("/api/v1/public/")) return [];
  if (path.startsWith("/api/v1/status-history")) return [];
  if (path.startsWith("/api/v1/ping/")) return [];
  if (path.startsWith("/api/v1/webhooks/") || path.startsWith("/api/v1/events/ingest")) return [];
  if (path.startsWith("/api/v1/agent/stream/")) return [];
  if (path === "/api/auth/*" || path.startsWith("/api/auth/")) return [];
  // This document and its viewer are mounted before `apiKeyAuth`, so they are
  // reachable without a credential; the generator must say so rather than inherit
  // the `/api/v1/*` default.
  if (path === "/api/openapi.json" || path === "/api/docs") return [];
  if (path.startsWith("/api/v1/scim/")) return ["bearerAuth", "cookieAuth"];
  if (path.startsWith("/api/v1/mcp")) return ["bearerAuth", "cookieAuth"];
  if (fact?.guards.includes("requireSession")) return ["cookieAuth", "bearerAuth"];
  return ["bearerAuth", "cookieAuth"];
}

interface Entry {
  method: string;
  path: string;
  tag: string;
  summary: string;
  security: string[];
  req?: Record<string, string>;
  ok: string[];
  errors: string[];
  fields?: string[];
  contentType?: string;
  /** Response kind per status code: json | text | html | binary | redirect | empty. */
  kinds?: Record<string, string>;
  /** `Content-Type` the handler sets explicitly, per status code. */
  types?: Record<string, string>;
  guards?: string[];
  /** Regex the router applies to each path parameter, for `pattern` in the docs. */
  constraints?: Record<string, string>;
}
const pkgVersion = JSON.parse(readFileSync(join(API_ROOT, "package.json"), "utf8")).version as string;

const entries: Entry[] = [];
const undocumented: string[] = [];
for (const [key, route] of live) {
  const fact = facts.get(key);
  if (!fact) undocumented.push(key);
  entries.push({
    method: route.method.toLowerCase(),
    path: route.path,
    tag: tagOf(route.path),
    summary: fact?.summary || "",
    security: securityOf(key, fact),
    req: fact && Object.keys(fact.validators).length ? fact.validators : undefined,
    // An empty list means the handler's only replies are redirects/errors (405-only
    // or 302-only endpoints); that is documented as such instead of inventing a 200.
    ok: fact ? fact.ok : ["200"],
    errors: fact?.errors ?? [],
    fields: fact?.fields.length ? fact.fields : undefined,
    contentType: fact && fact.contentType !== "application/json" ? fact.contentType : undefined,
    kinds: fact && Object.keys(fact.kinds).some((k) => fact.kinds[k] !== "json") ? fact.kinds : undefined,
    types: fact && Object.keys(fact.explicitTypes).length ? fact.explicitTypes : undefined,
    guards: fact?.guards.length ? fact.guards : undefined,
    constraints: route.constraints,
  });
}
entries.sort((a, b) => (a.tag === b.tag ? a.path.localeCompare(b.path) || a.method.localeCompare(b.method) : a.tag.localeCompare(b.tag)));

// ─────────────────────────────────────────────────────────────────────────────
// 4. Emit.
// ─────────────────────────────────────────────────────────────────────────────
const header = `/* eslint-disable */\n// GENERATED by scripts/generate-openapi.ts — do not edit by hand.\n// pnpm --filter @inv/api openapi:generate\n`;
const catalogTs =
  `${header}\nimport type { CatalogEntry } from "./types.js";\n\n` +
  `/** Mirrors \`package.json\` so \`/api/openapi.json\` and the app agree. */\nexport const API_VERSION = ${JSON.stringify(pkgVersion)};\n\n` +
  `/** One entry per operation the router answers, in \`createApp()\`'s own words. */\n` +
  `export const CATALOG: CatalogEntry[] = [\n` +
  entries
    .map((e) =>
      `  ${JSON.stringify(e)}${""},`.replace(/"security":\[\]/g, '"security":[]'),
    )
    .join("\n") +
  `\n];\n`;

const snapshotTs =
  `${header}\n/**\n * JSON Schema (draft 2020-12) for every zod contract the routes validate with.\n * Frozen here so \`build.ts\` never touches zod at request time.\n */\n` +
  `export const SCHEMA_SNAPSHOT: Record<string, unknown> = ` +
  JSON.stringify(Object.fromEntries([...schemaJson.entries()].sort(([a], [b]) => a.localeCompare(b))), null, 1) +
  `;\n`;

writeFileSync(join(OUT_DIR, "catalog.generated.ts"), catalogTs);
writeFileSync(join(OUT_DIR, "schema-snapshot.generated.ts"), snapshotTs);

const unsupported = [...new Set(schemaErrors.map((e) => e.split(":")[0]))];
console.log(`routes: ${live.size} live, ${facts.size} documented (${undocumented.length} without a parsed source fact)`);
console.log(`schemas: ${schemaJson.size} frozen, ${unsupported.length} names unsupported`);
if (undocumented.length) console.log("no source fact:\n  " + undocumented.join("\n  "));
if (unsupported.length) console.log("unsupported:", unsupported.slice(0, 12).join(" | "));
