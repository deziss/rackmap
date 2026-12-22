import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { gunzipSync } from "node:zlib";
import { parseTar, TAR_SENTINEL_NAME } from "../lib/files/tar-ustar.js";

/**
 * T5-FM-OPS §4: the mutation plane over HTTP, against a REAL local root in a
 * temp tree. The unit tests (archives-*, files-vfs-local) already pin the
 * library and the adapter; what lives HERE is what only the router can prove:
 * RBAC, the readOnly→409 rule, audit rows (paths only), the 200/207 status
 * split over per-item results, the lock's 409, and end-to-end compress →
 * extract round-trips including the archive-cap 413 with its cap name.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

let base: string;
let slug: string; // writable root
let roSlug: string; // readOnly root
let saved: Record<string, unknown>;

const req = (p: string, init: RequestInit, role: Role = "admin") =>
  auth(role).then((h) => app.request(p, { ...init, headers: { ...h, ...(init.headers ?? {}) } }));
const get = (p: string, role: Role = "admin") => req(p, { method: "GET" }, role);
const post = (p: string, body?: unknown, role: Role = "admin") =>
  req(
    p,
    {
      method: "POST",
      ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
    },
    role,
  );
const R = (p: string, s = slug) => `/api/v1/files/r/${s}${p}`;

async function tree(): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) await walk(path.join(dir, e.name), rel);
      else out.push(rel);
    }
  };
  await walk(base, "");
  return out.sort();
}

beforeAll(async () => {
  cookies.admin ??= await loginAs(app, "admin");
  cookies.viewer ??= await loginAs(app, "viewer");
});

beforeEach(async () => {
  // A UNIQUE base per test: the accidental cross-suite pollution this file
  // caught (a stale big.bin from another run) is exactly why every test needs
  // its own directory, not a shared one.
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `fmops-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-`)));
  await fs.mkdir(path.join(base, "docs/sub"), { recursive: true });
  await fs.writeFile(path.join(base, "docs/readme.md"), "# hi\n");
  await fs.writeFile(path.join(base, "docs/sub/deep.txt"), "deep bytes");
  await fs.writeFile(path.join(base, "top.txt"), "top");
  await fs.writeFile(path.join(base, "big.bin"), Buffer.alloc(4096, 0x42));
  saved = {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    FILES_MAX_ARCHIVE_BYTES: env.FILES_MAX_ARCHIVE_BYTES,
    FILES_MAX_EXTRACTED_BYTES: env.FILES_MAX_EXTRACTED_BYTES,
    FILES_MAX_ENTRIES: env.FILES_MAX_ENTRIES,
    FILES_S3_RENAME_MAX_KEYS: env.FILES_S3_RENAME_MAX_KEYS,
    FILES_MAX_UPLOAD_MB: env.FILES_MAX_UPLOAD_MB,
  };
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_ROOT_ALLOW_DIRS: base,
    FILES_MAX_ARCHIVE_BYTES: 64 * 1024 * 1024,
    FILES_MAX_EXTRACTED_BYTES: 64 * 1024 * 1024,
    FILES_MAX_ENTRIES: 10_000,
  });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "fmops " } } });
  const mk = async (name: string, extra: Record<string, unknown> = {}) => {
    const res = await post("/api/v1/files/roots", { name, kind: "local", localBasePath: base, ...extra });
    expect(res.status).toBe(201);
    return (await jsonOf(res)).slug as string;
  };
  slug = await mk("fmops rw", { readOnly: false });
  roSlug = await mk("fmops ro", { readOnly: true });
});

afterEach(async () => {
  Object.assign(env, saved);
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "fmops " } } });
  await fs.rm(base, { recursive: true, force: true });
});
afterAll(async () => {
  await prisma.$disconnect();
});

/* ------------------------------------------------------------- permissions */

describe("RBAC and the readOnly root", () => {
  it("a viewer cannot mutate (403 on every write route)", async () => {
    for (const [route, body] of [
      ["/mkdir", { path: "x" }],
      ["/delete", { paths: ["top.txt"], recursive: false }],
      ["/rename", { from: "top.txt", to: "other.txt" }],
      ["/batch", { ops: [{ op: "mkdir", path: "x" }] }],
    ] as [string, unknown][]) {
      const res = await post(R(route), body, "viewer");
      expect(res.status, route).toBe(403);
    }
  });
  it("a readOnly root answers 409, not 403 — the ROOT refuses, not the caller", async () => {
    const res = await post(R("/mkdir", roSlug), { path: "nope" });
    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error.message).toMatch(/read-only/);
  });
  it("FILES_ENABLED=false makes every route indistinguishable from unmounted (404)", async () => {
    env.FILES_ENABLED = false;
    expect((await post(R("/mkdir"), { path: "x" })).status).toBe(404);
    expect((await get(R("/download?path=top.txt&as=a.zip"))).status).toBe(404);
  });
});

