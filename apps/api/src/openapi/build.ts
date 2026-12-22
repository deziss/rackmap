/**
 * Turns the generated catalog + schema snapshot into an OpenAPI 3.1 document.
 *
 * Everything here is derived from recorded facts, so the document cannot claim a
 * route exists that the router does not answer, nor a status code a handler never
 * returns. Where the source did not make a body type knowable (most handlers return
 * the result of a service call), the response is documented as an object with the
 * keys observed in the source rather than invented — `x-response-keys` is an
 * extension, so it never contradicts the schema.
 */
import { CATALOG, API_VERSION } from "./catalog.generated.js";
import { SCHEMA_SNAPSHOT } from "./schema-snapshot.generated.js";
import type { CatalogEntry, RequestSchemaRefs, SecuritySchemeName } from "./types.js";

/** `src/lib/errors.ts` renders every failure this way. */
const ERROR_ENVELOPE = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string", description: "Stable machine code, e.g. `NOT_FOUND` or `VALIDATION_ERROR`." },
        message: { type: "string" },
        details: { description: "Present for validation failures: per-field messages." },
      },
      required: ["code", "message"],
    },
  },
  required: ["error"],
} as const;

/** Named responses, so 488 operations do not repeat the envelope 488 times. */
const RESPONSE_COMPONENTS: Record<string, { status: string; description: string }> = {
  BadRequest: { status: "400", description: "Invalid request; the body or query failed validation." },
  Unauthorized: { status: "401", description: "No valid session cookie and no valid bearer token." },
  Forbidden: { status: "403", description: "Authenticated, but not allowed (missing permission, licence flag or ownership)." },
  NotFound: { status: "404", description: "No such record, or it belongs to another tenant." },
  Conflict: { status: "409", description: "The request contradicts current state (duplicate, already resolved, revision mismatch)." },
  TooManyRequests: { status: "429", description: "Rate limit exceeded; honour `Retry-After`." },
  InternalError: { status: "500", description: "Unhandled server error." },
  ServiceUnavailable: { status: "503", description: "A dependency (database, agent, provider) is unavailable." },
};

/** Meanings for codes a handler returns that are not in `RESPONSE_COMPONENTS`. */
const OBSERVED_MEANING: Record<string, string> = {
  "302": "Redirect — the outcome is in the `Location` header.",
  "405": "This path exists but not for this method; the reply explains what to call instead.",
  "413": "Payload too large for the configured limit.",
  "415": "Unsupported media type.",
  "416": "Requested range is not satisfiable.",
  "422": "Accepted but semantically invalid.",
  "423": "Locked by another operation.",
  "502": "An upstream provider failed.",
};

/** Extra status codes that follow from the entry's own shape. */
function impliedResponses(entry: CatalogEntry): string[] {
  const out = new Set<string>(entry.errors);
  const validated = entry.req && Object.keys(entry.req).length > 0;
  if (validated) out.add("400");
  if (entry.security.length) {
    out.add("401");
    out.add("403");
  }
  if (entry.path.includes("{")) out.add("404");
  if (entry.guards?.some((g) => /limit/i.test(g))) out.add("429");
  return [...out].filter((c) => !entry.ok.includes(c)).sort();
}

const STATUS_MEANING: Record<string, string> = {
  "200": "Success.",
  "201": "Created.",
  "202": "Accepted; the work runs asynchronously.",
  "204": "Success with no body.",
};

