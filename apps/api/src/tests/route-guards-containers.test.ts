import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

/**
 * Authorization guards for the container inventory routes (T2-13).
 *
 * The SSH layer is replaced by spies that fail loudly, so the 403 cases also
 * prove no SSH session was opened. This feature has NO license gate (see the
 * header of collect.service.ts), so unlike patches these routes need no
 * license mock — and that is part of what is being pinned: they answer for
 * unlicensed-but-permitted roles.
 */

const mocks = vi.hoisted(() => ({ connectToServer: vi.fn(), execPreferRoot: vi.fn() }));
vi.mock("../services/ssh.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ssh.service.js")>();
  return { ...actual, connectToServer: mocks.connectToServer };
});
vi.mock("../services/remote-exec.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/remote-exec.service.js")>();
  return { ...actual, execPreferRoot: mocks.execPreferRoot };
});

const { createApp } = await import("../app.js");
const { loginAs } = await import("./helpers.js");
const { prisma } = await import("../db.js");

const app = await createApp();
let serverId = 0;
let viewerCookie = "";
let editorCookie = "";
let adminCookie = "";

type Case = { name: string; method: string; path: () => string; body?: unknown };

const ROUTES: Case[] = [
  { name: "GET /servers/:id/containers", method: "GET", path: () => `/api/v1/servers/${serverId}/containers` },
  { name: "GET /servers/:id/containers/changes", method: "GET", path: () => `/api/v1/servers/${serverId}/containers/changes` },
  { name: "POST /servers/:id/containers/scan", method: "POST", path: () => `/api/v1/servers/${serverId}/containers/scan`, body: {} },
  { name: "GET /containers", method: "GET", path: () => "/api/v1/containers" },
  { name: "GET /containers/summary", method: "GET", path: () => "/api/v1/containers/summary" },
  { name: "GET /containers/changes", method: "GET", path: () => "/api/v1/containers/changes" },
  { name: "POST /containers/scan", method: "POST", path: () => "/api/v1/containers/scan", body: {} },
];
const WRITES = ROUTES.filter((r) => r.method === "POST");
const READS = ROUTES.filter((r) => r.method === "GET");

