/**
 * `GET /api/openapi.json` and `GET /api/docs`.
 *
 * Both are unauthenticated by design: `createApp()` mounts them before
 * `app.use("/api/v1/*", apiKeyAuth)`, so neither a session nor an API key is
 * needed. That is safe because the document is assembled from route metadata and
 * request schemas — no values from the database ever reach it — and the test suite
 * asserts the served JSON contains no secret-shaped strings.
 *
 * The browser page is hand-written rather than a vendored Swagger-UI/Scalar bundle:
 * the repo ships no static-asset pipeline for the API (`SERVE_STATIC_DIR` points at
 * a deployment directory that the build does not populate), so a page that fetched
 * a bundled JS file would break in exactly the deployments that matter. Everything
 * it needs is inline — no CDN, no font, no analytics, no second request beyond the
 * spec itself, which it fetches from this same origin.
 */
import { Hono } from "hono";
import { env } from "../env.js";
import { buildOpenApiDocument } from "./build.js";

/** Built once per process: the catalog is generated at build time, never per-request. */
let cached: Record<string, unknown> | null = null;

export function openApiDocument(): Record<string, unknown> {
  cached ??= buildOpenApiDocument({ publicBaseUrl: env.PUBLIC_BASE_URL });
  return cached;
}

/** Test seam: a changed catalog should rebuild the document. */
export function resetOpenApiCache(): void {
  cached = null;
}

/** Kept as a literal in the route calls below so the generator can read it. */
const SPEC_PATH = "/api/openapi.json";