/* --------------------------------------------------------------- mkdir etc */

describe("mkdir / rename / delete", () => {
  it("mkdir creates a directory, twice is 409, and the audit row has paths only", async () => {
    expect((await post(R("/mkdir"), { path: "fresh" })).status).toBe(201);
    expect((await fs.stat(path.join(base, "fresh"))).isDirectory()).toBe(true);
    const twice = await post(R("/mkdir"), { path: "fresh" });
    expect(twice.status).toBe(409);
    const rows = await prisma.auditLog.findMany({
      where: { action: "file.mkdir" },
      orderBy: { id: "desc" },
      take: 2,
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const payload = String(rows[0]?.afterJson ?? "");
    expect(payload).toContain("fresh");
    expect(payload).not.toContain("# hi"); // no content, ever
  });
  it("rename moves a file and refuses a moving into itself", async () => {
    const ok = await post(R("/rename"), { from: "top.txt", to: "moved.txt" });
    expect(ok.status).toBe(200);
    await expect(fs.stat(path.join(base, "moved.txt"))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(base, "top.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    // folder into its own subtree
    const bad = await post(R("/rename"), { from: "docs", to: "docs/sub/x" });
    expect(bad.status).toBe(403);
    expect((await jsonOf(bad)).error.message).toMatch(/own subtree/);
  });
  it("delete needs recursive:true for a directory and names it", async () => {
    const soft = await post(R("/delete"), { paths: ["docs"] });
    expect(soft.status).toBe(409);
    const rec = await post(R("/delete"), { paths: ["docs"], recursive: true });
    expect(rec.status).toBe(200);
    await expect(fs.stat(path.join(base, "docs"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("an absolute delete path is refused by the jail; a mixed batch reports per item (207)", async () => {
    const abs = await post(R("/delete"), { paths: ["/etc/passwd"], recursive: true });
    expect(abs.status).toBe(409); // the sanitiser refuses before any backend call
    const mixed = await post(R("/delete"), { paths: ["top.txt", "ghost.txt"] });
    expect(mixed.status).toBe(207);
    const body = await jsonOf(mixed);
    expect(body.results[0].ok).toBe(true);
    expect(body.results[1].ok).toBe(false);
  });
});

/* -------------------------------------------------------------- copy/move */

describe("copy and move", () => {
  it("copy leaves the source and refuses an existing destination without overwrite", async () => {
    const res = await post(R("/copy"), { from: "top.txt", to: "copy.txt" });
    expect(res.status).toBe(200);
    expect(await fs.readFile(path.join(base, "copy.txt"), "utf8")).toBe("top");
    expect(await fs.readFile(path.join(base, "top.txt"), "utf8")).toBe("top");
    const clash = await post(R("/copy"), { from: "top.txt", to: "copy.txt" });
    expect(clash.status).toBe(409);
    expect((await jsonOf(clash)).error.message).toMatch(/overwrite/);
    const forced = await post(R("/copy"), { from: "top.txt", to: "copy.txt", overwrite: true });
    expect(forced.status).toBe(200);
  });
  it("copying a directory into its own subtree is refused", async () => {
    const res = await post(R("/copy"), { from: "docs", to: "docs/sub/docs" });
    expect(res.status).toBe(403);
  });
  it("move relocates a subtree", async () => {
    const res = await post(R("/move"), { from: "docs/sub", to: "sub2" });
    expect(res.status).toBe(200);
    expect(await fs.readFile(path.join(base, "sub2/deep.txt"), "utf8")).toBe("deep bytes");
  });
});

/* ------------------------------------------------------------------ batch */

describe("batch is atomic per op, not across ops", () => {
  it("an op that fails does not stop its sibling and the response is 207", async () => {
    const res = await post(R("/batch"), {
      ops: [
        { op: "mkdir", path: "b1" },
        { op: "mkdir", path: "b1" }, // clash: EEXIST
        { op: "copy", from: "top.txt", to: "b1/top.txt" },
        { op: "delete", paths: ["ghost"], recursive: false },
      ],
    });
    expect(res.status).toBe(207);
    const body = await jsonOf(res);
    expect(body.results[0].ok).toBe(true);
    expect(body.results[1].ok).toBe(false);
    expect(body.results[1].error.code).toBeTruthy();
    expect(body.results[2].ok).toBe(true); // the sibling still ran
    expect(body.results[3].ok).toBe(false);
    expect(await fs.readFile(path.join(base, "b1/top.txt"), "utf8")).toBe("top");
  });
});

/* ------------------------------------------------------------- compress */

describe("compress → extract round-trip over HTTP", () => {
  it("compresses a directory to tar.gz and extracts it back elsewhere", async () => {
    const made = await post(R("/compress"), { paths: ["docs"], dest: "backup.tar.gz" });
    expect(made.status).toBe(201);
    const packed = await jsonOf(made);
    expect(packed.format).toBe("tar.gz");
    expect(packed.files).toBe(2);
    expect(packed.bytes).toBeGreaterThan(0);
    // the artifact on disk is genuinely gzip of a RackMap tar
    const raw = await fs.readFile(path.join(base, "backup.tar.gz"));
    const members = parseTar(new Uint8Array(gunzipSync(raw)), { requireSentinel: true });
    expect(members[0]!.name).toBe(TAR_SENTINEL_NAME);
    expect(members.map((m) => m.name)).toContain("docs/readme.md");

    const dry = await post(R("/extract"), { archive: "backup.tar.gz", dest: "restored", dryRun: true });
    expect(dry.status).toBe(200);
    const plan = await jsonOf(dry);
    expect(plan.entries).toBeGreaterThanOrEqual(2);
    expect(plan.written).toBe(false);
    await expect(fs.stat(path.join(base, "restored"))).rejects.toMatchObject({ code: "ENOENT" });

    const real = await post(R("/extract"), { archive: "backup.tar.gz", dest: "restored" });
    expect(real.status).toBe(201);
    expect(await fs.readFile(path.join(base, "restored/docs/readme.md"), "utf8")).toBe("# hi\n");
    expect(await fs.readFile(path.join(base, "restored/docs/sub/deep.txt"), "utf8")).toBe("deep bytes");
  });

  it("zip format names itself and round-trips too", async () => {
    const made = await post(R("/compress"), { paths: ["docs"], dest: "pack.zip", format: "zip" });
    expect(made.status).toBe(201);
    const res = await post(R("/extract"), { archive: "pack.zip", dest: "z" });
    expect(res.status).toBe(201);
    expect(await fs.readFile(path.join(base, "z/docs/readme.md"), "utf8")).toBe("# hi\n");
  });

  it("strips components on extract (the project/ tarball case)", async () => {
    await post(R("/compress"), { paths: ["docs"], dest: "d.tar" });
    const res = await post(R("/extract"), { archive: "d.tar", dest: "flat", stripComponents: 1 });
    expect(res.status).toBe(201);
    const listing = await tree();
    expect(listing).toContain("flat/readme.md");
    expect(listing).toContain("flat/sub/deep.txt");
  });

  it("an extract cap breach is 413 ARCHIVE_LIMIT naming the cap", async () => {
    await post(R("/compress"), { paths: ["docs", "big.bin", "top.txt"], dest: "all.tar.gz" });
    env.FILES_MAX_EXTRACTED_BYTES = 1024; // smaller than the payload
    const res = await post(R("/extract"), { archive: "all.tar.gz", dest: "boom" });
    expect(res.status).toBe(413);
    const body = await jsonOf(res);
    expect(body.error.code).toBe("ARCHIVE_LIMIT");
    expect(body.error.details?.cap).toBe("extractedBytes");
    // NOTHING half-written may masquerade as success: reject the dest entirely
    const exists = await fs
      .stat(path.join(base, "boom"))
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false); // refused at PLAN time ⇒ no write started
  });

  it("a foreign tar (no sentinel) is refused 422 before anything is written", async () => {
    // Hand-build a tar without the RACKMAP-TAR-V1 first member: plain bytes.
    const { encodeTarMember, tarTrailer } = await import("../lib/files/tar-ustar.js");
    const body = new TextEncoder().encode("evil");
    const tar = new Uint8Array([
      ...encodeTarMember({ name: "evil.txt", type: "file", size: body.length, mtimeSec: 1, mode: 0o644 }, body),
      ...tarTrailer(),
    ]);
    await fs.writeFile(path.join(base, "foreign.tar"), Buffer.from(tar));
    const res = await post(R("/extract"), { archive: "foreign.tar", dest: "x" });
    expect(res.status).toBe(422);
    expect((await jsonOf(res)).error.code).toBe("ARCHIVE_UNSUPPORTED");
  });
});

/* ------------------------------------------------------ download?as= plane */

describe("GET download?as= streams a generated archive", () => {
  it("a plain download is untouched by the archive plane", async () => {
    const res = await get(R("/download?path=top.txt"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("top");
  });
  it("?as= produces extractable bytes with the right headers", async () => {
    const res = await get(R("/download?path=docs&as=docs.tar.gz"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-archive-format")).toBe("tar.gz");
    expect(res.headers.get("content-disposition")).toMatch(/attachment.*docs\.tar\.gz/);
    const buf = new Uint8Array(await res.arrayBuffer());
    const members = parseTar(new Uint8Array(gunzipSync(buf)), { requireSentinel: true });
    expect(members.map((m) => m.name)).toEqual(
      expect.arrayContaining([TAR_SENTINEL_NAME, "docs/readme.md", "docs/sub/deep.txt"]),
    );
  });
  it("?as=nonsense is refused and a bad path cannot escape the jail", async () => {
    expect((await get(R("/download?path=docs&as=weird.bin"))).status).toBe(422);
    // %2F reaches the sanitiser as '..%2F..%2Fetc' → percent-decode differential
    // → deterministic 409 jail refusal (a raw '../..' decodes to a path that is
    // merely OUTSIDE the jail and gets the backend's own filesystem answer).
    expect((await get(R("/download?path=%2e%2e%2f%2e%2e%2fetc&as=a.zip"))).status).toBe(409);
  });
});

/* ------------------------------------------------------------------ upload */

describe("POST upload", () => {
  it("streams a file into the chosen dir and reports per-file results", async () => {
    const fd = new FormData();
    fd.set("dir", "docs");
    fd.append("files", new File(["one"], "one.txt", { type: "text/plain" }));
    fd.append("files", new File(["two"], "two.txt"));
    const res = await req(R("/upload"), { method: "POST", body: fd });
    expect(res.status).toBe(200);
    expect(await fs.readFile(path.join(base, "docs/one.txt"), "utf8")).toBe("one");
    const body = await jsonOf(res);
    expect(body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    // The client's claimed content type is not trusted or stored anywhere.
    expect(JSON.stringify(body)).not.toMatch(/text\/plain/);
  });
  it("a fake-path name (legacy browsers) lands as its LEAF inside the root — never outside it", async () => {
    const fd = new FormData();
    fd.set("dir", "");
    fd.append("files", new File(["x"], "deep/fake/leaf.txt"));
    const res = await req(R("/upload"), { method: "POST", body: fd });
    expect(res.status).toBe(200);
    // The leaf rule (split on / and \. like every uploader) keeps it inside:
    expect(await fs.readFile(path.join(base, "leaf.txt"), "utf8")).toBe("x");
    const body = await jsonOf(res);
    expect(body.results[0].path).toBe("leaf.txt");
  });
  it("refuses names that would mean different things to different decoders, or nothing at all", async () => {
    for (const bad of ["%2e%2e%2ftxt", "..", ".", "secret\0.txt"]) {
      const fd = new FormData();
      fd.set("dir", "");
      fd.append("files", new File(["x"], bad));
      const res = await req(R("/upload"), { method: "POST", body: fd });
      expect(res.status, JSON.stringify(bad)).toBe(207);
      const body = await jsonOf(res);
      expect(body.results[0].ok, JSON.stringify(bad)).toBe(false);
    }
  });
  it("enforces the cap on OBSERVED bytes, not the declared size", async () => {
    env.FILES_MAX_UPLOAD_MB = 1;
    const fd = new FormData();
    fd.set("dir", "");
    fd.append("files", new File([new Uint8Array(2 * 1024 * 1024)], "cap-hit.bin")); // fixture owns big.bin
    const res = await req(R("/upload"), { method: "POST", body: fd });
    expect(res.status).toBe(207);
    const body = await jsonOf(res);
    expect(body.results[0].error.code).toBe("PAYLOAD_TOO_LARGE");
    const exists = await fs.stat(path.join(base, "cap-hit.bin")).then(() => true).catch(() => false);
    expect(exists).toBe(false); // a refused upload never lands, not even half
  });
});

/* ------------------------------------------------------------- audit shape */

describe("audit rows carry paths and counts, never content", () => {
  it("compress and extract both write a row", async () => {
    await post(R("/compress"), { paths: ["docs"], dest: "a.tar" });
    await post(R("/extract"), { archive: "a.tar", dest: "out" });
    const rows = await prisma.auditLog.findMany({
      where: { action: { in: ["file.compress", "file.extract"] } },
      orderBy: { id: "desc" },
      take: 4,
    });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const blob = rows.map((r) => String(r.afterJson ?? "")).join("|");
    expect(blob).not.toContain("# hi");
    expect(blob).toContain("a.tar");
  });
});
