// ─────────────────────────────────────────────────────────────────────────────
// RackMap Enterprise Edition — commercially licensed. See ee/LICENSE at the
// root of this tree. NOT AGPL. This file is part of the closed Enterprise
// package; the AGPL open core imports it only through the guarded dynamic
// import in apps/api/src/lib/ee.ts (docs/open-core.md Appendix A).
// ─────────────────────────────────────────────────────────────────────────────
import { Hono } from "hono";
import { ScimUserSchema, ScimPatchSchema } from "@inv/shared";
import {
  ScimError,
  assertScimOpen,
  authenticateScimBearer,
  scimListUsers,
  scimGetUser,
  scimCreateUser,
  scimReplaceUser,
  scimPatchUser,
  scimDeleteUser,
  scimListGroups,
  scimGetGroup,
  scimPatchGroup,
  scimCreateGroup,
  scimDeleteGroup,
} from "../../services/scim.service.js";

/**
 * T4-AUTH SCIM 2.0 server — mounted at /scim/v2 BEFORE apiKeyAuth (SCIM
 * senders carry their own Authorization header; same mount reason as the
 * webhook ingest route). Every response is SCIM-shaped JSON, including errors:
 * connectors only parse the SCIM Error schema, and returning our AppError
 * envelope would make a 403 unreadable to exactly the tooling that is being
 * configured right now.
 *
 * Auth order per request: licence/policy gate FIRST (503-class refusal
 * before credential checks, so a disabled server does not validate tokens —
 * and does not tell the caller whether a token is good while disabled),
 * then the bearer check. 401 vs 403 distinction follows RFC 7644 §3.12:
 * no/invalid credentials = 401 + WWW-Authenticate; valid credentials with
 * insufficient scope = 403. Every write audits with token identity.
 */

export const scimRoutes = new Hono();

function scimResponse(e: unknown) {
  if (e instanceof ScimError) return { status: e.status as 400, body: e.toResponse() };
  const { AppError } = { AppError: Error }; // type shim
  void AppError;
  if (e && typeof e === "object" && "status" in e && typeof (e as { status: unknown }).status === "number") {
    const appErr = e as { status: number; message: string; code?: string };
    const status = appErr.status === 401 ? 401 : appErr.status === 403 ? 403 : appErr.status === 404 ? 404 : appErr.status;
    return { status: status as 400, body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], detail: appErr.message, status: String(status) } };
  }
  // The generic failure must NOT echo internals to an external connector.
  return { status: 500 as 400 | 500, body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], detail: "internal error", status: "500" } };
}

scimRoutes.use("*", async (c, next) => {
  try {
    await assertScimOpen();
    const actor = await authenticateScimBearer(c.req.header("authorization"));
    if (!actor) {
      return c.json({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], detail: "Invalid SCIM token", status: "401" }, 401, {
        "WWW-Authenticate": 'Bearer realm="rackmap-scim"',
      });
    }
    c.set("scimActor", actor);
    return next();
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 401 | 403 | 500);
  }
});

declare module "hono" {
  interface ContextVariableMap {
    /** SCIM connector identity for this request (set by the bearer gate). */
    scimActor: { tokenId: number; name: string };
  }
}

function actorOf(c: { get: (k: string) => unknown }) {
  return c.get("scimActor") as { tokenId: number; name: string };
}

// Service document endpoints (RFC 7642 root resource discovery)
scimRoutes.get("/ServiceProviderConfig", (c) =>
  c.json({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "OAuth Bearer Token", specUri: "http://tools.ietf.org/html/rfc6749", primary: true }],
  }),
);
scimRoutes.get("/ResourceTypes", (c) =>
  c.json({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
    totalResults: 2,
    Resources: [
      { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", coreSchema: "urn:ietf:params:scim:schemas:core:2.0:User" },
      { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "Group", name: "Group", endpoint: "/Groups", coreSchema: "urn:ietf:params:scim:schemas:core:2.0:Group" },
    ],
  }),
);
scimRoutes.get("/Schemas", (c) =>
  c.json({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
    totalResults: 2,
    Resources: [{ id: "urn:ietf:params:scim:schemas:core:2.0:User" }, { id: "urn:ietf:params:scim:schemas:core:2.0:Group" }],
  }),
);

// ── Users ────────────────────────────────────────────────────────────────────

scimRoutes.get("/Users", async (c) => {
  try {
    return c.json(await scimListUsers({ filter: c.req.query("filter"), startIndex: c.req.query("startIndex"), count: c.req.query("count") }));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 404);
  }
});