function request(c: Case, cookie?: string, body = c.body) {
  return app.request(c.path(), {
    method: c.method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** A probe transcript: docker up with one container, everything else absent. */
function dockerOneContainer(): string {
  const id = "3cfa24b6f5d0e6a71234567890abcdef1234567890abcdef1234567890abcdef";
  const psRow = [id, "web", "nginx:1.27", "running", "Up 2 hours", "2026-03-04 08:00:00 +0000 UTC", "0.0.0.0:80->80/tcp", ""].join("\t");
  const inspectRow = [id, "0", JSON.stringify({ StartedAt: "2026-03-04T08:00:00.5Z" }), "[]"].join("\t");
  const empty = (up: string) => [`===${up}_P===`, b64(""), `===${up}_RC===`, b64("127\n"), `===${up}_PRC===`, b64("127\n"), `===${up}_ERR===`, b64(""), `===${up}_T===`, b64(""), `===${up}_PS===`, b64(""), `===${up}_INSPECT===`, b64("")].join("\n");
  return [
    "===UID===",
    b64("0\n"),
    "===DOCKER_P===",
    b64("/usr/bin/docker\n"),
    "===DOCKER_RC===",
    b64("0\n"),
    "===DOCKER_PRC===",
    b64("0\n"),
    "===DOCKER_ERR===",
    b64(""),
    "===DOCKER_T===",
    b64(""),
    "===DOCKER_PS===",
    b64(`${psRow}\n`),
    "===DOCKER_INSPECT===",
    b64(`${inspectRow}\n`),
    empty("PODMAN"),
    empty("CRI"),
    "===END===",
  ].join("\n");
}

function execResult(stdout: string) {
  return { exitCode: 0, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, cancelled: false, durationMs: 100, ranAsRoot: true };
}

function fakeHost(stdout = dockerOneContainer()) {
  mocks.connectToServer.mockImplementation(async (id: number) => ({
    client: { end: vi.fn() },
    password: "ssh-pw",
    target: { id, hostname: "containers-guard-1.example.com", ip: "192.0.2.62", username: "deploy", sshPort: 22 },
    passwordUnavailable: false,
  }));
  mocks.execPreferRoot.mockImplementation(async () => execResult(stdout));
}

beforeAll(async () => {
  const s = await prisma.server.create({
    data: { hostname: "containers-guard-1.example.com", ip: "192.0.2.62", username: "deploy" },
  });
  serverId = s.id;
  viewerCookie = await loginAs(app, "viewer");
  editorCookie = await loginAs(app, "editor");
  adminCookie = await loginAs(app, "admin");
});

beforeEach(async () => {
  mocks.connectToServer.mockReset().mockRejectedValue(new Error("SSH must not be reached in this test"));
  mocks.execPreferRoot.mockReset().mockRejectedValue(new Error("the host must not be reached in this test"));
  await prisma.containerRecord.deleteMany({ where: { serverId } });
  await prisma.containerChange.deleteMany({ where: { serverId } });
  await prisma.serverContainerStatus.deleteMany({ where: { serverId } });
});

describe("container route guards", () => {
  it.each(ROUTES)("rejects an unauthenticated caller: $name", async (c) => {
    const res = await request(c);
    expect(res.status).toBe(401);
  });

  it.each(WRITES)("rejects a viewer: $name", async (c) => {
    const res = await request(c, viewerCookie);
    expect(res.status).toBe(403);
    expect(mocks.connectToServer).not.toHaveBeenCalled();
  });

  it.each(READS)("lets a viewer read: $name", async (c) => {
    const res = await request(c, viewerCookie);
    expect(res.status).toBe(200);
  });

  it("a viewer cannot even trigger a scan through the route (403 before SSH)", async () => {
    const res = await request(ROUTES.find((r) => r.method === "POST" && r.name.includes("servers"))!, viewerCookie);
    expect(res.status).toBe(403);
    expect(mocks.execPreferRoot).not.toHaveBeenCalled();
  });

  it("an editor scans (container.manage) and the snapshot + audit land", async () => {
    fakeHost();
    const res = await request(ROUTES.find((r) => r.name === "POST /servers/:id/containers/scan")!, editorCookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { containerCount: number; containers: { name: string; image: string }[]; runtimes: string[] };
    expect(body.containerCount).toBe(1);
    expect(body.runtimes).toEqual(["docker"]);
    expect(body.containers[0]).toMatchObject({ name: "web", image: "nginx:1.27" });
    const audit = await prisma.auditLog.findFirst({ where: { action: "server.container_scan", entityId: String(serverId) }, orderBy: { id: "desc" } });
    expect(audit).not.toBeNull();
    expect(JSON.parse(String(audit!.afterJson))).toMatchObject({ containerCount: 1 });
  });

  it("the fleet scan queues (202) for an admin and audits the scope", async () => {
    fakeHost();
    const res = await request(ROUTES.find((r) => r.name === "POST /containers/scan")!, adminCookie, {});
    expect(res.status).toBe(202);
    const body = (await res.json()) as { queued: number };
    expect(body.queued).toBeGreaterThanOrEqual(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: "server.container_scan" }, orderBy: { id: "desc" } });
    expect(JSON.parse(String(audit!.afterJson))).toMatchObject({ scope: "fleet" });
  });

  it("GET after a stored scan returns the snapshot to a viewer too", async () => {
    fakeHost();
    await request(ROUTES.find((r) => r.name === "POST /servers/:id/containers/scan")!, editorCookie);
    const res = await request(ROUTES.find((r) => r.name === "GET /servers/:id/containers")!, viewerCookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { containerCount: number; reason: string | null };
    expect(body.containerCount).toBe(1);
    expect(body.reason).toBeNull();
  });

  it("a host failure answers 504 (timeout) and records the reason without erasing rows", async () => {
    fakeHost();
    await request(ROUTES.find((r) => r.name === "POST /servers/:id/containers/scan")!, editorCookie);
    mocks.execPreferRoot.mockImplementation(async () => ({ ...execResult(""), exitCode: null, errorCode: "TIMEOUT", errorMessage: "probe timed out", ranAsRoot: false }));
    const res = await request(ROUTES.find((r) => r.name === "POST /servers/:id/containers/scan")!, editorCookie);
    expect(res.status).toBe(504);
    const inventory = await request(ROUTES.find((r) => r.name === "GET /servers/:id/containers")!, viewerCookie);
    const body = (await inventory.json()) as { containerCount: number; reason: string };
    expect(body.containerCount).toBe(1); // last good inventory survives
    expect(body.reason).toBe("probe_failed");
  });

  it("400s on a bogus server id before touching SSH", async () => {
    const res = await app.request("/api/v1/servers/abc/containers", { headers: { Cookie: adminCookie } });
    expect(res.status).toBe(400);
    expect(mocks.connectToServer).not.toHaveBeenCalled();
  });
});
