/**
 * Contract tests for the OpenAPI surface: `GET /api/openapi.json` and `GET /api/docs`.
 *
 * Both endpoints are deliberately unauthenticated, so these requests carry no
 * credentials on purpose: anything secret-shaped that leaked into the document
 * would be visible here, and the last test in the file asserts exactly that.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { OpenAPIV3_1 } from "openapi-types";
import { describe, expect, it } from "vitest";

import { createApp } from "../app.js";
import { API_VERSION, CATALOG } from "../openapi/catalog.generated.js";
import { SCHEMA_SNAPSHOT } from "../openapi/schema-snapshot.generated.js";

const app = await createApp();

type Doc = OpenAPIV3_1.Document & Record<string, never>;
type PathsMap = Record<string, Record<string, OpenAPIV3_1.OperationObject>>;

const HTTP_METHODS = new Set(["get", "put", "post", "patch", "delete"]);

async function fetchDocument(): Promise<{ doc: Doc; text: string }> {
  const res = await app.request("/api/openapi.json");
  expect(res.status).toBe(200);
  const text = await res.text();
  return { doc: JSON.parse(text) as Doc, text };
}

function pathsOf(doc: Doc): PathsMap {
  return doc.paths as unknown as PathsMap;
}

/** `{METHOD} {canonical-path}` for every handler the router actually answers. */
function liveOperations(): Set<string> {
  const out = new Set<string>();
  for (const route of app.routes) {
    if (route.method === "ALL" || route.method === "HEAD") continue;
    out.add(`${route.method} ${canonicalise(route.path)}`);
  }
  return out;
}

/**
 * Mirrors the generator's normalisation: `*` tails and trailing slashes go, and
 * Hono's `:name{regex}` parameters become the OpenAPI `{name}` form. The depth
 * aware scan matters because real constraints nest braces (`:t{[a-z]{22,64}}`).
 */
function canonicalise(routePath: string): string {
  let out = "";
  for (let i = 0; i < routePath.length; i += 1) {
    const char = routePath[i];
    if (char !== ":") {
      out += char;
      continue;
    }
    let j = i + 1;
    while (j < routePath.length && /[A-Za-z0-9_]/.test(routePath[j] ?? "")) j += 1;
    out += `{${routePath.slice(i + 1, j)}}`;
    if (routePath[j] === "{") {
      let depth = 0;
      let k = j;
      while (k < routePath.length) {
        const c = routePath[k];
        if (c === "{") depth += 1;
        else if (c === "}") {
          depth -= 1;
          if (depth === 0) {
            k += 1;
            break;
          }
        }
        k += 1;
      }
      i = k - 1;
    } else {
      i = j - 1;
    }
  }
  // Trailing slashes are cosmetic; the one `/*` catch-all the router really
  // exposes (`/api/auth/*`) stays as the spec writes it.
  return out.replace(/\/+$/, "");
}