scimRoutes.get("/Users/:id", async (c) => {
  try {
    return c.json(await scimGetUser(c.req.param("id")));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 404);
  }
});

async function parseUserBody(c: { req: { json: () => Promise<unknown> } }): Promise<import("@inv/shared").ScimUser> {
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = ScimUserSchema.safeParse(body);
  if (!parsed.success) throw new ScimError(400, "invalidSyntax", "malformed user resource: userName must be a valid email");
  return parsed.data;
}

scimRoutes.post("/Users", async (c) => {
  try {
    const user = await parseUserBody(c);
    return c.json(await scimCreateUser(user, actorOf(c)), 201);
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 403 | 409);
  }
});

scimRoutes.put("/Users/:id", async (c) => {
  try {
    const user = await parseUserBody(c);
    return c.json(await scimReplaceUser(c.req.param("id"), user, actorOf(c)));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 404 | 409);
  }
});

scimRoutes.patch("/Users/:id", async (c) => {
  try {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = ScimPatchSchema.safeParse(body);
    if (!parsed.success) throw new ScimError(400, "invalidSyntax", "malformed PatchOp");
    return c.json(await scimPatchUser(c.req.param("id"), parsed.data, actorOf(c)));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 404 | 409);
  }
});

scimRoutes.delete("/Users/:id", async (c) => {
  try {
    await scimDeleteUser(c.req.param("id"), actorOf(c));
    return c.body(null, 204);
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 403 | 404);
  }
});

// ── Groups ───────────────────────────────────────────────────────────────────

scimRoutes.get("/Groups", async (c) => {
  try {
    return c.json(await scimListGroups({ startIndex: c.req.query("startIndex"), count: c.req.query("count") }));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 404);
  }
});

scimRoutes.get("/Groups/:id", async (c) => {
  try {
    return c.json(await scimGetGroup(c.req.param("id")));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 404);
  }
});

scimRoutes.post("/Groups", async (c) => {
  try {
    await scimCreateGroup();
    return c.json({}, 400); // unreachable; scimCreateGroup always throws
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400);
  }
});

scimRoutes.patch("/Groups/:id", async (c) => {
  try {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = ScimPatchSchema.safeParse(body);
    if (!parsed.success) throw new ScimError(400, "invalidSyntax", "malformed PatchOp");
    return c.json(await scimPatchGroup(c.req.param("id"), parsed.data, actorOf(c)));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 403 | 404);
  }
});

scimRoutes.put("/Groups/:id", async (c) => {
  // Replace on a derived group: interpret as whole-member replace via PATCH.
  try {
    const body = (await c.req.json().catch(() => null)) as { members?: unknown; displayName?: unknown } | null;
    const patch = { Operations: [{ op: "replace", path: "members", value: Array.isArray(body?.members) ? body!.members : [] }] };
    const parsed = ScimPatchSchema.safeParse(patch);
    if (!parsed.success) throw new ScimError(400, "invalidSyntax", "malformed group");
    return c.json(await scimPatchGroup(c.req.param("id"), parsed.data, actorOf(c)));
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400 | 403 | 404);
  }
});

scimRoutes.delete("/Groups/:id", async (c) => {
  try {
    await scimDeleteGroup();
    return c.json({}, 400);
  } catch (e) {
    const r = scimResponse(e);
    return c.json(r.body as Record<string, unknown>, r.status as 400);
  }
});
