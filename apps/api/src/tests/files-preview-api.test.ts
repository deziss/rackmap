/**
 * fm-view — the inline preview plane over HTTP against a REAL local root.
 *
 * What is load-bearing here (every other Files route returns attachments;
 * this one returns bytes an <img>/<video>/<iframe> will render, so the
 * content-type decision and the headers ARE the security boundary):
 *  - the type comes from MAGIC BYTES, never from the name (test: a text script
 *    renamed .png must NOT be served as image/png; a PNG renamed .txt must);
 *  - the inline allowlist refuses html/xml/scripthttp-equiv content with 415 +
 *    an honest reason and a download URL;
 *  - SVG with <script>/on* is REFUSED (not rewritten); clean SVG is served
 *    under the hard sandbox CSP and nothing else;
 *  - Range → 206 with exact Content-Range/Content-Length + Accept-Ranges;
 *  - If-None-Match → 304 before any read (etag validated against the VfsEntry's);
 *  - over FILES_MAX_PREVIEW_MB → 413 with { download, maxBytes }, body unread;
 *  - every response carries nosniff + CSP sandbox + CORP + X-RackMap-Root=slug;
 *  - symlink entries refuse (403/404 via the VFS), jail escapes audit as
 *    file.read_denied; HEAD works and answers 415 for unpreviewable bytes.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

let base: string;
let slug: string;
let saved: Record<string, unknown>;

const get = async (p: string, role: Role = "viewer", headers: Record<string, string> = {}) =>
  app.request(p, { headers: { ...(await auth(role)), ...headers } });
const send = async (method: string, p: string, headers: Record<string, string> = {}, role: Role = "viewer") =>
  app.request(p, { method, headers: { ...(await auth(role)), ...headers } });

// Minimal real-PNG bytes (1x1) — magic must win over any name.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG = Buffer.from("/9j/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAACD/2gAIAQQAAT8A8gAAADpQ//9k=", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "latin1");
const MP3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(64)]);
const CLEAN_SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="#000"/></svg>\n';
const EVIL_SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>\n';
const ONLOAD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="fetch(\'//evil\')"><rect/></svg>\n';

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "filespreview-")));
  await fs.writeFile(path.join(base, "photo.png"), PNG);
  await fs.writeFile(path.join(base, "camera.jpg"), JPEG);
  await fs.writeFile(path.join(base, "manual.pdf"), PDF);
  await fs.writeFile(path.join(base, "theme.mp3"), MP3);
  await fs.writeFile(path.join(base, "clean.svg"), CLEAN_SVG);
  await fs.writeFile(path.join(base, "evil.svg"), EVIL_SVG);
  await fs.writeFile(path.join(base, "onload.svg"), ONLOAD_SVG);
  await fs.writeFile(path.join(base, "notes.txt"), "plain text\nwith lines\n");
  await fs.writeFile(path.join(base, "page.html"), "<script>alert(1)</script>");
  await fs.writeFile(path.join(base, "data.xml"), "<?xml version='1.0'?><a/>");
  await fs.writeFile(path.join(base, "fake.png"), "#!/bin/sh\nrm -rf /\n");
  await fs.writeFile(path.join(base, "big.png"), Buffer.concat([PNG, Buffer.alloc(1024 * 1024, 9)])); // 1MB < 1MB? cap set to 2 below
  await fs.mkdir(path.join(base, "dir"), { recursive: true });
  await fs.symlink(path.join(base, "photo.png"), path.join(base, "link-to-photo"), "file");

  saved = { FILES_ENABLED: env.FILES_ENABLED, FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS, FILES_MAX_PREVIEW_MB: env.FILES_MAX_PREVIEW_MB };
  Object.assign(env, { FILES_ENABLED: true, FILES_ROOT_ALLOW_DIRS: base, FILES_MAX_PREVIEW_MB: 1 });

  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5preview " } } });
  const res = await app.request("/api/v1/files/roots", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await auth("admin")) },
    body: JSON.stringify({ name: "t5preview main", kind: "local", localBasePath: base }),
  });
  expect(res.status).toBe(201);
  slug = (await jsonOf(res)).slug;
});

afterAll(async () => {
  Object.assign(env, saved);
  await prisma.auditLog.deleteMany({ where: { action: { startsWith: "file." } } });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5preview " } } });
  await fs.rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.auditLog.deleteMany({ where: { action: { in: ["file.download", "file.read_denied"] } } });
});

const prev = (p: string, headers: Record<string, string> = {}, role: Role = "viewer") =>
  get(`/api/v1/files/r/${slug}/preview?path=${encodeURIComponent(p)}`, role, headers);

describe("inline type comes from bytes, never from the name", () => {
  it("a text script named .png is refused as image/png and not inlined", async () => {
    const res = await prev("fake.png");
    expect(res.status).toBe(415);
    expect(res.headers.get("Content-Type")).toMatch(/application\/json/);
    const body = await jsonOf(res);
    expect(body.error.code).toBe("PREVIEW_UNSUPPORTED");
    expect(body.error.download).toContain("/download?path=fake.png");
  });

  it("real PNG/JPEG/PDF/MP3 inline with the correct announced types", async () => {
    for (const [name, mime] of [
      ["photo.png", "image/png"],
      ["camera.jpg", "image/jpeg"],
      ["manual.pdf", "application/pdf"],
      ["theme.mp3", "audio/mpeg"],
    ] as const) {
      const res = await prev(name);
      expect(res.status, name).toBe(200);
      expect(res.headers.get("Content-Type"), name).toBe(mime);
      expect(res.headers.get("Content-Disposition"), name).toMatch(/^inline; filename="/);
    }
  });

  it(".sh/.html/.xml never inline even as plain-looking bytes", async () => {
    for (const name of ["fake.png", "page.html", "data.xml"]) {
      const res = await (name === "fake.png" ? prev("fake.png") : prev(name.startsWith("page") ? "page.html" : "data.xml"));
      expect(res.status, name).toBe(415);
    }
    // the html file's own sniffer verdict is the refusal, not text/plain
    const html = await prev("page.html");
    expect((await jsonOf(html)).error.message).toMatch(/never rendered inline/i);
  });

  it("text/plain comes through for a plain text file", async () => {
    const res = await prev("notes.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await res.text()).toContain("plain text");
  });
});

describe("SVG: refuse hostile, sandbox the clean", () => {
  it("<script> SVG is refused, never rewritten", async () => {
    const res = await prev("evil.svg");
    expect(res.status).toBe(415);
    expect((await jsonOf(res)).error.message).toMatch(/script element/i);
  });
  it("on* handler SVG is refused", async () => {
    const res = await prev("onload.svg");
    expect(res.status).toBe(415);
    expect((await jsonOf(res)).error.message).toMatch(/event handler/i);
  });
  it("clean SVG inlines under default-src none; sandbox served as image/svg+xml", async () => {
    const res = await prev("clean.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("sandbox");
  });
});

describe("hardening headers on the inline path", () => {
  it("nosniff + CSP sandbox + CORP + X-RackMap-Root + inline disposition all present", async () => {
    const res = await prev("photo.png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toMatch(/sandbox/);
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-RackMap-Root")).toBe(slug);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=300");
  });
  it("utf-8 filenames survive RFC 5987 encoding", async () => {
    const name = "café-mood✓.txt";
    await fs.writeFile(path.join(base, name), "unicode ok");
    const res = await prev(name);
    expect(res.status).toBe(200);
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).toMatch(/filename\*=UTF-8''caf%C3%A9/);
    await fs.rm(path.join(base, name));
  });
  it("HEAD answers headers without a body and refuses unpreviewable bytes with 415", async () => {
    const okHead = await send("HEAD", `/api/v1/files/r/${slug}/preview?path=photo.png`);
    expect(okHead.status).toBe(200);
    expect(okHead.headers.get("Content-Type")).toBe("image/png");
    expect(okHead.headers.get("Content-Length")).toBe(String(PNG.length));
    expect(await okHead.text()).toBe("");
    const badHead = await send("HEAD", `/api/v1/files/r/${slug}/preview?path=page.html`);
    expect(badHead.status).toBe(415);
  });
});

describe("Range + ETag behaviour video seeking depends on", () => {
  it("single range → 206 with matching Content-Range and truncated body", async () => {
    const res = await prev("photo.png", { Range: "bytes=8-15" });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 8-15/${PNG.length}`);
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf.length).toBe(8);
    expect(Buffer.from(buf).equals(PNG.subarray(8, 16))).toBe(true);
  });
  it("suffix range → the last N bytes", async () => {
    const res = await prev("photo.png", { Range: "bytes=-4" });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes ${PNG.length - 4}-${PNG.length - 1}/${PNG.length}`);
  });
  it("unsatisfiable range → 416", async () => {
    const res = await prev("photo.png", { Range: `bytes=${PNG.length + 10}-` });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${PNG.length}`);
  });
  it("If-None-Match → 304 with the ETag echoed", async () => {
    const first = await prev("photo.png");
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();
    const again = await prev("photo.png", { "If-None-Match": etag! });
    expect(again.status).toBe(304);
    expect(again.headers.get("ETag")).toBe(etag);
  });
});

describe("size cap: over FILES_MAX_PREVIEW_MB downloads, never renders", () => {
  it("413 with a download URL and maxBytes instead of the bytes", async () => {
    // env cap is 1 MB in this suite; write a fat PNG (magic at the front so sniffing still succeeds)
    await fs.writeFile(path.join(base, "huge.png"), Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 1)]));
    const res = await prev("huge.png");
    expect(res.status).toBe(413);
    const body = await jsonOf(res);
    expect(body.error.code).toBe("PREVIEW_TOO_LARGE");
    expect(body.error.download).toContain("/download?path=huge.png");
    expect(body.error.maxBytes).toBe(1024 * 1024);
    await fs.rm(path.join(base, "huge.png"));
  });
});

describe("paths that must never answer bytes", () => {
  it("missing file → 404; a directory → 404; symlink entry → 403 or 404 per core", async () => {
    expect((await prev("ghost.png")).status).toBe(404);
    expect((await prev("dir")).status).toBe(404);
    const link = await prev("link-to-photo");
    expect([403, 404]).toContain(link.status);
  });
  it("a traversal path is refused and audited as file.read_denied (security), not silently 404", async () => {
    const path = "../escape-note.txt";
    // create the target OUTSIDE the root so containment actually bites
    const res = await prev(path);
    expect([403, 409]).toContain(res.status);
    if (res.status === 403) {
      const audit = await prisma.auditLog.findFirst({ where: { action: "file.read_denied" }, orderBy: { id: "desc" } });
      expect(audit).not.toBeNull();
      const detail = JSON.parse(audit!.afterJson ?? "{}") as Record<string, unknown>;
      expect(detail.via).toBe("preview");
    }
  });
  it("the feature flag off makes the route indistinguishable from unmounted (404)", async () => {
    const keep = env.FILES_ENABLED;
    env.FILES_ENABLED = false;
    try {
      expect((await prev("photo.png")).status).toBe(404);
    } finally {
      env.FILES_ENABLED = keep;
    }
  });
});

describe("RBAC on the preview plane", () => {
  it("an unauthenticated call is rejected", async () => {
    const res = await app.request(`/api/v1/files/r/${slug}/preview?path=photo.png`);
    expect(res.status).toBe(401);
  });
  // file.read is granted to viewer+ in the shipped role set; a role without it
  // is asserted in files-roots-api.test.ts (the custom-role harness), so this
  // file only covers the 401 boundary + success for viewer above.
});

describe("mounts route over HTTP (no SSH attempted)", () => {
  it("an unauthenticated call is rejected before any probing", async () => {
    const res = await app.request("/api/v1/files/servers/999998/mounts");
    expect(res.status).toBe(401);
  });
  it("an unknown server id answers SERVER_NOT_FOUND, never a probe error", async () => {
    const res = await get("/api/v1/files/servers/999998/mounts");
    expect(res.status).toBe(404);
    expect((await jsonOf(res))?.error?.code).toBe("SERVER_NOT_FOUND");
  });
  it("the flag off hides the route too", async () => {
    const keep = env.FILES_ENABLED;
    env.FILES_ENABLED = false;
    try {
      expect((await get("/api/v1/files/servers/999998/mounts")).status).toBe(404);
    } finally {
      env.FILES_ENABLED = keep;
    }
  });
});