function specOperations(doc: Doc): Set<string> {
  const out = new Set<string>();
  for (const [path, item] of Object.entries(pathsOf(doc))) {
    for (const method of Object.keys(item)) {
      if (HTTP_METHODS.has(method)) out.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return out;
}

describe("GET /api/openapi.json", () => {
  it("is reachable without credentials and parses", async () => {
    const { doc } = await fetchDocument();
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe(API_VERSION);
    expect(doc.info.title).toContain("RackMap");
  });

  it("keeps the generated catalog 1:1 with the live route table", () => {
    const live = liveOperations();
    expect(live.size).toBeGreaterThan(400);
    // The generator refuses to ship when this drifts; this test keeps it honest.
    expect(CATALOG.length).toBe(live.size);
  });

  it("covers the complete route surface in the served document", async () => {
    const { doc } = await fetchDocument();
    const spec = specOperations(doc);
    const live = [...liveOperations()];
    const missing = live.filter((op) => !spec.has(op));
    expect(missing, `undocumented live operations: ${missing.join(", ")}`).toEqual([]);
    expect(spec.size).toBe(live.length);
  });

  it("covers more than 80% of the route groups mounted in app.ts", async () => {
    const { doc } = await fetchDocument();
    const paths = Object.keys(pathsOf(doc));

    // The root `app.route("<prefix>", ...)` calls are the authoritative list of
    // route groups. `/api/internal` is excluded: it is not part of the public API.
    const appSource = readFileSync(fileURLToPath(new URL("../app.ts", import.meta.url)), "utf8");
    const mounted = [
      ...new Set(
        [...appSource.matchAll(/\.route\(\s*"([^"]+)"/g)]
          .map((m) => m[1] ?? "")
          .filter((p) => p.startsWith("/") && !p.startsWith("/api/internal")),
      ),
    ];
    expect(mounted.length).toBeGreaterThan(30);

    const absent = mounted.filter(
      (prefix) =>
        !paths.some((p) => p === prefix || p.startsWith(`${prefix}/`) || p === `${prefix}.json`),
    );
    const covered = (mounted.length - absent.length) / mounted.length;
    expect(covered, `missing groups: ${absent.join(", ")}`).toBeGreaterThan(0.8);
  });

  it("declares exactly the security schemes the API enforces", async () => {
    const { doc } = await fetchDocument();
    const components = doc.components as OpenAPIV3_1.ComponentsObject;
    expect(Object.keys(components.securitySchemes ?? {}).sort()).toEqual(["bearerAuth", "cookieAuth"]);

    const schemes = components.securitySchemes as Record<string, Record<string, unknown>>;
    expect(schemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
    expect(schemes.cookieAuth).toMatchObject({
      type: "apiKey",
      in: "cookie",
      name: "better-auth.session_token",
    });
    // No blanket requirement: public routes carry `security: []`, so a global
    // default would be wrong.
    expect((doc as unknown as Record<string, unknown>).security).toBeUndefined();

    const paths = pathsOf(doc);
    expect(paths["/api/v1/servers"]?.get?.security).toEqual(
      expect.arrayContaining([{ bearerAuth: [] }, { cookieAuth: [] }]),
    );
    expect(paths["/health/live"]?.get?.security).toEqual([]);
    expect(paths["/api/v1/public/config"]?.get?.security).toEqual([]);
    expect(paths["/api/openapi.json"]?.get?.security).toEqual([]);
    expect(paths["/api/docs"]?.get?.security).toEqual([]);
    expect(paths["/api/v1/mcp"]?.post?.security).toEqual(expect.arrayContaining([{ bearerAuth: [] }]));
  });

  it("uses the status codes representative endpoints actually return", async () => {
    const { doc } = await fetchDocument();
    const paths = pathsOf(doc);
    const codes = (p: string, m: keyof PathsMap[string]) =>
      Object.keys(paths[p]?.[m]?.responses ?? {}).sort();

    // Open endpoints answer with their own codes only - no fabricated 401s.
    expect(codes("/health/live", "get")).toEqual(["200"]);
    expect(codes("/health/ready", "get")).toEqual(["200", "503"]);
    expect(codes("/api/openapi.json", "get")).toEqual(["200"]);

    // Authenticated endpoints answer 401/403 through the API-key middleware.
    expect(codes("/api/v1/servers", "get")).toEqual(expect.arrayContaining(["200", "401", "403"]));
    expect(codes("/api/v1/servers", "post")).toEqual(expect.arrayContaining(["201", "400", "401"]));

    expect(codes("/api/v1/servers/{id}", "get")).toEqual(expect.arrayContaining(["200", "404"]));
    expect(codes("/api/v1/files/r/{ident}/download", "get")).toEqual(
      expect.arrayContaining(["200", "206", "404"]),
    );
    expect(codes("/api/v1/netbox/{id}/sync", "post")).toEqual(expect.arrayContaining(["202", "409"]));
    expect(codes("/scim/v2/Users/{id}", "delete")).toEqual(expect.arrayContaining(["200", "204", "404"]));
    expect(codes("/api/v1/mcp", "post")).toContain("429");
  });

  it("is a structurally valid 3.1 document", async () => {
    const { doc } = await fetchDocument();
    const paths = doc.paths as unknown as Record<string, Record<string, OpenAPIV3_1.OperationObject>>;
    const operationIds: string[] = [];
    let checked = 0;

    for (const [path, item] of Object.entries(paths)) {
      expect(path.startsWith("/"), path).toBe(true);
      for (const [method, operation] of Object.entries(item)) {
        if (!HTTP_METHODS.has(method)) continue;
        checked += 1;
        const op = operation;
        expect(op.operationId, `${method} ${path} lacks operationId`).toBeTruthy();
        operationIds.push(String(op.operationId));
        expect(Object.keys(op.responses ?? {}).length, `${method} ${path} has no responses`).toBeGreaterThan(0);

        for (const param of (op.parameters ?? []) as OpenAPIV3_1.ParameterObject[]) {
          expect(param.name && param.in, `${method} ${path} has a malformed parameter`).toBeTruthy();
          if (param.in === "path") {
            expect(param.required, `path parameter ${param.name} in ${method} ${path}`).toBe(true);
            expect(path.includes(`{${param.name}}`), `${path} does not declare {${param.name}}`).toBe(true);
          }
        }

        const refs = JSON.stringify(op);
        for (const ref of [...refs.matchAll(/#\/components\/[A-Za-z0-9_./-]+/g)].map((m) => m[0])) {
          expect(resolveRef(doc, ref), `unresolvable ${ref} in ${method} ${path}`).toBeDefined();
        }
      }
    }
    expect(checked).toBeGreaterThan(400);
    expect(new Set(operationIds).size, "operationIds must be unique").toBe(operationIds.length);

    // Parameters may not use `nullable` (3.0 syntax); 3.1 requires type arrays.
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain('"nullable"');

    // Every frozen schema made it into the snapshot without leftover $refs.
    for (const [key, schema] of Object.entries(SCHEMA_SNAPSHOT)) {
      const flat = JSON.stringify(schema);
      expect(flat.includes("$ref"), `snapshot schema ${key} is not fully inlined`).toBe(false);
    }
  });

  it("documents the error envelope shared by every failure", async () => {
    const { doc } = await fetchDocument();
    const components = doc.components as OpenAPIV3_1.ComponentsObject;
    const schemas = components.schemas as Record<string, Record<string, unknown>>;
    expect(schemas.ErrorEnvelope).toBeTruthy();
    const responses = components.responses as Record<string, OpenAPIV3_1.ResponseObject>;
    for (const name of ["BadRequest", "Unauthorized", "Forbidden", "NotFound", "Conflict", "TooManyRequests"]) {
      expect(responses[name]?.description, name).toBeTruthy();
      expect(responses[name]?.content?.["application/json"], name).toBeTruthy();
    }
    const forbidden = resolveRef(doc, "#/components/responses/Forbidden") as OpenAPIV3_1.ResponseObject;
    expect(JSON.stringify(forbidden)).toContain("ErrorEnvelope");
  });

  it("does not leak secret-shaped strings", async () => {
    const { text } = await fetchDocument();
    expect(text).not.toMatch(/rm_live_[A-Za-z0-9]{8,}/);
    expect(text).not.toMatch(/sk_[A-Za-z0-9]{20,}/);
    expect(text).not.toMatch(/(?:mcp|scim)_[A-Za-z0-9]{20,}/);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/); // JWT-shaped
    expect(text).not.toMatch(/postgres(?:ql)?:\/\/[^\s"']+/);
    expect(text).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
    expect(text).not.toContain("openapi-generation-secret");
  });
});

describe("GET /api/docs", () => {
  async function docsResponse() {
    const res = await app.request("/api/docs");
    expect(res.status).toBe(200);
    return { res, html: await res.text() };
  }

  it("serves a self-contained HTML page", async () => {
    const { res, html } = await docsResponse();
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html.toLowerCase()).toContain("<!doctype html");
    expect(html).toContain("RackMap API");
    expect(html).toContain("/api/openapi.json"); // the page fetches the document same-origin
    expect(html).toContain("<style");
    expect(html).toContain("<script");
  });

  it("references no CDN: zero absolute http(s) URLs", async () => {
    const { html } = await docsResponse();
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/@import/i);
  });

  it("sends defensive security headers", async () => {
    const { res } = await docsResponse();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toMatch(/https?:?\/\//);
  });

  it("is mounted before the auth middleware", async () => {
    // No cookie, no Authorization header: the API-key middleware must not get a
    // chance to answer 401 for either documentation route.
    const spec = await app.request("/api/openapi.json");
    const docs = await app.request("/api/docs");
    expect(spec.status).toBe(200);
    expect(docs.status).toBe(200);
  });
});

/** Walks a `#/components/...` pointer through the document. */
function resolveRef(doc: Doc, ref: string): unknown {
  let node: unknown = doc;
  for (const part of ref.replace(/^#\//, "").split("/")) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}
