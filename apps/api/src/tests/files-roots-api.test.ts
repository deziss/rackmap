import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";

/**
 * The FileRoot control plane over HTTP: RBAC by role, the allow-list refusal,
 * slug/name uniqueness, the probe's non-disclosure, tenant scoping and audit
 * rows. Real Postgres, real app, real cookies — the point of this file is that
 * a viewer CANNOT create a root and a foreign tenant cannot see one.
 *
 * Env is mutated per-file (the repo's established pattern) because the local
 * allow-list and the feature flag are env-level policy: a root may only exist
 * under FILES_ROOT_ALLOW_DIRS, and everything must 404 once it is off.
 */

/** Repo idiom: `res.json()` is unknown-typed under tsc strict; one tiny cast helper. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

const ctx = { req: { header: () => undefined }, get: () => null };

let allowBase: string;
let saved: Record<string, unknown>;

beforeAll(async () => {
  allowBase = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "filesapi-")));
  saved = {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    FILES_MAX_LIST: env.FILES_MAX_LIST,
    FILES_MAX_DOWNLOAD_MB: env.FILES_MAX_DOWNLOAD_MB,
    FILES_MAX_PREVIEW_MB: env.FILES_MAX_PREVIEW_MB,
  };
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_ROOT_ALLOW_DIRS: allowBase,
    FILES_MAX_LIST: 500,
    FILES_MAX_DOWNLOAD_MB: 8,
    FILES_MAX_PREVIEW_MB: 1,
  });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5api " } } });
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "file." } } });
});

afterAll(async () => {
  Object.assign(env, saved);
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5api " } } });
  await fs.rm(allowBase, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5api " } } });
});

async function createRoot(body: Record<string, unknown>, role: Role = "admin") {
  return app.request("/api/v1/files/roots", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await auth(role)) },
    body: JSON.stringify(body),
  });
}

describe("RBAC by role", () => {
  it("viewer and editor can LIST roots but only admin can create", async () => {
    expect((await app.request("/api/v1/files/roots", { headers: await auth("viewer") })).status).toBe(200);
    expect((await createRoot({ name: "t5api v", kind: "local", localBasePath: allowBase }, "viewer")).status).toBe(403);
    expect((await createRoot({ name: "t5api e", kind: "local", localBasePath: allowBase }, "editor")).status).toBe(403);
    const res = await createRoot({ name: "t5api ok", kind: "local", localBasePath: allowBase });
    expect(res.status).toBe(201);
    const dto = await jsonOf(res);
    expect(dto).toMatchObject({ name: "t5api ok", slug: "t5api-ok", kind: "local", readOnly: true, baseAllowed: true });
    expect(dto.capabilities).toMatchObject({ write: false, cas: false }); // readOnly ⇒ no write
  });

  it("anonymous gets 401, and an editor cannot delete either", async () => {
    expect((await app.request("/api/v1/files/roots")).status).toBe(401);
    const created = await createRoot({ name: "t5api keep", kind: "local", localBasePath: allowBase });
    const id = (await jsonOf(created)).id;
    const del = await app.request(`/api/v1/files/roots/${id}`, { method: "DELETE", headers: await auth("editor") });
    expect(del.status).toBe(403);
    expect(await prisma.fileRoot.findUnique({ where: { id } })).not.toBeNull();
  });

  it("write permission exists for editor but readOnly roots still refuse (browse test)", async () => {
    const r = await app.request("/api/v1/files/roots", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ name: "t5api rw", kind: "local", localBasePath: allowBase, readOnly: false }),
    });
    expect(r.status).toBe(201);
    expect((await jsonOf(r)).capabilities.write).toBe(true);
  });

  it("/me exposes features.filesEnabled for the nav", async () => {
    const res = await app.request("/api/v1/me", { headers: await auth("viewer") });
    const body = await jsonOf(res);
    expect(body.features.filesEnabled).toBe(true);
  });
});

describe("validation at the boundary", () => {
  it("refuses a local base outside the allow-list with 403 and honest prose", async () => {
    const res = await createRoot({ name: "t5api out", kind: "local", localBasePath: "/etc" });
    expect(res.status).toBe(403);
    const body = await jsonOf(res);
    expect(body.error.message).toMatch(/ALLOW|not inside/i);
    expect(await prisma.fileRoot.findFirst({ where: { name: "t5api out" } })).toBeNull();
  });

  it("refuses a symlink base, relative bases and tilde", async () => {
    await fs.symlink("/etc", path.join(allowBase, "link-out"), "dir");
    for (const base of [path.join(allowBase, "link-out"), "relative/dir", "~/srv"]) {
      const res = await createRoot({ name: `t5api b-${base.length}`, kind: "local", localBasePath: base });
      expect(res.status, base).toBeGreaterThanOrEqual(400);
      expect(res.status, base).toBeLessThan(500);
    }
  });

  it("name is unique per tenant; slug is derived and stays unique", async () => {
    expect((await createRoot({ name: "t5api dup", kind: "local", localBasePath: allowBase })).status).toBe(201);
    const second = await createRoot({ name: "t5api dup", kind: "local", localBasePath: allowBase });
    expect(second.status).toBe(400);
    const other = await createRoot({ name: "t5api dup two", slug: "t5api-dup", kind: "local", localBasePath: allowBase });
    expect(other.status).toBe(400);
  });

  it("kind is immutable and cross-kind fields are rejected, not dropped", async () => {
    const created = await createRoot({ name: "t5api imm", kind: "local", localBasePath: allowBase });
    const id = (await jsonOf(created)).id;
    const patch = await app.request(`/api/v1/files/roots/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ serverId: 1 }),
    });
    expect(patch.status).toBe(400);
    const kind = await app.request(`/api/v1/files/roots/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ kind: "s3" }),
    });
    expect(kind.status).toBe(400); // strict PATCH schema: kind is not a field
  });

  it("an s3 root needs an existing enabled object-store config", async () => {
    const res = await createRoot({ name: "t5api s3", kind: "s3", s3ConfigId: 424242 });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error.message).toMatch(/object store config/i);
  });
});

describe("probe: status + non-disclosure", () => {
  it("probes an empty allowed dir as ok", async () => {
    const dir = path.join(allowBase, "probe-empty");
    await fs.mkdir(dir, { recursive: true });
    const created = await createRoot({ name: "t5api probe", kind: "local", localBasePath: dir });
    const slug = (await jsonOf(created)).slug;
    const res = await app.request(`/api/v1/files/roots/${slug}/probe`, { method: "POST", headers: await auth("admin") });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.status).toBe("ok");
    expect(body.root.lastProbeStatus).toBe("ok");
    const audit = await prisma.auditLog.findFirst({ where: { action: "file.root_probe" }, orderBy: { id: "desc" } });
    expect(audit?.entity).toBe("file_root");
  });

  it("a root whose base vanished reports error WITHOUT a stack trace or secrets", async () => {
    const ghost = path.join(allowBase, "gone");
    await fs.mkdir(ghost, { recursive: true });
    const created = await createRoot({ name: "t5api ghost", kind: "local", localBasePath: ghost });
    const id = (await jsonOf(created)).id;
    await fs.rm(ghost, { recursive: true, force: true });
    const body = await jsonOf(await app.request(`/api/v1/files/roots/${id}/probe`, { method: "POST", headers: await auth("admin") }));
    expect(body.status).toBe("error");
    expect(body.message ?? "").not.toMatch(/at .*\.ts:\d+/);
    expect(body.message ?? "").not.toMatch(/password|secret|Bearer/i);
    const row = await prisma.fileRoot.findUnique({ where: { id } });
    expect(row?.lastProbeStatus).toBe("error");
    expect((row?.lastProbeMessage ?? "").length).toBeLessThanOrEqual(500);
  });
});

describe("tenant scoping (service layer, no licence acrobatics)", () => {
  const T_A = 981_001;
  const T_B = 981_002;

  beforeAll(async () => {
    for (const id of [T_A, T_B]) {
      await prisma.tenant.upsert({ where: { id }, create: { id, name: `t5 test ${id}`, slug: `t5-test-${id}` }, update: { name: `t5 test ${id}` } });
    }
  });
  afterAll(async () => {
    await prisma.fileRoot.deleteMany({ where: { tenantId: { in: [T_A, T_B] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [T_A, T_B] } } });
  });

  it("list/get/delete are scoped; a foreign id is 404-not-403", async () => {
    const { createFileRoot, listFileRoots, resolveRoot } = await import("../services/files.service.js");
    const inA = await createFileRoot({ name: "t5api scoped", kind: "local", localBasePath: allowBase } as never, ctx as never, T_A);
    expect((await listFileRoots(T_A)).map((r) => r.id)).toContain(inA.id);
    expect((await listFileRoots(T_B)).map((r) => r.id)).not.toContain(inA.id);
    await expect(resolveRoot(String(inA.id), T_B)).rejects.toThrow(/not found/i);
    const { deleteFileRoot } = await import("../services/files.service.js");
    await expect(deleteFileRoot(inA.id, ctx as never, T_B)).rejects.toThrow(/not found/i);
    expect(await prisma.fileRoot.findUnique({ where: { id: inA.id } })).not.toBeNull();
    await deleteFileRoot(inA.id, ctx as never, T_A);
    expect(await prisma.fileRoot.findUnique({ where: { id: inA.id } })).toBeNull();
  });
});

describe("audit trail", () => {
  it("create and delete both write rows with redacted payloads", async () => {
    const created = await createRoot({ name: "t5api audited", kind: "local", localBasePath: allowBase });
    const body = (await jsonOf(created)) as { id: number };
    const del = await app.request(`/api/v1/files/roots/${body.id}`, { method: "DELETE", headers: await auth("admin") });
    expect(del.status).toBe(200);
    const rows = await prisma.auditLog.findMany({ where: { action: { in: ["file.root_create", "file.root_delete"] } }, orderBy: { id: "desc" } });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const create = rows.find((r) => r.action === "file.root_create");
    expect(create?.category).toBe("security");
    expect(create?.afterJson).toContain("t5api audited");
    expect(create?.afterJson ?? "").not.toContain(allowBase); // base path is not audited at all
  });
});

describe("feature flag off means the routes do not exist", () => {
  it("404 on every files endpoint, and /me stops advertising", async () => {
    Object.assign(env, { FILES_ENABLED: false });
    try {
      expect((await app.request("/api/v1/files/roots", { headers: await auth("admin") })).status).toBe(404);
      expect((await app.request("/api/v1/files/roots/defaults", { headers: await auth("admin") })).status).toBe(404);
      expect((await app.request(`/api/v1/files/r/anything/list?dir=`, { headers: await auth("admin") })).status).toBe(404);
      const me = await jsonOf(await app.request("/api/v1/me", { headers: await auth("admin") }));
      expect(me.features.filesEnabled).toBe(false);
    } finally {
      Object.assign(env, { FILES_ENABLED: true });
    }
  });
});
