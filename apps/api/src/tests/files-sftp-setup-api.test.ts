import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { loginAs, authHeader, type Role } from "./helpers.js";

/**
 * HTTP surface of the SFTP setup plane: /api/v1/files/servers/:id/sftp-setup.
 *
 * Provisioning itself needs a real host (and would rewrite its sshd), so this
 * file never POSTs a VALID body at a live server. What it does pin down is
 * everything the endpoint promises BEFORE it touches the network: RBAC
 * (viewer/editor 403; provision also needs server:update, not just
 * file.manage), validation-before-execution (a hostile body is refused with
 * 400 even though the server row is unreachable), 404 for unknown/soft-
 * deleted servers and for a missing setup row on GET/DELETE, and the total
 * shutdown of the route when FILES_ENABLED is off.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

const base = (id: number | string) => `/api/v1/files/servers/${id}/sftp-setup`;

let saved: Record<string, unknown>;
let serverId: number;

beforeAll(async () => {
  saved = { FILES_ENABLED: env.FILES_ENABLED };
  Object.assign(env, { FILES_ENABLED: true });
  const s = await prisma.server.create({
    data: { hostname: "sftpapi-test.example.com", ip: "192.0.2.199", username: "ops" },
  });
  serverId = s.id;
});

afterAll(async () => {
  Object.assign(env, saved);
  await prisma.serverSftpAccess.deleteMany({ where: { serverId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
});

beforeEach(async () => {
  await prisma.serverSftpAccess.deleteMany({ where: { serverId } });
});

describe("GET status", () => {
  it("any authenticated role may read, but a row must exist", async () => {
    expect((await app.request(base(serverId), { headers: await auth("viewer") })).status).toBe(404);
    expect((await app.request(base(serverId))).status).toBe(401);
  });

  it("404 for an unknown server id", async () => {
    expect((await app.request(base(9_999_999), { headers: await auth("admin") })).status).toBe(404);
  });

  it("reports a provisioned row without any key material", async () => {
    await prisma.serverSftpAccess.create({
      data: {
        serverId,
        tenantId: 1,
        username: "rackmap-sftp",
        chrootDir: "/srv/rackmap",
        startDir: "/data",
        publicKey: "ssh-ed25519 AAAAC3Nza public",
        fingerprint: "SHA256:abc",
        privateKeyEnc: "v1.iv.tag.ciphertext-must-never-travel",
        provisionedJson: JSON.stringify({ steps: [{ step: "done", state: "ok" }] }),
        status: "provisioned",
      },
    });
    const res = await app.request(base(serverId), { headers: await auth("viewer") });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({ serverId, username: "rackmap-sftp", status: "provisioned", chrootDir: "/srv/rackmap", startDir: "/data" });
    expect(body.steps).toEqual([{ step: "done", state: "ok" }]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("privateKey");
    expect(raw).not.toContain("ciphertext-must-never-travel");
  });

  it("404s a soft-deleted server", async () => {
    const gone = await prisma.server.create({
      data: { hostname: "sftpapi-gone.example.com", ip: "192.0.2.198", username: "ops", deletedAt: new Date() },
    });
    expect((await app.request(base(gone.id), { headers: await auth("admin") })).status).toBe(404);
    await prisma.server.delete({ where: { id: gone.id } });
  });
});

describe("POST provisioning gate (nothing network-shaped escapes validation)", () => {
  it("viewer 403, editor 403, anonymous 401", async () => {
    expect((await app.request(base(serverId), { method: "POST", headers: { "content-type": "application/json", ...(await auth("viewer")) }, body: "{}" })).status).toBe(403);
    expect((await app.request(base(serverId), { method: "POST", headers: { "content-type": "application/json", ...(await auth("editor")) }, body: "{}" })).status).toBe(403);
    expect((await app.request(base(serverId), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
  });

  it("a hostile body is a 400 BEFORE any ssh attempt (unknown/unsafe fields refused)", async () => {
    // The server row has no credentials and an unreachable IP; if validation
    // ran after connecting, these would be 409/503 instead of 400.
    for (const body of [
      { unknown: 1 },
      { username: "rm -rf" },
      { startDir: "/proc" },
      { chrootDir: "relative" },
      { sourceIp: "evil; reboot" },
    ]) {
      const res = await app.request(base(serverId), {
        method: "POST",
        headers: { "content-type": "application/json", ...(await auth("admin")) },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("a valid body against an unreachable host fails cleanly (no crash, private key not in body)", async () => {
    // 127.0.0.1:1 refuses instantly; a routable blackhole IP would sit in the
    // ssh timeout for the whole test.
    const refused = await prisma.server.create({
      data: { hostname: "sftpapi-refused.example.com", ip: "127.0.0.1", username: "ops", sshPort: 1 },
    });
    const res = await app.request(base(refused.id), {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify({ username: "rackmap-sftp" }),
    });
    await prisma.server.delete({ where: { id: refused.id } });
    // 409 no_credentials (or 503 unreachable) — either way it is a mapped
    // SftpSetupError/SshError shape, never a 500 stack.
    expect([409, 503]).toContain(res.status);
    const body = await jsonOf(res);
    expect(typeof body.error?.code).toBe("string");
    expect(JSON.stringify(body)).not.toContain("at ");
  }, 30_000);
});

describe("DELETE teardown gate", () => {
  it("viewer 403, editor 403; admin gets 404 when nothing was provisioned", async () => {
    expect((await app.request(base(serverId), { method: "DELETE", headers: await auth("viewer") })).status).toBe(403);
    expect((await app.request(base(serverId), { method: "DELETE", headers: await auth("editor") })).status).toBe(403);
    expect((await app.request(base(serverId), { method: "DELETE", headers: await auth("admin") })).status).toBe(404);
  });
});

describe("feature flag off", () => {
  it("every verb answers 404 while FILES_ENABLED is false", async () => {
    Object.assign(env, { FILES_ENABLED: false });
    try {
      expect((await app.request(base(serverId), { headers: await auth("admin") })).status).toBe(404);
      expect((await app.request(base(serverId), { method: "POST", headers: { "content-type": "application/json", ...(await auth("admin")) }, body: "{}" })).status).toBe(404);
      expect((await app.request(base(serverId), { method: "DELETE", headers: await auth("admin") })).status).toBe(404);
    } finally {
      Object.assign(env, { FILES_ENABLED: true });
    }
  });
});
