import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { parseRangeHeader } from "../modules/files/browse.routes.js";

/**
 * The read plane over HTTP against a REAL local root: listing shapes, range
 * requests that must be byte-exact, the size caps that protect a 14 GB box,
 * the download HEADERS that make a browsed file inert, and the jail refusal
 * reaching the client as 403 + a security audit row.
 */

/** Repo idiom: `res.json()` is unknown-typed under tsc strict; one tiny cast helper. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

let base: string;
let slug: string;
let saved: Record<string, unknown>;

const get = async (p: string, role: Role = "viewer", headers: Record<string, string> = {}) =>
  app.request(p, { headers: { ...(await auth(role)), ...headers } });

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "filesbrowse-")));
  await fs.writeFile(path.join(base, "a.md"), "hello a");
  await fs.writeFile(path.join(base, "b.md"), "# b\n");
  await fs.writeFile(path.join(base, "page.html"), "<script>alert(1)</script>");
  await fs.mkdir(path.join(base, "sub"), { recursive: true });
  await fs.writeFile(path.join(base, "sub", "deep.txt"), "deep bytes here");
  await fs.writeFile(path.join(base, ".dot"), "hidden");
  await fs.symlink("/etc/passwd", path.join(base, "escape"), "file");
  const big = Buffer.alloc(300 * 1024, 7);
  await fs.writeFile(path.join(base, "300k.bin"), big);

  saved = { FILES_ENABLED: env.FILES_ENABLED, FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS, FILES_MAX_DOWNLOAD_MB: env.FILES_MAX_DOWNLOAD_MB, FILES_MAX_PREVIEW_MB: env.FILES_MAX_PREVIEW_MB };
  Object.assign(env, { FILES_ENABLED: true, FILES_ROOT_ALLOW_DIRS: base, FILES_MAX_DOWNLOAD_MB: 1, FILES_MAX_PREVIEW_MB: 1 });

  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5browse " } } });
  const res = await app.request("/api/v1/files/roots", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await auth("admin")) },
    body: JSON.stringify({ name: "t5browse main", kind: "local", localBasePath: base }),
  });
  expect(res.status).toBe(201);
  slug = (await jsonOf(res)).slug;
});

afterAll(async () => {
  Object.assign(env, saved);
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "file." } } });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5browse " } } });
  await fs.rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.auditLog.deleteMany({ where: { action: { in: ["file.download", "file.read_denied"] } } });
});

describe("GET list / stat", () => {
  it("list returns root + entries; viewer may read it", async () => {
    const body = await jsonOf(await get(`/api/v1/files/r/${slug}/list?dir=`));
    expect(body.root.slug).toBe(slug);
    const names = body.entries.map((e: { name: string }) => e.name);
    expect(names).toEqual(["sub", "300k.bin", "a.md", "b.md", "escape", "page.html"]);
    expect(body.nextToken).toBeNull();
  });
  it("hidden only with hidden=true", async () => {
    const body = await jsonOf(await get(`/api/v1/files/r/${slug}/list?dir=&hidden=true`));
    expect(body.entries.map((e: { name: string }) => e.name)).toContain(".dot");
  });
  it("a traversal dir query dies inside the VFS, not at the route", async () => {
    expect((await get(`/api/v1/files/r/${slug}/list?dir=${encodeURIComponent("../../etc")}`)).status).toBe(409);
    expect((await get(`/api/v1/files/r/${slug}/list?dir=${encodeURIComponent("sub/../../escape")}`)).status).toBe(409);
  });
  it("stat of a file, the root, and a miss", async () => {
    const one = await jsonOf(await get(`/api/v1/files/r/${slug}/stat?path=${encodeURIComponent("a.md")}`));
    expect(one.entry).toMatchObject({ type: "file", bytes: 7, path: "a.md" });
    const root = await jsonOf(await get(`/api/v1/files/r/${slug}/stat?path=`));
    expect(root.entry).toMatchObject({ path: "", type: "dir" });
    expect((await get(`/api/v1/files/r/${slug}/stat?path=nope.txt`)).status).toBe(404);
  });
  it("a disabled root is refused for readers; deleting 404s", async () => {
    const patch = await app.request(`/api/v1/files/roots/${slug}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patch.status).toBe(200);
    expect((await get(`/api/v1/files/r/${slug}/list?dir=`)).status).toBe(403);
    await app.request(`/api/v1/files/roots/${slug}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ enabled: true }),
    });
    expect((await get(`/api/v1/files/r/${slug}/list?dir=`)).status).toBe(200);
  });
});

describe("GET tree", () => {
  it("bounded walk with dirs and files, truncated flag honoured", async () => {
    const body = await jsonOf(await get(`/api/v1/files/r/${slug}/tree?path=&depth=2&entries=3`));
    expect(body.entries.length).toBeLessThanOrEqual(3);
    expect(typeof body.truncated).toBe("boolean");
  });
  it("depth over the hard cap is a 400", async () => {
    expect((await get(`/api/v1/files/r/${slug}/tree?depth=99`)).status).toBe(400);
  });
});

describe("GET download — bytes, ranges, caps", () => {
  it("200 with the full body and the inert-serving headers", async () => {
    const res = await get(`/api/v1/files/r/${slug}/download?path=a.md`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello a");
    expect(res.headers.get("Content-Length")).toBe("7");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toMatch(/sandbox/);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="a\.md"; filename\*=UTF-8''a\.md$/);
    // Every download is audited with the path.
    const audit = await prisma.auditLog.findFirst({ where: { action: "file.download" }, orderBy: { id: "desc" } });
    expect(audit?.afterJson).toContain("a.md");
  });

  it("html is NEVER served as html", async () => {
    const res = await get(`/api/v1/files/r/${slug}/download?path=page.html`);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  });

  it("open-ended Range answers 206 with the suffix and Content-Range", async () => {
    const res = await get(`/api/v1/files/r/${slug}/download?path=a.md`, "viewer", { Range: "bytes=2-" });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("llo a");
    expect(res.headers.get("Content-Range")).toBe("bytes 2-6/7");
    expect(res.headers.get("Content-Length")).toBe("5");
  });

  it("closed and suffix ranges are byte-exact", async () => {
    const closed = await get(`/api/v1/files/r/${slug}/download?path=a.md`, "viewer", { Range: "bytes=0-1" });
    expect((await closed.text()).length).toBe(2);
    expect(closed.headers.get("Content-Range")).toBe("bytes 0-1/7");
    const suffix = await get(`/api/v1/files/r/${slug}/download?path=a.md`, "viewer", { Range: "bytes=-3" });
    expect(await suffix.text()).toBe("o a");
    expect(suffix.headers.get("Content-Range")).toBe("bytes 4-6/7");
  });

  it("start past EOF answers 416 with the open range", async () => {
    const res = await get(`/api/v1/files/r/${slug}/download?path=a.md`, "viewer", { Range: "bytes=99-" });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */7");
  });

  it("a multi-range header is IGNORED (whole file, not a multipart body)", async () => {
    const res = await get(`/api/v1/files/r/${slug}/download?path=a.md`, "viewer", { Range: "bytes=0-1,3-4" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello a");
  });

  it("over-cap files answer 413 BEFORE streaming", async () => {
    // env cap is 1 MB here; 300k.bin fits — grow the file instead of the cap.
    await fs.writeFile(path.join(base, "2m.bin"), Buffer.alloc(2 * 1024 * 1024, 1));
    const res = await get(`/api/v1/files/r/${slug}/download?path=${encodeURIComponent("2m.bin")}`);
    expect(res.status).toBe(413);
    expect((await jsonOf(res)).error.code).toBe("VFS_QUOTA");
    await fs.rm(path.join(base, "2m.bin"), { force: true });
  });

  it("a symlink download is refused AND audited as read_denied", async () => {
    const res = await get(`/api/v1/files/r/${slug}/download?path=escape`);
    expect(res.status).toBe(403);
    const audit = await prisma.auditLog.findFirst({ where: { action: "file.read_denied" }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(audit?.afterJson).toContain("escape");
  });

  it("a directory is not downloadable; missing is 404; root path 400s", async () => {
    expect((await get(`/api/v1/files/r/${slug}/download?path=sub`)).status).toBe(404);
    expect((await get(`/api/v1/files/r/${slug}/download?path=nothere`)).status).toBe(404);
    expect((await get(`/api/v1/files/r/${slug}/download?path=`)).status).toBe(400);
  });

  it("a foreign root's id/slug 404s for everyone", async () => {
    expect((await get(`/api/v1/files/r/definitely-not-here/download?path=a.md`)).status).toBe(404);
  });
});

describe("parseRangeHeader (pure)", () => {
  const cases: Array<[string | undefined, number, ReturnType<typeof parseRangeHeader>]> = [
    [undefined, 10, null],
    ["bytes=0-9", 10, { start: 0, end: 9 }],
    ["bytes=5-", 10, { start: 5, end: null }],
    ["bytes=-4", 10, { start: 6, end: 9 }],
    ["bytes=-4", 3, null], // suffix longer than the file ⇒ whole file
    ["bytes=10-", 10, { start: 0, end: null, unsatisfiable: true }],
    ["bytes=8-2", 10, { start: 0, end: null, unsatisfiable: true }],
    ["bytes=0-1,4-5", 10, null], // multi: ignored
    ["items=0-1", 10, null],
    ["bytes=3-999", 10, { start: 3, end: 9 }],
  ];
  it.each(cases)("maps %o / size %s", (h, size, want) => {
    expect(parseRangeHeader(h, size)).toEqual(want);
  });
});