/** Escape for values interpolated into the page's HTML. */
function esc(s: unknown): string {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Self-contained HTML: inline CSS, inline JS, one `fetch()` to `SPEC_PATH`.
 * `escape`-ed content only; the spec is JSON, so nothing in it can inject markup
 * into this document.
 */
export function docsHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>RackMap API</title>
<style>
  :root { color-scheme: light dark; --fg: #1c1e21; --mut: #5b6169; --bd: #d6d9de; --bg: #fff; --alt: #f6f7f9; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6e8ea; --mut: #9aa1aa; --bd: #3a3f46; --bg: #16181b; --alt: #1e2126; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
  header { padding: 18px 22px; border-bottom: 1px solid var(--bd); display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  header h1 { font-size: 18px; margin: 0; }
  header .ver { color: var(--mut); font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
  header a { color: inherit; margin-left: auto; font-size: 13px; }
  main { display: grid; grid-template-columns: minmax(200px, 290px) 1fr; gap: 0; }
  nav { border-right: 1px solid var(--bd); padding: 14px 10px; max-height: calc(100vh - 62px); overflow: auto; position: sticky; top: 0; }
  nav a { display: block; color: var(--mut); text-decoration: none; padding: 3px 8px; border-radius: 6px; font-size: 13px; }
  nav a:hover { background: var(--alt); color: var(--fg); }
  #doc { padding: 16px 22px 80px; min-width: 0; }
  p.lead { max-width: 78ch; color: var(--mut); white-space: pre-wrap; }
  h2 { font-size: 16px; margin: 26px 0 10px; padding-top: 18px; border-top: 1px solid var(--bd); }
  h2 .n { color: var(--mut); font-weight: 400; }
  .op { border: 1px solid var(--bd); border-radius: 8px; margin: 0 0 10px; background: var(--alt); }
  .op > summary { cursor: pointer; padding: 9px 12px; display: flex; gap: 10px; align-items: baseline; font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
  .op > summary .s { color: var(--fg); font-family: inherit; }
  .op[open] > summary { border-bottom: 1px solid var(--bd); }
  .op .body { padding: 10px 12px; font-size: 13.5px; }
  .m { font-weight: 700; min-width: 62px; text-transform: uppercase; }
  .get .m { color: #1d70b8; } .post .m { color: #2f8f3e; } .put .m { color: #a06a11; }
  .patch .m { color: #7a5cd0; } .delete .m { color: #c0392b; }
  .sec { color: var(--mut); font: 12px system-ui, sans-serif; margin-left: auto; white-space: nowrap; }
  .op section { margin: 12px 0 0; }
  .op section > h4 { margin: 0 0 5px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--mut); }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 4px 8px 4px 0; vertical-align: top; border-bottom: 1px solid var(--bd); }
  th { color: var(--mut); font-weight: 600; font-size: 12px; }
  code, pre { font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; }
  pre { background: var(--bg); border: 1px solid var(--bd); border-radius: 6px; padding: 9px; overflow: auto; max-height: 340px; margin: 4px 0 0; }
  .tag-req { color: #c0392b; font-size: 11px; }
  .empty { color: var(--mut); padding: 40px 0; }
  @media (max-width: 780px) { main { grid-template-columns: 1fr; } nav { position: static; max-height: none; border-right: 0; border-bottom: 1px solid var(--bd); } }
</style>
</head>
<body>
<header>
  <h1>RackMap API</h1>
  <span class="ver" id="ver"></span>
  <a href="${SPEC_PATH}">openapi.json</a>
</header>
<main>
  <nav id="nav" aria-label="Tags"></nav>
  <div id="doc"><p class="empty">Loading ${SPEC_PATH}…</p></div>
</main>
<script>
(function () {
  var METHODS = ["get", "post", "put", "patch", "delete"];
  var doc = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** Inlined JSON Schema: shallow, so a viewer is useful without a network hop. */
  function schemaLine(s) {
    if (!s || typeof s !== "object") return "";
    if (s.$ref) return schemaLine(scheme(s.$ref.slice(s.$ref.lastIndexOf("/") + 1)));
    if (s.allOf) return "(all of) " + s.allOf.map(schemaLine).join(" & ");
    if (s.anyOf) return "(" + s.anyOf.map(schemaLine).join(" | ") + ")";
    if (s.oneOf) return "(" + s.oneOf.map(schemaLine).join(" xor ") + ")";
    var t = Array.isArray(s.type) ? s.type.join("|") : (s.type || (s.properties ? "object" : ""));
    if (t === "array") return schemaLine(s.items) + "[]";
    var bits = [t || "any"];
    if (s.format) bits.push(s.format);
    if (s.enum) bits.push(s.enum.map(function (v) { return JSON.stringify(v); }).join("|"));
    if (s.pattern) bits.push("/" + s.pattern + "/");
    if (s.minimum != null) bits.push(">=" + s.minimum);
    if (s.maximum != null) bits.push("<=" + s.maximum);
    if (s.minLength != null) bits.push("len>=" + s.minLength);
    if (s.maxLength != null) bits.push("len<=" + s.maxLength);
    if (s.nullable) bits.push("nullable");
    return bits.join(" ");
  }

  function scheme(name) {
    return ((doc.components || {}).schemas || {})[name] || {};
  }

  function rows(table, title, list, headRow) {
    if (!list.length) return;
    var sec = el("section");
    sec.appendChild(el("h4", null, title));
    var t = el("table");
    var hr = document.createElement("tr");
    (headRow || ["name", "in", "required", "schema"]).forEach(function (h) { hr.appendChild(el("th", null, h)); });
    t.appendChild(hr);
    list.forEach(function (cols) {
      var tr = document.createElement("tr");
      cols.forEach(function (c) {
        var td = document.createElement("td");
        if (c && c.__code) td.appendChild(el("code", null, c.v));
        else if (c && c.__html) td.appendChild(c.__html);
        else td.textContent = c == null ? "" : String(c);
        tr.appendChild(td);
      });
      t.appendChild(tr);
    });
    sec.appendChild(t);
    table.appendChild(sec);
  }

  function operation(method, path, op) {
    var d = el("details", "op " + method);
    var s = document.createElement("summary");
    s.appendChild(el("span", "m", method));
    s.appendChild(el("span", "s", path));
    var sec = (op.security || []).length
      ? (op.security || []).map(function (x) { return Object.keys(x)[0]; }).join(" or ")
      : "public";
    s.appendChild(el("span", "sec", op.summary || sec));
    d.appendChild(s);

    var body = el("div", "body");
    if (op.summary) {
      var p = el("p");
      p.textContent = op.summary;
      body.appendChild(p);
    }

    rows(body, "Parameters", (op.parameters || []).map(function (p) {
      return [{ __code: true, v: p.name }, p.in, p.required ? "required" : "", schemaLine(p.schema)];
    }), ["name", "in", "", "type"]);

    var rb = op.requestBody;
    if (rb) {
      var media = Object.keys(rb.content || {})[0] || "application/json";
      rows(body, "Request body (" + media + ")", [[{ __code: true, v: "schema" }, schemaLine(rb.content[media].schema)]], ["", "type"]);
      body.appendChild(el("pre", null, JSON.stringify(rb.content[media].schema, null, 1)));
    }

    var codes = Object.keys(op.responses || {}).sort();
    var sec2 = el("section");
    sec2.appendChild(el("h4", null, "Responses"));
    var t = el("table");
    var hr = document.createElement("tr");
    ["status", "description", "shape"].forEach(function (h) { hr.appendChild(el("th", null, h)); });
    t.appendChild(hr);
    codes.forEach(function (code) {
      var r = op.responses[code];
      if (r && r.$ref) r = (doc.components.responses || {})[r.$ref.slice(r.$ref.lastIndexOf("/") + 1)] || {};
      var tr = document.createElement("tr");
      tr.appendChild(el("td", null, code));
      tr.appendChild(el("td", null, r.description || ""));
      var content = r.content || {};
      var m = Object.keys(content)[0];
      tr.appendChild(el("td", null, m ? m + " " + schemaLine(content[m].schema) : "no body"));
      t.appendChild(tr);
    });
    sec2.appendChild(t);
    body.appendChild(sec2);
    d.appendChild(body);
    return d;
  }

  function render() {
    var info = doc.info || {};
    document.getElementById("ver").textContent = "v" + (info.version || "") + " · OpenAPI " + doc.openapi;
    document.title = info.title || "API";
    var byTag = {};
    Object.keys(doc.paths).forEach(function (path) {
      Object.keys(doc.paths[path]).forEach(function (method) {
        if (METHODS.indexOf(method) < 0) return;
        var op = doc.paths[path][method];
        var tag = (op.tags || ["Other"])[0];
        (byTag[tag] = byTag[tag] || []).push([method, path, op]);
      });
    });
    var nav = document.getElementById("nav");
    var docEl = document.getElementById("doc");
    docEl.textContent = "";
    if (info.description) docEl.appendChild(el("p", "lead", info.description));
    Object.keys(byTag).sort().forEach(function (tag) {
      var id = "tag-" + tag.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase();
      var a = el("a", null, tag + " (" + byTag[tag].length + ")");
      a.href = "#" + id;
      nav.appendChild(a);
      docEl.appendChild(el("h2", null, tag));
      docEl.lastChild.id = id;
      byTag[tag].sort(function (a, b) { return a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]); })
        .forEach(function (x) { docEl.appendChild(operation(x[0], x[1], x[2])); });
    });
  }

  fetch(${JSON.stringify(SPEC_PATH)}, { headers: { Accept: "application/json" } })
    .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .then(function (json) { doc = json; render(); })
    .catch(function (e) {
      document.getElementById("doc").textContent = "Could not load the spec: " + e.message;
    });
})();
</script>
</body>
</html>
`;
}

/**
 * Registers `GET /api/openapi.json` and `GET /api/docs`. Call this from
 * `createApp()` before the `/api/v1/*` authentication middleware so the docs stay
 * reachable without credentials.
 */
export function registerOpenApiDocsRoutes(app: Hono): void {
  app.get("/api/openapi.json", (c) => c.json(openApiDocument()));
  app.get("/api/docs", (c) =>
    c.html(docsHtml(), 200, {
      // The page is static and contains nothing instance-specific, so a shared
      // cache is safe; revalidate keeps it from going stale across upgrades.
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer",
    }),
  );
}
