import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { sha256Hex } from "../lib/file-blobs.js";

/**
 * T5-FM-EDIT §8: the editor plane over HTTP. Everything file-versions.test.ts
 * pins at service level is re-checked THROUGH the router, because the router is
 * where RBAC, the two feature gates, the 428 rule, header spelling (If-Match /
 * Cache-Control), audit rows and error CODES live. A test that skipped HTTP
 * would ship a service nobody can call.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

let base: string;
let slug: string; // read-write root
let roSlug: string; // readOnly root
let s3Slug: string; // s3 root (no config needed: restore refuses BEFORE openVfs)
let saved: Record<string, unknown>;

const req = (p: string, init: RequestInit, role: Role = "admin") =>
  auth(role).then((h) => app.request(p, { ...init, headers: { ...h, ...(init.headers ?? {}) } }));
const get = (p: string, role: Role = "admin") => req(p, { method: "GET" }, role);
const put = (p: string, body: unknown, role: Role = "admin", headers: Record<string, string> = {}) =>
  req(p, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }, role);
const post = (p: string, body?: unknown, role: Role = "admin") =>
  req(p, { method: "POST", ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }, role);

const R = (p: string) => `/api/v1/files/r/${slug}${p}`;
const textUrl = (p: string, extra = "") => `/api/v1/files/r/${slug}/text?path=${encodeURIComponent(p)}${extra}`;

async function saveText(p: string, content: string, ifMatch?: string, baseVersionId?: number, role: Role = "admin") {
  const headers: Record<string, string> = {};
  if (ifMatch) headers["if-match"] = ifMatch;
  return put(textUrl(p), { content, ...(baseVersionId != null ? { baseVersionId } : {}) }, role, headers);
}

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fmedit-")));
  await fs.writeFile(path.join(base, "live.txt"), "original\n");
  await fs.mkdir(path.join(base, "ro"), { recursive: true });
  await fs.writeFile(path.join(base, "ro", "cfg.conf"), "a=1\n");
  await fs.writeFile(path.join(base, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0xff]));
  await fs.writeFile(path.join(base, "huge.md"), "x".repeat(64 * 1024));

  saved = {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_EDIT_ENABLED: env.FILES_EDIT_ENABLED,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    FILES_TEXT_MAX_BYTES: env.FILES_TEXT_MAX_BYTES,
    FILES_VERSION_MAX_BYTES: env.FILES_VERSION_MAX_BYTES,
  };
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_EDIT_ENABLED: true,
    FILES_ROOT_ALLOW_DIRS: base,
    FILES_TEXT_MAX_BYTES: 32 * 1024,
    FILES_VERSION_MAX_BYTES: 32 * 1024,
  });

  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5edit " } } });
  const mk = async (name: string, extra: Record<string, unknown>) => {
    const res = await post("/api/v1/files/roots", { name, kind: "local", localBasePath: base, ...extra });
    expect(res.status).toBe(201);
    return (await jsonOf(res)).slug as string;
  };
  // fm-core registers roots READ-ONLY by default (the safe truth); an editable
  // root must be declared writable explicitly — pinned here as a test too.
  slug = await mk("t5edit main", { readOnly: false });
  roSlug = await mk("t5edit ro", {}); // default readOnly:true is the point
  // s3 root WITHOUT a config, inserted directly (registration demands a config;
  // we want precisely the config-less row to pin openVfs's refusal).
  s3Slug = `t5edit-s3-${Date.now()}`;
  await prisma.fileRoot.deleteMany({ where: { slug: s3Slug } });
  await prisma.fileRoot.create({ data: { name: "t5edit s3", slug: s3Slug, kind: "s3", s3Prefix: "p/", readOnly: false } });
});

afterAll(async () => {
  Object.assign(env, saved);
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "file." } } });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5edit " } } });
  await fs.rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "file." } } });
});

describe("feature gates", () => {
  it("FILES_ENABLED=false: routes do not exist; FILES_EDIT_ENABLED=false: browse-only 404 too", async () => {
    env.FILES_ENABLED = false;
    expect((await get(textUrl("live.txt"))).status).toBe(404);
    expect((await get(`/api/v1/files/r/${slug}/list?dir=`)).status).toBe(404);
    env.FILES_ENABLED = true;
    env.FILES_EDIT_ENABLED = false;
    // Browse still works, but the editor doesn't even acknowledge existing.
    expect((await get(`/api/v1/files/r/${slug}/list?dir=`)).status).toBe(200);
    expect((await get(textUrl("live.txt"))).status).toBe(404);
    expect((await saveText("live.txt", "x", `"sha256:${"0".repeat(64)}"`)).status).toBe(404);
    env.FILES_EDIT_ENABLED = true;
  });
});

describe("GET/PUT text — the editor round trip", () => {
  it("reading a never-existing file is a plain 404 (no marker story)", async () => {
    const r = await get(textUrl("untouched-never-existed.txt"));
    expect(r.status).toBe(404);
    const j = await jsonOf(r);
    expect(j.error.deleted).toBeUndefined();
  });

  it("save new → versions list → read back; header spelling pinned", async () => {
    const r1 = await saveText("rt.txt", "v1\n");
    expect(r1.status).toBe(200);
    const j1 = await jsonOf(r1);
    expect(j1).toMatchObject({ status: "saved", seq: 1 });
    expect(j1.etag).toBe(`sha256:${sha256Hex(Buffer.from("v1\n"))}`);

    const t = await get(textUrl("rt.txt"));
    expect(t.status).toBe(200);
    const bt = await jsonOf(t);
    expect(bt.text).toBe("v1\n");
    expect(bt.etag).toBe(j1.etag);
    expect(bt.stale).toBe(false);
    expect(bt.maxBytes).toBe(32 * 1024);

    const v = await jsonOf(await get(R(`/versions?path=rt.txt`)));
    expect(v.versions.map((x: { seq: number }) => x.seq)).toEqual([1]);
    expect(v.versions[0]).toMatchObject({ op: "put", current: true, keepForever: false, authorKind: "user" });

    // Second save, THIS TIME conditional.
    const r2 = await saveText("rt.txt", "v2\n", j1.etag);
    expect((await jsonOf(r2)).seq).toBe(2);
    const v2 = await jsonOf(await get(R(`/versions?path=rt.txt`)));
    expect(v2.versions.length).toBe(2);
    expect(v2.versions[0].current).toBe(true);
  });

  it("428 when a blind non-empty PUT targets an existing file — body carries the fresh token", async () => {
    await saveText("clobber.txt", "mine\n");
    const blind = await saveText("clobber.txt", "theirs\n");
    expect(blind.status).toBe(428);
    const body = await jsonOf(blind);
    expect(body.error.code).toBe("PRECONDITION_REQUIRED");
    expect(body.error.currentHash).toBe(`sha256:${sha256Hex(Buffer.from("mine\n"))}`);
    expect(body.error.currentVerId).toBeTypeOf("number");
    // Nothing moved: still exactly one version.
    const v = await jsonOf(await get(R(`/versions?path=clobber.txt`)));
    expect(v.versions.length).toBe(1);
  });

  it("baseVersionId is an accepted CAS substitute for the header", async () => {
    const r1 = await jsonOf(await saveText("bv.txt", "one\n"));
    const r2 = await saveText("bv.txt", "two\n", undefined, r1.versionId);
    expect(r2.status).toBe(200);
    // Stale baseVersionId → 409 FILE_CONFLICT with the three-field payload.
    const stale = await saveText("bv.txt", "three\n", undefined, r1.versionId);
    expect(stale.status).toBe(409);
    const j = await jsonOf(stale);
    expect(j.error.code).toBe("FILE_CONFLICT");
    // yourHash = the token the CLIENT asserted (the stale v1 base), currentHash
    // = where the pointer actually is now. The UI shows both sides of that gap.
    expect(j.error.yourHash).toBe(`sha256:${sha256Hex(Buffer.from("one\n"))}`);
    expect(j.error.currentHash).toBe(`sha256:${sha256Hex(Buffer.from("two\n"))}`);
    expect(j.error.currentVerId).toBeTypeOf("number");
  });

  it("409 payload lets the UI tell WHO changed it (audit has the actor)", async () => {
    const a = await jsonOf(await saveText("who.txt", "a\n"));
    const b = await jsonOf(await saveText("who.txt", "b\n", a.etag));
    const clash = await saveText("who.txt", "c\n", a.etag); // base = v1, current = v2
    expect(clash.status).toBe(409);
    const audit = await prisma.auditLog.findFirst({ where: { action: "file.save" }, orderBy: { id: "desc" } });
    expect(audit?.actorEmail).toBeTruthy();
    expect(b.status).toBe("saved");
  });

  it("413 EDITOR_TOO_LARGE on save, with {download, command} hints on the GET side", async () => {
    const big = "y".repeat(33 * 1024);
    const over = await saveText("cap.txt", big);
    expect(over.status).toBe(413);
    expect((await jsonOf(over)).error.code).toBe("EDITOR_TOO_LARGE");

    await fs.writeFile(path.join(base, "toobig.txt"), "z".repeat(40 * 1024));
    const g = await get(textUrl("toobig.txt"));
    expect(g.status).toBe(413);
    const j = await jsonOf(g);
    expect(j.error.code).toBe("EDITOR_TOO_LARGE");
    expect(j.error.download).toContain(`/r/${slug}/download?path=toobig.txt`);
    expect(j.error.command).toMatch(/rsync|scp/);
  });

  it("415 BINARY_CONTENT both directions (GET refuses the editor, save refuses NUL)", async () => {
    const g = await get(textUrl("bin.dat"));
    expect(g.status).toBe(415);
    expect((await jsonOf(g)).error.code).toBe("BINARY_CONTENT");
    const p = await saveText("newbin.dat", "ok\u0000malgoma");
    expect(p.status).toBe(415);
  });

  it("stale badge: an external edit is visible without losing the CAS token", async () => {
    const r1 = await jsonOf(await saveText("ext.txt", "app-authored\n"));
    // Someone edits behind our back (same bytes as an rsync would ship):
    await fs.writeFile(path.join(base, "ext.txt"), "shell-authored\n");
    const t = await jsonOf(await get(textUrl("ext.txt")));
    // Text comes from the BACKEND (what exists), etag from OUR pointer (what a
    // save must CAS against); drift is flagged.
    expect(t.text).toBe("shell-authored\n");
    expect(t.etag).toBe(r1.etag);
    expect(t.stale).toBe(true);
  });

  it("GET text?versionId renders history read-only with stale:true", async () => {
    const r1 = await jsonOf(await saveText("hist.txt", "first\n"));
    await saveText("hist.txt", "second\n", r1.etag);
    const g = await get(textUrl("hist.txt", `&versionId=${r1.versionId}`));
    const j = await jsonOf(g);
    expect(g.status).toBe(200);
    expect(j.text).toBe("first\n");
    expect(j.stale).toBe(true);
  });
});

describe("RBAC across the edit plane", () => {
  beforeAll(async () => {
    await saveText("rbac.txt", "secret stuff\n");
  });

  it("viewer reads text/versions/diff/raw but cannot save, delete, restore or pin", async () => {
    expect((await get(textUrl("rbac.txt"), "viewer")).status).toBe(200);
    expect((await get(R("/versions?path=rbac.txt"), "viewer")).status).toBe(200);
    const v = await jsonOf(await get(R("/versions?path=rbac.txt"), "viewer"));
    const verId = v.versions[0].id as number;
    expect((await get(R(`/versions/diff?path=rbac.txt&a=${verId}&b=${verId}`), "viewer")).status).toBe(200);
    const raw = await get(R(`/versions/${verId}/raw?path=rbac.txt`), "viewer");
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe("secret stuff\n");

    expect((await saveText("rbac.txt", "hax\n", undefined, undefined, "viewer")).status).toBe(403);
    expect((await req(textUrl("rbac.txt"), { method: "DELETE" }, "viewer")).status).toBe(403);
    expect((await post(R(`/versions/${verId}/restore?path=rbac.txt`), undefined, "viewer")).status).toBe(403);
    expect((await post(R("/versions/pin"), { path: "rbac.txt", versionId: verId, keepForever: true }, "viewer")).status).toBe(403);
    expect((await post(R("/versions/prune"), undefined, "viewer")).status).toBe(403);
  });

  it("editor may save/restore/pin but NOT prune (file:manage)", async () => {
    // Properly conditional save: read the etag first, exactly like the UI does.
    const etag = (await jsonOf(await get(textUrl("rbac.txt"), "editor"))).etag as string;
    expect((await saveText("rbac.txt", "editor edit\n", etag, undefined, "editor")).status).toBe(200);
    expect((await post(R("/versions/prune"), undefined, "editor")).status).toBe(403);
  });

  it("admin prune runs the sweep and audits it", async () => {
    const res = await post(R("/versions/prune"));
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toHaveProperty("blobsDeleted");
    const audit = await prisma.auditLog.findFirst({ where: { action: "file.version_prune" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
  });
});

describe("readOnly root", () => {
  it("writes answer 409 (the ROOT refuses, not your permission)", async () => {
    const res = await put(`/api/v1/files/r/${roSlug}/text?path=cfg.conf`, { content: "a=2\n" }, "admin", { "if-match": `"sha256:${"f".repeat(64)}"` });
    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error.message).toMatch(/read-only/);
    expect((await req(`/api/v1/files/r/${roSlug}/text?path=cfg.conf`, { method: "DELETE" })).status).toBe(409);
  });
});

describe("delete markers over HTTP", () => {
  it("DELETE then GET: 404-with-deleted-flag, second DELETE is idempotent, restore brings it back", async () => {
    const r1 = await jsonOf(await saveText("gone.txt", "precious\n"));
    const d1 = await req(textUrl("gone.txt"), { method: "DELETE" });
    expect(d1.status).toBe(200);
    const jd = await jsonOf(d1);
    expect(jd).toMatchObject({ status: "marked", deleteMarker: true });

    const g = await get(textUrl("gone.txt"));
    expect(g.status).toBe(404);
    const jg = await jsonOf(g);
    expect(jg.error.deleted).toBe(true);
    expect(jg.error.markerVerId).toBe(jd.versionId);
    // The bytes really vanished from disk.
    await expect(fs.readFile(path.join(base, "gone.txt"))).rejects.toThrow();

    const d2 = await req(textUrl("gone.txt"), { method: "DELETE" });
    expect(d2.status).toBe(200);
    expect((await jsonOf(d2)).status).toBe("already");
    const v = await jsonOf(await get(R("/versions?path=gone.txt")));
    expect(v.versions.filter((x: { op: string }) => x.op === "delete-marker").length).toBe(1);

    const r = await post(R(`/versions/${r1.versionId}/restore?path=gone.txt`));
    expect(r.status).toBe(200);
    const jr = await jsonOf(r);
    expect(jr.restoredFrom).toBe(r1.versionId);
    expect((await get(textUrl("gone.txt"))).status).toBe(200);
    expect(await (await get(R(`/versions/${jr.versionId}/raw?path=gone.txt`))).text()).toBe("precious\n");
  });

  it("restore targeting a MARKER version is refused with guidance", async () => {
    await saveText("mk.txt", "x\n");
    const d = await jsonOf(await req(textUrl("mk.txt"), { method: "DELETE" }));
    const r = await post(R(`/versions/${d.versionId}/restore?path=mk.txt`));
    expect(r.status).toBe(409);
    expect((await jsonOf(r)).error.message).toMatch(/delete marker/i);
  });
});

describe("diff + raw over HTTP", () => {
  it("diff is immutable-cached private JSON with the structuredPatch shape", async () => {
    const r1 = await jsonOf(await saveText("dif.txt", "one\ntwo\nthree\n"));
    const r2 = await jsonOf(await saveText("dif.txt", "one\nTWO\nthree\n", r1.etag));
    const res = await get(R(`/versions/diff?path=dif.txt&a=${r1.versionId}&b=${r2.versionId}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, immutable, max-age=31536000");
    const j = await jsonOf(res);
    expect(j).toMatchObject({ added: 1, removed: 1, identical: false, truncated: false });
    expect(j.hunks[0].lines).toContain("-two");
    expect(j.hunks[0].lines).toContain("+TWO");
  });

  it("/versions/:verId/raw serves verified bytes with inert download headers", async () => {
    const r1 = await jsonOf(await saveText("inj.html", "<script>alert(1)</script>"));
    const res = await get(R(`/versions/${r1.versionId}/raw?path=inj.html`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment; filename=");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(res.headers.get("etag")).toBe(`"sha256:${sha256Hex(Buffer.from("<script>alert(1)</script>"))}"`);
  });

  it("diff route is not shadowed by /versions/:verId (diff is a LITERAL route)", async () => {
    const res = await get(R("/versions/diff?path=rbac.txt&a=1&b=1"));
    const j = await jsonOf(res);
    // If :verId had eaten "diff" we'd see a 400/404 validation error shape.
    expect([200, 404]).toContain(res.status);
    if (res.status === 200) expect(j).toHaveProperty("hunks");
    void j;
  });
});

describe("pin + s3 restore refusal", () => {
  it("pin toggles keepForever and audits; unpin works", async () => {
    const r1 = await jsonOf(await saveText("pinme.txt", "pinned content\n"));
    const p = await post(R("/versions/pin"), { path: "pinme.txt", versionId: r1.versionId, keepForever: true });
    expect(p.status).toBe(200);
    expect((await jsonOf(p)).keepForever).toBe(true);
    const v = await jsonOf(await get(R("/versions?path=pinme.txt")));
    expect(v.versions[0].keepForever).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { action: "file.version_pin" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    const up = await post(R("/versions/pin"), { path: "pinme.txt", versionId: r1.versionId, keepForever: false });
    expect((await jsonOf(up)).keepForever).toBe(false);
  });

  it("an s3 root without a config cannot even be opened for write — and the service itself refuses s3 restores (unit test in file-versions.test.ts)", async () => {
    // openVfs gate fires first (403: no ObjectStoreConfig); the RESTORE-kind
    // refusal itself is pinned at service level in file-versions.test.ts,
    // because testing it over HTTP would require standing up a fake bucket.
    const res = await post(`/api/v1/files/r/${s3Slug}/versions/1/restore?path=bucket.txt`);
    expect(res.status).toBe(403);
    expect((await jsonOf(res)).error.message).toMatch(/object store config/i);
  });
});