function pascal(segment: string): string {
  return segment
    .replace(/[^A-Za-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");
}

/**
 * Deterministic, unique operation ids: `getApiV1ServersById`. They are derived (not
 * hand-assigned) so regeneration cannot drift or collide.
 */
function operationId(method: string, path: string): string {
  const parts = path
    .split("/")
    .filter(Boolean)
    .map((seg) => (seg.startsWith("{") ? `By${pascal(seg.slice(1, -1))}` : pascal(seg)));
  return method.toLowerCase() + parts.join("");
}

function schemaKeyFor(refs: RequestSchemaRefs, where: keyof RequestSchemaRefs): string | undefined {
  return where ? refs[where] : undefined;
}

/** Keys the generator produced for local (file-declared) schemas. */
const LOCAL_KEY = /^(modules|middleware)_/;

interface ObjectSchema {
  type?: string;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  [key: string]: unknown;
}

function asObject(schema: unknown): ObjectSchema | null {
  const s = schema as ObjectSchema;
  return s && (s.type === "object" || s.properties) ? s : null;
}

interface BuildOptions {
  /** `PUBLIC_BASE_URL`, when configured; the document is otherwise server-relative. */
  publicBaseUrl?: string;
  /** Catalog override, used by tests and by the generator's own self-check. */
  catalog?: CatalogEntry[];
}

/**
 * Builds the document. Pure and synchronous: callers cache the result, so a request
 * never walks the catalog.
 */
export function buildOpenApiDocument(options: BuildOptions = {}): Record<string, unknown> {
  const catalog = options.catalog ?? CATALOG;
  const schemas: Record<string, unknown> = {};
  const refFor = (key: string): Record<string, unknown> => {
    // Shared input schemas are worth naming; file-local ones (`modules_x_ts_param_…`)
    // would only add noise to `components`, so they go inline.
    if (LOCAL_KEY.test(key)) return (SCHEMA_SNAPSHOT[key] ?? {}) as Record<string, unknown>;
    if (!(key in schemas)) schemas[key] = SCHEMA_SNAPSHOT[key] ?? {};
    return { $ref: `#/components/schemas/${key}` };
  };

  const paths: Record<string, Record<string, unknown>> = {};
  const usedOperationIds = new Set<string>();
  for (const entry of catalog) {
    const item = (paths[entry.path] ??= {});
    const operation: Record<string, unknown> = {};
    const baseId = operationId(entry.method, entry.path);
    let id = baseId;
    for (let n = 2; usedOperationIds.has(id); n++) id = `${baseId}_${n}`;
    usedOperationIds.add(id);
    operation.operationId = id;
    operation.tags = [entry.tag];
    if (entry.summary) operation.summary = entry.summary;
    operation.security = entry.security.map((s: SecuritySchemeName) =>
      s === "bearerAuth" ? { bearerAuth: [] } : { cookieAuth: [] },
    );

    // ── parameters ────────────────────────────────────────────────────────────
    const params: Record<string, unknown>[] = [];
    const pathNames = [...entry.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
    const paramSchema = entry.req?.param ? asObject(SCHEMA_SNAPSHOT[entry.req.param]) : null;
    for (const name of pathNames) {
      const fromSchema = paramSchema?.properties?.[name];
      const pattern = entry.constraints?.[name];
      const schema: Record<string, unknown> = { ...(fromSchema ?? { type: "string" }) };
      if (pattern) {
        schema.pattern = pattern.startsWith("^") ? pattern : `^(?:${pattern})$`;
      }
      params.push({ name, in: "path", required: true, schema });
    }
    const querySchema = entry.req?.query ? asObject(SCHEMA_SNAPSHOT[entry.req.query]) : null;
    if (querySchema) {
      for (const [name, prop] of Object.entries(querySchema.properties ?? {})) {
        params.push({
          name,
          in: "query",
          required: (querySchema.required ?? []).includes(name),
          schema: prop,
        });
      }
    } else if (entry.req?.query) {
      params.push({ name: "query", in: "query", required: false, schema: refFor(entry.req.query), style: "form", explode: true });
    }
    if (params.length) operation.parameters = params;

    // ── request body ──────────────────────────────────────────────────────────
    const bodyKey = entry.req?.json ?? entry.req?.form;
    if (bodyKey) {
      const mediaType = entry.req?.form ? "application/x-www-form-urlencoded" : "application/json";
      operation.requestBody = {
        required: true,
        content: { [mediaType]: { schema: refFor(bodyKey) } },
      };
    } else if (/^\/api\/v1\/servers\/import$|^\/api\/v1\/services\/import$/.test(entry.path)) {
      operation.requestBody = {
        required: true,
        content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" } }, required: ["file"] } } },
      };
    }

    // ── responses ─────────────────────────────────────────────────────────────
    const responses: Record<string, unknown> = {};
    for (const code of entry.ok) {
      const kind = entry.kinds?.[code] ?? defaultKind(entry);
      const mediaType = entry.types?.[code];
      const description = describeSuccess(entry, code, kind);
      if (kind === "redirect") {
        responses[code] = { description, headers: { Location: { schema: { type: "string" }, description: "Where the browser lands next." } } };
      } else if (kind === "empty") {
        responses[code] = { description };
      } else if (kind === "text" || kind === "html") {
        responses[code] = {
          description,
          content: { [mediaType ?? (kind === "html" ? "text/html" : "text/plain")]: { schema: { type: "string" } } },
        };
      } else if (kind === "binary") {
        responses[code] = {
          description,
          content: {
            [mediaType ?? "application/octet-stream"]: { schema: { type: "string", format: "binary" } },
          },
        };
      } else {
        const schema: Record<string, unknown> = {
          type: "object",
          additionalProperties: true,
          ...(entry.fields?.length ? { properties: Object.fromEntries(entry.fields.map((k) => [k, {}])) } : {}),
        };
        responses[code] = {
          description,
          content: {
            "application/json": {
              schema,
              ...(entry.fields?.length ? { "x-rackmap-response-keys": entry.fields } : {}),
            },
          },
        };
      }
    }
    // Documented failures: first the codes the handler itself returns, then the ones
    // its shape implies (validation, auth, a missing `{id}`). Ones with no observed
    // body share a `#/components/responses` entry so 488 operations do not repeat the
    // error envelope 488 times.
    for (const code of impliedResponses(entry)) {
      const kind = entry.kinds?.[code];
      const named = Object.entries(RESPONSE_COMPONENTS).find(([, v]) => v.status === code);
      const observed = OBSERVED_MEANING[code];
      const fallback = named?.[1].description ?? observed ?? `HTTP ${code}.`;
      if (!kind && named) {
        responses[code] = { $ref: `#/components/responses/${named[0]}` };
        continue;
      }
      const mediaType = entry.types?.[code];
      if (kind === "redirect") {
        responses[code] = { description: describeOther(entry, code, kind, fallback), headers: { Location: { schema: { type: "string" } } } };
      } else if (kind === "empty") {
        responses[code] = { description: describeOther(entry, code, kind, fallback) };
      } else if (kind === "text" || kind === "html" || kind === "binary") {
        const schema = kind === "binary" ? { type: "string", format: "binary" } : { type: "string" };
        const media = mediaType ?? (kind === "binary" ? "application/octet-stream" : kind === "html" ? "text/html" : "text/plain");
        responses[code] = { description: describeOther(entry, code, kind, fallback), content: { [media]: { schema } } };
      } else {
        responses[code] = {
          description: fallback,
          content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
        };
      }
    }
    operation.responses = responses;
    item[entry.method] = operation;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "RackMap API",
      version: API_VERSION,
      description: [
        "RackMap's HTTP API. This document is generated from the router and its route",
        "modules (`pnpm --filter @inv/api openapi:generate`), so paths, methods, status",
        "codes and request schemas are what the code actually does; response bodies are",
        "described by the keys the source returns rather than by a guessed type.",
        "",
        "Authentication: send the `better-auth.session_token` cookie a browser sends after",
        "sign-in, or `Authorization: Bearer sk_…` for an API key (`mcp_…` tokens for",
        "`/api/v1/mcp`, SCIM tokens for `/scim/v2`). Routes listed with an empty",
        "`security` are reachable without either: health checks, public status pages,",
        "uptime ping receivers, webhook receivers and better-auth's own endpoints.",
        "",
        "Every non-2xx answer uses the same envelope:",
        "`{\"error\":{\"code\":\"NOT_FOUND\",\"message\":\"…\",\"details\":…}}`, and routes behind a",
        "limiter answer `429` with `Retry-After`.",
      ].join("\n"),
    },
    ...(options.publicBaseUrl ? { servers: [{ url: options.publicBaseUrl }] } : {}),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "API key (`sk_…`) for the JSON API; `mcp_…` for `/api/v1/mcp`; a SCIM token for `/scim/v2`. Keys are stored hashed and carry their own permission set.",
        },
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "better-auth.session_token",
          description: "Session cookie set by `POST /api/auth/sign-in/email` (prefixed `__Secure-` when served over HTTPS).",
        },
      },
      schemas: {
        ...schemas,
        ErrorEnvelope: ERROR_ENVELOPE,
      },
      responses: Object.fromEntries(
        Object.entries(RESPONSE_COMPONENTS).map(([name, v]) => [
          name,
          {
            description: v.description,
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
          },
        ]),
      ),
    },
  };
}

