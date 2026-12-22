/**
 * Shapes shared by the OpenAPI generator and the request-time builder.
 *
 * The catalog is generated (see `scripts/generate-openapi.ts`) and deliberately
 * stores *facts* rather than an OpenAPI document: what the route actually does
 * (status codes it returns, the schemas it validates, how it is reached) is
 * recorded once, and `build.ts` decides how to render that as OpenAPI 3.1. Facts
 * are small and checkable; a hand-maintained document for 488 operations would be
 * neither.
 */

/** HTTP methods the router exposes for documented operations. */
export const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

export type HttpPathMethod = (typeof HTTP_METHODS)[number];

/**
 * How an operation is reached, per `createApp()`'s middleware order:
 *  - `bearerAuth` — `Authorization: Bearer sk_…` (API key), `mcp_…`, or a SCIM token
 *  - `cookieAuth` — the `better-auth.session_token` cookie a browser sends
 *  - `[]`         — reachable with no credential (health, public status pages,
 *                   ping/webhook receivers, better-auth's own endpoints)
 */
export type SecuritySchemeName = "bearerAuth" | "cookieAuth";

/** A `zValidator("query" | "param" | "json" | …, schema)` entry: where → snapshot key. */
export type RequestSchemaRefs = Partial<Record<"query" | "param" | "json" | "header" | "form" | "cookie", string>>;

/** One operation as recorded from the route source. */
export interface CatalogEntry {
  method: HttpPathMethod;
  /** OpenAPI template path, e.g. `/api/v1/servers/{id}`. */
  path: string;
  /** OpenAPI tag, derived from the mount prefix in `app.ts`. */
  tag: string;
  /**
   * One-line summary taken from the comment above the handler. Empty when the
   * source has no comment — the builder then falls back to a neutral description
   * instead of inventing one.
   */
  summary: string;
  security: SecuritySchemeName[];
  /** Schemas the route validates, keyed by `zValidator`'s target. */
  req?: RequestSchemaRefs;
  /** Status codes the handler returns for success (`c.json(…, 201)` and friends). */
  ok: string[];
  /** Status codes the handler returns for failure, in addition to the global ones. */
  errors: string[];
  /** Top-level keys of the 200 body, when the handler returns an object literal. */
  fields?: string[];
  /** Set only when the response is not JSON (probe replies, exports, redirects). */
  contentType?: string;
  /** Response shape per status code: json | text | html | binary | redirect | empty. */
  kinds?: Record<string, string>;
  /** `Content-Type` the handler sets explicitly, per status code. */
  types?: Record<string, string>;
  /** Guards seen in the middleware list, recorded so tests can audit them. */
  guards?: string[];
  /**
   * Regex the router applies to each path parameter. OpenAPI has nowhere for a
   * Hono `{regex}` constraint, so it is published as the parameter's `pattern`.
   */
  constraints?: Record<string, string>;
}

/** Reference to a schema inside the published document. */
export interface SchemaRef {
  $ref: string;
}