/** Response shape when the generator saw no explicit reply at all. */
function defaultKind(entry: CatalogEntry): string {
  if (entry.contentType === "redirect") return "redirect";
  if (entry.contentType === "text/plain") return "text";
  if (entry.contentType === "binary") return "binary";
  return "json";
}

function describeSuccess(entry: CatalogEntry, code: string, kind: string): string {
  const base = STATUS_MEANING[code] ?? "Success.";
  if (kind === "redirect") return "Redirect.";
  if (kind === "empty") return `${base} No body.`;
  if (kind === "binary") return `${base} Binary payload (export, artifact or image).`;
  if (kind === "text") return `${base} Plain text.`;
  if (kind === "html") return `${base} An HTML document.`;
  if (entry.fields?.length) return `${base} JSON object with the keys: ${entry.fields.join(", ")}.`;
  return base;
}

function describeOther(entry: CatalogEntry, code: string, kind: string, fallback: string): string {
  if (kind === "redirect") return "Redirect — the outcome is in the `Location` header.";
  if (kind === "text") return `${fallback} Plain text explanation.`;
  return fallback;
}

/** Number of operations in the document — used by tests and the generate script. */
export function countOperations(doc: Record<string, unknown>): number {
  const paths = (doc.paths ?? {}) as Record<string, Record<string, unknown>>;
  return Object.values(paths).reduce((sum, item) => sum + Object.keys(item).length, 0);
}
